import { AppState, type AppStateStatus } from 'react-native';

import { refreshCatches } from '@/lib/catchStore';
import { processLureIntake } from '@/lib/lureIntake';
import { syncPendingLures } from '@/lib/lureStorage';
import { isStateConnected, mayReachNetwork, subscribeNetwork } from '@/lib/net';
import { getQueueSummary, subscribeQueue } from '@/lib/offlineQueue';
import { trySyncOfflineCatches, type SyncResult } from '@/lib/offlineSync';
import { getSessionUserId } from '@/lib/supabase';
import { syncLocalTripsToSupabase } from '@/lib/tripStorage';

// ─── Moteur de synchronisation ───────────────────────────────────────────────
//
// Décide QUAND synchroniser. (Le COMMENT est dans lib/offlineSync.ts.)
//
// Avant, la synchronisation n'était tentée qu'une fois, à l'instant précis où
// le téléphone signalait le retour du réseau — instant où l'accès internet
// n'est pas encore validé. La tentative échouait et rien ne la relançait.
//
// Maintenant, une synchronisation est demandée :
//   • quand l'état du réseau change (connexion OU accès internet validé) ;
//   • quand l'app revient au premier plan ;
//   • quand une prise est ajoutée à la file ;
//   • quand la session utilisateur devient disponible ;
//   • et, tant qu'il reste quelque chose à envoyer, à intervalles croissants
//     (15 s → 30 s → 1 min → 2 min → 5 min) ;
//   • de même quand il ne reste que du travail SECONDAIRE (météo à compléter,
//     suppression à répercuter, voyage à pousser), mais pour une séquence
//     seulement : on ne sonde pas indéfiniment pour quelque chose qui peut ne
//     jamais aboutir.
//
// La présence d'un réseau suffit pour tenter : chaque requête a son timeout.

export type SyncReason = 'start' | 'network' | 'foreground' | 'queue' | 'session' | 'retry' | 'manual';

export type EngineStatus = SyncResult['status'] | 'no-session';

export type EngineResult = Omit<SyncResult, 'status'> & {
  status: EngineStatus;
  /**
   * Des voyages modifiés sur l'appareil n'ont pas pu être poussés pendant ce
   * passage (travail secondaire, comme `weatherLeft` et `deletionsLeft`).
   */
  tripsPending: boolean;
  /**
   * Des leurres créés sans réseau n'ont pas pu être envoyés pendant ce passage
   * (même travail secondaire que les voyages).
   */
  luresPending: boolean;
};

export type SyncEngineState = {
  running: boolean;
  lastResult: EngineResult | null;
  lastRunAt: number | null;
};

const RETRY_DELAYS_MS = [15_000, 30_000, 60_000, 120_000, 300_000];
/**
 * Réessais accordés quand il ne reste QUE du travail secondaire : la séquence
 * entière, son dernier palier deux fois. Ensuite on attend un déclencheur
 * extérieur (réseau, premier plan, nouvelle prise, session, demande manuelle),
 * qui repart du premier palier.
 */
const MAX_SECONDARY_RETRIES = RETRY_DELAYS_MS.length + 1;
const DEBOUNCE_MS = 400;

let sessionUserId: string | null = null;
let knownUserId: string | null = null;

let started = false;
let unsubscribers: (() => void)[] = [];

let runPromise: Promise<EngineResult> | null = null;
let rerunReason: SyncReason | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
/** Motif de la demande qui attend son minuteur de regroupement. */
let debounceReason: SyncReason = 'start';
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryIndex = 0;

let lastConnected: boolean | null = null;
let lastReachable: boolean | null | undefined;

let state: SyncEngineState = { running: false, lastResult: null, lastRunAt: null };
const listeners = new Set<() => void>();

function setState(patch: Partial<SyncEngineState>): void {
  state = { ...state, ...patch };
  listeners.forEach((l) => {
    try { l(); } catch (e) { console.warn('[SyncEngine] listener error', e); }
  });
}

export function subscribeSyncEngine(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getSyncEngineState(): SyncEngineState {
  return state;
}

function clearRetry(): void {
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
}

/** Reste-t-il du travail hors file des prises après ce passage ? */
function hasSecondaryWork(result: EngineResult): boolean {
  return result.weatherLeft + result.deletionsLeft > 0 || result.tripsPending || result.luresPending;
}

function scheduleRetry(): void {
  clearRetry();
  const delay = RETRY_DELAYS_MS[Math.min(retryIndex, RETRY_DELAYS_MS.length - 1)];
  retryIndex++;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    requestSync('retry');
  }, delay);
}

function emptyResult(status: EngineStatus): EngineResult {
  return {
    status, synced: 0, mediaUploaded: 0, remaining: 0, blocked: 0, weatherLeft: 0, deletionsLeft: 0, tripsPending: false, luresPending: false, error: null,
  };
}

async function runOnce(reason: SyncReason): Promise<EngineResult> {
  const userForQueue = sessionUserId ?? knownUserId;

  if (!(await mayReachNetwork())) {
    const summary = await getQueueSummary(userForQueue);
    return { ...emptyResult('offline'), remaining: summary.total, blocked: summary.blocked };
  }

  // Session pas encore restaurée (jeton expiré pendant la période hors-ligne) :
  // la demander déclenche son rafraîchissement, sans attendre le minuteur
  // interne de Supabase (30 s).
  let userId = sessionUserId;
  if (!userId && knownUserId) userId = await getSessionUserId(20_000);
  if (!userId) {
    const summary = await getQueueSummary(userForQueue);
    return { ...emptyResult('no-session'), remaining: summary.total, blocked: summary.blocked };
  }

  // Les PRISES d'abord : c'est la priorité d'un passage. (Une prise n'a pas
  // besoin que son voyage soit déjà sur le serveur : catches.trip_id n'a pas de
  // clé étrangère.)
  const result = await trySyncOfflineCatches(userId, { includeBlocked: reason === 'manual' });

  // Le reste est SECONDAIRE : une erreur ici ne doit jamais faire perdre le
  // résultat des prises ci-dessus.

  // Voyages modifiés sur l'appareil, à CHAQUE passage (retour immédiat s'il n'y
  // a rien à pousser). Avant, les passages « prise ajoutée » et « réessai » les
  // sautaient, et un envoi en échec ne programmait rien : un voyage démarré ou
  // terminé hors-ligne attendait un événement extérieur.
  let tripsPending = true;
  try {
    tripsPending = !(await syncLocalTripsToSupabase());
  } catch (e) {
    console.warn('[SyncEngine] Envoi des voyages en erreur', e);
  }

  // Leurres créés sans réseau (gardés sur l'appareil) : même régime que les
  // voyages — à chaque passage, retour immédiat s'il n'y en a aucun, et réessai
  // tant qu'il en reste. Le magasin des leurres (useLureBox) est prévenu par
  // lureStorage quand des leurres viennent d'être envoyés.
  let luresPending = true;
  try {
    luresPending = !(await syncPendingLures(userId));
  } catch (e) {
    console.warn('[SyncEngine] Envoi des leurres en erreur', e);
  }

  // Photos de leurres importées qui attendent leur envoi : lancé SANS attendre.
  // Un lot peut compter des dizaines de photos ; le passage, lui, doit rendre la
  // main vite (une prise saisie pendant ce temps attend la fin du passage). La
  // file des photos a ses propres réessais (lib/lureIntake.ts).
  void processLureIntake(userId).catch(() => undefined);

  // Récupérer ce qui a changé côté serveur (autre appareil, édition web…).
  // Les prises envoyées à l'instant sont DÉJÀ dans le cache local : inutile de
  // tout retélécharger après chaque prise. Le magasin limite la fréquence, sauf
  // demande explicite de l'utilisateur.
  // Un RÉESSAI qui n'a rien envoyé ne relit pas la liste : ces passages servent
  // au travail en retard (jusqu'à six de suite pour une météo ou un voyage), sur
  // une connexion qui, justement, ne passe pas bien. La liste sera relue au
  // prochain passage utile ou à l'ouverture d'un écran.
  const fruitlessRetry = reason === 'retry' && result.synced === 0 && result.mediaUploaded === 0;
  if (!fruitlessRetry) {
    try {
      await refreshCatches({ force: reason === 'manual' });
    } catch (e) {
      console.warn('[SyncEngine] Rafraîchissement des prises en erreur', e);
    }
  }

  return { ...result, tripsPending, luresPending };
}

function run(reason: SyncReason): Promise<EngineResult> {
  if (runPromise) {
    // Un passage est en cours : on en refera un juste après (une prise a pu être
    // ajoutée après la lecture de la file).
    if (reason !== 'retry') rerunReason = reason;
    return runPromise;
  }

  clearRetry();
  setState({ running: true });

  const promise = runOnce(reason)
    .catch(async (e): Promise<EngineResult> => {
      // Ce qui attendait attend toujours : le rapporter, sinon aucun réessai
      // ne serait programmé après une erreur locale.
      console.warn('[SyncEngine] Passage en erreur', e);
      const summary = await getQueueSummary(sessionUserId ?? knownUserId);
      return {
        ...emptyResult('interrupted'),
        remaining: summary.total,
        blocked: summary.blocked,
        error: String((e as Error)?.message ?? e),
      };
    })
    .then((result) => {
      runPromise = null;
      setState({ running: false, lastResult: result, lastRunAt: Date.now() });

      if (result.synced > 0 || result.mediaUploaded > 0) retryIndex = 0;

      const next = rerunReason;
      rerunReason = null;
      if (next) {
        requestSync(next);
      } else if (started && result.remaining - result.blocked > 0) {
        // Il reste des éléments envoyables : nouvel essai automatique.
        scheduleRetry();
      } else if (started && hasSecondaryWork(result) && retryIndex < MAX_SECONDARY_RETRIES) {
        // Plus rien d'envoyable dans la file, mais du travail secondaire reste dû.
        // Avant, rien ne le relançait : il attendait un événement extérieur.
        scheduleRetry();
      }
      return result;
    });
  runPromise = promise;
  return promise;
}

/** Demande une synchronisation (regroupée si plusieurs demandes arrivent ensemble). */
export function requestSync(reason: SyncReason): void {
  if (!started) return;
  if (reason !== 'retry') retryIndex = 0;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = null;
  // App en arrière-plan : lancer le passage tout de suite. Sur Android, les
  // minuteurs JavaScript ne se déclenchent pas tant que l'activité est en pause
  // (JavaTimerManager de React Native) : un retour du réseau reçu téléphone
  // verrouillé armait le minuteur ci-dessous, et rien ne partait avant le
  // retour au premier plan. Ce qui reste vrai : un processus qu'Android a gelé
  // ou tué ne peut pas synchroniser (ni les réessais, qui dépendent d'un
  // minuteur) ; c'est le prochain retour au premier plan qui s'en charge.
  if (AppState.currentState !== 'active') {
    run(reason).catch(() => undefined);
    return;
  }
  debounceReason = reason;
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    run(reason).catch(() => undefined);
  }, DEBOUNCE_MS);
}

/** Synchronisation immédiate, sur demande de l'utilisateur. Retourne le résultat réel. */
export function syncNow(): Promise<EngineResult> {
  if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
  retryIndex = 0;
  if (runPromise) {
    // Attendre le passage en cours, puis en refaire un complet (éléments bloqués inclus)
    return runPromise.then(() => run('manual'));
  }
  return run('manual');
}

/**
 * Identité connue du moteur.
 *  - sessionUserId : utilisateur d'une session VALIDE (peut écrire sur le serveur)
 *  - knownUserId   : dernier utilisateur connu sur l'appareil (session peut-être
 *                    expirée) — sert à tenter de restaurer la session.
 */
export function setSyncIdentity(nextSessionUserId: string | null, nextKnownUserId: string | null): void {
  const sessionArrived = nextSessionUserId != null && nextSessionUserId !== sessionUserId;
  sessionUserId = nextSessionUserId;
  knownUserId = nextKnownUserId ?? nextSessionUserId;
  if (sessionArrived) requestSync('session');
}

/** Démarre l'écoute du réseau, du premier plan et de la file. Retourne l'arrêt. */
export function startSyncEngine(): () => void {
  if (started) return stopSyncEngine;
  started = true;

  unsubscribers.push(
    subscribeNetwork((net) => {
      const connected = isStateConnected(net);
      const reachable = net.isInternetReachable;
      const changed = connected !== lastConnected || reachable !== lastReachable;
      lastConnected = connected;
      lastReachable = reachable;
      // Chaque changement d'état est une occasion : le réseau vient d'apparaître,
      // ou son accès internet vient d'être validé.
      if (changed && connected) requestSync('network');
    }),
  );

  const appStateSub = AppState.addEventListener('change', (status: AppStateStatus) => {
    if (status === 'active') requestSync('foreground');
    else if (debounceTimer) {
      // L'app quitte le premier plan alors qu'une demande attend son minuteur de
      // regroupement (prise enregistrée juste avant de verrouiller le téléphone) :
      // ce minuteur ne se déclencherait qu'au retour. La lancer maintenant.
      clearTimeout(debounceTimer);
      debounceTimer = null;
      run(debounceReason).catch(() => undefined);
    }
  });
  unsubscribers.push(() => appStateSub.remove());

  unsubscribers.push(
    subscribeQueue((event) => {
      // 'sync' : une suppression à répercuter sur le serveur (rien dans la file)
      if (event === 'enqueue' || event === 'sync') requestSync('queue');
    }),
  );

  requestSync('start');
  return stopSyncEngine;
}

export function stopSyncEngine(): void {
  started = false;
  unsubscribers.forEach((u) => {
    try { u(); } catch { /* rien */ }
  });
  unsubscribers = [];
  if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
  clearRetry();
  rerunReason = null;
  lastConnected = null;
  lastReachable = undefined;
}
