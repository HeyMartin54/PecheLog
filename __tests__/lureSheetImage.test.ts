// Photo de plusieurs leurres : lecture de l'image sur l'appareil et découpe.
// La photo d'origine pèse des dizaines de Mo une fois décodée : elle ne l'est
// qu'une fois par étape, et rien ne reste en mémoire après.

import { Image, Platform } from 'react-native';
import { encode as encodeJpeg } from 'jpeg-js';

import { WORK_EDGE, base64ToBytes, cutLureSheet, discardSheetFiles, openLureSheet } from '@/lib/lureSheetImage';
import { BLUE, GOLD, RED, ellipse, floorScene } from './helpers/lureSheetScene';

type Call = {
  uri: string;
  resize: { width?: number; height?: number } | null;
  crop: { originX: number; originY: number; width: number; height: number } | null;
  options: { compress: number; format: string; base64?: boolean };
  result: { uri: string; width: number; height: number };
};
const manipulator = jest.requireMock('expo-image-manipulator') as {
  __calls: Call[];
  __decoded: string[];
  __live: () => number;
  __setSize: (uri: string, width: number, height: number) => void;
  __setBase64: (uri: string, base64: string) => void;
  __failOn: (uri: string) => void;
  __failCrop: (index: number) => void;
  __reset: () => void;
};
const files = jest.requireMock('expo-file-system/legacy') as {
  deleteAsync: jest.Mock;
  __reset: () => void;
};

const PHOTO = 'file:///cache/ImagePicker/groupe.jpg';

/** Ce que l'outil d'image rendrait pour la petite image d'analyse : trois leurres sur un sol gris. */
function scanImage(width = 480, height = 640): string {
  const scene = floorScene(width, height);
  const k = width / 480;
  ellipse(scene, 120 * k, 110 * k, 55 * k, 20 * k, RED);
  ellipse(scene, 330 * k, 300 * k, 18 * k, 50 * k, GOLD);
  ellipse(scene, 150 * k, 500 * k, 50 * k, 18 * k, BLUE);
  const jpeg = encodeJpeg({ data: scene.data, width, height }, 92);
  return Buffer.from(jpeg.data).toString('base64');
}

beforeEach(() => {
  manipulator.__reset();
  files.__reset();
  files.deleteAsync.mockClear();
  manipulator.__setBase64(PHOTO, scanImage());
});

describe('base64 → octets', () => {
  it('rend exactement les octets d\'origine, quelle que soit la longueur', () => {
    for (const length of [0, 1, 2, 3, 4, 5, 255, 1000]) {
      const bytes = Uint8Array.from({ length }, (_, i) => (i * 37 + 11) % 256);
      const base64 = Buffer.from(bytes).toString('base64');
      expect(Array.from(base64ToBytes(base64))).toEqual(Array.from(bytes));
    }
  });

  it('ignore les retours à la ligne (certains téléphones en ajoutent)', () => {
    const bytes = Uint8Array.from({ length: 100 }, (_, i) => i);
    const wrapped = Buffer.from(bytes).toString('base64').replace(/(.{20})/g, '$1\n');
    expect(Array.from(base64ToBytes(wrapped))).toEqual(Array.from(bytes));
  });
});

describe('ouvrir une photo de plusieurs leurres', () => {
  it('prépare un aperçu, lit une petite image et y trouve les leurres', async () => {
    const sheet = await openLureSheet(PHOTO);

    expect(sheet).toMatchObject({ uri: PHOTO, width: 3000, height: 4000 });
    // Aperçu : réduit sur son plus grand côté, mêmes proportions.
    expect(sheet.preview).toEqual({ uri: `${PHOTO}.prepared.jpg`, width: 1200, height: 1600 });
    // Analyse : une image de 640 px, dont le CONTENU est demandé (pas seulement le fichier).
    const small = manipulator.__calls.find((c) => c.options.base64) as Call;
    expect(small.resize).toEqual({ height: 640 });
    expect(small.result).toMatchObject({ width: 480, height: 640 });
    // Les trois leurres de l'image.
    expect(sheet.scan).toMatchObject({ width: 480, height: 640 });
    expect(sheet.scan.boxes).toHaveLength(3);
  });

  it('la photo d\'origine n\'est décodée qu\'une fois, et rien ne reste en mémoire', async () => {
    await openLureSheet(PHOTO);

    expect(manipulator.__decoded).toEqual([PHOTO]);
    expect(manipulator.__live()).toBe(0);
  });

  it('le fichier de la petite image, qui ne sert plus, est supprimé — pas l\'aperçu', async () => {
    const sheet = await openLureSheet(PHOTO);

    const deleted = files.deleteAsync.mock.calls.map((call) => call[0]);
    expect(deleted).toEqual([`${PHOTO}.scan.jpg`]);
    expect(deleted).not.toContain(sheet.preview.uri);
  });

  it('une photo en largeur est réduite sur sa largeur ; une petite photo n\'est pas agrandie', async () => {
    manipulator.__setSize(PHOTO, 4000, 3000);
    manipulator.__setBase64(PHOTO, scanImage(640, 480));
    const wide = await openLureSheet(PHOTO);
    expect(wide.preview).toMatchObject({ width: 1600, height: 1200 });
    expect(wide.scan).toMatchObject({ width: 640, height: 480 });

    manipulator.__reset();
    manipulator.__setSize(PHOTO, 480, 640);
    manipulator.__setBase64(PHOTO, scanImage());
    const small = await openLureSheet(PHOTO);
    expect(small.preview).toMatchObject({ width: 480, height: 640 });
    expect(manipulator.__calls.every((c) => c.resize === null)).toBe(true);
  });

  it('une photo très grande (50 Mpx) est d\'abord réduite : la mémoire est bornée, et l\'original rendu tout de suite', async () => {
    manipulator.__setSize(PHOTO, 6120, 8160);

    const sheet = await openLureSheet(PHOTO);

    // L'image de travail, pas l'original : c'est dans celle-ci que les leurres seront découpés.
    expect(sheet).toMatchObject({ width: 3072, height: WORK_EDGE });
    expect(sheet.preview).toMatchObject({ width: 1200, height: 1600 });
    expect(manipulator.__decoded).toEqual([PHOTO]);
    expect(manipulator.__live()).toBe(0);

    // La découpe se fait à la même échelle (1 pixel analysé = 6,4 pixels de l'image de travail)
    // — la doublure refuserait une découpe calculée pour l'original, qui sortirait de l'image.
    const result = await cutLureSheet(sheet, [{ x: 400, y: 560, width: 70, height: 60 }]);
    expect(result).toMatchObject({ failed: 0 });
    const crop = manipulator.__calls[manipulator.__calls.length - 1].crop;
    expect((crop?.originX ?? 0) + (crop?.width ?? 0)).toBeLessThanOrEqual(3072);
    expect(crop?.width).toBeGreaterThan(70 * 6.4);
    expect(manipulator.__live()).toBe(0);
  });

  it('une photo illisible est refusée, sans rien laisser derrière elle', async () => {
    manipulator.__failOn(PHOTO);
    await expect(openLureSheet(PHOTO)).rejects.toThrow();
    expect(manipulator.__live()).toBe(0);

    // Lue par l'outil, mais dont le contenu n'est pas une image : l'aperçu déjà produit est supprimé.
    manipulator.__reset();
    manipulator.__setBase64(PHOTO, Buffer.from('ceci n\'est pas une image').toString('base64'));
    await expect(openLureSheet(PHOTO)).rejects.toThrow();
    expect(manipulator.__live()).toBe(0);
    expect(files.deleteAsync.mock.calls.map((call) => call[0])).toContain(`${PHOTO}.prepared.jpg`);
  });
});

describe('découper la photo', () => {
  const frames = [
    { x: 65, y: 90, width: 110, height: 40 },
    { x: 312, y: 250, width: 36, height: 100 },
    { x: 100, y: 482, width: 100, height: 36 },
  ];

  it('un fichier par cadre, dans l\'ordre, pris dans la photo d\'ORIGINE à sa pleine définition', async () => {
    const sheet = await openLureSheet(PHOTO);
    manipulator.__calls.length = 0;
    manipulator.__decoded.length = 0;

    const progress: [number, number][] = [];
    const result = await cutLureSheet(sheet, frames, (done, total) => progress.push([done, total]));

    expect(result.failed).toBe(0);
    expect(result.photos.map((p) => p.uri)).toEqual([`${PHOTO}.crop0.jpg`, `${PHOTO}.crop1.jpg`, `${PHOTO}.crop2.jpg`]);
    expect(progress).toEqual([
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
    // 1 pixel analysé = 6,25 pixels de la photo : la découpe du premier cadre (110 × 40
    // + marge) fait plusieurs centaines de pixels de large, pas 110.
    const first = manipulator.__calls[0];
    expect(first.crop?.width).toBeGreaterThan(110 * 6.25);
    expect(first.crop?.width).toBeLessThan(110 * 6.25 * 1.4);
    expect(first.resize).toBeNull();
    expect(first.options).toMatchObject({ format: 'jpeg' });
    expect(result.photos[0]).toMatchObject({ width: first.crop?.width, height: first.crop?.height });
    // Le leurre est au centre de sa photo.
    const centreX = (first.crop?.originX ?? 0) + (first.crop?.width ?? 0) / 2;
    expect(Math.abs(centreX - (65 + 55) * 6.25)).toBeLessThan(8);
  });

  it('la photo d\'origine est décodée une seule fois pour toutes les découpes, puis la mémoire est rendue', async () => {
    const sheet = await openLureSheet(PHOTO);
    manipulator.__decoded.length = 0;

    await cutLureSheet(sheet, frames);

    expect(manipulator.__decoded).toEqual([PHOTO]);
    expect(manipulator.__live()).toBe(0);
  });

  it('une découpe qui échoue est comptée ; les autres sont rendues', async () => {
    const sheet = await openLureSheet(PHOTO);
    manipulator.__failCrop(1);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await cutLureSheet(sheet, frames);
    warn.mockRestore();

    expect(result.failed).toBe(1);
    expect(result.photos).toHaveLength(2);
    expect(manipulator.__live()).toBe(0);
  });

  it('si la photo d\'origine n\'est plus lisible, la découpe le dit (au lieu de rendre zéro photo en silence)', async () => {
    const sheet = await openLureSheet(PHOTO);
    manipulator.__failOn(PHOTO);

    await expect(cutLureSheet(sheet, frames)).rejects.toThrow();
    expect(manipulator.__live()).toBe(0);
  });

  it('un cadre au bord de l\'image donne une découpe qui reste dans la photo', async () => {
    const sheet = await openLureSheet(PHOTO);

    // La doublure refuse, comme l'outil réel, une découpe qui sort de l'image.
    const result = await cutLureSheet(sheet, [
      { x: 0, y: 0, width: 30, height: 20 },
      { x: 440, y: 600, width: 40, height: 40 },
    ]);

    expect(result.failed).toBe(0);
    expect(result.photos).toHaveLength(2);
  });

  it('sans cadre, rien n\'est décodé', async () => {
    const sheet = await openLureSheet(PHOTO);
    manipulator.__decoded.length = 0;

    expect(await cutLureSheet(sheet, [])).toEqual({ photos: [], failed: 0 });
    expect(manipulator.__decoded).toEqual([]);
  });
});

describe('fichiers de travail', () => {
  it('seuls les fichiers du cache de l\'app sont supprimés — jamais une photo de la galerie', async () => {
    await discardSheetFiles(['file:///cache/a.jpg', 'file:///storage/DCIM/photo.jpg', 'content://media/1']);

    expect(files.deleteAsync.mock.calls.map((call) => call[0])).toEqual(['file:///cache/a.jpg']);
  });
});

describe('dans un navigateur', () => {
  const original = Platform.OS;
  afterEach(() => {
    Platform.OS = original;
    jest.restoreAllMocks();
  });

  it('l\'outil reçoit l\'adresse du fichier (il ne sait pas repartir d\'une image déjà décodée), et chaque image rendue est libérée', async () => {
    Platform.OS = 'web';
    const getSize = jest
      .spyOn(Image, 'getSize')
      .mockImplementation(((_uri: string, ok: (w: number, h: number) => void) => ok(1500, 2000)) as never);
    const revoke = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    manipulator.__setSize(PHOTO, 1500, 2000);

    const sheet = await openLureSheet(PHOTO);
    // Les dimensions viennent du navigateur, sans décoder la photo pour cela…
    expect(getSize).toHaveBeenCalledWith(PHOTO, expect.any(Function), expect.any(Function));
    expect(sheet).toMatchObject({ width: 1500, height: 2000 });
    expect(sheet.preview).toMatchObject({ width: 1200, height: 1600 });
    expect(sheet.scan.boxes).toHaveLength(3);
    // …et chaque opération repart du fichier : aperçu, image d'analyse.
    expect(manipulator.__decoded).toEqual([PHOTO, PHOTO]);

    const result = await cutLureSheet(sheet, [{ x: 65, y: 90, width: 110, height: 40 }]);
    expect(result.photos).toHaveLength(1);
    expect(manipulator.__decoded).toEqual([PHOTO, PHOTO, PHOTO]);
    // 1 pixel analysé = 3,125 pixels de cette photo-ci.
    const crop = manipulator.__calls[manipulator.__calls.length - 1].crop;
    expect(crop?.width).toBeGreaterThan(110 * 3.125);
    expect(manipulator.__live()).toBe(0);
    // Dans un navigateur, libérer une image ne rend rien : son adresse « blob: » est rendue à la main.
    expect(revoke.mock.calls.map((call) => call[0])).toEqual(['blob:rendered-1', 'blob:rendered-2', 'blob:rendered-3']);
  });

  it('sur le téléphone, aucune adresse « blob: » n\'est touchée', async () => {
    const revoke = jest.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    await openLureSheet(PHOTO);

    expect(revoke).not.toHaveBeenCalled();
  });
});
