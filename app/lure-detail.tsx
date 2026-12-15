import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import LureFormModal from '@/components/LureFormModal';
import LureSpecsView from '@/components/LureSpecsView';
import { useSettings } from '@/contexts/SettingsContext';
import { loadCatchesCache } from '@/lib/catchCache';
import { confirmAction, notify } from '@/lib/dialogs';
import { lureOutcomeNotice, useLureBox } from '@/lib/hooks/useLureBox';
import { useSpeciesColors } from '@/lib/hooks/useSpeciesColors';
import {
  catalogPhotoUrl,
  fetchCatchesForLure,
  getCatalogLure,
  lurePhotoUrl,
} from '@/lib/lureCatalog';
import {
  computeLureStats,
  formatDepthRange,
  formatNumber,
  formatSpeedRange,
  metersToFeet,
  type CatalogLure,
  type LureDraft,
  type LureStats,
} from '@/lib/lureSpecs';
import { colors, radius, spacing, typography } from '@/lib/theme';

// ─── Détail d'un leurre ───────────────────────────────────────────────────────
// Deux entrées :
//   • ?userLureId=…  → un leurre de MA boîte (lu du cache : fonctionne hors-ligne)
//   • ?catalogId=…   → une fiche du catalogue commun ; si elle est déjà dans ma
//                      boîte, c'est mon leurre qui est affiché
//
// Deux sources pour « à quelle profondeur, à quelle vitesse, pour quelle espèce » :
//   • Caractéristiques : valeurs de référence de la fiche (partagées)
//   • Mes résultats    : ce que disent MES prises enregistrées avec ce leurre

type RemoteState = 'idle' | 'loading' | 'ready' | 'missing' | 'offline' | 'unavailable' | 'error';

export default function LureDetailScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { t, locale, fmtWeight, fmtLength } = useSettings();
  const { getColor } = useSpeciesColors();
  const { userLureId, catalogId } = useLocalSearchParams<{ userLureId?: string; catalogId?: string }>();
  const box = useLureBox();

  const [formVisible, setFormVisible] = useState(false);
  const [formPublishing, setFormPublishing] = useState(false);
  const [busy, setBusy] = useState(false);

  // 1) Le leurre dans ma boîte (par son id, ou par sa fiche quand on arrive du catalogue).
  const boxLure = useMemo(
    () =>
      box.lures.find(
        (l) => (!!userLureId && l.id === userLureId) || (!!catalogId && l.catalog_lure_id === catalogId),
      ) ?? null,
    [box.lures, userLureId, catalogId],
  );

  // 2) Sinon, la fiche du catalogue, lue en ligne.
  const [remoteCatalog, setRemoteCatalog] = useState<CatalogLure | null>(null);
  const [remoteState, setRemoteState] = useState<RemoteState>('idle');
  const needsRemote = !boxLure && !!catalogId && !box.loading;

  useEffect(() => {
    if (!needsRemote || !catalogId) return;
    let cancelled = false;
    setRemoteState('loading');
    (async () => {
      const result = await getCatalogLure(catalogId);
      if (cancelled) return;
      if (!result.ok) {
        setRemoteState(result.reason);
      } else if (!result.lure) {
        setRemoteState('missing');
      } else {
        setRemoteCatalog(result.lure);
        setRemoteState('ready');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [needsRemote, catalogId]);

  const catalog: CatalogLure | null = boxLure ? (boxLure.catalog ?? null) : remoteCatalog;

  // ── Mes résultats : cache d'abord (hors-ligne), puis lecture en ligne ──────
  const [stats, setStats] = useState<LureStats | null>(null);
  const statsUserId = box.userId;
  const statsLureName = boxLure?.name ?? null;
  const canReadOnline = box.canWrite;

  useEffect(() => {
    if (!statsUserId || !statsLureName) {
      setStats(null);
      return;
    }
    let cancelled = false;
    (async () => {
      const cached = await loadCatchesCache(statsUserId);
      if (cancelled) return;
      setStats(computeLureStats(cached ?? [], statsLureName));
      if (!canReadOnline) return;
      const fresh = await fetchCatchesForLure(statsUserId, statsLureName);
      if (cancelled || !fresh) return;
      setStats(computeLureStats(fresh, statsLureName));
    })();
    return () => {
      cancelled = true;
    };
  }, [statsUserId, statsLureName, canReadOnline]);

  // ── Actions ───────────────────────────────────────────────────────────────
  const openForm = (publish: boolean) => {
    setFormPublishing(publish);
    setFormVisible(true);
  };

  const handleSave = async (draft: LureDraft, options: { publish: boolean }) => {
    if (!boxLure) return false;
    const outcome = await box.saveLure(boxLure, draft, options);
    const notice = lureOutcomeNotice(outcome, t);
    if (notice) notify(notice.title, notice.body);
    if (!outcome.ok) return false;
    setFormVisible(false);
    return true;
  };

  const removeFromBox = async () => {
    if (!boxLure) return;
    setFormVisible(false);
    setBusy(true);
    const result = await box.removeLure(boxLure);
    setBusy(false);
    const notice = lureOutcomeNotice(result, t);
    if (notice) notify(notice.title, notice.body);
    if (result.ok) router.back();
  };

  const confirmRemove = async () => {
    if (!boxLure || busy) return;
    const linked = !!boxLure.catalog_lure_id;
    const confirmed = await confirmAction({
      title: linked ? t('lureForm.removeFromBox') : t('lureForm.delete'),
      message: linked
        ? t('lureForm.removeConfirm', { name: boxLure.name })
        : t('lureForm.deleteConfirm', { name: boxLure.name }),
      confirmLabel: linked ? t('lureForm.removeConfirmButton') : t('common.delete'),
      cancelLabel: t('common.cancel'),
      destructive: true,
    });
    if (confirmed) await removeFromBox();
  };

  const addToBox = async () => {
    if (!catalogId || busy) return;
    setBusy(true);
    const outcome = await box.addFromCatalog(catalogId);
    setBusy(false);
    const notice = lureOutcomeNotice(outcome, t);
    if (notice) notify(notice.title, notice.body);
    // En cas de succès, `boxLure` est trouvé au prochain rendu : l'écran bascule
    // tout seul sur « mon leurre ».
  };

  // ── Rendu ─────────────────────────────────────────────────────────────────
  const header = (
    <View style={styles.header}>
      <TouchableOpacity
        onPress={() => router.back()}
        style={styles.backBtn}
        hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
        accessibilityRole="button"
        accessibilityLabel={t('common.back')}
      >
        <Ionicons name="chevron-back" size={22} color={colors.textPrimary} />
      </TouchableOpacity>
      <Text style={styles.headerTitle}>{t('lureDetail.title')}</Text>
      {boxLure ? (
        <TouchableOpacity
          onPress={() => openForm(false)}
          style={styles.headerAction}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          accessibilityRole="button"
          accessibilityLabel={t('lureDetail.edit')}
        >
          <Ionicons name="create-outline" size={22} color={colors.accent} />
        </TouchableOpacity>
      ) : (
        <View style={styles.headerAction} />
      )}
    </View>
  );

  const waiting = box.loading || (needsRemote && (remoteState === 'idle' || remoteState === 'loading'));
  const nothingToShow = !boxLure && !catalog;

  if (waiting || nothingToShow) {
    let message: string | null = null;
    if (!waiting) {
      if (remoteState === 'offline') message = t('catalog.offline');
      else if (remoteState === 'unavailable') message = t('catalog.unavailable');
      else if (remoteState === 'error') message = t('catalog.error');
      else message = t('lureDetail.notFound');
    }
    return (
      <View style={[styles.container, { paddingTop: insets.top }]}>
        {header}
        <View style={styles.centered}>
          {waiting ? (
            <ActivityIndicator color={colors.accent} />
          ) : (
            <Text style={styles.centeredText}>{message}</Text>
          )}
        </View>
      </View>
    );
  }

  const photo = boxLure ? lurePhotoUrl(boxLure) : catalogPhotoUrl(catalog);
  const title = boxLure?.name ?? catalog?.display_name ?? '';
  const isShared = !!catalog || !!boxLure?.catalog_lure_id;
  const catalogEnabled = box.catalogAvailable !== false;
  const privateSubtitle = boxLure && !catalog ? [boxLure.size, boxLure.color].filter(Boolean).join(' · ') : '';

  const catchCountLabel = stats
    ? stats.catchCount === 1
      ? t('lureDetail.catchOne')
      : t('lureDetail.catchMany', { count: stats.catchCount })
    : '';
  const lakeCountLabel =
    stats && stats.lakeCount > 0
      ? stats.lakeCount === 1
        ? t('lureDetail.lakeOne')
        : t('lureDetail.lakeMany', { count: stats.lakeCount })
      : '';

  return (
    <View style={[styles.container, { paddingTop: insets.top }]}>
      {header}

      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: spacing.xxl + insets.bottom }]}
        showsVerticalScrollIndicator={false}
      >
        {/* Photo */}
        {photo ? (
          <Image source={{ uri: photo }} style={styles.photo} resizeMode="cover" />
        ) : (
          <View style={[styles.photo, styles.photoEmpty]}>
            <Text style={styles.photoEmptyIcon}>🪝</Text>
          </View>
        )}

        {/* Identité */}
        <View style={styles.identity}>
          <Text style={styles.name}>{title}</Text>
          {!!catalog && catalog.display_name !== title && (
            <Text style={styles.catalogName}>
              {t('lureForm.catalogName')} : {catalog.display_name}
            </Text>
          )}
          {!!privateSubtitle && <Text style={styles.catalogName}>{privateSubtitle}</Text>}
          <View style={styles.badges}>
            <View style={[styles.badge, isShared ? styles.badgeShared : styles.badgePrivate]}>
              <Text style={[styles.badgeText, isShared ? styles.badgeTextShared : styles.badgeTextPrivate]}>
                {isShared ? t('lureDetail.shared') : t('lureDetail.private')}
              </Text>
            </View>
            {!!catalog && !catalog.specs_verified && (
              <View style={[styles.badge, styles.badgeWarning]}>
                <Text style={[styles.badgeText, styles.badgeTextWarning]}>{t('lureDetail.unverified')}</Text>
              </View>
            )}
          </View>
        </View>

        {/* Caractéristiques de référence */}
        <View style={styles.card}>
          <Text style={styles.cardTitle}>{t('lureForm.sectionSpecs')}</Text>
          {catalog ? (
            <LureSpecsView catalog={catalog} />
          ) : (
            <Text style={styles.muted}>
              {boxLure?.catalog_lure_id
                ? t('lureDetail.specsUnavailable')
                : catalogEnabled
                  ? t('lureDetail.privateNoSpecs')
                  : t('lureDetail.noSpecs')}
            </Text>
          )}
        </View>

        {/* Mes résultats */}
        {boxLure && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>{t('lureDetail.myResults')}</Text>
            {!stats ? (
              <ActivityIndicator color={colors.accent} />
            ) : stats.catchCount === 0 ? (
              <Text style={styles.muted}>{t('lureDetail.noResults')}</Text>
            ) : (
              <View style={styles.results}>
                <Text style={styles.resultsHeadline}>
                  {catchCountLabel}
                  {lakeCountLabel ? ` · ${lakeCountLabel}` : ''}
                </Text>

                {stats.species.length > 0 && (
                  <View style={styles.block}>
                    <Text style={styles.rowLabel}>{t('lureDetail.resultsSpecies')}</Text>
                    <View style={styles.chips}>
                      {stats.species.map((s) => (
                        <View key={s.name} style={styles.chip}>
                          <View style={[styles.dot, { backgroundColor: getColor(s.name) }]} />
                          <Text style={styles.chipText}>
                            {s.name} × {s.count}
                          </Text>
                        </View>
                      ))}
                    </View>
                  </View>
                )}

                {stats.depth && (
                  <View style={styles.row}>
                    <Text style={styles.rowLabel}>{t('lureDetail.resultsDepth')}</Text>
                    <Text style={styles.rowValue}>
                      {t('lureDetail.median', {
                        value: `${formatNumber(metersToFeet(stats.depth.median))} ${t('unit.ft')}`,
                      })}
                      {stats.depth.count > 1
                        ? `  (${formatDepthRange(stats.depth.min, stats.depth.max, t)})`
                        : ''}
                    </Text>
                  </View>
                )}

                {stats.speed && (
                  <View style={styles.row}>
                    <Text style={styles.rowLabel}>{t('lureDetail.resultsSpeed')}</Text>
                    <Text style={styles.rowValue}>
                      {t('lureDetail.median', {
                        value: `${formatNumber(stats.speed.median)} ${t('unit.kmh')}`,
                      })}
                      {stats.speed.count > 1
                        ? `  (${formatSpeedRange(stats.speed.min, stats.speed.max, t)})`
                        : ''}
                    </Text>
                  </View>
                )}

                {(stats.bestWeightLbs != null || stats.bestLengthInches != null) && (
                  <View style={styles.row}>
                    <Text style={styles.rowLabel}>{t('lureDetail.best')}</Text>
                    <Text style={styles.rowValue}>
                      {[
                        stats.bestWeightLbs != null ? fmtWeight(stats.bestWeightLbs) : null,
                        stats.bestLengthInches != null ? fmtLength(stats.bestLengthInches) : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </Text>
                  </View>
                )}

                {!!stats.topLake && (
                  <View style={styles.row}>
                    <Text style={styles.rowLabel}>{t('lureDetail.topLake')}</Text>
                    <Text style={styles.rowValue}>{stats.topLake}</Text>
                  </View>
                )}

                {!!stats.lastCaughtAt && (
                  <View style={styles.row}>
                    <Text style={styles.rowLabel}>{t('lureDetail.last')}</Text>
                    <Text style={styles.rowValue}>
                      {new Date(stats.lastCaughtAt).toLocaleDateString(locale, {
                        day: 'numeric',
                        month: 'long',
                        year: 'numeric',
                      })}
                    </Text>
                  </View>
                )}
              </View>
            )}
            <Text style={styles.hint}>{t('lureDetail.resultsHint')}</Text>
          </View>
        )}

        {/* Mes notes (privées) */}
        {!!boxLure?.notes && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>{t('lureForm.myNotes')}</Text>
            <Text style={styles.notes}>{boxLure.notes}</Text>
          </View>
        )}

        {/* Actions */}
        {boxLure ? (
          <View style={styles.actions}>
            <TouchableOpacity style={styles.primaryBtn} onPress={() => openForm(false)} activeOpacity={0.85}>
              <Text style={styles.primaryBtnText}>{t('lureDetail.edit')}</Text>
            </TouchableOpacity>
            {!boxLure.catalog_lure_id && catalogEnabled && (
              <TouchableOpacity style={styles.secondaryBtn} onPress={() => openForm(true)} activeOpacity={0.85}>
                <Text style={styles.secondaryBtnText}>{t('lureForm.publishSwitch')}</Text>
              </TouchableOpacity>
            )}
            <TouchableOpacity
              style={styles.dangerBtn}
              onPress={() => void confirmRemove()}
              activeOpacity={0.85}
              disabled={busy}
            >
              <Text style={styles.dangerBtnText}>
                {boxLure.catalog_lure_id ? t('lureForm.removeFromBox') : t('lureForm.delete')}
              </Text>
            </TouchableOpacity>
          </View>
        ) : (
          <View style={styles.actions}>
            <TouchableOpacity
              style={[styles.primaryBtn, busy && styles.btnDisabled]}
              onPress={() => void addToBox()}
              activeOpacity={0.85}
              disabled={busy}
            >
              {busy ? (
                <ActivityIndicator color={colors.bg} />
              ) : (
                <Text style={styles.primaryBtnText}>{t('lureDetail.addToBox')}</Text>
              )}
            </TouchableOpacity>
          </View>
        )}
      </ScrollView>

      {boxLure && (
        <LureFormModal
          visible={formVisible}
          lure={boxLure}
          canEditCatalog={box.canEditCatalog(boxLure.catalog)}
          catalogEnabled={catalogEnabled}
          startPublishing={formPublishing}
          onSave={handleSave}
          onDelete={() => void removeFromBox()}
          onClose={() => setFormVisible(false)}
        />
      )}
    </View>
  );
}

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
  headerAction: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xl,
  },
  centeredText: {
    ...typography.body,
    color: colors.textMuted,
    textAlign: 'center',
  },
  content: {
    padding: spacing.lg,
    gap: spacing.lg,
  },
  photo: {
    alignSelf: 'center',
    width: '100%',
    maxWidth: 280,
    aspectRatio: 1,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  photoEmpty: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  photoEmptyIcon: {
    fontSize: 64,
  },
  identity: {
    gap: spacing.sm,
  },
  name: {
    ...typography.h2,
    color: colors.textPrimary,
  },
  catalogName: {
    fontSize: 13,
    color: colors.textMuted,
  },
  badges: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  badge: {
    paddingHorizontal: spacing.md,
    paddingVertical: 4,
    borderRadius: radius.full,
    borderWidth: 1,
  },
  badgeShared: {
    backgroundColor: colors.accentSubtle,
    borderColor: colors.accentStrong,
  },
  badgePrivate: {
    backgroundColor: colors.surface2,
    borderColor: colors.border,
  },
  badgeWarning: {
    backgroundColor: colors.warningSubtle,
    borderColor: 'rgba(245, 166, 35, 0.30)',
  },
  badgeText: {
    fontSize: 12,
    fontWeight: '600',
  },
  badgeTextShared: {
    color: colors.accent,
  },
  badgeTextPrivate: {
    color: colors.textMuted,
  },
  badgeTextWarning: {
    color: colors.warning,
  },
  card: {
    gap: spacing.md,
    padding: spacing.lg,
    borderRadius: radius.lg,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  cardTitle: {
    ...typography.caption,
    color: colors.textMuted,
  },
  muted: {
    fontSize: 14,
    lineHeight: 20,
    color: colors.textMuted,
  },
  hint: {
    fontSize: 12,
    lineHeight: 17,
    color: colors.textSubtle,
  },
  results: {
    gap: spacing.md,
  },
  resultsHeadline: {
    fontSize: 17,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  block: {
    gap: spacing.sm,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: spacing.md,
  },
  rowLabel: {
    fontSize: 13,
    color: colors.textMuted,
  },
  rowValue: {
    flexShrink: 1,
    fontSize: 15,
    fontWeight: '600',
    color: colors.textPrimary,
    textAlign: 'right',
  },
  chips: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
    borderRadius: radius.full,
    backgroundColor: colors.surface2,
    borderWidth: 1,
    borderColor: colors.border,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  chipText: {
    fontSize: 13,
    color: colors.textPrimary,
  },
  notes: {
    fontSize: 14,
    lineHeight: 20,
    color: colors.textPrimary,
  },
  actions: {
    gap: spacing.md,
    marginTop: spacing.sm,
  },
  primaryBtn: {
    paddingVertical: spacing.md,
    alignItems: 'center',
    borderRadius: radius.md,
    backgroundColor: colors.accent,
  },
  primaryBtnText: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.bg,
  },
  btnDisabled: {
    opacity: 0.6,
  },
  secondaryBtn: {
    paddingVertical: spacing.md,
    alignItems: 'center',
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.accentStrong,
    backgroundColor: colors.accentSubtle,
  },
  secondaryBtnText: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.accent,
  },
  dangerBtn: {
    paddingVertical: spacing.md,
    alignItems: 'center',
    borderRadius: radius.md,
    backgroundColor: colors.errorSubtle,
    borderWidth: 1,
    borderColor: 'rgba(255,94,94,0.25)',
  },
  dangerBtnText: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.error,
  },
});
