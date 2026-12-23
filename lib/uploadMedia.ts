import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';

import { withTimeout } from '@/lib/net';
import { SUPABASE_ANON_KEY, SUPABASE_URL, supabase } from '@/lib/supabase';

// ─── Envoi de fichiers vers Supabase Storage ─────────────────────────────────
//
// NATIF : envoi binaire en flux par le système (expo-file-system).
//   L'ancienne méthode — fetch(uri) → Blob → supabase.storage.upload(blob) —
//   ne peut pas fonctionner sur React Native : supabase-js enveloppe le Blob
//   dans un FormData, que la couche réseau native refuse (« Unrecognized
//   FormData part »). L'erreur était avalée : les photos n'arrivaient jamais.
//   L'envoi natif ne charge pas le fichier en mémoire (vidéos) et peut être
//   annulé proprement.
//
// WEB : Blob via supabase-js (fonctionne dans un navigateur).

/** Bucket par défaut : les médias de prises (privé). Les photos de leurres ont le leur (lure-media). */
const BUCKET = 'catch-media';

// Délais d'un envoi natif. Un délai fixe (2 min) rendait impossible l'envoi
// d'une vidéo, ou d'une photo avec une barre de signal : l'envoi était annulé
// alors qu'il progressait, puis recommencé de zéro à chaque essai. On annule
// donc seulement un envoi qui N'AVANCE PLUS.
/** Jamais annulé avant ce délai, même si le système ne rapporte aucune progression. */
const MIN_UPLOAD_MS = 120_000;
/** Passé ce délai : annulé si plus aucun octet n'est parti depuis STALL_MS. */
const STALL_MS = 60_000;
/** Garde-fou absolu (un envoi ne peut pas retenir la synchronisation indéfiniment). */
const MAX_UPLOAD_MS = 30 * 60_000;
const WATCHDOG_INTERVAL_MS = 5_000;

/**
 * Erreur d'envoi.
 *  - `status`    : code RÉEL de la réponse (voir storageErrorStatus) ; 0 = aucune
 *                  réponse (panne réseau, timeout, session indisponible).
 *  - `transient` : true = réessayer plus tard ; false = le serveur refuse ce fichier.
 */
export class UploadError extends Error {
  status: number;
  transient: boolean;
  constructor(message: string, status: number, transient: boolean) {
    super(message);
    this.name = 'UploadError';
    this.status = status;
    this.transient = transient;
  }
}

const CONTENT_TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  heic: 'image/heic',
  webp: 'image/webp',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
};

export function contentTypeForPath(path: string, fallback: string): string {
  const ext = path.split('?')[0].split('.').pop()?.toLowerCase() ?? '';
  return CONTENT_TYPES[ext] ?? fallback;
}

type StorageErrorBody = { statusCode?: string | number; error?: string; message?: string } | null;

function parseStorageBody(body: string): StorageErrorBody {
  try {
    const parsed = JSON.parse(body) as StorageErrorBody;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null; // corps vide ou non JSON (proxy, page d'erreur…)
  }
}

/**
 * Code réel d'une réponse du Storage.
 *
 * Le Storage de Supabase renvoie presque toutes ses erreurs en HTTP 400 et met
 * le vrai code dans le corps : {"statusCode":"403","error":"Unauthorized",…}.
 * Se fier au seul code HTTP faisait passer un jeton expiré (403) ou un service
 * momentanément indisponible (503) pour un refus définitif du fichier.
 */
export function storageErrorStatus(httpStatus: number, body: string): number {
  const code = Number(parseStorageBody(body)?.statusCode);
  if (Number.isInteger(code) && code >= 100 && code <= 599) return code;
  return httpStatus;
}

function storageErrorMessage(httpStatus: number, body: string): string {
  const parsed = parseStorageBody(body);
  const text = parsed?.message || parsed?.error || body.slice(0, 200);
  return `Storage ${storageErrorStatus(httpStatus, body)}: ${text}`.trim();
}

/** Le Storage répond « Duplicate » si l'objet existe déjà : envoi déjà réussi. */
function isDuplicate(status: number, body: string): boolean {
  if (status === 409) return true;
  const text = body.toLowerCase();
  return text.includes('duplicate') || text.includes('already exists');
}

function isTransientStatus(status: number): boolean {
  // 0 = pas de réponse ; 401/403 = jeton expiré ou droits (la synchronisation
  // compte ces refus et finit par signaler le fichier) ; 408/423/429/5xx = réessayer
  return (
    status === 0 || status === 401 || status === 403 || status === 408 ||
    status === 423 || status === 429 || status >= 500
  );
}

async function uploadNative(
  localUri: string,
  storagePath: string,
  contentType: string,
  bucket: string,
): Promise<void> {
  let token: string | undefined;
  try {
    const { data } = await withTimeout(supabase.auth.getSession(), 20_000, 'getSession');
    token = data.session?.access_token;
  } catch (e) {
    throw new UploadError(`Session indisponible : ${String((e as Error)?.message ?? e)}`, 0, true);
  }
  if (!token) throw new UploadError('Session absente', 0, true);

  const startedAt = Date.now();
  let lastProgressAt = startedAt;
  let lastBytes = 0;

  const url = `${SUPABASE_URL}/storage/v1/object/${bucket}/${storagePath}`;
  const task = FileSystem.createUploadTask(
    url,
    localUri,
    {
      httpMethod: 'POST',
      uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: SUPABASE_ANON_KEY,
        'Content-Type': contentType,
        'cache-control': 'max-age=3600',
        'x-upsert': 'false',
      },
    },
    (progress) => {
      const sent = progress?.totalBytesSent ?? 0;
      if (sent > lastBytes) {
        lastBytes = sent;
        lastProgressAt = Date.now();
      }
    },
  );

  // Surveillance : on n'annule qu'un envoi qui n'avance plus.
  let timedOut = false;
  const watchdog = setInterval(() => {
    const now = Date.now();
    const elapsed = now - startedAt;
    const stalled = elapsed >= MIN_UPLOAD_MS && now - lastProgressAt >= STALL_MS;
    if (stalled || elapsed >= MAX_UPLOAD_MS) {
      timedOut = true;
      clearInterval(watchdog);
      task.cancelAsync().catch(() => undefined);
    }
  }, WATCHDOG_INTERVAL_MS);

  let result: FileSystem.FileSystemUploadResult | null | undefined;
  try {
    result = await task.uploadAsync();
  } catch (e) {
    throw new UploadError(timedOut ? 'Timeout envoi média' : String((e as Error)?.message ?? e), 0, true);
  } finally {
    clearInterval(watchdog);
  }

  if (!result) throw new UploadError(timedOut ? 'Timeout envoi média' : 'Envoi annulé', 0, true);
  if (result.status >= 200 && result.status < 300) return;

  const body = result.body ?? '';
  const status = storageErrorStatus(result.status, body);
  if (isDuplicate(status, body)) return;
  throw new UploadError(storageErrorMessage(result.status, body), status, isTransientStatus(status));
}

async function uploadWeb(
  sourceUri: string,
  storagePath: string,
  contentType: string,
  bucket: string,
): Promise<void> {
  let blob: Blob;
  try {
    const response = await fetch(sourceUri);
    if (!response.ok) throw new Error(`lecture ${response.status}`);
    blob = await response.blob();
  } catch (e) {
    // Le fichier local n'est plus lisible : réessayer ne servira à rien.
    throw new UploadError(`Fichier illisible : ${String((e as Error)?.message ?? e)}`, 0, false);
  }

  const { error } = await supabase.storage
    .from(bucket)
    .upload(storagePath, blob, { contentType: blob.type || contentType, upsert: false });
  if (!error) return;

  const err = error as { message?: string; status?: number; statusCode?: string | number };
  const status = Number(err.statusCode ?? err.status ?? 0) || 0;
  const message = err.message ?? 'Erreur Storage';
  if (isDuplicate(status, message)) return;
  throw new UploadError(message, status, isTransientStatus(status));
}

/**
 * Envoie un fichier local vers un bucket (par défaut celui des médias de prises).
 * Idempotent : si l'objet existe déjà à ce chemin (envoi précédent dont la réponse
 * s'est perdue), c'est un succès.
 */
export async function uploadFileToStorage(
  localUri: string,
  storagePath: string,
  fallbackContentType: string,
  bucket: string = BUCKET,
): Promise<void> {
  const contentType = contentTypeForPath(localUri, contentTypeForPath(storagePath, fallbackContentType));
  if (Platform.OS === 'web') await uploadWeb(localUri, storagePath, contentType, bucket);
  else await uploadNative(localUri, storagePath, contentType, bucket);
}

/**
 * Envoie une photo/vidéo de prise.
 * `mediaId` (UUID client) rend le chemin DÉTERMINISTE : rejouer l'envoi vise le
 * même objet au lieu d'en créer un second.
 */
export async function uploadMediaFile(
  uri: string,
  userId: string,
  catchId: string,
  mediaType: 'photo' | 'video',
  mediaId?: string,
): Promise<{ storagePath: string }> {
  const fromUri = uri.split('?')[0].split('.').pop()?.toLowerCase() ?? '';
  const ext = CONTENT_TYPES[fromUri] ? fromUri : mediaType === 'video' ? 'mp4' : 'jpg';
  const storagePath = `${userId}/${catchId}/${mediaId ?? Date.now()}.${ext}`;
  await uploadFileToStorage(uri, storagePath, mediaType === 'video' ? 'video/mp4' : 'image/jpeg');
  return { storagePath };
}
