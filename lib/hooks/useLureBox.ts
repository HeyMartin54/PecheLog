import { useCallback, useEffect, useSyncExternalStore } from 'react';

import { useAuth } from '@/contexts/AuthContext';
import {
  addCatalogLureToBox,
  fetchIsAdmin,
  publicLureMediaUrl,
  publishLure,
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
  setCachedLures,
  sortLures,
  updateUserLure,
  type UserLure,
} from '@/lib/lureStorage';
import { isOnline } from '@/lib/net';
import { uploadLureMedia } from '@/lib/uploadLureMedia';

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
// Toute écriture demande une connexion (Phase 1). Choisir un leurre, lui, marche
// toujours hors-ligne puisque la liste vient du cache.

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
    const seqAtStart = mutationSeq;
    let stale = false;
    if (state.userId === userId) setState({ refreshing: true });
    try {
      const fetched = await fetchUserLures(userId);
      if (!fetched) return; // hors-ligne ou erreur : on garde ce qu'on a
      if (seqAtStart !== mutationSeq) {
        // Un leurre a été créé/modifié pendant la lecture : ce résultat est périmé.
        stale = true;
        return;
      }
      const lures = sortLures(fetched.lures);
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
 * Appelé par SyncManager (app/_layout.tsx) au retour du signal.
 */
export function refreshLureBox(userId: string): void {
  void (async () => {
    await activateUser(userId);
    await refreshFromNetwork(userId, true);
  })();
}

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

// ─── Résultats des écritures ──────────────────────────────────────────────────

export type LureFailure =
  | 'offline' // pas de réseau
  | 'no_session' // pas (ou plus) de session
  | 'unavailable' // le catalogue n'est pas installé côté serveur
  | 'duplicate' // une autre fiche active porte déjà ce nom
  | 'already_in_box' // cette fiche est déjà dans ma boîte
  | 'not_allowed' // je ne suis ni le créateur ni un administrateur
  | 'not_found' // la fiche n'existe plus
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
      /** Le leurre est enregistré, mais la photo n'a pas pu être envoyée. */
      photoFailed?: boolean;
      /** Catalogue non installé : le leurre a été enregistré comme leurre privé. */
      savedPrivately?: boolean;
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
  if (outcome.savedPrivately) {
    return { title: t('lureBox.savedPrivatelyTitle'), body: t('lureBox.savedPrivatelyBody') };
  }
  if (outcome.boxExisting) {
    return { title: t('lureBox.boxExistingTitle'), body: t('lureBox.boxExistingBody', { name: outcome.lure.name }) };
  }
  if (outcome.wasExisting) {
    return { title: t('lureBox.wasExistingTitle'), body: t('lureBox.wasExistingBody') };
  }
  if (outcome.linkedExisting) {
    return { title: t('lureBox.linkedTitle'), body: t('lureBox.linkedBody', { name: outcome.lure.name }) };
  }
  if (outcome.photoFailed) {
    return { title: t('lures.photoWarnTitle'), body: t('lures.photoWarnBody') };
  }
  return null;
}

// ─── Écritures ────────────────────────────────────────────────────────────────

type PhotoStep = {
  /** URL publique de MA photo — undefined = ne rien changer, null = retirer. */
  photoUrl: string | null | undefined;
  /** Chemin de stockage correspondant (pour la fiche du catalogue). */
  photoPath: string | null | undefined;
  failed: boolean;
};

const PHOTO_UNCHANGED: PhotoStep = { photoUrl: undefined, photoPath: undefined, failed: false };

async function resolvePhoto(userId: string, localPhotoUri: string | null | undefined): Promise<PhotoStep> {
  if (localPhotoUri === undefined) return PHOTO_UNCHANGED;
  if (localPhotoUri === null) return { photoUrl: null, photoPath: null, failed: false };
  if (/^https?:\/\//i.test(localPhotoUri)) return PHOTO_UNCHANGED; // déjà en ligne
  try {
    const { storagePath } = await uploadLureMedia(localPhotoUri, userId);
    return { photoUrl: publicLureMediaUrl(storagePath), photoPath: storagePath, failed: false };
  } catch (e) {
    console.warn('[Lures] envoi de la photo impossible:', e);
    return { photoUrl: undefined, photoPath: undefined, failed: true };
  }
}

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

/**
 * Crée un leurre : la fiche va au catalogue commun (ou la fiche identique déjà
 * présente est réutilisée) et le leurre est ajouté à ma boîte.
 */
async function createLure(userId: string, draft: LureDraft): Promise<LureOutcome> {
  if (!(await isOnline())) return { ok: false, reason: 'offline' };

  const name = cleanText(draft.name);
  const notes = cleanOrNull(draft.notes);
  const photo = await resolvePhoto(userId, draft.localPhotoUri);

  // Le formulaire a-t-il saisi une fiche (marque, modèle, caractéristiques) ? Sans
  // modèle, c'est l'ancien formulaire : un leurre privé est exactement ce qui est demandé.
  const hasCatalogInput = cleanText(draft.model) !== '';

  // Repli : le catalogue n'est pas installé côté serveur → leurre privé, comme avant.
  // `savedPrivately` n'est signalé que si une fiche saisie n'a pas pu être publiée.
  const savePrivately = async (): Promise<LureOutcome> => {
    const created = await createPrivateLure(userId, {
      name: name || composeLureName(draft.brand, draft.model, draft.size, draft.color),
      size: cleanOrNull(draft.size),
      color: cleanOrNull(draft.color),
      notes,
      photo_url: photo.photoUrl ?? null,
    });
    if (!created) return { ok: false, reason: 'error' };
    applyLocal(userId, (list) => upsert(list, created));
    return { ok: true, lure: created, savedPrivately: hasCatalogInput, photoFailed: photo.failed };
  };

  const catalogKnownMissing = state.userId === userId && state.catalogAvailable === false;
  if (catalogKnownMissing || !hasCatalogInput) return savePrivately();

  // J'ai déjà un leurre PRIVÉ portant ce nom ? On le relie à la fiche plutôt que
  // de créer un second leurre du même nom dans ma boîte.
  const wanted = normalizeLureText(name);
  const twin =
    state.userId === userId && wanted !== ''
      ? state.lures.find((l) => !l.catalog_lure_id && normalizeLureText(l.name) === wanted)
      : undefined;

  const result = await publishLure({
    ...catalogFieldsFromDraft(draft),
    photo_path: photo.photoPath ?? null,
    photo_url: photo.photoUrl ?? null,
    label: name || null,
    ...(twin ? { user_lure_id: twin.id } : {}),
    // Avec un leurre existant, on ne touche à ses notes que si on en a saisi.
    ...(!twin || notes != null ? { notes } : {}),
  });

  if (!result.ok) {
    if (result.reason === 'unavailable') {
      if (state.userId === userId) setState({ catalogAvailable: false });
      return savePrivately();
    }
    return { ok: false, reason: result.reason };
  }

  if (state.userId === userId && state.catalogAvailable !== true) setState({ catalogAvailable: true });
  applyLocal(userId, (list) => upsert(list, result.lure));
  return {
    ok: true,
    lure: result.lure,
    wasExisting: result.wasExisting,
    boxExisting: result.boxExisting,
    linkedExisting: !!twin,
    photoFailed: photo.failed,
  };
}

/**
 * Enregistre les modifications d'un leurre de ma boîte. Selon le leurre :
 *   • privé                         → nom, grosseur, couleur, notes, photo ;
 *   • privé + `publish`             → en plus, sa fiche est créée au catalogue (le nom est conservé) ;
 *   • lié à une fiche que je gère   → la fiche (visible par tous) ET ma partie privée ;
 *   • lié à la fiche d'un autre     → seulement ma partie privée (nom, notes, photo).
 */
async function saveLure(
  userId: string,
  lure: UserLure,
  draft: LureDraft,
  options: { publish?: boolean } = {},
): Promise<LureOutcome> {
  if (!(await isOnline())) return { ok: false, reason: 'offline' };

  const name = cleanText(draft.name) || lure.name;
  const notes = cleanOrNull(draft.notes);
  const photo = await resolvePhoto(userId, draft.localPhotoUri);
  const photoUrl = photo.photoUrl === undefined ? lure.photo_url : photo.photoUrl;

  let catalog = lure.catalog ?? null;
  let catalogLureId = lure.catalog_lure_id ?? null;
  let size = lure.size;
  let color = lure.color;
  let wasExisting: boolean | undefined;

  if (catalogLureId && canEditCatalogFor(userId, catalog)) {
    // Fiche que je gère : la modification est visible par tous.
    const updated = await updateCatalogLure(catalogLureId, {
      ...catalogFieldsFromDraft(draft),
      ...(photo.photoPath !== undefined ? { photo_path: photo.photoPath } : {}),
    });
    if (!updated.ok) return { ok: false, reason: updated.reason };
    catalog = updated.catalog;
    size = catalog.size_label;
    color = catalog.color_name;
  } else if (!catalogLureId && options.publish) {
    // Leurre privé que je publie : sa photo actuelle devient celle de la fiche.
    const published = await publishLure({
      ...catalogFieldsFromDraft(draft),
      photo_path: photo.photoPath ?? storagePathFromPublicUrl(photoUrl, userId),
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
  return { ok: true, lure: next, wasExisting, photoFailed: photo.failed };
}

/** Retire un leurre de ma boîte. La fiche du catalogue, elle, reste en place. */
async function removeLure(userId: string, lure: UserLure): Promise<LureRemoval> {
  const result = await deleteUserLure(lure.id);
  if (!result.ok) return result;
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

// ─── Hook ─────────────────────────────────────────────────────────────────────

const NO_SESSION: { ok: false; reason: LureFailure } = { ok: false, reason: 'no_session' };

export function useLureBox() {
  const { user, cachedUserId } = useAuth();
  // Vraie session → lecture/écriture. Sinon, dernier utilisateur connu → cache seulement.
  const sessionUserId = user?.id ?? null;
  const userId = sessionUserId ?? cachedUserId ?? null;

  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    let cancelled = false;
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

  // Tant que le magasin n'a pas basculé sur cet utilisateur, on ne montre rien.
  const current = snapshot.userId === userId;
  const lures = current ? snapshot.lures : EMPTY_LURES;
  const isAdmin = current && snapshot.isAdmin;

  const refresh = useCallback(
    async (force = false): Promise<void> => {
      if (sessionUserId) await refreshFromNetwork(sessionUserId, force);
    },
    [sessionUserId],
  );

  const create = useCallback(
    (draft: LureDraft): Promise<LureOutcome> =>
      sessionUserId ? createLure(sessionUserId, draft) : Promise.resolve(NO_SESSION),
    [sessionUserId],
  );

  const save = useCallback(
    (lure: UserLure, draft: LureDraft, options?: { publish?: boolean }): Promise<LureOutcome> =>
      sessionUserId ? saveLure(sessionUserId, lure, draft, options) : Promise.resolve(NO_SESSION),
    [sessionUserId],
  );

  const remove = useCallback(
    (lure: UserLure): Promise<LureRemoval> =>
      sessionUserId ? removeLure(sessionUserId, lure) : Promise.resolve(NO_SESSION),
    [sessionUserId],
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
    /** Vrai s'il y a une session : créer / modifier / retirer est possible. */
    canWrite: !!sessionUserId,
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
