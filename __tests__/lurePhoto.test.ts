// Préparation d'une photo de leurre avant l'envoi : réduite, réenregistrée en JPEG
// (c'est ce qui retire la position GPS), et la mémoire rendue tout de suite.

import { LURE_PHOTO_MAX_EDGE, prepareLurePhoto } from '@/lib/lurePhoto';

type Call = { uri: string; resize: { width?: number; height?: number } | null; options: { compress: number; format: string } };
const manipulator = jest.requireMock('expo-image-manipulator') as {
  __calls: Call[];
  __live: () => number;
  __setSize: (uri: string, width: number, height: number) => void;
  __failOn: (uri: string) => void;
  __reset: () => void;
};

const PHOTO = 'file:///cache/photo.jpg';

beforeEach(() => manipulator.__reset());

describe('photo de leurre : préparation', () => {
  it('une photo de téléphone est réduite sur son plus grand côté et réenregistrée en JPEG', async () => {
    const portrait = await prepareLurePhoto(PHOTO, { width: 3000, height: 4000 });

    expect(portrait).toEqual({ uri: `${PHOTO}.prepared.jpg`, width: 768, height: LURE_PHOTO_MAX_EDGE });
    expect(manipulator.__calls).toHaveLength(1);
    expect(manipulator.__calls[0]).toMatchObject({ resize: { height: 1024 }, options: { compress: 0.8, format: 'jpeg' } });

    manipulator.__reset();
    manipulator.__setSize(PHOTO, 4000, 3000);
    const landscape = await prepareLurePhoto(PHOTO, { width: 4000, height: 3000 });
    expect(landscape).toMatchObject({ width: LURE_PHOTO_MAX_EDGE, height: 768 });
  });

  it('une petite photo n\'est pas agrandie, mais elle est quand même réenregistrée (données de l\'appareil retirées)', async () => {
    manipulator.__setSize(PHOTO, 800, 600);

    const result = await prepareLurePhoto(PHOTO, { width: 800, height: 600 });

    expect(result).toEqual({ uri: `${PHOTO}.prepared.jpg`, width: 800, height: 600 });
    expect(manipulator.__calls[0].resize).toBeNull();
    expect(result.uri).not.toBe(PHOTO); // jamais le fichier d'origine
  });

  it('dimensions inconnues : elles sont mesurées d\'abord', async () => {
    manipulator.__setSize(PHOTO, 2048, 1024);

    const result = await prepareLurePhoto(PHOTO);

    expect(result).toMatchObject({ width: 1024, height: 512 });
  });

  it('dimensions annoncées fausses (photo pivotée) : le résultat ne dépasse quand même pas la limite', async () => {
    // Le sélecteur annonce un portrait ; le fichier est en réalité un paysage.
    manipulator.__setSize(PHOTO, 4000, 3000);

    const result = await prepareLurePhoto(PHOTO, { width: 3000, height: 4000 });

    expect(Math.max(result.width, result.height)).toBe(LURE_PHOTO_MAX_EDGE);
    expect(result.width / result.height).toBeCloseTo(4 / 3, 2); // proportions conservées
  });

  it('régression à éviter : chaque image est libérée tout de suite (un lot de 40 photos ne remplit pas la mémoire)', async () => {
    for (let i = 0; i < 40; i += 1) await prepareLurePhoto(`file:///cache/p${i}.jpg`, { width: 3000, height: 4000 });
    expect(manipulator.__live()).toBe(0);

    await prepareLurePhoto(PHOTO); // avec mesure préalable
    expect(manipulator.__live()).toBe(0);
  });

  it('photo illisible : une erreur est levée, et rien ne reste en mémoire', async () => {
    manipulator.__failOn(PHOTO);

    await expect(prepareLurePhoto(PHOTO, { width: 3000, height: 4000 })).rejects.toThrow('illisible');
    await expect(prepareLurePhoto(PHOTO)).rejects.toThrow('illisible');
    expect(manipulator.__live()).toBe(0);
  });
});
