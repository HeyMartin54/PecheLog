import { Platform } from 'react-native';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';

// ─── Préparation d'une photo de leurre avant son envoi ───────────────────────
// La photo est réduite (plus grand côté de 1024 px au plus) et réenregistrée en
// JPEG. Trois raisons :
//   • confidentialité — le bucket des leurres est PUBLIC par adresse : la photo
//     réenregistrée ne porte plus les données de l'appareil (dont la position GPS
//     de la prise de vue, souvent la maison du pêcheur) ;
//   • poids — une photo de téléphone pèse plusieurs Mo ; réduite, 100 à 300 Ko.
//     Un lot de 100 photos s'envoie alors avec un signal ordinaire ;
//   • lecture — l'IA et l'app lisent toutes deux le JPEG (pas toujours le HEIC).

/** Plus grand côté de la photo envoyée, en pixels. */
export const LURE_PHOTO_MAX_EDGE = 1024;
const JPEG_QUALITY = 0.8;

export type PreparedPhoto = { uri: string; width: number; height: number };

/**
 * Rend tout de suite la mémoire d'une image. Une photo de téléphone décodée occupe
 * des dizaines de Mo : dans un lot de 40 photos, attendre le ramasse-miettes
 * suffirait à faire fermer l'app par le système.
 */
export function free(object: { release?: () => void } | null | undefined): void {
  try {
    object?.release?.();
  } catch {
    /* déjà libérée */
  }
  // Dans un navigateur, `release()` ne fait rien : chaque image rendue garde une copie
  // (PNG) derrière une adresse « blob: », jusqu'au rechargement de la page. On la rend ici.
  if (Platform.OS === 'web') {
    const uri = (object as { uri?: unknown } | null | undefined)?.uri;
    if (typeof uri === 'string' && uri.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(uri);
      } catch {
        /* adresse déjà rendue */
      }
    }
  }
}

/** Dimensions réelles de l'image (elle est décodée une fois pour cela). */
async function measure(uri: string): Promise<{ width: number; height: number }> {
  const context = ImageManipulator.manipulate(uri);
  let image: Awaited<ReturnType<typeof context.renderAsync>> | null = null;
  try {
    image = await context.renderAsync();
    return { width: image.width, height: image.height };
  } finally {
    free(image);
    free(context);
  }
}

/** Réduit (si nécessaire) et réenregistre en JPEG. */
async function reencode(uri: string, width: number, height: number): Promise<PreparedPhoto> {
  const context = ImageManipulator.manipulate(uri);
  let image: Awaited<ReturnType<typeof context.renderAsync>> | null = null;
  try {
    if (Math.max(width, height) > LURE_PHOTO_MAX_EDGE) {
      // Un seul côté est donné : l'autre suit, les proportions sont conservées.
      context.resize(width >= height ? { width: LURE_PHOTO_MAX_EDGE } : { height: LURE_PHOTO_MAX_EDGE });
    }
    image = await context.renderAsync();
    const saved = await image.saveAsync({ compress: JPEG_QUALITY, format: SaveFormat.JPEG });
    return { uri: saved.uri, width: saved.width, height: saved.height };
  } finally {
    free(image);
    free(context);
  }
}

/**
 * Prépare la photo `uri` (fichier de l'appareil). `size` : dimensions connues de
 * l'image (le sélecteur de photos les donne) — évite de la décoder une fois de plus.
 * Lève une erreur si l'image ne peut pas être lue.
 */
export async function prepareLurePhoto(
  uri: string,
  size?: { width?: number | null; height?: number | null },
): Promise<PreparedPhoto> {
  let width = size?.width ?? 0;
  let height = size?.height ?? 0;
  if (!(width > 0 && height > 0)) ({ width, height } = await measure(uri));

  const prepared = await reencode(uri, width, height);
  if (Math.max(prepared.width, prepared.height) <= LURE_PHOTO_MAX_EDGE) return prepared;

  // Les dimensions annoncées n'étaient pas les vraies (photo enregistrée pivotée) :
  // le mauvais côté a été borné. Seconde passe, sur le fichier déjà réduit.
  return reencode(prepared.uri, prepared.width, prepared.height);
}
