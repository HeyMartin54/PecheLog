import { Image, Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import { ImageManipulator, SaveFormat, type ImageRef, type SaveOptions } from 'expo-image-manipulator';
import { decode as decodeJpeg } from 'jpeg-js';

import type { PickedPhoto } from '@/lib/lureIntake';
import { free } from '@/lib/lurePhoto';
import {
  SHEET_SCAN_EDGE,
  cropRectFor,
  scanLureSheetGently,
  type SheetCrop,
  type SheetRect,
  type SheetScan,
} from '@/lib/lureSheet';

// ─── Photo de plusieurs leurres : lecture de l'image et découpe ──────────────
// lib/lureSheet.ts raisonne sur des pixels ; ce fichier les lui fournit et, une
// fois les cadres choisis, découpe la photo.
//
//   ouvrir   photo d'origine ─▶ un aperçu (affiché pendant la découpe)
//                            ─▶ une petite image (640 px), lue pixel par pixel ─▶ analyse
//   découper photo d'origine ─▶ un fichier par cadre, à la PLEINE définition
//
// Le FICHIER de la photo n'est lu et décodé qu'une fois par étape : une photo de
// téléphone occupe des dizaines de Mo en mémoire, et la mémoire est rendue aussitôt.
// (Sur iOS, l'outil redessine quand même l'image entière à chaque opération, pour
// la remettre droite : compter deux fois la photo en mémoire pendant une découpe.)
// Une photo plus grande que `WORK_EDGE` est d'abord réduite : la mémoire est bornée,
// et chaque leurre garde bien plus de pixels qu'il n'en sera envoyé.
// L'aperçu et l'image analysée sortent du même outil que les découpes : une photo
// enregistrée « pivotée » par l'appareil est lue de la même façon partout — les
// cadres tombent au bon endroit.
//
// Les fichiers produits ici sont des fichiers de travail. Chaque découpe passe
// ensuite par la file d'import (lib/lureIntake.ts), qui la prépare comme toute
// photo de leurre : c'est elle, et jamais la photo d'origine, qui est envoyée.

/** Plus grand côté de l'aperçu affiché pendant la découpe. */
const PREVIEW_EDGE = 1600;
/**
 * Plus grand côté de l'image de travail (celle où les leurres sont découpés). Une photo
 * de 12 Mpx (4000 × 3000) passe telle quelle ; une photo de 50 Mpx occuperait 200 Mo.
 */
export const WORK_EDGE = 4096;

/** Une photo de plusieurs leurres, prête à être découpée. */
export type LureSheet = {
  /** La photo d'origine. */
  uri: string;
  /** Dimensions de l'image de travail (la photo, réduite si elle dépasse `WORK_EDGE`). */
  width: number;
  height: number;
  /** L'image à afficher (mêmes proportions, même orientation que l'analyse). */
  preview: { uri: string; width: number; height: number };
  scan: SheetScan;
};

type Size = { width: number; height: number };
type Source = string | ImageRef;

/** Texte base64 → octets. (Pas de `Buffer` ni d'`atob` garanti sur le téléphone.) */
export function base64ToBytes(base64: string): Uint8Array {
  const table = new Int16Array(128).fill(-1);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < alphabet.length; i += 1) table[alphabet.charCodeAt(i)] = i;
  const out = new Uint8Array(Math.floor((base64.length * 3) / 4));
  let length = 0;
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < base64.length; i += 1) {
    const code = base64.charCodeAt(i);
    const value = code < 128 ? table[code] : -1;
    if (value < 0) continue; // « = » de fin, retours à la ligne
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[length] = (buffer >> bits) & 0xff;
      length += 1;
    }
  }
  return out.subarray(0, length);
}

/** Dimensions d'une image, dans un navigateur (sans la décoder en entier dans un canevas). */
function sizeOnWeb(uri: string): Promise<Size> {
  return new Promise((resolve, reject) => {
    Image.getSize(
      uri,
      (width, height) => resolve({ width, height }),
      () => reject(new Error('image illisible')),
    );
  });
}

/** Rend la main à l'app (affichage, appuis) avant de poursuivre un long calcul. */
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * Donne accès à l'image de travail le temps de `run`. Sur le téléphone, le fichier est
 * décodé UNE fois et l'image gardée en mémoire : chaque découpe part de cette image, sans
 * relire le fichier. Dans un navigateur, l'outil ne sait pas repartir d'une image déjà
 * décodée sans la recopier : on lui redonne l'adresse du fichier.
 */
async function withSource<T>(uri: string, run: (source: Source, size: Size) => Promise<T>): Promise<T> {
  if (Platform.OS === 'web') return run(uri, await sizeOnWeb(uri));

  const context = ImageManipulator.manipulate(uri);
  let work: ImageRef | null = null;
  try {
    work = await context.renderAsync();
    const fit = fitWithin({ width: work.width, height: work.height }, WORK_EDGE);
    if (fit) {
      // Photo très grande : on travaille sur une copie réduite, et l'original décodé est rendu tout de suite.
      const reducer = ImageManipulator.manipulate(work);
      try {
        const reduced = await reducer.resize(fit).renderAsync();
        free(work);
        work = reduced;
      } finally {
        free(reducer);
      }
    }
    return await run(work, { width: work.width, height: work.height });
  } finally {
    free(work);
    free(context);
  }
}

/** Une transformation de la photo (découpe, puis réduction), enregistrée dans un fichier de travail. */
async function render(
  source: Source,
  step: { crop?: SheetCrop; resize?: { width?: number; height?: number } | null },
  options: SaveOptions,
) {
  const context = ImageManipulator.manipulate(source);
  let image: ImageRef | null = null;
  try {
    if (step.crop) context.crop(step.crop);
    if (step.resize) context.resize(step.resize);
    image = await context.renderAsync();
    return await image.saveAsync(options);
  } finally {
    free(image);
    free(context);
  }
}

/** Réduction qui ramène le plus grand côté à `edge` (aucune si l'image est déjà plus petite). */
function fitWithin(size: Size, edge: number): { width: number } | { height: number } | null {
  if (Math.max(size.width, size.height) <= edge) return null;
  return size.width >= size.height ? { width: edge } : { height: edge };
}

/** Supprime des fichiers de travail (aperçu, découpes) : ils ne servent plus. */
export async function discardSheetFiles(uris: string[]): Promise<void> {
  for (const uri of uris) {
    try {
      if (Platform.OS === 'web') {
        if (uri.startsWith('blob:')) URL.revokeObjectURL(uri);
      } else if (FileSystem.cacheDirectory && uri.startsWith(FileSystem.cacheDirectory)) {
        await FileSystem.deleteAsync(uri, { idempotent: true });
      }
    } catch {
      /* le système videra le cache lui-même */
    }
  }
}

/**
 * Ouvre une photo de plusieurs leurres : prépare l'aperçu et cherche les leurres.
 * Lève une erreur si l'image ne peut pas être lue.
 */
export async function openLureSheet(uri: string): Promise<LureSheet> {
  const opened = await withSource(uri, async (source, size) => {
    const preview = await render(
      source,
      { resize: fitWithin(size, PREVIEW_EDGE) },
      { compress: 0.85, format: SaveFormat.JPEG },
    );
    try {
      const small = await render(
        source,
        { resize: fitWithin(size, SHEET_SCAN_EDGE) },
        { compress: 0.9, format: SaveFormat.JPEG, base64: true },
      );
      return { size, preview, small };
    } catch (e) {
      await discardSheetFiles([preview.uri]);
      throw e;
    }
  });

  // La petite image n'est lue que par son contenu : son fichier ne sert pas.
  await discardSheetFiles([opened.small.uri]);
  try {
    if (!opened.small.base64) throw new Error('image illisible');
    // La suite est du calcul en JavaScript — quelques secondes sur un téléphone : on rend
    // la main entre chaque étape, pour que l'écran (et son bouton « fermer ») réponde.
    await pause();
    const pixels = decodeJpeg(base64ToBytes(opened.small.base64), {
      useTArray: true,
      formatAsRGBA: true,
      // Garde-fou : c'est une image de 640 px. Rien de plus gros ne doit être décodé ici.
      maxResolutionInMP: 4,
      maxMemoryUsageInMB: 96,
    });
    await pause();
    return {
      uri,
      width: opened.size.width,
      height: opened.size.height,
      preview: { uri: opened.preview.uri, width: opened.preview.width, height: opened.preview.height },
      scan: await scanLureSheetGently(pixels.data, pixels.width, pixels.height, pause),
    };
  } catch (e) {
    await discardSheetFiles([opened.preview.uri]);
    throw e;
  }
}

/**
 * Découpe la photo d'origine : un fichier par cadre (dans l'ordre), avec sa marge.
 * Une découpe qui échoue est comptée dans `failed` ; les autres sont rendues.
 * Lève une erreur si la photo d'origine ne peut plus être lue.
 */
export async function cutLureSheet(
  sheet: Pick<LureSheet, 'uri' | 'scan'>,
  frames: SheetRect[],
  onProgress?: (done: number, total: number) => void,
): Promise<{ photos: PickedPhoto[]; failed: number }> {
  const photos: PickedPhoto[] = [];
  let failed = 0;
  if (frames.length === 0) return { photos, failed };

  await withSource(sheet.uri, async (source, size) => {
    for (const [index, frame] of frames.entries()) {
      try {
        // Qualité élevée : la file d'import réenregistre chaque photo avant l'envoi.
        const saved = await render(
          source,
          { crop: cropRectFor(frame, sheet.scan, size) },
          { compress: 0.95, format: SaveFormat.JPEG },
        );
        photos.push({ uri: saved.uri, width: saved.width, height: saved.height });
      } catch (e) {
        console.warn('[LureSheet] découpe:', e);
        failed += 1;
      }
      onProgress?.(index + 1, frames.length);
    }
  });
  return { photos, failed };
}
