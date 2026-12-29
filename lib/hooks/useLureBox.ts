import { useFocusEffect } from '@react-navigation/native';
import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { useAuth } from '@/contexts/AuthContext';
import {
  addCatalogLureToBox,
  fetchIsAdmin,
  publicLureMediaUrl,
  publishLure,
  publishLureFromDraft,
  setCatalogLurePhoto,
  storagePathFromPublicUrl,
  updateCatalogLure,
  type CatalogLureFields,
} from '@/lib/lureCatalog';
import {
  cleanOrNull,
  cleanText,
  composeLureName,
  normalizeLureText,
  type CatalogLure,
  type LureDraft,
  type Translate,
} from '@/lib/lureSpecs';
import {
  createPrivateLure,
  deleteUserLure,
  fetchUserLures,
  getCachedLures,
  mergePendingLures,
  newPendingLure,
  setCachedLures,
  sortLures,
  subscribeLureCache,
  syncPendingLures,
  updateUserLure,
  type PrivateLureFields,
  type UserLure,
} from '@/lib/lureStorage';
import { prepareLurePhoto } from '@/lib/lurePhoto';
import { isOnline } from '@/lib/net';
import { isLocalLurePhoto, uploadLureMedia } from '@/lib/uploadLureMedia';
import { generateUuid } from '@/lib/uuid';

// ─── useLureBox — ma boîte à leurres, une seule liste pour toute l'app ────────
//
// Avant, chaque écran (formulaire de prise, voyage, détail, réglages…) chargeait
// et modifiait sa propre copie de la liste. Ici la liste vit dans UN magasin au
// niveau du module : tous les écrans la lisent par ce hook et voient tout de
// suite un leurre créé ailleurs.
//
// Règles de chargement :
//   1. le cache local d'abord (instantané, fonctionne hors-ligne) ;
//   2. puis Supabase, seulement avec une vraie session ;
//   3. un échec réseau ne remplace JAMAIS la liste (fetchUserLures retourne null).
//
// Règles d'écriture :
//   • CRÉER marche toujours. Sans réseau, sans session ou sans réponse du serveur,
//     le leurre est gardé sur l'appareil (`pending`, leurre privé) : il est
//     utilisable tout de suite dans une prise et sera envoyé plus tard. Sa fiche
//     du catalogue se publie ensuite, en ligne (« Publier »).
//   • La PHOTO est envoyée APRÈS la création, sans bloquer l'écran : sur l'eau,
//     le leurre doit être disponible immédiatement.
//   • Modifier / retirer un leurre déjà sur le serveur, ajouter depuis le
//     catalogue et publier demandent une connexion.

// ─── Magasin ──────────────────────────────────────────────────────────────────

type BoxState = {
  userId: string | null;
  lures: UserLure[];
  /** Le cache local a été lu pour cet utilisateur. */
  loaded: boolean;
  refreshing: boolean;
  isAdmin: boolean;
  /** false = le script SQL du catalogue n'a pas été exécuté · null = pas encore su. */
  catalogAvailable: boolean | null;
};

const EMPTY_LURES: UserLure[] = [];

const INITIAL_STATE: BoxState = {
  userId: null,
  lures: EMPTY_LURES,
  loaded: false,
  refreshing: false,
  isAdmin: false,
  catalogAvailable: null,
};

let state: BoxState = INITIAL_STATE;
const listeners = new Set<() => void>();

function setState(patch: Partial<BoxState>): void {
  state = { ...state, ...patch };
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const getSnapshot = (): BoxState => state;

// ─── Chargement ───────────────────────────────────────────────────────────────

/** Une lecture réseau plus récente que ceci n'est pas refaite (sauf demande explicite). */
const FRESH_MS = 15000;

let lastFetchAt = 0;
let inFlight: Promise<void> | null = null;
let inFlightUserId: string | null = null;
let adminCheckedFor: string | null = null;
/** Augmente à chaque écriture locale : une lecture réseau lancée avant est périmée. */
let mutationSeq = 0;
/** Dernier utilisateur vu avec une VRAIE session (peut lire et écrire sur le serveur). */
let storeSessionUserId: string | null = null;
/** Vrai pendant que le magasin envoie lui-même les leurres en attente (voir le cache). */
let syncingPendingHere = false;

/** Bascule le magasin sur un utilisateur et lit son cache local. */
async function activateUser(userId: string | null): Promise<void> {
  if (state.userId === userId) return;
  lastFetchAt = 0;
  adminCheckedFor = null;
  setState({ ...INITIAL_STATE, userId });
  if (!userId) return;

  const cached = await getCachedLures(userId);
  // Entre-temps : l'utilisateur a pu changer, ou le réseau a déjà répondu.
  if (state.userId !== userId || state.loaded) return;
  setState({ lures: sortLures(cached), loaded: true });
}

/** Lit la boîte dans Supabase. À n'appeler qu'avec une vraie session. */
function refreshFromNetwork(userId: string, force: boolean): Promise<void> {
  if (inFlight && inFlightUserId === userId) return inFlight;
  if (!force && Date.now() - lastFetchAt < FRESH_MS) return Promise.resolve();

  inFlightUserId = userId;
  inFlight = (async () => {
    let stale = false;
    if (state.userId === userId) setState({ refreshing: true });
    try {
      // Leurres créés hors-ligne : les envoyer d'abord, pour que la liste lue
      // ensuite les contienne. (Sans effet s'il n'y en a aucun.)
      syncingPendingHere = true;
      try {
        await syncPendingLures(userId);
      } catch {
        /* on réessaiera au prochain passage */
      } finally {
        syncingPendingHere = false;
      }

      const seqAtStart = mutationSeq;
      const fetched = await fetchUserLures(userId);
      if (!fetched) return; // hors-ligne ou erreur : on garde ce qu'on a
      if (seqAtStart !== mutationSeq) {
        // Un leurre a été créé/modifié pendant la lecture : ce résultat est périmé.
        stale = true;
        return;
      }
      // Les leurres encore « en attente » n'existent que sur l'appareil : on les garde.
      const local = state.userId === userId ? state.lures : await getCachedLures(userId);
      const lures = mergePendingLures(fetched.lures, local);
      lastFetchAt = Date.now();
      await setCachedLures(userId, lures);
      if (state.userId === userId) {
        setState({ lures, loaded: true, catalogAvailable: fetched.catalogAvailable });
      }
    } finally {
      inFlight = null;
      inFlightUserId = null;
      if (state.userId === userId) setState({ refreshing: false });
      if (stale) void refreshFromNetwork(userId, true);
    }
  })();
  return inFlight;
}

/**
 * Relit la boîte de l'utilisateur connecté, sans passer par un écran.
 * Appelé par SyncManager (app/_layout.tsx) quand une session devient disponible.
 */
export function refreshLureBox(userId: string): void {
  void (async () => {
    await activateUser(userId);
    await refreshFromNetwork(userId, true);
  })();
}

// Des leurres en attente viennent d'être envoyés (par le moteur de synchronisation
// ou par ce magasin) : ils ne sont plus « en attente » ici non plus.
subscribeLureCache((userId) => {
  void (async () => {
    if (state.userId !== userId) return;
    const cached = await getCachedLures(userId);
    if (state.userId !== userId) return;
    const sent = new Set(cached.filter((l) => !l.pending).map((l) => l.id));
    if (state.lures.some((l) => l.pending && sent.has(l.id))) {
      const lures = state.lures.map((l) => (l.pending && sent.has(l.id) ? { ...l, pending: undefined } : l));
      setState({ lures });
      // La liste en mémoire fait foi : on la réinscrit entière dans le cache.
      void setCachedLures(userId, lures);
    }
    // Envoi fait par le moteur : relire le serveur (date de création, autres appareils).
    if (!syncingPendingHere && storeSessionUserId === userId) void refreshFromNetwork(userId, true);
  })();
});

async function checkAdmin(userId: string): Promise<void> {
  if (adminCheckedFor === userId) return;
  adminCheckedFor = userId;
  const isAdmin = await fetchIsAdmin();
  if (state.userId === userId) setState({ isAdmin });
}

/** Applique une modification locale (liste + cache) après une écriture réussie. */
function applyLocal(userId: string, update: (lures: UserLure[]) => UserLure[]): void {
  mutationSeq += 1;
  if (state.userId !== userId) return;
  const lures = sortLures(update(state.lures));
  setState({ lures, loaded: true });
  void setCachedLures(userId, lures);
}

const upsert = (lures: UserLure[], lure: UserLure): UserLure[] =>
  lures.some((l) => l.id === lure.id)
    ? lures.map((l) => (l.id === lure.id ? lure : l))
    : [...lures, lure];

/** Remplace un leurre par un autre (ex. un leurre en attente par sa version publiée). */
const replaceLure = (lures: UserLure[], removedId: string | null, lure: UserLure): UserLure[] =>
  upsert(removedId && removedId !== lure.id ? lures.filter((l) => l.id !== removedId) : lures, lure);

const currentLures = (userId: string): UserLure[] => (state.userId === userId ? state.lures : EMPTY_LURES);

// ─── Résultats des écritures ──────────────────────────────────────────────────

export type LureFailure =
  | 'offline' // pas de réseau
  | 'network' // connecté, mais le serveur n'a pas répondu (signal faible)
  | 'no_session' // pas (ou plus) de session
  | 'unavailable' // le catalogue n'est pas installé côté serveur
  | 'duplicate' // une autre fiche active porte déjà ce nom
  | 'already_in_box' // cette fiche est déjà dans ma boîte
  | 'not_allowed' // je ne suis ni le créateur ni un administrateur
  | 'not_found' // la fiche (ou le leurre à relier) n'existe plus
  | 'draft_gone' // la photo importée a déjà été publiée ou écartée
  | 'invalid' // valeurs refusées par la base
  | 'error';

export type LureOutcome =
  | {
      ok: true;
      lure: UserLure;
      /** La fiche existait déjà au catalogue : elle a été réutilisée telle quelle. */
      wasExisting?: boolean;
      /** Le leurre était déjà dans ma boîte. */
      boxExisting?: boolean;
      /** Un de mes leurres privés du même nom a été relié à la fiche. */
      linkedExisting?: boolean;
      /** Catalogue non installé : le leurre a été enregistré comme leurre privé. */
      savedPrivately?: boolean;
      /** Pas de réseau / de réponse : le leurre est gardé sur l'appareil et sera envoyé plus tard. */
      pendingLocal?: boolean;
      /** `pendingLocal` : une fiche (ou une photo) avait été saisie et n'a pas pu être publiée. */
      cardNotPublished?: boolean;
    }
  | { ok: false; reason: LureFailure };

export type LureRemoval = { ok: true } | { ok: false; reason: LureFailure };

/** Texte à afficher après une écriture (null = rien à signaler). */
export function lureOutcomeNotice(
  outcome: LureOutcome | LureRemoval,
  t: Translate,
): { title: string; body: string } | null {
  if (!outcome.ok) {
    return { title: t(`lureBox.fail.${outcome.reason}.title`), body: t(`lureBox.fail.${outcome.reason}.body`) };
  }
  if (!('lure' in outcome)) return null;
  if (outcome.boxExisting) {
    return { title: t('lureBox.boxExistingTitle'), body: t('lureBox.boxExistingBody', { name: outcome.lure.name }) };
  }
  if (outcome.pendingLocal) {
    return {
      title: t('lureBox.pendingTitle'),
      body: t(outcome.cardNotPublished ? 'lureBox.pendingBodyCard' : 'lureBox.pendingBody', {
        name: outcome.lure.name,
      }),
    };
  }
  if (outcome.savedPrivately) {
    return { title: t('lureBox.savedPrivatelyTitle'), body: t('lureBox.savedPrivatelyBody') };
  }
  if (outcome.wasExisting) {
    return { title: t('lureBox.wasExistingTitle'), body: t('lureBox.wasExistingBody') };
  }
  if (outcome.linkedExisting) {
    return { title: t('lureBox.linkedTitle'), body: t('lureBox.linkedBody', { name: outcome.lure.name }) };
  }
  return null;
}

// ─── Photo : envoyée après l'enregistrement, sans bloquer l'écran ─────────────

type PhotoFailureHandler = (lure: UserLure) => void;
let photoFailureHandler: PhotoFailureHandler | null = null;

/**
 * Qui prévenir quand la photo d'un leurre n'a pas pu être envoyée. L'envoi se
 * fait en arrière-plan, après la fermeture du formulaire : le message est donc
 * affiché par un composant toujours monté (SyncManager, app/_layout.tsx).
 */
export function setLurePhotoFailureHandler(handler: PhotoFailureHandler | null): void {
  photoFailureHandler = handler;
}

/**
 * Envoie la photo d'un leurre DÉJÀ enregistré et l'y attache.
 *   • leurre sur le serveur : la photo y est inscrite (sinon elle disparaîtrait
 *     au rafraîchissement suivant), puis dans la liste locale ;
 *   • leurre encore « en attente » : la photo est gardée avec lui et part au
 *     moment de son envoi ;
 *   • `catalogLureId` : fiche que je gère — ma photo devient sa photo de référence.
 * Retourne false si la photo n'a pas pu être enregistrée (rien n'est alors modifié).
 */
async function attachPhoto(
  userId: string,
  lureId: string,
  localUri: string,
  catalogLureId: string | null,
): Promise<boolean> {
  try {
    if (!(await isOnline())) return false;
    // Photo réduite et réenregistrée avant l'envoi : plus légère, et sans les
    // données de l'appareil (position GPS) — le bucket est public par adresse.
    // Si la préparation échoue, RIEN n'est envoyé : le fichier du sélecteur porte
    // ces données. Le leurre reste sans photo et l'utilisateur est prévenu.
    const prepared = await prepareLurePhoto(localUri);
    const { storagePath } = await uploadLureMedia(prepared.uri, userId);
    const photoUrl = publicLureMediaUrl(storagePath);

    const current = currentLures(userId).find((l) => l.id === lureId);
    if (!current) return true; // leurre retiré entre-temps : plus rien à faire

    if (!current.pending) {
      const saved = await updateUserLure(lureId, { photo_url: photoUrl });
      if (!saved.ok) return false;
    }

    // La fiche : au mieux. Si cela échoue, MA photo est tout de même enregistrée.
    let catalog: CatalogLure | null | undefined;
    if (catalogLureId) {
      const updated = await setCatalogLurePhoto(catalogLureId, storagePath);
      if (updated.ok) catalog = updated.catalog;
    }

    applyLocal(userId, (list) =>
      list.map((l) =>
        l.id === lureId
          ? { ...l, photo_url: photoUrl, ...(catalog !== undefined ? { catalog } : {}) }
          : l,
      ),
    );
    return true;
  } catch (e) {
    console.warn('[Lures] envoi de la photo impossible:', e);
    return false;
  }
}

function attachPhotoInBackground(
  userId: string,
  lureId: string,
  localUri: string,
  catalogLureId: string | null,
): void {
  void attachPhoto(userId, lureId, localUri, catalogLureId).then((ok) => {
    if (ok) return;
    const lure = currentLures(userId).find((l) => l.id === lureId);
    if (lure) photoFailureHandler?.(lure);
  });
}

// ─── Écritures ────────────────────────────────────────────────────────────────

function catalogFieldsFromDraft(draft: LureDraft): CatalogLureFields {
  return {
    brand: cleanOrNull(draft.brand),
    model: cleanText(draft.model),
    size_label: cleanOrNull(draft.size),
    color_name: cleanOrNull(draft.color),
    category: draft.category || null,
    depth_min_m: draft.depthMinM,
    depth_max_m: draft.depthMaxM,
    speed_min_kmh: draft.speedMinKmh,
    speed_max_kmh: draft.speedMaxKmh,
    target_species: draft.targetSpecies,
    usage_notes: cleanOrNull(draft.usageNotes),
  };
}

function canEditCatalogFor(userId: string | null, catalog: CatalogLure | null | undefined): boolean {
  if (!userId || !catalog) return false;
  return catalog.created_by === userId || (state.userId === userId && state.isAdmin);
}

/** Le serveur n'a pas pu être joint : l'opération peut être refaite plus tard. */
const isUnreachable = (reason: string): boolean =>
  reason === 'offline' || reason === 'network' || reason === 'no_session';

/**
 * Crée un leurre.
 *   • En ligne : la fiche va au catalogue commun (ou la fiche identique déjà
 *     présente est réutilisée) et le leurre est ajouté à ma boîte.
 *   • Sans réseau, sans session ou sans réponse : le leurre est gardé sur
 *     l'appareil (leurre privé « en attente ») — jamais d'échec pour cette raison.
 */
async function createLure(userId: string, hasSession: boolean, draft: LureDraft): Promise<LureOutcome> {
  const name = cleanText(draft.name);
  const notes = cleanOrNull(draft.notes);
  const localPhoto = isLocalLurePhoto(draft.localPhotoUri) ? draft.localPhotoUri : null;

  // Le formulaire a-t-il saisi une fiche (marque, modèle, caractéristiques) ? Sans
  // modèle, c'est l'ancien formulaire : un leurre privé est exactement ce qui est demandé.
  const hasCatalogInput = cleanText(draft.model) !== '';

  const privateFields: PrivateLureFields = {
    name: name || composeLureName(draft.brand, draft.model, draft.size, draft.color),
    size: cleanOrNull(draft.size),
    color: cleanOrNull(draft.color),
    notes,
    photo_url: null,
  };
  if (privateFields.name === '') return { ok: false, reason: 'invalid' };

  const wanted = normalizeLureText(privateFields.name);
  const sameName = (l: UserLure): boolean => wanted !== '' && normalizeLureText(l.name) === wanted;

  /**
   * Le leurre existe tout de suite sur l'appareil ; il sera envoyé plus tard.
   * `tryPhoto` : un réseau est présent (c'est le serveur qui n'a pas répondu) —
   * on tente tout de même d'envoyer la photo, qui restera attachée au leurre.
   */
  const saveOnDevice = (options: { id?: string; tryPhoto?: boolean } = {}): LureOutcome => {
    // Déjà un leurre de ce nom dans ma boîte : c'est lui qu'on utilise.
    const existing = currentLures(userId).find(sameName);
    if (existing) return { ok: true, lure: existing, boxExisting: true };
    const lure = newPendingLure(userId, privateFields, options.id);
    applyLocal(userId, (list) => upsert(list, lure));
    const photoAttempted = !!localPhoto && !!options.tryPhoto;
    if (localPhoto && photoAttempted) attachPhotoInBackground(userId, lure.id, localPhoto, null);
    return {
      ok: true,
      lure,
      pendingLocal: true,
      cardNotPublished: hasCatalogInput || (!!localPhoto && !photoAttempted),
    };
  };

  if (!hasSession || !(await isOnline())) return saveOnDevice();

  // Repli : le catalogue n'est pas installé côté serveur → leurre privé, comme avant.
  // `savedPrivately` n'est signalé que si une fiche saisie n'a pas pu être publiée.
  const savePrivately = async (): Promise<LureOutcome> => {
    const id = generateUuid();
    const created = await createPrivateLure(userId, privateFields, id);
    if (!created.ok) {
      // Même identifiant : si le serveur l'a tout de même reçu, le renvoi ne crée pas de doublon.
      return created.transient ? saveOnDevice({ id, tryPhoto: true }) : { ok: false, reason: 'error' };
    }
    applyLocal(userId, (list) => upsert(list, created.lure));
    if (localPhoto) attachPhotoInBackground(userId, created.lure.id, localPhoto, null);
    return { ok: true, lure: created.lure, savedPrivately: hasCatalogInput };
  };

  const catalogKnownMissing = state.userId === userId && state.catalogAvailable === false;
  if (catalogKnownMissing || !hasCatalogInput) return savePrivately();

  // J'ai déjà un leurre PRIVÉ portant ce nom ?
  //   • sur le serveur : on le relie à la fiche plutôt que de créer un second leurre ;
  //   • encore en attente sur l'appareil : le leurre publié le remplace.
  const privateTwins = currentLures(userId).filter((l) => !l.catalog_lure_id && sameName(l));
  const twin = privateTwins.find((l) => !l.pending);
  const pendingTwin = twin ? undefined : privateTwins.find((l) => l.pending);

  const result = await publishLure({
    ...catalogFieldsFromDraft(draft),
    label: name || null,
    ...(twin ? { user_lure_id: twin.id } : {}),
    ...(pendingTwin?.photo_url
      ? {
          photo_url: pendingTwin.photo_url,
          photo_path: storagePathFromPublicUrl(pendingTwin.photo_url, userId),
        }
      : {}),
    // Avec un leurre existant, on ne touche à ses notes que si on en a saisi.
    ...(!twin || notes != null ? { notes: notes ?? pendingTwin?.notes ?? null } : {}),
  });

  if (!result.ok) {
    if (result.reason === 'unavailable') {
      if (state.userId === userId) setState({ catalogAvailable: false });
      return savePrivately();
    }
    if (isUnreachable(result.reason)) return saveOnDevice({ tryPhoto: result.reason === 'network' });
    return { ok: false, reason: result.reason };
  }

  if (state.userId === userId && state.catalogAvailable !== true) setState({ catalogAvailable: true });
  applyLocal(userId, (list) => replaceLure(list, pendingTwin?.id ?? null, result.lure));
  if (localPhoto) {
    // Fiche créée à l'instant par moi : ma photo devient sa photo de référence.
    const mine = !result.wasExisting && canEditCatalogFor(userId, result.lure.catalog);
    attachPhotoInBackground(userId, result.lure.id, localPhoto, mine ? (result.lure.catalog_lure_id ?? null) : null);
  }
  return {
    ok: true,
    lure: result.lure,
    wasExisting: result.wasExisting,
    boxExisting: result.boxExisting,
    linkedExisting: !!twin,
  };
}

/**
 * Enregistre les modifications d'un leurre de ma boîte. Selon le leurre :
 *   • en attente (sur l'appareil)   → modifié sur place ; « Publier » le remplace par sa version publiée ;
 *   • privé                         → nom, grosseur, couleur, notes, photo ;
 *   • privé + `publish`             → en plus, sa fiche est créée au catalogue (le nom est conservé) ;
 *   • lié à une fiche que je gère   → la fiche (visible par tous) ET ma partie privée ;
 *   • lié à la fiche d'un autre     → seulement ma partie privée (nom, notes, photo).
 */
async function saveLure(
  userId: string,
  hasSession: boolean,
  lure: UserLure,
  draft: LureDraft,
  options: { publish?: boolean } = {},
): Promise<LureOutcome> {
  const name = cleanText(draft.name) || lure.name;
  const notes = cleanOrNull(draft.notes);
  const localPhoto = isLocalLurePhoto(draft.localPhotoUri) ? draft.localPhotoUri : null;
  // null = photo retirée. Une NOUVELLE photo est envoyée après l'enregistrement.
  const photoUrl = draft.localPhotoUri === null ? null : lure.photo_url;
  const online = await isOnline();

  // ── Leurre qui n'existe encore que sur l'appareil ──
  if (lure.pending) {
    if (options.publish) {
      if (!hasSession) return { ok: false, reason: 'no_session' };
      if (!online) return { ok: false, reason: 'offline' };
      const published = await publishLure({
        ...catalogFieldsFromDraft(draft),
        label: name,
        notes,
        photo_url: photoUrl,
        photo_path: localPhoto ? null : storagePathFromPublicUrl(photoUrl, userId),
      });
      if (!published.ok) {
        if (published.reason === 'unavailable' && state.userId === userId) setState({ catalogAvailable: false });
        return { ok: false, reason: published.reason };
      }
      applyLocal(userId, (list) => replaceLure(list, lure.id, published.lure));
      if (localPhoto) {
        const mine = !published.wasExisting && canEditCatalogFor(userId, published.lure.catalog);
        attachPhotoInBackground(
          userId,
          published.lure.id,
          localPhoto,
          mine ? (published.lure.catalog_lure_id ?? null) : null,
        );
      }
      return { ok: true, lure: published.lure, wasExisting: published.wasExisting, boxExisting: published.boxExisting };
    }
    const next: UserLure = {
      ...lure,
      name,
      size: cleanOrNull(draft.size),
      color: cleanOrNull(draft.color),
      notes,
      photo_url: photoUrl,
    };
    applyLocal(userId, (list) => upsert(list, next));
    if (localPhoto) attachPhotoInBackground(userId, lure.id, localPhoto, null);
    return { ok: true, lure: next };
  }

  // ── Leurre déjà sur le serveur : demande une session et le réseau ──
  if (!hasSession) return { ok: false, reason: 'no_session' };
  if (!online) return { ok: false, reason: 'offline' };

  let catalog = lure.catalog ?? null;
  let catalogLureId = lure.catalog_lure_id ?? null;
  let size = lure.size;
  let color = lure.color;
  let wasExisting: boolean | undefined;
  /** Fiche dont ma nouvelle photo devient la photo de référence. */
  let photoCardId: string | null = null;

  if (catalogLureId && canEditCatalogFor(userId, catalog)) {
    // Fiche que je gère : la modification est visible par tous.
    const updated = await updateCatalogLure(catalogLureId, {
      ...catalogFieldsFromDraft(draft),
      ...(draft.localPhotoUri === null ? { photo_path: null } : {}),
    });
    if (!updated.ok) return { ok: false, reason: updated.reason };
    catalog = updated.catalog;
    size = catalog.size_label;
    color = catalog.color_name;
    photoCardId = catalogLureId;
  } else if (!catalogLureId && options.publish) {
    // Leurre privé que je publie : sa photo actuelle devient celle de la fiche.
    const published = await publishLure({
      ...catalogFieldsFromDraft(draft),
      photo_path: localPhoto ? null : storagePathFromPublicUrl(photoUrl, userId),
      user_lure_id: lure.id,
    });
    if (!published.ok) {
      if (published.reason === 'unavailable' && state.userId === userId) {
        setState({ catalogAvailable: false });
      }
      return { ok: false, reason: published.reason };
    }
    catalog = published.lure.catalog ?? null;
    catalogLureId = published.lure.catalog_lure_id ?? null;
    size = published.lure.size;
    color = published.lure.color;
    wasExisting = published.wasExisting;
    if (!published.wasExisting && canEditCatalogFor(userId, catalog)) photoCardId = catalogLureId;
  } else if (!catalogLureId) {
    // Leurre privé : la grosseur et la couleur m'appartiennent.
    size = cleanOrNull(draft.size);
    color = cleanOrNull(draft.color);
  }

  const next: UserLure = {
    ...lure,
    name,
    size,
    color,
    notes,
    photo_url: photoUrl,
    catalog_lure_id: catalogLureId,
    catalog,
  };

  const saved = await updateUserLure(lure.id, { name, size, color, notes, photo_url: photoUrl });
  if (!saved.ok) {
    // La fiche a peut-être déjà été modifiée ou publiée : on relit l'état réel.
    mutationSeq += 1;
    void refreshFromNetwork(userId, true);
    return { ok: false, reason: saved.reason };
  }

  applyLocal(userId, (list) => upsert(list, next));
  if (localPhoto) attachPhotoInBackground(userId, lure.id, localPhoto, photoCardId);
  return { ok: true, lure: next, wasExisting };
}

/** Retire un leurre de ma boîte. La fiche du catalogue, elle, reste en place. */
async function removeLure(userId: string, hasSession: boolean, lure: UserLure): Promise<LureRemoval> {
  // Un leurre encore « en attente » n'existe que sur l'appareil : pas besoin du serveur.
  if (!lure.pending) {
    if (!hasSession) return { ok: false, reason: 'no_session' };
    const result = await deleteUserLure(lure.id);
    if (!result.ok) return result;
  }
  applyLocal(userId, (list) => list.filter((l) => l.id !== lure.id));
  return { ok: true };
}

/** Ajoute une fiche du catalogue à ma boîte. */
async function addFromCatalog(userId: string, catalogLureId: string): Promise<LureOutcome> {
  const result = await addCatalogLureToBox(catalogLureId);
  if (!result.ok) {
    if (result.reason === 'unavailable' && state.userId === userId) setState({ catalogAvailable: false });
    return { ok: false, reason: result.reason };
  }
  applyLocal(userId, (list) => upsert(list, result.lure));
  return {
    ok: true,
    lure: result.lure,
    boxExisting: result.boxExisting,
    linkedExisting: result.linkedExisting,
  };
}

/**
 * Publie le leurre d'une PHOTO IMPORTÉE (brouillon — voir lib/lureDrafts.ts) et
 * l'ajoute à ma boîte. Demande une session et le réseau : la fiche et sa photo
 * vont au catalogue commun.
 *   • `linkLureId` : un de mes leurres privés à associer à cette fiche — son nom
 *     est conservé, les prises déjà enregistrées lui restent donc attachées ;
 *   • sans choix explicite, un leurre privé qui porte déjà ce nom est relié de même.
 * Appelé par le magasin des brouillons (lib/hooks/useLureDrafts.ts).
 */
export async function publishLurePhotoDraft(
  userId: string,
  hasSession: boolean,
  image: { id: string; storage_path: string },
  draft: LureDraft,
  options: { linkLureId?: string | null } = {},
): Promise<LureOutcome> {
  if (!hasSession) return { ok: false, reason: 'no_session' };
  if (!(await isOnline())) return { ok: false, reason: 'offline' };

  const name = cleanText(draft.name);
  const notes = cleanOrNull(draft.notes);
  const wanted = normalizeLureText(name);
  const privates = currentLures(userId).filter((l) => !l.catalog_lure_id);
  const chosen =
    (options.linkLureId ? privates.find((l) => l.id === options.linkLureId) : undefined) ??
    (wanted !== '' ? privates.find((l) => normalizeLureText(l.name) === wanted) : undefined);
  // Un leurre encore « en attente » n'existe que sur l'appareil : il ne peut pas
  // être relié côté serveur — le leurre publié le remplace dans la liste.
  const linked = chosen && !chosen.pending ? chosen : undefined;
  const replaced = chosen?.pending ? chosen : undefined;

  const result = await publishLureFromDraft(image.id, {
    ...catalogFieldsFromDraft(draft),
    label: replaced?.name ?? (name || null),
    photo_url: publicLureMediaUrl(image.storage_path),
    ...(linked ? { user_lure_id: linked.id } : {}),
    // Avec un leurre existant, on ne touche à ses notes que si on en a saisi.
    ...(!linked || notes != null ? { notes: notes ?? replaced?.notes ?? null } : {}),
  });
  if (!result.ok) {
    if (result.reason === 'unavailable' && state.userId === userId) setState({ catalogAvailable: false });
    if (result.reason === 'not_found' && linked) {
      // Le serveur ne connaît plus ce leurre (supprimé depuis un autre appareil) : il sort
      // de la liste, et un nouvel essai publiera la photo sans chercher à le relier.
      applyLocal(userId, (list) => list.filter((l) => l.id !== linked.id));
      void refreshFromNetwork(userId, true);
    }
    return { ok: false, reason: result.reason };
  }

  if (state.userId === userId && state.catalogAvailable !== true) setState({ catalogAvailable: true });
  applyLocal(userId, (list) => replaceLure(list, replaced?.id ?? null, result.lure));
  return {
    ok: true,
    lure: result.lure,
    wasExisting: result.wasExisting,
    boxExisting: result.boxExisting,
    linkedExisting: !!linked,
  };
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

const NO_SESSION: { ok: false; reason: LureFailure } = { ok: false, reason: 'no_session' };

export function useLureBox() {
  const { user, cachedUserId } = useAuth();
  // Vraie session → lecture/écriture sur le serveur. Sinon, dernier utilisateur
  // connu → la boîte vient du cache et un leurre créé reste sur l'appareil.
  const sessionUserId = user?.id ?? null;
  const userId = sessionUserId ?? cachedUserId ?? null;

  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    let cancelled = false;
    storeSessionUserId = sessionUserId;
    (async () => {
      await activateUser(userId);
      if (cancelled || !sessionUserId) return;
      void refreshFromNetwork(sessionUserId, false);
      void checkAdmin(sessionUserId);
    })();
    return () => {
      cancelled = true;
    };
  }, [userId, sessionUserId]);

  // À chaque retour sur un écran qui montre des leurres : mise à jour en
  // arrière-plan (limitée en fréquence), qui envoie aussi les leurres en attente.
  useFocusEffect(
    useCallback(() => {
      if (sessionUserId) void refreshFromNetwork(sessionUserId, false);
    }, [sessionUserId]),
  );

  // Tant que le magasin n'a pas basculé sur cet utilisateur, on ne montre rien.
  const current = snapshot.userId === userId;
  const lures = current ? snapshot.lures : EMPTY_LURES;
  const isAdmin = current && snapshot.isAdmin;
  const hasSession = !!sessionUserId;

  const refresh = useCallback(
    async (force = false): Promise<void> => {
      if (sessionUserId) await refreshFromNetwork(sessionUserId, force);
    },
    [sessionUserId],
  );

  const create = useCallback(
    (draft: LureDraft): Promise<LureOutcome> =>
      userId ? createLure(userId, hasSession, draft) : Promise.resolve(NO_SESSION),
    [userId, hasSession],
  );

  const save = useCallback(
    (lure: UserLure, draft: LureDraft, options?: { publish?: boolean }): Promise<LureOutcome> =>
      userId ? saveLure(userId, hasSession, lure, draft, options) : Promise.resolve(NO_SESSION),
    [userId, hasSession],
  );

  const remove = useCallback(
    (lure: UserLure): Promise<LureRemoval> =>
      userId ? removeLure(userId, hasSession, lure) : Promise.resolve(NO_SESSION),
    [userId, hasSession],
  );

  const addCatalogLure = useCallback(
    (catalogLureId: string): Promise<LureOutcome> =>
      sessionUserId ? addFromCatalog(sessionUserId, catalogLureId) : Promise.resolve(NO_SESSION),
    [sessionUserId],
  );

  const canEditCatalog = useCallback(
    (catalog: CatalogLure | null | undefined): boolean =>
      !!sessionUserId && !!catalog && (catalog.created_by === sessionUserId || isAdmin),
    [sessionUserId, isAdmin],
  );

  return {
    /** Ma boîte, triée par nom (vient du cache hors-ligne). */
    lures,
    /** Vrai tant que le cache local n'a pas été lu. */
    loading: userId != null && !(current && snapshot.loaded),
    refreshing: current && snapshot.refreshing,
    userId,
    /** Vrai dès que l'utilisateur est connu de l'appareil : créer un leurre est possible, même sans réseau. */
    canCreate: !!userId,
    /** Vrai s'il y a une session : modifier / retirer un leurre du serveur, ajouter depuis le catalogue. */
    canWrite: hasSession,
    isAdmin,
    /** false = le script SQL du catalogue n'a pas été exécuté ; null = pas encore su. */
    catalogAvailable: current ? snapshot.catalogAvailable : null,
    refresh,
    createLure: create,
    saveLure: save,
    removeLure: remove,
    addFromCatalog: addCatalogLure,
    canEditCatalog,
  };
}

export type LureBox = ReturnType<typeof useLureBox>;
