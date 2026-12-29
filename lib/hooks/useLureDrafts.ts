import { useFocusEffect } from '@react-navigation/native';
import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { useAuth } from '@/contexts/AuthContext';
import { publishLurePhotoDraft, type LureOutcome } from '@/lib/hooks/useLureBox';
import {
  analyzeLureDraft,
  fetchLureDrafts,
  getCachedLureDrafts,
  rejectLureDraft,
  setCachedLureDrafts,
  type DraftFailure,
  type LurePhotoDraft,
} from '@/lib/lureDrafts';
import {
  addPhotosToLureIntake,
  getLureIntake,
  processLureIntake,
  removeLureIntakeItem,
  retryLureIntakeItem,
  subscribeLureIntake,
  type IntakeItem,
  type IntakeStop,
  type PickedPhoto,
} from '@/lib/lureIntake';
import type { CatalogLure, LureDraft } from '@/lib/lureSpecs';
import { isOnline } from '@/lib/net';

// ─── useLureDrafts — photos de leurres importées, à vérifier ─────────────────
//
// Un seul magasin pour toute l'app (comme useLureBox) :
//   • `intake` — photos choisies qui attendent leur envoi (file locale,
//     lib/lureIntake.ts) : visibles tout de suite, avec ou sans réseau ;
//   • `drafts` — photos déjà sur le serveur, à vérifier (lib/lureDrafts.ts) :
//     lues du cache d'abord, puis du serveur.
//
// Pour chaque brouillon sans proposition, le magasin demande l'IA en arrière-plan
// (deux à la fois). L'IA est un PLUS : si elle n'est pas disponible (fonction non
// déployée, clé absente, plafond du jour atteint), les brouillons restent là et se
// remplissent à la main — rien ne bloque, et on n'insiste pas en boucle.

/** Essais automatiques d'analyse par photo ; au-delà, c'est l'utilisateur qui redemande. */
export const AUTO_ANALYSIS_ATTEMPTS = 2;
/** Analyses d'une même photo acceptées par le serveur (begin_lure_analysis). */
export const MAX_ANALYSIS_ATTEMPTS = 5;
const ANALYSIS_CONCURRENCY = 2;
/** Demandes restées sans réponse, par photo, avant d'attendre le prochain retour sur l'écran. */
const SESSION_TRIES = 2;
/** IA indisponible : on revérifie au plus tôt après ce délai (ou sur demande). */
const AI_RECHECK_MS = 10 * 60 * 1000;
const BUSY_PAUSE_MS = 60 * 1000;
const NETWORK_PAUSE_MS = 30 * 1000;
const OFFLINE_PAUSE_MS = 60 * 1000;
/**
 * Une demande restée sans réponse (signal faible) a pu arriver au serveur, qui
 * poursuit alors l'analyse — et la facture. On ne la redemande donc pas tant que
 * le brouillon n'a pas été RELU sur le serveur APRÈS ce délai (le pire temps de
 * traitement du serveur) : c'est là que le serveur range son résultat.
 * (Le serveur refuse aussi de son côté : begin_lure_analysis → analysis_in_progress.)
 */
const SERVER_ANALYSIS_MS = 100 * 1000;
const REREAD_MS = 30 * 1000;
/**
 * Échecs d'analyse consécutifs avant de conclure que le service ne répond plus.
 * Sans cet arrêt, une panne générale (crédit épuisé, service en dérangement) ferait
 * passer TOUT le lot : deux essais perdus par photo, et tout à redemander à la main.
 */
const FAILURES_BEFORE_STOP = 3;
/** Arrêt sans reprise automatique : seul « Réessayer » (ou un nouveau lancement de l'app) relance. */
const STOPPED = Number.MAX_SAFE_INTEGER;
/** Une lecture réseau plus récente que ceci n'est pas refaite (sauf demande explicite). */
const FRESH_MS = 15000;

export type AiAvailability =
  | 'ok'
  | 'unavailable' // fonction non déployée ou clé de l'IA absente
  | 'quota' // plafond quotidien atteint
  | null; // pas encore su

type DraftsState = {
  userId: string | null;
  drafts: LurePhotoDraft[];
  intake: IntakeItem[];
  /** Les données locales (cache + file) ont été lues pour cet utilisateur. */
  loaded: boolean;
  refreshing: boolean;
  /** false = le script SQL de la Phase 2 n'a pas été exécuté · null = pas encore su. */
  available: boolean | null;
  ai: AiAvailability;
  /** Brouillons dont l'analyse est en cours en ce moment. */
  analyzing: string[];
  /** Pourquoi le dernier envoi de photos s'est arrêté (null = tout est parti). */
  intakeStopped: IntakeStop | null;
};

const NO_DRAFTS: LurePhotoDraft[] = [];
const NO_INTAKE: IntakeItem[] = [];
const NO_IDS: string[] = [];

const INITIAL_STATE: DraftsState = {
  userId: null,
  drafts: NO_DRAFTS,
  intake: NO_INTAKE,
  loaded: false,
  refreshing: false,
  available: null,
  ai: null,
  analyzing: NO_IDS,
  intakeStopped: null,
};

let state: DraftsState = INITIAL_STATE;
const listeners = new Set<() => void>();

function setState(patch: Partial<DraftsState>): void {
  state = { ...state, ...patch };
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const getSnapshot = (): DraftsState => state;

/** Dernier utilisateur vu avec une VRAIE session (le seul pour qui on parle au serveur). */
let sessionUser: string | null = null;
let lastFetchAt = 0;
let inFlight: Promise<void> | null = null;
/** Augmente à chaque changement local des brouillons : une lecture lancée avant est périmée. */
let mutationSeq = 0;

// ─── Brouillons : liste locale ────────────────────────────────────────────────

const byCreation = (a: LurePhotoDraft, b: LurePhotoDraft) => a.created_at.localeCompare(b.created_at);

function setDrafts(userId: string, update: (drafts: LurePhotoDraft[]) => LurePhotoDraft[]): void {
  mutationSeq += 1;
  if (state.userId !== userId) return;
  const drafts = update(state.drafts)
    .filter((d) => d.status === 'draft')
    .sort(byCreation);
  setState({ drafts, loaded: true });
  void setCachedLureDrafts(userId, drafts);
}

const upsertDraft = (list: LurePhotoDraft[], draft: LurePhotoDraft): LurePhotoDraft[] =>
  list.some((d) => d.id === draft.id) ? list.map((d) => (d.id === draft.id ? draft : d)) : [...list, draft];

async function reloadIntake(userId: string): Promise<void> {
  const intake = await getLureIntake(userId);
  if (state.userId === userId) setState({ intake });
}

async function activateUser(userId: string | null): Promise<void> {
  if (state.userId === userId) return;
  lastFetchAt = 0;
  resetAnalysis();
  setState({ ...INITIAL_STATE, userId });
  if (!userId) return;

  const [cached, intake] = await Promise.all([getCachedLureDrafts(userId), getLureIntake(userId)]);
  if (state.userId !== userId) return;
  // Le réseau a pu répondre entre-temps : sa liste prime sur le cache.
  setState(state.loaded ? { intake } : { drafts: cached.sort(byCreation), intake, loaded: true });
}

/** Lit mes brouillons sur le serveur. À n'appeler qu'avec une vraie session. */
function refreshFromNetwork(userId: string, force: boolean): Promise<void> {
  if (inFlight) return inFlight;
  if (!force && Date.now() - lastFetchAt < FRESH_MS) return Promise.resolve();

  inFlight = (async () => {
    const startedAt = Date.now();
    if (state.userId === userId) setState({ refreshing: true });
    try {
      const seqAtStart = mutationSeq;
      const fetched = await fetchLureDrafts(userId);
      if (!fetched.ok) {
        // Un échec ne vide jamais la liste. Seul « script absent » est retenu.
        if (fetched.reason === 'unavailable' && state.userId === userId) setState({ available: false });
        return;
      }
      lastFetchAt = Date.now();
      if (state.userId !== userId) return;
      if (seqAtStart !== mutationSeq) {
        // Un brouillon a changé pendant la lecture : on garde l'état local, plus récent —
        // sauf pour les brouillons dont on ATTENDAIT justement le résultat du serveur.
        const arrived = fetched.drafts.filter((d) => awaitingServer.has(d.id) && d.ai_status !== 'none');
        if (arrived.length > 0) {
          setDrafts(userId, (list) => list.map((d) => arrived.find((a) => a.id === d.id) ?? d));
        }
        setState({ available: true });
      } else {
        const drafts = [...fetched.drafts].sort(byCreation);
        setState({ drafts, loaded: true, available: true });
        void setCachedLureDrafts(userId, drafts);
      }
      settleAwaited(fetched.drafts, startedAt);
    } finally {
      inFlight = null;
      if (state.userId === userId) setState({ refreshing: false });
      // Des résultats sont encore attendus : on relira (sans cela, plus rien ne relancerait).
      if (awaitingServer.size > 0) rereadLater(userId);
      pumpAnalysis();
    }
  })();
  return inFlight;
}

// ─── Envoi des photos en attente ──────────────────────────────────────────────

async function runIntake(userId: string): Promise<void> {
  const result = await processLureIntake(userId);
  if (state.userId !== userId) return;
  setState({
    intakeStopped: result.stopped,
    ...(result.stopped === 'unavailable' ? { available: false } : {}),
  });
  await reloadIntake(userId);
}

// La file prévient : photo ajoutée / retirée / signalée, ou devenue un brouillon.
subscribeLureIntake((event) => {
  const userId = state.userId;
  if (!userId) return;
  if (event.type === 'draft') {
    if (event.draft.user_id && event.draft.user_id !== userId) return;
    setDrafts(userId, (list) => upsertDraft(list, event.draft));
    if (state.available !== true) setState({ available: true });
    pumpAnalysis();
    return;
  }
  void reloadIntake(userId);
});

// ─── Proposition de l'IA, en arrière-plan ─────────────────────────────────────

/** Créneaux occupés (deux au plus). */
const inAnalysis = new Set<string>();
/** Demandes réellement parties : ce que l'écran montre comme « analyse en cours ». */
const sentAnalysis = new Set<string>();
const sessionTries = new Map<string, number>();
/**
 * Brouillons dont une analyse est peut-être encore en cours sur le serveur :
 * identifiant → début de la demande (heure de l'appareil). Tant qu'un brouillon y
 * figure, on ne redemande rien pour lui.
 */
const awaitingServer = new Map<string, number>();
let pausedUntil = 0;
let consecutiveFailures = 0;
let resumeTimer: ReturnType<typeof setTimeout> | null = null;
let rereadTimer: ReturnType<typeof setTimeout> | null = null;

function resetAnalysis(): void {
  inAnalysis.clear();
  sentAnalysis.clear();
  sessionTries.clear();
  awaitingServer.clear();
  pausedUntil = 0;
  consecutiveFailures = 0;
  if (resumeTimer) {
    clearTimeout(resumeTimer);
    resumeTimer = null;
  }
  if (rereadTimer) {
    clearTimeout(rereadTimer);
    rereadTimer = null;
  }
}

/** Relit mes brouillons un peu plus tard, puis relance les analyses (fin de lecture). */
function rereadLater(userId: string): void {
  if (rereadTimer) return;
  rereadTimer = setTimeout(() => {
    rereadTimer = null;
    if (state.userId !== userId || sessionUser !== userId) return;
    void refreshFromNetwork(userId, true);
  }, REREAD_MS);
}

/**
 * L'analyse de ce brouillon est-elle peut-être encore en cours sur le serveur ?
 * Si oui, il faudra le relire avant de redemander quoi que ce soit.
 */
function awaitsServerResult(draft: LurePhotoDraft): boolean {
  if (awaitingServer.has(draft.id)) return true;
  // App relancée en pleine analyse : demande toute récente d'après le serveur, encore
  // sans résultat. (Horloge de l'appareil déréglée → l'écart est grand, on n'attend pas.)
  if (draft.ai_status === 'none' && draft.ai_attempts > 0 && draft.ai_requested_at) {
    const requestedAt = Date.parse(draft.ai_requested_at);
    const age = Date.now() - requestedAt;
    if (Number.isFinite(age) && Math.abs(age) < SERVER_ANALYSIS_MS) {
      awaitingServer.set(draft.id, Math.min(requestedAt, Date.now()));
      return true;
    }
  }
  return false;
}

/**
 * Après une relecture réussie : pour quels brouillons l'attente est-elle finie ?
 *  • le serveur a rangé un résultat (ou le brouillon n'existe plus) ;
 *  • ou la lecture a COMMENCÉ après le délai de traitement du serveur et ne montre
 *    toujours rien : l'analyse n'aboutira plus, elle peut être redemandée.
 */
function settleAwaited(fromServer: LurePhotoDraft[], readStartedAt: number): void {
  for (const [id, since] of [...awaitingServer]) {
    const row = fromServer.find((d) => d.id === id);
    if (!row || row.ai_status !== 'none' || readStartedAt - since >= SERVER_ANALYSIS_MS) awaitingServer.delete(id);
  }
}

function pauseAnalysis(ms: number): void {
  pausedUntil = Math.max(pausedUntil, Date.now() + ms);
  if (resumeTimer) clearTimeout(resumeTimer);
  resumeTimer = setTimeout(() => {
    resumeTimer = null;
    pumpAnalysis();
  }, ms + 50);
}

/** Le service d'IA ne répond plus correctement : on cesse de lui envoyer des photos, et on le dit. */
function stopAnalysis(): void {
  pausedUntil = STOPPED;
  if (resumeTimer) {
    clearTimeout(resumeTimer);
    resumeTimer = null;
  }
  if (state.ai !== 'unavailable') setState({ ai: 'unavailable' });
}

/** Un échec de plus. Rend vrai si la limite est atteinte (les analyses sont alors arrêtées). */
function countFailure(): boolean {
  consecutiveFailures += 1;
  if (consecutiveFailures < FAILURES_BEFORE_STOP) return false;
  stopAnalysis();
  return true;
}

function needsAnalysis(draft: LurePhotoDraft): boolean {
  if (draft.ai_status !== 'none' && draft.ai_status !== 'failed') return false;
  if (draft.ai_attempts >= AUTO_ANALYSIS_ATTEMPTS) return false;
  return (sessionTries.get(draft.id) ?? 0) < SESSION_TRIES;
}

async function analyzeOne(userId: string, draftId: string): Promise<void> {
  inAnalysis.add(draftId);
  const startedAt = Date.now();
  let result: Awaited<ReturnType<typeof analyzeLureDraft>>;
  try {
    if (!(await isOnline())) {
      // Rien ne part : pas d'« analyse en cours » affichée pour rien.
      result = { ok: false, reason: 'offline' };
    } else {
      sentAnalysis.add(draftId);
      if (state.userId === userId) setState({ analyzing: [...sentAnalysis] });
      result = await analyzeLureDraft(draftId);
    }
  } finally {
    inAnalysis.delete(draftId);
    sentAnalysis.delete(draftId);
  }
  if (state.userId !== userId) return;
  if (state.analyzing.length !== sentAnalysis.size || state.analyzing.includes(draftId)) {
    setState({ analyzing: [...sentAnalysis] });
  }

  if (result.ok) {
    const updated = result.draft;
    awaitingServer.delete(draftId);
    consecutiveFailures = 0;
    // Une réponse correcte prouve que le service fonctionne : un arrêt décidé entre-temps est levé.
    if (pausedUntil === STOPPED) pausedUntil = 0;
    if (state.ai !== 'ok') setState({ ai: 'ok' });
    if (updated) setDrafts(userId, (list) => upsertDraft(list, updated));
    else void refreshFromNetwork(userId, true);
    return;
  }

  switch (result.reason) {
    case 'not_found':
      // Publié ou rejeté ailleurs entre-temps.
      setDrafts(userId, (list) => list.filter((d) => d.id !== draftId));
      break;
    case 'ai_unavailable':
      setState({ ai: 'unavailable' });
      pauseAnalysis(AI_RECHECK_MS);
      break;
    case 'quota':
      setState({ ai: 'quota' });
      pauseAnalysis(AI_RECHECK_MS);
      break;
    case 'ai_rejected':
      // La clé est refusée APRÈS la réservation : chaque essai est compté. On n'y revient pas tout seul.
      setDrafts(userId, (list) =>
        list.map((d) =>
          d.id === draftId && d.ai_status !== 'done' ? { ...d, ai_status: 'failed', ai_attempts: d.ai_attempts + 1 } : d,
        ),
      );
      stopAnalysis();
      break;
    case 'ai_busy':
      if (!countFailure()) pauseAnalysis(BUSY_PAUSE_MS);
      break;
    case 'attempts':
      sessionTries.set(draftId, SESSION_TRIES);
      setDrafts(userId, (list) =>
        list.map((d) => (d.id === draftId ? { ...d, ai_attempts: Math.max(d.ai_attempts, MAX_ANALYSIS_ATTEMPTS) } : d)),
      );
      break;
    case 'failed':
      // L'essai a été compté par le serveur ; on en tient compte sans attendre la relecture.
      setDrafts(userId, (list) =>
        list.map((d) =>
          d.id === draftId && d.ai_status !== 'done'
            ? { ...d, ai_status: 'failed', ai_attempts: d.ai_attempts + 1 }
            : d,
        ),
      );
      countFailure();
      break;
    case 'no_session':
      pauseAnalysis(NETWORK_PAUSE_MS);
      break;
    case 'offline':
      // Rien n'est parti : on attend le réseau, sans compter d'essai.
      pauseAnalysis(OFFLINE_PAUSE_MS);
      break;
    case 'already_done':
      // Le serveur a déjà la proposition (une réponse précédente s'est perdue) : on la relit.
      sessionTries.set(draftId, (sessionTries.get(draftId) ?? 0) + 1);
      awaitingServer.set(draftId, 0);
      void refreshFromNetwork(userId, true);
      break;
    case 'in_progress':
      // Le serveur dit qu'une analyse de cette photo court peut-être encore : on attend son résultat.
      sessionTries.set(draftId, (sessionTries.get(draftId) ?? 0) + 1);
      awaitingServer.set(draftId, Date.now());
      rereadLater(userId);
      break;
    default:
      // Demande partie, pas de réponse à temps : l'analyse a pu aboutir — ou se
      // poursuit — côté serveur. On ne la redemande pas (elle serait payée deux
      // fois) tant que le brouillon n'a pas été relu après le délai du serveur.
      sessionTries.set(draftId, (sessionTries.get(draftId) ?? 0) + 1);
      awaitingServer.set(draftId, startedAt);
      pauseAnalysis(NETWORK_PAUSE_MS);
      rereadLater(userId);
      break;
  }
}

/** Lance les analyses qui manquent, deux à la fois, tant que rien ne s'y oppose. */
function pumpAnalysis(): void {
  const userId = state.userId;
  if (!userId || sessionUser !== userId) return;
  if (Date.now() < pausedUntil) return;

  while (inAnalysis.size < ANALYSIS_CONCURRENCY) {
    const waiting = state.drafts.filter((d) => needsAnalysis(d) && !inAnalysis.has(d.id));
    const ready = waiting.filter((d) => !awaitsServerResult(d));
    // Des demandes sont peut-être encore en cours sur le serveur : on relira avant d'y revenir.
    if (waiting.length > ready.length) rereadLater(userId);
    // Les photos jamais analysées d'abord ; celles dont un essai a échoué ensuite :
    // une photo difficile ne retarde pas tout le lot, et son nouvel essai vient plus tard.
    const next = ready.find((d) => d.ai_status === 'none') ?? ready[0];
    if (!next) return;
    void analyzeOne(userId, next.id).then(pumpAnalysis, pumpAnalysis);
  }
}

/** Retour sur un écran des brouillons : les demandes restées sans réponse ont droit à de nouveaux essais. */
function renewSessionTries(): void {
  sessionTries.clear();
}

/** Redemande l'IA maintenant (bouton « Réessayer »), y compris après une indisponibilité. */
function resumeAnalysis(draftId?: string): void {
  pausedUntil = 0;
  consecutiveFailures = 0;
  if (resumeTimer) {
    clearTimeout(resumeTimer);
    resumeTimer = null;
  }
  if (state.ai === 'unavailable' || state.ai === 'quota') setState({ ai: null });
  if (draftId) sessionTries.delete(draftId);
  else sessionTries.clear();

  const userId = state.userId;
  if (!userId || sessionUser !== userId) return;
  if (draftId && !inAnalysis.has(draftId)) {
    const draft = state.drafts.find((d) => d.id === draftId);
    if (draft && awaitsServerResult(draft)) {
      // Une analyse de cette photo court peut-être encore : on relit, on ne la paie pas deux fois.
      void refreshFromNetwork(userId, true);
      return;
    }
    // Demande explicite pour une photo : au-delà des essais automatiques (le serveur plafonne).
    void analyzeOne(userId, draftId).then(pumpAnalysis, pumpAnalysis);
    return;
  }
  pumpAnalysis();
}

// ─── Actions ──────────────────────────────────────────────────────────────────

export type DraftRemoval = { ok: true } | { ok: false; reason: DraftFailure };

async function rejectDraft(userId: string, draft: LurePhotoDraft): Promise<DraftRemoval> {
  const result = await rejectLureDraft(draft.id);
  // « Introuvable » = déjà rejetée ou publiée ailleurs : elle n'a plus sa place ici.
  if (!result.ok && result.reason !== 'not_found') return { ok: false, reason: result.reason };
  setDrafts(userId, (list) => list.filter((d) => d.id !== draft.id));
  return { ok: true };
}

async function publishDraft(
  userId: string,
  hasSession: boolean,
  draft: LurePhotoDraft,
  lureDraft: LureDraft,
  options: { linkLureId?: string | null },
): Promise<LureOutcome> {
  const outcome = await publishLurePhotoDraft(userId, hasSession, draft, lureDraft, options);
  // « draft_gone » : déjà publiée ou écartée ailleurs — elle n'a plus sa place ici.
  // (« not_found » concerne le leurre à relier : la photo, elle, reste à vérifier.)
  if (outcome.ok || outcome.reason === 'draft_gone') {
    setDrafts(userId, (list) => list.filter((d) => d.id !== draft.id));
  }
  return outcome;
}

/** Fiche existante choisie pour cette photo : le leurre publié reprend l'identité de la fiche. */
function draftFromCatalog(catalog: CatalogLure): LureDraft {
  return {
    name: catalog.display_name,
    brand: catalog.brand,
    model: catalog.model,
    size: catalog.size_label,
    color: catalog.color_name,
    category: catalog.category,
    depthMinM: catalog.depth_min_m,
    depthMaxM: catalog.depth_max_m,
    speedMinKmh: catalog.speed_min_kmh,
    speedMaxKmh: catalog.speed_max_kmh,
    targetSpecies: catalog.target_species,
    usageNotes: catalog.usage_notes,
    notes: null,
    localPhotoUri: undefined,
  };
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

const NO_SESSION_OUTCOME: LureOutcome = { ok: false, reason: 'no_session' };

export function useLureDrafts() {
  const { user, cachedUserId } = useAuth();
  const sessionUserId = user?.id ?? null;
  const userId = sessionUserId ?? cachedUserId ?? null;

  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    let cancelled = false;
    sessionUser = sessionUserId;
    (async () => {
      await activateUser(userId);
      if (cancelled || !sessionUserId) return;
      void runIntake(sessionUserId);
      void refreshFromNetwork(sessionUserId, false);
    })();
    return () => {
      cancelled = true;
    };
  }, [userId, sessionUserId]);

  // Retour sur un écran qui montre les brouillons : envoi de ce qui attend,
  // relecture (limitée en fréquence) et reprise des analyses.
  useFocusEffect(
    useCallback(() => {
      if (!sessionUserId) return;
      renewSessionTries();
      void runIntake(sessionUserId);
      void refreshFromNetwork(sessionUserId, false).then(pumpAnalysis);
    }, [sessionUserId]),
  );

  const current = snapshot.userId === userId;
  const drafts = current ? snapshot.drafts : NO_DRAFTS;
  const intake = current ? snapshot.intake : NO_INTAKE;
  const hasSession = !!sessionUserId;

  const refresh = useCallback(
    async (force = true): Promise<void> => {
      if (!sessionUserId) return;
      void runIntake(sessionUserId);
      await refreshFromNetwork(sessionUserId, force);
    },
    [sessionUserId],
  );

  const addPhotos = useCallback(
    async (
      photos: PickedPhoto[],
      onProgress?: (done: number, total: number) => void,
    ): Promise<{ added: number; failed: number }> => {
      if (!userId) return { added: 0, failed: photos.length };
      const result = await addPhotosToLureIntake(userId, photos, onProgress);
      if (sessionUserId) void runIntake(sessionUserId);
      return result;
    },
    [userId, sessionUserId],
  );

  const reject = useCallback(
    (draft: LurePhotoDraft): Promise<DraftRemoval> =>
      sessionUserId ? rejectDraft(sessionUserId, draft) : Promise.resolve({ ok: false, reason: 'no_session' }),
    [sessionUserId],
  );

  const publish = useCallback(
    (draft: LurePhotoDraft, lureDraft: LureDraft, options: { linkLureId?: string | null } = {}): Promise<LureOutcome> =>
      sessionUserId
        ? publishDraft(sessionUserId, hasSession, draft, lureDraft, options)
        : Promise.resolve(NO_SESSION_OUTCOME),
    [sessionUserId, hasSession],
  );

  const publishToExisting = useCallback(
    (draft: LurePhotoDraft, catalog: CatalogLure): Promise<LureOutcome> =>
      sessionUserId
        ? publishDraft(sessionUserId, hasSession, draft, draftFromCatalog(catalog), {})
        : Promise.resolve(NO_SESSION_OUTCOME),
    [sessionUserId, hasSession],
  );

  const retryAnalysis = useCallback((draft?: LurePhotoDraft): void => resumeAnalysis(draft?.id), []);

  const removePhoto = useCallback((item: IntakeItem): Promise<void> => removeLureIntakeItem(item.id), []);

  const retryPhoto = useCallback(
    async (item: IntakeItem): Promise<void> => {
      await retryLureIntakeItem(item.id);
      if (sessionUserId) void runIntake(sessionUserId);
    },
    [sessionUserId],
  );

  return {
    /** Photos sur le serveur, à vérifier (les plus anciennes d'abord). */
    drafts,
    /** Photos choisies qui attendent leur envoi. */
    intake,
    /** Vrai tant que les données locales n'ont pas été lues. */
    loading: userId != null && !(current && snapshot.loaded),
    refreshing: current && snapshot.refreshing,
    userId,
    /** Vrai dès que l'utilisateur est connu de l'appareil : choisir des photos est possible, même sans réseau. */
    canImport: !!userId,
    /** Vrai s'il y a une session : envoi, proposition de l'IA, publication. */
    canSend: hasSession,
    /** false = le script SQL de la Phase 2 n'a pas été exécuté ; null = pas encore su. */
    available: current ? snapshot.available : null,
    ai: current ? snapshot.ai : null,
    analyzingIds: current ? snapshot.analyzing : NO_IDS,
    intakeStopped: current ? snapshot.intakeStopped : null,
    refresh,
    addPhotos,
    reject,
    publish,
    /** Cette photo est celle d'une fiche déjà au catalogue : le leurre rejoint ma boîte, la photo sert de référence. */
    publishToExisting,
    retryAnalysis,
    removePhoto,
    retryPhoto,
  };
}

export type LureDrafts = ReturnType<typeof useLureDrafts>;

/** Tests seulement : remet le magasin à zéro. */
export function resetLureDraftsForTests(): void {
  resetAnalysis();
  state = INITIAL_STATE;
  sessionUser = null;
  lastFetchAt = 0;
  inFlight = null;
  mutationSeq = 0;
}
