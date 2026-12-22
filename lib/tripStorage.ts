import AsyncStorage from '@react-native-async-storage/async-storage';
import { isNetworkError, mayReachNetwork, withTimeout } from '@/lib/net';
import { requestQueueSync } from '@/lib/offlineQueue';
import { getSessionUserId, SESSION_MISSING_MESSAGE, supabase } from '@/lib/supabase';

// ─── Voyages : local d'abord, serveur en arrière-plan ────────────────────────
//
// L'état des voyages vit dans AsyncStorage et se lit INSTANTANÉMENT, avec ou
// sans réseau. Toute modification (démarrer, modifier, terminer, supprimer) est
// écrite localement, marquée « à pousser », puis envoyée à Supabase dès que
// possible (ici en arrière-plan, et à chaque passage du moteur de synchro).
//
// Lire le voyage actif ne fait JAMAIS de requête réseau : le formulaire de
// prise s'en sert pour étiqueter la prise et ne doit pas attendre.
//
// Les voyages sont rangés PAR COMPTE (comme le cache des prises). Avant, ils
// étaient communs à l'appareil : après un changement de compte, le second
// voyait le voyage actif du premier, étiquetait ses prises avec, et pouvait
// même envoyer au serveur les voyages du premier sous son propre nom.

// ─── Types ────────────────────────────────────────────────────────────────────

export type TripLake = {
  name: string;
  targetSpecies: string[];
};

export type Trip = {
  id: string;
  startedAt: string;
  endedAt?: string;
  lakes: TripLake[];
  companions: string[];
  luresSelected: string[];
  notes?: string;
};

export type LastCatchSettings = {
  species?: string;
  lure?: string;
  sizeCategory?: 'small' | 'medium' | 'large' | 'trophy';
};

// ─── Clés AsyncStorage ───────────────────────────────────────────────────────

const ACTIVE_TRIP_KEY = '@pechelog_active_trip';
const TRIP_HISTORY_KEY = '@pechelog_trip_history';
const LAST_CATCH_KEY = '@pechelog_last_catch';
const FREQUENT_COMPANIONS_KEY = '@pechelog_frequent_companions';
const PREFILL_TRIP_KEY = '@pechelog_prefill_trip';
/** '1' (ou absent) = des changements locaux restent à pousser ; '0' = à jour. */
const TRIPS_DIRTY_KEY = '@pechelog_trips_dirty';
/** IDs de voyages supprimés localement, à supprimer aussi sur le serveur. */
const TRIP_DELETES_KEY = '@pechelog_trip_deletes';
/** Compte auquel ont été attribués les voyages d'avant le rangement par compte. */
const LEGACY_OWNER_KEY = '@pechelog_trips_legacy_owner';
const HISTORY_MAX = 20;
const REQUEST_TIMEOUT_MS = 10_000;

/** Clés propres à chaque compte. */
const USER_SCOPED_KEYS = [
  ACTIVE_TRIP_KEY,
  TRIP_HISTORY_KEY,
  TRIPS_DIRTY_KEY,
  TRIP_DELETES_KEY,
  PREFILL_TRIP_KEY,
  LAST_CATCH_KEY,
  FREQUENT_COMPANIONS_KEY,
];

// ─── À qui appartiennent les voyages lus et écrits ici ───────────────────────

let owner: string | null = null;
let ownerReady: Promise<void> = Promise.resolve();

function scopedKey(base: string, userId: string | null): string {
  return userId ? `${base}:${userId}` : base;
}

/**
 * Installation d'avant le rangement par compte : les voyages présents sur
 * l'appareil sont attribués, UNE fois, au premier compte connu (celui qui les
 * voyait jusque-là). Copie et marqueur partent dans la même écriture.
 */
async function adoptLegacyTrips(userId: string): Promise<void> {
  if ((await AsyncStorage.getItem(LEGACY_OWNER_KEY)) != null) return;
  const legacy = await AsyncStorage.multiGet(USER_SCOPED_KEYS);
  const copies = legacy
    .filter((pair): pair is [string, string] => pair[1] != null)
    .map(([key, value]): [string, string] => [scopedKey(key, userId), value]);
  await AsyncStorage.multiSet([...copies, [LEGACY_OWNER_KEY, userId]]);
  await AsyncStorage.multiRemove(USER_SCOPED_KEYS);
}

/**
 * Indique quel compte utilise l'app (identité locale : fonctionne sans réseau
 * ni session valide). À appeler à chaque changement d'utilisateur connu.
 */
export function setTripStorageUser(userId: string | null): Promise<void> {
  if (userId === owner) return ownerReady;
  owner = userId;
  if (userId) {
    ownerReady = ownerReady
      .then(() => adoptLegacyTrips(userId))
      .catch((e) => console.warn('[TripStorage] reprise des voyages existants:', e));
  }
  return ownerReady;
}

/** Compte courant, une fois ses données prêtes à être lues. */
async function currentOwner(): Promise<string | null> {
  await ownerReady;
  return owner;
}

/** Tests uniquement. */
export function resetTripStorageForTests(): void {
  owner = null;
  ownerReady = Promise.resolve();
  pushing = null;
  reconciling = null;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Génère un identifiant de voyage — format unique partagé par tous les écrans. */
export function generateTripId(): string {
  return `trip_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
}

async function readJson<T>(key: string, fallback: T): Promise<T> {
  try {
    const raw = await AsyncStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function rowToTrip(row: Record<string, unknown>): Trip {
  return {
    id: row.id as string,
    startedAt: row.started_at as string,
    endedAt: (row.ended_at as string | null) ?? undefined,
    lakes: (row.lakes as TripLake[]) ?? [],
    companions: (row.companions as string[]) ?? [],
    luresSelected: (row.lures_selected as string[]) ?? [],
    notes: (row.notes as string | null) ?? undefined,
  };
}

function tripToRow(trip: Trip, userId: string) {
  return {
    id: trip.id,
    user_id: userId,
    started_at: trip.startedAt,
    ended_at: trip.endedAt ?? null,
    lakes: trip.lakes,
    companions: trip.companions,
    lures_selected: trip.luresSelected,
    notes: trip.notes ?? null,
    updated_at: new Date().toISOString(),
  };
}

function sortHistory(list: Trip[]): Trip[] {
  return [...list].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, HISTORY_MAX);
}

async function markDirty(userId: string | null): Promise<void> {
  try { await AsyncStorage.setItem(scopedKey(TRIPS_DIRTY_KEY, userId), '1'); } catch { /* rien */ }
}

const readActive = (userId: string | null) => readJson<Trip | null>(scopedKey(ACTIVE_TRIP_KEY, userId), null);
const readHistory = (userId: string | null) => readJson<Trip[]>(scopedKey(TRIP_HISTORY_KEY, userId), []);
const readDeletes = (userId: string | null) => readJson<string[]>(scopedKey(TRIP_DELETES_KEY, userId), []);

/** Pousse les changements locaux sans faire attendre l'interface. */
function pushInBackground(): void {
  syncLocalTripsToSupabase()
    .then((upToDate) => {
      // L'envoi n'a pas abouti (du réseau, mais rien ne passe ; session à
      // rafraîchir…) : demander un passage au moteur de synchronisation, qui
      // réessaiera selon sa séquence. Sans cela, un voyage démarré ou terminé
      // avec un signal faible attendait un événement extérieur (nouvelle prise,
      // changement de réseau, retour au premier plan).
      // (Par l'événement de la file : ce module n'importe pas le moteur, qui
      // l'importe déjà.)
      if (!upToDate) requestQueueSync();
    })
    .catch((e) => console.warn('[TripStorage] push arrière-plan:', e));
}

// ─── Lecture locale (instantanée, aucun réseau) ──────────────────────────────

export async function loadActiveTrip(): Promise<Trip | null> {
  return readActive(await currentOwner());
}

export async function loadTripHistory(): Promise<Trip[]> {
  return readHistory(await currentOwner());
}

// ─── Écritures (locales, puis poussées en arrière-plan) ──────────────────────

/**
 * Compte les changements locaux des voyages. La réconciliation le relève avant
 * d'interroger le serveur : s'il a bougé quand les réponses arrivent, elles
 * datent d'AVANT un changement local et ne doivent pas l'écraser. L'indicateur
 * « à pousser » ne suffit pas : il est déjà revenu à '0' si le changement a été
 * envoyé pendant que ces réponses tardaient (signal faible).
 *
 * Compté au DÉBUT d'un changement (il est en route) et de nouveau une fois
 * écrit : un changement commencé juste avant le relevé, sur un stockage lent,
 * n'est pas encore marqué « à pousser » et passerait sinon inaperçu.
 */
let localChanges = 0;

export async function saveActiveTrip(trip: Trip): Promise<void> {
  localChanges++;
  const userId = await currentOwner();
  // Un seul voyage actif à la fois : en démarrer un AUTRE termine le précédent,
  // qui rejoint l'historique. (« Relancer ce voyage » est proposé même pendant
  // un voyage : l'ancien voyage actif disparaissait alors de l'appareil tout en
  // restant « en cours » sur le serveur, d'où il revenait plus tard.)
  const previous = await readActive(userId);
  if (previous && previous.id !== trip.id) {
    const ended: Trip = { ...previous, endedAt: new Date().toISOString() };
    const history = (await readHistory(userId)).filter((t) => t.id !== previous.id);
    history.unshift(ended);
    await AsyncStorage.setItem(scopedKey(TRIP_HISTORY_KEY, userId), JSON.stringify(sortHistory(history)));
  }
  await AsyncStorage.setItem(scopedKey(ACTIVE_TRIP_KEY, userId), JSON.stringify(trip));
  await markDirty(userId);
  localChanges++;
  pushInBackground();
}

export async function endActiveTrip(): Promise<void> {
  localChanges++;
  const userId = await currentOwner();
  const trip = await readActive(userId);
  if (!trip) return;

  const ended: Trip = { ...trip, endedAt: new Date().toISOString() };
  const history = (await readHistory(userId)).filter((t) => t.id !== trip.id);
  history.unshift(ended);
  await AsyncStorage.setItem(scopedKey(TRIP_HISTORY_KEY, userId), JSON.stringify(sortHistory(history)));
  await AsyncStorage.removeItem(scopedKey(ACTIVE_TRIP_KEY, userId));
  await markDirty(userId);
  localChanges++;
  pushInBackground();
}

export async function deleteTripFromHistory(tripId: string): Promise<void> {
  localChanges++;
  const userId = await currentOwner();
  const history = await readHistory(userId);
  await AsyncStorage.setItem(
    scopedKey(TRIP_HISTORY_KEY, userId),
    JSON.stringify(history.filter((t) => t.id !== tripId)),
  );

  // La suppression est mémorisée : sans réseau, elle sera rejouée plus tard
  // (sinon le voyage réapparaîtrait à la prochaine lecture du serveur).
  const deletes = await readDeletes(userId);
  if (!deletes.includes(tripId)) deletes.push(tripId);
  await AsyncStorage.setItem(scopedKey(TRIP_DELETES_KEY, userId), JSON.stringify(deletes));
  await markDirty(userId);
  localChanges++;
  pushInBackground();
}

// ─── Synchronisation avec Supabase ───────────────────────────────────────────

type PushOutcome = 'clean' | 'dirty' | 'failed';

let pushing: Promise<boolean> | null = null;

type TripsState = { active: Trip | null; history: Trip[] };
let reconciling: Promise<TripsState | null> | null = null;

type PgError = { message?: string; code?: string } | null;

/**
 * Échec passager (réseau, délai, session à rafraîchir, serveur surchargé), par
 * opposition à un REFUS du serveur : seul un refus dit quelque chose des
 * données envoyées. (Même classement que pour les prises, lib/offlineSync.ts.)
 */
function isTransientFailure(error: PgError, status: number): boolean {
  if ((error?.message ?? '').includes(SESSION_MISSING_MESSAGE)) return true;
  if (status === 0 || status === 401 || status === 408 || status === 429 || status >= 500) return true;
  if (error?.code === 'PGRST301' || error?.code === 'PGRST302' || error?.code === 'PGRST303') return true; // JWT
  return isNetworkError(error);
}

/** Refus de la politique « chacun ses voyages » (RLS de la table trips). */
const RLS_REFUSAL_CODE = '42501';
/** Clé primaire déjà utilisée : la ligne existe (même si elle nous est invisible). */
const DUPLICATE_KEY_CODE = '23505';

/** Retire de l'appareil (voyage actif ou historique) un voyage qui n'est pas à ce compte. */
async function forgetTrip(tripId: string, userId: string | null): Promise<void> {
  localChanges++;
  // Relecture juste avant d'écrire : un changement local récent est conservé
  if ((await readActive(userId))?.id === tripId) {
    await AsyncStorage.removeItem(scopedKey(ACTIVE_TRIP_KEY, userId));
  }
  const history = await readHistory(userId);
  if (history.some((t) => t.id === tripId)) {
    await AsyncStorage.setItem(
      scopedKey(TRIP_HISTORY_KEY, userId),
      JSON.stringify(history.filter((t) => t.id !== tripId)),
    );
  }
}

/**
 * L'envoi groupé a été refusé par le serveur : une seule ligne refusée fait
 * échouer toute la requête, et plus AUCUN changement de voyage ne partait.
 * On envoie donc les voyages un par un.
 *
 * Cas connu : un appareil utilisé avec deux comptes par une ancienne version.
 * Les voyages y étaient communs ; ils ont tous été attribués au premier compte
 * connu, y compris ceux que l'autre compte avait déjà envoyés sous son nom. Le
 * serveur refuse d'y toucher (42501) : un tel voyage n'est pas à ce compte, il
 * quitte SON rangement local. Il reste intact sur le serveur, où son
 * propriétaire le retrouve en se connectant.
 *
 * Retourne les identifiants retirés, ou null si l'envoi n'a pas abouti.
 */
async function pushOneByOne(
  rows: ReturnType<typeof tripToRow>[],
  userId: string,
  forUser: string | null,
): Promise<string[] | null> {
  const removed: string[] = [];
  let refused = false;
  for (const row of rows) {
    const { error, status } = await withTimeout(
      supabase.from('trips').upsert([row]),
      REQUEST_TIMEOUT_MS,
      'trips upsert',
    );
    if (!error) continue;
    // Panne réseau ou de session : on ne sait rien de ce voyage, on réessaiera.
    if (isTransientFailure(error, status)) return null;

    if (error.code === RLS_REFUSAL_CODE) {
      // Avant de retirer quoi que ce soit, deux vérifications. La session est
      // toujours celle de ce compte (sinon le refus vient du changement de
      // compte : TOUTES les lignes seraient refusées)…
      if ((await getSessionUserId(REQUEST_TIMEOUT_MS)) !== userId) return null;
      // … et ce voyage nous est invisible : il existe, sous un autre compte.
      const check = await withTimeout(
        supabase.from('trips').select('id').eq('id', row.id).maybeSingle(),
        REQUEST_TIMEOUT_MS,
        'trips check',
      );
      if (check.error && isTransientFailure(check.error, check.status)) return null;
      if (!check.error && !check.data) {
        // « Invisible » ne prouve pas « à un autre compte » : un voyage à MOI
        // qui n'est pas encore sur le serveur est tout aussi invisible, et un
        // refus 42501 peut avoir une autre cause (droit d'écriture manquant).
        // La preuve, c'est l'insertion simple :
        //  - acceptée : le voyage était le mien, il est maintenant envoyé ;
        //  - « identifiant déjà pris » (23505) : la ligne existe et n'est pas à
        //    moi → c'est bien le voyage d'un autre compte, il quitte l'appareil ;
        //  - tout autre refus : le voyage RESTE sur l'appareil.
        const proof = await withTimeout(
          supabase.from('trips').insert([row]),
          REQUEST_TIMEOUT_MS,
          'trips insert',
        );
        if (!proof.error) continue;
        if (isTransientFailure(proof.error, proof.status)) return null;
        if (proof.error.code === DUPLICATE_KEY_CODE) {
          console.warn('[TripStorage] voyage d\'un autre compte, retiré de cet appareil:', row.id);
          await forgetTrip(row.id, forUser);
          removed.push(row.id);
          continue;
        }
      }
    }

    // Refusé pour une autre raison : le voyage reste où il est, les suivants
    // partent quand même, et l'envoi sera retenté.
    console.warn('[TripStorage] voyage refusé par le serveur:', row.id, error.message);
    refused = true;
  }
  return refused ? null : removed;
}

async function doPush(): Promise<PushOutcome> {
  // Tout le passage travaille pour UN compte : celui connu au départ.
  const forUser = await currentOwner();
  const dirtyFlag = await AsyncStorage.getItem(scopedKey(TRIPS_DIRTY_KEY, forUser));
  if (dirtyFlag === '0') return 'clean';
  if (!(await mayReachNetwork())) return 'failed';
  const userId = await getSessionUserId(REQUEST_TIMEOUT_MS);
  if (!userId) return 'failed';
  // La session ouverte doit être celle du propriétaire de ces voyages : on
  // n'envoie jamais les voyages d'un compte sous le nom d'un autre.
  if (forUser && userId !== forUser) return 'failed';

  // Lecture APRÈS les attentes réseau : c'est l'état local le plus récent.
  const [active, history, deletes] = await Promise.all([
    readActive(forUser),
    readHistory(forUser),
    readDeletes(forUser),
  ]);
  let snapshot = JSON.stringify([active, history, deletes]);

  // 1) Suppressions en attente
  if (deletes.length > 0) {
    const { error } = await withTimeout(
      supabase.from('trips').delete().in('id', deletes).eq('user_id', userId),
      REQUEST_TIMEOUT_MS,
      'trips delete',
    );
    if (error) {
      console.warn('[TripStorage] suppression distante:', error.message);
      return 'failed';
    }
  }

  // 2) Voyage actif. Indicateur absent = installation antérieure au suivi des
  //    changements : on ne sait pas si le voyage actif local est plus récent que
  //    le serveur (il a pu être terminé sur un autre appareil). On ne l'envoie
  //    donc que s'il n'existe pas encore côté serveur.
  let pushActive = active != null;
  if (active && dirtyFlag == null) {
    const { data, error } = await withTimeout(
      supabase.from('trips').select('id').eq('id', active.id).maybeSingle(),
      REQUEST_TIMEOUT_MS,
      'trips check',
    );
    if (error) {
      console.warn('[TripStorage] vérification du voyage actif:', error.message);
      return 'failed';
    }
    if (data) pushActive = false;
  }

  // 3) Envoi (upsert : pousse aussi les ended_at posés hors-ligne)
  const rows = [...(active && pushActive ? [active] : []), ...history].map((t) => tripToRow(t, userId));
  if (rows.length > 0) {
    const { error, status } = await withTimeout(
      supabase.from('trips').upsert(rows),
      REQUEST_TIMEOUT_MS,
      'trips upsert',
    );
    if (error) {
      console.warn('[TripStorage] envoi des voyages:', error.message);
      if (isTransientFailure(error, status)) return 'failed';
      const removed = await pushOneByOne(rows, userId, forUser);
      if (!removed) return 'failed';
      // L'état local attendu ne contient plus les voyages retirés
      snapshot = JSON.stringify([
        active && removed.includes(active.id) ? null : active,
        history.filter((t) => !removed.includes(t.id)),
        deletes,
      ]);
    }
  }

  // Un changement local survenu PENDANT l'envoi n'a pas été poussé : on repasse.
  const [activeNow, historyNow, deletesNow] = await Promise.all([
    readActive(forUser),
    readHistory(forUser),
    readDeletes(forUser),
  ]);
  if (JSON.stringify([activeNow, historyNow, deletesNow]) !== snapshot) return 'dirty';

  await AsyncStorage.removeItem(scopedKey(TRIP_DELETES_KEY, forUser));
  await AsyncStorage.setItem(scopedKey(TRIPS_DIRTY_KEY, forUser), '0');
  return 'clean';
}

async function pushUntilClean(): Promise<boolean> {
  for (let pass = 0; pass < 3; pass++) {
    const outcome = await doPush();
    if (outcome === 'clean') return true;
    if (outcome === 'failed') return false;
  }
  return false;
}

/**
 * Envoie à Supabase les voyages créés / modifiés / terminés / supprimés
 * localement. Sans effet s'il n'y a rien à pousser. Retourne true si le serveur
 * est à jour.
 */
export function syncLocalTripsToSupabase(): Promise<boolean> {
  if (pushing) return pushing;
  const promise = pushUntilClean()
    .catch((e) => {
      console.warn('[TripStorage] syncLocalTripsToSupabase error:', e);
      return false;
    })
    .finally(() => {
      if (pushing === promise) pushing = null;
    });
  pushing = promise;
  return promise;
}

/**
 * Réconcilie l'état local avec le serveur : pousse d'abord les changements
 * locaux, puis récupère ce qui vient d'un autre appareil. Retourne le nouvel
 * état local, ou null si le serveur n'a pas pu être joint (l'état local reste
 * alors inchangé et valide).
 */
export function refreshTripsFromServer(): Promise<TripsState | null> {
  // Une seule réconciliation à la fois : un second appel pendant qu'une est en
  // cours reçoit SON résultat. L'onglet Voyage en lance deux à quelques
  // millisecondes d'écart à son ouverture ; la seconde pouvait lire l'appareil
  // au milieu des écritures de la première et rendre un état mélangé (ancien
  // voyage actif, nouvel historique), que l'écran affichait.
  if (reconciling) return reconciling;
  const promise = reconcileWithServer().finally(() => {
    if (reconciling === promise) reconciling = null;
  });
  reconciling = promise;
  return promise;
}

async function reconcileWithServer(): Promise<TripsState | null> {
  try {
    const changesBefore = localChanges;
    if (!(await mayReachNetwork())) return null;

    // Pousser AVANT de lire : sinon l'état serveur périmé écraserait un voyage
    // créé ou terminé hors-ligne.
    const forUser = await currentOwner();
    const pushed = await syncLocalTripsToSupabase();
    if (!pushed) return null;

    const userId = await getSessionUserId(REQUEST_TIMEOUT_MS);
    if (!userId) return null;
    // Même règle que pour l'envoi : la session doit être celle du compte affiché
    if (forUser && userId !== forUser) return null;

    // TOUS les voyages « en cours », pas seulement le plus récent : une ancienne
    // version pouvait en laisser plusieurs (voir plus bas).
    const [openRes, historyRes] = await Promise.all([
      withTimeout(
        supabase
          .from('trips')
          .select('*')
          .eq('user_id', userId)
          .is('ended_at', null)
          .order('started_at', { ascending: false }),
        REQUEST_TIMEOUT_MS,
        'trips active',
      ),
      withTimeout(
        supabase
          .from('trips')
          .select('*')
          .eq('user_id', userId)
          .not('ended_at', 'is', null)
          .order('started_at', { ascending: false })
          .limit(HISTORY_MAX),
        REQUEST_TIMEOUT_MS,
        'trips history',
      ),
    ]);
    if (openRes.error || historyRes.error) {
      console.warn('[TripStorage] lecture distante:', openRes.error?.message ?? historyRes.error?.message);
      return null;
    }

    // Les voyages se suivent : un voyage « en cours » alors qu'un autre a démarré
    // APRÈS lui a été oublié (une ancienne version démarrait un voyage sans
    // terminer le précédent, qui restait « en cours » sur le serveur et revenait
    // comme voyage actif dès qu'on terminait le suivant). Seul le plus récent de
    // TOUS les voyages peut donc être en cours. Le voyage tout juste démarré sur
    // cet appareil est toujours celui-là : il a été poussé avant cette lecture.
    const startMs = (t: Trip) => Date.parse(t.startedAt);
    const ended = ((historyRes.data ?? []) as Record<string, unknown>[]).map(rowToTrip);
    const open = ((openRes.data ?? []) as Record<string, unknown>[])
      .map(rowToTrip)
      .sort((a, b) => startMs(b) - startMs(a));
    // L'historique est lu du plus récent au plus ancien : sa limite ne peut pas
    // cacher le voyage terminé le plus récent.
    const newestIsOpen = open.length > 0 && !ended.some((t) => startMs(t) > startMs(open[0]));
    const active = newestIsOpen ? open[0] : null;

    // Un voyage oublié est terminé au démarrage du voyage qui l'a suivi. Celui-ci
    // peut être plus ancien que l'historique lu ci-dessus : on le demande.
    const forgotten: Trip[] = [];
    for (const trip of open) {
      if (trip === active) continue;
      const next = await withTimeout(
        supabase
          .from('trips')
          .select('started_at')
          .eq('user_id', userId)
          .gt('started_at', trip.startedAt)
          .order('started_at', { ascending: true })
          .limit(1)
          .maybeSingle(),
        REQUEST_TIMEOUT_MS,
        'trips next',
      );
      if (next.error) {
        console.warn('[TripStorage] lecture distante:', next.error.message);
        return null;
      }
      const nextStart = (next.data as { started_at?: string } | null)?.started_at;
      forgotten.push({ ...trip, endedAt: nextStart ?? trip.startedAt });
    }

    // Le compte a changé pendant la lecture : ce résultat n'est plus le sien.
    if ((await currentOwner()) !== forUser) return null;

    // Un changement local est survenu pendant la lecture → il prime ; la
    // prochaine réconciliation le prendra en compte. Le compteur est comparé en
    // dernier, juste avant d'écrire : il voit aussi le changement déjà envoyé.
    if (
      (await AsyncStorage.getItem(scopedKey(TRIPS_DIRTY_KEY, forUser))) !== '0' ||
      localChanges !== changesBefore
    ) {
      return { active: await readActive(forUser), history: await readHistory(forUser) };
    }

    if (forgotten.length > 0) localChanges++;
    const history = sortHistory([...ended, ...forgotten]);
    // Un voyage oublié trop ancien pour l'historique y reste le temps d'être
    // envoyé (l'envoi pousse l'historique local) : sinon il resterait « en
    // cours » sur le serveur et serait corrigé à chaque réconciliation.
    history.push(...forgotten.filter((t) => !history.includes(t)));

    await AsyncStorage.setItem(scopedKey(TRIP_HISTORY_KEY, forUser), JSON.stringify(history));
    if (active) await AsyncStorage.setItem(scopedKey(ACTIVE_TRIP_KEY, forUser), JSON.stringify(active));
    else await AsyncStorage.removeItem(scopedKey(ACTIVE_TRIP_KEY, forUser));

    // La fin des voyages oubliés est un changement local comme un autre : à pousser.
    if (forgotten.length > 0) {
      await markDirty(forUser);
      pushInBackground();
    }

    return { active, history };
  } catch (e) {
    console.warn('[TripStorage] refreshTripsFromServer error:', e);
    return null;
  }
}

// ─── Pré-remplissage (Relancer ce voyage) — local uniquement ─────────────────

export async function savePrefillTrip(trip: Trip): Promise<void> {
  await AsyncStorage.setItem(scopedKey(PREFILL_TRIP_KEY, await currentOwner()), JSON.stringify(trip));
}

export async function loadPrefillTrip(): Promise<Trip | null> {
  return readJson<Trip | null>(scopedKey(PREFILL_TRIP_KEY, await currentOwner()), null);
}

export async function clearPrefillTrip(): Promise<void> {
  await AsyncStorage.removeItem(scopedKey(PREFILL_TRIP_KEY, await currentOwner()));
}

// ─── Derniers réglages de prise — local uniquement ───────────────────────────

export async function saveLastCatchSettings(settings: LastCatchSettings): Promise<void> {
  await AsyncStorage.setItem(scopedKey(LAST_CATCH_KEY, await currentOwner()), JSON.stringify(settings));
}

export async function loadLastCatchSettings(): Promise<LastCatchSettings | null> {
  return readJson<LastCatchSettings | null>(scopedKey(LAST_CATCH_KEY, await currentOwner()), null);
}

// ─── Compagnons fréquents — local uniquement ─────────────────────────────────

export async function addFrequentCompanions(names: string[]): Promise<void> {
  const key = scopedKey(FREQUENT_COMPANIONS_KEY, await currentOwner());
  const existing = await readJson<string[]>(key, []);
  for (const name of names) {
    if (name.trim() && !existing.includes(name.trim())) {
      existing.unshift(name.trim());
    }
  }
  if (existing.length > 30) existing.splice(30);
  await AsyncStorage.setItem(key, JSON.stringify(existing));
}

export async function loadFrequentCompanions(): Promise<string[]> {
  return readJson<string[]>(scopedKey(FREQUENT_COMPANIONS_KEY, await currentOwner()), []);
}
