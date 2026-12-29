// Écran de découpe d'une photo de plusieurs leurres (components/LureSheetCutter.tsx) :
//  • un cadre est proposé autour de chaque leurre ; l'utilisateur corrige d'un appui
//    (ajouter, retirer, réunir) ;
//  • « Importer » rend une photo par cadre — une seule fois, même sur un double appui ;
//  • plusieurs photos se découpent l'une après l'autre ;
//  • fermer en ayant corrigé des cadres demande confirmation.
// L'analyse est la vraie (lib/lureSheet.ts), sur une image dessinée par le test.

import * as FileSystem from 'expo-file-system/legacy';
import { encode as encodeJpeg } from 'jpeg-js';
import React from 'react';
import { Alert, Modal, Text } from 'react-native';
import TestRenderer, { act, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

import { BLUE, GOLD, RED, ellipse, floorScene } from './helpers/lureSheetScene';

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));

import LureSheetCutter from '@/components/LureSheetCutter';
import type { PickedPhoto } from '@/lib/lureIntake';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const manipulator = jest.requireMock('expo-image-manipulator') as {
  __calls: { crop: unknown; result: { uri: string } }[];
  __live: () => number;
  __setBase64: (uri: string, base64: string) => void;
  __failOn: (uri: string) => void;
  __failCrop: (index: number) => void;
  __reset: () => void;
};
const fs = FileSystem as unknown as { deleteAsync: jest.Mock; __reset: () => void };

const PHOTO_A = 'file:///cache/ImagePicker/groupe-a.jpg';
const PHOTO_B = 'file:///cache/ImagePicker/groupe-b.jpg';

/** Trois leurres sur un sol gris (image d'analyse 480 × 640). Centres : (120,110) (330,300) (150,500). */
function sceneBase64(): string {
  const scene = floorScene(480, 640);
  ellipse(scene, 120, 110, 55, 20, RED);
  ellipse(scene, 330, 300, 18, 50, GOLD);
  ellipse(scene, 150, 500, 50, 18, BLUE);
  return Buffer.from(encodeJpeg({ data: scene.data, width: 480, height: 640 }, 92).data).toString('base64');
}
const SCENE = sceneBase64();

async function flush(ms = 30) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

const textOf = (node: ReactTestInstance) =>
  node
    .findAllByType(Text)
    .map((n) => ([] as unknown[]).concat(n.props.children).join(''))
    .join(' | ');

let renderer: ReactTestRenderer | null = null;
let onImport: jest.Mock;
let onClose: jest.Mock;
/** Réponse aux confirmations : true = accepter (dernier bouton), false = annuler (premier). */
let confirm = true;

const root = () => (renderer as ReactTestRenderer).root;
const allText = () => textOf(root());
const frames = () => root().findAll((n) => typeof n.type === 'string' && n.props.testID === 'lure-sheet-frame');
const open = () => root().findAllByType(Modal).length > 0;

function button(label: string): ReactTestInstance {
  const candidates = root().findAll(
    (n) => typeof n.type !== 'string' && typeof n.props.onPress === 'function' && textOf(n).includes(label),
  );
  const target = candidates[candidates.length - 1];
  if (!target) throw new Error(`bouton introuvable : ${label}`);
  return target;
}
async function press(label: string) {
  const target = button(label);
  await act(async () => {
    await target.props.onPress();
  });
  await flush();
}

/**
 * Appui sur la photo, à la position (x, y) de l'image d'analyse (480 × 640).
 * La photo est affichée sur la largeur de l'écran de test (750) : 1 pixel analysé = 1,5625 point.
 */
async function tap(x: number, y: number) {
  const layer = root().findAll((n) => typeof n.type !== 'string' && n.props.testID === 'lure-sheet-photo')[0];
  await act(async () => {
    layer.props.onPress({ nativeEvent: { locationX: x * 1.5625, locationY: y * 1.5625 } });
  });
}

async function show(photos: PickedPhoto[]) {
  await act(async () => {
    renderer = TestRenderer.create(<LureSheetCutter photos={photos} onImport={onImport} onClose={onClose} />);
  });
  await flush(900); // l'analyse (la vraie) prend quelques dixièmes de seconde
}

beforeEach(() => {
  manipulator.__reset();
  fs.__reset();
  fs.deleteAsync.mockClear();
  manipulator.__setBase64(PHOTO_A, SCENE);
  manipulator.__setBase64(PHOTO_B, SCENE);
  onImport = jest.fn(async () => ({ failed: 0 }));
  onClose = jest.fn();
  confirm = true;
  jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
    const choice = confirm ? buttons?.[buttons.length - 1] : buttons?.[0];
    choice?.onPress?.();
  });
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  if (renderer) {
    await act(async () => {
      renderer?.unmount();
    });
  }
  renderer = null;
  jest.restoreAllMocks();
});

describe('découpe d\'une photo de plusieurs leurres', () => {
  it('sans photo à découper, rien n\'est affiché', async () => {
    await show([]);
    expect(open()).toBe(false);
  });

  it('à l\'ouverture : un cadre autour de chaque leurre, et l\'outil « Ajouter »', async () => {
    await show([{ uri: PHOTO_A }]);

    expect(frames()).toHaveLength(3);
    expect(allText()).toContain('lureSheet.hint.add');
    expect(allText()).toContain('lureSheet.import');
    // Une seule photo : pas de « Photo 1 de 1 ».
    expect(allText()).not.toContain('lureSheet.position');
    // La photo d'origine a été lue, puis rendue : rien ne reste en mémoire pendant les corrections.
    expect(manipulator.__live()).toBe(0);
  });

  it('retirer : le cadre touché disparaît ; un appui à côté ne change rien', async () => {
    await show([{ uri: PHOTO_A }]);
    await press('lureSheet.tool.remove');
    expect(allText()).toContain('lureSheet.hint.remove');

    await tap(120, 110);
    expect(frames()).toHaveLength(2);
    await tap(400, 600); // le sol
    expect(frames()).toHaveLength(2);
  });

  it('ajouter : un appui sur un endroit sans cadre en pose un', async () => {
    await show([{ uri: PHOTO_A }]);

    await tap(400, 580);

    expect(frames()).toHaveLength(4);
  });

  it('réunir : deux appuis, deux cadres n\'en font plus qu\'un', async () => {
    await show([{ uri: PHOTO_A }]);
    await press('lureSheet.tool.join');
    expect(allText()).toContain('lureSheet.hint.join');

    await tap(120, 110);
    // Le premier cadre est retenu : on demande le second.
    expect(allText()).toContain('lureSheet.hint.joinSecond');
    expect(frames()).toHaveLength(3);
    await tap(150, 500);

    expect(frames()).toHaveLength(2);
    expect(allText()).not.toContain('lureSheet.hint.joinSecond');
  });

  it('réunir : un premier appui à côté de tout cadre ne retient rien ; changer d\'outil oublie le premier cadre', async () => {
    await show([{ uri: PHOTO_A }]);
    await press('lureSheet.tool.join');

    await tap(400, 600);
    expect(allText()).not.toContain('lureSheet.hint.joinSecond');

    await tap(120, 110);
    expect(allText()).toContain('lureSheet.hint.joinSecond');
    await press('lureSheet.tool.remove');
    await press('lureSheet.tool.join');
    expect(allText()).not.toContain('lureSheet.hint.joinSecond');
    // Un seul appui ne réunit donc rien.
    await tap(150, 500);
    expect(frames()).toHaveLength(3);
  });

  it('« Tout retirer » vide la photo (rien à importer) ; « Recommencer » rend la proposition', async () => {
    await show([{ uri: PHOTO_A }]);
    await press('lureSheet.tool.remove');
    await tap(120, 110);

    await press('lureSheet.clear');
    expect(frames()).toHaveLength(0);
    expect(button('lureSheet.import').props.disabled).toBe(true);
    await press('lureSheet.tool.add');
    expect(allText()).toContain('lureSheet.hint.none');

    await press('lureSheet.reset');
    expect(frames()).toHaveLength(3);
    expect(button('lureSheet.import').props.disabled).toBe(false);
  });

  it('les agrandissements se suivent, puis reviennent à la vue entière ; les cadres suivent', async () => {
    await show([{ uri: PHOTO_A }]);
    const width = () => Number((frames()[0].props.style as { width: number }[]).flat().find((s) => s?.width)?.width);
    const at1 = width();

    await press('lureSheet.zoomIn');
    expect(width()).toBeCloseTo(at1 * 2, 3);
    await press('lureSheet.zoomMore');
    expect(width()).toBeCloseTo(at1 * 3, 3);
    await press('lureSheet.zoomOut');
    expect(width()).toBeCloseTo(at1, 3);
  });

  it('importer : une photo par cadre, prises dans la photo d\'origine ; puis l\'écran se ferme', async () => {
    await show([{ uri: PHOTO_A }]);
    await press('lureSheet.tool.remove');
    await tap(330, 300);

    await press('lureSheet.import');
    await flush(100);

    expect(onImport).toHaveBeenCalledTimes(1);
    const photos = onImport.mock.calls[0][0] as PickedPhoto[];
    expect(photos.map((p) => p.uri)).toEqual([`${PHOTO_A}.crop0.jpg`, `${PHOTO_A}.crop1.jpg`]);
    expect(manipulator.__calls.filter((c) => c.crop)).toHaveLength(2);
    expect(onClose).toHaveBeenCalledTimes(1);
    // Fichiers de travail supprimés (la file d'import a fait ses propres copies), mémoire rendue.
    const deleted = fs.deleteAsync.mock.calls.map((call) => call[0]);
    expect(deleted).toEqual(expect.arrayContaining([`${PHOTO_A}.crop0.jpg`, `${PHOTO_A}.crop1.jpg`]));
    expect(manipulator.__live()).toBe(0);
  });

  it('double appui sur « Importer » : les leurres ne sont importés qu\'une fois', async () => {
    let release: (value: { failed: number }) => void = () => undefined;
    onImport.mockImplementation(() => new Promise((resolve) => (release = resolve)));
    await show([{ uri: PHOTO_A }]);

    const target = button('lureSheet.import');
    await act(async () => {
      void target.props.onPress();
      void target.props.onPress();
    });
    await flush(100);

    expect(onImport).toHaveBeenCalledTimes(1);
    expect(manipulator.__calls.filter((c) => c.crop)).toHaveLength(3);
    expect(allText()).toContain('lureImport.preparing');
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => release({ failed: 0 }));
    await flush();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('pendant un import, rien d\'autre n\'agit : ni un appui sur la photo, ni « retour », ni une seconde demande', async () => {
    let release: (value: { failed: number }) => void = () => undefined;
    onImport.mockImplementation(() => new Promise((resolve) => (release = resolve)));
    await show([{ uri: PHOTO_A }, { uri: PHOTO_B }]);
    // « Passer », tel qu'il était à l'écran au moment d'appuyer sur « Importer » (même instant).
    const skipAsShown = button('lureSheet.skip').props.onPress as () => Promise<void>;

    await press('lureSheet.import');
    await flush(100);
    expect(allText()).toContain('lureImport.preparing');

    // Un appui sur la photo : la couche est désactivée, et même appelée elle ne pose aucun cadre.
    const layer = root().findAll((n) => typeof n.type !== 'string' && n.props.testID === 'lure-sheet-photo')[0];
    expect(layer.props.disabled).toBe(true);
    await tap(400, 580);
    expect(frames()).toHaveLength(3);
    // Bouton « retour » d'Android, et « Passer » (appuyé dans le même instant que « Importer ») : sans effet.
    await act(async () => {
      await root().findByType(Modal).props.onRequestClose();
      await skipAsShown();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(allText()).toContain('lureImport.preparing');

    await act(async () => release({ failed: 0 }));
    await flush(900);
    // L'import terminé, la photo suivante s'ouvre — une seule fois.
    expect(onImport).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(frames()).toHaveLength(3);
    expect(allText()).not.toContain('lureImport.preparing');
  });

  it('la liste de photos remplacée pendant un import : l\'import qui se termine ne ferme pas la nouvelle photo', async () => {
    let release: (value: { failed: number }) => void = () => undefined;
    onImport.mockImplementation(() => new Promise((resolve) => (release = resolve)));
    await show([{ uri: PHOTO_A }]);
    await press('lureSheet.import');
    await flush(100);

    await act(async () => {
      renderer?.update(<LureSheetCutter photos={[{ uri: PHOTO_B }]} onImport={onImport} onClose={onClose} />);
    });
    await flush(900);
    await act(async () => release({ failed: 0 }));
    await flush();

    // L'ancien import n'a ni fermé l'écran ni remis « en cours » la photo affichée maintenant.
    expect(onClose).not.toHaveBeenCalled();
    expect(frames()).toHaveLength(3);
    expect(allText()).not.toContain('lureImport.preparing');
    expect(allText()).toContain('lureSheet.import');
  });

  it('« Annuler » défait la dernière correction, une à une — y compris « Tout retirer »', async () => {
    await show([{ uri: PHOTO_A }]);
    const undo = () => root().findAll((n) => typeof n.type !== 'string' && n.props.testID === 'lure-sheet-undo')[0];
    const pressUndo = async () => {
      await act(async () => {
        undo().props.onPress();
      });
    };
    expect(undo().props.disabled).toBe(true); // rien à annuler

    await press('lureSheet.tool.remove');
    await tap(120, 110);
    expect(frames()).toHaveLength(2);
    await press('lureSheet.tool.add');
    await tap(400, 580);
    expect(frames()).toHaveLength(3);
    await press('lureSheet.clear');
    expect(frames()).toHaveLength(0);

    await pressUndo();
    expect(frames()).toHaveLength(3);
    await pressUndo();
    expect(frames()).toHaveLength(2);
    await pressUndo();
    expect(frames()).toHaveLength(3);
    expect(undo().props.disabled).toBe(true);
    // Un appui qui ne change rien (à côté de tout cadre, avec « Retirer ») ne crée pas d'étape à annuler.
    await press('lureSheet.tool.remove');
    await tap(400, 600);
    expect(undo().props.disabled).toBe(true);
  });

  it('« Passer cette photo » après des corrections : confirmation ; « Annuler » garde la photo et ses cadres', async () => {
    await show([{ uri: PHOTO_A }, { uri: PHOTO_B }]);
    await tap(400, 580);
    expect(frames()).toHaveLength(4);

    confirm = false;
    await press('lureSheet.skip');
    expect(Alert.alert).toHaveBeenCalledTimes(1);
    expect(frames()).toHaveLength(4);

    confirm = true;
    await press('lureSheet.skip');
    await flush(900);
    // La photo suivante, avec sa proposition.
    expect(frames()).toHaveLength(3);
    expect(onImport).not.toHaveBeenCalled();
  });

  it('si AUCUN leurre n\'a pu être découpé, ce n\'est pas un import : l\'écran reste ouvert avec les cadres', async () => {
    await show([{ uri: PHOTO_A }, { uri: PHOTO_B }]);
    await tap(400, 580);
    [0, 1, 2, 3].forEach((n) => manipulator.__failCrop(n));

    await press('lureSheet.import');
    await flush(100);

    expect(onImport).not.toHaveBeenCalled();
    expect(Alert.alert).toHaveBeenCalledWith('common.error', 'lureSheet.cutError');
    expect(onClose).not.toHaveBeenCalled();
    // Toujours la première photo, avec la correction de l'utilisateur.
    expect(frames()).toHaveLength(4);
    expect(manipulator.__live()).toBe(0);
  });

  it('si aucune photo n\'a pu être mise à l\'abri (stockage plein), l\'écran reste ouvert aussi', async () => {
    onImport.mockResolvedValue({ failed: 3 });
    await show([{ uri: PHOTO_A }]);

    await press('lureSheet.import');
    await flush(100);

    expect(Alert.alert).toHaveBeenCalledWith('common.error', 'lureSheet.cutError');
    expect(onClose).not.toHaveBeenCalled();
    expect(frames()).toHaveLength(3);
  });

  it('la copie de la photo faite par le sélecteur est supprimée du cache quand on quitte la photo', async () => {
    await show([{ uri: PHOTO_A }, { uri: PHOTO_B }]);
    expect(fs.deleteAsync.mock.calls.map((call) => call[0])).not.toContain(PHOTO_A);

    await press('lureSheet.skip');
    await flush(900);

    const deleted = fs.deleteAsync.mock.calls.map((call) => call[0]);
    expect(deleted).toContain(PHOTO_A);
    expect(deleted).not.toContain(PHOTO_B); // celle-ci est à l'écran
  });

  it('plusieurs photos : elles se découpent l\'une après l\'autre ; « Passer » n\'importe rien', async () => {
    await show([{ uri: PHOTO_A }, { uri: PHOTO_B }]);
    expect(allText()).toContain('lureSheet.position');

    await press('lureSheet.skip');
    await flush(900);
    expect(onImport).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(frames()).toHaveLength(3);

    await press('lureSheet.import');
    await flush(100);
    expect((onImport.mock.calls[0][0] as PickedPhoto[])[0].uri).toBe(`${PHOTO_B}.crop0.jpg`);
    expect(onClose).toHaveBeenCalledTimes(1);
    // L'aperçu de la première photo a été supprimé quand on l'a quittée.
    expect(fs.deleteAsync.mock.calls.map((call) => call[0])).toContain(`${PHOTO_A}.prepared.jpg`);
  });

  it('une photo illisible est signalée, et l\'on passe à la suivante', async () => {
    manipulator.__failOn(PHOTO_A);
    await show([{ uri: PHOTO_A }, { uri: PHOTO_B }]);

    expect(allText()).toContain('lureSheet.unreadable');
    expect(frames()).toHaveLength(0);

    await press('lureSheet.skip');
    await flush(900);
    expect(frames()).toHaveLength(3);
  });

  it('des leurres qui n\'ont pas pu être découpés ou mis à l\'abri sont annoncés', async () => {
    onImport.mockResolvedValue({ failed: 1 });
    await show([{ uri: PHOTO_A }]);

    await press('lureSheet.import');
    await flush(100);

    expect(Alert.alert).toHaveBeenCalledWith('lureSheet.lostTitle', expect.any(String));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('si l\'import échoue, l\'écran reste ouvert avec ses cadres (on peut réessayer)', async () => {
    onImport.mockRejectedValueOnce(new Error('stockage plein'));
    await show([{ uri: PHOTO_A }]);
    await press('lureSheet.tool.remove');
    await tap(120, 110);

    await press('lureSheet.import');
    await flush(100);

    expect(Alert.alert).toHaveBeenCalledWith('common.error', 'lureSheet.cutError');
    expect(onClose).not.toHaveBeenCalled();
    expect(frames()).toHaveLength(2);
    // Second essai : il part bien (le verrou a été rendu).
    await press('lureSheet.import');
    await flush(100);
    expect(onImport).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('fermer sans avoir rien corrigé : pas de question', async () => {
    await show([{ uri: PHOTO_A }]);

    await act(async () => {
      await root().findByType(Modal).props.onRequestClose(); // bouton « retour » d'Android
    });

    expect(Alert.alert).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('fermer après des corrections : confirmation ; « Annuler » garde l\'écran et les cadres', async () => {
    await show([{ uri: PHOTO_A }]);
    await tap(400, 580);
    expect(frames()).toHaveLength(4);

    confirm = false;
    await act(async () => {
      await root().findByType(Modal).props.onRequestClose();
    });
    expect(Alert.alert).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(frames()).toHaveLength(4);

    confirm = true;
    await act(async () => {
      await root().findByType(Modal).props.onRequestClose();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('l\'aperçu (fichier de travail) est supprimé quand l\'écran disparaît', async () => {
    await show([{ uri: PHOTO_A }]);
    expect(fs.deleteAsync.mock.calls.map((call) => call[0])).not.toContain(`${PHOTO_A}.prepared.jpg`);

    await act(async () => {
      renderer?.unmount();
    });
    renderer = null;

    expect(fs.deleteAsync.mock.calls.map((call) => call[0])).toContain(`${PHOTO_A}.prepared.jpg`);
  });
});
