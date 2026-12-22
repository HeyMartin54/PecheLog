import { CATCH_SELECT_ALL, type CachedCatch } from '@/lib/catchCache';
import { applyServerCatch, getCatchById, removeLocalCatch } from '@/lib/catchStore';
import {
  DELETED_PENDING_TTL_MS,
  forgetDeletedPending,
  noteDeletedPending,
  readDeletedPending,
} from '@/lib/deletedPending';
import { isNetworkError, mayReachNetwork } from '@/lib/net';
import {
  deleteLocalMedia,
  getLocalMediaState,
  getQueue,
  getQueueItem,
  queueItemToCatch,
  removeQueueItem,
  requestQueueSync,
  resolveMediaUri,
  summarizeQueue,
  updateQueueItem,
  type QueueItem,
  type QueuedMedia,
} from '@/lib/offlineQueue';
import { createStoredList } from '@/lib/storedList';
import { SESSION_MISSING_MESSAGE, supabase } from '@/lib/supabase';
import { UploadError, uploadMediaFile } from '@/lib/uploadMedia';
import { fetchWeatherAtTime } from '@/lib/weatherHistory';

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
  // Travail SECONDAIRE restant pour cet utilisateur, hors file des prises :
  // `remaining` et `blocked` ne le comptent pas (Réglages et le bandeau
  // d'accueil les lisent) ; le moteur s'en sert pour programmer un réessai.
  /** Prises dont la météo reste à compléter. */
  weatherLeft: number;
  /** Suppressions de prises en attente qui restent à répercuter sur le serveur. */
  deletionsLeft: number;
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
/**
 * Une demande de météo est abandonnée 30 jours après avoir été notée. (Avant :
 * après 8 essais — or une panne réseau comptait pour un essai, et quelques
 * passages avec un mauvais signal suffisaient à la faire disparaître.)
 */
const WEATHER_TASK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const WEATHER_BATCH = 25;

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
// La recherche elle-même vit dans lib/weatherHistory.ts : elle sert aussi aux
// formulaires, quand le pêcheur change l'heure ou le lieu d'une prise.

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
  /**
   * Moment où la demande a été notée (pour son expiration). Absent des demandes
   * écrites par une version antérieure, qui portaient un compteur d'essais :
   * elles sont datées par le premier passage qui les voit.
   */
  notedAt?: number;
};

const weatherBacklog = createStoredList<WeatherTask>(WEATHER_BACKLOG_KEY);

/**
 * Même prise, même moment, même lieu. Comparaison TOLÉRANTE (1 s, ~10 cm) : la
 * même valeur n'a pas forcément la même écriture selon qu'elle vient de
 * l'appareil ou du serveur (« …000Z » / « …+00:00 », décimales).
 */
function sameWeatherRequest(
  a: { id: string; caught_at: string; latitude: number | null; longitude: number | null },
  b: { id: string; caught_at: string; latitude: number | null; longitude: number | null },
): boolean {
  const near = (x: number | null, y: number | null) =>
    typeof x === 'number' && typeof y === 'number' && Math.abs(x - y) < 1e-6;
  return (
    a.id === b.id &&
    Math.abs(Date.parse(a.caught_at) - Date.parse(b.caught_at)) < 1000 &&
    near(a.latitude, b.latitude) &&
    near(a.longitude, b.longitude)
  );
}

async function noteWeatherNeeded(row: CachedCatch, userId: string): Promise<void> {
  if (!needsWeather(row)) return;
  const task: WeatherTask = {
    id: row.id,
    userId,
    latitude: row.latitude as number,
    longitude: row.longitude as number,
    caught_at: row.caught_at,
    notedAt: Date.now(),
  };
  // Une demande plus récente REMPLACE l'ancienne : si l'heure ou le lieu de la
  // prise ont changé entre-temps, c'est la météo du nouveau moment qu'il faut.
  await weatherBacklog.update((list) => {
    const previous = list.find((t) => t.id === task.id);
    if (previous && sameWeatherRequest(previous, task)) return list; // déjà notée : elle garde sa date
    return [...list.filter((t) => t.id !== task.id), task];
  });
}

/**
 * Demande que la météo d'une prise DÉJÀ sur le serveur soit complétée au
 * prochain passage (ex. : heure ou lieu modifiés alors que la météo de ce
 * moment n'a pas pu être obtenue). Sans effet si la prise a déjà une météo.
 */
export async function requestWeatherBackfill(row: CachedCatch, userId: string): Promise<void> {
  await noteWeatherNeeded(row, userId);
}

/** La suppression de cette prise attend-elle encore d'être rejouée sur le serveur ? */
async function isDeletionPending(id: string): Promise<boolean> {
  return (await readDeletedPending()).some((d) => d.id === id);
}

/** 'done' : plus rien à faire pour cette prise. 'retry' : à retenter plus tard. */
async function enrichWeather(task: WeatherTask): Promise<'done' | 'retry'> {
  // Prise supprimée par l'utilisateur (suppression pas encore rejouée sur le
  // serveur) : plus de météo à chercher.
  if (await isDeletionPending(task.id)) return 'done';

  // La prise a pu recevoir une météo entre-temps (édition manuelle)
  const cached = getCatchById(task.id);
  if (cached && !needsWeather(cached)) return 'done';

  const lookup = await fetchWeatherAtTime(task.latitude, task.longitude, task.caught_at);
  if (lookup.status === 'unreachable') return 'retry';
  if (lookup.status === 'nodata') return 'done';

  // La prise a pu être modifiée PENDANT la recherche (heure, lieu, météo) :
  // ne jamais écrire la météo d'un moment ou d'un lieu qui ne sont plus les siens.
  const current = getCatchById(task.id);
  if (current && (!needsWeather(current) || !sameWeatherRequest(current, task))) return 'done';
  // … ou SUPPRIMÉE pendant la recherche : sa ligne existe encore sur le serveur
  // (la suppression y sera rejouée), et écrire sa météo la ramènerait dans les
  // listes comme une prise ordinaire.
  if (await isDeletionPending(task.id)) return 'done';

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
      // (supprimée pendant l'écriture : même règle, elle ne doit pas revenir)
      if (!(await isDeletionPending(task.id))) applyServerCatch(data as unknown as CachedCatch, task.userId);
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
  const now = Date.now();
  // Dater les demandes d'une version antérieure ; retirer celles qui ont expiré.
  await weatherBacklog.update((list) => {
    const dated = list.map((t) => (typeof t.notedAt === 'number' ? t : { ...t, notedAt: now }));
    const next = dated.filter((t) => now - (t.notedAt ?? now) <= WEATHER_TASK_TTL_MS);
    return next.length === list.length && next.every((t, i) => t === list[i]) ? list : next;
  });

  const tasks = (await weatherBacklog.read()).filter((t) => t.userId === userId).slice(0, WEATHER_BATCH);
  for (const task of tasks) {
    // Étape secondaire : une erreur inattendue ici vaut une panne passagère, et
    // ne doit jamais faire perdre le résultat des prises du passage.
    const outcome = await enrichWeather(task).catch((): 'retry' => 'retry');
    if (outcome === 'retry') {
      // Panne passagère (service injoignable, délai dépassé, serveur surchargé) :
      // elle ne dit rien de la demande, qui n'est donc JAMAIS retirée pour cela.
      // On s'arrête pour ce passage, et la demande passe en FIN de liste : si
      // elle échoue encore, les autres ne restent pas bloquées derrière elle.
      await weatherBacklog.update((list) => {
        const index = list.findIndex((t) => sameWeatherRequest(t, task));
        if (index === -1 || index === list.length - 1) return list;
        return [...list.slice(0, index), ...list.slice(index + 1), list[index]];
      });
      return;
    }
    // Seule la demande traitée est retirée : une demande plus récente pour la
    // même prise (heure modifiée entre-temps) reste à faire.
    await weatherBacklog.update((list) => list.filter((t) => !sameWeatherRequest(t, task)));
  }
}

// ─── Prises en attente supprimées par l'utilisateur ──────────────────────────
// (La liste des suppressions à rejouer vit dans lib/deletedPending.ts.)

/**
 * Supprime une prise EN ATTENTE à la demande de l'utilisateur.
 *
 * La ligne existe peut-être sur le serveur sans que l'app le sache : envoi en
 * cours, réponse perdue, ou app tuée pendant le tout premier envoi (la file ne
 * garde alors AUCUNE trace d'un essai). Son identifiant est donc TOUJOURS noté
 * pour être supprimé aussi là-bas — une suppression rejouable sans risque : si
 * la ligne n'a jamais existé, elle ne coûte qu'une requête sans effet. Sans
 * cela, la prise supprimée réapparaissait plus tard comme une prise synchronisée.
 */
export async function discardPendingCatch(id: string, userId: string): Promise<void> {
  await noteDeletedPending(id, userId);
  await removeQueueItem(id, { deleteMedia: true });
  removeLocalCatch(id);
  // Sa météo n'est plus à compléter (facultatif : un échec ici ne change rien)
  await weatherBacklog.update((list) => (list.some((t) => t.id === id) ? list.filter((t) => t.id !== id) : list));
  // Rien n'a été AJOUTÉ à la file : sans cette demande, aucun passage ne serait
  // lancé pour répercuter la suppression.
  requestQueueSync();
}

/** Supprime sur le serveur les prises que l'utilisateur a supprimées en attente. */
async function processDeletedPending(userId: string): Promise<void> {
  const now = Date.now();
  const mine = (await readDeletedPending()).filter((d) => d.userId === userId);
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
    await forgetDeletedPending(entry.id);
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
  // Rien à changer (élément seulement revu, état déjà juste) : pas d'écriture.
  if (!error && item.blocked === left.every((m) => m.blocked)) return;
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

/** Ce qu'il reste à faire pour cet utilisateur en dehors de la file des prises. */
async function countSecondaryWork(userId: string): Promise<Pick<SyncResult, 'weatherLeft' | 'deletionsLeft'>> {
  const [weather, deleted] = await Promise.all([weatherBacklog.read(), readDeletedPending()]);
  return {
    weatherLeft: weather.filter((t) => t.userId === userId).length,
    deletionsLeft: deleted.filter((d) => d.userId === userId).length,
  };
}

async function runSync(userId: string, includeBlocked: boolean): Promise<SyncResult> {
  const result: SyncResult = {
    status: 'empty', synced: 0, mediaUploaded: 0, remaining: 0, blocked: 0, weatherLeft: 0, deletionsLeft: 0, error: null,
  };

  const finish = async (status: SyncStatus): Promise<SyncResult> => {
    const summary = summarizeQueue(await getQueue(), userId);
    result.status = status;
    result.remaining = summary.total;
    result.blocked = summary.blocked;
    Object.assign(result, await countSecondaryWork(userId));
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
    const before = await countSecondaryWork(userId);
    if (before.weatherLeft + before.deletionsLeft === 0) return result;
    if (await mayReachNetwork()) {
      await processDeletedPending(userId);
      await processWeatherBacklog(userId);
    }
    return Object.assign(result, await countSecondaryWork(userId));
  }

  // Éléments déjà complets (prise envoyée, plus aucun fichier à envoyer — l'app
  // a été fermée juste avant leur retrait) : les retirer ne demande AUCUN réseau.
  // Fait d'abord, pour qu'ils ne restent pas comptés « à envoyer » quand le
  // passage s'arrête plus bas (pas de réseau, ou réseau qui ne répond pas).
  for (const complete of queue.filter((i) => i.catchSynced && i.media.every((m) => m.uploaded))) {
    await removeQueueItem(complete.id);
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
  //
  // TOUS les éléments dont la prise est sur le serveur sont revus à chaque
  // passage, même sans fichier à envoyer : l'app a pu être tuée entre l'envoi
  // (ou le refus) du dernier fichier et la mise à jour de l'élément. Sans cette
  // revue, il restait dans la file pour toujours, compté comme « à envoyer ».
  const syncedItems = (await getQueue())
    .filter((i) => mine(i) && i.catchSynced)
    .sort((a, b) => (a.lastAttemptAt ?? 0) - (b.lastAttemptAt ?? 0) || a.createdAt - b.createdAt);

  let mediaInterrupted = false;
  for (const queued of syncedItems) {
    // Réseau qui ne suit pas : inutile d'essayer d'autres fichiers pendant ce passage.
    if (mediaInterrupted || !queued.media.some((m) => isSendable(m, includeBlocked))) {
      await settleMediaItem(queued.id, null);
      continue;
    }
    const media = await pushMedia(queued.id, userId, includeBlocked);
    result.mediaUploaded += media.uploaded;
    await settleMediaItem(queued.id, media.error);
    if (media.error) result.error = describe(media.error);
    if (media.outcome === 'network') mediaInterrupted = true;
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
        ...(await countSecondaryWork(userId)),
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
