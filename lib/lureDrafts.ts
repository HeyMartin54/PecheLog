import AsyncStorage from '@react-native-async-storage/async-storage';

import { composeLureName, LURE_CATEGORIES, type LurePrefill } from '@/lib/lureSpecs';
import { isSchemaMissing, isTransientLureError } from '@/lib/lureStorage';
import { isOnline, withTimeout } from '@/lib/net';
import { supabase } from '@/lib/supabase';

// ─── Photos de leurres importées : les « brouillons » (table `lure_images`) ────
// Une photo importée devient un brouillon ; l'IA propose une fiche ; le pêcheur
// la relit puis publie (ou rejette la photo). Accès bas niveau à Supabase, même
// forme que lib/lureCatalog.ts : chaque fonction vérifie le réseau, borne sa
// durée et rend { ok: true, … } | { ok: false, reason } — jamais d'exception.
//
// Les écrans passent par le hook `useLureDrafts` (lib/hooks/useLureDrafts.ts).
// Aucune écriture directe dans la table : tout passe par les fonctions SQL de
// supabase/lure_images_migration.sql et par la fonction serveur « lure-vision ».

const TIMEOUT_MS = 10000;
/** Brouillons lus (et gardés en cache) au plus — le serveur en accepte 500 par compte. */
const DRAFTS_LIMIT = 300;

export type LurePhotoDraft = {
  id: string;
  user_id: string | null;
  /** Fiche du catalogue, une fois la photo publiée (toujours null pour un brouillon). */
  lure_id: string | null;
  status: 'draft' | 'reference' | 'rejected';
  /** Chemin du fichier dans le bucket public lure-media. */
  storage_path: string;
  /** none = pas encore analysée · done = proposition · empty = rien à proposer · failed = à réessayer */
  ai_status: 'none' | 'done' | 'empty' | 'failed';
  ai_suggestion: Record<string, unknown> | null;
  ai_model: string | null;
  ai_attempts: number;
  ai_requested_at: string | null;
  /** Fiche active du catalogue qui porte déjà le nom proposé. */
  suggested_lure_id: string | null;
  created_at: string;
  updated_at: string;
};

const DRAFT_COLUMNS: string =
  'id, user_id, lure_id, status, storage_path, ai_status, ai_suggestion, ai_model, ai_attempts, ' +
  'ai_requested_at, suggested_lure_id, created_at, updated_at';

export function toLurePhotoDraft(raw: unknown): LurePhotoDraft | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.storage_path !== 'string') return null;
  const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
  const status = r.status === 'reference' || r.status === 'rejected' ? r.status : 'draft';
  const aiStatus =
    r.ai_status === 'done' || r.ai_status === 'empty' || r.ai_status === 'failed' ? r.ai_status : 'none';
  return {
    id: r.id,
    user_id: text(r.user_id),
    lure_id: text(r.lure_id),
    status,
    storage_path: r.storage_path,
    ai_status: aiStatus,
    ai_suggestion:
      r.ai_suggestion && typeof r.ai_suggestion === 'object' && !Array.isArray(r.ai_suggestion)
        ? (r.ai_suggestion as Record<string, unknown>)
        : null,
    ai_model: text(r.ai_model),
    ai_attempts: typeof r.ai_attempts === 'number' && Number.isFinite(r.ai_attempts) ? r.ai_attempts : 0,
    ai_requested_at: text(r.ai_requested_at),
    suggested_lure_id: text(r.suggested_lure_id),
    created_at: text(r.created_at) ?? new Date().toISOString(),
    updated_at: text(r.updated_at) ?? new Date().toISOString(),
  };
}

// ─── Proposition de l'IA ──────────────────────────────────────────────────────

/** Pourquoi l'IA n'a rien proposé (ai_status = 'empty'). */
export type NoSuggestionReason =
  | 'no_lure' // aucun leurre sur la photo
  | 'several_lures' // plusieurs leurres différents : une photo par leurre
  | 'nothing_recognised'
  | 'photo_unreadable'
  | 'declined';

export function noSuggestionReason(draft: LurePhotoDraft): NoSuggestionReason | null {
  if (draft.ai_status !== 'empty') return null;
  const reason = draft.ai_suggestion?.reason;
  return reason === 'no_lure' ||
    reason === 'several_lures' ||
    reason === 'photo_unreadable' ||
    reason === 'declined'
    ? reason
    : 'nothing_recognised';
}

/** Confiance annoncée par l'IA pour la marque et le modèle. */
export type SuggestionConfidence = 'high' | 'medium' | 'low';

/**
 * Proposition de l'IA sous la forme attendue par le formulaire (unités de
 * stockage : mètres, km/h). null s'il n'y en a pas. Chaque valeur est revérifiée :
 * la proposition vient du serveur, mais c'est du JSON libre.
 */
export function draftPrefill(draft: LurePhotoDraft): LurePrefill | null {
  if (draft.ai_status !== 'done' || !draft.ai_suggestion) return null;
  const s = draft.ai_suggestion;
  const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  const category = (LURE_CATEGORIES as readonly string[]).includes(text(s.category)) ? text(s.category) : null;
  return {
    brand: text(s.brand),
    model: text(s.model),
    size: text(s.size_label),
    color: text(s.color_name),
    category,
    depthMinM: num(s.depth_min_m),
    depthMaxM: num(s.depth_max_m),
    speedMinKmh: num(s.speed_min_kmh),
    speedMaxKmh: num(s.speed_max_kmh),
    targetSpecies: Array.isArray(s.target_species)
      ? s.target_species.filter((x): x is string => typeof x === 'string' && x.trim() !== '').slice(0, 6)
      : [],
    usageNotes: text(s.usage_notes),
  };
}

export function draftConfidence(draft: LurePhotoDraft): SuggestionConfidence | null {
  if (draft.ai_status !== 'done') return null;
  const c = draft.ai_suggestion?.confidence;
  return c === 'high' || c === 'medium' || c === 'low' ? c : null;
}

/** Nom proposé pour ce brouillon (« Rapala X-Rap 10 cm Perch »), ou '' s'il n'y en a pas. */
export function draftProposedName(draft: LurePhotoDraft): string {
  const p = draftPrefill(draft);
  return p ? composeLureName(p.brand, p.model, p.size, p.color) : '';
}

// ─── Cache local (affichage immédiat, avec ou sans réseau) ────────────────────

const cacheKey = (userId: string) => `lure_drafts_cache_${userId}`;

export async function getCachedLureDrafts(userId: string): Promise<LurePhotoDraft[]> {
  try {
    const raw = await AsyncStorage.getItem(cacheKey(userId));
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.map(toLurePhotoDraft).filter((d): d is LurePhotoDraft => d !== null);
  } catch {
    return [];
  }
}

export async function setCachedLureDrafts(userId: string, drafts: LurePhotoDraft[]): Promise<void> {
  try {
    await AsyncStorage.setItem(cacheKey(userId), JSON.stringify(drafts.slice(0, DRAFTS_LIMIT)));
  } catch {}
}

// ─── Appels au serveur ────────────────────────────────────────────────────────

export type DraftFailure =
  | 'offline' // pas de réseau
  | 'network' // pas de réponse (signal faible, session pas encore restaurée) : réessayable
  | 'no_session'
  | 'unavailable' // le script SQL de la Phase 2 n'a pas été exécuté
  | 'not_found' // le brouillon n'existe plus (déjà publié ou rejeté)
  | 'too_many_drafts'
  | 'refused' // le serveur refuse cette photo
  | 'error';

export type DraftResult = { ok: true; draft: LurePhotoDraft } | { ok: false; reason: DraftFailure };
export type DraftsResult = { ok: true; drafts: LurePhotoDraft[] } | { ok: false; reason: DraftFailure };

function draftFailure(error: { code?: string | null; message?: string | null }): DraftFailure {
  if (isSchemaMissing(error)) return 'unavailable';
  if (isTransientLureError(error)) return 'network';
  const msg = error.message ?? '';
  const code = error.code ?? '';
  // Jeton absent, expiré ou refusé.
  if (msg.includes('not_authenticated') || code === '42501' || code.startsWith('PGRST3')) return 'no_session';
  if (msg.includes('draft_not_found')) return 'not_found';
  if (msg.includes('too_many_drafts')) return 'too_many_drafts';
  if (msg.includes('invalid_photo_path') || msg.includes('photo_not_found') || msg.includes('invalid_payload')) {
    return 'refused';
  }
  return 'error';
}

/**
 * Mes brouillons (photos importées, pas encore publiées), du plus ancien au plus
 * récent. Un échec ne rend JAMAIS une liste vide : l'appelant garde ce qu'il a.
 */
export async function fetchLureDrafts(userId: string): Promise<DraftsResult> {
  try {
    if (!(await isOnline())) return { ok: false, reason: 'offline' };
    const { data, error } = await withTimeout(
      supabase
        .from('lure_images')
        .select(DRAFT_COLUMNS)
        .eq('user_id', userId)
        .eq('status', 'draft')
        .order('created_at', { ascending: true })
        .limit(DRAFTS_LIMIT),
      TIMEOUT_MS,
      'fetchLureDrafts',
    );
    if (error || !data) {
      const reason = draftFailure(error ?? {});
      if (reason === 'error') console.warn('[Drafts] fetchLureDrafts error:', error?.message);
      return { ok: false, reason };
    }
    const drafts = (data as unknown[]).map(toLurePhotoDraft).filter((d): d is LurePhotoDraft => d !== null);
    return { ok: true, drafts };
  } catch (e) {
    console.warn('[Drafts] fetchLureDrafts network error:', e);
    return { ok: false, reason: 'network' };
  }
}

async function draftRpc(name: string, args: Record<string, unknown>): Promise<DraftResult> {
  try {
    if (!(await isOnline())) return { ok: false, reason: 'offline' };
    const { data, error } = await withTimeout(supabase.rpc(name, args), TIMEOUT_MS, name);
    if (error) {
      const reason = draftFailure(error);
      if (reason === 'error') console.warn(`[Drafts] ${name} error:`, error.message);
      return { ok: false, reason };
    }
    const draft = toLurePhotoDraft(data);
    return draft ? { ok: true, draft } : { ok: false, reason: 'error' };
  } catch (e) {
    console.warn(`[Drafts] ${name} network error:`, e);
    return { ok: false, reason: 'network' };
  }
}

/**
 * Enregistre comme brouillon une photo DÉJÀ envoyée dans lure-media/lures/<moi>/.
 * Rejouable : la même photo rend toujours le même brouillon.
 */
export function createLureDraft(storagePath: string): Promise<DraftResult> {
  return draftRpc('create_lure_draft', { p_storage_path: storagePath });
}

/** Écarte une photo : elle quitte les brouillons. */
export function rejectLureDraft(imageId: string): Promise<DraftResult> {
  return draftRpc('reject_lure_draft', { p_image_id: imageId });
}

// ─── Proposition de l'IA (fonction serveur « lure-vision ») ───────────────────

export type AnalysisFailure =
  | 'offline'
  | 'network' // pas de réponse à temps — l'analyse a pu aboutir quand même côté serveur
  | 'no_session'
  | 'ai_unavailable' // fonction non déployée, clé de l'IA absente, script SQL absent — rien n'a été compté
  | 'ai_rejected' // la clé de l'IA est refusée par le service : chaque nouvel essai serait compté pour rien
  | 'ai_busy' // service surchargé : réessayer un peu plus tard
  | 'quota' // plafond quotidien atteint
  | 'attempts' // cette photo a déjà été analysée trop de fois
  | 'already_done' // le serveur a déjà la proposition (une réponse précédente s'est perdue) : relire le brouillon
  | 'in_progress' // une analyse de cette photo est peut-être encore en cours sur le serveur
  | 'not_found' // brouillon publié ou rejeté entre-temps
  | 'failed'; // échec de cette analyse (réessayable)

export type AnalysisResult =
  | { ok: true; draft: LurePhotoDraft | null }
  | { ok: false; reason: AnalysisFailure };

function analysisFailure(status: number, code: string): AnalysisFailure {
  if (status === 401 || status === 403) return 'no_session';
  // 404 sans notre code = la fonction elle-même n'existe pas (pas encore déployée).
  if (status === 404) return code === 'draft_not_found' ? 'not_found' : 'ai_unavailable';
  if (status === 429) return 'quota';
  if (status === 409) {
    if (code === 'already_analysed') return 'already_done';
    return code === 'analysis_in_progress' ? 'in_progress' : 'attempts';
  }
  if (status === 503) {
    if (code === 'ai_busy') return 'ai_busy';
    return code === 'ai_key_rejected' ? 'ai_rejected' : 'ai_unavailable';
  }
  return 'failed';
}

/**
 * Demande à l'IA une proposition pour ce brouillon. La proposition est rangée
 * sur le brouillon par le serveur ; le brouillon à jour est rendu.
 */
export async function analyzeLureDraft(imageId: string): Promise<AnalysisResult> {
  try {
    if (!(await isOnline())) return { ok: false, reason: 'offline' };
    const { data, error } = await supabase.functions.invoke('lure-vision', {
      body: { action: 'analyze', image_id: imageId },
    });
    if (!error) {
      const body = (data && typeof data === 'object' ? data : {}) as { image?: unknown };
      return { ok: true, draft: toLurePhotoDraft(body.image) };
    }

    // Réponse HTTP d'erreur : `context` est la réponse elle-même. Sinon : pas de réponse.
    const context = (error as { context?: unknown }).context as
      | { status?: unknown; json?: () => Promise<unknown> }
      | undefined;
    const status = typeof context?.status === 'number' ? context.status : 0;
    if (!status) return { ok: false, reason: 'network' };

    let code = '';
    try {
      const body = (await context?.json?.()) as { error?: unknown } | null;
      code = typeof body?.error === 'string' ? body.error : '';
    } catch {
      code = '';
    }
    return { ok: false, reason: analysisFailure(status, code) };
  } catch (e) {
    console.warn('[Drafts] analyzeLureDraft network error:', e);
    return { ok: false, reason: 'network' };
  }
}
