// Regroupement des prises sur la carte — logique commune aux deux écrans
// (app/(tabs)/map.tsx et map.web.tsx), sans aucune dépendance à la carte
// elle-même : tout ce qui est ici se teste sans appareil.

export type MapPoint = { id: string; species: string; latitude: number; longitude: number };

export type MapRegion = {
  latitude: number;
  longitude: number;
  latitudeDelta: number;
  longitudeDelta: number;
};

export type Cluster<T extends MapPoint = MapPoint> = {
  /** Stable tant que la prise « graine » et l'effectif ne changent pas. */
  id: string;
  latitude: number;
  longitude: number;
  catches: T[];
  speciesCounts: Record<string, number>;
};

/**
 * Sous cette hauteur de vue (en degrés de latitude, ≈ 550 m), la carte est en
 * « vue rapprochée » : chaque prise a sa propre épingle, sauf celles qui se
 * recouvriraient à l'écran.
 */
export const TIGHT_VIEW_LAT_DELTA = 0.005;

/** Vue large : rayon de regroupement = 8 % de la vue. */
const WIDE_RADIUS = 0.08;
/** Vue rapprochée : rayon ≈ la largeur d'une épingle (20 pt sur ~800 pt de haut). */
const PIN_RADIUS = 0.025;
/** Plus petite vue demandée pour ouvrir un groupe (≈ 220 m). */
const OPEN_MIN_DELTA = 0.002;

export function isTightView(latDelta: number): boolean {
  return latDelta < TIGHT_VIEW_LAT_DELTA;
}

/**
 * Arrondit une taille de vue au palier le plus proche (paliers de ~19 %).
 *
 * La carte rapporte une taille légèrement différente après chaque déplacement
 * (la hauteur en degrés d'une vue Mercator varie avec la latitude). Regrouper
 * avec la valeur brute faisait changer la composition des groupes à chaque
 * glissement — donc recréer leurs marqueurs. Avec des paliers, les groupes ne
 * changent que lorsque le zoom change vraiment.
 */
export function quantizeDelta(delta: number): number {
  if (!Number.isFinite(delta) || delta <= 0) return delta;
  return Math.pow(2, Math.round(Math.log2(delta) * 4) / 4);
}

/**
 * Regroupe les prises proches.
 *
 * - Vue large : une prise « graine » absorbe celles situées à moins de 8 % de
 *   la vue (comportement historique).
 * - Vue rapprochée : ne sont regroupées que les prises dont les épingles se
 *   recouvriraient — typiquement plusieurs prises au même poste de pêche.
 *   Avant, elles étaient dessinées l'une sur l'autre et seule celle du dessus
 *   pouvait être ouverte.
 *
 * Coût linéaire (grille) : la composition des groupes ne dépend pas de la
 * partie de la carte affichée.
 */
export function clusterCatches<T extends MapPoint>(
  catches: T[],
  latDelta: number,
  lngDelta: number,
): Cluster<T>[] {
  if (catches.length === 0) return [];

  const tight = isTightView(latDelta);
  const latR = latDelta * (tight ? PIN_RADIUS : WIDE_RADIUS);
  let lngR: number;
  if (tight) {
    // À l'écran, un point couvre la même distance dans les deux axes : on
    // convertit le rayon (en latitude) en degrés de longitude.
    let minLat = Infinity;
    let maxLat = -Infinity;
    for (const c of catches) {
      if (c.latitude < minLat) minLat = c.latitude;
      if (c.latitude > maxLat) maxLat = c.latitude;
    }
    const cos = Math.cos((((minLat + maxLat) / 2) * Math.PI) / 180);
    lngR = latR / Math.max(Math.abs(cos), 0.01);
  } else {
    lngR = lngDelta * WIDE_RADIUS;
  }

  // Taille de vue inutilisable (carte pas encore mesurée) : une épingle par prise
  if (!(latR > 0) || !(lngR > 0) || !Number.isFinite(latR) || !Number.isFinite(lngR)) {
    return catches.map((c) => single(c));
  }

  // Grille de cases de la taille du rayon : les voisines d'une prise sont dans
  // les 9 cases autour de la sienne.
  const cellOf = (c: MapPoint) => [Math.floor(c.latitude / latR), Math.floor(c.longitude / lngR)] as const;
  const grid = new Map<string, T[]>();
  for (const c of catches) {
    const [i, j] = cellOf(c);
    const key = `${i}:${j}`;
    const cell = grid.get(key);
    if (cell) cell.push(c);
    else grid.set(key, [c]);
  }

  const visited = new Set<string>();
  const clusters: Cluster<T>[] = [];
  for (const seed of catches) {
    if (visited.has(seed.id)) continue;
    visited.add(seed.id);
    const members: T[] = [seed];
    const [si, sj] = cellOf(seed);
    for (let i = si - 1; i <= si + 1; i++) {
      for (let j = sj - 1; j <= sj + 1; j++) {
        const cell = grid.get(`${i}:${j}`);
        if (!cell) continue;
        for (const other of cell) {
          if (visited.has(other.id)) continue;
          if (
            Math.abs(other.latitude - seed.latitude) < latR &&
            Math.abs(other.longitude - seed.longitude) < lngR
          ) {
            visited.add(other.id);
            members.push(other);
          }
        }
      }
    }

    if (members.length === 1) {
      clusters.push(single(seed));
      continue;
    }
    let sumLat = 0;
    let sumLng = 0;
    const speciesCounts: Record<string, number> = {};
    for (const m of members) {
      sumLat += m.latitude;
      sumLng += m.longitude;
      speciesCounts[m.species] = (speciesCounts[m.species] ?? 0) + 1;
    }
    clusters.push({
      id: `${seed.id}+${members.length}`,
      latitude: sumLat / members.length,
      longitude: sumLng / members.length,
      catches: members,
      speciesCounts,
    });
  }
  return clusters;
}

function single<T extends MapPoint>(c: T): Cluster<T> {
  return {
    id: c.id,
    latitude: c.latitude,
    longitude: c.longitude,
    catches: [c],
    speciesCounts: { [c.species]: 1 },
  };
}

/** Région qui contient tous les points (null s'il n'y en a aucun). */
export function regionForPoints(
  points: { latitude: number; longitude: number }[],
  { padding = 1.5, minDelta = 0.05 }: { padding?: number; minDelta?: number } = {},
): MapRegion | null {
  if (points.length === 0) return null;
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLng = Infinity;
  let maxLng = -Infinity;
  // (boucle plutôt que Math.min(...liste) : ce dernier échoue au-delà de
  // quelques dizaines de milliers d'éléments)
  for (const p of points) {
    if (p.latitude < minLat) minLat = p.latitude;
    if (p.latitude > maxLat) maxLat = p.latitude;
    if (p.longitude < minLng) minLng = p.longitude;
    if (p.longitude > maxLng) maxLng = p.longitude;
  }
  return {
    latitude: (minLat + maxLat) / 2,
    longitude: (minLng + maxLng) / 2,
    latitudeDelta: Math.max((maxLat - minLat) * padding, minDelta),
    longitudeDelta: Math.max((maxLng - minLng) * padding, minDelta),
  };
}

/**
 * Région à afficher quand on touche un groupe, pour l'OUVRIR.
 *
 * Avant, la vue demandée ne descendait pas sous ~1 km : des prises situées à
 * moins de ~100 m les unes des autres y restaient regroupées, et toucher le
 * groupe une seconde fois ne changeait plus rien. Ici la vue descend assez
 * pour passer en vue rapprochée, où seules les prises superposées restent
 * ensemble (et s'ouvrent alors en liste).
 */
export function clusterOpenRegion(points: { latitude: number; longitude: number }[]): MapRegion | null {
  return regionForPoints(points, { padding: 2.5, minDelta: OPEN_MIN_DELTA });
}

/**
 * Vrai si le point est dans la région, élargie de `margin` fois sa taille de
 * chaque côté. Sert à ne monter que les marqueurs utiles : la carte native
 * redessine chaque marqueur personnalisé en image, même hors de l'écran.
 * Une région inutilisable ne masque jamais rien.
 */
export function isNearRegion(
  point: { latitude: number; longitude: number },
  region: MapRegion,
  margin = 1,
): boolean {
  const { latitude, longitude, latitudeDelta, longitudeDelta } = region;
  if (
    !Number.isFinite(latitude) || !Number.isFinite(longitude) ||
    !(latitudeDelta > 0) || !(longitudeDelta > 0) ||
    !Number.isFinite(latitudeDelta) || !Number.isFinite(longitudeDelta)
  ) {
    return true;
  }
  // Vue à l'échelle d'un continent : le regroupement suffit, et on évite les
  // cas limites (antiméridien, pôles).
  if (latitudeDelta >= 60 || longitudeDelta >= 120) return true;

  const reach = 0.5 + margin;
  if (Math.abs(point.latitude - latitude) > latitudeDelta * reach) return false;
  let dLng = Math.abs(point.longitude - longitude) % 360;
  if (dLng > 180) dLng = 360 - dLng;
  return dLng <= longitudeDelta * reach;
}

/** Prises d'un groupe, de la plus récente à la plus ancienne (ordre de la liste « même endroit »). */
export function sortByRecent<T extends { caught_at: string }>(catches: T[]): T[] {
  return [...catches].sort((a, b) => (a.caught_at < b.caught_at ? 1 : a.caught_at > b.caught_at ? -1 : 0));
}

/** Début de journée (heure locale) : borne « du » d'un filtre de dates. */
export function startOfLocalDay(date: Date): Date {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

/** Fin de journée (heure locale) : borne « au » d'un filtre de dates. */
export function endOfLocalDay(date: Date): Date {
  const d = new Date(date);
  d.setHours(23, 59, 59, 999);
  return d;
}
