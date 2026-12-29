// ─── Photo de plusieurs leurres : trouver chaque leurre ──────────────────────
// Le pêcheur a souvent photographié ses leurres par dizaines, posés côte à côte
// sur une table ou sur le sol. Avant de proposer une fiche pour chacun, il faut
// DÉCOUPER la photo : un cadre par leurre.
//
// Tout se fait sur l'appareil, sans réseau et sans IA :
//   1. ce qui n'est pas la surface (le « sol ») : une couleur que le sol n'a pas,
//      un contour net, ou quelque chose de bien plus sombre. Un reflet de lampe
//      (plus clair, sans contour) et une ombre douce restent du sol ;
//   2. les corps : les parties épaisses de ce masque, séparées là où il se
//      resserre — deux leurres reliés par un hameçon ou une ombre font deux corps ;
//   3. chaque corps reprend les parties fines voisines (hameçons, fils, queues),
//      tous à la même vitesse : un hameçon revient au leurre le plus proche ;
//   4. un petit corps collé à un bien plus gros en est un morceau ; des corps en
//      enfilade (palette et corps d'une cuillère tournante) font un seul leurre.
//
// Le résultat est une PROPOSITION : l'utilisateur retire les cadres en trop
// (plombs, émerillons, boîtes) et touche les leurres oubliés ou réunis à tort
// (`addLureAt`, `removeFrameAt`). Les réglages ont été ajustés sur de vraies
// photos (leurres sur un sol peint, avec ruban à mesurer, ombres et reflets).
//
// Module PUR : aucun import React Native. Il reçoit des pixels (RGBA) d'une
// image RÉDUITE (voir lib/lureSheetImage.ts) et rend des rectangles dans les
// pixels de cette image.

export type SheetRect = { x: number; y: number; width: number; height: number };
export type SheetPoint = { x: number; y: number };

/** Ce que l'analyse d'une photo a trouvé. */
export type SheetScan = {
  width: number;
  height: number;
  /** 1 là où la photo montre autre chose que la surface où sont posés les leurres. */
  mask: Uint8Array;
  /**
   * À qui appartient chaque pixel du masque : `k` = cadre proposé n° k-1,
   * `SHEET_SCENERY` = décor (ruban à mesurer, plinthe, objet coupé par le bord),
   * 0 = à personne.
   */
  owner: Uint16Array;
  /**
   * Ce qu'il en « coûte » de traverser chaque pixel du masque, de `SHEET_EASY` (l'intérieur
   * uni d'un objet) à 254 : élevé sur un contour net (la limite entre deux leurres qui
   * se chevauchent) et sur une partie fine (l'hameçon qui en relie deux). Sert à partager
   * un groupe d'objets entre les points touchés par l'utilisateur.
   */
  cost: Uint8Array;
  /** Un cadre par objet trouvé, de haut en bas. */
  boxes: SheetRect[];
};

export const SHEET_SCENERY = 0xffff;
/** Coût de traversée de l'intérieur d'un objet (ni contour, ni partie fine). */
export const SHEET_EASY = 64;

/** Plus grand côté de l'image d'analyse, en pixels : assez pour un petit leurre, peu pour le téléphone. */
export const SHEET_SCAN_EDGE = 640;

// Toutes les longueurs sont des fractions du plus grand côté de l'image (L),
// les surfaces des fractions de son aire : l'analyse ne dépend pas de la taille choisie.
const S = {
  /** Le sol est estimé par cases de cette taille… */
  cell: 1 / 32,
  /** …lissées sur 7 × 7 cases : plus large que le plus gros leurre. */
  cellWindow: 3,
  colourK: 5,
  colourMin: 10,
  edgeK: 6,
  edgeMin: 40,
  /** Plus sombre que cette fraction de la clarté du sol = objet (une ombre douce est à ~0,7). */
  dark: 0.42,
  /** Plus clair que ce multiple de la clarté du sol : objet blanc… ou reflet d'une lampe. */
  bright: 1.6,
  /** …c'est un objet si au moins cette part de son pourtour est un contour net. */
  brightOutline: 0.6,
  /** Un groupe de pixels plus petit est du bruit. */
  speck: 1 / 40000,
  /** Une zone fermée plus petite est l'intérieur d'un objet. Plus grande : du sol entre deux leurres. */
  hole: 0.0015,
  /** Demi-largeur sous laquelle une partie est « fine » (hameçon, fil, ligne). */
  thin: 1 / 260,
  /** Deux corps n'en font qu'un si le passage entre eux est au moins aussi large (× le plus petit). */
  neck: 0.55,
  /** Jusqu'où un corps va chercher ses parties fines. */
  grow: 1 / 20,
  /** Un corps plus petit que cette fraction de son voisin en est un morceau. */
  part: 0.3,
  /** Corps en enfilade : moins de ~25° entre leur axe et la droite qui les relie. */
  lineCos: 0.9,
  elongated: 1.4,
  minArea: 1 / 5000,
  minSide: 1 / 70,
  maxArea: 0.2,
  borderArea: 0.015,
  longSide: 0.4,
  longAspect: 5.5,
  /** Autour d'un point touché : jusqu'où chercher l'objet (le doigt n'est pas précis). */
  touchReach: 0.03,
  /** Le doigt est « sur » un objet déjà encadré à moins de cette distance. */
  touchOn: 0.01,
  /** Depuis le point touché, jusqu'où aller chercher l'intérieur de l'objet. */
  touchSettle: 0.03,
  /** Deux touches plus proches que cela n'en font qu'une. */
  touchSame: 0.015,
  /** Cadre d'un leurre touché que l'analyse ne voit pas : côté par défaut. */
  defaultSide: 0.12,
  minManualSide: 0.03,
  /** Marge laissée autour d'un leurre dans sa photo. */
  cropPad: 0.14,
  cropPadMin: 0.012,
} as const;

// ─── Outils ───────────────────────────────────────────────────────────────────

function median(values: ArrayLike<number>): number {
  if (values.length === 0) return 0;
  const sorted = Float32Array.from(values).sort();
  return sorted[sorted.length >> 1];
}

/** Valeur « sûrement pas du sol » : médiane + k écarts (estimés sans se laisser tromper par les objets). */
function outlierLevel(values: Float32Array, k: number): number {
  const sample: number[] = [];
  for (let i = 0; i < values.length; i += 7) sample.push(values[i]);
  const m = median(sample);
  for (let i = 0; i < sample.length; i += 1) sample[i] = Math.abs(sample[i] - m);
  return m + k * 1.4826 * median(sample);
}

/**
 * Le sol sous les objets : médiane de chaque case, puis médiane des cases
 * voisines (un leurre n'occupe jamais la majorité d'une fenêtre), puis interpolation.
 */
function floorOf(channel: Float32Array, w: number, h: number, cell: number): Float32Array {
  const cw = Math.max(1, Math.ceil(w / cell));
  const ch = Math.max(1, Math.ceil(h / cell));
  const cells = new Float32Array(cw * ch);
  const buf: number[] = [];
  for (let cy = 0; cy < ch; cy += 1) {
    for (let cx = 0; cx < cw; cx += 1) {
      buf.length = 0;
      const x1 = Math.min(w, (cx + 1) * cell);
      const y1 = Math.min(h, (cy + 1) * cell);
      for (let y = cy * cell; y < y1; y += 2) {
        for (let x = cx * cell; x < x1; x += 2) buf.push(channel[y * w + x]);
      }
      cells[cy * cw + cx] = median(buf);
    }
  }
  const smooth = new Float32Array(cw * ch);
  const r = S.cellWindow;
  for (let cy = 0; cy < ch; cy += 1) {
    for (let cx = 0; cx < cw; cx += 1) {
      buf.length = 0;
      for (let dy = -r; dy <= r; dy += 1) {
        const yy = cy + dy;
        if (yy < 0 || yy >= ch) continue;
        for (let dx = -r; dx <= r; dx += 1) {
          const xx = cx + dx;
          if (xx >= 0 && xx < cw) buf.push(cells[yy * cw + xx]);
        }
      }
      smooth[cy * cw + cx] = median(buf);
    }
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const fy = Math.min(ch - 1, Math.max(0, (y + 0.5) / cell - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(ch - 1, y0 + 1);
    const ty = fy - y0;
    for (let x = 0; x < w; x += 1) {
      const fx = Math.min(cw - 1, Math.max(0, (x + 0.5) / cell - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(cw - 1, x0 + 1);
      const tx = fx - x0;
      const top = smooth[y0 * cw + x0] * (1 - tx) + smooth[y0 * cw + x1] * tx;
      const bottom = smooth[y1 * cw + x0] * (1 - tx) + smooth[y1 * cw + x1] * tx;
      out[y * w + x] = top * (1 - ty) + bottom * ty;
    }
  }
  return out;
}

/** Flou léger (3 × 3) : le grain du sol, éclairé de côté par une lampe, ne doit pas compter comme un contour. */
function blur(src: Float32Array, w: number, h: number): Float32Array {
  const out = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const i = y * w + x;
      out[i] =
        (src[i - w - 1] +
          2 * src[i - w] +
          src[i - w + 1] +
          2 * src[i - 1] +
          4 * src[i] +
          2 * src[i + 1] +
          src[i + w - 1] +
          2 * src[i + w] +
          src[i + w + 1]) /
        16;
    }
  }
  return out;
}

/** Groupes de pixels du masque qui se touchent : numéro de groupe par pixel, et taille de chaque groupe. */
function regionsOf(mask: Uint8Array, w: number, h: number): { labels: Int32Array; areas: number[] } {
  const labels = new Int32Array(w * h);
  const areas = [0];
  const stack: number[] = [];
  for (let start = 0; start < mask.length; start += 1) {
    if (!mask[start] || labels[start]) continue;
    const id = areas.length;
    let area = 0;
    labels[start] = id;
    stack.push(start);
    while (stack.length) {
      const i = stack.pop() as number;
      const x = i % w;
      const y = (i - x) / w;
      area += 1;
      for (let dy = -1; dy <= 1; dy += 1) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          const xx = x + dx;
          if (xx < 0 || xx >= w || (dx === 0 && dy === 0)) continue;
          const j = yy * w + xx;
          if (mask[j] && !labels[j]) {
            labels[j] = id;
            stack.push(j);
          }
        }
      }
    }
    areas.push(area);
  }
  return { labels, areas };
}

/** Remplit les zones fermées du masque (qui n'atteignent pas le bord de l'image) d'au plus `maxArea` pixels. */
function fillSmallHoles(mask: Uint8Array, w: number, h: number, maxArea: number): void {
  const seen = new Uint8Array(w * h);
  const stack: number[] = [];
  const region: number[] = [];
  for (let start = 0; start < mask.length; start += 1) {
    if (mask[start] || seen[start]) continue;
    region.length = 0;
    let open = false;
    seen[start] = 1;
    stack.push(start);
    while (stack.length) {
      const i = stack.pop() as number;
      region.push(i);
      const x = i % w;
      const y = (i - x) / w;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) open = true;
      if (x > 0 && !mask[i - 1] && !seen[i - 1]) {
        seen[i - 1] = 1;
        stack.push(i - 1);
      }
      if (x < w - 1 && !mask[i + 1] && !seen[i + 1]) {
        seen[i + 1] = 1;
        stack.push(i + 1);
      }
      if (y > 0 && !mask[i - w] && !seen[i - w]) {
        seen[i - w] = 1;
        stack.push(i - w);
      }
      if (y < h - 1 && !mask[i + w] && !seen[i + w]) {
        seen[i + w] = 1;
        stack.push(i + w);
      }
    }
    if (!open && region.length <= maxArea) for (const i of region) mask[i] = 1;
  }
}

/** Distance de chaque pixel du masque au sol le plus proche, en TIERS de pixel (le bord de l'image compte comme du sol). */
function thicknessOf(mask: Uint8Array, w: number, h: number): Uint16Array {
  const d = new Uint16Array(w * h);
  for (let i = 0; i < d.length; i += 1) d[i] = mask[i] ? 60000 : 0;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      if (!d[i]) continue;
      let v = d[i];
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) v = 3;
      if (x > 0 && d[i - 1] + 3 < v) v = d[i - 1] + 3;
      if (y > 0) {
        if (d[i - w] + 3 < v) v = d[i - w] + 3;
        if (x > 0 && d[i - w - 1] + 4 < v) v = d[i - w - 1] + 4;
        if (x < w - 1 && d[i - w + 1] + 4 < v) v = d[i - w + 1] + 4;
      }
      d[i] = v;
    }
  }
  for (let y = h - 1; y >= 0; y -= 1) {
    for (let x = w - 1; x >= 0; x -= 1) {
      const i = y * w + x;
      if (!d[i]) continue;
      let v = d[i];
      if (x < w - 1 && d[i + 1] + 3 < v) v = d[i + 1] + 3;
      if (y < h - 1) {
        if (d[i + w] + 3 < v) v = d[i + w] + 3;
        if (x < w - 1 && d[i + w + 1] + 4 < v) v = d[i + w + 1] + 4;
        if (x > 0 && d[i + w - 1] + 4 < v) v = d[i + w - 1] + 4;
      }
      d[i] = v;
    }
  }
  return d;
}

// ─── 1. Ce qui n'est pas le sol ───────────────────────────────────────────────

function* notFloor(
  rgba: ArrayLike<number>,
  w: number,
  h: number,
): Generator<void, { mask: Uint8Array; edge: Float32Array; edgeLevel: number }, void> {
  const n = w * h;
  const L = Math.max(w, h);
  const cell = Math.max(8, Math.round(L * S.cell));

  // Clarté, et deux axes de couleur (rouge-vert, jaune-bleu) : une ombre ou un
  // reflet changent la clarté du sol, presque pas sa couleur.
  const luma = new Float32Array(n);
  const ca = new Float32Array(n);
  const cb = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i += 1, p += 4) {
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];
    luma[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    ca[i] = r - g;
    cb[i] = (r + g) / 2 - b;
  }
  const floorL = floorOf(luma, w, h, cell);
  const floorA = floorOf(ca, w, h, cell);
  const floorB = floorOf(cb, w, h, cell);
  yield;

  const colour = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const da = ca[i] - floorA[i];
    const db = cb[i] - floorB[i];
    colour[i] = Math.sqrt(da * da + db * db);
  }

  const soft = blur(blur(luma, w, h), w, h);
  const edge = new Float32Array(n);
  const edgeX = new Float32Array(n);
  const edgeY = new Float32Array(n);
  for (let y = 3; y < h - 3; y += 1) {
    for (let x = 3; x < w - 3; x += 1) {
      const i = y * w + x;
      const gx =
        soft[i - w + 1] + 2 * soft[i + 1] + soft[i + w + 1] - soft[i - w - 1] - 2 * soft[i - 1] - soft[i + w - 1];
      const gy =
        soft[i + w - 1] + 2 * soft[i + w] + soft[i + w + 1] - soft[i - w - 1] - 2 * soft[i - w] - soft[i - w + 1];
      // Rapporté à la clarté du lieu : le même contour est plus faible dans un coin sombre.
      edge[i] = (Math.sqrt(gx * gx + gy * gy) * 80) / Math.max(40, floorL[i]);
      edgeX[i] = gx;
      edgeY[i] = gy;
    }
  }

  const colourLevel = Math.max(S.colourMin, outlierLevel(colour, S.colourK));
  const edgeLevel = Math.max(S.edgeMin, outlierLevel(edge, S.edgeK));
  yield;

  // Un contour flou est large de plusieurs pixels : on n'en garde que la crête (là où il
  // est le plus fort, en travers du contour). Sinon deux leurres posés à quelques
  // millimètres l'un de l'autre se rejoindraient par leurs contours.
  const ridge = new Uint8Array(n);
  for (let y = 3; y < h - 3; y += 1) {
    for (let x = 3; x < w - 3; x += 1) {
      const i = y * w + x;
      const e = edge[i];
      if (e <= edgeLevel) continue;
      const ax = Math.abs(edgeX[i]);
      const ay = Math.abs(edgeY[i]);
      let a: number;
      let b: number;
      if (ax > 2.414 * ay) {
        a = edge[i - 1];
        b = edge[i + 1];
      } else if (ay > 2.414 * ax) {
        a = edge[i - w];
        b = edge[i + w];
      } else if (edgeX[i] * edgeY[i] > 0) {
        a = edge[i - w - 1];
        b = edge[i + w + 1];
      } else {
        a = edge[i - w + 1];
        b = edge[i + w - 1];
      }
      if (e >= a && e >= b) ridge[i] = 1;
    }
  }

  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    if (colour[i] > colourLevel || ridge[i] || luma[i] < S.dark * floorL[i]) mask[i] = 1;
  }

  // Un objet blanc (ou nacré, ou en métal poli) a la couleur du sol, en plus clair —
  // exactement comme le reflet d'une lampe sur un sol peint. Ce qui les distingue :
  // l'objet est cerné d'un contour net, le reflet s'estompe.
  const bright = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) if (luma[i] > S.bright * floorL[i]) bright[i] = 1;
  const glow = regionsOf(bright, w, h);
  const outline = new Float64Array(glow.areas.length);
  const sharp = new Float64Array(glow.areas.length);
  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const i = y * w + x;
      const id = glow.labels[i];
      if (!id) continue;
      if (bright[i - 1] && bright[i + 1] && bright[i - w] && bright[i + w]) continue; // pas au bord de la tache
      outline[id] += 1;
      let strongest = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const e = edge[i + dy * w + dx];
          if (e > strongest) strongest = e;
        }
      }
      if (strongest > edgeLevel) sharp[id] += 1;
    }
  }
  const minBright = Math.max(8, Math.round(0.5 * S.minArea * n));
  for (let i = 0; i < n; i += 1) {
    const id = glow.labels[i];
    if (id && glow.areas[id] >= minBright && sharp[id] >= S.brightOutline * outline[id]) mask[i] = 1;
  }

  const { labels, areas } = regionsOf(mask, w, h);
  const minSpeck = Math.max(4, Math.round(S.speck * n));
  for (let i = 0; i < n; i += 1) if (mask[i] && areas[labels[i]] < minSpeck) mask[i] = 0;
  fillSmallHoles(mask, w, h, S.hole * n);
  return { mask, edge, edgeLevel };
}

// ─── 2 à 4. Un objet par corps ────────────────────────────────────────────────

function objectsIn(
  mask: Uint8Array,
  thick: Uint16Array,
  w: number,
  h: number,
): { boxes: SheetRect[]; owner: Uint16Array } {
  const n = w * h;
  const L = Math.max(w, h);
  const thin = Math.max(4, Math.round(3 * L * S.thin));
  const grow = Math.max(4, Math.round(L * S.grow));

  // 2. Les corps : pixels épais, du plus épais au plus fin. Deux corps qui se
  //    rejoignent ne fusionnent que si le passage est large devant le plus petit.
  let maxThick = 0;
  for (let i = 0; i < n; i += 1) if (thick[i] > maxThick) maxThick = thick[i];
  const buckets: number[][] = [];
  for (let v = 0; v <= maxThick; v += 1) buckets.push([]);
  for (let i = 0; i < n; i += 1) if (thick[i] >= thin) buckets[thick[i]].push(i);

  const body = new Int32Array(n);
  const parent = [0];
  const peak = [0];
  const find = (start: number): number => {
    let i = start;
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  /** Corps qui se touchent sans fusionner (clé « petit-grand »). */
  const contacts = new Set<string>();
  const touch = (a: number, b: number) => contacts.add(a < b ? `${a}-${b}` : `${b}-${a}`);
  const around: number[] = [];
  for (let v = maxThick; v >= thin; v -= 1) {
    for (const i of buckets[v]) {
      const x = i % w;
      const y = (i - x) / w;
      around.length = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          const xx = x + dx;
          if (xx < 0 || xx >= w || (dx === 0 && dy === 0)) continue;
          const b = body[yy * w + xx];
          if (!b) continue;
          const root = find(b);
          if (!around.includes(root)) around.push(root);
        }
      }
      if (around.length === 0) {
        const id = parent.length;
        parent.push(id);
        peak.push(v);
        body[i] = id;
        continue;
      }
      around.sort((a, b) => peak[b] - peak[a]);
      const main = around[0];
      body[i] = main;
      for (let k = 1; k < around.length; k += 1) {
        const other = around[k];
        if (v >= S.neck * peak[other]) parent[other] = main;
        else touch(main, other);
      }
    }
  }

  // 3. Les parties fines reviennent au corps le plus proche (tous avancent d'un pixel à la fois).
  const owner = new Int32Array(n);
  let frontier: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (body[i]) {
      owner[i] = find(body[i]);
      frontier.push(i);
    }
  }
  for (let step = 1; frontier.length > 0 && step <= grow; step += 1) {
    const next: number[] = [];
    for (const i of frontier) {
      const x = i % w;
      const y = (i - x) / w;
      for (let dy = -1; dy <= 1; dy += 1) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          const xx = x + dx;
          if (xx < 0 || xx >= w || (dx === 0 && dy === 0)) continue;
          const j = yy * w + xx;
          if (!mask[j]) continue;
          if (!owner[j]) {
            owner[j] = owner[i];
            next.push(j);
          } else if (owner[j] !== owner[i]) {
            touch(owner[i], owner[j]);
          }
        }
      }
    }
    frontier = next;
  }

  // Forme de chaque corps (pixels épais seulement) : aire, cadre, centre, axe.
  type Shape = {
    area: number;
    sx: number;
    sy: number;
    sxx: number;
    syy: number;
    sxy: number;
    x0: number;
    y0: number;
    x1: number;
    y1: number;
  };
  const count = parent.length;
  const shapes: (Shape | null)[] = new Array(count).fill(null);
  for (let i = 0; i < n; i += 1) {
    if (!body[i]) continue;
    const id = find(body[i]);
    let s = shapes[id];
    if (!s) {
      s = { area: 0, sx: 0, sy: 0, sxx: 0, syy: 0, sxy: 0, x0: w, y0: h, x1: 0, y1: 0 };
      shapes[id] = s;
    }
    const x = i % w;
    const y = (i - x) / w;
    s.area += 1;
    s.sx += x;
    s.sy += y;
    s.sxx += x * x;
    s.syy += y * y;
    s.sxy += x * y;
    if (x < s.x0) s.x0 = x;
    if (x > s.x1) s.x1 = x;
    if (y < s.y0) s.y0 = y;
    if (y > s.y1) s.y1 = y;
  }
  const axisOf = (s: Shape) => {
    const cx = s.sx / s.area;
    const cy = s.sy / s.area;
    const a = s.sxx / s.area - cx * cx;
    const c = s.syy / s.area - cy * cy;
    const b = s.sxy / s.area - cx * cy;
    const t = Math.sqrt(((a - c) / 2) ** 2 + b * b);
    const angle = 0.5 * Math.atan2(2 * b, a - c);
    return {
      cx,
      cy,
      ux: Math.cos(angle),
      uy: Math.sin(angle),
      elongation: Math.sqrt(((a + c) / 2 + t) / Math.max(1e-6, (a + c) / 2 - t)),
    };
  };

  // Ce qui ne peut pas être un leurre (ruban à mesurer, plinthe, boîte, objet coupé
  // par le bord de la photo) : il garde son territoire — rien ne fusionne avec lui —
  // mais ne donne pas de cadre.
  const scenery: boolean[] = new Array(count).fill(false);
  // Un corps n'est jamais plus près du bord de la photo que sa propre demi-largeur.
  const margin = Math.ceil(thin / 3) + 1;
  for (let id = 1; id < count; id += 1) {
    const s = shapes[id];
    if (!s) continue;
    const bw = s.x1 - s.x0 + 1;
    const bh = s.y1 - s.y0 + 1;
    const long = Math.max(bw, bh);
    const short = Math.min(bw, bh);
    const cut = s.x0 <= margin || s.y0 <= margin || s.x1 >= w - 1 - margin || s.y1 >= h - 1 - margin;
    scenery[id] = s.area > S.maxArea * n || cut || (long > S.longSide * L && long / short > S.longAspect);
  }

  // 4. Fusions entre corps qui se touchent.
  const group: number[] = [];
  for (let i = 0; i < count; i += 1) group.push(i);
  const top = (start: number): number => {
    let i = start;
    while (group[i] !== i) {
      group[i] = group[group[i]];
      i = group[i];
    }
    return i;
  };
  const pairs: [number, number][] = [];
  for (const key of contacts) {
    const [a, b] = key.split('-').map(Number).map(find);
    if (a !== b && shapes[a] && shapes[b] && !scenery[a] && !scenery[b]) pairs.push([a, b]);
  }
  const areaOf = (id: number) => (shapes[id] as Shape).area;
  pairs.sort((p, q) => Math.min(areaOf(p[0]), areaOf(p[1])) - Math.min(areaOf(q[0]), areaOf(q[1])));
  for (const [a, b] of pairs) {
    const small = areaOf(a) < areaOf(b) ? a : b;
    const big = small === a ? b : a;
    let join = areaOf(small) < S.part * areaOf(big);
    if (!join) {
      const A = axisOf(shapes[a] as Shape);
      const B = axisOf(shapes[b] as Shape);
      let dx = B.cx - A.cx;
      let dy = B.cy - A.cy;
      const length = Math.hypot(dx, dy) || 1;
      dx /= length;
      dy /= length;
      const inLine = (p: typeof A) => p.elongation < S.elongated || Math.abs(p.ux * dx + p.uy * dy) > S.lineCos;
      join = inLine(A) && inLine(B) && (A.elongation >= S.elongated || B.elongation >= S.elongated);
    }
    if (join) group[top(small)] = top(big);
  }

  // Un cadre par objet.
  type Extent = { x0: number; y0: number; x1: number; y1: number; area: number; core: number };
  const extents = new Map<number, Extent>();
  for (let i = 0; i < n; i += 1) {
    if (!owner[i]) continue;
    const id = top(owner[i]);
    let e = extents.get(id);
    if (!e) {
      e = { x0: w, y0: h, x1: 0, y1: 0, area: 0, core: 0 };
      extents.set(id, e);
    }
    const x = i % w;
    const y = (i - x) / w;
    if (x < e.x0) e.x0 = x;
    if (x > e.x1) e.x1 = x;
    if (y < e.y0) e.y0 = y;
    if (y > e.y1) e.y1 = y;
    e.area += 1;
    if (body[i]) e.core += 1;
  }
  const kept: { id: number; rect: SheetRect }[] = [];
  const sceneryIds = new Set<number>();
  for (const [id, e] of extents) {
    const bw = e.x1 - e.x0 + 1;
    const bh = e.y1 - e.y0 + 1;
    const long = Math.max(bw, bh);
    const short = Math.min(bw, bh);
    const cut = e.x0 === 0 || e.y0 === 0 || e.x1 === w - 1 || e.y1 === h - 1;
    if (
      scenery[id] ||
      e.area > S.maxArea * n ||
      (cut && e.area > S.borderArea * n) ||
      (long > S.longSide * L && long / short > S.longAspect)
    ) {
      sceneryIds.add(id);
    } else if (e.core >= S.minArea * n && short >= L * S.minSide) {
      kept.push({ id, rect: { x: e.x0, y: e.y0, width: bw, height: bh } });
    }
  }
  // De haut en bas, puis de gauche à droite : l'ordre dans lequel les photos seront vérifiées.
  kept.sort(
    (a, b) => a.rect.y + a.rect.height / 2 - (b.rect.y + b.rect.height / 2) || a.rect.x - b.rect.x,
  );
  const indexOf = new Map<number, number>();
  kept.forEach((k, index) => indexOf.set(k.id, index + 1));
  const owners = new Uint16Array(n);
  for (let i = 0; i < n; i += 1) {
    if (!owner[i]) continue;
    const id = top(owner[i]);
    owners[i] = sceneryIds.has(id) ? SHEET_SCENERY : (indexOf.get(id) ?? 0);
  }
  return { boxes: kept.map((k) => k.rect), owner: owners };
}

/** L'analyse, étape par étape : chaque `yield` est un endroit où l'app peut reprendre la main. */
function* scanInSteps(rgba: ArrayLike<number>, width: number, height: number): Generator<void, SheetScan, void> {
  if (!(width > 0 && height > 0) || rgba.length < width * height * 4) {
    throw new Error('image invalide');
  }
  const { mask, edge, edgeLevel } = yield* notFloor(rgba, width, height);
  yield;
  const thick = thicknessOf(mask, width, height);
  const { boxes, owner } = objectsIn(mask, thick, width, height);
  yield;

  // Coût de traversée (voir SheetScan.cost) : le plus fort de « contour net » (1 à quatre
  // fois le seuil des contours) et de « partie fine » (1 pour un fil, 1/4 à trois pixels du bord).
  const cost = new Uint8Array(width * height);
  for (let i = 0; i < cost.length; i += 1) {
    if (!mask[i]) continue;
    const outline = Math.min(1, edge[i] / (4 * edgeLevel));
    const thinness = 1 / (1 + thick[i] / 3);
    cost[i] = Math.max(SHEET_EASY, Math.round(254 * Math.max(outline, thinness)));
  }
  return { width, height, mask, owner, cost, boxes };
}

/**
 * Analyse une photo de plusieurs leurres. `rgba` : 4 octets par pixel, lignes de
 * haut en bas (image réduite : voir `SHEET_SCAN_EDGE`).
 */
export function scanLureSheet(rgba: ArrayLike<number>, width: number, height: number): SheetScan {
  const steps = scanInSteps(rgba, width, height);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/**
 * La même analyse, qui rend la main entre ses étapes (`pause`) : sur un téléphone elle
 * dure quelques secondes, pendant lesquelles l'écran doit continuer de répondre.
 */
export async function scanLureSheetGently(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
  pause: () => Promise<void>,
): Promise<SheetScan> {
  const steps = scanInSteps(rgba, width, height);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    await pause();
  }
}

// ─── Corrections de l'utilisateur ─────────────────────────────────────────────
// Trois gestes, tous d'un simple appui :
//   • toucher un leurre qui n'a pas de cadre — ou chacun des leurres d'un cadre qui
//     en réunit plusieurs : le cadre suit l'objet trouvé sous le doigt, et un groupe
//     d'objets touché en plusieurs points est partagé entre ces points ;
//   • retirer un cadre (plomb, émerillon, boîte) ;
//   • réunir deux cadres posés sur le même leurre (palette et corps d'une cuillère
//     tournante dont l'axe, trop fin, n'a pas été vu).
//
// RÈGLE : retirer ou réunir des cadres ne change JAMAIS les autres cadres. Ce qui
// est retiré reste « à personne » : un cadre voisin ne s'étend pas dessus (sinon on
// ne pourrait pas séparer un leurre du plomb qui le touche).

/** Ce que devient un cadre proposé. */
export type BoxState =
  | 'kept' // gardé tel quel
  | 'taken' // repris à la main : ce qu'il couvrait revient aux points touchés
  | 'removed'; // retiré : ce qu'il couvrait ne revient à personne

/** Un point touché. `off` : son cadre a été retiré — il garde ce qu'il couvrait, sans donner de cadre. */
export type SheetTouch = SheetPoint & { off?: boolean };

export type SheetSelection = {
  /** Pour chaque cadre proposé (`scan.boxes`). */
  boxes: BoxState[];
  /** Points touchés par l'utilisateur : un leurre chacun. Jamais renumérotés. */
  points: SheetTouch[];
  /** Cadres réunis par l'utilisateur : des rectangles fixes (`off` : retiré). Jamais renumérotés. */
  joined: (SheetRect & { off?: boolean })[];
};

/**
 * Un cadre à afficher et à découper. `id` : « a3 » (proposition n° 3), « m0 » (point
 * touché n° 0), « j1 » (cadres réunis n° 1) — il ne change pas tant que le cadre existe.
 */
export type SheetFrame = SheetRect & { id: string; manual: boolean };

/** La proposition telle quelle. */
export function startSelection(scan: SheetScan): SheetSelection {
  return { boxes: scan.boxes.map(() => 'kept'), points: [], joined: [] };
}

/** Plus aucun cadre : l'utilisateur touchera lui-même chaque leurre. */
export function clearSelection(scan: SheetScan): SheetSelection {
  return { boxes: scan.boxes.map(() => 'removed'), points: [], joined: [] };
}

/** L'utilisateur a-t-il changé quelque chose à la proposition ? */
export function isCorrected(selection: SheetSelection): boolean {
  return selection.points.length > 0 || selection.joined.length > 0 || selection.boxes.some((b) => b !== 'kept');
}

const longSide = (scan: SheetScan): number => Math.max(scan.width, scan.height);

/** Ce pixel peut-il entrer dans le cadre d'un point touché ? (ni décor, ni cadre gardé, ni cadre retiré) */
function isFree(scan: SheetScan, selection: SheetSelection, i: number): boolean {
  if (!scan.mask[i]) return false;
  const o = scan.owner[i];
  if (o === 0) return true;
  if (o === SHEET_SCENERY) return false;
  return selection.boxes[o - 1] === 'taken';
}

/** Pixel du masque le plus proche du point (dans le rayon), ou -1. */
function nearestPixel(
  scan: SheetScan,
  point: SheetPoint,
  radius: number,
  accept: (i: number) => boolean,
): number {
  const { width: w, height: h } = scan;
  const px = Math.round(point.x);
  const py = Math.round(point.y);
  let best = -1;
  let bestD = radius * radius + 1;
  for (let y = Math.max(0, py - radius); y <= Math.min(h - 1, py + radius); y += 1) {
    for (let x = Math.max(0, px - radius); x <= Math.min(w - 1, px + radius); x += 1) {
      const d = (x - px) * (x - px) + (y - py) * (y - py);
      if (d < bestD && accept(y * w + x)) {
        bestD = d;
        best = y * w + x;
      }
    }
  }
  return best;
}

function clampRect(scan: SheetScan, x0: number, y0: number, x1: number, y1: number): SheetRect {
  const cx0 = Math.max(0, Math.min(scan.width - 1, Math.round(x0)));
  const cy0 = Math.max(0, Math.min(scan.height - 1, Math.round(y0)));
  const cx1 = Math.max(cx0, Math.min(scan.width - 1, Math.round(x1)));
  const cy1 = Math.max(cy0, Math.min(scan.height - 1, Math.round(y1)));
  return { x: cx0, y: cy0, width: cx1 - cx0 + 1, height: cy1 - cy0 + 1 };
}

/**
 * Partage ce qui est libre entre les points touchés. Rend, pour chaque point (dans
 * l'ordre, retirés compris), son cadre ; et pour chaque pixel, le point qui le tient
 * (`claimed` : n° du point + 1, 0 pour personne).
 *
 * Chaque point s'étend dans l'objet qu'il touche en commençant par ce qui se traverse
 * sans obstacle (l'intérieur uni), et ne franchit un contour net ou une partie fine
 * qu'en dernier. Deux points posés sur deux leurres qui se touchent se rejoignent donc
 * à leur limite — et non à mi-chemin des deux doigts.
 */
function shareAmongPoints(scan: SheetScan, selection: SheetSelection): { rects: SheetRect[]; claimed: Int16Array } {
  const { width: w, height: h, cost } = scan;
  const L = longSide(scan);
  const points = selection.points;
  const claimed = new Int16Array(w * h);
  if (points.length === 0) return { rects: [], claimed };

  const sides = scan.boxes.map((b) => Math.max(b.width, b.height));
  const usual = sides.length >= 3 ? median(sides) : 0;
  // Depuis le point touché, un cadre ne s'étend pas au-delà de la longueur d'un leurre
  // ordinaire de cette photo (il en couvre donc un presque deux fois plus long) : un
  // point posé dans un amas ne ramasse pas tout l'amas.
  const reach = Math.round(usual > 0 ? Math.min(0.3 * L, Math.max(0.06 * L, 0.9 * usual)) : 0.2 * L);
  const side = usual > 0 ? usual : S.defaultSide * L;
  const minSide = S.minManualSide * L;

  const steps = new Uint16Array(w * h);
  const extent = points.map(() => ({ x0: w, y0: h, x1: -1, y1: -1 }));
  // Une file d'attente par coût : on vide toujours la moins coûteuse d'abord.
  const queues: number[][] = [];
  for (let level = 0; level <= 255; level += 1) queues.push([]);

  const settle = Math.round(S.touchSettle * L);
  points.forEach((point, index) => {
    let start = nearestPixel(
      scan,
      point,
      Math.round(S.touchReach * L),
      (i) => !claimed[i] && isFree(scan, selection, i),
    );
    if (start < 0) return;
    // Le doigt se pose n'importe où sur le leurre, parfois sur son bord : le point part
    // de l'intérieur le plus proche (en descendant le coût), pour que tous démarrent ensemble.
    for (let k = 0; k < settle; k += 1) {
      const x = start % w;
      const y = (start - x) / w;
      let best = start;
      for (let dy = -1; dy <= 1; dy += 1) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          const xx = x + dx;
          if (xx < 0 || xx >= w || (dx === 0 && dy === 0)) continue;
          const j = yy * w + xx;
          if (cost[j] < cost[best] && !claimed[j] && isFree(scan, selection, j)) best = j;
        }
      }
      if (best === start) break;
      start = best;
    }
    claimed[start] = index + 1;
    queues[cost[start]].push(start);
  });

  for (let level = SHEET_EASY; level <= 255; level += 1) {
    const queue = queues[level];
    // La file peut s'allonger pendant qu'on la parcourt (premier arrivé, premier servi).
    for (let head = 0; head < queue.length; head += 1) {
      const i = queue[head];
      const x = i % w;
      const y = (i - x) / w;
      const e = extent[claimed[i] - 1];
      if (x < e.x0) e.x0 = x;
      if (x > e.x1) e.x1 = x;
      if (y < e.y0) e.y0 = y;
      if (y > e.y1) e.y1 = y;
      if (steps[i] >= reach) continue;
      for (let dy = -1; dy <= 1; dy += 1) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          const xx = x + dx;
          if (xx < 0 || xx >= w || (dx === 0 && dy === 0)) continue;
          const j = yy * w + xx;
          if (claimed[j] || !isFree(scan, selection, j)) continue;
          claimed[j] = claimed[i];
          steps[j] = steps[i] + 1;
          queues[Math.max(cost[j], level)].push(j);
        }
      }
    }
  }

  const rects = points.map((point, index) => {
    const e = extent[index];
    if (e.x1 < 0) {
      // Rien de visible sous le doigt (leurre peu contrasté) : un cadre de taille courante.
      return clampRect(scan, point.x - side / 2, point.y - side / 2, point.x + side / 2, point.y + side / 2);
    }
    // Jamais plus petit qu'un petit leurre : un point posé sur un détail donne quand même une photo utilisable.
    const growX = Math.max(0, (minSide - (e.x1 - e.x0 + 1)) / 2);
    const growY = Math.max(0, (minSide - (e.y1 - e.y0 + 1)) / 2);
    return clampRect(scan, e.x0 - growX, e.y0 - growY, e.x1 + growX, e.y1 + growY);
  });
  return { rects, claimed };
}

/** Les cadres actuels : ceux de la proposition encore gardés, ceux des points touchés, les cadres réunis. */
export function selectionFrames(scan: SheetScan, selection: SheetSelection): SheetFrame[] {
  const frames: SheetFrame[] = [];
  scan.boxes.forEach((box, index) => {
    if (selection.boxes[index] === 'kept') frames.push({ ...box, id: `a${index}`, manual: false });
  });
  shareAmongPoints(scan, selection).rects.forEach((rect, index) => {
    if (!selection.points[index].off) frames.push({ ...rect, id: `m${index}`, manual: true });
  });
  selection.joined.forEach(({ x, y, width, height, off }, index) => {
    if (!off) frames.push({ x, y, width, height, id: `j${index}`, manual: true });
  });
  return frames.sort((a, b) => a.y + a.height / 2 - (b.y + b.height / 2) || a.x - b.x);
}

/** Le cadre sous le doigt (le plus petit, si plusieurs se recouvrent), ou null. */
export function frameAt(scan: SheetScan, selection: SheetSelection, point: SheetPoint): SheetFrame | null {
  const slack = 0.008 * longSide(scan);
  return (
    selectionFrames(scan, selection)
      .filter(
        (f) =>
          point.x >= f.x - slack &&
          point.x <= f.x + f.width + slack &&
          point.y >= f.y - slack &&
          point.y <= f.y + f.height + slack,
      )
      .sort((a, b) => a.width * a.height - b.width * b.height)[0] ?? null
  );
}

/**
 * La sélection sans le cadre `id` (« a3 », « m0 », « j1 »). Ce que le cadre couvrait
 * ne revient à personne : les autres cadres ne bougent pas.
 */
function withoutFrame(selection: SheetSelection, id: string): SheetSelection {
  const index = Number(id.slice(1));
  switch (id[0]) {
    case 'm':
      return { ...selection, points: selection.points.map((p, i) => (i === index ? { ...p, off: true } : p)) };
    case 'j':
      return { ...selection, joined: selection.joined.map((r, i) => (i === index ? { ...r, off: true } : r)) };
    default: {
      const boxes = selection.boxes.slice();
      boxes[index] = 'removed';
      return { ...selection, boxes };
    }
  }
}

/**
 * « Il y a un leurre ici. » Le cadre suit l'objet trouvé sous le doigt.
 *  • Sur un objet encadré par la proposition (cadre gardé ou retiré) : ce cadre est
 *    repris à la main — toucher chacun des leurres d'un cadre qui en réunit plusieurs
 *    le partage entre eux.
 *  • Sur ce que couvrait un point retiré : ce point laisse la place au nouveau.
 */
export function addLureAt(scan: SheetScan, selection: SheetSelection, point: SheetPoint): SheetSelection {
  const L = longSide(scan);
  const same = S.touchSame * L;
  if (point.x < 0 || point.y < 0 || point.x >= scan.width || point.y >= scan.height) return selection;
  const near = (p: SheetPoint) => Math.hypot(p.x - point.x, p.y - point.y) < same;
  if (selection.points.some((p) => !p.off && near(p))) return selection; // deux appuis au même endroit
  const fresh: SheetTouch = { x: point.x, y: point.y };

  // Un point retiré, touché de nouveau au même endroit : il revient.
  const again = selection.points.findIndex((p) => p.off && near(p));
  if (again >= 0) {
    return { ...selection, points: selection.points.map((p, i) => (i === again ? fresh : p)) };
  }

  // Qu'y a-t-il sous le doigt ?
  const under = nearestPixel(scan, point, Math.max(2, Math.round(S.touchOn * L)), (i) => scan.mask[i] === 1);
  if (under >= 0) {
    const o = scan.owner[under];
    if (o > 0 && o !== SHEET_SCENERY && selection.boxes[o - 1] !== 'taken') {
      const boxes = selection.boxes.slice();
      boxes[o - 1] = 'taken';
      return { ...selection, boxes, points: [...selection.points, fresh] };
    }
    if (selection.points.some((p) => p.off)) {
      const holder = shareAmongPoints(scan, selection).claimed[under] - 1;
      if (holder >= 0 && selection.points[holder].off) {
        return { ...selection, points: selection.points.map((p, i) => (i === holder ? fresh : p)) };
      }
    }
  }
  return { ...selection, points: [...selection.points, fresh] };
}

/** Retire le cadre touché (le plus petit, si plusieurs se recouvrent). Sans cadre sous le doigt : rien ne change. */
export function removeFrameAt(scan: SheetScan, selection: SheetSelection, point: SheetPoint): SheetSelection {
  const hit = frameAt(scan, selection, point);
  return hit ? withoutFrame(selection, hit.id) : selection;
}

/**
 * Réunit les cadres touchés en `first` et en `second` : un seul cadre, qui les couvre
 * tous les deux. Sans deux cadres DIFFÉRENTS sous les doigts : rien ne change.
 */
export function joinFramesAt(
  scan: SheetScan,
  selection: SheetSelection,
  first: SheetPoint,
  second: SheetPoint,
): SheetSelection {
  const a = frameAt(scan, selection, first);
  const b = frameAt(scan, selection, second);
  if (!a || !b || a.id === b.id) return selection;
  const x0 = Math.min(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const x1 = Math.max(a.x + a.width, b.x + b.width);
  const y1 = Math.max(a.y + a.height, b.y + b.height);
  const next = withoutFrame(withoutFrame(selection, a.id), b.id);
  return { ...next, joined: [...next.joined, { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }] };
}

// ─── Découpe ──────────────────────────────────────────────────────────────────

export type SheetCrop = { originX: number; originY: number; width: number; height: number };

/**
 * Rectangle à découper dans la photo d'ORIGINE (`source`, en pixels) pour un
 * cadre mesuré sur l'image d'analyse : le cadre, plus une marge — un hameçon
 * qui dépasse un peu reste sur la photo, et le leurre n'est pas collé au bord.
 */
export function cropRectFor(
  frame: SheetRect,
  scan: { width: number; height: number },
  source: { width: number; height: number },
): SheetCrop {
  const L = Math.max(scan.width, scan.height);
  const pad = Math.max(S.cropPad * Math.max(frame.width, frame.height), S.cropPadMin * L);
  const kx = source.width / scan.width;
  const ky = source.height / scan.height;
  const x0 = Math.max(0, Math.floor((frame.x - pad) * kx));
  const y0 = Math.max(0, Math.floor((frame.y - pad) * ky));
  const x1 = Math.min(source.width, Math.ceil((frame.x + frame.width + pad) * kx));
  const y1 = Math.min(source.height, Math.ceil((frame.y + frame.height + pad) * ky));
  return { originX: x0, originY: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) };
}
