import { CATALOG_LURE_COLUMNS, normalizeLureText, type CatalogLure } from '@/lib/lureSpecs';
import { isSchemaMissing, isTransientLureError, type UserLure } from '@/lib/lureStorage';
import { isOnline, withTimeout } from '@/lib/net';
import { supabase } from '@/lib/supabase';
import { LURE_MEDIA_BUCKET } from '@/lib/uploadLureMedia';

// ─── Catalogue commun de leurres (table `lure_catalog`) ───────────────────────
// Appels Supabase vers le catalogue partagé. Même forme que lib/zones.ts :
// chaque fonction vérifie le réseau, borne la durée de l'appel et retourne un
// résultat typé { ok: true, … } | { ok: false, reason } — jamais d'exception.
//
// Règles (imposées par la base, voir supabase/lure_catalog_migration.sql) :
//   • lire     : tout utilisateur connecté
//   • créer    : uniquement par la fonction publish_lure
//   • modifier : le créateur de la fiche ou un administrateur
//   • supprimer: personne (l'administrateur masque ou fusionne)

const TIMEOUT_MS = 10000;

// ─── Photos ───────────────────────────────────────────────────────────────────

/** URL publique d'un fichier du bucket (calcul local, aucun appel réseau). */
export function publicLureMediaUrl(storagePath: string): string {
  return supabase.storage.from(LURE_MEDIA_BUCKET).getPublicUrl(storagePath).data.publicUrl;
}

/** Photo de référence d'une fiche du catalogue. */
export function catalogPhotoUrl(catalog: CatalogLure | null | undefined): string | null {
  return catalog?.photo_path ? publicLureMediaUrl(catalog.photo_path) : null;
}

/** Photo à afficher pour un leurre de ma boîte : la mienne, sinon celle de la fiche. */
export function lurePhotoUrl(lure: UserLure | null | undefined): string | null {
  if (!lure) return null;
  return lure.photo_url ?? catalogPhotoUrl(lure.catalog);
}

const PHOTO_PATH_PATTERN = /^lures\/[0-9a-f-]{36}\/[A-Za-z0-9._-]{1,80}$/;

/**
 * Retrouve le chemin de stockage à partir d'une URL publique du bucket — sert à
 * réutiliser la photo d'un leurre privé quand on le publie. Retourne null si
 * l'URL ne désigne pas un fichier du dossier `lures/<userId>/` de l'utilisateur
 * (la base refuserait de toute façon la photo de quelqu'un d'autre).
 */
export function storagePathFromPublicUrl(
  url: string | null | undefined,
  userId: string,
): string | null {
  if (!url) return null;
  const marker = `/storage/v1/object/public/${LURE_MEDIA_BUCKET}/`;
  const start = url.indexOf(marker);
  if (start < 0) return null;
  let path = url.slice(start + marker.length).split('?')[0];
  try {
    path = decodeURIComponent(path);
  } catch {
    return null;
  }
  if (!PHOTO_PATH_PATTERN.test(path)) return null;
  return path.startsWith(`lures/${userId}/`) ? path : null;
}

// ─── Lecture ──────────────────────────────────────────────────────────────────

function toCatalogLure(raw: unknown): CatalogLure | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.model !== 'string') return null;
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
  return {
    id: r.id,
    brand: text(r.brand),
    model: r.model,
    size_label: text(r.size_label),
    color_name: text(r.color_name),
    display_name: typeof r.display_name === 'string' ? r.display_name : r.model,
    category: text(r.category),
    depth_min_m: num(r.depth_min_m),
    depth_max_m: num(r.depth_max_m),
    speed_min_kmh: num(r.speed_min_kmh),
    speed_max_kmh: num(r.speed_max_kmh),
    target_species: Array.isArray(r.target_species)
      ? r.target_species.filter((s): s is string => typeof s === 'string')
      : [],
    usage_notes: text(r.usage_notes),
    specs_source: r.specs_source === 'ai' ? 'ai' : 'user',
    specs_verified: r.specs_verified !== false,
    photo_path: text(r.photo_path),
    created_by: text(r.created_by),
    status: r.status === 'merged' || r.status === 'hidden' ? r.status : 'active',
  };
}

function toUserLureFromRpc(rawBox: unknown, catalog: CatalogLure | null): UserLure | null {
  if (!rawBox || typeof rawBox !== 'object') return null;
  const r = rawBox as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.user_id !== 'string' || typeof r.name !== 'string') return null;
  const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
  return {
    id: r.id,
    user_id: r.user_id,
    name: r.name,
    size: text(r.size),
    color: text(r.color),
    notes: text(r.notes),
    photo_url: text(r.photo_url),
    created_at: typeof r.created_at === 'string' ? r.created_at : new Date().toISOString(),
    catalog_lure_id: text(r.catalog_lure_id),
    catalog,
  };
}

export type CatalogFailure = 'offline' | 'unavailable' | 'error';

export type CatalogSearchResult =
  | { ok: true; lures: CatalogLure[]; hasMore: boolean }
  | { ok: false; reason: CatalogFailure };

/**
 * Cherche dans le catalogue commun. Chaque mot saisi doit se retrouver dans le
 * nom, la catégorie ou les espèces de la fiche (sans tenir compte des accents ni
 * des majuscules). Sans mot : toutes les fiches, par ordre alphabétique.
 *   reason 'unavailable' = le script SQL du catalogue n'a pas été exécuté.
 */
export async function searchCatalog(options: {
  query?: string;
  category?: string | null;
  limit?: number;
  offset?: number;
}): Promise<CatalogSearchResult> {
  const { query = '', category = null, limit = 30, offset = 0 } = options;
  try {
    if (!(await isOnline())) return { ok: false, reason: 'offline' };

    let request = supabase.from('lure_catalog').select(CATALOG_LURE_COLUMNS).eq('status', 'active');
    // Les mots sont normalisés (a-z, 0-9) : aucun caractère spécial à échapper.
    const terms = normalizeLureText(query).split(' ').filter(Boolean).slice(0, 6);
    for (const term of terms) request = request.ilike('search_text', `%${term}%`);
    if (category) request = request.eq('category', category);

    // On demande une ligne de plus que la page pour savoir s'il en reste.
    const { data, error } = await withTimeout(
      request.order('display_name').order('id').range(offset, offset + limit),
      TIMEOUT_MS,
      'searchCatalog',
    );
    if (error) {
      if (isSchemaMissing(error)) return { ok: false, reason: 'unavailable' };
      console.warn('[Catalog] searchCatalog error:', error.message);
      return { ok: false, reason: 'error' };
    }
    const rows = ((data ?? []) as unknown[])
      .map(toCatalogLure)
      .filter((l): l is CatalogLure => l !== null);
    return { ok: true, lures: rows.slice(0, limit), hasMore: rows.length > limit };
  } catch (e) {
    console.warn('[Catalog] searchCatalog network error:', e);
    return { ok: false, reason: 'error' };
  }
}

/** Lit une fiche par son identifiant. `lure: null` = introuvable (ou masquée). */
export async function getCatalogLure(
  id: string,
): Promise<{ ok: true; lure: CatalogLure | null } | { ok: false; reason: CatalogFailure }> {
  try {
    if (!(await isOnline())) return { ok: false, reason: 'offline' };
    const { data, error } = await withTimeout(
      supabase.from('lure_catalog').select(CATALOG_LURE_COLUMNS).eq('id', id).maybeSingle(),
      TIMEOUT_MS,
      'getCatalogLure',
    );
    if (error) {
      if (isSchemaMissing(error)) return { ok: false, reason: 'unavailable' };
      console.warn('[Catalog] getCatalogLure error:', error.message);
      return { ok: false, reason: 'error' };
    }
    return { ok: true, lure: toCatalogLure(data) };
  } catch (e) {
    console.warn('[Catalog] getCatalogLure network error:', e);
    return { ok: false, reason: 'error' };
  }
}

/** Mon compte est-il administrateur du catalogue ? (false en cas de doute) */
export async function fetchIsAdmin(): Promise<boolean> {
  try {
    if (!(await isOnline())) return false;
    const { data, error } = await withTimeout(supabase.rpc('is_admin'), TIMEOUT_MS, 'fetchIsAdmin');
    if (error) return false;
    return data === true;
  } catch {
    return false;
  }
}

// ─── Écriture ─────────────────────────────────────────────────────────────────

/** Champs « métier » d'une fiche — les seuls que l'app a le droit d'écrire. */
export type CatalogLureFields = {
  brand: string | null;
  model: string;
  size_label: string | null;
  color_name: string | null;
  category: string | null;
  depth_min_m: number | null;
  depth_max_m: number | null;
  speed_min_kmh: number | null;
  speed_max_kmh: number | null;
  target_species: string[];
  usage_notes: string | null;
};

export type PublishPayload = CatalogLureFields & {
  /** Photo de la fiche : chemin dans MON dossier `lures/<mon id>/`. */
  photo_path?: string | null;
  /** Leurre privé existant à publier (son nom est conservé). */
  user_lure_id?: string;
  /** Nom dans ma boîte (par défaut : le nom de la fiche). */
  label?: string | null;
  /** Champs privés de ma boîte. */
  photo_url?: string | null;
  notes?: string | null;
};

export type PublishFailure =
  | 'offline'
  /** Pas de réponse du serveur (signal faible, délai, session pas encore restaurée) : réessayable. */
  | 'network'
  | 'unavailable'
  | 'no_session'
  | 'invalid'
  /** Le leurre de ma boîte à relier n'existe plus sur le serveur. */
  | 'not_found'
  /** La photo importée n'est plus à vérifier (déjà publiée ou écartée, ailleurs). */
  | 'draft_gone'
  | 'already_in_box'
  | 'error';

export type PublishResult =
  | {
      ok: true;
      lure: UserLure;
      /** La fiche existait déjà dans le catalogue : elle a été réutilisée telle quelle. */
      wasExisting: boolean;
      /** Ce leurre était déjà dans ma boîte. */
      boxExisting: boolean;
    }
  | { ok: false; reason: PublishFailure };

function rpcFailure(error: { code?: string | null; message?: string | null }): PublishFailure {
  if (isSchemaMissing(error)) return 'unavailable';
  if (isTransientLureError(error)) return 'network';
  const msg = error.message ?? '';
  if (msg.includes('not_authenticated')) return 'no_session';
  if (msg.includes('already_in_box')) return 'already_in_box';
  // Photo importée déjà publiée / rejetée — à ne pas confondre avec le leurre de ma
  // boîte introuvable : dans ce second cas la photo, elle, est toujours à vérifier.
  if (msg.includes('draft_not_found')) return 'draft_gone';
  if (msg.includes('lure_not_found')) return 'not_found';
  if (
    msg.includes('model_required') ||
    msg.includes('invalid_payload') ||
    msg.includes('invalid_photo_path') ||
    error.code === '23514' || // contrainte CHECK (longueur, plage de valeurs…)
    error.code === '22P02' || // texte qui n'est pas un nombre / un uuid
    error.code === '22003' // nombre hors limites
  ) {
    return 'invalid';
  }
  return 'error';
}

/**
 * Crée une fiche dans le catalogue commun (ou retrouve la fiche identique déjà
 * présente) ET l'ajoute à ma boîte, en une seule transaction côté serveur.
 */
export async function publishLure(payload: PublishPayload): Promise<PublishResult> {
  try {
    if (!(await isOnline())) return { ok: false, reason: 'offline' };
    const { data, error } = await withTimeout(
      supabase.rpc('publish_lure', { p_payload: payload }),
      15000,
      'publishLure',
    );
    if (error) {
      const reason = rpcFailure(error);
      if (reason === 'error') console.warn('[Catalog] publishLure error:', error.message);
      return { ok: false, reason };
    }
    return publishResult(data);
  } catch (e) {
    console.warn('[Catalog] publishLure network error:', e);
    return { ok: false, reason: 'network' };
  }
}

function publishResult(data: unknown): PublishResult {
  const result = (data ?? {}) as Record<string, unknown>;
  const catalog = toCatalogLure(result.catalog);
  const lure = toUserLureFromRpc(result.user_lure, catalog);
  if (!lure) return { ok: false, reason: 'error' };
  return {
    ok: true,
    lure,
    wasExisting: result.was_existing === true,
    boxExisting: result.box_existing === true,
  };
}

/**
 * Publie le leurre d'une PHOTO IMPORTÉE (brouillon de lure_images). Même charge
 * utile que publishLure ; côté serveur, dans la même transaction, la photo du
 * brouillon devient la photo de la fiche et une photo de référence du leurre.
 * Rejouable : un brouillon déjà publié rend le même leurre.
 *   'draft_gone' = la photo n'est plus un brouillon (publiée ou rejetée ailleurs) ;
 *   'not_found'  = le leurre privé à relier (`user_lure_id`) n'existe plus sur le serveur.
 */
export async function publishLureFromDraft(
  imageId: string,
  payload: PublishPayload,
): Promise<PublishResult> {
  try {
    if (!(await isOnline())) return { ok: false, reason: 'offline' };
    const { data, error } = await withTimeout(
      supabase.rpc('publish_lure_from_draft', { p_image_id: imageId, p_payload: payload }),
      15000,
      'publishLureFromDraft',
    );
    if (error) {
      const reason = rpcFailure(error);
      if (reason === 'error') console.warn('[Catalog] publishLureFromDraft error:', error.message);
      return { ok: false, reason };
    }
    return publishResult(data);
  } catch (e) {
    console.warn('[Catalog] publishLureFromDraft network error:', e);
    return { ok: false, reason: 'network' };
  }
}

export type AddToBoxResult =
  | {
      ok: true;
      lure: UserLure;
      /** Ce leurre était déjà dans ma boîte. */
      boxExisting: boolean;
      /** Un de mes leurres privés portait ce nom : il a été relié à la fiche. */
      linkedExisting: boolean;
    }
  | { ok: false; reason: PublishFailure };

/** Ajoute une fiche existante du catalogue à ma boîte. */
export async function addCatalogLureToBox(catalogLureId: string): Promise<AddToBoxResult> {
  try {
    if (!(await isOnline())) return { ok: false, reason: 'offline' };
    const { data, error } = await withTimeout(
      supabase.rpc('add_lure_to_box', { p_lure_id: catalogLureId }),
      TIMEOUT_MS,
      'addCatalogLureToBox',
    );
    if (error) {
      const reason = rpcFailure(error);
      if (reason === 'error') console.warn('[Catalog] addCatalogLureToBox error:', error.message);
      return { ok: false, reason };
    }
    const result = (data ?? {}) as Record<string, unknown>;
    const catalog = toCatalogLure(result.catalog);
    const lure = toUserLureFromRpc(result.user_lure, catalog);
    if (!lure) return { ok: false, reason: 'error' };
    return {
      ok: true,
      lure,
      boxExisting: result.box_existing === true,
      linkedExisting: result.linked_existing === true,
    };
  } catch (e) {
    console.warn('[Catalog] addCatalogLureToBox network error:', e);
    return { ok: false, reason: 'network' };
  }
}

export type UpdateCatalogResult =
  | { ok: true; catalog: CatalogLure }
  | {
      ok: false;
      reason: 'offline' | 'network' | 'unavailable' | 'duplicate' | 'not_allowed' | 'invalid' | 'error';
    };

function updateFailure(error: { code?: string | null; message?: string | null }): Exclude<
  UpdateCatalogResult,
  { ok: true }
>['reason'] {
  if (isSchemaMissing(error)) return 'unavailable';
  if (isTransientLureError(error)) return 'network';
  if (error.code === '23505') return 'duplicate';
  if (error.code === '42501') return 'not_allowed';
  if (error.code === '23514' || error.code === '22P02' || error.code === '22003') return 'invalid';
  return 'error';
}

/**
 * Modifie une fiche du catalogue (créateur ou administrateur seulement).
 * N'envoie QUE les colonnes que la base autorise à modifier ; `photo_path`
 * n'est envoyé que s'il est fourni (undefined = photo inchangée).
 *   'duplicate'   = une autre fiche active porte déjà ce nom
 *   'not_allowed' = je ne suis ni le créateur ni un administrateur
 */
export async function updateCatalogLure(
  id: string,
  fields: CatalogLureFields & { photo_path?: string | null },
): Promise<UpdateCatalogResult> {
  try {
    if (!(await isOnline())) return { ok: false, reason: 'offline' };

    const changes: Record<string, unknown> = {
      brand: fields.brand,
      model: fields.model,
      size_label: fields.size_label,
      color_name: fields.color_name,
      category: fields.category,
      depth_min_m: fields.depth_min_m,
      depth_max_m: fields.depth_max_m,
      speed_min_kmh: fields.speed_min_kmh,
      speed_max_kmh: fields.speed_max_kmh,
      target_species: fields.target_species,
      usage_notes: fields.usage_notes,
      // Une personne vient de relire la fiche : elle n'est plus « à vérifier ».
      specs_verified: true,
    };
    if (fields.photo_path !== undefined) changes.photo_path = fields.photo_path;

    const { data, error } = await withTimeout(
      supabase.from('lure_catalog').update(changes).eq('id', id).select(CATALOG_LURE_COLUMNS),
      TIMEOUT_MS,
      'updateCatalogLure',
    );
    if (error) {
      const reason = updateFailure(error);
      if (reason === 'error') console.warn('[Catalog] updateCatalogLure error:', error.message);
      return { ok: false, reason };
    }
    // Aucune ligne retournée : les règles d'accès ont écarté la fiche.
    const rows = (data ?? []) as unknown[];
    const catalog = rows.length > 0 ? toCatalogLure(rows[0]) : null;
    if (!catalog) return { ok: false, reason: 'not_allowed' };
    return { ok: true, catalog };
  } catch (e) {
    console.warn('[Catalog] updateCatalogLure network error:', e);
    return { ok: false, reason: 'network' };
  }
}

/**
 * Inscrit la photo de référence d'une fiche (créateur ou administrateur seulement),
 * sans toucher à ses autres champs. Sert quand la photo est envoyée APRÈS la
 * création de la fiche : le leurre est utilisable tout de suite, la photo suit.
 */
export async function setCatalogLurePhoto(
  id: string,
  photoPath: string,
): Promise<UpdateCatalogResult> {
  try {
    if (!(await isOnline())) return { ok: false, reason: 'offline' };
    const { data, error } = await withTimeout(
      supabase
        .from('lure_catalog')
        .update({ photo_path: photoPath })
        .eq('id', id)
        .select(CATALOG_LURE_COLUMNS),
      TIMEOUT_MS,
      'setCatalogLurePhoto',
    );
    if (error) {
      const reason = updateFailure(error);
      if (reason === 'error') console.warn('[Catalog] setCatalogLurePhoto error:', error.message);
      return { ok: false, reason };
    }
    const rows = (data ?? []) as unknown[];
    const catalog = rows.length > 0 ? toCatalogLure(rows[0]) : null;
    if (!catalog) return { ok: false, reason: 'not_allowed' };
    return { ok: true, catalog };
  } catch (e) {
    console.warn('[Catalog] setCatalogLurePhoto network error:', e);
    return { ok: false, reason: 'network' };
  }
}
