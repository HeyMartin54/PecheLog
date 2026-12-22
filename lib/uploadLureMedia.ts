import { withTimeout } from '@/lib/net';
import { supabase } from '@/lib/supabase';

/**
 * Bucket PUBLIC des photos de leurres (créé par supabase/lure_media_bucket.sql).
 * Séparé de `catch-media`, qui reste privé : une photo de leurre est partagée avec
 * tous les utilisateurs (catalogue commun), une photo de prise ne l'est pas.
 */
export const LURE_MEDIA_BUCKET = 'lure-media';

/**
 * Téléverse la photo d'un leurre dans `lure-media/lures/<userId>/` — le seul dossier
 * où la base accepte un envoi de cet utilisateur (images, 10 Mo max).
 * Lance une erreur si le fichier est illisible, si l'envoi échoue ou s'il dépasse 30 s.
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

  // Lecture du fichier LOCAL (file://, content://, blob:) — pas un appel réseau.
  const response = await fetch(uri);
  if (!response.ok) throw new Error(`[LureMedia] Impossible de lire le fichier : ${uri}`);

  const blob = await response.blob();
  const contentType = blob.type || 'image/jpeg';

  const { error } = await withTimeout(
    supabase.storage.from(LURE_MEDIA_BUCKET).upload(storagePath, blob, { contentType, upsert: false }),
    30000,
    'uploadLureMedia',
  );

  if (error) throw error;
  return { storagePath };
}
