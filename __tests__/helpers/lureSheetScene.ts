// Images de synthèse pour les tests de découpe d'une photo de plusieurs leurres :
// un sol gris à grain, éclairé inégalement, sur lequel on pose des formes.
// (Les réglages de lib/lureSheet.ts ont été ajustés sur de vraies photos, qui ne
// sont pas dans le dépôt ; ces scènes en reprennent les pièges un par un.)

export type Scene = { width: number; height: number; data: Uint8Array };
type Colour = [number, number, number];

/** Suite pseudo-aléatoire reproductible (les tests ne dépendent pas du hasard). */
function noise(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296 - 0.5;
  };
}

/** Sol : gris, grain, et une lumière qui baisse d'un coin à l'autre. */
export function floorScene(
  width: number,
  height: number,
  options: { base?: Colour; grain?: number; seed?: number } = {},
): Scene {
  const base = options.base ?? [86, 81, 78];
  const grain = options.grain ?? 10;
  const random = noise(options.seed ?? 7);
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const light = 0.8 + 0.4 * ((x / width + y / height) / 2);
      const g = random() * grain;
      const p = (y * width + x) * 4;
      for (let c = 0; c < 3; c += 1) data[p + c] = Math.max(0, Math.min(255, base[c] * light + g));
      data[p + 3] = 255;
    }
  }
  return { width, height, data };
}

function paint(scene: Scene, x: number, y: number, colour: Colour): void {
  if (x < 0 || y < 0 || x >= scene.width || y >= scene.height) return;
  const p = (y * scene.width + x) * 4;
  scene.data[p] = colour[0];
  scene.data[p + 1] = colour[1];
  scene.data[p + 2] = colour[2];
}

/** Un leurre : ellipse pleine, centrée, demi-axes `rx` et `ry`. */
export function ellipse(scene: Scene, cx: number, cy: number, rx: number, ry: number, colour: Colour): void {
  for (let y = Math.floor(cy - ry); y <= Math.ceil(cy + ry); y += 1) {
    for (let x = Math.floor(cx - rx); x <= Math.ceil(cx + rx); x += 1) {
      if (((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1) paint(scene, x, y, colour);
    }
  }
}

export function rectangle(scene: Scene, x0: number, y0: number, x1: number, y1: number, colour: Colour): void {
  for (let y = y0; y <= y1; y += 1) for (let x = x0; x <= x1; x += 1) paint(scene, x, y, colour);
}

/** Un hameçon, un fil : trait fin. */
export function line(scene: Scene, x0: number, y0: number, x1: number, y1: number, colour: Colour, thickness = 1): void {
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) * 2 + 1;
  for (let k = 0; k <= steps; k += 1) {
    const x = Math.round(x0 + ((x1 - x0) * k) / steps);
    const y = Math.round(y0 + ((y1 - y0) * k) / steps);
    for (let dy = 0; dy < thickness; dy += 1) for (let dx = 0; dx < thickness; dx += 1) paint(scene, x + dx, y + dy, colour);
  }
}

/**
 * Tache de lumière ou d'ombre aux bords doux : la clarté du sol est multipliée,
 * progressivement, sans contour net (reflet d'une lampe : `factor` > 1 ; ombre : < 1).
 */
export function softSpot(scene: Scene, cx: number, cy: number, radius: number, factor: number): void {
  for (let y = Math.max(0, cy - radius); y <= Math.min(scene.height - 1, cy + radius); y += 1) {
    for (let x = Math.max(0, cx - radius); x <= Math.min(scene.width - 1, cx + radius); x += 1) {
      const d = Math.hypot(x - cx, y - cy) / radius;
      if (d >= 1) continue;
      const k = 1 + (factor - 1) * (1 - d * d) ** 2;
      const p = (y * scene.width + x) * 4;
      for (let c = 0; c < 3; c += 1) scene.data[p + c] = Math.max(0, Math.min(255, scene.data[p + c] * k));
    }
  }
}

export const RED: Colour = [190, 40, 35];
export const GOLD: Colour = [175, 130, 40];
export const BLUE: Colour = [40, 90, 190];
export const GREEN: Colour = [60, 150, 60];
export const WHITE: Colour = [225, 222, 215];
export const BLACK: Colour = [12, 11, 12];
export const YELLOW: Colour = [200, 170, 20];
export const STEEL: Colour = [40, 38, 40];
