import AsyncStorage from '@react-native-async-storage/async-storage';

import { CATALOG_LURE_COLUMNS, type CatalogLure } from '@/lib/lureSpecs';
import { isOnline, withTimeout } from '@/lib/net';
import { supabase } from './supabase';

// ─── Ma boîte à leurres (table `user_lures`) ──────────────────────────────────
// Accès bas niveau : cache local + lecture/écriture Supabase.
// Les écrans n'appellent PAS ces fonctions directement : ils passent par le hook
// `useLureBox` (lib/hooks/useLureBox.ts), qui garde une seule liste pour toute l'app.

export type UserLure = {
  id: string;
  user_id: string;
  /** Nom dans ma boîte — le texte copié dans catches.lure. */
  name: string;
  size: string | null;
  color: string | null;
  /** Notes personnelles (toujours privées). */
  notes: string | null;
  /** Ma photo de ce leurre (URL publique du bucket). */
  photo_url: string | null;
  created_at: string;
  /**
   * Fiche du catalogue commun liée à ce leurre (null = leurre privé).
   * Optionnel : absent des caches écrits avant l'arrivée du catalogue.
   */
  catalog_lure_id?: string | null;
  /** La fiche elle-même, mise en cache avec la boîte (caractéristiques hors-ligne). */
  catalog?: CatalogLure | null;
};

/** Champs privés modifiables d'un leurre de ma boîte. */
export type PrivateLureFields = {
  name: string;
  size: string | null;
  color: string | null;
  notes: string | null;
  photo_url: string | null;
};

export type WriteResult = { ok: true } | { ok: false; reason: 'offline' | 'error' };

const USER_LURE_COLUMNS: string = 'id, user_id, name, size, color, notes, photo_url, created_at';
const USER_LURE_COLUMNS_WITH_CATALOG: string =
  `${USER_LURE_COLUMNS}, catalog_lure_id, catalog:lure_catalog(${CATALOG_LURE_COLUMNS})`;

const TIMEOUT_MS = 10000;

// ─── Erreurs « le script SQL du catalogue n'a pas encore été exécuté » ────────

const SCHEMA_MISSING_CODES = new Set([
  'PGRST200', // relation (jointure) inconnue
  'PGRST202', // fonction inconnue
  'PGRST204', // colonne inconnue
  'PGRST205', // table inconnue
  '42P01', // undefined_table
  '42703', // undefined_column
  '42883', // undefined_function
]);

/** Vrai si l'erreur signifie que les tables/fonctions du catalogue n'existent pas encore. */
export function isSchemaMissing(error: { code?: string | null } | null | undefined): boolean {
  return !!error?.code && SCHEMA_MISSING_CODES.has(error.code);
}

// ─── Cache local ──────────────────────────────────────────────────────────────

const cacheKey = (userId: string) => `user_lures_cache_${userId}`;

export async function getCachedLures(userId: string): Promise<UserLure[]> {
  try {
    const raw = await AsyncStorage.getItem(cacheKey(userId));
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? (parsed as UserLure[]) : [];
  } catch {
    return [];
  }
}

export async function setCachedLures(userId: string, lures: UserLure[]): Promise<void> {
  try {
    await AsyncStorage.setItem(cacheKey(userId), JSON.stringify(lures));
  } catch {}
}

/** Tri alphabétique par nom (même ordre partout dans l'app). */
export function sortLures(lures: UserLure[]): UserLure[] {
  return [...lures].sort((a, b) => a.name.localeCompare(b.name));
}

// ─── Lecture réseau ───────────────────────────────────────────────────────────

type RawUserLure = Omit<UserLure, 'catalog'> & { catalog?: CatalogLure | CatalogLure[] | null };

function toUserLure(row: RawUserLure): UserLure {
  // La jointure retourne normalement un objet ; on tolère un tableau par prudence.
  const catalog = Array.isArray(row.catalog) ? (row.catalog[0] ?? null) : (row.catalog ?? null);
  return { ...row, catalog_lure_id: row.catalog_lure_id ?? null, catalog };
}

export type FetchedLures = {
  lures: UserLure[];
  /** false = le script SQL du catalogue n'a pas encore été exécuté (ancienne forme de la table). */
  catalogAvailable: boolean;
};

/**
 * Lit ma boîte dans Supabase, avec la fiche du catalogue de chaque leurre.
 *
 * Retourne `null` quand la lecture n'a PAS pu se faire (hors-ligne, délai dépassé,
 * erreur) — jamais une liste vide. L'appelant garde alors son cache : c'est ce qui
 * évite d'effacer la boîte quand il n'y a pas de signal.
 *
 * À n'appeler qu'avec une vraie session : sans session, les règles d'accès (RLS)
 * retournent une liste vide SANS erreur.
 */
export async function fetchUserLures(userId: string): Promise<FetchedLures | null> {
  try {
    if (!(await isOnline())) return null;

    const joined = await withTimeout(
      supabase
        .from('user_lures')
        .select(USER_LURE_COLUMNS_WITH_CATALOG)
        .eq('user_id', userId)
        .order('name'),
      TIMEOUT_MS,
      'fetchUserLures',
    );
    if (!joined.error && joined.data) {
      const rows = joined.data as unknown as RawUserLure[];
      return { lures: rows.map(toUserLure), catalogAvailable: true };
    }
    if (!isSchemaMissing(joined.error)) {
      console.warn('[Lures] fetchUserLures error:', joined.error?.message);
      return null;
    }

    // Catalogue pas encore installé → on lit la table telle qu'elle était avant.
    const legacy = await withTimeout(
      supabase.from('user_lures').select(USER_LURE_COLUMNS).eq('user_id', userId).order('name'),
      TIMEOUT_MS,
      'fetchUserLures(legacy)',
    );
    if (legacy.error || !legacy.data) {
      console.warn('[Lures] fetchUserLures legacy error:', legacy.error?.message);
      return null;
    }
    const rows = legacy.data as unknown as RawUserLure[];
    return { lures: rows.map(toUserLure), catalogAvailable: false };
  } catch (e) {
    console.warn('[Lures] fetchUserLures network error:', e);
    return null;
  }
}

// ─── Écritures (partie privée) ────────────────────────────────────────────────

/**
 * Crée un leurre PRIVÉ (sans fiche de catalogue). Utilisé seulement tant que le
 * script SQL du catalogue n'a pas été exécuté ; sinon la création passe par
 * `publishLure` (lib/lureCatalog.ts).
 */
export async function createPrivateLure(
  userId: string,
  fields: PrivateLureFields,
): Promise<UserLure | null> {
  try {
    if (!(await isOnline())) return null;
    const { data, error } = await withTimeout(
      supabase
        .from('user_lures')
        .insert({
          user_id: userId,
          name: fields.name,
          size: fields.size,
          color: fields.color,
          notes: fields.notes,
          photo_url: fields.photo_url,
        })
        .select(USER_LURE_COLUMNS)
        .single(),
      TIMEOUT_MS,
      'createPrivateLure',
    );
    if (error || !data) {
      console.warn('[Lures] createPrivateLure error:', error?.message);
      return null;
    }
    return toUserLure(data as unknown as RawUserLure);
  } catch (e) {
    console.warn('[Lures] createPrivateLure network error:', e);
    return null;
  }
}

/** Modifie les champs privés d'un leurre de ma boîte. */
export async function updateUserLure(
  id: string,
  fields: Partial<PrivateLureFields>,
): Promise<WriteResult> {
  try {
    if (!(await isOnline())) return { ok: false, reason: 'offline' };
    const { data, error } = await withTimeout(
      supabase
        .from('user_lures')
        .update({ ...fields, updated_at: new Date().toISOString() })
        .eq('id', id)
        .select('id'),
      TIMEOUT_MS,
      'updateUserLure',
    );
    if (error) {
      console.warn('[Lures] updateUserLure error:', error.message);
      return { ok: false, reason: 'error' };
    }
    // Aucune ligne touchée = leurre introuvable ou qui n'est pas à moi.
    if (!data || data.length === 0) return { ok: false, reason: 'error' };
    return { ok: true };
  } catch (e) {
    console.warn('[Lures] updateUserLure network error:', e);
    return { ok: false, reason: 'error' };
  }
}

/** Retire un leurre de ma boîte (la fiche du catalogue, elle, n'est jamais supprimée). */
export async function deleteUserLure(id: string): Promise<WriteResult> {
  try {
    if (!(await isOnline())) return { ok: false, reason: 'offline' };
    const { error } = await withTimeout(
      supabase.from('user_lures').delete().eq('id', id),
      TIMEOUT_MS,
      'deleteUserLure',
    );
    if (error) {
      console.warn('[Lures] deleteUserLure error:', error.message);
      return { ok: false, reason: 'error' };
    }
    return { ok: true };
  } catch (e) {
    console.warn('[Lures] deleteUserLure network error:', e);
    return { ok: false, reason: 'error' };
  }
}
