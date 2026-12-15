import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Image,
  Platform,
  ScrollView,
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
import { catalogPhotoUrl, searchCatalog } from '@/lib/lureCatalog';
import { formatLureSpecs, LURE_CATEGORIES, type CatalogLure, type LureDraft } from '@/lib/lureSpecs';
import { isOnline } from '@/lib/net';
import { colors, radius, spacing, typography } from '@/lib/theme';

// ─── Catalogue commun de leurres ──────────────────────────────────────────────
// Recherche dans les fiches créées par tous les utilisateurs. Une fiche s'ajoute
// à ma boîte d'un toucher ; si le leurre n'existe pas encore, on le crée ici.
// Demande une connexion (ma boîte, elle, reste disponible hors-ligne).

const PAGE_SIZE = 30;

type Status = 'loading' | 'ready' | 'offline' | 'unavailable' | 'error';

export default function LureCatalogScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { t } = useSettings();
  const box = useLureBox();

  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<string | null>(null);
  const [items, setItems] = useState<CatalogLure[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [status, setStatus] = useState<Status>('loading');
  const [loadingMore, setLoadingMore] = useState(false);
  const [addingId, setAddingId] = useState<string | null>(null);
  const [formVisible, setFormVisible] = useState(false);

  /** Numéro de la recherche en cours : une réponse plus ancienne est ignorée. */
  const ticket = useRef(0);
  const latest = useRef({ query: '', category: null as string | null });
  const loadedOnce = useRef(false);

  const runSearch = useCallback(async (q: string, cat: string | null, quiet = false) => {
    const mine = ++ticket.current;
    if (!quiet) setStatus('loading');
    const result = await searchCatalog({ query: q, category: cat, limit: PAGE_SIZE, offset: 0 });
    if (mine !== ticket.current) return;
    loadedOnce.current = true;
    if (!result.ok) {
      setItems([]);
      setHasMore(false);
      setStatus(result.reason);
      return;
    }
    setItems(result.lures);
    setHasMore(result.hasMore);
    setStatus('ready');
  }, []);

  // Recherche à la frappe (léger délai) et au changement de catégorie.
  useEffect(() => {
    latest.current = { query, category };
    const timer = setTimeout(() => void runSearch(query, category), query.trim() ? 350 : 0);
    return () => clearTimeout(timer);
  }, [query, category, runSearch]);

  // Au retour sur l'écran (ex. après avoir modifié une fiche) : relire sans clignoter.
  useFocusEffect(
    useCallback(() => {
      if (loadedOnce.current) void runSearch(latest.current.query, latest.current.category, true);
    }, [runSearch]),
  );

  const loadMore = async () => {
    if (loadingMore || !hasMore) return;
    const mine = ticket.current;
    setLoadingMore(true);
    const result = await searchCatalog({ query, category, limit: PAGE_SIZE, offset: items.length });
    setLoadingMore(false);
    if (mine !== ticket.current || !result.ok) return;
    setItems((prev) => {
      const known = new Set(prev.map((l) => l.id));
      return [...prev, ...result.lures.filter((l) => !known.has(l.id))];
    });
    setHasMore(result.hasMore);
  };

  /** Fiches déjà dans ma boîte. */
  const inBox = useMemo(() => {
    const ids = new Set<string>();
    for (const l of box.lures) if (l.catalog_lure_id) ids.add(l.catalog_lure_id);
    return ids;
  }, [box.lures]);

  const addToBox = async (lure: CatalogLure) => {
    if (addingId) return;
    setAddingId(lure.id);
    const outcome = await box.addFromCatalog(lure.id);
    setAddingId(null);
    const notice = lureOutcomeNotice(outcome, t);
    if (notice) notify(notice.title, notice.body);
  };

  // ── Création d'une fiche ──────────────────────────────────────────────────
  const openCreate = async () => {
    if (!box.canWrite) {
      notify(t('lureBox.fail.no_session.title'), t('lureBox.fail.no_session.body'));
      return;
    }
    if (!(await isOnline())) {
      notify(t('lureBox.fail.offline.title'), t('lureBox.fail.offline.body'));
      return;
    }
    setFormVisible(true);
  };

  const finishCreate = (outcome: LureOutcome): boolean => {
    const notice = lureOutcomeNotice(outcome, t);
    if (notice) notify(notice.title, notice.body);
    if (!outcome.ok) return false;
    setFormVisible(false);
    void runSearch(query, category, true);
    return true;
  };

  const handleCreate = async (draft: LureDraft) => finishCreate(await box.createLure(draft));
  const handleUseExisting = async (lure: CatalogLure) => finishCreate(await box.addFromCatalog(lure.id));

  // ── Rendu ─────────────────────────────────────────────────────────────────
  const renderItem = ({ item }: { item: CatalogLure }) => {
    const photo = catalogPhotoUrl(item);
    const specs = formatLureSpecs(item, t);
    const owned = inBox.has(item.id);
    return (
      <TouchableOpacity
        style={styles.row}
        onPress={() => router.push({ pathname: '/lure-detail', params: { catalogId: item.id } })}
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
          <Text style={styles.rowName} numberOfLines={1}>{item.display_name}</Text>
          {!!item.category && <Text style={styles.rowCategory} numberOfLines={1}>{item.category}</Text>}
          {!!specs && <Text style={styles.rowSpecs} numberOfLines={1}>{specs}</Text>}
        </View>
        {owned ? (
          <View style={styles.ownedBadge}>
            <Ionicons name="checkmark" size={14} color={colors.success} />
            <Text style={styles.ownedText}>{t('catalog.inBox')}</Text>
          </View>
        ) : (
          <TouchableOpacity
            style={styles.addBtn}
            onPress={() => void addToBox(item)}
            activeOpacity={0.8}
            disabled={addingId !== null}
            hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
          >
            {addingId === item.id ? (
              <ActivityIndicator size="small" color={colors.accent} />
            ) : (
              <Text style={styles.addBtnText}>{t('catalog.add')}</Text>
            )}
          </TouchableOpacity>
        )}
      </TouchableOpacity>
    );
  };

  const filtering = query.trim() !== '' || category !== null;

  const emptyComponent =
    status === 'loading' ? (
      <View style={styles.emptyState}>
        <ActivityIndicator color={colors.accent} />
      </View>
    ) : status === 'ready' ? (
      <View style={styles.emptyState}>
        <Text style={styles.emptyIcon}>🪝</Text>
        <Text style={styles.emptyTitle}>{filtering ? t('catalog.empty') : t('catalog.emptyCatalog')}</Text>
        <Text style={styles.emptySubtitle}>
          {filtering ? t('catalog.emptySub') : t('catalog.emptyCatalogSub')}
        </Text>
        <TouchableOpacity style={styles.emptyBtn} onPress={() => void openCreate()} activeOpacity={0.8}>
          <Text style={styles.emptyBtnText}>{t('catalog.create')}</Text>
        </TouchableOpacity>
      </View>
    ) : (
      <View style={styles.emptyState}>
        <Text style={styles.emptyIcon}>{status === 'offline' ? '📡' : '⚠️'}</Text>
        <Text style={styles.emptySubtitle}>
          {status === 'offline'
            ? t('catalog.offline')
            : status === 'unavailable'
              ? t('catalog.unavailable')
              : t('catalog.error')}
        </Text>
        {status !== 'unavailable' && (
          <TouchableOpacity
            style={styles.emptyBtn}
            onPress={() => void runSearch(query, category)}
            activeOpacity={0.8}
          >
            <Text style={styles.emptyBtnText}>{t('common.retry')}</Text>
          </TouchableOpacity>
        )}
      </View>
    );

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
        <Text style={styles.headerTitle}>{t('catalog.title')}</Text>
        <TouchableOpacity
          onPress={() => void openCreate()}
          style={styles.headerAction}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          accessibilityRole="button"
          accessibilityLabel={t('catalog.create')}
        >
          <Ionicons name="add" size={24} color={colors.accent} />
        </TouchableOpacity>
      </View>

      {/* Recherche */}
      <View style={styles.searchRow}>
        <Text style={styles.searchIcon}>🔍</Text>
        <TextInput
          style={styles.searchInput}
          placeholder={t('catalog.search')}
          placeholderTextColor={colors.textMuted}
          value={query}
          onChangeText={setQuery}
          returnKeyType="search"
          autoCorrect={false}
          clearButtonMode="while-editing"
        />
        {query.length > 0 && Platform.OS !== 'ios' && (
          <TouchableOpacity onPress={() => setQuery('')} style={styles.clearBtn}>
            <Text style={styles.clearBtnText}>✕</Text>
          </TouchableOpacity>
        )}
      </View>

      {/* Catégories */}
      <View>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.categories}
          keyboardShouldPersistTaps="handled"
        >
          <TouchableOpacity
            style={[styles.chip, category === null && styles.chipSelected]}
            onPress={() => setCategory(null)}
            activeOpacity={0.8}
          >
            <Text style={[styles.chipText, category === null && styles.chipTextSelected]}>
              {t('catalog.allCategories')}
            </Text>
          </TouchableOpacity>
          {LURE_CATEGORIES.map((c) => {
            const selected = category === c;
            return (
              <TouchableOpacity
                key={c}
                style={[styles.chip, selected && styles.chipSelected]}
                onPress={() => setCategory(selected ? null : c)}
                activeOpacity={0.8}
              >
                <Text style={[styles.chipText, selected && styles.chipTextSelected]}>{c}</Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      </View>

      {/* Résultats */}
      <FlatList
        data={status === 'ready' ? items : []}
        keyExtractor={(item) => item.id}
        renderItem={renderItem}
        contentContainerStyle={[styles.listContent, { paddingBottom: spacing.lg + insets.bottom }]}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        ListEmptyComponent={emptyComponent}
        ListFooterComponent={
          status === 'ready' && hasMore ? (
            <TouchableOpacity
              style={styles.moreBtn}
              onPress={() => void loadMore()}
              activeOpacity={0.8}
              disabled={loadingMore}
            >
              {loadingMore ? (
                <ActivityIndicator size="small" color={colors.accent} />
              ) : (
                <Text style={styles.moreBtnText}>{t('catalog.more')}</Text>
              )}
            </TouchableOpacity>
          ) : null
        }
      />

      <LureFormModal
        visible={formVisible}
        catalogEnabled={box.catalogAvailable !== false}
        initialModel={query.trim() || undefined}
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
  headerAction: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: spacing.lg,
    marginTop: spacing.md,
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
  categories: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    gap: spacing.sm,
  },
  chip: {
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
    borderRadius: radius.full,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  chipSelected: {
    borderColor: colors.accent,
    backgroundColor: colors.accentSubtle,
  },
  chipText: {
    fontSize: 13,
    color: colors.textMuted,
  },
  chipTextSelected: {
    color: colors.accent,
    fontWeight: '600',
  },
  listContent: {
    paddingHorizontal: spacing.lg,
    gap: spacing.sm,
    flexGrow: 1,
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
  rowCategory: {
    fontSize: 12,
    color: colors.textMuted,
  },
  rowSpecs: {
    fontSize: 12,
    color: colors.accent,
  },
  addBtn: {
    minWidth: 72,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    alignItems: 'center',
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: colors.accentStrong,
    backgroundColor: colors.accentSubtle,
  },
  addBtnText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.accent,
  },
  ownedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  ownedText: {
    fontSize: 12,
    color: colors.success,
  },
  moreBtn: {
    marginTop: spacing.sm,
    paddingVertical: spacing.md,
    alignItems: 'center',
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  moreBtnText: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.accent,
  },
  emptyState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: spacing.xxxl,
    gap: spacing.md,
  },
  emptyIcon: {
    fontSize: 44,
  },
  emptyTitle: {
    ...typography.h3,
    color: colors.textPrimary,
    textAlign: 'center',
  },
  emptySubtitle: {
    ...typography.body,
    color: colors.textMuted,
    textAlign: 'center',
    paddingHorizontal: spacing.xl,
  },
  emptyBtn: {
    marginTop: spacing.sm,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
    borderRadius: radius.full,
    backgroundColor: colors.accent,
  },
  emptyBtnText: {
    fontSize: 15,
    fontWeight: '700',
    color: colors.bg,
  },
});
