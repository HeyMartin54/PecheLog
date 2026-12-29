// Fonction serveur « lure-vision » (supabase/functions/lure-vision) : sa logique
// est écrite sans rien de propre à Deno, pour être testée ici.
//  • proposal.ts — vocabulaire, schéma demandé au modèle, vérification de sa réponse ;
//  • analyze.ts  — déroulement d'une analyse, avec la base, le bucket et le modèle
//    remplacés par des doublures.

import fs from 'fs';
import path from 'path';

import { LURE_CATEGORIES as APP_CATEGORIES } from '@/lib/lureSpecs';
import { SPECIES_CONFIG } from '@/lib/species';

import {
  handleLureVision,
  ModelFailure,
  type AnalysisTicket,
  type AnalyzeDeps,
  type LurePhoto,
  type ModelAnswer,
  type RpcOutcome,
} from '../supabase/functions/lure-vision/analyze';
import {
  LURE_CATEGORIES,
  LURE_PROPOSAL_SCHEMA,
  LURE_VISION_INSTRUCTIONS,
  LURE_VISION_MODEL,
  sanitizeProposal,
  TARGET_SPECIES,
} from '../supabase/functions/lure-vision/proposal';

const IMAGE = '11111111-1111-4111-8111-111111111111';
const PATH = `lures/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/${IMAGE}.jpg`;
const PHOTO: LurePhoto = { data: 'AAAA', mediaType: 'image/jpeg' };

/** Ce que le modèle répond pour un X-Rap bien reconnu (profondeur en PIEDS). */
const GOOD_ANSWER = {
  lure_count: 1,
  brand: ' Rapala ',
  model: 'X-Rap',
  size_label: '10 cm',
  color_name: 'Perch',
  category: 'Poisson nageur',
  depth_min_ft: 3,
  depth_max_ft: 8,
  speed_min_kmh: 3,
  speed_max_kmh: 6,
  target_species: ['Doré jaune', 'Brochet'],
  usage_notes: 'Traîne lente le long des cassures.',
  identified_by: 'text',
  confidence: 'high',
};

describe('lure-vision : vocabulaire partagé avec l\'app', () => {
  it('les catégories sont celles de l\'app, dans le même ordre', () => {
    expect([...LURE_CATEGORIES]).toEqual([...APP_CATEGORIES]);
  });

  it('les catégories sont celles que la base accepte (contrainte lure_catalog_category)', () => {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'lure_catalog_migration.sql'), 'utf8');
    const constraint = /constraint lure_catalog_category[\s\S]*?\)\),/.exec(sql)?.[0] ?? '';
    const inSql = [...constraint.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(inSql.sort()).toEqual([...LURE_CATEGORIES].sort());
  });

  it('les espèces sont les espèces intégrées de l\'app, sans « Site prometteur »', () => {
    const appSpecies = Object.keys(SPECIES_CONFIG).filter((s) => s !== 'Site prometteur');
    expect([...TARGET_SPECIES]).toEqual(appSpecies);
  });

  it('le modèle demandé est le Haiku courant', () => {
    expect(LURE_VISION_MODEL).toBe('claude-haiku-5-5');
  });
});

describe('lure-vision : schéma demandé au modèle', () => {
  const properties = LURE_PROPOSAL_SCHEMA.properties as Record<string, unknown>;

  it('chaque champ est obligatoire et aucun champ libre n\'est permis', () => {
    expect([...LURE_PROPOSAL_SCHEMA.required].sort()).toEqual(Object.keys(properties).sort());
    expect(LURE_PROPOSAL_SCHEMA.additionalProperties).toBe(false);
  });

  it('n\'utilise que des mots-clés acceptés par la sortie structurée', () => {
    // Bornes numériques, longueurs et « nullable » sont refusés ou ignorés par l'API :
    // ces limites sont appliquées par sanitizeProposal.
    const text = JSON.stringify(LURE_PROPOSAL_SCHEMA);
    for (const keyword of ['minimum', 'maximum', 'minLength', 'maxLength', 'nullable', 'multipleOf', 'pattern']) {
      expect(text).not.toContain(`"${keyword}"`);
    }
  });

  it('les consignes citent chaque champ du schéma', () => {
    for (const field of Object.keys(properties)) {
      expect(LURE_VISION_INSTRUCTIONS).toContain(field);
    }
  });

  it('les consignes couvrent la photo DÉCOUPÉE dans une photo de plusieurs leurres', () => {
    // L'app découpe ces photos : des morceaux de leurres voisins dépassent souvent sur les
    // bords. Sans cette consigne, le modèle répondrait « plusieurs leurres » — et aucune
    // proposition — pour la plupart d'entre elles.
    expect(LURE_VISION_INSTRUCTIONS).toMatch(/cadrée sur UN leurre/);
    expect(LURE_VISION_INSTRUCTIONS).toMatch(/dépasser sur les bords/);
    expect(LURE_VISION_INSTRUCTIONS).toMatch(/Décris le leurre du centre/);
    expect(LURE_PROPOSAL_SCHEMA.properties.lure_count.description).toMatch(/dépassent sur les bords/);
  });
});

describe('lure-vision : vérification de la réponse du modèle', () => {
  it('une bonne réponse devient une proposition dans les unités de l\'app (mètres, km/h)', () => {
    const result = sanitizeProposal(GOOD_ANSWER);

    expect(result).toEqual({
      kind: 'proposal',
      proposal: {
        lure_count: 1,
        brand: 'Rapala',
        model: 'X-Rap',
        size_label: '10 cm',
        color_name: 'Perch',
        category: 'Poisson nageur',
        depth_min_m: 0.9144, // 3 pi
        depth_max_m: 2.4384, // 8 pi
        speed_min_kmh: 3,
        speed_max_kmh: 6,
        target_species: ['Doré jaune', 'Brochet'],
        usage_notes: 'Traîne lente le long des cassures.',
        identified_by: 'text',
        confidence: 'high',
      },
    });
  });

  it('aucun leurre sur la photo : pas de proposition', () => {
    expect(sanitizeProposal({ ...GOOD_ANSWER, lure_count: 0 })).toEqual({ kind: 'none', reason: 'no_lure', lure_count: 0 });
  });

  it('plusieurs leurres différents : pas de proposition (une photo par leurre)', () => {
    expect(sanitizeProposal({ ...GOOD_ANSWER, lure_count: 4 })).toEqual({
      kind: 'none',
      reason: 'several_lures',
      lure_count: 4,
    });
  });

  it('un leurre non identifié garde son type et ses caractéristiques (le pêcheur saisira le modèle)', () => {
    const result = sanitizeProposal({
      ...GOOD_ANSWER,
      brand: null,
      model: null,
      size_label: null,
      color_name: 'Argent',
      category: 'Cuillère ondulante',
      identified_by: 'unknown',
      confidence: 'medium',
    });

    expect(result.kind).toBe('proposal');
    if (result.kind !== 'proposal') return;
    expect(result.proposal).toMatchObject({ brand: null, model: null, category: 'Cuillère ondulante', color_name: 'Argent' });
  });

  it('une réponse sans rien d\'exploitable n\'est pas une proposition', () => {
    const blank = {
      lure_count: 1, brand: null, model: '  ', size_label: null, color_name: null, category: null,
      depth_min_ft: null, depth_max_ft: null, speed_min_kmh: null, speed_max_kmh: null,
      target_species: [], usage_notes: 'Un beau leurre.', identified_by: 'unknown', confidence: 'low',
    };
    expect(sanitizeProposal(blank)).toEqual({ kind: 'none', reason: 'nothing_recognised', lure_count: 1 });
  });

  it('une valeur hors liste est écartée, pas enregistrée telle quelle', () => {
    const result = sanitizeProposal({
      ...GOOD_ANSWER,
      category: 'Crankbait',
      target_species: ['Doré jaune', 'Saumon', 'Doré jaune', 42, 'Perchaude'],
      identified_by: 'guess',
      confidence: 'certain',
    });

    expect(result.kind).toBe('proposal');
    if (result.kind !== 'proposal') return;
    expect(result.proposal.category).toBeNull();
    expect(result.proposal.target_species).toEqual(['Doré jaune', 'Perchaude']);
    expect(result.proposal.identified_by).toBe('unknown');
    expect(result.proposal.confidence).toBe('low');
  });

  it('les nombres absurdes sont écartés et un intervalle inversé est remis dans l\'ordre', () => {
    const result = sanitizeProposal({
      ...GOOD_ANSWER,
      depth_min_ft: 20,
      depth_max_ft: 5, // inversé
      speed_min_kmh: -2, // négatif
      speed_max_kmh: 400, // au-delà de la limite de la base (40 km/h)
    });

    expect(result.kind).toBe('proposal');
    if (result.kind !== 'proposal') return;
    expect(result.proposal.depth_min_m).toBeCloseTo(1.524, 3);
    expect(result.proposal.depth_max_m).toBeCloseTo(6.096, 3);
    expect(result.proposal.speed_min_kmh).toBeNull();
    expect(result.proposal.speed_max_kmh).toBeNull();
  });

  it('une profondeur au-delà de la limite de la base (150 m) est écartée', () => {
    const result = sanitizeProposal({ ...GOOD_ANSWER, depth_min_ft: 10, depth_max_ft: 600 });
    expect(result.kind === 'proposal' && result.proposal.depth_max_m).toBeNull();
    expect(result.kind === 'proposal' && result.proposal.depth_min_m).toBeCloseTo(3.048, 3);
  });

  it('les textes sont nettoyés et coupés aux limites de la base', () => {
    const result = sanitizeProposal({
      ...GOOD_ANSWER,
      brand: 'B'.repeat(200),
      model: '  X-Rap \n  Magnum  ',
      usage_notes: 'n'.repeat(2000),
    });

    expect(result.kind).toBe('proposal');
    if (result.kind !== 'proposal') return;
    expect(result.proposal.brand).toHaveLength(60);
    expect(result.proposal.model).toBe('X-Rap Magnum');
    expect(result.proposal.usage_notes).toHaveLength(600);
  });

  it('une proposition tient toujours dans la limite de taille de la base (6000 octets)', () => {
    const result = sanitizeProposal({
      ...GOOD_ANSWER,
      brand: 'é'.repeat(500),
      model: 'é'.repeat(500),
      size_label: 'é'.repeat(500),
      color_name: 'é'.repeat(500),
      usage_notes: 'é'.repeat(5000),
      target_species: [...TARGET_SPECIES],
    });

    expect(result.kind).toBe('proposal');
    if (result.kind !== 'proposal') return;
    expect(Buffer.byteLength(JSON.stringify(result.proposal), 'utf8')).toBeLessThan(6000);
  });

  it('une réponse qui n\'est pas un objet ne fait rien planter', () => {
    expect(sanitizeProposal(null)).toEqual({ kind: 'none', reason: 'nothing_recognised', lure_count: 1 });
    expect(sanitizeProposal('du texte')).toEqual({ kind: 'none', reason: 'nothing_recognised', lure_count: 1 });
  });
});

// ─── Déroulement d'une analyse ────────────────────────────────────────────────

type Saved = { status: string; suggestion: Record<string, unknown> | null };

function makeDeps(overrides: Partial<AnalyzeDeps> = {}) {
  const calls = { begin: 0, load: 0, ask: 0, saved: [] as Saved[] };
  const ticket: RpcOutcome<AnalysisTicket> = {
    ok: true,
    data: { image_id: IMAGE, storage_path: PATH, attempts: 1, remaining_today: 149 },
  };
  const deps: AnalyzeDeps = {
    hasAiKey: true,
    model: LURE_VISION_MODEL,
    beginAnalysis: async () => { calls.begin += 1; return ticket; },
    saveAnalysis: async (_id, status, suggestion) => {
      calls.saved.push({ status, suggestion });
      return { ok: true, data: { id: IMAGE, ai_status: status, ai_suggestion: suggestion } };
    },
    loadPhoto: async () => { calls.load += 1; return PHOTO; },
    askModel: async (): Promise<ModelAnswer> => { calls.ask += 1; return { stopReason: 'end_turn', parsed: GOOD_ANSWER }; },
    ...overrides,
  };
  return { deps, calls };
}

const request = { action: 'analyze', image_id: IMAGE };
const rpcError = (message: string, status = 400, code: string | null = 'P0001'): RpcOutcome<never> => ({
  ok: false, status, code, message,
});

describe('lure-vision : déroulement d\'une analyse', () => {
  it('cas normal : la proposition vérifiée est rangée sur le brouillon et rendue à l\'app', async () => {
    const { deps, calls } = makeDeps();

    const reply = await handleLureVision(deps, request);

    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ status: 'done', remaining_today: 149 });
    expect(calls.saved).toHaveLength(1);
    expect(calls.saved[0].status).toBe('done');
    expect(calls.saved[0].suggestion).toMatchObject({ brand: 'Rapala', model: 'X-Rap', depth_min_m: 0.9144 });
    expect(calls.saved[0].suggestion).not.toHaveProperty('depth_min_ft');
    expect((reply.body.image as { ai_status: string }).ai_status).toBe('done');
  });

  it('demande mal formée : refusée avant tout appel', async () => {
    const { deps, calls } = makeDeps();

    for (const body of [null, {}, { action: 'analyze' }, { action: 'analyze', image_id: 'pas-un-uuid' }, { action: 'delete', image_id: IMAGE }]) {
      expect(await handleLureVision(deps, body)).toEqual({ status: 400, body: { error: 'invalid_request' } });
    }
    expect(calls.begin).toBe(0);
  });

  it('clé de l\'IA absente : rien n\'est réservé (ni essai ni quota), l\'app saura que l\'IA n\'est pas disponible', async () => {
    const { deps, calls } = makeDeps({ hasAiKey: false });

    expect(await handleLureVision(deps, request)).toEqual({ status: 503, body: { error: 'ai_not_configured' } });
    expect(calls.begin).toBe(0);
    expect(calls.ask).toBe(0);
  });

  it.each([
    ['draft_not_found', 400, 'P0001', 404, 'draft_not_found'],
    ['ai_quota_exceeded', 400, 'P0001', 429, 'ai_quota_exceeded'],
    ['ai_attempts_exceeded', 400, 'P0001', 409, 'ai_attempts_exceeded'],
    // Rien à refaire, ou analyse peut-être encore en cours : l'IA n'est pas interrogée une seconde fois
    ['already_analysed', 400, 'P0001', 409, 'already_analysed'],
    ['analysis_in_progress', 400, 'P0001', 409, 'analysis_in_progress'],
    ['not_authenticated', 400, 'P0001', 401, 'not_authenticated'],
    ['JWT expired', 401, 'PGRST303', 401, 'not_authenticated'],
    ['permission denied for function begin_lure_analysis', 401, '42501', 401, 'not_authenticated'],
    ['Could not find the function public.begin_lure_analysis', 404, 'PGRST202', 503, 'not_installed'],
    ['something else', 500, 'XX000', 502, 'database_unavailable'],
  ])('la base refuse (%s) : le modèle n\'est pas interrogé', async (message, status, code, expectedStatus, expectedError) => {
    const { deps, calls } = makeDeps({ beginAnalysis: async () => rpcError(message, status, code) });

    expect(await handleLureVision(deps, request)).toEqual({ status: expectedStatus, body: { error: expectedError } });
    expect(calls.load).toBe(0);
    expect(calls.ask).toBe(0);
    expect(calls.saved).toEqual([]);
  });

  it('la base ne répond pas : erreur, le modèle n\'est pas interrogé', async () => {
    const { deps, calls } = makeDeps({ beginAnalysis: async () => { throw new Error('timeout'); } });

    expect(await handleLureVision(deps, request)).toEqual({ status: 502, body: { error: 'database_unavailable' } });
    expect(calls.ask).toBe(0);
  });

  it('c\'est le chemin donné par la BASE qui est lu, jamais une adresse venue de l\'app', async () => {
    const seen: string[] = [];
    const { deps } = makeDeps({ loadPhoto: async (p) => { seen.push(p); return PHOTO; } });

    await handleLureVision(deps, { ...request, storage_path: 'lures/autre/x.jpg', url: 'https://ailleurs.example/x.jpg' });

    expect(seen).toEqual([PATH]);
  });

  it('photo absente ou illisible pour le modèle : pas de proposition, sans payer d\'appel', async () => {
    const { deps, calls } = makeDeps({ loadPhoto: async () => null });

    const reply = await handleLureVision(deps, request);

    expect(reply).toMatchObject({ status: 200, body: { status: 'empty', reason: 'photo_unreadable' } });
    expect(calls.ask).toBe(0);
    expect(calls.saved).toEqual([{ status: 'empty', suggestion: { reason: 'photo_unreadable' } }]);
  });

  it('le bucket ne répond pas : échec noté (réessayable)', async () => {
    const { deps, calls } = makeDeps({ loadPhoto: async () => { throw new Error('bucket 503'); } });

    expect(await handleLureVision(deps, request)).toEqual({ status: 502, body: { error: 'photo_unavailable' } });
    expect(calls.saved).toEqual([{ status: 'failed', suggestion: null }]);
  });

  it.each([
    ['not_configured', 503, 'ai_key_rejected'],
    ['busy', 503, 'ai_busy'],
    ['refused_request', 502, 'ai_request_refused'],
    ['unavailable', 502, 'ai_unavailable'],
    ['bad_answer', 502, 'ai_bad_answer'],
  ] as const)('le modèle échoue (%s) : échec noté sur le brouillon, code clair pour l\'app', async (kind, status, error) => {
    const { deps, calls } = makeDeps({ askModel: async () => { throw new ModelFailure(kind); } });

    expect(await handleLureVision(deps, request)).toEqual({ status, body: { error } });
    expect(calls.saved).toEqual([{ status: 'failed', suggestion: null }]);
  });

  it('une erreur inattendue du modèle est traitée comme une indisponibilité', async () => {
    const { deps, calls } = makeDeps({ askModel: async () => { throw new TypeError('boom'); } });

    expect(await handleLureVision(deps, request)).toEqual({ status: 502, body: { error: 'ai_unavailable' } });
    expect(calls.saved).toEqual([{ status: 'failed', suggestion: null }]);
  });

  it('le modèle décline la demande : pas de proposition, et pas de nouvel essai utile', async () => {
    const { deps, calls } = makeDeps({ askModel: async () => ({ stopReason: 'refusal', parsed: null }) });

    const reply = await handleLureVision(deps, request);

    expect(reply).toMatchObject({ status: 200, body: { status: 'empty', reason: 'declined' } });
    expect(calls.saved).toEqual([{ status: 'empty', suggestion: { reason: 'declined' } }]);
  });

  it.each(['max_tokens', 'schema_enforcement_failed', 'pause_turn', null])(
    'réponse coupée ou hors schéma (%s) : jetée, même si un objet a été lu',
    async (stopReason) => {
      const { deps, calls } = makeDeps({ askModel: async () => ({ stopReason, parsed: GOOD_ANSWER }) });

      expect(await handleLureVision(deps, request)).toEqual({ status: 502, body: { error: 'ai_bad_answer' } });
      expect(calls.saved).toEqual([{ status: 'failed', suggestion: null }]);
    },
  );

  it('réponse vide : jetée', async () => {
    const { deps, calls } = makeDeps({ askModel: async () => ({ stopReason: 'end_turn', parsed: null }) });

    expect(await handleLureVision(deps, request)).toEqual({ status: 502, body: { error: 'ai_bad_answer' } });
    expect(calls.saved).toEqual([{ status: 'failed', suggestion: null }]);
  });

  it('plusieurs leurres sur la photo : pas de proposition, avec la raison', async () => {
    const { deps, calls } = makeDeps({
      askModel: async () => ({ stopReason: 'end_turn', parsed: { ...GOOD_ANSWER, lure_count: 3 } }),
    });

    const reply = await handleLureVision(deps, request);

    expect(reply).toMatchObject({ status: 200, body: { status: 'empty', reason: 'several_lures' } });
    expect(calls.saved).toEqual([{ status: 'empty', suggestion: { reason: 'several_lures', lure_count: 3 } }]);
  });

  it('le brouillon a été publié ou rejeté pendant l\'analyse : l\'app est prévenue', async () => {
    const { deps } = makeDeps({ saveAnalysis: async () => rpcError('draft_not_found') });

    expect(await handleLureVision(deps, request)).toEqual({ status: 404, body: { error: 'draft_not_found' } });
  });

  it('l\'échec du modèle reste la réponse même si la note sur le brouillon ne passe pas', async () => {
    const { deps } = makeDeps({
      askModel: async () => { throw new ModelFailure('busy'); },
      saveAnalysis: async () => { throw new Error('timeout'); },
    });

    expect(await handleLureVision(deps, request)).toEqual({ status: 503, body: { error: 'ai_busy' } });
  });

  it('ne lève jamais d\'exception, quelle que soit la doublure qui casse', async () => {
    const { deps } = makeDeps({ saveAnalysis: async () => { throw new Error('timeout'); } });

    expect(await handleLureVision(deps, request)).toEqual({ status: 502, body: { error: 'database_unavailable' } });
  });
});
