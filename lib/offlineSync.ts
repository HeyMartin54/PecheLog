import AsyncStorage from '@react-native-async-storage/async-storage';

import { CATCH_SELECT_ALL, type CachedCatch } from '@/lib/catchCache';
import { applyServerCatch, getCatchById, removeLocalCatch } from '@/lib/catchStore';
import { fetchWithTimeout, isNetworkError, mayReachNetwork } from '@/lib/net';
import {
  deleteLocalMedia,
  getLocalMediaState,
  getQueue,
  getQueueItem,
  queueItemToCatch,
  removeQueueItem,
  resolveMediaUri,
  summarizeQueue,
  updateQueueItem,
  type QueueItem,
  type QueuedMedia,
} from '@/lib/offlineQueue';
import { SESSION_MISSING_MESSAGE, supabase } from '@/lib/supabase';
import { UploadError, uploadMediaFile } from '@/lib/uploadMedia';

// Ré-exports : les écrans importent tout ce qui touche à la file depuis ici.
export {
  OFFLINE_QUEUE_KEY,
  enqueueCatch,
  enqueueOfflineCatch,
  getOfflineQueueCount,
  getQueue,
  getQueueSummary,
  getQueuedTripCatchCount,
  persistMediaForOffline,
  removeQueueItem,
  subscribeQueue,
  type OfflineQueuedCatch,
  type QueueItem,
  type QueueSummary,
} from '@/lib/offlineQueue';

// ─── Synchronisation de la file vers Supabase ────────────────────────────────
//
// Principes :
//  • IDEMPOTENT. Chaque prise porte un UUID créé sur l'appareil. Si un envoi
//    est rejoué (réponse perdue, timeout, app tuée en cours de route), la base
//    répond « clé déjà présente » (23505) : on le traite comme un succès.
//    Aucun doublon possible.
//  • LES PRISES D'ABORD. Un passage envoie TOUTES les prises (quelques octets
//    chacune) avant la première photo. Une photo ou une vidéo qui ne passe pas
//    ne peut donc plus retenir les prises saisies après elle.
//  • RIEN N'EST RETIRÉ SANS CONFIRMATION. Un élément ne quitte la file que
//    lorsque le serveur a confirmé la prise ET tous ses médias.
//  • UNE PHOTO N'EST JAMAIS ABANDONNÉE POUR UNE PANNE. Réseau, timeout, serveur
//    surchargé : on réessaiera, indéfiniment. Seul un REFUS du serveur met le
//    fichier de côté — il reste alors sur l'appareil, visible dans Réglages.
//  • BORNÉ. Chaque étape réseau a un timeout : un passage ne peut pas rester
//    suspendu et bloquer les suivants.

export type SyncStatus = 'done' | 'empty' | 'offline' | 'interrupted';

export type SyncResult = {
  status: SyncStatus;
  /** Prises confirmées par le serveur pendant ce passage. */
  synced: number;
  /** Photos / vidéos envoyées pendant ce passage. */
  mediaUploaded: number;
  /** Éléments restant dans la file pour cet utilisateur. */
  remaining: number;
  /** Éléments refusés par le serveur (intervention requise). */
  blocked: number;
  /** Dernier message d'erreur rencontré, s'il y en a un. */
  error: string | null;
};

const INSERT_TIMEOUT_MS = 20_000;
/**
 * Après ce nombre de réponses « non autorisé » (401/403) pour un même fichier,
 * il est signalé comme refusé. Les pannes réseau ne comptent pas.
 */
const MAX_MEDIA_REFUSALS = 5;
/** Prises dont la météo reste à compléter (survit à un passage interrompu). */
const WEATHER_BACKLOG_KEY = '@pechelog_weather_backlog_v1';
const MAX_WEATHER_TRIES = 8;
const WEATHER_BATCH = 25;
/** Prises en attente supprimées par l'utilisateur alors qu'un envoi avait pu partir. */
const DELETED_PENDING_KEY = '@pechelog_deleted_pending_v1';
const DELETED_PENDING_TTL_MS = 30 * 24 * 60 * 60 * 1000;

type StepOutcome = 'ok' | 'network' | 'blocked';

// ─── Classement des erreurs ──────────────────────────────────────────────────

type PgError = { message?: string; code?: string; details?: string | null } | null;

/** Erreur passagère : réseau, timeout, session à rafraîchir, serveur surchargé. */
function isTransient(error: PgError | unknown, status: number): boolean {
  const e = (error ?? {}) as { message?: string; code?: string };
  const message = e.message ?? '';
  if (message.includes(SESSION_MISSING_MESSAGE)) return true;
  if (status === 0 || status === 401 || status === 408 || status === 429 || status >= 500) return true;
  if (e.code === 'PGRST301' || e.code === 'PGRST302' || e.code === 'PGRST303') return true; // JWT
  return isNetworkError(error);
}

function describe(error: unknown): string {
  const e = error as { message?: string; code?: string } | null;
  if (!e) return 'Erreur inconnue';
  const text = e.message ?? String(error);
  return e.code ? `${text} (${e.code})` : text;
}

// ─── Petites listes persistées (lecture-écriture sérialisée) ─────────────────

function createStoredList<T>(key: string) {
  let chain: Promise<unknown> = Promise.resolve();

  const read = async (): Promise<T[]> => {
    try {
      const raw = await AsyncStorage.getItem(key);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  };

  /** Relit puis réécrit sous verrou. Ne lève jamais (meilleur effort). */
  const update = (fn: (list: T[]) => T[]): Promise<void> => {
    const run = chain.then(async () => {
      const next = fn(await read());
      if (next.length === 0) await AsyncStorage.removeItem(key);
      else await AsyncStorage.setItem(key, JSON.stringify(next));
    });
    chain = run.catch(() => undefined);
    return run.catch((e) => { console.warn(`[Sync] Écriture de ${key} impossible`, e); });
  };

  return { read, update };
}

/** Requête bornée : annulée au bout de INSERT_TIMEOUT_MS. */
async function bounded<T>(run: (signal: AbortSignal) => PromiseLike<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), INSERT_TIMEOUT_MS);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

// ─── Météo historique (prises saisies sans réseau) ───────────────────────────

function wmoCodeToCondition(code: number): string | null {
  if (code === 0) return 'Ensoleillé';
  if (code === 1) return 'Peu nuageux';
  if (code === 2) return 'Partiellement nuageux';
  if (code === 3) return 'Nuageux';
  if (code === 45 || code === 48) return 'Brume';
  if (code >= 51 && code <= 57) return 'Bruine';
  if (code >= 61 && code <= 67) return 'Pluie';
  if (code >= 71 && code <= 77) return 'Neige';
  if (code >= 80 && code <= 82) return 'Averses';
  if (code >= 85 && code <= 86) return 'Neige';
  if (code >= 95) return 'Orage';
  // Code inconnu : mieux vaut « pas d'information » qu'un tiret stocké comme donnée
  return null;
}

type HistoricalWeather = {
  temperature_c: number | null;
  wind_speed_kmh: number | null;
  wind_direction_deg: number | null;
  weather_conditions: string | null;
};

type WeatherLookup =
  | { status: 'ok'; weather: HistoricalWeather }
  /** Le service a répondu : il n'a rien pour ce lieu / cette heure. */
  | { status: 'nodata' }
  /** Pas de réponse exploitable : à réessayer plus tard. */
  | { status: 'unreachable' };

async function fetchWeatherAtTime(latitude: number, longitude: number, isoDateTime: string): Promise<WeatherLookup> {
  const catchDate = new Date(isoDateTime);
  const catchTs = catchDate.getTime();
  if (!Number.isFinite(catchTs)) return { status: 'nodata' };
  const dateStr = catchDate.toISOString().split('T')[0];
  const daysDiff = Math.floor((Date.now() - catchTs) / (1000 * 60 * 60 * 24));

  const params = 'hourly=temperature_2m,windspeed_10m,winddirection_10m,weathercode&windspeed_unit=kmh&timezone=UTC';
  const coords = `latitude=${latitude}&longitude=${longitude}`;
  const url =
    daysDiff <= 16
      ? `https://api.open-meteo.com/v1/forecast?${coords}&past_days=${Math.min(Math.max(daysDiff, 0) + 1, 16)}&forecast_days=1&${params}`
      : `https://archive-api.open-meteo.com/v1/archive?${coords}&start_date=${dateStr}&end_date=${dateStr}&${params}`;

  let data: {
    hourly?: {
      time?: string[];
      temperature_2m?: (number | null)[];
      windspeed_10m?: (number | null)[];
      winddirection_10m?: (number | null)[];
      weathercode?: (number | null)[];
    };
  } | null;
  try {
    const res = await fetchWithTimeout(url, {}, 8000);
    if (!res.ok) {
      const retry = res.status === 408 || res.status === 429 || res.status >= 500;
      return { status: retry ? 'unreachable' : 'nodata' };
    }
    data = await res.json();
  } catch {
    return { status: 'unreachable' };
  }

  const times: string[] = data?.hourly?.time ?? [];
  if (times.length === 0) return { status: 'nodata' };

  // timezone=UTC : les heures renvoyées sont en UTC, sans suffixe → on l'ajoute
  // pour que la comparaison ne dépende pas du fuseau du téléphone.
  let closestIdx = 0;
  let minDiff = Infinity;
  for (let i = 0; i < times.length; i++) {
    const diff = Math.abs(Date.parse(`${times[i]}:00Z`) - catchTs);
    if (diff < minDiff) { minDiff = diff; closestIdx = i; }
  }

  const wind = data?.hourly?.winddirection_10m?.[closestIdx];
  const weather: HistoricalWeather = {
    temperature_c: data?.hourly?.temperature_2m?.[closestIdx] ?? null,
    wind_speed_kmh: data?.hourly?.windspeed_10m?.[closestIdx] ?? null,
    // La colonne est INTEGER : une valeur décimale ferait échouer l'écriture
    wind_direction_deg: typeof wind === 'number' ? Math.round(wind) : null,
    weather_conditions: wmoCodeToCondition(data?.hourly?.weathercode?.[closestIdx] ?? -1),
  };
  if (weather.temperature_c == null && weather.wind_speed_kmh == null && weather.weather_conditions == null) {
    return { status: 'nodata' };
  }
  return { status: 'ok', weather };
}

function needsWeather(row: CachedCatch): boolean {
  // « Site prometteur » : pas de poisson, donc pas de météo (choix du formulaire)
  if (row.species === 'Site prometteur') return false;
  if (typeof row.latitude !== 'number' || typeof row.longitude !== 'number') return false;
  return row.weather_conditions == null && row.wind_speed_kmh == null && row.temperature_c == null;
}

// La liste des prises « météo à compléter » est PERSISTÉE. Avant, elle ne
// vivait que le temps d'un passage : s'il était interrompu (une photo qui ne
// passe pas, l'app fermée), ces prises restaient sans météo pour toujours.
type WeatherTask = {
  id: string;
  userId: string;
  latitude: number;
  longitude: number;
  caught_at: string;
  tries: number;
};

const weatherBacklog = createStoredList<WeatherTask>(WEATHER_BACKLOG_KEY);

async function noteWeatherNeeded(row: CachedCatch, userId: string): Promise<void> {
  if (!needsWeather(row)) return;
  const task: WeatherTask = {
    id: row.id,
    userId,
    latitude: row.latitude as number,
    longitude: row.longitude as number,
    caught_at: row.caught_at,
    tries: 0,
  };
  await weatherBacklog.update((list) => (list.some((t) => t.id === task.id) ? list : [...list, task]));
}

/** 'done' : plus rien à faire pour cette prise. 'retry' : à retenter plus tard. */
async function enrichWeather(task: WeatherTask): Promise<'done' | 'retry'> {
  // La prise a pu recevoir une météo entre-temps (édition manuelle)
  const cached = getCatchById(task.id);
  if (cached && !needsWeather(cached)) return 'done';

  const lookup = await fetchWeatherAtTime(task.latitude, task.longitude, task.caught_at);
  if (lookup.status === 'unreachable') return 'retry';
  if (lookup.status === 'nodata') return 'done';

  try {
    const { data, error, status } = await bounded((signal) =>
      supabase
        .from('catches')
        .update(lookup.weather)
        .eq('id', task.id)
        .select(CATCH_SELECT_ALL)
        .abortSignal(signal)
        .single(),
    );
    if (!error && data) {
      applyServerCatch(data as unknown as CachedCatch, task.userId);
      return 'done';
    }
    // Prise supprimée entre-temps, refus du serveur… : inutile d'insister.
    return isTransient(error, status ?? 0) ? 'retry' : 'done';
  } catch {
    return 'retry';
  }
}

/** Complète la météo des prises saisies sans réseau (meilleur effort, borné). */
async function processWeatherBacklog(userId: string): Promise<void> {
  const tasks = (await weatherBacklog.read()).filter((t) => t.userId === userId).slice(0, WEATHER_BATCH);
  for (const task of tasks) {
    const outcome = await enrichWeather(task);
    if (outcome === 'retry') {
      // Service injoignable : on s'arrête pour ce passage, on y reviendra.
      await weatherBacklog.update((list) =>
        list.flatMap((t) => {
          if (t.id !== task.id) return [t];
          return t.tries + 1 >= MAX_WEATHER_TRIES ? [] : [{ ...t, tries: t.tries + 1 }];
        }),
      );
      return;
    }
    await weatherBacklog.update((list) => list.filter((t) => t.id !== task.id));
  }
}

// ─── Prises en attente supprimées par l'utilisateur ──────────────────────────

type DeletedPending = { id: string; userId: string; at: number };

const deletedPending = createStoredList<DeletedPending>(DELETED_PENDING_KEY);

/**
 * Supprime une prise EN ATTENTE à la demande de l'utilisateur.
 *
 * Si un envoi a déjà été tenté (ou est en cours), la ligne existe peut-être
 * sur le serveur sans que l'app le sache : on note son identifiant pour la
 * supprimer aussi là-bas au prochain passage. Sans cela, la prise supprimée
 * réapparaissait plus tard comme une prise synchronisée.
 */
export async function discardPendingCatch(id: string, userId: string): Promise<void> {
  const item = await getQueueItem(id);
  const maybeSent =
    running != null ||
    (item != null && (item.catchSynced || item.attempts > 0 || item.lastAttemptAt != null));
  if (maybeSent) {
    await deletedPending.update((list) =>
      list.some((d) => d.id === id) ? list : [...list, { id, userId, at: Date.now() }],
    );
  }
  await removeQueueItem(id, { deleteMedia: true });
  removeLocalCatch(id);
}

/** Supprime sur le serveur les prises que l'utilisateur a supprimées en attente. */
async function processDeletedPending(userId: string): Promise<void> {
  const now = Date.now();
  const mine = (await deletedPending.read()).filter((d) => d.userId === userId);
  for (const entry of mine) {
    if (now - entry.at <= DELETED_PENDING_TTL_MS) {
      let transient = false;
      try {
        const { error, status } = await bounded((signal) =>
          supabase.from('catches').delete().eq('id', entry.id).abortSignal(signal),
        );
        transient = error != null && isTransient(error, status ?? 0);
      } catch {
        transient = true;
      }
      if (transient) return; // réseau indisponible : au prochain passage
    }
    removeLocalCatch(entry.id);
    await deletedPending.update((list) => list.filter((d) => d.id !== entry.id));
  }
}

// ─── Étapes d'envoi d'un élément ─────────────────────────────────────────────

async function recordFailure(item: QueueItem, error: unknown, blocked: boolean): Promise<void> {
  await updateQueueItem(item.id, (current) => ({
    ...current,
    attempts: current.attempts + 1,
    lastAttemptAt: Date.now(),
    lastError: describe(error),
    blocked: blocked || current.blocked,
  }));
}

/** Insère la prise. Retourne la ligne confirmée, ou le motif d'échec. */
async function pushCatch(item: QueueItem): Promise<{ outcome: StepOutcome; row: CachedCatch | null; error: unknown }> {
  // local_id n'existe que côté client
  const { local_id: _localId, ...row } = item.payload;

  let data: unknown = null;
  let error: PgError = null;
  let status = 0;
  try {
    const res = await bounded((signal) =>
      supabase
        .from('catches')
        .insert(row)
        .select(CATCH_SELECT_ALL)
        .abortSignal(signal)
        .single(),
    );
    data = res.data;
    error = res.error;
    status = res.status ?? 0;
  } catch (e) {
    error = { message: String((e as Error)?.message ?? e) };
  }

  if (!error && data) return { outcome: 'ok', row: data as CachedCatch, error: null };

  // Clé primaire déjà présente : un envoi précédent avait réussi sans qu'on le
  // sache. La prise EST sur le serveur → succès.
  if (error?.code === '23505') {
    const local = queueItemToCatch(item);
    return {
      outcome: 'ok',
      row: { ...local, pending: undefined, sync_error: undefined, pending_media: undefined },
      error: null,
    };
  }

  if (isTransient(error, status)) return { outcome: 'network', row: null, error };
  return { outcome: 'blocked', row: null, error };
}

const isSendable = (m: QueuedMedia, includeBlocked: boolean): boolean =>
  !m.uploaded && (includeBlocked || !m.blocked);

async function patchMedia(itemId: string, mediaId: string, patch: Partial<QueuedMedia>): Promise<void> {
  await updateQueueItem(itemId, (current) => ({
    ...current,
    media: current.media.map((m) => (m.id === mediaId ? { ...m, ...patch } : m)),
  }));
}

/**
 * Envoie les médias restants d'un élément dont la prise est déjà sur le serveur.
 *
 *  - 'ok'      : tout ce qui pouvait partir est parti (il peut rester des
 *                fichiers refusés, marqués `blocked`).
 *  - 'network' : le réseau ou le serveur ne suit pas → on s'arrête, on réessaiera.
 */
async function pushMedia(
  itemId: string,
  userId: string,
  includeBlocked: boolean,
): Promise<{ outcome: 'ok' | 'network'; uploaded: number; error: unknown }> {
  let uploaded = 0;
  let lastError: unknown = null;
  /** Fichiers déjà traités pendant CET appel (refusés ou illisibles) : ne pas boucler dessus. */
  const handled = new Set<string>();

  // On relit l'élément à chaque tour : il est modifié au fil des envois.
  for (;;) {
    const item = await getQueueItem(itemId);
    if (!item) return { outcome: 'ok', uploaded, error: lastError };
    const media = item.media.find((m) => isSendable(m, includeBlocked) && !handled.has(m.id));
    if (!media) return { outcome: 'ok', uploaded, error: lastError };

    const state = await getLocalMediaState(media.uri);
    if (state === 'missing') {
      // Le fichier n'existe plus sur l'appareil : plus rien à envoyer.
      console.warn('[Sync] Média local introuvable, retiré de la file', media.uri);
      await updateQueueItem(itemId, (current) => ({
        ...current,
        media: current.media.filter((m) => m.id !== media.id),
      }));
      continue;
    }
    if (state === 'unknown') {
      // La vérification a échoué : on ne conclut RIEN, on réessaiera.
      handled.add(media.id);
      lastError = { message: 'Fichier local momentanément illisible' };
      await patchMedia(itemId, media.id, { lastError: 'Fichier local momentanément illisible' });
      continue;
    }

    const refuse = async (error: unknown) => {
      // Refus du serveur : le fichier RESTE sur l'appareil et dans la file.
      handled.add(media.id);
      lastError = error;
      console.warn('[Sync] Média refusé par le serveur, conservé', describe(error));
      await patchMedia(itemId, media.id, { blocked: true, lastError: describe(error) });
    };

    try {
      const source = resolveMediaUri(media.uri) ?? media.uri;
      const { storagePath } = await uploadMediaFile(source, userId, item.id, media.type, media.id);

      const { error, status } = await bounded((signal) =>
        supabase
          .from('catch_media')
          .insert({
            id: media.id,
            catch_id: item.id,
            media_type: media.type,
            storage_path: storagePath,
            uploaded: true,
          })
          .abortSignal(signal),
      );
      if (error && error.code !== '23505') {
        if (isTransient(error, status ?? 0)) return { outcome: 'network', uploaded, error };
        await refuse(error);
        continue;
      }

      await updateQueueItem(itemId, (current) => ({
        ...current,
        media: current.media.map((m) =>
          m.id === media.id ? { id: m.id, uri: m.uri, type: m.type, uploaded: true } : m,
        ),
      }));
      await deleteLocalMedia(media.uri);
      uploaded++;
    } catch (e) {
      if (e instanceof UploadError && !e.transient) {
        // Le serveur refuse CE fichier (trop gros, format…)
        await refuse(e);
        continue;
      }
      if (e instanceof UploadError && (e.status === 401 || e.status === 403)) {
        // « Non autorisé » : le plus souvent un jeton à rafraîchir. Mais si la
        // réponse se répète, c'est un vrai refus (droits) : on le signale au
        // lieu de réessayer en silence pour toujours.
        const refusals = (media.refusals ?? 0) + 1;
        if (refusals >= MAX_MEDIA_REFUSALS) {
          await patchMedia(itemId, media.id, { refusals });
          await refuse(e);
          continue;
        }
        await patchMedia(itemId, media.id, { refusals, lastError: describe(e) });
      }
      // Panne réseau, timeout, serveur surchargé : JAMAIS un motif d'abandon.
      return { outcome: 'network', uploaded, error: e };
    }
  }
}

/**
 * Après un essai d'envoi des médias d'un élément : le retire s'il est complet,
 * sinon met à jour son état (« bloqué » = il ne reste que des fichiers refusés).
 */
async function settleMediaItem(itemId: string, error: unknown): Promise<void> {
  const item = await getQueueItem(itemId);
  if (!item) return;
  const left = item.media.filter((m) => !m.uploaded);
  if (left.length === 0) {
    await removeQueueItem(itemId);
    return;
  }
  await updateQueueItem(itemId, (current) => {
    const remaining = current.media.filter((m) => !m.uploaded);
    return {
      ...current,
      blocked: remaining.length > 0 && remaining.every((m) => m.blocked),
      ...(error
        ? { attempts: current.attempts + 1, lastAttemptAt: Date.now(), lastError: describe(error) }
        : null),
    };
  });
}

// ─── Passage de synchronisation ──────────────────────────────────────────────

let running: Promise<SyncResult> | null = null;

async function runSync(userId: string, includeBlocked: boolean): Promise<SyncResult> {
  const result: SyncResult = { status: 'empty', synced: 0, mediaUploaded: 0, remaining: 0, blocked: 0, error: null };

  const finish = async (status: SyncStatus): Promise<SyncResult> => {
    const summary = summarizeQueue(await getQueue(), userId);
    result.status = status;
    result.remaining = summary.total;
    result.blocked = summary.blocked;
    if (!result.error) result.error = summary.lastError;
    console.log(
      `[Sync] ${status} — ${result.synced} prise(s) envoyée(s), ${result.mediaUploaded} média(s), ${result.remaining} restant(s)`,
    );
    return result;
  };

  const mine = (i: QueueItem) => i.payload.user_id === userId;
  const queue = (await getQueue()).filter(mine);
  const hadQueue = queue.length > 0;

  if (!hadQueue) {
    // File vide : il peut rester des tâches secondaires d'un passage précédent
    // (météo à compléter, suppression à répercuter). Sinon, aucune requête.
    const [weather, deleted] = await Promise.all([weatherBacklog.read(), deletedPending.read()]);
    if (!weather.some((t) => t.userId === userId) && !deleted.some((d) => d.userId === userId)) return result;
    if (!(await mayReachNetwork())) return result;
    await processDeletedPending(userId);
    await processWeatherBacklog(userId);
    return result;
  }

  // Aucun réseau → inutile d'essayer (les éléments restent intacts dans la file)
  if (!(await mayReachNetwork())) return finish('offline');

  // ── 1. Les PRISES, toutes, de la plus ancienne à la plus récente ──
  const rows = queue
    .filter((i) => !i.catchSynced && (includeBlocked || !i.blocked))
    .sort((a, b) => a.createdAt - b.createdAt);

  for (const queued of rows) {
    // L'élément a pu être modifié/supprimé depuis la lecture initiale
    const item = await getQueueItem(queued.id);
    if (!item || item.catchSynced) continue;

    const pushed = await pushCatch(item);
    if (pushed.outcome === 'network') {
      await recordFailure(item, pushed.error, false);
      result.error = describe(pushed.error);
      return finish('interrupted'); // le réseau ne répond pas : on s'arrête là
    }
    if (pushed.outcome === 'blocked' || !pushed.row) {
      await recordFailure(item, pushed.error, true);
      result.error = describe(pushed.error);
      continue; // les autres éléments ne sont pas concernés
    }

    // Supprimée par l'utilisateur PENDANT l'envoi : elle ne doit pas revenir.
    // (discardPendingCatch a noté son identifiant ; la ligne est retirée du
    // serveur juste après cette boucle.)
    if (!(await getQueueItem(item.id))) continue;

    // Confirmée : visible partout tout de suite, puis l'entrée de file est mise à jour
    applyServerCatch(pushed.row, userId);
    result.synced++;
    await noteWeatherNeeded(pushed.row, userId);

    if (item.media.every((m) => m.uploaded)) {
      await removeQueueItem(item.id);
      continue;
    }
    // Les échecs comptés jusqu'ici concernaient l'envoi de la PRISE : ils ne
    // doivent pas peser sur l'envoi de ses photos.
    await updateQueueItem(item.id, (current) => ({
      ...current,
      catchSynced: true,
      blocked: false,
      attempts: 0,
      lastError: null,
    }));
  }

  await processDeletedPending(userId);

  // ── 2. Les MÉDIAS ──
  // Ordre : l'élément essayé le moins récemment d'abord. Un fichier qui ne passe
  // pas (vidéo trop lourde pour le signal du moment) se retrouve ainsi en fin de
  // liste au passage suivant, au lieu de retenir tous les autres derrière lui.
  const withMedia = (await getQueue())
    .filter((i) => mine(i) && i.catchSynced && i.media.some((m) => isSendable(m, includeBlocked)))
    .sort((a, b) => (a.lastAttemptAt ?? 0) - (b.lastAttemptAt ?? 0) || a.createdAt - b.createdAt);

  let mediaInterrupted = false;
  for (const queued of withMedia) {
    const media = await pushMedia(queued.id, userId, includeBlocked);
    result.mediaUploaded += media.uploaded;
    await settleMediaItem(queued.id, media.error);
    if (media.error) result.error = describe(media.error);
    if (media.outcome === 'network') {
      mediaInterrupted = true; // le réseau ne suit pas : inutile d'essayer les suivants
      break;
    }
  }

  // ── 3. Météo rétroactive (facultatif ; les prises sont déjà en sécurité) ──
  await processWeatherBacklog(userId);

  return finish(mediaInterrupted ? 'interrupted' : 'done');
}

/**
 * Envoie au serveur tout ce qui attend dans la file pour cet utilisateur.
 * Un seul passage à la fois : un appel pendant un passage en cours reçoit le
 * résultat de ce passage (pas de double envoi, pas de verrou qui reste bloqué).
 *
 * `includeBlocked` : réessayer aussi les éléments refusés précédemment
 * (bouton « Synchroniser maintenant »).
 */
export function trySyncOfflineCatches(
  userId: string,
  options: { includeBlocked?: boolean } = {},
): Promise<SyncResult> {
  if (running) return running;

  const promise = runSync(userId, options.includeBlocked === true)
    .catch(async (e): Promise<SyncResult> => {
      // Erreur locale inattendue (stockage plein…) : ce qui attendait attend
      // toujours. Le dire au moteur, sinon il ne programmerait aucun réessai.
      console.warn('[Sync] Passage interrompu par une erreur inattendue', e);
      const summary = summarizeQueue(await getQueue(), userId);
      return {
        status: 'interrupted',
        synced: 0,
        mediaUploaded: 0,
        remaining: summary.total,
        blocked: summary.blocked,
        error: describe(e),
      };
    })
    .finally(() => {
      if (running === promise) running = null;
    });
  running = promise;
  return promise;
}

/** Un passage de synchronisation est-il en cours ? */
export function isSyncRunning(): boolean {
  return running != null;
}

/** Tests seulement. */
export function resetSyncForTests(): void {
  running = null;
}
