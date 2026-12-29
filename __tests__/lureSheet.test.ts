// Découpe d'une photo de plusieurs leurres : trouver chaque leurre (analyse sur
// l'appareil), puis les corrections de l'utilisateur (retirer un cadre, toucher un leurre).
//
// Les scènes sont dessinées par le test ; chacune reprend un piège vu sur de vraies
// photos : ombres, reflet d'une lampe, ruban à mesurer, hameçons qui relient deux
// leurres, leurres qui se touchent, objets coupés par le bord de la photo.

import {
  SHEET_SCENERY,
  addLureAt,
  clearSelection,
  cropRectFor,
  frameAt as frameUnder,
  isCorrected,
  joinFramesAt,
  removeFrameAt,
  scanLureSheet,
  scanLureSheetGently,
  selectionFrames,
  startSelection,
  type SheetFrame,
  type SheetRect,
  type SheetScan,
  type SheetSelection,
} from '@/lib/lureSheet';
import {
  BLACK,
  BLUE,
  GOLD,
  GREEN,
  RED,
  STEEL,
  WHITE,
  YELLOW,
  ellipse,
  floorScene,
  line,
  rectangle,
  softSpot,
  type Scene,
} from './helpers/lureSheetScene';

const W = 480;
const H = 640;

const scan = (scene: Scene): SheetScan => scanLureSheet(scene.data, scene.width, scene.height);
const contains = (r: SheetRect, x: number, y: number) =>
  x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height;
/** Le cadre qui contient ce point — il doit y en avoir exactement un. */
function frameAt(frames: SheetRect[], x: number, y: number): SheetRect {
  const hits = frames.filter((f) => contains(f, x, y));
  expect(hits).toHaveLength(1);
  return hits[0];
}

/** Six leurres bien espacés, de couleurs et d'orientations différentes. */
const SPACED = [
  { cx: 120, cy: 100, rx: 50, ry: 18, colour: RED },
  { cx: 330, cy: 110, rx: 55, ry: 20, colour: GOLD },
  { cx: 130, cy: 260, rx: 16, ry: 45, colour: BLUE },
  { cx: 330, cy: 270, rx: 40, ry: 15, colour: GREEN },
  { cx: 120, cy: 430, rx: 45, ry: 14, colour: BLACK },
  { cx: 330, cy: 440, rx: 14, ry: 40, colour: WHITE },
];
function spacedScene(options?: Parameters<typeof floorScene>[2]): Scene {
  const scene = floorScene(W, H, options);
  for (const l of SPACED) ellipse(scene, l.cx, l.cy, l.rx, l.ry, l.colour);
  return scene;
}

describe('photo de plusieurs leurres : proposition', () => {
  it('chaque leurre posé à l\'écart reçoit son cadre, ajusté à sa taille', () => {
    const result = scan(spacedScene());

    expect(result.boxes).toHaveLength(SPACED.length);
    for (const l of SPACED) {
      const box = frameAt(result.boxes, l.cx, l.cy);
      // Le cadre suit le leurre : ni la moitié du leurre, ni le double.
      expect(box.width).toBeGreaterThan(2 * l.rx * 0.85);
      expect(box.width).toBeLessThan(2 * l.rx + 14);
      expect(box.height).toBeGreaterThan(2 * l.ry * 0.85);
      expect(box.height).toBeLessThan(2 * l.ry + 14);
    }
  });

  it('les cadres sont rendus de haut en bas (l\'ordre de la vérification)', () => {
    const centres = scan(spacedScene()).boxes.map((b) => b.y + b.height / 2);
    expect(centres).toEqual([...centres].sort((a, b) => a - b));
  });

  it('une ombre douce et le reflet d\'une lampe sur le sol ne sont pas des leurres', () => {
    const scene = spacedScene();
    softSpot(scene, 240, 560, 70, 2.1); // reflet : deux fois plus clair, sans contour
    softSpot(scene, 60, 330, 55, 0.6); // ombre du photographe
    softSpot(scene, 420, 180, 40, 0.65);

    const result = scan(scene);

    expect(result.boxes).toHaveLength(SPACED.length);
    expect(result.boxes.some((b) => contains(b, 240, 560))).toBe(false);
    expect(result.boxes.some((b) => contains(b, 60, 330))).toBe(false);
  });

  it('un sol clair, ou éclairé autrement, donne la même proposition', () => {
    const light = scan(spacedScene({ base: [190, 186, 178], grain: 8, seed: 3 }));
    // Sur un sol clair, le leurre blanc n'a plus ni couleur ni contraste : il peut manquer.
    const expected = SPACED.filter((l) => l.colour !== WHITE);
    for (const l of expected) frameAt(light.boxes, l.cx, l.cy);
    expect(light.boxes.length).toBeLessThanOrEqual(SPACED.length);

    const grainy = scan(spacedScene({ grain: 22, seed: 11 }));
    expect(grainy.boxes).toHaveLength(SPACED.length);
  });

  it('le ruban à mesurer, une boîte coupée par le bord et les petits accessoires ne sont pas proposés', () => {
    const scene = spacedScene();
    rectangle(scene, 20, 560, 460, 574, YELLOW); // ruban à mesurer : long et étroit
    rectangle(scene, 400, 0, 479, 60, [150, 150, 160]); // boîte dans le coin, coupée par le bord
    ellipse(scene, 230, 180, 4, 3, STEEL); // émerillon
    ellipse(scene, 240, 350, 3, 4, STEEL);

    const result = scan(scene);

    expect(result.boxes).toHaveLength(SPACED.length);
    // Le ruban est reconnu comme du décor : un point touché à côté ne s'étendra pas le long du ruban.
    expect(result.owner[567 * W + 240]).toBe(SHEET_SCENERY);
  });

  it('deux leurres reliés par un hameçon restent deux leurres, et se partagent l\'hameçon', () => {
    const scene = floorScene(W, H);
    ellipse(scene, 150, 200, 50, 18, RED);
    ellipse(scene, 330, 200, 50, 18, BLUE);
    line(scene, 200, 200, 280, 200, STEEL, 2); // hameçon de l'un posé contre l'autre

    const result = scan(scene);

    expect(result.boxes).toHaveLength(2);
    const [left, right] = [...result.boxes].sort((a, b) => a.x - b.x);
    expect(contains(left, 150, 200)).toBe(true);
    expect(contains(right, 330, 200)).toBe(true);
    // Aucun des deux ne s'étend jusqu'au corps de l'autre.
    expect(left.x + left.width).toBeLessThan(330 - 50);
    expect(right.x).toBeGreaterThan(150 + 50);
  });

  it('une cuillère tournante (palette et corps en enfilade, reliés par leur axe) est un seul leurre', () => {
    const scene = floorScene(W, H);
    ellipse(scene, 150, 300, 22, 10, GOLD); // palette
    ellipse(scene, 205, 300, 16, 6, RED); // corps
    line(scene, 170, 299, 191, 299, RED, 3); // axe garni de perles : visible
    line(scene, 221, 300, 245, 300, BLACK, 2); // hameçon

    const result = scan(scene);

    expect(result.boxes).toHaveLength(1);
    expect(result.boxes[0].x).toBeLessThan(135);
    expect(result.boxes[0].x + result.boxes[0].width).toBeGreaterThan(215);
  });

  it('deux leurres reliés par un passage ÉTROIT devant eux (une ombre, une queue qui chevauche) restent deux leurres', () => {
    const scene = floorScene(W, H);
    ellipse(scene, 200, 250, 60, 22, GOLD);
    ellipse(scene, 200, 340, 60, 22, RED); // parallèle, en dessous
    rectangle(scene, 196, 270, 204, 320, BLUE); // un passage de 9 pixels de large entre deux corps de 44

    const result = scan(scene);

    expect(result.boxes).toHaveLength(2);
    const [top, bottom] = result.boxes;
    expect(contains(top, 200, 250)).toBe(true);
    expect(contains(bottom, 200, 340)).toBe(true);
    // Aucun des deux cadres n'englobe l'autre leurre (le passage, lui, revient à l'un ou à l'autre).
    expect(top.y + top.height).toBeLessThan(340);
    expect(bottom.y).toBeGreaterThan(250);
  });

  it('deux leurres côte à côte ne sont PAS réunis, même reliés par un hameçon (ils ne sont pas en enfilade)', () => {
    const scene = floorScene(W, H);
    ellipse(scene, 150, 300, 40, 12, GOLD);
    ellipse(scene, 150, 350, 40, 12, RED); // juste en dessous, parallèle
    line(scene, 150, 312, 150, 338, BLACK, 2);

    expect(scan(scene).boxes).toHaveLength(2);
  });

  it('une image sans rien, ou minuscule, ne propose rien (et ne plante pas)', () => {
    expect(scan(floorScene(W, H)).boxes).toEqual([]);
    expect(scan(floorScene(24, 16)).boxes).toEqual([]);
    expect(() => scanLureSheet(new Uint8Array(10), 4, 4)).toThrow();
  });

  it('l\'analyse « en douceur » rend la main plusieurs fois et donne exactement le même résultat', async () => {
    const scene = spacedScene();
    let pauses = 0;

    const gentle = await scanLureSheetGently(scene.data, scene.width, scene.height, async () => {
      pauses += 1;
    });

    expect(pauses).toBeGreaterThanOrEqual(3);
    const direct = scan(scene);
    expect(gentle.boxes).toEqual(direct.boxes);
    expect(Array.from(gentle.owner)).toEqual(Array.from(direct.owner));
    expect(Array.from(gentle.cost)).toEqual(Array.from(direct.cost));
    await expect(scanLureSheetGently(new Uint8Array(10), 4, 4, async () => undefined)).rejects.toThrow();
  });

  it('la proposition ne dépend pas de la taille de l\'image analysée', () => {
    // La même scène, dessinée deux fois plus petite.
    const small = floorScene(W / 2, H / 2);
    for (const l of SPACED) ellipse(small, l.cx / 2, l.cy / 2, l.rx / 2, l.ry / 2, l.colour);

    const result = scan(small);

    expect(result.boxes).toHaveLength(SPACED.length);
    for (const l of SPACED) frameAt(result.boxes, l.cx / 2, l.cy / 2);
  });
});

describe('photo de plusieurs leurres : corrections de l\'utilisateur', () => {
  /** Deux cuillères posées l'une contre l'autre : l'analyse n'en voit qu'un objet. */
  function touchingScene(): Scene {
    const scene = floorScene(W, H);
    ellipse(scene, 200, 300, 26, 70, RED);
    ellipse(scene, 244, 310, 22, 60, GOLD);
    ellipse(scene, 380, 120, 40, 15, BLUE); // un troisième leurre, bien trouvé, qui ne doit pas bouger
    return scene;
  }

  it('retirer un cadre : seul le cadre touché disparaît', () => {
    const result = scan(spacedScene());
    const start = startSelection(result);

    const after = removeFrameAt(result, start, { x: 120, y: 100 });

    const frames = selectionFrames(result, after);
    expect(frames).toHaveLength(SPACED.length - 1);
    expect(frames.some((f) => contains(f, 120, 100))).toBe(false);
    // Un appui à côté de tout cadre ne change rien (pas même l'objet rendu).
    expect(removeFrameAt(result, after, { x: 240, y: 600 })).toBe(after);
    // La sélection de départ n'a pas été modifiée (les écrans la gardent pour « Recommencer »).
    expect(selectionFrames(result, start)).toHaveLength(SPACED.length);
  });

  it('deux leurres qui se touchent : toucher chacun les sépare, là où ils se rejoignent', () => {
    const result = scan(touchingScene());
    expect(result.boxes).toHaveLength(2); // les deux cuillères réunies + le leurre bleu
    let selection = startSelection(result);

    // Premier appui : le cadre commun est repris à la main — encore un seul cadre pour les deux.
    selection = addLureAt(result, selection, { x: 195, y: 290 });
    expect(selectionFrames(result, selection)).toHaveLength(2);
    // Second appui, sur l'autre leurre : deux cadres.
    selection = addLureAt(result, selection, { x: 250, y: 330 });

    const frames = selectionFrames(result, selection);
    expect(frames).toHaveLength(3);
    const manual = frames.filter((f) => f.manual).sort((a, b) => a.x - b.x);
    expect(manual).toHaveLength(2);
    // Chaque cadre couvre SON leurre sur toute sa hauteur, pas la moitié de chacun…
    expect(manual[0].height).toBeGreaterThan(125);
    expect(manual[1].height).toBeGreaterThan(105);
    // …et s'arrête près de la ligne où les deux se touchent (x ≈ 222).
    expect(manual[0].x + manual[0].width).toBeLessThan(240);
    expect(manual[1].x).toBeGreaterThan(205);
    // Le leurre bleu, lui, a gardé le cadre de la proposition.
    expect(frames.find((f) => contains(f, 380, 120))?.manual).toBe(false);
  });

  it('le doigt n\'a pas à viser le milieu du leurre : le résultat est le même', () => {
    const result = scan(touchingScene());
    const precise = [
      { x: 200, y: 300 },
      { x: 244, y: 310 },
    ];
    const clumsy = [
      { x: 186, y: 350 }, // bas du premier, près de son bord
      { x: 256, y: 270 }, // haut du second
    ];
    const framesFor = (points: { x: number; y: number }[]) => {
      let selection = startSelection(result);
      for (const p of points) selection = addLureAt(result, selection, p);
      return selectionFrames(result, selection)
        .filter((f) => f.manual)
        .sort((a, b) => a.x - b.x)
        .map(({ x, y, width, height }) => ({ x, y, width, height }));
    };

    const a = framesFor(clumsy);
    const b = framesFor(precise);
    expect(a).toHaveLength(2);
    for (const index of [0, 1]) {
      for (const key of ['x', 'y', 'width', 'height'] as const) {
        expect(Math.abs(a[index][key] - b[index][key])).toBeLessThanOrEqual(4);
      }
    }
  });

  it('un leurre que l\'analyse ne voit pas reçoit un cadre de taille courante, là où le doigt s\'est posé', () => {
    const result = scan(spacedScene());
    const selection = addLureAt(result, startSelection(result), { x: 240, y: 590 });

    const frames = selectionFrames(result, selection);
    expect(frames).toHaveLength(SPACED.length + 1);
    const added = frames.find((f) => f.manual) as SheetRect;
    expect(contains(added, 240, 590)).toBe(true);
    expect(added.width).toBeGreaterThan(40);
    expect(added.width).toBeLessThan(140);
    // Entièrement dans l'image.
    expect(added.x).toBeGreaterThanOrEqual(0);
    expect(added.y + added.height).toBeLessThanOrEqual(H);
  });

  it('un petit objet écarté par l\'analyse (trop petit) peut être repris d\'un appui', () => {
    const scene = spacedScene();
    ellipse(scene, 240, 190, 5, 4, RED); // une perle, un tout petit leurre
    const result = scan(scene);
    expect(result.boxes).toHaveLength(SPACED.length);

    const selection = addLureAt(result, startSelection(result), { x: 243, y: 192 });

    const added = selectionFrames(result, selection).find((f) => f.manual) as SheetRect;
    expect(contains(added, 240, 190)).toBe(true);
    // Le cadre suit l'objet (agrandi au minimum utile), pas la taille des gros leurres voisins.
    expect(added.width).toBeLessThan(40);
  });

  it('deux appuis au même endroit ne comptent qu\'une fois, et un appui hors de l\'image est ignoré', () => {
    const result = scan(spacedScene());
    const once = addLureAt(result, startSelection(result), { x: 240, y: 590 });

    expect(addLureAt(result, once, { x: 243, y: 592 })).toBe(once);
    expect(addLureAt(result, once, { x: -5, y: 20 })).toBe(once);
    expect(addLureAt(result, once, { x: 100, y: H + 3 })).toBe(once);
  });

  it('un cadre ajouté à la main se retire comme les autres', () => {
    const result = scan(spacedScene());
    const added = addLureAt(result, startSelection(result), { x: 240, y: 590 });

    const removed = removeFrameAt(result, added, { x: 240, y: 590 });

    expect(selectionFrames(result, removed)).toHaveLength(SPACED.length);
    expect(selectionFrames(result, removed).some((f) => f.manual)).toBe(false);
  });

  it('réunir : deux cadres posés sur le même leurre n\'en font plus qu\'un', () => {
    // Palette et corps d'une cuillère tournante dont l'axe, trop fin, n'est pas vu.
    const scene = spacedScene();
    ellipse(scene, 200, 560, 22, 10, GOLD);
    ellipse(scene, 262, 560, 16, 7, RED);
    const result = scan(scene);
    expect(result.boxes).toHaveLength(SPACED.length + 2);
    const start = startSelection(result);

    const joined = joinFramesAt(result, start, { x: 200, y: 560 }, { x: 262, y: 560 });

    const frames = selectionFrames(result, joined);
    expect(frames).toHaveLength(SPACED.length + 1);
    const one = frameUnder(result, joined, { x: 230, y: 560 });
    expect(one).not.toBeNull();
    expect(contains(one as SheetRect, 180, 560)).toBe(true);
    expect(contains(one as SheetRect, 276, 560)).toBe(true);
    // Le même cadre deux fois, ou un appui à côté de tout cadre : rien ne change.
    expect(joinFramesAt(result, start, { x: 200, y: 560 }, { x: 205, y: 562 })).toBe(start);
    expect(joinFramesAt(result, start, { x: 200, y: 560 }, { x: 440, y: 610 })).toBe(start);
    // Le cadre réuni se retire comme les autres.
    expect(selectionFrames(result, removeFrameAt(result, joined, { x: 230, y: 560 }))).toHaveLength(SPACED.length);
  });

  it('réunir deux cadres ajoutés à la main, dans un sens ou dans l\'autre', () => {
    const result = scan(spacedScene());
    let selection = startSelection(result);
    selection = addLureAt(result, selection, { x: 200, y: 590 });
    selection = addLureAt(result, selection, { x: 300, y: 600 });
    selection = addLureAt(result, selection, { x: 430, y: 600 });
    expect(selectionFrames(result, selection)).toHaveLength(SPACED.length + 3);

    for (const [first, second] of [
      [{ x: 200, y: 590 }, { x: 300, y: 600 }],
      [{ x: 300, y: 600 }, { x: 200, y: 590 }],
    ]) {
      const joined = joinFramesAt(result, selection, first, second);
      const frames = selectionFrames(result, joined);
      expect(frames).toHaveLength(SPACED.length + 2);
      // Le troisième cadre ajouté n'a pas bougé.
      expect(frames.some((f) => contains(f, 430, 600))).toBe(true);
      expect(joined.points.filter((p) => !p.off)).toEqual([{ x: 430, y: 600 }]);
      expect(joined.joined).toHaveLength(1);
    }
  });

  describe('RÈGLE : retirer ou réunir des cadres ne change jamais les autres', () => {
    const rectOf = ({ x, y, width, height }: SheetRect) => ({ x, y, width, height });
    const byId = (frames: SheetFrame[]) => new Map(frames.map((f) => [f.id, rectOf(f)]));

    it('un leurre et le plomb qui le touche : séparés d\'un appui chacun, puis le plomb retiré — le cadre du leurre ne le reprend pas', () => {
      const result = scan(touchingScene());
      let selection = startSelection(result);
      selection = addLureAt(result, selection, { x: 195, y: 290 });
      selection = addLureAt(result, selection, { x: 250, y: 330 });
      const before = selectionFrames(result, selection).filter((f) => f.manual).sort((a, b) => a.x - b.x);
      expect(before).toHaveLength(2);

      // Retirer le second (celui de droite).
      selection = removeFrameAt(result, selection, { x: 256, y: 330 });

      const after = selectionFrames(result, selection).filter((f) => f.manual);
      expect(after).toHaveLength(1);
      expect(rectOf(after[0])).toEqual(rectOf(before[0]));
    });

    it('retirer un cadre PROPOSÉ ne fait pas grossir le cadre posé à la main juste à côté', () => {
      const scene = floorScene(W, H);
      ellipse(scene, 200, 250, 60, 22, GOLD);
      ellipse(scene, 200, 340, 60, 22, RED);
      rectangle(scene, 196, 270, 204, 320, BLUE); // les deux se touchent par un passage étroit
      const result = scan(scene);
      expect(result.boxes).toHaveLength(2);
      // Le premier est repris à la main (un appui dessus)…
      let selection = addLureAt(result, startSelection(result), { x: 200, y: 250 });
      const manual = selectionFrames(result, selection).find((f) => f.manual) as SheetFrame;

      // …puis le second, proposé, est retiré.
      selection = removeFrameAt(result, selection, { x: 200, y: 345 });

      const frames = selectionFrames(result, selection);
      expect(frames).toHaveLength(1);
      expect(rectOf(frames[0])).toEqual(rectOf(manual));
    });

    it('ce qui a été retiré revient d\'un appui : un cadre proposé, comme un cadre posé à la main', () => {
      const result = scan(spacedScene());
      const original = frameUnder(result, startSelection(result), { x: 120, y: 100 }) as SheetFrame;

      // Cadre proposé retiré, puis le leurre touché de nouveau (ailleurs que la première fois).
      let selection = removeFrameAt(result, startSelection(result), { x: 120, y: 100 });
      selection = addLureAt(result, selection, { x: 150, y: 104 });
      const back = frameUnder(result, selection, { x: 120, y: 100 }) as SheetFrame;
      expect(back.manual).toBe(true);
      expect(Math.abs(back.width - original.width)).toBeLessThanOrEqual(4);

      // Ce cadre, posé à la main, retiré à son tour, puis le leurre touché à un autre endroit encore.
      selection = removeFrameAt(result, selection, { x: 120, y: 100 });
      expect(frameUnder(result, selection, { x: 120, y: 100 })).toBeNull();
      selection = addLureAt(result, selection, { x: 95, y: 98 });
      const again = selectionFrames(result, selection).filter((f) => contains(f, 120, 100));
      // Un seul cadre, sur le leurre entier — pas une moitié disputée au point retiré.
      expect(again).toHaveLength(1);
      expect(Math.abs(again[0].width - original.width)).toBeLessThanOrEqual(4);
    });

    it('« tout retirer », puis toucher un leurre : son cadre, et seulement le sien', () => {
      const result = scan(spacedScene());
      const cleared = clearSelection(result);
      expect(selectionFrames(result, cleared)).toEqual([]);
      expect(isCorrected(cleared)).toBe(true);
      expect(isCorrected(startSelection(result))).toBe(false);

      const frames = selectionFrames(result, addLureAt(result, cleared, { x: 330, y: 110 }));

      expect(frames).toHaveLength(1);
      expect(contains(frames[0], 330, 110)).toBe(true);
      expect(frames[0].width).toBeLessThan(2 * 55 + 14);
    });

    it('au fil de centaines de corrections au hasard, un cadre retiré ou réuni ne modifie aucun autre cadre', () => {
      // Une scène chargée : leurres espacés, deux qui se touchent, deux reliés par un passage.
      const scene = spacedScene();
      ellipse(scene, 60, 560, 22, 40, RED);
      ellipse(scene, 96, 566, 18, 34, GOLD);
      ellipse(scene, 400, 560, 40, 14, BLUE);
      ellipse(scene, 400, 600, 40, 14, GREEN);
      rectangle(scene, 397, 572, 403, 588, RED);
      const result = scan(scene);

      // Suite pseudo-aléatoire reproductible.
      let seed = 12345;
      const random = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 4294967296;
      };
      const anywhere = () => ({ x: random() * W, y: random() * H });
      const onFrame = (selection: SheetSelection) => {
        const frames = selectionFrames(result, selection);
        if (frames.length === 0) return anywhere();
        const f = frames[Math.floor(random() * frames.length)];
        return { x: f.x + f.width / 2, y: f.y + f.height / 2 };
      };

      let selection = startSelection(result);
      let checked = 0;
      for (let step = 0; step < 300; step += 1) {
        const before = byId(selectionFrames(result, selection));
        const dice = random();
        let next: SheetSelection;
        if (dice < 0.45) {
          next = addLureAt(result, selection, random() < 0.6 ? onFrame(selection) : anywhere());
        } else if (dice < 0.8) {
          next = removeFrameAt(result, selection, onFrame(selection));
        } else {
          next = joinFramesAt(result, selection, onFrame(selection), onFrame(selection));
        }
        if (dice >= 0.45 && next !== selection) {
          // Retrait ou réunion : tout cadre encore là est resté le même.
          const after = byId(selectionFrames(result, next));
          for (const [id, rect] of after) {
            if (before.has(id)) expect(rect).toEqual(before.get(id));
          }
          checked += 1;
        }
        // Les identifiants restent uniques, quoi qu'il arrive.
        const ids = selectionFrames(result, next).map((f) => f.id);
        expect(new Set(ids).size).toBe(ids.length);
        selection = next;
      }
      expect(checked).toBeGreaterThan(40);
    });
  });

  it('un leurre posé SUR le ruban à mesurer : le toucher ne ramasse pas le ruban', () => {
    const scene = floorScene(W, H);
    rectangle(scene, 20, 300, 460, 314, YELLOW);
    ellipse(scene, 240, 293, 30, 10, RED); // il chevauche le ruban : l'analyse les voit comme un seul objet
    const result = scan(scene);
    // Rien n'est proposé (le tout est long et étroit : du décor)…
    expect(result.boxes).toEqual([]);

    // …mais l'utilisateur peut encadrer le leurre d'un appui.
    const selection = addLureAt(result, startSelection(result), { x: 240, y: 290 });

    const frames = selectionFrames(result, selection);
    expect(frames).toHaveLength(1);
    expect(contains(frames[0], 240, 290)).toBe(true);
    // Un cadre de la taille d'un leurre — pas le ruban, long de 440 pixels.
    expect(frames[0].width).toBeLessThan(120);
  });
});

describe('photo de plusieurs leurres : découpe', () => {
  it('le cadre est reporté sur la photo d\'origine, avec une marge', () => {
    const crop = cropRectFor({ x: 100, y: 200, width: 100, height: 40 }, { width: 480, height: 640 }, { width: 3000, height: 4000 });

    // 1 pixel analysé = 6,25 pixels de la photo ; marge = 14 % du grand côté du cadre.
    expect(crop.originX).toBe(Math.floor((100 - 14) * 6.25));
    expect(crop.originY).toBe(Math.floor((200 - 14) * 6.25));
    expect(crop.width).toBe(Math.ceil((200 + 14) * 6.25) - crop.originX);
    expect(crop.height).toBe(Math.ceil((240 + 14) * 6.25) - crop.originY);
  });

  it('la découpe ne sort jamais de la photo', () => {
    const source = { width: 3000, height: 4000 };
    const corner = cropRectFor({ x: 0, y: 0, width: 60, height: 30 }, { width: 480, height: 640 }, source);
    expect(corner.originX).toBe(0);
    expect(corner.originY).toBe(0);

    const far = cropRectFor({ x: 440, y: 610, width: 40, height: 30 }, { width: 480, height: 640 }, source);
    expect(far.originX + far.width).toBe(source.width);
    expect(far.originY + far.height).toBe(source.height);
    expect(far.width).toBeGreaterThan(0);
  });

  it('un tout petit cadre garde une marge suffisante pour une photo lisible', () => {
    const crop = cropRectFor({ x: 200, y: 200, width: 10, height: 8 }, { width: 480, height: 640 }, { width: 480, height: 640 });
    expect(crop.width).toBeGreaterThanOrEqual(10 + 2 * 7);
  });
});
