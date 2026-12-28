import type { CachedCatch } from '@/lib/catchCache';

// ─── Leurres : types et logique pure ──────────────────────────────────────────
// Ce fichier ne fait AUCUN appel réseau et n'importe rien de React Native :
// uniquement des types, des règles de calcul et de la mise en forme.
// (Les appels Supabase sont dans lib/lureCatalog.ts et lib/lureStorage.ts.)
//
// Trois notions à ne pas confondre :
//   • fiche du catalogue (CatalogLure)  → partagée entre tous les utilisateurs
//   • leurre de ma boîte (UserLure)     → privé, peut pointer vers une fiche
//   • nom dans mes prises               → UserLure.name, le texte copié dans catches.lure

// ─── Catégories ───────────────────────────────────────────────────────────────
// DONNÉES stockées en français (comme les espèces) — ne jamais les traduire.
// Doit rester identique à la contrainte `lure_catalog_category` du script SQL.
export const LURE_CATEGORIES = [
  'Cuillère tournante',
  'Cuillère ondulante',
  'Poisson nageur',
  'Surface',
  'Jig',
  'Leurre souple',
  'Mouche',
  'Naturel',
  'Autre',
] as const;

// ─── Limites (identiques aux contraintes CHECK du script SQL) ─────────────────
export const LURE_LIMITS = {
  brand: 60,
  model: 80,
  size: 40,
  color: 60,
  usageNotes: 600,
  maxDepthM: 150,
  maxSpeedKmh: 40,
  maxSpecies: 12,
} as const;

// ─── Types ────────────────────────────────────────────────────────────────────

/** Une fiche du catalogue commun (table `lure_catalog`). */
export type CatalogLure = {
  id: string;
  brand: string | null;
  model: string;
  size_label: string | null;
  color_name: string | null;
  /** Calculé par la base : marque + modèle + grosseur + couleur. */
  display_name: string;
  category: string | null;
  /** Profondeur visée, en mètres (stockage canonique, affichée en pieds). */
  depth_min_m: number | null;
  depth_max_m: number | null;
  /** Vitesse de traîne visée, en km/h. */
  speed_min_kmh: number | null;
  speed_max_kmh: number | null;
  target_species: string[];
  usage_notes: string | null;
  specs_source: 'ai' | 'user';
  /** false = proposé par l'IA, pas encore confirmé par une personne. */
  specs_verified: boolean;
  /** Chemin dans le bucket public `lure-media` (jamais une URL externe). */
  photo_path: string | null;
  created_by: string | null;
  status: 'active' | 'merged' | 'hidden';
};

/** Colonnes lues dans `lure_catalog` (les colonnes techniques ne sont pas chargées). */
export const CATALOG_LURE_COLUMNS: string =
  'id, brand, model, size_label, color_name, display_name, category, ' +
  'depth_min_m, depth_max_m, speed_min_kmh, speed_max_kmh, target_species, ' +
  'usage_notes, specs_source, specs_verified, photo_path, created_by, status';

/**
 * Ce que le formulaire de leurre produit. Unités canoniques (mètres, km/h).
 * Les champs « fiche » (marque → conseil) sont ignorés quand la fiche n'est pas
 * modifiable par l'utilisateur.
 */
export type LureDraft = {
  /** Nom dans ma boîte — le texte enregistré dans les prises. */
  name: string;
  brand: string | null;
  model: string | null;
  size: string | null;
  color: string | null;
  category: string | null;
  depthMinM: number | null;
  depthMaxM: number | null;
  speedMinKmh: number | null;
  speedMaxKmh: number | null;
  targetSpecies: string[];
  /** Conseil d'utilisation — partagé avec la fiche. */
  usageNotes: string | null;
  /** Notes personnelles — toujours privées. */
  notes: string | null;
  /**
   * undefined = photo inchangée · null = photo retirée · texte = nouvelle photo
   * (URI locale à téléverser).
   */
  localPhotoUri: string | null | undefined;
};

/**
 * Valeurs proposées pour une nouvelle fiche (ex. par l'IA à partir d'une photo) :
 * le formulaire s'ouvre pré-rempli, tout reste modifiable. Unités de stockage
 * (mètres, km/h) ; un texte vide ou null = rien de proposé.
 */
export type LurePrefill = {
  brand: string;
  model: string;
  size: string;
  color: string;
  category: string | null;
  depthMinM: number | null;
  depthMaxM: number | null;
  speedMinKmh: number | null;
  speedMaxKmh: number | null;
  targetSpecies: string[];
  usageNotes: string;
};

/** Signature de la fonction de traduction fournie par useSettings(). */
export type Translate = (key: string, vars?: Record<string, string | number>) => string;

// ─── Normalisation du texte ───────────────────────────────────────────────────

const ACCENTS_FROM = 'àâäáãåçéèêëíìîïñóòôöõúùûüýÿÀÂÄÁÃÅÇÉÈÊËÍÌÎÏÑÓÒÔÖÕÚÙÛÜÝ';
const ACCENTS_TO = 'aaaaaaceeeeiiiinooooouuuuyyaaaaaaceeeeiiiinooooouuuuy';

const ACCENT_MAP: Record<string, string> = (() => {
  const map: Record<string, string> = {};
  for (let i = 0; i < ACCENTS_FROM.length; i++) map[ACCENTS_FROM[i]] = ACCENTS_TO[i];
  return map;
})();

/**
 * Minuscules, sans accents, tout ce qui n'est pas a-z / 0-9 devient un espace.
 * Même règle que la fonction SQL `lure_norm` (même table de caractères) : sert à
 * la recherche et à la détection des doublons.
 *   « Cuillère  Mepps Aglia #3 » → « cuillere mepps aglia 3 »
 */
export function normalizeLureText(text: string | null | undefined): string {
  let s = (text ?? '').normalize('NFC').toLowerCase();
  s = s.replace(/œ/g, 'oe').replace(/æ/g, 'ae');
  let out = '';
  for (const ch of s) out += ACCENT_MAP[ch] ?? ch;
  return out.replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Nettoie un texte saisi : forme Unicode composée, espaces superflus retirés. */
export function cleanText(text: string | null | undefined): string {
  return (text ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
}

/** Comme cleanText, mais retourne null si le texte est vide. */
export function cleanOrNull(text: string | null | undefined): string | null {
  const s = cleanText(text);
  return s === '' ? null : s;
}

/**
 * Nom complet d'une fiche : marque + modèle + grosseur + couleur.
 * Même règle que la fonction SQL `lure_display_name`.
 */
export function composeLureName(
  brand: string | null | undefined,
  model: string | null | undefined,
  size: string | null | undefined,
  color: string | null | undefined,
): string {
  return [brand, model, size, color]
    .map((part) => part ?? '')
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Clé d'identité d'une fiche : le nom normalisé sans espaces. Deux fiches actives
 * ne peuvent pas partager la même clé (c'est la base qui l'impose).
 *   « Rapala X-Rap 10 cm Perch » et « rapala xrap 10cm perch » → même clé
 */
export function lureIdentityKey(
  brand: string | null | undefined,
  model: string | null | undefined,
  size: string | null | undefined,
  color: string | null | undefined,
): string {
  return normalizeLureText(composeLureName(brand, model, size, color)).replace(/ /g, '');
}

// ─── Unités ───────────────────────────────────────────────────────────────────
// Profondeur : stockée en mètres, saisie et affichée en pieds (mêmes facteurs
// que le formulaire de prise). Vitesse : km/h partout.

export const feetToMeters = (feet: number): number => feet * 0.3048;
export const metersToFeet = (meters: number): number => meters * 3.28084;

/** 1 décimale au maximum, sans « .0 » : 8 → « 8 », 2.54 → « 2.5 ». */
export function formatNumber(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/**
 * Lit un nombre saisi au clavier. Accepte la virgule décimale (« 2,5 »).
 * Retourne null pour un champ vide, NaN pour un texte qui n'est pas un nombre.
 */
export function parseDecimalInput(text: string | null | undefined): number | null {
  const s = (text ?? '').trim().replace(',', '.');
  if (s === '') return null;
  if (!/^\d+(\.\d*)?$|^\.\d+$/.test(s)) return NaN;
  return parseFloat(s);
}

// ─── Mise en forme des caractéristiques ───────────────────────────────────────

function formatRange(min: number | null, max: number | null, unit: string): string | null {
  if (min == null && max == null) return null;
  if (min != null && max != null) {
    const a = formatNumber(min);
    const b = formatNumber(max);
    return a === b ? `${a} ${unit}` : `${a}–${b} ${unit}`;
  }
  if (min != null) return `≥ ${formatNumber(min)} ${unit}`;
  return `≤ ${formatNumber(max as number)} ${unit}`;
}

/** « 8–15 pi », « ≥ 8 pi », « ≤ 15 pi » ou null si aucune profondeur n'est connue. */
export function formatDepthRange(
  minM: number | null | undefined,
  maxM: number | null | undefined,
  t: Translate,
): string | null {
  return formatRange(
    minM != null ? metersToFeet(minM) : null,
    maxM != null ? metersToFeet(maxM) : null,
    t('unit.ft'),
  );
}

/** « 3–5 km/h », « ≥ 3 km/h », « ≤ 5 km/h » ou null. */
export function formatSpeedRange(
  minKmh: number | null | undefined,
  maxKmh: number | null | undefined,
  t: Translate,
): string | null {
  return formatRange(minKmh ?? null, maxKmh ?? null, t('unit.kmh'));
}

/** « Doré jaune, Brochet +2 » (les `max` premières espèces, puis le reste en nombre). */
export function formatSpeciesList(species: string[] | null | undefined, max = 2): string | null {
  const list = (species ?? []).filter(Boolean);
  if (list.length === 0) return null;
  const shown = list.slice(0, max).join(', ');
  return list.length > max ? `${shown} +${list.length - max}` : shown;
}

/** Vrai si la fiche porte au moins une caractéristique (profondeur, vitesse, espèce). */
export function hasLureSpecs(catalog: CatalogLure | null | undefined): boolean {
  if (!catalog) return false;
  return (
    catalog.depth_min_m != null ||
    catalog.depth_max_m != null ||
    catalog.speed_min_kmh != null ||
    catalog.speed_max_kmh != null ||
    (catalog.target_species ?? []).length > 0
  );
}

/**
 * Résumé sur une ligne, affiché sous le nom du leurre dans les listes :
 *   « 8–15 pi · 3–5 km/h · Doré jaune, Brochet +1 »
 * Retourne null si la fiche n'a aucune caractéristique.
 */
export function formatLureSpecs(catalog: CatalogLure | null | undefined, t: Translate): string | null {
  if (!catalog) return null;
  const parts = [
    formatDepthRange(catalog.depth_min_m, catalog.depth_max_m, t),
    formatSpeedRange(catalog.speed_min_kmh, catalog.speed_max_kmh, t),
    formatSpeciesList(catalog.target_species),
  ].filter((p): p is string => !!p);
  return parts.length > 0 ? parts.join(' · ') : null;
}

// ─── Validation d'un brouillon ────────────────────────────────────────────────

export type LureDraftProblem =
  | 'model_required'
  | 'name_required'
  | 'depth_range'
  | 'depth_limit'
  | 'speed_range'
  | 'speed_limit';

/**
 * Vérifie un brouillon avant l'envoi (mêmes règles que les contraintes de la base).
 * `withCatalog` = la partie « fiche » (modèle, profondeur, vitesse…) sera enregistrée.
 * Retourne le premier problème trouvé, ou null si tout est valide.
 */
export function validateLureDraft(draft: LureDraft, withCatalog: boolean): LureDraftProblem | null {
  // Avec une fiche, le modèle se vérifie en premier : le nom en découle (il est
  // proposé à partir de marque + modèle), « nom requis » y serait déroutant.
  if (
    withCatalog &&
    (cleanText(draft.model) === '' || lureIdentityKey(draft.brand, draft.model, draft.size, draft.color) === '')
  ) {
    return 'model_required';
  }
  if (cleanText(draft.name) === '') return 'name_required';
  if (!withCatalog) return null;

  const inRange = (v: number | null, max: number) => v == null || (Number.isFinite(v) && v >= 0 && v <= max);

  if (!inRange(draft.depthMinM, LURE_LIMITS.maxDepthM) || !inRange(draft.depthMaxM, LURE_LIMITS.maxDepthM)) {
    return 'depth_limit';
  }
  if (draft.depthMinM != null && draft.depthMaxM != null && draft.depthMinM > draft.depthMaxM) {
    return 'depth_range';
  }
  if (!inRange(draft.speedMinKmh, LURE_LIMITS.maxSpeedKmh) || !inRange(draft.speedMaxKmh, LURE_LIMITS.maxSpeedKmh)) {
    return 'speed_limit';
  }
  if (draft.speedMinKmh != null && draft.speedMaxKmh != null && draft.speedMinKmh > draft.speedMaxKmh) {
    return 'speed_range';
  }
  return null;
}

// ─── « Mes résultats » : statistiques d'un leurre à partir de mes prises ──────

export type NumericSummary = {
  count: number;
  min: number;
  max: number;
  median: number;
};

export type LureStats = {
  /** Nombre de prises enregistrées avec ce leurre. */
  catchCount: number;
  /** Espèces prises avec ce leurre, de la plus fréquente à la moins fréquente. */
  species: { name: string; count: number }[];
  /** Profondeurs des prises (mètres) — null si aucune prise n'a de profondeur. */
  depth: NumericSummary | null;
  /** Vitesses au moment des prises (km/h) — null si aucune prise n'a de vitesse. */
  speed: NumericSummary | null;
  lakeCount: number;
  topLake: string | null;
  lastCaughtAt: string | null;
  bestWeightLbs: number | null;
  bestLengthInches: number | null;
};

function summarize(values: number[]): NumericSummary | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return { count: sorted.length, min: sorted[0], max: sorted[sorted.length - 1], median };
}

function countBy(values: string[]): { name: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * Calcule ce que MES prises disent d'un leurre. Les prises référencent un leurre
 * par son nom : la comparaison est donc faite sur le nom exact (espaces de début
 * et de fin ignorés). Un leurre renommé ne retrouve pas ses anciennes prises.
 */
export function computeLureStats(catches: CachedCatch[], lureName: string): LureStats {
  const wanted = lureName.trim();
  const mine = wanted === '' ? [] : catches.filter((c) => (c.lure ?? '').trim() === wanted);

  const isNumber = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v);

  const depths = mine.map((c) => c.depth_meters).filter(isNumber).filter((v) => v >= 0);
  const speeds = mine.map((c) => c.speed_kmh).filter(isNumber).filter((v) => v >= 0);
  const weights = mine.map((c) => c.weight_lbs).filter(isNumber).filter((v) => v > 0);
  const lengths = mine.map((c) => c.length_inches).filter(isNumber).filter((v) => v > 0);
  const lakes = countBy(mine.map((c) => (c.lake_name ?? '').trim()).filter((n) => n !== ''));
  const dates = mine.map((c) => c.caught_at).filter(Boolean).sort();

  return {
    catchCount: mine.length,
    species: countBy(mine.map((c) => c.species).filter(Boolean)),
    depth: summarize(depths),
    speed: summarize(speeds),
    lakeCount: lakes.length,
    topLake: lakes.length > 0 ? lakes[0].name : null,
    lastCaughtAt: dates.length > 0 ? dates[dates.length - 1] : null,
    bestWeightLbs: weights.length > 0 ? Math.max(...weights) : null,
    bestLengthInches: lengths.length > 0 ? Math.max(...lengths) : null,
  };
}
