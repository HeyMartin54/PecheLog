// ─── Proposition de l'IA pour un leurre : vocabulaire, schéma, nettoyage ──────
// Logique PURE (aucune API de Deno, aucun import externe) : elle est testée par
// Jest (__tests__/lureVision.test.ts), qui vérifie aussi que les deux listes
// ci-dessous sont celles de l'app.

/** Modèle interrogé. Un seul endroit à changer. */
export const LURE_VISION_MODEL = 'claude-haiku-5-5';
/** Niveau d'effort demandé au modèle (`medium` est aussi sa valeur par défaut). */
export const LURE_VISION_EFFORT = 'medium' as const;
/**
 * Plafond de la réponse. La proposition tient en quelques centaines de jetons,
 * mais la réflexion du modèle compte aussi : un plafond trop juste couperait la
 * réponse avant le JSON. Sert aussi de borne de coût (< 1 ¢ dans le pire des cas).
 */
export const LURE_VISION_MAX_TOKENS = 8000;

// Mêmes valeurs que LURE_CATEGORIES (lib/lureSpecs.ts) et que la contrainte
// `lure_catalog_category` de la base. DONNÉES en français : ne pas traduire.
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

// Espèces intégrées de l'app (lib/species.ts), sans « Site prometteur ».
export const TARGET_SPECIES = [
  'Doré jaune',
  'Brochet',
  'Truite mouchetée',
  'Truite arc-en-ciel',
  'Touladi',
  'Achigan à grande bouche',
  'Achigan à petite bouche',
  'Maskinongé',
  'Perchaude',
] as const;

// Limites identiques aux contraintes CHECK de lure_catalog (et à LURE_LIMITS).
const LIMITS = {
  brand: 60,
  model: 80,
  size: 40,
  color: 60,
  usageNotes: 600,
  maxDepthM: 150,
  maxSpeedKmh: 40,
  maxSpecies: 6,
} as const;

const FEET_TO_METERS = 0.3048;

/**
 * Schéma de la réponse demandée au modèle (sortie structurée). Seuls des
 * mots-clés JSON Schema acceptés par l'API y figurent : pas de minimum, de
 * maximum ni de longueur — ces bornes sont appliquées par `sanitizeProposal`.
 */
export const LURE_PROPOSAL_SCHEMA = {
  type: 'object',
  properties: {
    lure_count: {
      type: 'integer',
      description:
        "Nombre de leurres ENTIERS et différents qui se partagent la photo. Ne comptent pas : les morceaux de leurres voisins qui dépassent sur les bords, ni un autre leurre nettement à l'écart du centre. Un leurre avec son emballage, ou plusieurs exemplaires identiques, comptent pour 1. 0 s'il n'y a aucun leurre de pêche.",
    },
    brand: { type: ['string', 'null'], description: 'Marque (ex. : Rapala, Mepps, Williams), ou null.' },
    model: { type: ['string', 'null'], description: 'Modèle (ex. : X-Rap, Aglia, Wabler), ou null.' },
    size_label: {
      type: ['string', 'null'],
      description: 'Grosseur telle qu\'un pêcheur l\'écrit (ex. : « 10 cm », « #3 », « 3/8 oz »), ou null.',
    },
    color_name: { type: ['string', 'null'], description: 'Couleur ou finition, ou null.' },
    category: {
      anyOf: [{ type: 'string', enum: LURE_CATEGORIES }, { type: 'null' }],
      description: 'Type de leurre, parmi la liste.',
    },
    depth_min_ft: { type: ['number', 'null'], description: 'Profondeur de nage visée, minimum, en PIEDS.' },
    depth_max_ft: { type: ['number', 'null'], description: 'Profondeur de nage visée, maximum, en PIEDS.' },
    speed_min_kmh: { type: ['number', 'null'], description: 'Vitesse de traîne, minimum, en km/h.' },
    speed_max_kmh: { type: ['number', 'null'], description: 'Vitesse de traîne, maximum, en km/h.' },
    target_species: {
      type: 'array',
      items: { type: 'string', enum: TARGET_SPECIES },
      description: 'Espèces habituellement visées avec ce leurre au Québec, parmi la liste.',
    },
    usage_notes: {
      type: ['string', 'null'],
      description: 'Un conseil d\'utilisation en français, une phrase, ou null.',
    },
    identified_by: {
      type: 'string',
      enum: ['text', 'appearance', 'unknown'],
      description:
        "D'où viennent la marque et le modèle : 'text' = lus sur le leurre ou l'emballage ; 'appearance' = reconnus à la forme et à la finition ; 'unknown' = non identifiés.",
    },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
  },
  required: [
    'lure_count',
    'brand',
    'model',
    'size_label',
    'color_name',
    'category',
    'depth_min_ft',
    'depth_max_ft',
    'speed_min_kmh',
    'speed_max_kmh',
    'target_species',
    'usage_notes',
    'identified_by',
    'confidence',
  ],
  additionalProperties: false,
} as const;

/** Consignes données au modèle (stables d'un appel à l'autre). */
export const LURE_VISION_INSTRUCTIONS = `Tu aides un pêcheur du Québec à remplir la fiche d'un leurre à partir d'une photo.

La fiche rejoint un catalogue partagé entre pêcheurs : une information fausse y est pire qu'une information absente. Le pêcheur relira ta proposition avant de l'enregistrer ; ce que tu ne sais pas, laisse-le vide (null), il le complétera.

La photo est cadrée sur UN leurre, placé au centre. Elle a souvent été découpée dans une photo où le pêcheur avait posé plusieurs leurres côte à côte : des morceaux de leurres voisins (le bout d'une cuillère, un hameçon, une plume), un ruban à mesurer ou un émerillon peuvent dépasser sur les bords. Décris le leurre du centre et ne tiens aucun compte du reste.

Ce qui est attendu :
- lure_count : 1 dès qu'un leurre est le sujet de la photo — entier, au centre —, même si d'autres dépassent sur les bords. 0 s'il n'y a aucun leurre de pêche. Plus de 1 seulement si plusieurs leurres ENTIERS et différents se partagent la photo sans qu'aucun en soit clairement le sujet (deux leurres de part et d'autre du centre, par exemple). S'il vaut 0 ou plus de 1, mets tous les autres champs à null, la liste d'espèces vide, identified_by à "unknown" et confidence à "low" : l'app demandera une photo par leurre.
- brand et model : seulement si tu les lis sur le leurre ou son emballage, ou si la forme et la finition rendent le modèle reconnaissable sans doute raisonnable. Sinon null. N'invente jamais un nom de modèle. identified_by dit d'où vient l'identification.
- size_label : la grosseur si elle est lisible ou si elle se déduit sûrement du modèle reconnu ; sinon null (une photo ne donne pas l'échelle).
- color_name : le nom commercial de la finition s'il est lisible ou connu, sinon une description courte en français (« Argent », « Rouge et blanc », « Perchaude »).
- category : la valeur de la liste qui correspond à la forme du leurre.
- depth_min_ft, depth_max_ft (pieds) et speed_min_kmh, speed_max_kmh (km/h) : les valeurs habituelles de ce modèle si tu le connais ; sinon l'ordre de grandeur habituel pour un leurre de ce type et de cette taille. Mets null quand la notion ne s'applique pas (par exemple, pas de vitesse de traîne pour un leurre qui ne se traîne pas).
- target_species : de une à quatre espèces de la liste, celles qu'on pêche couramment avec ce leurre au Québec.
- usage_notes : une phrase utile en français sur la façon de l'utiliser, ou null.
- confidence : "high" si la marque et le modèle sont lus ou reconnus avec certitude ; "medium" si le type de leurre est clair mais pas le modèle exact ; "low" si la photo est difficile à lire.

Les valeurs de category et de target_species doivent être reprises telles quelles de leurs listes.`;

/** Ce qui est rangé dans lure_images.ai_suggestion (vocabulaire et unités de l'app). */
export type LureProposal = {
  lure_count: number;
  brand: string | null;
  model: string | null;
  size_label: string | null;
  color_name: string | null;
  category: string | null;
  /** Mètres (comme lure_catalog.depth_*_m) — le modèle répond en pieds. */
  depth_min_m: number | null;
  depth_max_m: number | null;
  speed_min_kmh: number | null;
  speed_max_kmh: number | null;
  target_species: string[];
  usage_notes: string | null;
  identified_by: 'text' | 'appearance' | 'unknown';
  confidence: 'high' | 'medium' | 'low';
};

/** Pourquoi il n'y a pas de proposition. */
export type NoProposalReason = 'no_lure' | 'several_lures' | 'nothing_recognised';

export type SanitizedAnswer =
  | { kind: 'proposal'; proposal: LureProposal }
  | { kind: 'none'; reason: NoProposalReason; lure_count: number };

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/\s+/g, ' ').trim();
  if (clean === '') return null;
  return clean.length > max ? clean.slice(0, max).trim() : clean;
}

function numberInRange(value: unknown, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value >= 0 && value <= max ? value : null;
}

const round = (value: number, decimals: number): number => {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
};

/** Remet un intervalle dans l'ordre ; un seul bout connu reste tel quel. */
function orderedRange(min: number | null, max: number | null): [number | null, number | null] {
  if (min != null && max != null && min > max) return [max, min];
  return [min, max];
}

function oneOf<T extends string>(value: unknown, list: readonly T[]): T | null {
  return typeof value === 'string' && (list as readonly string[]).includes(value) ? (value as T) : null;
}

/**
 * Transforme la réponse du modèle en proposition utilisable par l'app, ou dit
 * pourquoi il n'y en a pas. Ne fait confiance à rien : chaque valeur est
 * vérifiée (type, liste, borne), même si la sortie structurée garantit déjà la forme.
 */
export function sanitizeProposal(raw: unknown): SanitizedAnswer {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;

  const count =
    typeof r.lure_count === 'number' && Number.isFinite(r.lure_count) ? Math.max(0, Math.round(r.lure_count)) : 1;
  if (count === 0) return { kind: 'none', reason: 'no_lure', lure_count: 0 };
  if (count > 1) return { kind: 'none', reason: 'several_lures', lure_count: count };

  const depthMinFt = numberInRange(r.depth_min_ft, LIMITS.maxDepthM / FEET_TO_METERS);
  const depthMaxFt = numberInRange(r.depth_max_ft, LIMITS.maxDepthM / FEET_TO_METERS);
  const [depthMin, depthMax] = orderedRange(
    depthMinFt == null ? null : round(depthMinFt * FEET_TO_METERS, 4),
    depthMaxFt == null ? null : round(depthMaxFt * FEET_TO_METERS, 4),
  );
  const [speedMin, speedMax] = orderedRange(
    (() => {
      const v = numberInRange(r.speed_min_kmh, LIMITS.maxSpeedKmh);
      return v == null ? null : round(v, 1);
    })(),
    (() => {
      const v = numberInRange(r.speed_max_kmh, LIMITS.maxSpeedKmh);
      return v == null ? null : round(v, 1);
    })(),
  );

  const species: string[] = [];
  if (Array.isArray(r.target_species)) {
    for (const item of r.target_species) {
      const known = oneOf(item, TARGET_SPECIES);
      if (known && !species.includes(known) && species.length < LIMITS.maxSpecies) species.push(known);
    }
  }

  const proposal: LureProposal = {
    lure_count: 1,
    brand: text(r.brand, LIMITS.brand),
    model: text(r.model, LIMITS.model),
    size_label: text(r.size_label, LIMITS.size),
    color_name: text(r.color_name, LIMITS.color),
    category: oneOf(r.category, LURE_CATEGORIES),
    depth_min_m: depthMin,
    depth_max_m: depthMax,
    speed_min_kmh: speedMin,
    speed_max_kmh: speedMax,
    target_species: species,
    usage_notes: text(r.usage_notes, LIMITS.usageNotes),
    identified_by: oneOf(r.identified_by, ['text', 'appearance', 'unknown'] as const) ?? 'unknown',
    confidence: oneOf(r.confidence, ['high', 'medium', 'low'] as const) ?? 'low',
  };

  // Rien d'exploitable : ni identité, ni type, ni caractéristique.
  const empty =
    !proposal.brand &&
    !proposal.model &&
    !proposal.category &&
    !proposal.color_name &&
    proposal.depth_min_m == null &&
    proposal.depth_max_m == null &&
    proposal.speed_min_kmh == null &&
    proposal.speed_max_kmh == null &&
    proposal.target_species.length === 0;
  if (empty) return { kind: 'none', reason: 'nothing_recognised', lure_count: 1 };

  return { kind: 'proposal', proposal };
}
