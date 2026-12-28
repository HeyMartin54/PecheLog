// Photos de leurres importées, vues par les écrans (hook useLureDrafts) :
//  • une photo choisie est visible tout de suite, même sans réseau, puis envoyée ;
//  • la liste des brouillons vient du cache et n'est jamais vidée par une panne ;
//  • l'IA propose une fiche pour chaque brouillon — mais elle est un PLUS : si elle
//    n'est pas disponible, les brouillons restent utilisables et on n'insiste pas ;
//  • publier un brouillon met le leurre dans ma boîte et retire la photo de la liste.

import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import * as FileSystem from 'expo-file-system/legacy';
import React from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';

import { server, type FunctionReply } from './helpers/fakeSupabase';

jest.mock('@/lib/supabase', () => require('./helpers/fakeSupabase'));
jest.mock('@/lib/uploadMedia', () => ({
  ...jest.requireActual('@/lib/uploadMedia'),
  uploadFileToStorage: jest.fn(),
}));

const mockAuth = { user: null as null | { id: string }, cachedUserId: null as string | null };
jest.mock('@/contexts/AuthContext', () => ({ useAuth: () => mockAuth }));

jest.mock('@react-navigation/native', () => {
  const ReactActual = require('react');
  return {
    useFocusEffect: (callback: () => void | (() => void)) => {
      ReactActual.useEffect(() => callback(), [callback]);
    },
  };
});

import { useLureBox, type LureBox, type LureOutcome } from '@/lib/hooks/useLureBox';
import { resetLureDraftsForTests, useLureDrafts, type LureDrafts } from '@/lib/hooks/useLureDrafts';
import {
  draftConfidence,
  draftPrefill,
  draftProposedName,
  getCachedLureDrafts,
  noSuggestionReason,
  setCachedLureDrafts,
  toLurePhotoDraft,
  type LurePhotoDraft,
} from '@/lib/lureDrafts';
import { getLureIntake, resetLureIntakeForTests } from '@/lib/lureIntake';
import type { LureDraft } from '@/lib/lureSpecs';
import { setCachedLures, type UserLure } from '@/lib/lureStorage';
import { uploadFileToStorage } from '@/lib/uploadMedia';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const net = NetInfo as unknown as { __setState: (s: object) => void; __reset: () => void };
const fs = FileSystem as unknown as { __addFile: (uri: string) => void; __reset: () => void };
const manipulator = jest.requireMock('expo-image-manipulator') as { __reset: () => void };
const upload = uploadFileToStorage as jest.Mock;

// Les magasins vivent au niveau du module : chaque test a son utilisateur.
let userCount = 0;
let USER = '';

const goOffline = () => net.__setState({ isConnected: false, isInternetReachable: false });
const goOnline = () => net.__setState({ isConnected: true, isInternetReachable: true });
const serverDrafts = () => server.rows('lure_images');
const analysisCalls = () => server.count('fn:lure-vision', 'select');

const XRAP = {
  lure_count: 1,
  brand: 'Rapala',
  model: 'X-Rap',
  size_label: '10 cm',
  color_name: 'Perch',
  category: 'Poisson nageur',
  depth_min_m: 0.9144,
  depth_max_m: 2.4384,
  speed_min_kmh: 3,
  speed_max_kmh: 6,
  target_species: ['Doré jaune', 'Brochet'],
  usage_notes: 'Traîne lente.',
  identified_by: 'text',
  confidence: 'high',
};

function row(n: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `img-${n}`,
    user_id: USER,
    lure_id: null,
    status: 'draft',
    storage_path: `lures/${USER}/photo-${n}.jpg`,
    ai_status: 'none',
    ai_suggestion: null,
    ai_model: null,
    ai_attempts: 0,
    ai_requested_at: null,
    suggested_lure_id: null,
    created_at: `2026-12-28T10:00:${String(n).padStart(2, '0')}Z`,
    updated_at: '2026-12-28T10:00:00Z',
    ...overrides,
  };
}

const asDraft = (raw: Record<string, unknown>): LurePhotoDraft => toLurePhotoDraft(raw)!;

/** Fonctions SQL de la Phase 2, en version de test. */
function installDrafts() {
  server.rpc.is_admin = () => ({ data: false, error: null, status: 200 });
  server.rpc.create_lure_draft = (args) => {
    const path = String(args.p_storage_path);
    let existing = serverDrafts().find((r) => r.storage_path === path);
    if (!existing) {
      existing = row(serverDrafts().length + 1, { storage_path: path });
      serverDrafts().push(existing);
    }
    return { data: { ...existing }, error: null, status: 200 };
  };
  server.rpc.reject_lure_draft = (args) => {
    const found = serverDrafts().find((r) => r.id === args.p_image_id && r.status === 'draft');
    if (!found) return { data: null, error: { message: 'draft_not_found', code: 'P0001' }, status: 400 };
    found.status = 'rejected';
    return { data: { ...found }, error: null, status: 200 };
  };
  server.rpc.publish_lure_from_draft = (args) => {
    const found = serverDrafts().find((r) => r.id === args.p_image_id && r.status === 'draft');
    if (!found) return { data: null, error: { message: 'draft_not_found', code: 'P0001' }, status: 400 };
    const p = args.p_payload as Record<string, unknown>;
    if (!String(p.model ?? '').trim()) {
      return { data: null, error: { message: 'model_required', code: 'P0001' }, status: 400 };
    }
    const display = [p.brand, p.model, p.size_label, p.color_name].filter(Boolean).join(' ');
    const card = {
      id: `card-${server.rows('lure_catalog').length + 1}`,
      brand: p.brand ?? null,
      model: p.model,
      size_label: p.size_label ?? null,
      color_name: p.color_name ?? null,
      display_name: display,
      category: p.category ?? null,
      target_species: p.target_species ?? [],
      photo_path: found.storage_path,
      created_by: server.sessionUserId,
      status: 'active',
    };
    server.rows('lure_catalog').push(card);
    const box = server.rows('user_lures');
    let lure = p.user_lure_id ? box.find((r) => r.id === p.user_lure_id) : undefined;
    if (lure) {
      lure.catalog_lure_id = card.id;
      lure.photo_url = p.photo_url ?? lure.photo_url;
    } else {
      lure = {
        id: `box-${box.length + 1}`,
        user_id: server.sessionUserId,
        name: p.label ?? display,
        size: card.size_label,
        color: card.color_name,
        notes: p.notes ?? null,
        photo_url: p.photo_url ?? null,
        created_at: '2026-12-28T11:00:00Z',
        catalog_lure_id: card.id,
      };
      box.push(lure);
    }
    found.status = 'reference';
    found.lure_id = card.id;
    return {
      data: { was_existing: false, box_existing: false, user_lure: { ...lure }, catalog: { ...card }, image: { ...found } },
      error: null,
      status: 200,
    };
  };
}

/** La fonction serveur « lure-vision » est déployée et l'IA répond. */
function installVision(reply?: (imageId: string) => FunctionReply) {
  server.functions['lure-vision'] = (body) => {
    const imageId = String((body as { image_id?: string }).image_id);
    if (reply) return reply(imageId);
    const found = serverDrafts().find((r) => r.id === imageId);
    if (!found) return { status: 404, body: { error: 'draft_not_found' } };
    found.ai_status = 'done';
    found.ai_suggestion = XRAP;
    found.ai_attempts = Number(found.ai_attempts) + 1;
    return { status: 200, body: { status: 'done', image: { ...found }, remaining_today: 149 } };
  };
}

function lureDraft(overrides: Partial<LureDraft> = {}): LureDraft {
  return {
    name: 'Mon X-Rap',
    brand: 'Rapala',
    model: 'X-Rap',
    size: '10 cm',
    color: 'Perch',
    category: 'Poisson nageur',
    depthMinM: 0.9144,
    depthMaxM: 2.4384,
    speedMinKmh: 3,
    speedMaxKmh: 6,
    targetSpecies: ['Doré jaune'],
    usageNotes: null,
    notes: null,
    localPhotoUri: undefined,
    ...overrides,
  };
}

let drafts: LureDrafts;
let box: LureBox;
function Probe() {
  drafts = useLureDrafts();
  box = useLureBox();
  return null;
}

let renderer: ReactTestRenderer | null = null;

async function flush(ms = 30) {
  await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
}

async function open() {
  await act(async () => { renderer = TestRenderer.create(<Probe />); });
  await flush();
}

async function close() {
  if (renderer) await act(async () => { renderer?.unmount(); });
  renderer = null;
}

/** Choisit des photos dans la galerie (le sélecteur les a copiées dans le cache). */
async function pick(count: number) {
  const photos = Array.from({ length: count }, (_, i) => {
    const uri = `file:///cache/ImagePicker/galerie-${i + 1}.jpg`;
    fs.__addFile(uri);
    fs.__addFile(`${uri}.prepared.jpg`);
    return { uri, width: 3000, height: 4000 };
  });
  let result = { added: 0, failed: 0 };
  await act(async () => { result = await drafts.addPhotos(photos); });
  await flush();
  return result;
}

beforeEach(async () => {
  USER = `aaaaaaaa-aaaa-4aaa-8aaa-${String(++userCount).padStart(12, '0')}`;
  await AsyncStorage.clear();
  server.reset();
  server.sessionUserId = USER;
  net.__reset();
  fs.__reset();
  manipulator.__reset();
  resetLureIntakeForTests();
  resetLureDraftsForTests();
  mockAuth.user = { id: USER };
  mockAuth.cachedUserId = USER;
  upload.mockReset();
  upload.mockResolvedValue(undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  await close();
  resetLureIntakeForTests();
  resetLureDraftsForTests();
  jest.restoreAllMocks();
});

describe('brouillons : ce que dit une proposition de l\'IA', () => {
  it('une proposition devient les valeurs du formulaire (mètres, km/h)', () => {
    const draft = asDraft(row(1, { ai_status: 'done', ai_suggestion: XRAP }));

    expect(draftPrefill(draft)).toEqual({
      brand: 'Rapala', model: 'X-Rap', size: '10 cm', color: 'Perch', category: 'Poisson nageur',
      depthMinM: 0.9144, depthMaxM: 2.4384, speedMinKmh: 3, speedMaxKmh: 6,
      targetSpecies: ['Doré jaune', 'Brochet'], usageNotes: 'Traîne lente.',
    });
    expect(draftProposedName(draft)).toBe('Rapala X-Rap 10 cm Perch');
    expect(draftConfidence(draft)).toBe('high');
  });

  it('pas de proposition tant que l\'analyse n\'a pas abouti', () => {
    for (const ai_status of ['none', 'failed', 'empty']) {
      const draft = asDraft(row(1, { ai_status, ai_suggestion: XRAP }));
      expect(draftPrefill(draft)).toBeNull();
      expect(draftProposedName(draft)).toBe('');
    }
  });

  it('une valeur inattendue dans la proposition est ignorée, pas recopiée dans le formulaire', () => {
    const draft = asDraft(row(1, {
      ai_status: 'done',
      ai_suggestion: { ...XRAP, category: 'Crankbait', depth_min_m: -3, speed_max_kmh: 'vite', target_species: ['Brochet', 7, ''] },
    }));

    expect(draftPrefill(draft)).toMatchObject({ category: null, depthMinM: null, speedMaxKmh: null, targetSpecies: ['Brochet'] });
  });

  it('la raison d\'une absence de proposition est lisible', () => {
    expect(noSuggestionReason(asDraft(row(1, { ai_status: 'empty', ai_suggestion: { reason: 'several_lures', lure_count: 3 } })))).toBe('several_lures');
    expect(noSuggestionReason(asDraft(row(1, { ai_status: 'empty', ai_suggestion: { reason: 'no_lure' } })))).toBe('no_lure');
    expect(noSuggestionReason(asDraft(row(1, { ai_status: 'empty', ai_suggestion: null })))).toBe('nothing_recognised');
    expect(noSuggestionReason(asDraft(row(1, { ai_status: 'done', ai_suggestion: XRAP })))).toBeNull();
  });
});

describe('brouillons : lecture', () => {
  it('régression à éviter : hors-ligne, la liste vient du cache et n\'est pas vidée', async () => {
    await setCachedLureDrafts(USER, [asDraft(row(1)), asDraft(row(2))]);
    goOffline();

    await open();

    expect(drafts.drafts.map((d) => d.id)).toEqual(['img-1', 'img-2']);
    expect(await getCachedLureDrafts(USER)).toHaveLength(2);
    expect(analysisCalls()).toBe(0);
  });

  it('une erreur serveur ne vide ni la liste ni le cache', async () => {
    await setCachedLureDrafts(USER, [asDraft(row(1))]);
    server.online = false; // « connecté » selon l'OS, mais rien ne passe

    await open();

    expect(drafts.drafts.map((d) => d.id)).toEqual(['img-1']);
    expect(await getCachedLureDrafts(USER)).toHaveLength(1);
  });

  it('en ligne : la liste du serveur remplace le cache, sans les photos déjà publiées ou rejetées', async () => {
    await setCachedLureDrafts(USER, [asDraft(row(9))]);
    serverDrafts().push(row(1, { ai_status: 'done', ai_suggestion: XRAP }), row(2, { status: 'reference' }), row(3, { status: 'rejected' }));

    await open();

    expect(drafts.drafts.map((d) => d.id)).toEqual(['img-1']);
    expect(drafts.available).toBe(true);
    expect((await getCachedLureDrafts(USER)).map((d) => d.id)).toEqual(['img-1']);
  });

  it('script SQL pas encore installé : c\'est dit (available = false), rien ne plante', async () => {
    server.failures.push({
      table: 'lure_images', op: 'select',
      result: { data: null, error: { message: "Could not find the table 'public.lure_images'", code: 'PGRST205' }, status: 404 },
    });

    await open();

    expect(drafts.available).toBe(false);
    expect(drafts.drafts).toEqual([]);
  });

  it('utilisateur connu mais sans session : cache affiché, rien n\'est demandé au serveur', async () => {
    await setCachedLureDrafts(USER, [asDraft(row(1))]);
    mockAuth.user = null;
    server.sessionUserId = null;

    await open();

    expect(drafts.drafts).toHaveLength(1);
    expect(drafts.canImport).toBe(true);
    expect(drafts.canSend).toBe(false);
    expect(server.log).toEqual([]);
  });
});

describe('brouillons : importer des photos', () => {
  it('en ligne : les photos choisies sont envoyées, deviennent des brouillons, et l\'IA propose une fiche pour chacune', async () => {
    installDrafts();
    installVision();
    await open();

    const result = await pick(3);
    await flush(80);

    expect(result).toEqual({ added: 3, failed: 0 });
    expect(upload).toHaveBeenCalledTimes(3);
    expect(drafts.intake).toEqual([]);
    expect(drafts.drafts).toHaveLength(3);
    expect(drafts.drafts.every((d) => d.ai_status === 'done')).toBe(true);
    expect(draftProposedName(drafts.drafts[0])).toBe('Rapala X-Rap 10 cm Perch');
    expect(analysisCalls()).toBe(3);
    expect(drafts.ai).toBe('ok');
    expect(await getCachedLureDrafts(USER)).toHaveLength(3);
  });

  it('SANS réseau : les photos sont visibles tout de suite, « en attente d\'envoi » ; rien n\'est perdu', async () => {
    installDrafts();
    installVision();
    goOffline();
    await open();

    const result = await pick(2);

    expect(result).toEqual({ added: 2, failed: 0 });
    expect(drafts.intake).toHaveLength(2);
    expect(drafts.drafts).toEqual([]);
    expect(upload).not.toHaveBeenCalled();
    expect(await getLureIntake(USER)).toHaveLength(2);

    // Le réseau revient ; au retour sur l'écran, tout part
    goOnline();
    await act(async () => { await drafts.refresh(); });
    await flush(80);

    expect(drafts.intake).toEqual([]);
    expect(drafts.drafts).toHaveLength(2);
    expect(drafts.drafts.every((d) => d.ai_status === 'done')).toBe(true);
  });

  it('utilisateur connu sans session : les photos sont gardées sur l\'appareil, rien n\'est tenté', async () => {
    mockAuth.user = null;
    server.sessionUserId = null;
    await open();

    const result = await pick(1);

    expect(result).toEqual({ added: 1, failed: 0 });
    expect(drafts.intake).toHaveLength(1);
    expect(upload).not.toHaveBeenCalled();
  });

  it('script SQL pas encore installé : les photos attendent, et l\'écran le sait', async () => {
    await open(); // ni table ni fonctions sur ce serveur

    await pick(1);
    await flush(60);

    expect(drafts.intake).toHaveLength(1);
    expect(drafts.intakeStopped).toBe('unavailable');
    expect(drafts.available).toBe(false);
  });
});

describe('brouillons : proposition de l\'IA', () => {
  it('fonction serveur pas déployée : UN seul appel, l\'IA est notée indisponible, les brouillons restent utilisables', async () => {
    installDrafts();
    serverDrafts().push(row(1), row(2), row(3), row(4));

    await open();
    await flush(80);

    expect(drafts.ai).toBe('unavailable');
    expect(analysisCalls()).toBeLessThanOrEqual(2); // deux au plus sont partis ensemble, puis plus rien
    expect(drafts.drafts).toHaveLength(4);
    expect(drafts.analyzingIds).toEqual([]);
  });

  it('clé de l\'IA absente sur le serveur : même comportement, sans insister', async () => {
    installDrafts();
    installVision(() => ({ status: 503, body: { error: 'ai_not_configured' } }));
    serverDrafts().push(row(1), row(2), row(3));

    await open();
    await flush(80);
    const calls = analysisCalls();
    await flush(120);

    expect(drafts.ai).toBe('unavailable');
    expect(calls).toBeLessThanOrEqual(2);
    expect(analysisCalls()).toBe(calls); // aucun nouvel appel ensuite
  });

  it('« Réessayer » relance l\'analyse après une indisponibilité', async () => {
    installDrafts();
    serverDrafts().push(row(1));
    await open();
    await flush(60);
    expect(drafts.ai).toBe('unavailable');

    installVision(); // la fonction est maintenant déployée
    await act(async () => { drafts.retryAnalysis(); });
    await flush(80);

    expect(drafts.ai).toBe('ok');
    expect(drafts.drafts[0].ai_status).toBe('done');
  });

  it('plafond quotidien atteint : c\'est dit, et les analyses s\'arrêtent', async () => {
    installDrafts();
    installVision(() => ({ status: 429, body: { error: 'ai_quota_exceeded' } }));
    serverDrafts().push(row(1), row(2), row(3));

    await open();
    await flush(80);

    expect(drafts.ai).toBe('quota');
    expect(analysisCalls()).toBeLessThanOrEqual(2);
  });

  it('une analyse en échec est réessayée une fois, pas indéfiniment', async () => {
    installDrafts();
    installVision((imageId) => {
      const found = serverDrafts().find((r) => r.id === imageId)!;
      found.ai_status = 'failed';
      found.ai_attempts = Number(found.ai_attempts) + 1;
      return { status: 502, body: { error: 'ai_unavailable' } };
    });
    serverDrafts().push(row(1));

    await open();
    await flush(200);

    expect(analysisCalls()).toBe(2); // essais automatiques : deux par photo
    expect(drafts.drafts[0]).toMatchObject({ ai_status: 'failed', ai_attempts: 2 });
  });

  it('une photo déjà analysée (proposition, ou « rien à proposer ») n\'est pas renvoyée à l\'IA', async () => {
    installDrafts();
    installVision();
    serverDrafts().push(
      row(1, { ai_status: 'done', ai_suggestion: XRAP, ai_attempts: 1 }),
      row(2, { ai_status: 'empty', ai_suggestion: { reason: 'several_lures', lure_count: 2 }, ai_attempts: 1 }),
    );

    await open();
    await flush(80);

    expect(analysisCalls()).toBe(0);
  });

  it('brouillon publié ailleurs pendant l\'analyse : il quitte la liste', async () => {
    installDrafts();
    installVision(() => ({ status: 404, body: { error: 'draft_not_found' } }));
    serverDrafts().push(row(1));

    await open();
    await flush(80);

    expect(drafts.drafts).toEqual([]);
  });

  it('sans session, aucune analyse n\'est demandée', async () => {
    installDrafts();
    installVision();
    await setCachedLureDrafts(USER, [asDraft(row(1))]);
    mockAuth.user = null;
    server.sessionUserId = null;

    await open();
    await flush(60);

    expect(analysisCalls()).toBe(0);
  });
});

describe('brouillons : publier, rejeter', () => {
  async function openWithOneDraft() {
    installDrafts();
    installVision();
    serverDrafts().push(row(1, { ai_status: 'done', ai_suggestion: XRAP, ai_attempts: 1 }));
    await open();
    return drafts.drafts[0];
  }

  it('publier : le leurre arrive dans ma boîte avec la photo du brouillon, qui quitte la liste', async () => {
    const draft = await openWithOneDraft();

    let outcome!: LureOutcome;
    await act(async () => { outcome = await drafts.publish(draft, lureDraft()); });

    expect(outcome).toMatchObject({ ok: true, lure: { name: 'Mon X-Rap', catalog_lure_id: 'card-1' } });
    expect(drafts.drafts).toEqual([]);
    expect(await getCachedLureDrafts(USER)).toEqual([]);
    expect(box.lures.map((l) => l.name)).toEqual(['Mon X-Rap']);
    expect(String(box.lures[0].photo_url)).toContain(`/lure-media/lures/${USER}/photo-1.jpg`);
    const call = server.log.find((l) => l.table === 'rpc:publish_lure_from_draft')?.payload as {
      p_image_id: string;
      p_payload: Record<string, unknown>;
    };
    expect(call.p_image_id).toBe('img-1');
    expect(call.p_payload).toMatchObject({ brand: 'Rapala', model: 'X-Rap', label: 'Mon X-Rap', depth_max_m: 2.4384 });
    // Le champ « photo » du formulaire n'est pas une donnée de la fiche
    expect(call.p_payload).not.toHaveProperty('localPhotoUri');
    expect(server.rows('lure_catalog')[0].photo_path).toBe(`lures/${USER}/photo-1.jpg`);
  });

  it('associer à un leurre que j\'ai déjà : c\'est lui qui est relié, son nom est gardé', async () => {
    const mine: UserLure = {
      id: 'old-1', user_id: USER, name: 'Ma vieille Rapala', size: null, color: null, notes: 'souvenir',
      photo_url: null, created_at: '2026-01-01T00:00:00Z', catalog_lure_id: null, catalog: null,
    };
    server.rows('user_lures').push({ ...mine, catalog: undefined });
    await setCachedLures(USER, [mine]);
    const draft = await openWithOneDraft();

    let outcome!: LureOutcome;
    await act(async () => { outcome = await drafts.publish(draft, lureDraft({ name: 'Autre nom' }), { linkLureId: 'old-1' }); });

    expect(outcome).toMatchObject({ ok: true, linkedExisting: true, lure: { id: 'old-1', name: 'Ma vieille Rapala' } });
    const call = server.log.find((l) => l.table === 'rpc:publish_lure_from_draft')?.payload as { p_payload: Record<string, unknown> };
    expect(call.p_payload.user_lure_id).toBe('old-1');
    expect(call.p_payload).not.toHaveProperty('notes'); // ses notes ne sont pas écrasées
    expect(box.lures).toHaveLength(1);
  });

  it('un leurre privé du même nom est relié sans qu\'on le demande (pas de doublon dans la boîte)', async () => {
    const mine: UserLure = {
      id: 'old-2', user_id: USER, name: 'mon x-rap', size: null, color: null, notes: null,
      photo_url: null, created_at: '2026-01-01T00:00:00Z', catalog_lure_id: null, catalog: null,
    };
    server.rows('user_lures').push({ ...mine, catalog: undefined });
    await setCachedLures(USER, [mine]);
    const draft = await openWithOneDraft();

    await act(async () => { await drafts.publish(draft, lureDraft({ name: 'Mon X-Rap' })); });

    const call = server.log.find((l) => l.table === 'rpc:publish_lure_from_draft')?.payload as { p_payload: Record<string, unknown> };
    expect(call.p_payload.user_lure_id).toBe('old-2');
    expect(box.lures).toHaveLength(1);
  });

  it('refus du serveur (modèle manquant) : le brouillon reste, rien n\'entre dans la boîte', async () => {
    const draft = await openWithOneDraft();

    let outcome!: LureOutcome;
    await act(async () => { outcome = await drafts.publish(draft, lureDraft({ model: '' })); });

    expect(outcome).toEqual({ ok: false, reason: 'invalid' });
    expect(drafts.drafts).toHaveLength(1);
    expect(box.lures).toEqual([]);
  });

  it('publier demande une connexion : message clair hors-ligne, le brouillon reste', async () => {
    const draft = await openWithOneDraft();
    goOffline();

    let outcome!: LureOutcome;
    await act(async () => { outcome = await drafts.publish(draft, lureDraft()); });

    expect(outcome).toEqual({ ok: false, reason: 'offline' });
    expect(drafts.drafts).toHaveLength(1);
  });

  it('signal faible pendant la publication : rien n\'est changé localement, on peut réessayer', async () => {
    const draft = await openWithOneDraft();
    server.failures.push({
      table: 'rpc:publish_lure_from_draft', op: 'select',
      result: { data: null, error: { message: 'TypeError: Network request failed', code: '' }, status: 0 },
    });

    let outcome!: LureOutcome;
    await act(async () => { outcome = await drafts.publish(draft, lureDraft()); });
    expect(outcome).toEqual({ ok: false, reason: 'network' });
    expect(drafts.drafts).toHaveLength(1);

    await act(async () => { outcome = await drafts.publish(draft, lureDraft()); });
    expect(outcome.ok).toBe(true);
    expect(drafts.drafts).toEqual([]);
  });

  it('« c\'est une fiche déjà au catalogue » : le leurre reprend l\'identité de la fiche', async () => {
    const draft = await openWithOneDraft();
    const card = {
      id: 'card-x', brand: 'Mepps', model: 'Aglia', size_label: '#3', color_name: 'Or', display_name: 'Mepps Aglia #3 Or',
      category: 'Cuillère tournante', depth_min_m: 1, depth_max_m: 3, speed_min_kmh: null, speed_max_kmh: null,
      target_species: ['Truite mouchetée'], usage_notes: null, specs_source: 'user' as const, specs_verified: true,
      photo_path: null, created_by: 'someone', status: 'active' as const,
    };

    await act(async () => { await drafts.publishToExisting(draft, card); });

    const call = server.log.find((l) => l.table === 'rpc:publish_lure_from_draft')?.payload as { p_payload: Record<string, unknown> };
    expect(call.p_payload).toMatchObject({ brand: 'Mepps', model: 'Aglia', size_label: '#3', color_name: 'Or' });
    expect(drafts.drafts).toEqual([]);
  });

  it('rejeter : la photo quitte la liste', async () => {
    const draft = await openWithOneDraft();

    let result: unknown;
    await act(async () => { result = await drafts.reject(draft); });

    expect(result).toEqual({ ok: true });
    expect(drafts.drafts).toEqual([]);
    expect(serverDrafts()[0].status).toBe('rejected');
  });

  it('rejeter sans réponse du serveur : la photo reste (elle n\'est pas rejetée)', async () => {
    const draft = await openWithOneDraft();
    server.failures.push({
      table: 'rpc:reject_lure_draft', op: 'select',
      result: { data: null, error: { message: 'TypeError: Network request failed', code: '' }, status: 0 },
    });

    let result: unknown;
    await act(async () => { result = await drafts.reject(draft); });

    expect(result).toEqual({ ok: false, reason: 'network' });
    expect(drafts.drafts).toHaveLength(1);
  });
});
