import { useCallback, useMemo, useState } from 'react';
import {
  FlatList,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import LureFormModal from '@/components/LureFormModal';
import { useSettings } from '@/contexts/SettingsContext';
import { notify } from '@/lib/dialogs';
import { lureOutcomeNotice, useLureBox, type LureOutcome } from '@/lib/hooks/useLureBox';
import { lurePhotoUrl } from '@/lib/lureCatalog';
import { formatLureSpecs, normalizeLureText, type CatalogLure, type LureDraft } from '@/lib/lureSpecs';
import type { UserLure } from '@/lib/lureStorage';
import { isOnline } from '@/lib/net';
import { colors, radius, spacing, typography } from '@/lib/theme';

// ─── Sélecteur de leurre ──────────────────────────────────────────────────────
// Liste MA boîte (lue du cache : fonctionne hors-ligne) avec, sous chaque leurre,
// ses caractéristiques (profondeur · vitesse · espèces). « Créer un nouveau
// leurre » ouvre le formulaire par-dessus ; le leurre créé est sélectionné.
// Utilisé par le formulaire de prise, le voyage, la planification et le détail.

type Props = {
  visible: boolean;
  /** Sélection simple : le nom du leurre choisi. */
  selectedLureName: string | null;
  /** Sélection multiple (planification) : le sélecteur reste ouvert après un choix. */
  selectedLureNames?: string[];
  onSelect: (lure: UserLure) => void;
  onClose: () => void;
};

export default function LurePicker({
  visible,
  selectedLureName,
  selectedLureNames,
  onSelect,
  onClose,
}: Props) {
  const insets = useSafeAreaInsets();
  const { t } = useSettings();
  const box = useLureBox();
  const [search, setSearch] = useState('');
  const [showForm, setShowForm] = useState(false);

  const isMulti = selectedLureNames != null;

  const handleClose = useCallback(() => {
    setSearch('');
    setShowForm(false);
    onClose();
  }, [onClose]);

  // Texte de recherche de chaque leurre : nom, grosseur, couleur, fiche, catégorie, espèces.
  const haystacks = useMemo(() => {
    const map = new Map<string, string>();
    for (const l of box.lures) {
      map.set(
        l.id,
        normalizeLureText(
          [
            l.name,
            l.size,
            l.color,
            l.catalog?.display_name,
            l.catalog?.category,
            ...(l.catalog?.target_species ?? []),
          ]
            .filter(Boolean)
            .join(' '),
        ),
      );
    }
    return map;
  }, [box.lures]);

  const filtered = useMemo(() => {
    const terms = normalizeLureText(search).split(' ').filter(Boolean);
    if (terms.length === 0) return box.lures;
    return box.lures.filter((l) => {
      const haystack = haystacks.get(l.id) ?? '';
      return terms.every((term) => haystack.includes(term));
    });
  }, [box.lures, haystacks, search]);

  // ── Création depuis le sélecteur ──────────────────────────────────────────
  // Créer un leurre marche toujours, même sans réseau : sur l'eau, il doit être
  // utilisable tout de suite dans la prise (il est alors gardé sur l'appareil).
  const [createOffline, setCreateOffline] = useState(false);
  const openCreate = async () => {
    if (!box.canCreate) {
      notify(t('lureBox.fail.no_session.title'), t('lureBox.fail.no_session.body'));
      return;
    }
    setCreateOffline(!box.canWrite || !(await isOnline()));
    setShowForm(true);
  };

  /** Après une création / un ajout : avertit si besoin, puis sélectionne le leurre. */
  const finishCreate = (outcome: LureOutcome): boolean => {
    const notice = lureOutcomeNotice(outcome, t);
    if (notice) notify(notice.title, notice.body);
    if (!outcome.ok) return false;
    setShowForm(false);
    if (isMulti) {
      // onSelect bascule la sélection : ne pas désélectionner un leurre déjà choisi.
      if (!selectedLureNames.includes(outcome.lure.name)) onSelect(outcome.lure);
    } else {
      onSelect(outcome.lure);
      handleClose();
    }
    return true;
  };

  const handleCreate = async (draft: LureDraft) => finishCreate(await box.createLure(draft));
  const handleUseExisting = async (catalogLure: CatalogLure) =>
    finishCreate(await box.addFromCatalog(catalogLure.id));

  // ── Liste ─────────────────────────────────────────────────────────────────
  const renderItem = useCallback(
    ({ item }: { item: UserLure }) => {
      const isSelected = selectedLureNames != null
        ? selectedLureNames.includes(item.name)
        : selectedLureName === item.name;
      const photo = lurePhotoUrl(item);
      const specs = formatLureSpecs(item.catalog, t);
      // Leurre du catalogue : caractéristiques (ou catégorie). Leurre privé : grosseur · couleur.
      const subtitle = item.catalog
        ? (item.catalog.category ?? '')
        : [item.size, item.color].filter(Boolean).join(' · ');
      return (
        <TouchableOpacity
          style={[styles.row, isSelected && styles.rowSelected]}
          onPress={() => { onSelect(item); if (selectedLureNames == null) handleClose(); }}
          activeOpacity={0.8}
        >
          {photo ? (
            <Image source={{ uri: photo }} style={styles.lurePhoto} resizeMode="cover" />
          ) : (
            <View style={[styles.lureIcon, isSelected && styles.lureIconSelected]}>
              <Text style={styles.lureIconText}>🪝</Text>
            </View>
          )}
          <View style={styles.rowInfo}>
            <Text style={[styles.rowName, isSelected && styles.rowNameSelected]} numberOfLines={1}>
              {item.name}
            </Text>
            {!!specs && (
              <Text style={styles.rowSpecs} numberOfLines={1}>{specs}</Text>
            )}
            {!specs && !!subtitle && (
              <Text style={styles.rowSubtitle} numberOfLines={1}>{subtitle}</Text>
            )}
          </View>
          {isSelected && (
            <View style={styles.checkBadge}>
              <Text style={styles.checkBadgeText}>✓</Text>
            </View>
          )}
        </TouchableOpacity>
      );
    },
    [selectedLureName, selectedLureNames, onSelect, handleClose, t],
  );

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={handleClose}
    >
      <KeyboardAvoidingView
        style={styles.container}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        {/* Header */}
        <View style={[styles.header, { paddingTop: insets.top + spacing.md }]}>
          <Text style={styles.headerTitle}>{t('picker.title')}</Text>
          <TouchableOpacity onPress={handleClose} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
            <Text style={styles.closeBtn}>{isMulti ? t('picker.done') : '✕'}</Text>
          </TouchableOpacity>
        </View>

        {/* Recherche */}
        <View style={styles.searchRow}>
          <Text style={styles.searchIcon}>🔍</Text>
          <TextInput
            style={styles.searchInput}
            placeholder={t('picker.search')}
            placeholderTextColor={colors.textMuted}
            value={search}
            onChangeText={setSearch}
            returnKeyType="search"
            clearButtonMode="while-editing"
          />
          {search.length > 0 && Platform.OS !== 'ios' && (
            <TouchableOpacity onPress={() => setSearch('')} style={styles.clearBtn}>
              <Text style={styles.clearBtnText}>✕</Text>
            </TouchableOpacity>
          )}
        </View>

        {/* Liste */}
        <FlatList
          data={filtered}
          keyExtractor={(item) => item.id}
          renderItem={renderItem}
          contentContainerStyle={styles.listContent}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          ListEmptyComponent={
            <View style={styles.emptyState}>
              <Text style={styles.emptyIcon}>🪝</Text>
              <Text style={styles.emptyText}>
                {box.lures.length === 0 ? t('picker.emptyBox') : t('picker.noResult')}
              </Text>
              <Text style={styles.emptySubtext}>
                {box.lures.length === 0 ? t('picker.emptyBoxSub') : t('picker.noResultSub')}
              </Text>
            </View>
          }
        />

        {/* Bouton créer */}
        <View style={[styles.footer, { paddingBottom: spacing.md + insets.bottom }]}>
          <TouchableOpacity
            style={styles.createBtn}
            onPress={() => void openCreate()}
            activeOpacity={0.8}
          >
            <Text style={styles.createBtnText}>{t('picker.createNew')}</Text>
          </TouchableOpacity>
        </View>

        {/* Formulaire de création, par-dessus le sélecteur */}
        <LureFormModal
          visible={showForm}
          catalogEnabled={box.catalogAvailable !== false}
          offline={createOffline}
          initialModel={search.trim() || undefined}
          onSave={handleCreate}
          onUseExisting={handleUseExisting}
          onClose={() => setShowForm(false)}
        />
      </KeyboardAvoidingView>
    </Modal>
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
    paddingBottom: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  headerTitle: {
    ...typography.h3,
    color: colors.textPrimary,
  },
  closeBtn: {
    fontSize: 16,
    fontWeight: '600',
    color: colors.textMuted,
    paddingHorizontal: 4,
  },
  searchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: spacing.lg,
    marginTop: spacing.md,
    marginBottom: spacing.sm,
    backgroundColor: colors.surface2,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: spacing.md,
    height: 44,
  },
  searchIcon: {
    fontSize: 16,
    marginRight: spacing.sm,
  },
  searchInput: {
    flex: 1,
    color: colors.textPrimary,
    fontSize: 15,
    height: 44,
  },
  clearBtn: {
    padding: 4,
  },
  clearBtnText: {
    color: colors.textMuted,
    fontSize: 14,
  },
  listContent: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.md,
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    marginBottom: spacing.sm,
    gap: spacing.md,
  },
  rowSelected: {
    borderColor: colors.accent,
    backgroundColor: colors.accentSubtle,
  },
  lureIcon: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: colors.surface2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  lureIconSelected: {
    backgroundColor: colors.accentStrong,
  },
  lureIconText: {
    fontSize: 20,
  },
  lurePhoto: {
    width: 42,
    height: 42,
    borderRadius: 21,
    borderWidth: 1,
    borderColor: colors.border,
  },
  rowInfo: {
    flex: 1,
    minWidth: 0,
  },
  rowName: {
    fontSize: 15,
    fontWeight: '500',
    color: colors.textPrimary,
    marginBottom: 2,
  },
  rowNameSelected: {
    color: colors.accent,
    fontWeight: '600',
  },
  rowSubtitle: {
    fontSize: 12,
    color: colors.textMuted,
  },
  rowSpecs: {
    fontSize: 12,
    color: colors.accent,
  },
  checkBadge: {
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: colors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkBadgeText: {
    color: colors.bg,
    fontSize: 13,
    fontWeight: '700',
  },
  emptyState: {
    alignItems: 'center',
    paddingVertical: spacing.xxxl,
  },
  emptyIcon: {
    fontSize: 40,
    marginBottom: spacing.md,
  },
  emptyText: {
    ...typography.h3,
    color: colors.textPrimary,
    marginBottom: spacing.sm,
  },
  emptySubtext: {
    ...typography.body,
    color: colors.textMuted,
    textAlign: 'center',
    paddingHorizontal: spacing.xl,
  },
  footer: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    backgroundColor: colors.bg,
  },
  createBtn: {
    paddingVertical: spacing.md,
    alignItems: 'center',
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderStyle: 'dashed',
  },
  createBtnText: {
    color: colors.accent,
    fontSize: 14,
    fontWeight: '600',
  },
});
