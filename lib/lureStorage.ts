import AsyncStorage from '@react-native-async-storage/async-storage';

import { CATALOG_LURE_COLUMNS, type CatalogLure } from '@/lib/lureSpecs';
import { isNetworkError, isOnline, withTimeout } from '@/lib/net';
import { generateUuid } from '@/lib/uuid';
import { SESSION_MISSING_MESSAGE, supabase } from './supabase';

// ─── Ma boîte à leurres (table `user_lures`) ──────────────────────────────────
// Accès bas niveau : cache local + lecture/écriture Supabase.
// Les écrans n'appellent PAS ces fonctions directement : ils passent par le hook
// `useLureBox` (lib/hooks/useLureBox.ts), qui garde une seule liste pour toute l'app.
//
// Le sélecteur de leurre doit fonctionner sur l'eau, sans réseau :
//  • la liste vient du cache local, mise à jour quand le serveur répond ;
//  • un échec réseau ne modifie JAMAIS le cache (`fetchUserLures` retourne null) ;
//  • un leurre créé sans réseau est gardé localement (`pending`) et envoyé plus
//    tard. Son UUID est créé sur l'appareil : l'envoi peut être rejoué sans
//    créer de doublon.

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
  /** Local uniquement : créé hors-ligne, pas encore envoyé au serveur (toujours un leurre privé). */
  pending?: boolean;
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

/**
 * Échec passager (réseau, délai, session pas encore restaurée) : réessayer plus
 * tard a un sens. Le contraire d'un refus du serveur, qui est définitif pour ces données.
 */
export function isTransientLureError(error: unknown): boolean {
  if (!error) return true; // pas de réponse exploitable
  if (isNetworkError(error)) return true;
  const message = (error as { message?: string }).message ?? (typeof error === 'string' ? error : '');
  return message.includes(SESSION_MISSING_MESSAGE);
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

// Toutes les écritures du cache passent l'une APRÈS l'autre. Deux écritures
// peuvent être demandées presque en même temps (le magasin des leurres qui
// enregistre un nouveau leurre, le moteur de synchronisation qui note un envoi) :
// sans cet ordre, une lecture-modification-écriture pouvait réécrire une liste
// lue AVANT l'autre écriture, et faire disparaître du cache un leurre tout juste créé.
let cacheWrites: Promise<void> = Promise.resolve();

function inCacheOrder(task: () => Promise<void>): Promise<void> {
  const run = cacheWrites.then(task).catch(() => undefined);
  cacheWrites = run;
  return run;
}

/** Remplace la liste en cache (à sa place dans la file des écritures). */
export function setCachedLures(userId: string, lures: UserLure[]): Promise<void> {
  const serialized = JSON.stringify(lures);
  return inCacheOrder(() => AsyncStorage.setItem(cacheKey(userId), serialized));
}

/**
 * Modifie la liste en cache à partir de son contenu DU MOMENT : la lecture et
 * l'écriture se font d'un seul tenant, aucune autre écriture ne s'intercale.
 */
export function updateCachedLures(
  userId: string,
  update: (lures: UserLure[]) => UserLure[],
): Promise<void> {
  return inCacheOrder(async () => {
    const latest = await getCachedLures(userId);
    await AsyncStorage.setItem(cacheKey(userId), JSON.stringify(update(latest)));
  });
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
 * erreur, pas de session) — jamais une liste vide. L'appelant garde alors son
 * cache : c'est ce qui évite d'effacer la boîte quand il n'y a pas de signal.
 * Les leurres encore « en attente » sur l'appareil ne sont pas dans cette liste :
 * l'appelant les y ajoute (voir `mergePendingLures`).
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

/**
 * Liste du serveur + leurres créés hors-ligne qui n'y sont pas encore.
 * `local` est la liste connue de l'appareil (cache ou magasin).
 */
export function mergePendingLures(remote: UserLure[], local: UserLure[]): UserLure[] {
  const remoteIds = new Set(remote.map((l) => l.id));
  const stillPending = local.filter((l) => l.pending && !remoteIds.has(l.id));
  return sortLures([...remote, ...stillPending]);
}

// ─── Leurres créés hors-ligne ─────────────────────────────────────────────────

/**
 * Fabrique un leurre PRIVÉ « en attente » : il n'existe que sur l'appareil, est
 * utilisable tout de suite et sera envoyé par `syncPendingLures`.
 */
export function newPendingLure(userId: string, fields: PrivateLureFields, id: string = generateUuid()): UserLure {
  return {
    id,
    user_id: userId,
    name: fields.name,
    size: fields.size,
    color: fields.color,
    notes: fields.notes,
    photo_url: fields.photo_url,
    created_at: new Date().toISOString(),
    catalog_lure_id: null,
    catalog: null,
    pending: true,
  };
}

type CacheListener = (userId: string) => void;
const cacheListeners = new Set<CacheListener>();

/**
 * Prévenu quand le cache a été modifié EN DEHORS du magasin de `useLureBox`
 * (leurres en attente envoyés par le moteur de synchronisation).
 */
export function subscribeLureCache(listener: CacheListener): () => void {
  cacheListeners.add(listener);
  return () => {
    cacheListeners.delete(listener);
  };
}

/**
 * Envoie les leurres créés hors-ligne. Retourne true s'il n'en reste aucun.
 * Rejouable : l'identifiant vient de l'appareil, un leurre déjà reçu par le
 * serveur (réponse perdue la fois précédente) est simplement confirmé.
 */
export async function syncPendingLures(userId: string): Promise<boolean> {
  const cached = await getCachedLures(userId);
  const pending = cached.filter((l) => l.pending);
  if (pending.length === 0) return true;

  const sent = new Set<string>();
  for (const lure of pending) {
    try {
      const { error } = await withTimeout(
        supabase.from('user_lures').insert({
          id: lure.id,
          user_id: userId,
          name: lure.name,
          size: lure.size,
          color: lure.color,
          notes: lure.notes,
          photo_url: lure.photo_url,
        }),
        TIMEOUT_MS,
        'user_lures insert',
      );
      // 23505 = déjà présent (envoi précédent dont la réponse s'était perdue)
      if (!error || error.code === '23505') sent.add(lure.id);
      else if (isTransientLureError(error)) break;
      // autre refus : ce leurre reste en attente, on passe au suivant
    } catch {
      break; // réseau indisponible : inutile d'essayer les suivants
    }
  }

  if (sent.size > 0) {
    // Le cache a pu changer pendant les envois : on part de son contenu du moment.
    await updateCachedLures(userId, (latest) =>
      latest.map((l) => (sent.has(l.id) ? { ...l, pending: undefined } : l)),
    );
    cacheListeners.forEach((listener) => {
      try {
        listener(userId);
      } catch {
        /* un abonné en erreur ne doit pas empêcher les autres */
      }
    });
  }
  return sent.size === pending.length;
}

// ─── Écritures (partie privée) ────────────────────────────────────────────────

export type PrivateLureCreation =
  | { ok: true; lure: UserLure }
  /** `transient` : true = pas de réponse du serveur (réessayable) · false = refus explicite. */
  | { ok: false; transient: boolean };

/**
 * Crée un leurre PRIVÉ (sans fiche de catalogue) sur le serveur.
 *
 * Seules les colonnes de la table sont envoyées (jamais un champ du formulaire
 * tel que la photo choisie : envoyé comme colonne, il faisait refuser toute la
 * création). L'identifiant est créé sur l'appareil : `id` permet de rejouer un
 * envoi sans doublon.
 */
export async function createPrivateLure(
  userId: string,
  fields: PrivateLureFields,
  id: string = generateUuid(),
): Promise<PrivateLureCreation> {
  try {
    if (!(await isOnline())) return { ok: false, transient: true };
    const { data, error } = await withTimeout(
      supabase
        .from('user_lures')
        .insert({
          id,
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
      return { ok: false, transient: isTransientLureError(error) };
    }
    return { ok: true, lure: toUserLure(data as unknown as RawUserLure) };
  } catch (e) {
    console.warn('[Lures] createPrivateLure network error:', e);
    return { ok: false, transient: true };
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
