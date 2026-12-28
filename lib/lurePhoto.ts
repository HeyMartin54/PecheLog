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

  if (!(width > 0 && height > 0)) {
    const original = await ImageManipulator.manipulate(uri).renderAsync();
    width = original.width;
    height = original.height;
  }

  const context = ImageManipulator.manipulate(uri);
  if (Math.max(width, height) > LURE_PHOTO_MAX_EDGE) {
    // Un seul côté est donné : l'autre suit, les proportions sont conservées.
    context.resize(width >= height ? { width: LURE_PHOTO_MAX_EDGE } : { height: LURE_PHOTO_MAX_EDGE });
  }
  const image = await context.renderAsync();
  const saved = await image.saveAsync({ compress: JPEG_QUALITY, format: SaveFormat.JPEG });
  return { uri: saved.uri, width: saved.width, height: saved.height };
}
