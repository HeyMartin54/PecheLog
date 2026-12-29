import { Ionicons } from '@expo/vector-icons';
import * as ImagePicker from 'expo-image-picker';
import { useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Image,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import LureFormModal, { type LureFormReview } from '@/components/LureFormModal';
import LureSheetCutter from '@/components/LureSheetCutter';
import { useSettings } from '@/contexts/SettingsContext';
import { notify } from '@/lib/dialogs';
import { lureOutcomeNotice, useLureBox, type LureOutcome } from '@/lib/hooks/useLureBox';
import { AUTO_ANALYSIS_ATTEMPTS, MAX_ANALYSIS_ATTEMPTS, useLureDrafts, type LureDrafts } from '@/lib/hooks/useLureDrafts';
import { publicLureMediaUrl } from '@/lib/lureCatalog';
import {
  draftConfidence,
  draftPrefill,
  draftProposedName,
  noSuggestionReason,
  type DraftFailure,
  type LurePhotoDraft,
} from '@/lib/lureDrafts';
import type { IntakeItem, PickedPhoto } from '@/lib/lureIntake';
import {
  formatDepthRange,
  formatSpeciesList,
  formatSpeedRange,
  type CatalogLure,
  type LureDraft,
} from '@/lib/lureSpecs';
import { resolveMediaUri } from '@/lib/offlineQueue';
import { colors, radius, spacing, typography } from '@/lib/theme';

// ─── Leurres par photo ────────────────────────────────────────────────────────
// Le pêcheur choisit les photos de ses leurres (plusieurs à la fois). Une photo qui
// montre plusieurs leurres est d'abord DÉCOUPÉE (components/LureSheetCutter.tsx) :
// une photo par leurre. Ensuite, chaque photo de leurre :
//   1. est mise à l'abri sur l'appareil et envoyée en arrière-plan (« En attente
//      d'envoi ») — cela marche aussi sans réseau, l'envoi se fera plus tard ;
//   2. devient une photo « À vérifier » : l'IA propose une fiche ;
//   3. s'ouvre dans le formulaire, pré-rempli : le pêcheur corrige, puis enregistre
//      (le leurre rejoint sa boîte et le catalogue commun) ou écarte la photo.
// L'IA est un plus : sans elle, la fiche se remplit à la main.

/** Photos par sélection : au-delà, le sélecteur du téléphone copie trop de fichiers d'un coup. */
const PICK_LIMIT = 40;
/** Photos de plusieurs leurres par sélection : chacune se découpe à l'écran, l'une après l'autre. */
const SHEET_PICK_LIMIT = 10;

const FAILURE_KEY: Record<DraftFailure, string> = {
  offline: 'offline',
  network: 'network',
  no_session: 'no_session',
  unavailable: 'unavailable',
  not_found: 'not_found',
  too_many_drafts: 'error',
  refused: 'error',
  error: 'error',
};

/** Où en est une photo à vérifier, du point de vue de l'utilisateur. */
type Stage =
  | 'proposal' // l'IA a proposé une fiche
  | 'analyzing' // demande en cours
  | 'queued' // son tour viendra
  | 'several_lures'
  | 'no_lure'
  | 'no_proposal' // analysée, rien à proposer
  | 'failed' // analyse impossible pour l'instant (peut être redemandée)
  | 'no_ai'; // l'IA n'est pas disponible : fiche à la main

function stageOf(draft: LurePhotoDraft, drafts: LureDrafts): Stage {
  if (draftPrefill(draft)) return 'proposal';
  if (drafts.analyzingIds.includes(draft.id)) return 'analyzing';
  if (draft.ai_status === 'empty') {
    const reason = noSuggestionReason(draft);
    return reason === 'several_lures' || reason === 'no_lure' ? reason : 'no_proposal';
  }
  if (draft.ai_status === 'failed') return 'failed';
  if (drafts.ai === 'unavailable' || drafts.ai === 'quota' || !drafts.canSend) return 'no_ai';
  // Essais automatiques épuisés sans résultat (réponses perdues) : à redemander à la main.
  if (draft.ai_attempts >= AUTO_ANALYSIS_ATTEMPTS) return 'failed';
  return 'queued';
}

export default function LureImportScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { t } = useSettings();
  const drafts = useLureDrafts();
  const box = useLureBox();

  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [pulling, setPulling] = useState(false);
  // Photo ouverte dans le formulaire. Une COPIE : le formulaire reste ouvert jusqu'à
  // la photo suivante, même une fois celle-ci publiée et sortie de la liste (sinon il
  // se fermerait puis se rouvrirait entre deux photos).
  const [selected, setSelected] = useState<LurePhotoDraft | null>(null);
  // Sa version à jour : la proposition de l'IA peut arriver pendant que le formulaire est ouvert.
  const current = selected ? (drafts.drafts.find((d) => d.id === selected.id) ?? selected) : null;
  // Ce que le formulaire montre EN CE MOMENT (lu après une attente : il a pu changer).
  const shownId = useRef<string | null>(null);
  shownId.current = selected?.id ?? null;
  // Un seul ajout à la fois (deux appuis rapprochés ouvriraient deux sélecteurs).
  const adding = useRef(false);
  // Photos de plusieurs leurres en cours de découpe (liste vide : l'écran de découpe est fermé).
  const [sheets, setSheets] = useState<PickedPhoto[]>([]);

  // ── Ajouter des photos ────────────────────────────────────────────────────
  const addPhotos = async (photos: PickedPhoto[]) => {
    if (photos.length === 0) return;
    setProgress({ done: 0, total: photos.length });
    try {
      const result = await drafts.addPhotos(photos, (done, total) => setProgress({ done, total }));
      if (result.failed > 0) {
        notify(t('lureImport.unreadableTitle'), t('lureImport.unreadableBody', { count: result.failed }));
      }
    } finally {
      setProgress(null);
    }
  };

  const pickFromLibrary = async () => {
    if (adding.current) return;
    adding.current = true;
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsMultipleSelection: true,
        selectionLimit: PICK_LIMIT,
        // Pas de recompression ici : la photo est préparée par l'app (lib/lurePhoto.ts).
        quality: 1,
        exif: false,
      });
      if (!result.canceled) {
        await addPhotos(result.assets.map((a) => ({ uri: a.uri, width: a.width, height: a.height })));
      }
    } catch (e) {
      console.warn('[LureImport] sélection:', e);
      notify(t('common.error'), t('lureForm.photoError'));
    } finally {
      adding.current = false;
    }
  };

  /** Photos de plusieurs leurres : elles passent d'abord par l'écran de découpe. */
  const pickSheets = async () => {
    if (adding.current) return;
    adding.current = true;
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsMultipleSelection: true,
        selectionLimit: SHEET_PICK_LIMIT,
        // La photo entière, sans recompression : chaque leurre n'en occupe qu'une petite partie.
        quality: 1,
        exif: false,
      });
      if (!result.canceled && result.assets.length > 0) {
        setSheets(result.assets.map((a) => ({ uri: a.uri, width: a.width, height: a.height })));
      }
    } catch (e) {
      console.warn('[LureImport] sélection:', e);
      notify(t('common.error'), t('lureForm.photoError'));
    } finally {
      adding.current = false;
    }
  };

  /** Les leurres découpés d'une photo entrent dans la file d'import, comme toute photo de leurre. */
  const importSheetLures = async (photos: PickedPhoto[], onProgress: (done: number, total: number) => void) => {
    const result = await drafts.addPhotos(photos, onProgress);
    return { failed: result.failed };
  };

  const takePhoto = async () => {
    if (adding.current) return;
    adding.current = true;
    try {
      const { status } = await ImagePicker.requestCameraPermissionsAsync();
      if (status !== 'granted') {
        notify(t('detail.permDenied'), t('detail.cameraPerm'));
        return;
      }
      const result = await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 1, exif: false });
      if (!result.canceled && result.assets[0]) {
        const a = result.assets[0];
        await addPhotos([{ uri: a.uri, width: a.width, height: a.height }]);
      }
    } catch (e) {
      console.warn('[LureImport] photo:', e);
      notify(t('common.error'), t('lureForm.photoError'));
    } finally {
      adding.current = false;
    }
  };

  // ── Vérifier une photo ────────────────────────────────────────────────────
  /** Après un enregistrement ou un rejet : la photo suivante s'ouvre, sinon le formulaire se ferme. */
  const advance = (fromId: string) => {
    // Seulement si le formulaire montre encore cette photo : entre-temps il a pu être
    // fermé, ou rouvert sur une autre — on ne le déplace pas sous les doigts.
    if (shownId.current !== fromId) return;
    const list = drafts.drafts;
    const index = list.findIndex((d) => d.id === fromId);
    const next = index >= 0 ? (list[index + 1] ?? list[index - 1] ?? null) : null;
    setSelected(next);
  };

  const finish = (draft: LurePhotoDraft, outcome: LureOutcome): boolean => {
    const notice = lureOutcomeNotice(outcome, t);
    if (notice) notify(notice.title, notice.body);
    // « draft_gone » : la photo a déjà été traitée ailleurs — elle n'est plus à vérifier.
    // Tout autre refus laisse le formulaire ouvert, avec ce qui y a été saisi.
    if (!outcome.ok && outcome.reason !== 'draft_gone') return false;
    advance(draft.id);
    return true;
  };

  const handleSave = async (lureDraft: LureDraft, options: { linkLureId?: string | null }) => {
    if (!selected) return false;
    return finish(selected, await drafts.publish(selected, lureDraft, { linkLureId: options.linkLureId }));
  };

  const handleUseExisting = async (catalogLure: CatalogLure) => {
    if (!selected) return false;
    return finish(selected, await drafts.publishToExisting(selected, catalogLure));
  };

  const handleReject = async () => {
    if (!selected) return;
    const draft = selected;
    const result = await drafts.reject(draft);
    if (!result.ok) {
      const key = FAILURE_KEY[result.reason];
      notify(t(`lureBox.fail.${key}.title`), t(`lureBox.fail.${key}.body`));
      return;
    }
    advance(draft.id);
  };

  const review: LureFormReview | undefined = current
    ? {
        key: current.id,
        photoUrl: publicLureMediaUrl(current.storage_path),
        prefill: draftPrefill(current),
        notice: reviewNotice(stageOf(current, drafts), current, t),
        // Mes leurres pas encore reliés au catalogue : cette photo est peut-être celle de l'un d'eux.
        linkCandidates: box.lures.filter((l) => !l.catalog_lure_id),
        onReject: handleReject,
      }
    : undefined;

  const pullToRefresh = async () => {
    setPulling(true);
    try {
      await drafts.refresh();
    } finally {
      setPulling(false);
    }
  };

  // ── Lignes ────────────────────────────────────────────────────────────────
  const renderIntake = (item: IntakeItem) => {
    const uri = resolveMediaUri(item.uri);
    return (
      <View key={item.id} style={styles.row}>
        {uri ? (
          <Image source={{ uri }} style={styles.thumb} resizeMode="cover" resizeMethod="resize" />
        ) : (
          <View style={styles.thumb} />
        )}
        <View style={styles.rowInfo}>
          <Text style={[styles.rowTitle, !!item.error && styles.rowTitleError]} numberOfLines={2}>
            {item.error ? t(`lureImport.err.${item.error}`) : t('lureImport.waiting')}
          </Text>
        </View>
        {item.error ? (
          <View style={styles.rowActions}>
            {item.error !== 'file_missing' && (
              <TouchableOpacity onPress={() => void drafts.retryPhoto(item)} hitSlop={HIT_SLOP}>
                <Text style={styles.actionText}>{t('lureImport.retry')}</Text>
              </TouchableOpacity>
            )}
            <TouchableOpacity onPress={() => void drafts.removePhoto(item)} hitSlop={HIT_SLOP}>
              <Text style={[styles.actionText, styles.actionDanger]}>{t('lureImport.remove')}</Text>
            </TouchableOpacity>
          </View>
        ) : (
          <ActivityIndicator size="small" color={colors.textMuted} />
        )}
      </View>
    );
  };

  const renderDraft = (draft: LurePhotoDraft) => {
    const stage = stageOf(draft, drafts);
    const prefill = draftPrefill(draft);

    let title: string;
    let subtitle: string | null = null;
    switch (stage) {
      case 'proposal':
        // Sans marque ni modèle, une grosseur ou une couleur seule n'est pas un nom.
        title =
          prefill && (prefill.brand || prefill.model)
            ? draftProposedName(draft) || t('lureImport.unidentified')
            : t('lureImport.unidentified');
        subtitle = prefill
          ? [
              prefill.category,
              formatDepthRange(prefill.depthMinM, prefill.depthMaxM, t),
              formatSpeedRange(prefill.speedMinKmh, prefill.speedMaxKmh, t),
              formatSpeciesList(prefill.targetSpecies),
            ]
              .filter(Boolean)
              .join(' · ') || null
          : null;
        break;
      case 'analyzing':
        title = t('lureImport.analyzing');
        break;
      case 'queued':
        title = t('lureImport.queued');
        break;
      case 'several_lures':
        title = t('lureImport.reason.several_lures');
        subtitle = t('lureImport.severalHint');
        break;
      case 'no_lure':
        title = t('lureImport.reason.no_lure');
        subtitle = t('lureImport.fillByHand');
        break;
      case 'no_proposal':
        title = t('lureImport.reason.other');
        subtitle = t('lureImport.fillByHand');
        break;
      case 'failed':
        title = t('lureImport.failed');
        subtitle = t('lureImport.fillByHand');
        break;
      default:
        title = t('lureImport.noProposal');
        subtitle = t('lureImport.fillByHand');
    }
    // Une analyse en échec peut être redemandée (le serveur en accepte un nombre limité par photo).
    const canRetry = stage === 'failed' && drafts.canSend && draft.ai_attempts < MAX_ANALYSIS_ATTEMPTS;

    return (
      <TouchableOpacity
        key={draft.id}
        style={styles.row}
        onPress={() => setSelected(draft)}
        activeOpacity={0.8}
        accessibilityRole="button"
      >
        <Image
          source={{ uri: publicLureMediaUrl(draft.storage_path) }}
          style={styles.thumb}
          resizeMode="cover"
          resizeMethod="resize"
        />
        <View style={styles.rowInfo}>
          <Text style={[styles.rowTitle, stage !== 'proposal' && styles.rowTitleMuted]} numberOfLines={1}>
            {title}
          </Text>
          {!!subtitle && (
            <Text style={[styles.rowSubtitle, stage !== 'proposal' && styles.rowSubtitleMuted]} numberOfLines={2}>
              {subtitle}
            </Text>
          )}
          {stage === 'proposal' && (
            <View style={styles.badges}>
              {!!draft.suggested_lure_id && (
                <View style={styles.badge}>
                  <Text style={styles.badgeText}>{t('lureImport.inCatalog')}</Text>
                </View>
              )}
              {draftConfidence(draft) !== 'high' && (
                <View style={[styles.badge, styles.badgeWarn]}>
                  <Text style={[styles.badgeText, styles.badgeWarnText]}>{t('lureImport.unsure')}</Text>
                </View>
              )}
            </View>
          )}
        </View>
        {stage === 'analyzing' ? (
          <ActivityIndicator size="small" color={colors.accent} />
        ) : canRetry ? (
          <TouchableOpacity onPress={() => drafts.retryAnalysis(draft)} hitSlop={HIT_SLOP} accessibilityRole="button">
            <Text style={styles.actionText}>{t('lureImport.retry')}</Text>
          </TouchableOpacity>
        ) : (
          <Ionicons name="chevron-forward" size={18} color={colors.textMuted} />
        )}
      </TouchableOpacity>
    );
  };

  // ── Bandeaux d'état ───────────────────────────────────────────────────────
  const waiting = drafts.intake.filter((i) => !i.error).length;
  const banners: { key: string; text: string; action?: { label: string; onPress: () => void } }[] = [];
  if (drafts.available === false) {
    banners.push({ key: 'notReady', text: t('lureImport.notReady') });
  } else if (!drafts.canSend && (waiting > 0 || drafts.drafts.length > 0)) {
    banners.push({ key: 'noSession', text: t('lureImport.noSession') });
  } else if (waiting > 0 && (drafts.intakeStopped === 'offline' || drafts.intakeStopped === 'network')) {
    banners.push({ key: 'offline', text: t('lureImport.offline') });
  }
  if (drafts.drafts.length > 0 && drafts.ai === 'unavailable') {
    banners.push({
      key: 'ai',
      text: t('lureImport.aiUnavailable'),
      action: { label: t('lureImport.retry'), onPress: () => drafts.retryAnalysis() },
    });
  } else if (drafts.drafts.length > 0 && drafts.ai === 'quota') {
    banners.push({ key: 'quota', text: t('lureImport.aiQuota') });
  }

  const nothingYet = drafts.intake.length === 0 && drafts.drafts.length === 0;

  return (
    <View style={[styles.container, { paddingTop: insets.top }]}>
      {/* En-tête */}
      <View style={styles.header}>
        <TouchableOpacity
          onPress={() => router.back()}
          style={styles.backBtn}
          hitSlop={HIT_SLOP}
          accessibilityRole="button"
          accessibilityLabel={t('common.back')}
        >
          <Ionicons name="chevron-back" size={22} color={colors.textPrimary} />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>{t('lureImport.title')}</Text>
        <View style={styles.headerSpacer} />
      </View>

      {/* Une liste « virtualisée » : un lot peut compter des centaines de photos. */}
      <FlatList
        data={drafts.drafts}
        keyExtractor={(draft) => draft.id}
        renderItem={({ item }) => <View style={styles.listItem}>{renderDraft(item)}</View>}
        contentContainerStyle={[styles.content, { paddingBottom: spacing.xl + insets.bottom }]}
        showsVerticalScrollIndicator={false}
        initialNumToRender={12}
        refreshing={pulling}
        onRefresh={() => void pullToRefresh()}
        ListHeaderComponent={
          <View style={styles.listHeader}>
            <Text style={styles.intro}>{t('lureImport.intro')}</Text>
            <Text style={styles.intro}>{t('lureImport.sheetNote')}</Text>
            <Text style={styles.intro}>{t('lureImport.sharedNote')}</Text>

            <View style={styles.buttons}>
              <TouchableOpacity
                style={[styles.primaryBtn, !!progress && styles.btnDisabled]}
                onPress={() => void pickFromLibrary()}
                activeOpacity={0.8}
                disabled={!!progress || !drafts.canImport}
                accessibilityRole="button"
              >
                <Text style={styles.primaryBtnText}>🖼  {t('lureImport.pick')}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.secondaryBtn, !!progress && styles.btnDisabled]}
                onPress={() => void pickSheets()}
                activeOpacity={0.8}
                disabled={!!progress || !drafts.canImport}
                accessibilityRole="button"
              >
                <Text style={styles.secondaryBtnText}>✂️  {t('lureImport.cutPhotos')}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.secondaryBtn, !!progress && styles.btnDisabled]}
                onPress={() => void takePhoto()}
                activeOpacity={0.8}
                disabled={!!progress || !drafts.canImport}
                accessibilityRole="button"
              >
                <Text style={styles.secondaryBtnText}>📷  {t('lureImport.camera')}</Text>
              </TouchableOpacity>
            </View>

            {!!progress && (
              <View style={styles.progressRow}>
                <ActivityIndicator size="small" color={colors.accent} />
                <Text style={styles.progressText}>
                  {t('lureImport.preparing', { done: progress.done, total: progress.total })}
                </Text>
              </View>
            )}

            {banners.map((banner) => (
              <View key={banner.key} style={styles.banner}>
                <Text style={styles.bannerText}>{banner.text}</Text>
                {!!banner.action && (
                  <TouchableOpacity onPress={banner.action.onPress} hitSlop={HIT_SLOP}>
                    <Text style={styles.actionText}>{banner.action.label}</Text>
                  </TouchableOpacity>
                )}
              </View>
            ))}

            {drafts.intake.length > 0 && (
              <>
                <Text style={styles.sectionTitle}>
                  {t('lureImport.sectionSending', { count: drafts.intake.length })}
                </Text>
                {drafts.intake.map(renderIntake)}
              </>
            )}

            {drafts.drafts.length > 0 && (
              <>
                <Text style={styles.sectionTitle}>
                  {t('lureImport.sectionReview', { count: drafts.drafts.length })}
                </Text>
                <Text style={styles.sectionHint}>{t('lureImport.reviewHint')}</Text>
              </>
            )}
          </View>
        }
        ListEmptyComponent={
          nothingYet && !drafts.loading && !progress ? (
            <View style={styles.emptyState}>
              <Text style={styles.emptyIcon}>🪝</Text>
              <Text style={styles.emptyText}>{t('lureImport.empty')}</Text>
            </View>
          ) : null
        }
      />

      <LureSheetCutter photos={sheets} onImport={importSheetLures} onClose={() => setSheets([])} />

      <LureFormModal
        visible={!!selected}
        review={review}
        onSave={handleSave}
        onUseExisting={handleUseExisting}
        onClose={() => setSelected(null)}
      />
    </View>
  );
}

/** Message en tête du formulaire : d'où viennent les valeurs, et quoi vérifier. */
function reviewNotice(stage: Stage, draft: LurePhotoDraft, t: (key: string) => string): string {
  switch (stage) {
    case 'proposal':
      return draftConfidence(draft) === 'high' ? t('lureImport.notice.ai') : t('lureImport.notice.aiUnsure');
    case 'analyzing':
    case 'queued':
      return t('lureImport.notice.pending');
    case 'several_lures':
      return t('lureImport.notice.several');
    case 'no_lure':
      return t('lureImport.notice.noLure');
    default:
      return t('lureImport.notice.none');
  }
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
  headerTitle: {
    ...typography.h3,
    color: colors.textPrimary,
  },
  backBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.full,
    backgroundColor: colors.surface,
  },
  headerSpacer: {
    width: 36,
  },
  content: {
    padding: spacing.lg,
  },
  listHeader: {
    gap: spacing.md,
  },
  listItem: {
    marginTop: spacing.md,
  },
  intro: {
    ...typography.bodySmall,
    color: colors.textMuted,
  },
  buttons: {
    gap: spacing.sm,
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
    paddingVertical: 13,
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
  progressRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  progressText: {
    ...typography.bodySmall,
    color: colors.textPrimary,
  },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.warningSubtle,
    borderWidth: 1,
    borderColor: colors.warning,
  },
  bannerText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 19,
    color: colors.textPrimary,
  },
  sectionTitle: {
    ...typography.caption,
    color: colors.textMuted,
    marginTop: spacing.md,
  },
  sectionHint: {
    ...typography.bodySmall,
    color: colors.textSubtle,
    marginTop: -spacing.sm,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    padding: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  thumb: {
    width: 64,
    height: 64,
    borderRadius: radius.sm,
    backgroundColor: colors.surface2,
  },
  rowInfo: {
    flex: 1,
    gap: 2,
  },
  rowTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  rowTitleMuted: {
    fontWeight: '500',
    color: colors.textMuted,
  },
  rowTitleError: {
    color: colors.error,
  },
  rowSubtitle: {
    fontSize: 12,
    color: colors.accent,
  },
  rowSubtitleMuted: {
    color: colors.textSubtle,
  },
  rowActions: {
    alignItems: 'flex-end',
    gap: spacing.sm,
  },
  actionText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.accent,
  },
  actionDanger: {
    color: colors.error,
  },
  badges: {
    flexDirection: 'row',
    gap: spacing.xs,
  },
  badge: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: radius.full,
    backgroundColor: colors.accentSubtle,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.accent,
  },
  badgeWarn: {
    backgroundColor: colors.warningSubtle,
  },
  badgeWarnText: {
    color: colors.warning,
  },
  emptyState: {
    alignItems: 'center',
    paddingVertical: spacing.xxl,
    gap: spacing.sm,
  },
  emptyIcon: {
    fontSize: 36,
  },
  emptyText: {
    ...typography.bodySmall,
    color: colors.textMuted,
    textAlign: 'center',
  },
});
