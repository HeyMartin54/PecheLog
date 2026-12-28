import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useState } from 'react';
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

import LureFormModal from '@/components/LureFormModal';
import { useSettings } from '@/contexts/SettingsContext';
import { notify } from '@/lib/dialogs';
import { lureOutcomeNotice, useLureBox, type LureOutcome } from '@/lib/hooks/useLureBox';
import { useLureDrafts } from '@/lib/hooks/useLureDrafts';
import { lurePhotoUrl } from '@/lib/lureCatalog';
import { formatLureSpecs, type CatalogLure, type LureDraft } from '@/lib/lureSpecs';
import type { UserLure } from '@/lib/lureStorage';
import { isOnline } from '@/lib/net';
import { colors, radius, spacing, typography } from '@/lib/theme';

// ─── Mes leurres (ma boîte) ───────────────────────────────────────────────────
// Liste de MA boîte (disponible hors-ligne). Toucher un leurre ouvre son détail ;
// « + » crée un leurre ; « Catalogue commun » cherche dans les fiches partagées.

export default function MyLuresScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { t } = useSettings();
  const box = useLureBox();
  const photoDrafts = useLureDrafts();
  const { refresh } = box;

  const [formVisible, setFormVisible] = useState(false);

  // À chaque retour sur l'écran : relire la boîte (au plus une fois toutes les 15 s).
  useFocusEffect(
    useCallback(() => {
      void refresh();
    }, [refresh]),
  );

  const catalogEnabled = box.catalogAvailable !== false;

  // Créer un leurre marche toujours : sans réseau (ou sans session), il est gardé
  // sur l'appareil et envoyé plus tard — le formulaire se simplifie et le dit.
  const [createOffline, setCreateOffline] = useState(false);
  const openCreate = async () => {
    if (!box.canCreate) {
      notify(t('lureBox.fail.no_session.title'), t('lureBox.fail.no_session.body'));
      return;
    }
    setCreateOffline(!box.canWrite || !(await isOnline()));
    setFormVisible(true);
  };

  const finishCreate = (outcome: LureOutcome): boolean => {
    const notice = lureOutcomeNotice(outcome, t);
    if (notice) notify(notice.title, notice.body);
    if (!outcome.ok) return false;
    setFormVisible(false);
    return true;
  };

  const handleCreate = async (draft: LureDraft) => finishCreate(await box.createLure(draft));
  const handleUseExisting = async (lure: CatalogLure) => finishCreate(await box.addFromCatalog(lure.id));

  const renderItem = ({ item }: { item: UserLure }) => {
    const photo = lurePhotoUrl(item);
    const specs = formatLureSpecs(item.catalog, t);
    const subtitle = item.catalog
      ? (item.catalog.category ?? '')
      : [item.size, item.color].filter(Boolean).join(' · ');
    const isPrivate = !item.catalog_lure_id;
    return (
      <TouchableOpacity
        style={styles.row}
        onPress={() => router.push({ pathname: '/lure-detail', params: { userLureId: item.id } })}
        activeOpacity={0.8}
      >
        {photo ? (
          <Image source={{ uri: photo }} style={styles.lurePhoto} resizeMode="cover" />
        ) : (
          <View style={styles.lureIcon}>
            <Text style={styles.lureIconText}>🪝</Text>
          </View>
        )}
        <View style={styles.rowInfo}>
          <Text style={styles.rowName} numberOfLines={1}>{item.name}</Text>
          {!!subtitle && (
            <Text style={styles.rowSubtitle} numberOfLines={1}>{subtitle}</Text>
          )}
          {!!specs && (
            <Text style={styles.rowSpecs} numberOfLines={1}>{specs}</Text>
          )}
          {!!item.notes && (
            <Text style={styles.rowNotes} numberOfLines={1}>{item.notes}</Text>
          )}
        </View>
        {item.pending ? (
          <View style={styles.privateBadge}>
            <Text style={styles.privateBadgeText}>{t('sync.pendingShort')}</Text>
          </View>
        ) : (
          isPrivate && catalogEnabled && (
            <View style={styles.privateBadge}>
              <Text style={styles.privateBadgeText}>{t('lureDetail.private')}</Text>
            </View>
          )
        )}
        <Ionicons name="chevron-forward" size={18} color={colors.textMuted} />
      </TouchableOpacity>
    );
  };

  // Photos importées qui attendent : leur envoi, ou ma vérification.
  const photosWaiting = photoDrafts.drafts.length + photoDrafts.intake.length;

  const catalogEntry = catalogEnabled ? (
    <>
      <TouchableOpacity
        style={styles.catalogEntry}
        onPress={() => router.push('/lure-import')}
        activeOpacity={0.8}
        accessibilityRole="button"
      >
        <Text style={styles.catalogEntryIcon}>📷</Text>
        <View style={styles.rowInfo}>
          <Text style={styles.catalogEntryTitle}>{t('lureImport.entryTitle')}</Text>
          <Text style={styles.rowNotes} numberOfLines={2}>{t('lureImport.entryBody')}</Text>
        </View>
        {photosWaiting > 0 && (
          <View style={styles.countBadge}>
            <Text style={styles.countBadgeText}>{photosWaiting}</Text>
          </View>
        )}
        <Ionicons name="chevron-forward" size={18} color={colors.accent} />
      </TouchableOpacity>
      <TouchableOpacity
        style={styles.catalogEntry}
        onPress={() => router.push('/lure-catalog')}
        activeOpacity={0.8}
      >
        <Text style={styles.catalogEntryIcon}>🌐</Text>
        <View style={styles.rowInfo}>
          <Text style={styles.catalogEntryTitle}>{t('catalog.title')}</Text>
          <Text style={styles.rowNotes} numberOfLines={2}>{t('lures.catalogEntrySub')}</Text>
        </View>
        <Ionicons name="chevron-forward" size={18} color={colors.accent} />
      </TouchableOpacity>
    </>
  ) : null;

  return (
    <View style={[styles.container, { paddingTop: insets.top }]}>
      {/* Header */}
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
        <Text style={styles.headerTitle}>{t('settings.myLures')}</Text>
        <TouchableOpacity
          onPress={() => void openCreate()}
          style={styles.addBtn}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          accessibilityRole="button"
          accessibilityLabel={t('lures.create')}
        >
          <Ionicons name="add" size={24} color={colors.accent} />
        </TouchableOpacity>
      </View>

      {box.loading ? (
        <View style={styles.centered}>
          <ActivityIndicator color={colors.accent} />
        </View>
      ) : (
        <FlatList
          data={box.lures}
          keyExtractor={(item) => item.id}
          renderItem={renderItem}
          contentContainerStyle={[
            styles.listContent,
            { paddingBottom: spacing.lg + insets.bottom },
          ]}
          showsVerticalScrollIndicator={false}
          ListHeaderComponent={catalogEntry}
          ListEmptyComponent={
            <View style={styles.emptyState}>
              <Text style={styles.emptyIcon}>🎣</Text>
              <Text style={styles.emptyTitle}>{t('lures.empty')}</Text>
              <Text style={styles.emptySubtitle}>{t('lures.emptySub')}</Text>
              <TouchableOpacity style={styles.emptyCreateBtn} onPress={() => void openCreate()} activeOpacity={0.8}>
                <Text style={styles.emptyCreateBtnText}>{t('lures.create')}</Text>
              </TouchableOpacity>
            </View>
          }
        />
      )}

      <LureFormModal
        visible={formVisible}
        catalogEnabled={catalogEnabled}
        offline={createOffline}
        onSave={handleCreate}
        onUseExisting={handleUseExisting}
        onClose={() => setFormVisible(false)}
      />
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
  addBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  listContent: {
    padding: spacing.lg,
    gap: spacing.sm,
    flexGrow: 1,
  },
  catalogEntry: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    marginBottom: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.accentStrong,
    backgroundColor: colors.accentSubtle,
  },
  countBadge: {
    minWidth: 24,
    height: 24,
    paddingHorizontal: 7,
    borderRadius: radius.full,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.accent,
  },
  countBadgeText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.bg,
  },
  catalogEntryIcon: {
    fontSize: 24,
  },
  catalogEntryTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.accent,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    gap: spacing.md,
  },
  lureIcon: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: colors.surface2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  lureIconText: {
    fontSize: 22,
  },
  lurePhoto: {
    width: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: 1,
    borderColor: colors.border,
  },
  rowInfo: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  rowName: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  rowSubtitle: {
    fontSize: 12,
    color: colors.textMuted,
  },
  rowSpecs: {
    fontSize: 12,
    color: colors.accent,
  },
  rowNotes: {
    fontSize: 12,
    color: colors.textMuted,
  },
  privateBadge: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface2,
  },
  privateBadgeText: {
    fontSize: 11,
    color: colors.textMuted,
  },
  emptyState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: spacing.xxxl,
    gap: spacing.md,
  },
  emptyIcon: {
    fontSize: 56,
  },
  emptyTitle: {
    ...typography.h3,
    color: colors.textPrimary,
  },
  emptySubtitle: {
    ...typography.body,
    color: colors.textMuted,
    textAlign: 'center',
    paddingHorizontal: spacing.xl,
  },
  emptyCreateBtn: {
    marginTop: spacing.sm,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
    borderRadius: radius.full,
    backgroundColor: colors.accent,
  },
  emptyCreateBtnText: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.bg,
  },
});
