import {
  TIGHT_VIEW_LAT_DELTA,
  clusterCatches,
  clusterOpenRegion,
  endOfLocalDay,
  isNearRegion,
  isTightView,
  quantizeDelta,
  regionForPoints,
  sortByRecent,
  startOfLocalDay,
  type MapPoint,
  type MapRegion,
} from '@/lib/mapClusters';

const pt = (id: string, latitude: number, longitude: number, species = 'Doré jaune'): MapPoint => ({
  id, species, latitude, longitude,
});

/** Mètres → degrés de latitude. */
const m = (metres: number) => metres / 111_320;

/**
 * Ce que la carte affiche réellement quand on lui demande une région : elle la
 * fait tenir dans l'écran, donc l'une des deux dimensions déborde. Ici un
 * téléphone tenu à la verticale (carte ~2 fois plus haute que large) à 47° N.
 */
function shownOnPhone(requested: MapRegion): MapRegion {
  const aspect = 1.9; // hauteur / largeur de la carte
  const cos = Math.cos((requested.latitude * Math.PI) / 180);
  const latFromWidth = requested.longitudeDelta * cos * aspect;
  const latitudeDelta = Math.max(requested.latitudeDelta, latFromWidth);
  return { ...requested, latitudeDelta, longitudeDelta: latitudeDelta / (cos * aspect) };
}

describe('regroupement : vue large', () => {
  it('regroupe les prises proches et compte les espèces', () => {
    const clusters = clusterCatches(
      [pt('a', 47.0, -71.0), pt('b', 47.01, -71.01, 'Brochet'), pt('c', 48.5, -72.5)],
      2, 2,
    );
    expect(clusters).toHaveLength(2);
    const [big, alone] = clusters;
    expect(big.catches.map((c) => c.id)).toEqual(['a', 'b']);
    expect(big.speciesCounts).toEqual({ 'Doré jaune': 1, Brochet: 1 });
    expect(big.latitude).toBeCloseTo(47.005);
    expect(alone.id).toBe('c'); // prise seule : son identifiant
    expect(alone.catches).toHaveLength(1);
  });

  it('chaque prise appartient à un groupe et un seul', () => {
    const many = Array.from({ length: 500 }, (_, i) =>
      pt(`p${i}`, 46 + ((i * 37) % 200) / 100, -73 + ((i * 53) % 300) / 100));
    for (const delta of [8, 1, 0.1, 0.01, 0.001]) {
      const clusters = clusterCatches(many, delta, delta);
      const ids = clusters.flatMap((c) => c.catches.map((x) => x.id));
      expect(ids).toHaveLength(500);
      expect(new Set(ids).size).toBe(500);
      expect(new Set(clusters.map((c) => c.id)).size).toBe(clusters.length); // clés React uniques
    }
  });

  it('reste rapide avec beaucoup de prises (coût linéaire)', () => {
    const many = Array.from({ length: 20_000 }, (_, i) =>
      pt(`p${i}`, 45 + ((i * 7919) % 100_000) / 20_000, -75 + ((i * 104_729) % 100_000) / 10_000));
    const started = Date.now();
    const clusters = clusterCatches(many, 0.004, 0.004); // vue rapprochée : presque autant de groupes que de prises
    expect(Date.now() - started).toBeLessThan(1500);
    expect(clusters.length).toBeGreaterThan(10_000);
  });

  it('une taille de vue inutilisable (carte pas encore mesurée) ne fait rien disparaître', () => {
    const points = [pt('a', 47, -71), pt('b', 47, -71)];
    for (const delta of [0, NaN]) {
      const clusters = clusterCatches(points, delta, delta);
      expect(clusters.flatMap((c) => c.catches)).toHaveLength(2);
      for (const c of clusters) expect(Number.isFinite(c.latitude)).toBe(true);
    }
  });
});

describe('regroupement : vue rapprochée', () => {
  it('une épingle par prise quand elles sont distinctes à l\'écran', () => {
    const clusters = clusterCatches([pt('a', 47, -71), pt('b', 47 + m(40), -71)], 0.003, 0.003);
    expect(clusters.map((c) => c.catches.length)).toEqual([1, 1]);
  });

  it('RÉGRESSION : des prises au même poste de pêche forment UN groupe (avant : épingles superposées)', () => {
    const clusters = clusterCatches(
      [pt('a', 47, -71), pt('b', 47 + m(3), -71), pt('c', 47 + m(2), -71 + m(2)), pt('d', 47 + m(60), -71)],
      0.003, 0.003,
    );
    expect(clusters.map((c) => c.catches.length).sort()).toEqual([1, 3]);
  });

  it('au zoom maximal, des prises à quelques mètres redeviennent distinctes', () => {
    const clusters = clusterCatches([pt('a', 47, -71), pt('b', 47 + m(5), -71)], 0.0007, 0.0005);
    expect(clusters).toHaveLength(2);
  });
});

describe('ouvrir un groupe', () => {
  // Trois prises à moins de 40 m les unes des autres : le cas d'un bon coin de pêche
  const spot = [pt('a', 46.9412, -71.3871), pt('b', 46.94145, -71.3872), pt('c', 46.9410, -71.3869)];

  it('RÉGRESSION : toucher un groupe serré l\'ouvre (avant : la vue restait à ~1 km et le groupe ne s\'ouvrait jamais)', () => {
    // Vue de départ : le lac entier → un seul groupe
    expect(clusterCatches(spot, 0.2, 0.2)).toHaveLength(1);

    const requested = clusterOpenRegion(spot)!;
    const shown = shownOnPhone(requested);
    expect(isTightView(shown.latitudeDelta)).toBe(true);

    const after = clusterCatches(spot, quantizeDelta(shown.latitudeDelta), quantizeDelta(shown.longitudeDelta));
    expect(after).toHaveLength(3);
  });

  it('un groupe étendu est simplement cadré, avec de la marge', () => {
    const wide = [pt('a', 46.9, -71.4), pt('b', 47.1, -71.0)];
    const region = clusterOpenRegion(wide)!;
    expect(region.latitudeDelta).toBeCloseTo(0.5);
    expect(region.longitudeDelta).toBeCloseTo(1.0);
    // … et il se sépare bien à cette échelle
    const shown = shownOnPhone(region);
    expect(clusterCatches(wide, shown.latitudeDelta, shown.longitudeDelta)).toHaveLength(2);
  });

  it('la vue demandée passe en vue rapprochée sur tout appareil (téléphone, tablette, équateur)', () => {
    const region = clusterOpenRegion([pt('a', 0, 0), pt('b', 0, 0)])!;
    for (const aspect of [0.6, 1, 1.9, 2.3]) {
      const latShown = Math.max(region.latitudeDelta, region.longitudeDelta * aspect);
      expect(latShown).toBeLessThan(TIGHT_VIEW_LAT_DELTA);
    }
  });
});

describe('paliers de zoom', () => {
  it('un simple glissement de la carte ne change pas la taille de regroupement', () => {
    // Même zoom, vue déplacée de 30 km vers le nord : la hauteur rapportée varie de ~1 %
    expect(quantizeDelta(0.5)).toBe(quantizeDelta(0.5 * 1.01));
    expect(quantizeDelta(0.5)).toBe(quantizeDelta(0.5 * 0.99));
  });

  it('un vrai changement de zoom change de palier', () => {
    expect(quantizeDelta(0.5)).not.toBe(quantizeDelta(1));
    expect(quantizeDelta(0.5)).not.toBe(quantizeDelta(0.35));
  });

  it('le palier reste proche de la valeur réelle', () => {
    for (const delta of [0.0007, 0.0049, 0.0051, 0.3, 8, 120]) {
      const q = quantizeDelta(delta);
      expect(q / delta).toBeGreaterThan(0.9);
      expect(q / delta).toBeLessThan(1.1);
    }
    expect(quantizeDelta(8)).toBe(8); // vue initiale
  });

  it('laisse passer une valeur inutilisable sans planter', () => {
    expect(quantizeDelta(0)).toBe(0);
    expect(Number.isNaN(quantizeDelta(NaN))).toBe(true);
  });
});

describe('marqueurs à monter (proches de la vue)', () => {
  const view: MapRegion = { latitude: 47, longitude: -71, latitudeDelta: 0.01, longitudeDelta: 0.01 };

  it('garde ce qui est à l\'écran et une marge d\'un écran autour', () => {
    expect(isNearRegion({ latitude: 47.004, longitude: -71.004 }, view)).toBe(true); // à l'écran
    expect(isNearRegion({ latitude: 47.014, longitude: -71 }, view)).toBe(true); // un écran plus haut
    expect(isNearRegion({ latitude: 47.016, longitude: -71 }, view)).toBe(false);
    expect(isNearRegion({ latitude: 47, longitude: -71.016 }, view)).toBe(false);
    expect(isNearRegion({ latitude: 48.9, longitude: -72.3 }, view)).toBe(false); // un autre lac
  });

  it('ne masque JAMAIS rien si la région est inutilisable', () => {
    const far = { latitude: 10, longitude: 100 };
    expect(isNearRegion(far, { ...view, latitudeDelta: 0 })).toBe(true);
    expect(isNearRegion(far, { ...view, longitudeDelta: NaN })).toBe(true);
    expect(isNearRegion(far, { ...view, latitude: NaN })).toBe(true);
  });

  it('vue à l\'échelle d\'un continent : tout est gardé', () => {
    expect(isNearRegion({ latitude: -30, longitude: 150 }, { latitude: 47, longitude: -71, latitudeDelta: 90, longitudeDelta: 180 })).toBe(true);
  });

  it('tient compte du passage de la ligne de changement de date', () => {
    const pacific: MapRegion = { latitude: 0, longitude: 179.99, latitudeDelta: 0.1, longitudeDelta: 0.1 };
    expect(isNearRegion({ latitude: 0, longitude: -179.99 }, pacific)).toBe(true);
  });
});

describe('cadrage et dates', () => {
  it('cadre tous les points, avec une taille minimale', () => {
    expect(regionForPoints([])).toBeNull();
    expect(regionForPoints([pt('a', 47, -71)])).toEqual({
      latitude: 47, longitude: -71, latitudeDelta: 0.05, longitudeDelta: 0.05,
    });
    const region = regionForPoints([pt('a', 46, -72), pt('b', 48, -70)])!;
    expect(region).toMatchObject({ latitude: 47, longitude: -71, latitudeDelta: 3, longitudeDelta: 3 });
  });

  it('ne plante pas avec un très grand nombre de points', () => {
    const many = Array.from({ length: 200_000 }, (_, i) => pt(`p${i}`, 45 + (i % 100) / 100, -73));
    expect(regionForPoints(many)?.latitude).toBeCloseTo(45.495);
  });

  it('bornes d\'un filtre de dates : journées entières, heure locale', () => {
    const picked = new Date(2026, 5, 1, 15, 42, 7); // 1er juin, 15 h 42 — l'heure du moment où l'on choisit
    expect(startOfLocalDay(picked)).toEqual(new Date(2026, 5, 1, 0, 0, 0, 0));
    expect(endOfLocalDay(picked)).toEqual(new Date(2026, 5, 1, 23, 59, 59, 999));
    expect(picked.getHours()).toBe(15); // la date d'origine n'est pas modifiée
  });

  it('prises d\'un même endroit : la plus récente d\'abord', () => {
    const list = [
      { id: 'vieux', caught_at: '2025-07-01T10:00:00.000Z' },
      { id: 'recent', caught_at: '2026-06-03T10:00:00.000Z' },
      { id: 'milieu', caught_at: '2026-06-01T10:00:00.000Z' },
    ];
    expect(sortByRecent(list).map((c) => c.id)).toEqual(['recent', 'milieu', 'vieux']);
    expect(list[0].id).toBe('vieux'); // liste d'origine intacte
  });
});
