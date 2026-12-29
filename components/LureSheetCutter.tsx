import { Ionicons } from '@expo/vector-icons';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  useWindowDimensions,
  type GestureResponderEvent,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useSettings } from '@/contexts/SettingsContext';
import { confirmAction, notify } from '@/lib/dialogs';
import type { PickedPhoto } from '@/lib/lureIntake';
import {
  addLureAt,
  clearSelection,
  frameAt,
  isCorrected,
  joinFramesAt,
  removeFrameAt,
  selectionFrames,
  startSelection,
  type SheetPoint,
  type SheetSelection,
} from '@/lib/lureSheet';
import { cutLureSheet, discardSheetFiles, openLureSheet, type LureSheet } from '@/lib/lureSheetImage';
import { colors, radius, spacing, typography } from '@/lib/theme';

// ─── Découper une photo de plusieurs leurres ─────────────────────────────────
// La photo est analysée sur l'appareil (lib/lureSheet.ts) : un cadre est proposé
// autour de chaque leurre. L'utilisateur corrige d'un appui — toucher un leurre
// oublié (ou chacun des leurres d'un cadre qui en réunit plusieurs), retirer un
// cadre en trop, réunir deux cadres posés sur le même leurre — puis importe :
// chaque cadre devient une photo, qui suit le chemin de toute photo de leurre
// (file d'import, proposition de l'IA, vérification).
//
// Rien ne part d'ici vers le réseau, et la photo d'origine n'est jamais envoyée.
//
// Les corrections sont le travail de l'utilisateur (parfois des dizaines d'appuis) :
// chacune s'annule (« Annuler »), et quitter la photo en ayant corrigé demande confirmation.

type Tool = 'add' | 'remove' | 'join';

type Stage =
  | { kind: 'opening' }
  | { kind: 'ready'; sheet: LureSheet }
  | { kind: 'unreadable' }
  | { kind: 'working'; sheet: LureSheet; step: 'cut' | 'store'; done: number; total: number };

type Props = {
  /** Photos à découper, l'une après l'autre. Liste vide : rien n'est affiché. */
  photos: PickedPhoto[];
  /**
   * Les photos des leurres d'une photo de groupe : à inscrire dans la file d'import.
   * Rend le nombre de photos qui n'ont pas pu l'être.
   */
  onImport: (
    photos: PickedPhoto[],
    onProgress: (done: number, total: number) => void,
  ) => Promise<{ failed: number }>;
  onClose: () => void;
};

/** Agrandissements proposés : une photo en largeur d'une cinquantaine de leurres se lit mal en entier. */
const ZOOMS = [1, 2, 3];

const TOOLS: { tool: Tool; icon: keyof typeof Ionicons.glyphMap }[] = [
  { tool: 'add', icon: 'add-circle-outline' },
  { tool: 'remove', icon: 'close-circle-outline' },
  { tool: 'join', icon: 'git-merge-outline' },
];

export default function LureSheetCutter({ photos, onImport, onClose }: Props) {
  const insets = useSafeAreaInsets();
  const window = useWindowDimensions();
  const { t } = useSettings();

  const [index, setIndex] = useState(0);
  const [stage, setStage] = useState<Stage>({ kind: 'opening' });
  const [selection, setSelection] = useState<SheetSelection | null>(null);
  /** Sélections précédentes, pour « Annuler » (la plus récente en dernier). */
  const [history, setHistory] = useState<SheetSelection[]>([]);
  const [tool, setTool] = useState<Tool>('add');
  const [zoom, setZoom] = useState(1);
  /** « Réunir » : le premier des deux cadres touchés. */
  const [joinFrom, setJoinFrom] = useState<SheetPoint | null>(null);
  // Un seul import à la fois (l'état « working » n'est visible qu'au rendu suivant).
  const busy = useRef(false);
  /** Aperçu de la photo en cours : fichier de travail, supprimé quand on la quitte. */
  const previewUri = useRef<string | null>(null);

  const visible = photos.length > 0;
  const photo = photos[index] ?? null;
  // La photo affichée EN CE MOMENT (lue après une attente : elle a pu changer).
  const shown = useRef<PickedPhoto | null>(null);
  shown.current = photo;

  // Nouvelle liste de photos : on repart de la première.
  useEffect(() => {
    setIndex(0);
  }, [photos]);

  // Ouverture de la photo en cours.
  useEffect(() => {
    if (!photo) return undefined;
    let current = true;
    setStage({ kind: 'opening' });
    setSelection(null);
    setHistory([]);
    setTool('add');
    setZoom(1);
    setJoinFrom(null);
    openLureSheet(photo.uri).then(
      (sheet) => {
        if (!current) {
          void discardSheetFiles([sheet.preview.uri]);
          return;
        }
        previewUri.current = sheet.preview.uri;
        setSelection(startSelection(sheet.scan));
        setStage({ kind: 'ready', sheet });
      },
      (e) => {
        console.warn('[LureSheet] ouverture:', e);
        if (current) setStage({ kind: 'unreadable' });
      },
    );
    return () => {
      current = false;
      // On quitte cette photo : son aperçu ne sert plus, ni la copie que le sélecteur de
      // photos en avait faite dans le cache de l'app (jamais le fichier de la galerie).
      void discardSheetFiles(previewUri.current ? [previewUri.current, photo.uri] : [photo.uri]);
      previewUri.current = null;
    };
  }, [photo]);

  const sheet = stage.kind === 'ready' || stage.kind === 'working' ? stage.sheet : null;
  const frames = useMemo(
    () => (sheet && selection ? selectionFrames(sheet.scan, selection) : []),
    [sheet, selection],
  );
  const joinFrame = useMemo(
    () => (sheet && selection && joinFrom ? frameAt(sheet.scan, selection, joinFrom) : null),
    [sheet, selection, joinFrom],
  );

  const next = () => {
    if (index + 1 < photos.length) setIndex(index + 1);
    else onClose();
  };

  /** Des cadres corrigés à la main seraient perdus : on demande avant de quitter la photo. */
  const mayLeave = async (): Promise<boolean> => {
    if (!selection || !isCorrected(selection)) return true;
    const asked = photo;
    const leave = await confirmAction({
      title: t('lureSheet.leaveTitle'),
      message: t('lureSheet.leaveBody'),
      confirmLabel: t('lureSheet.leave'),
      cancelLabel: t('common.cancel'),
      destructive: true,
    });
    // Pendant la question, la photo a pu changer ou un import démarrer : on ne touche plus à rien.
    return leave && shown.current === asked && !busy.current;
  };

  const close = async () => {
    if (busy.current) return;
    if (await mayLeave()) onClose();
  };

  /** « Passer cette photo » : rien n'en est importé. */
  const skip = async () => {
    if (busy.current) return;
    if (await mayLeave()) next();
  };

  /** Applique une correction, en gardant de quoi l'annuler. */
  const change = (to: SheetSelection) => {
    if (!selection || to === selection) return;
    setHistory((past) => [...past.slice(-199), selection]);
    setSelection(to);
  };

  const undo = () => {
    const previous = history[history.length - 1];
    if (!previous) return;
    setHistory(history.slice(0, -1));
    setSelection(previous);
    setJoinFrom(null);
  };

  // ── Un appui sur la photo ─────────────────────────────────────────────────
  const displayWidth = Math.max(1, window.width) * zoom;
  const displayHeight = sheet ? (displayWidth * sheet.preview.height) / sheet.preview.width : 0;

  const handleTap = (event: GestureResponderEvent) => {
    if (stage.kind !== 'ready' || !selection) return;
    // Position de l'appui dans la photo affichée. (Dans un navigateur, l'événement est un clic.)
    const native = event.nativeEvent as unknown as {
      locationX?: number;
      locationY?: number;
      offsetX?: number;
      offsetY?: number;
    };
    const px = native.locationX ?? native.offsetX;
    const py = native.locationY ?? native.offsetY;
    if (typeof px !== 'number' || typeof py !== 'number') return;
    const scan = stage.sheet.scan;
    const point = { x: (px * scan.width) / displayWidth, y: (py * scan.height) / displayHeight };

    if (tool === 'add') {
      change(addLureAt(scan, selection, point));
    } else if (tool === 'remove') {
      change(removeFrameAt(scan, selection, point));
    } else if (!joinFrom) {
      if (frameAt(scan, selection, point)) setJoinFrom(point);
    } else {
      change(joinFramesAt(scan, selection, joinFrom, point));
      setJoinFrom(null);
    }
  };

  const chooseTool = (value: Tool) => {
    setTool(value);
    setJoinFrom(null);
  };

  // ── Importer ──────────────────────────────────────────────────────────────
  const importFrames = async () => {
    if (busy.current || stage.kind !== 'ready' || frames.length === 0) return;
    busy.current = true;
    const current = stage.sheet;
    const mine = photo;
    // Après chaque attente : l'écran montre-t-il encore CETTE photo ? Sinon on n'y touche plus.
    const still = () => shown.current === mine;
    const show = (step: 'cut' | 'store', done: number, total: number) => {
      if (still()) setStage({ kind: 'working', sheet: current, step, done, total });
    };
    let cut: PickedPhoto[] = [];
    try {
      show('cut', 0, frames.length);
      const result = await cutLureSheet(current, frames, (done, total) => show('cut', done, total));
      cut = result.photos;
      // Rien n'a pu être découpé (stockage plein, mémoire) : ce n'est pas un import réussi.
      if (cut.length === 0) throw new Error('aucune découpe');
      show('store', 0, cut.length);
      const stored = await onImport(cut, (done, total) => show('store', done, total));
      if (stored.failed >= cut.length) throw new Error('aucune photo mise à l\'abri');
      const lost = result.failed + stored.failed;
      if (lost > 0) notify(t('lureSheet.lostTitle'), t('lureSheet.lostBody', { count: lost }));
      if (still()) next();
    } catch (e) {
      console.warn('[LureSheet] découpe:', e);
      notify(t('common.error'), t('lureSheet.cutError'));
      // L'écran reste ouvert, avec les cadres : on peut réessayer.
      if (still()) setStage({ kind: 'ready', sheet: current });
    } finally {
      // Les découpes sont des fichiers de travail : la file d'import a fait ses propres copies.
      void discardSheetFiles(cut.map((p) => p.uri));
      busy.current = false;
    }
  };

  if (!visible) return null;

  const working = stage.kind === 'working';

  return (
    <Modal visible animationType="slide" onRequestClose={() => void close()}>
      <View style={[styles.container, { paddingTop: insets.top }]}>
        {/* En-tête */}
        <View style={styles.header}>
          <TouchableOpacity
            onPress={() => void close()}
            style={styles.headerBtn}
            hitSlop={HIT_SLOP}
            disabled={working}
            accessibilityRole="button"
            accessibilityLabel={t('common.cancel')}
          >
            <Ionicons name="close" size={22} color={colors.textPrimary} />
          </TouchableOpacity>
          <View style={styles.headerTitles}>
            <Text style={styles.headerTitle}>{t('lureSheet.title')}</Text>
            {photos.length > 1 && (
              <Text style={styles.headerSubtitle}>
                {t('lureSheet.position', { index: index + 1, total: photos.length })}
              </Text>
            )}
          </View>
          <View style={styles.headerBtnSpacer} />
        </View>

        {stage.kind === 'opening' && (
          <View style={styles.centered}>
            <ActivityIndicator size="large" color={colors.accent} />
            <Text style={styles.centeredText}>{t('lureSheet.searching')}</Text>
          </View>
        )}

        {stage.kind === 'unreadable' && (
          <View style={styles.centered}>
            <Text style={styles.centeredText}>{t('lureSheet.unreadable')}</Text>
            <TouchableOpacity style={styles.secondaryBtn} onPress={() => void skip()} accessibilityRole="button">
              <Text style={styles.secondaryBtnText}>
                {index + 1 < photos.length ? t('lureSheet.skip') : t('common.close')}
              </Text>
            </TouchableOpacity>
          </View>
        )}

        {sheet && (
          <>
            {/* Outils */}
            <View style={styles.tools}>
              {TOOLS.map((item) => {
                const active = tool === item.tool;
                return (
                  <TouchableOpacity
                    key={item.tool}
                    style={[styles.tool, active && styles.toolActive]}
                    onPress={() => chooseTool(item.tool)}
                    disabled={working}
                    activeOpacity={0.8}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                  >
                    <Ionicons name={item.icon} size={18} color={active ? colors.bg : colors.textPrimary} />
                    <Text style={[styles.toolText, active && styles.toolTextActive]}>
                      {t(`lureSheet.tool.${item.tool}`)}
                    </Text>
                  </TouchableOpacity>
                );
              })}
              <TouchableOpacity
                style={[styles.tool, styles.undo, history.length === 0 && styles.btnDisabled]}
                onPress={undo}
                disabled={working || history.length === 0}
                activeOpacity={0.8}
                accessibilityRole="button"
                accessibilityLabel={t('lureSheet.undo')}
                testID="lure-sheet-undo"
              >
                <Ionicons name="arrow-undo" size={18} color={colors.textPrimary} />
              </TouchableOpacity>
            </View>
            <Text style={styles.hint}>
              {tool === 'join' && joinFrom
                ? t('lureSheet.hint.joinSecond')
                : frames.length === 0 && tool === 'add'
                  ? t('lureSheet.hint.none')
                  : t(`lureSheet.hint.${tool}`)}
            </Text>

            {/* La photo et ses cadres */}
            <ScrollView style={styles.photoArea} contentContainerStyle={styles.photoContent}>
              <ScrollView horizontal scrollEnabled={zoom > 1} showsHorizontalScrollIndicator={zoom > 1}>
                <View style={{ width: displayWidth, height: displayHeight }}>
                  <Image
                    source={{ uri: sheet.preview.uri }}
                    style={{ width: displayWidth, height: displayHeight }}
                    resizeMode="stretch"
                  />
                  {frames.map((frame) => (
                    <View
                      key={frame.id}
                      pointerEvents="none"
                      testID="lure-sheet-frame"
                      style={[
                        styles.frame,
                        frame.manual && styles.frameManual,
                        joinFrame?.id === frame.id && styles.framePicked,
                        {
                          left: (frame.x * displayWidth) / sheet.scan.width,
                          top: (frame.y * displayHeight) / sheet.scan.height,
                          width: (frame.width * displayWidth) / sheet.scan.width,
                          height: (frame.height * displayHeight) / sheet.scan.height,
                        },
                      ]}
                    />
                  ))}
                  {/* Les appuis sont lus sur une couche posée par-dessus : leur position est celle dans la photo. */}
                  <Pressable
                    style={StyleSheet.absoluteFill}
                    onPress={handleTap}
                    disabled={working}
                    accessibilityLabel={t('lureSheet.photoLabel')}
                    testID="lure-sheet-photo"
                  />
                </View>
              </ScrollView>
            </ScrollView>

            {/* Pied : compte, actions */}
            <View style={[styles.footer, { paddingBottom: spacing.md + insets.bottom }]}>
              {working ? (
                <View style={styles.progressRow}>
                  <ActivityIndicator size="small" color={colors.accent} />
                  <Text style={styles.progressText}>
                    {stage.step === 'cut'
                      ? t('lureSheet.cutting', { done: stage.done, total: stage.total })
                      : t('lureImport.preparing', { done: stage.done, total: stage.total })}
                  </Text>
                </View>
              ) : (
                <>
                  <View style={styles.footerRow}>
                    {/* Ces deux actions s'annulent comme les autres (« Annuler ») : pas de question. */}
                    <TouchableOpacity
                      onPress={() => {
                        change(startSelection(sheet.scan));
                        setJoinFrom(null);
                      }}
                      hitSlop={HIT_SLOP}
                      accessibilityRole="button"
                    >
                      <Text style={styles.linkText}>{t('lureSheet.reset')}</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      onPress={() => {
                        change(clearSelection(sheet.scan));
                        setJoinFrom(null);
                      }}
                      hitSlop={HIT_SLOP}
                      accessibilityRole="button"
                    >
                      <Text style={styles.linkText}>{t('lureSheet.clear')}</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      onPress={() => setZoom(ZOOMS[(ZOOMS.indexOf(zoom) + 1) % ZOOMS.length])}
                      hitSlop={HIT_SLOP}
                      accessibilityRole="button"
                    >
                      <Text style={styles.linkText}>
                        {zoom === ZOOMS[ZOOMS.length - 1]
                          ? t('lureSheet.zoomOut')
                          : zoom > 1
                            ? t('lureSheet.zoomMore')
                            : t('lureSheet.zoomIn')}
                      </Text>
                    </TouchableOpacity>
                  </View>
                  <TouchableOpacity
                    style={[styles.primaryBtn, frames.length === 0 && styles.btnDisabled]}
                    onPress={() => void importFrames()}
                    disabled={frames.length === 0}
                    activeOpacity={0.8}
                    accessibilityRole="button"
                  >
                    <Text style={styles.primaryBtnText}>
                      {frames.length === 1
                        ? t('lureSheet.importOne')
                        : t('lureSheet.import', { count: frames.length })}
                    </Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    onPress={() => void skip()}
                    style={styles.skipBtn}
                    hitSlop={HIT_SLOP}
                    accessibilityRole="button"
                  >
                    <Text style={styles.linkText}>
                      {index + 1 < photos.length ? t('lureSheet.skip') : t('lureSheet.skipLast')}
                    </Text>
                  </TouchableOpacity>
                </>
              )}
            </View>
          </>
        )}
      </View>
    </Modal>
  );
}

const HIT_SLOP = { top: 8, bottom: 8, left: 8, right: 8 };

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  headerBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.full,
    backgroundColor: colors.surface,
  },
  headerBtnSpacer: {
    width: 36,
  },
  headerTitles: {
    alignItems: 'center',
  },
  headerTitle: {
    ...typography.h3,
    color: colors.textPrimary,
  },
  headerSubtitle: {
    fontSize: 12,
    color: colors.textMuted,
  },
  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.md,
    padding: spacing.xl,
  },
  centeredText: {
    ...typography.bodySmall,
    color: colors.textMuted,
    textAlign: 'center',
  },
  tools: {
    flexDirection: 'row',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.md,
  },
  tool: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 10,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  toolActive: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  // Largeur fixe. (Pas de `flex: 0` : dans un navigateur il réduit le bouton à rien.)
  undo: {
    flexGrow: 0,
    flexShrink: 0,
    flexBasis: 46,
    width: 46,
  },
  toolText: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  toolTextActive: {
    color: colors.bg,
  },
  hint: {
    fontSize: 13,
    lineHeight: 18,
    color: colors.textMuted,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    minHeight: 18 * 2 + spacing.sm * 2,
  },
  photoArea: {
    flex: 1,
    backgroundColor: '#000',
  },
  photoContent: {
    flexGrow: 1,
  },
  frame: {
    position: 'absolute',
    borderWidth: 2,
    borderColor: colors.accent,
    borderRadius: 3,
  },
  frameManual: {
    borderColor: colors.warning,
  },
  framePicked: {
    borderColor: '#FFFFFF',
    borderWidth: 3,
  },
  footer: {
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  footerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  linkText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.accent,
  },
  primaryBtn: {
    alignItems: 'center',
    paddingVertical: 14,
    borderRadius: radius.md,
    backgroundColor: colors.accent,
  },
  primaryBtnText: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.bg,
  },
  secondaryBtn: {
    alignItems: 'center',
    paddingVertical: 12,
    paddingHorizontal: spacing.xl,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  secondaryBtnText: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  btnDisabled: {
    opacity: 0.5,
  },
  skipBtn: {
    alignItems: 'center',
    paddingVertical: 4,
  },
  progressRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.md,
  },
  progressText: {
    ...typography.bodySmall,
    color: colors.textPrimary,
  },
});
