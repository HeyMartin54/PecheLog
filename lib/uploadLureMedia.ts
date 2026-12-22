import { uploadFileToStorage } from '@/lib/uploadMedia';

/**
 * Bucket PUBLIC des photos de leurres (créé par supabase/lure_media_bucket.sql).
 * Séparé de `catch-media`, qui reste privé : une photo de leurre est partagée avec
 * tous les utilisateurs (catalogue commun), une photo de prise ne l'est pas.
 */
export const LURE_MEDIA_BUCKET = 'lure-media';

/**
 * Téléverse la photo d'un leurre dans `lure-media/lures/<userId>/` — le seul dossier
 * où la base accepte un envoi de cet utilisateur (images, 10 Mo max).
 *
 * Même mécanisme que les médias de prises : envoi natif en flux sur mobile
 * (`expo-file-system`), Blob sur web — voir lib/uploadMedia.ts. L'ancien envoi
 * par Blob ne peut pas fonctionner sur React Native.
 * Lance une `UploadError` si le fichier est illisible ou si l'envoi échoue.
 *
 * Le nom du fichier (horodatage + suffixe aléatoire) ne contient que des
 * caractères acceptés par la contrainte `lure_catalog_photo` de la base.
 */
export async function uploadLureMedia(
  uri: string,
  userId: string,
): Promise<{ storagePath: string }> {
  const suffix = Math.random().toString(36).slice(2, 8).padEnd(6, '0');
  const storagePath = `lures/${userId}/${Date.now()}-${suffix}.jpg`;
  await uploadFileToStorage(uri, storagePath, 'image/jpeg', LURE_MEDIA_BUCKET);
  return { storagePath };
}

/** La photo choisie dans le formulaire est-elle un fichier de l'appareil (à envoyer) ? */
export function isLocalLurePhoto(uri: string | null | undefined): uri is string {
  return typeof uri === 'string' && uri.length > 0 && !/^https?:\/\//i.test(uri);
}
