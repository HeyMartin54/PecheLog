import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';

import { createLureDraft, type LurePhotoDraft } from '@/lib/lureDrafts';
import { prepareLurePhoto } from '@/lib/lurePhoto';
import { mayReachNetwork } from '@/lib/net';
import {
  deleteLocalMedia,
  getLocalMediaState,
  persistMediaForOffline,
  resolveMediaUri,
} from '@/lib/offlineQueue';
import { createStoredList } from '@/lib/storedList';
import { LURE_MEDIA_BUCKET } from '@/lib/uploadLureMedia';
import { UploadError, uploadFileToStorage } from '@/lib/uploadMedia';

// ─── Import de photos de leurres : la file d'envoi ───────────────────────────
// Le pêcheur choisit des photos (souvent des dizaines d'un coup). Chacune est :
//   1. préparée — réduite et réenregistrée (lib/lurePhoto.ts) ;
//   2. mise à l'abri sur l'appareil et inscrite dans CETTE file : dès cet
//      instant elle ne peut plus être perdue, avec ou sans réseau ;
//   3. envoyée au bucket, puis enregistrée comme brouillon (create_lure_draft).
// Les étapes 1 et 2 sont immédiates ; l'étape 3 tourne en arrière-plan, reprend
// là où elle s'est arrêtée et peut être rejouée sans doublon : le nom du fichier
// vient de l'identifiant de la photo, créé sur l'appareil.
//
// Même logique que la file des prises (lib/offlineQueue.ts), en plus simple :
// une erreur réseau arrête le passage (on réessaiera), un refus du serveur
// marque la photo — elle reste visible, avec sa raison.

/** Une photo qui attend son envoi. */
export type IntakeItem = {
  /** UUID créé sur l'appareil : aussi le nom du fichier dans le bucket. */
  id: string;
  userId: string;
  /** Copie locale de la photo préparée. */
  uri: string;
  createdAt: string;
  attempts: number;
  /** Renseigné = l'envoi de cette photo est abandonné (elle reste affichée). */
  error?: IntakeError;
};

export type IntakeError =
  | 'file_missing' // la copie locale a disparu
  | 'refused' // le serveur refuse ce fichier
  | 'too_many_drafts'; // trop de photos en attente de vérification

export type IntakeEvent =
  | { type: 'changed' }
  /** Une photo est devenue un brouillon sur le serveur. */
  | { type: 'draft'; draft: LurePhotoDraft };

/** Pourquoi un passage s'est arrêté avant d'avoir tout envoyé. */
export type IntakeStop = 'offline' | 'network' | 'no_session' | 'unavailable';
export type IntakeRun = { sent: number; left: number; stopped: IntakeStop | null };

const STORE_KEY = '@pechelog_lure_intake_v1';
/** Après autant de refus « passagers » du serveur, la photo est signalée au lieu d'être réessayée sans fin. */
const MAX_ATTEMPTS = 8;
const RETRY_DELAYS_MS = [15_000, 30_000, 60_000, 120_000, 300_000];

const store = createStoredList<IntakeItem>(STORE_KEY);
const listeners = new Set<(event: IntakeEvent) => void>();

function emit(event: IntakeEvent): void {
  listeners.forEach((listener) => {
    try {
      listener(event);
    } catch {
      /* un abonné en erreur ne doit pas empêcher les autres */
    }
  });
}

export function subscribeLureIntake(listener: (event: IntakeEvent) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Photos de cet utilisateur qui attendent leur envoi (les plus anciennes d'abord). */
export async function getLureIntake(userId: string): Promise<IntakeItem[]> {
  return (await store.read()).filter((item) => item.userId === userId);
}

/** Chemin du fichier dans le bucket : toujours le même pour une photo donnée. */
export const lureIntakePath = (item: Pick<IntakeItem, 'id' | 'userId'>): string =>
  `lures/${item.userId}/${item.id}.jpg`;

// ─── Ajout ────────────────────────────────────────────────────────────────────

export type PickedPhoto = { uri: string; width?: number | null; height?: number | null };

/** Fichier temporaire de l'app (cache) : on peut le supprimer une fois la photo à l'abri. */
async function discardTemp(uri: string): Promise<void> {
  if (Platform.OS === 'web') return;
  const cache = FileSystem.cacheDirectory;
  if (!cache || !uri.startsWith(cache)) return;
  try {
    await FileSystem.deleteAsync(uri, { idempotent: true });
  } catch {
    /* le système videra le cache lui-même */
  }
}

/**
 * Prépare les photos choisies et les inscrit dans la file. Une photo illisible
 * est comptée dans `failed` et n'est PAS envoyée telle quelle : sa version
 * d'origine porte les données de l'appareil (position GPS), et le bucket est public.
 */
export async function addPhotosToLureIntake(
  userId: string,
  photos: PickedPhoto[],
  onProgress?: (done: number, total: number) => void,
): Promise<{ added: number; failed: number }> {
  let added = 0;
  let failed = 0;
  for (const [index, photo] of photos.entries()) {
    try {
      const prepared = await prepareLurePhoto(photo.uri, photo);
      const [stored] = await persistMediaForOffline([{ uri: prepared.uri, type: 'photo' }]);
      if (!stored?.id) throw new Error('copie impossible');
      const item: IntakeItem = {
        id: stored.id,
        userId,
        uri: stored.uri,
        createdAt: new Date().toISOString(),
        attempts: 0,
      };
      // La photo n'est « ajoutée » que si elle est bien inscrite dans la file : sinon
      // elle ne partirait jamais, alors qu'on l'aurait annoncée.
      if (!(await store.tryUpdate((items) => [...items, item]))) {
        await deleteLocalMedia(stored.uri);
        throw new Error('inscription dans la file impossible');
      }
      added += 1;
      // Les fichiers intermédiaires ne servent plus (la copie est ailleurs).
      if (stored.uri !== prepared.uri) await discardTemp(prepared.uri);
      await discardTemp(photo.uri);
    } catch (e) {
      console.warn('[Intake] photo illisible, ignorée:', e);
      failed += 1;
    }
    emit({ type: 'changed' });
    onProgress?.(index + 1, photos.length);
  }
  return { added, failed };
}

/** Retire une photo de la file (abandon par l'utilisateur) et supprime sa copie locale. */
export async function removeLureIntakeItem(id: string): Promise<void> {
  let removed: IntakeItem | undefined;
  await store.update((items) => {
    removed = items.find((item) => item.id === id);
    return removed ? items.filter((item) => item.id !== id) : items;
  });
  if (removed) await deleteLocalMedia(removed.uri);
  emit({ type: 'changed' });
}

/** Remet en file une photo dont l'envoi avait été abandonné. */
export async function retryLureIntakeItem(id: string): Promise<void> {
  await store.update((items) =>
    items.some((item) => item.id === id && item.error)
      ? items.map((item) => (item.id === id ? { ...item, error: undefined, attempts: 0 } : item))
      : items,
  );
  emit({ type: 'changed' });
}

// ─── Envoi ────────────────────────────────────────────────────────────────────

async function patchItem(id: string, patch: (item: IntakeItem) => IntakeItem): Promise<void> {
  await store.update((items) =>
    items.some((item) => item.id === id) ? items.map((item) => (item.id === id ? patch(item) : item)) : items,
  );
}

async function giveUp(id: string, error: IntakeError): Promise<'refused'> {
  await patchItem(id, (item) => ({ ...item, error }));
  emit({ type: 'changed' });
  return 'refused';
}

/** Un refus passager du serveur de plus ; au-delà de la limite, la photo est signalée. */
async function countAttempt(item: IntakeItem): Promise<void> {
  const attempts = item.attempts + 1;
  await patchItem(item.id, (current) =>
    attempts >= MAX_ATTEMPTS ? { ...current, attempts, error: 'refused' } : { ...current, attempts },
  );
  emit({ type: 'changed' });
}

async function sendOne(item: IntakeItem): Promise<'sent' | 'refused' | IntakeStop> {
  const state = await getLocalMediaState(item.uri);
  const localUri = resolveMediaUri(item.uri);
  if (state === 'missing' || !localUri) return giveUp(item.id, 'file_missing');

  const storagePath = lureIntakePath(item);
  try {
    // « Déjà présent » (envoi précédent dont la réponse s'est perdue) = réussi.
    await uploadFileToStorage(localUri, storagePath, 'image/jpeg', LURE_MEDIA_BUCKET);
  } catch (e) {
    if (e instanceof UploadError && !e.transient) {
      console.warn('[Intake] fichier refusé par le stockage:', e.message);
      return giveUp(item.id, 'refused');
    }
    // Sans réponse du serveur (réseau, délai, session pas encore restaurée) : on
    // réessaiera aussi longtemps qu'il faudra. Une réponse « réessayez » qui se
    // répète (jeton refusé, droits…) finit, elle, par signaler la photo.
    if (e instanceof UploadError && e.status !== 0) await countAttempt(item);
    return 'network';
  }

  const registered = await createLureDraft(storagePath);
  if (registered.ok) {
    await store.update((items) => items.filter((other) => other.id !== item.id));
    await deleteLocalMedia(item.uri);
    emit({ type: 'draft', draft: registered.draft });
    emit({ type: 'changed' });
    return 'sent';
  }

  switch (registered.reason) {
    case 'offline':
    case 'network':
      return 'network';
    case 'no_session':
      return 'no_session';
    case 'unavailable':
      // Le script SQL n'est pas installé : rien n'est perdu, la photo attend.
      return 'unavailable';
    case 'too_many_drafts':
      return giveUp(item.id, 'too_many_drafts');
    default:
      return giveUp(item.id, 'refused');
  }
}

let running: Promise<IntakeRun> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryIndex = 0;

function clearRetry(): void {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

/** Il reste des photos à envoyer après un arrêt : nouvel essai, de plus en plus espacé. */
function scheduleRetry(userId: string): void {
  clearRetry();
  const delay = RETRY_DELAYS_MS[Math.min(retryIndex, RETRY_DELAYS_MS.length - 1)];
  retryIndex += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void processLureIntake(userId);
  }, delay);
}

async function runOnce(userId: string): Promise<IntakeRun> {
  let sent = 0;
  // Chaque photo est traitée UNE fois par passage. Si la file ne peut pas être
  // réécrite (stockage plein), la photo y reste : sans cette garde, le passage la
  // renverrait au serveur en boucle, sans pause.
  const seen = new Set<string>();
  for (;;) {
    const waiting = (await getLureIntake(userId)).filter((item) => !item.error);
    if (waiting.length === 0) return { sent, left: 0, stopped: null };
    const item = waiting.find((candidate) => !seen.has(candidate.id));
    if (!item) return { sent, left: waiting.length, stopped: null }; // on y reviendra plus tard
    seen.add(item.id);
    if (!(await mayReachNetwork())) return { sent, left: waiting.length, stopped: 'offline' };

    const outcome = await sendOne(item);
    if (outcome === 'sent') {
      sent += 1;
      continue;
    }
    if (outcome === 'refused') continue; // marquée : la suivante
    return { sent, left: waiting.length, stopped: outcome };
  }
}

/**
 * Envoie les photos en attente de cet utilisateur (session valide requise : la
 * base refuse sinon). Un seul passage à la fois ; un appel pendant un passage
 * rend la promesse du passage en cours.
 */
export function processLureIntake(userId: string): Promise<IntakeRun> {
  if (running) return running;
  clearRetry();
  const run = runOnce(userId)
    .catch((e): IntakeRun => {
      console.warn('[Intake] passage en erreur', e);
      return { sent: 0, left: 1, stopped: 'network' };
    })
    .then((result) => {
      running = null;
      if (result.sent > 0) retryIndex = 0;
      // Réseau ou session : on réessaie seul. Script absent : inutile d'insister.
      if (result.left > 0 && result.stopped !== 'unavailable') scheduleRetry(userId);
      return result;
    });
  running = run;
  return run;
}

/** Tests seulement : oublie les minuteurs et le passage en cours (les abonnés restent). */
export function resetLureIntakeForTests(): void {
  clearRetry();
  retryIndex = 0;
  running = null;
}
