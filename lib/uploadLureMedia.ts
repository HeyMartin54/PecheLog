import { isOnline } from '@/lib/net';
import { getCachedLures, setCachedLures, updateUserLure, type UserLure } from '@/lib/lureStorage';
import { supabase } from '@/lib/supabase';
import { uploadFileToStorage } from '@/lib/uploadMedia';

export async function uploadLureMedia(
  uri: string,
  userId: string,
): Promise<{ storagePath: string }> {
  const storagePath = `lures/${userId}/${Date.now()}.jpg`;
  // Même mécanisme que les médias de prises (envoi natif en flux sur mobile).
  await uploadFileToStorage(uri, storagePath, 'image/jpeg');
  return { storagePath };
}

/** La photo choisie dans le formulaire est-elle un fichier de l'appareil (à envoyer) ? */
export function isLocalLurePhoto(uri: string | null | undefined): uri is string {
  return typeof uri === 'string' && uri.length > 0 && !/^https?:\/\//i.test(uri);
}

/**
 * Envoie la photo d'un leurre DÉJÀ créé et l'y attache (serveur + liste locale).
 *
 * Le leurre est créé d'abord, sans attendre la photo : sur l'eau, il doit être
 * utilisable tout de suite. Retourne le leurre avec sa photo, ou null si elle
 * n'a pas pu être envoyée (hors-ligne, signal faible, refus) — le leurre reste
 * alors sans photo et l'écran prévient l'utilisateur.
 */
export async function attachLurePhoto(
  userId: string,
  lure: UserLure,
  localUri: string,
): Promise<UserLure | null> {
  try {
    if (!(await isOnline())) return null;
    const { storagePath } = await uploadLureMedia(localUri, userId);
    const photo_url = supabase.storage.from('catch-media').getPublicUrl(storagePath).data.publicUrl;

    // Leurre encore « en attente » : il partira avec sa photo (liste locale).
    // Leurre déjà sur le serveur : la photo doit y être inscrite, sinon elle
    // disparaîtrait au prochain rafraîchissement.
    const before = (await getCachedLures(userId)).find((l) => l.id === lure.id);
    const saved = await updateUserLure(lure.id, { photo_url });
    if (!saved && !before?.pending) return null;

    const latest = await getCachedLures(userId);
    await setCachedLures(
      userId,
      latest.map((l) => (l.id === lure.id ? { ...l, photo_url } : l)),
    );
    return { ...(latest.find((l) => l.id === lure.id) ?? lure), photo_url };
  } catch {
    return null;
  }
}
