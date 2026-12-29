// Boîte à leurres vue par les écrans (hook useLureBox) :
//  • la liste vient du cache et n'est JAMAIS vidée par une panne ;
//  • créer un leurre marche toujours — sans réseau, sans session ou sans réponse,
//    il est gardé sur l'appareil et envoyé plus tard, sans doublon ;
//  • la photo part APRÈS la création ; une photo qui n'a pas pu partir n'est
//    jamais annoncée comme enregistrée ;
//  • avec le catalogue commun : la fiche est publiée, ou le leurre attend sur l'appareil.

import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import React from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';

import { server } from './helpers/fakeSupabase';

jest.mock('@/lib/supabase', () => require('./helpers/fakeSupabase'));
jest.mock('@/lib/uploadMedia', () => ({ uploadFileToStorage: jest.fn() }));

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

import {
  lureOutcomeNotice,
  setLurePhotoFailureHandler,
  useLureBox,
  type LureBox,
  type LureOutcome,
} from '@/lib/hooks/useLureBox';
import type { LureDraft } from '@/lib/lureSpecs';
import { getCachedLures, setCachedLures, syncPendingLures, type UserLure } from '@/lib/lureStorage';
import { uploadFileToStorage } from '@/lib/uploadMedia';
import { isUuid } from '@/lib/uuid';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const net = NetInfo as unknown as { __setState: (s: object) => void; __reset: () => void };
const upload = uploadFileToStorage as jest.Mock;
const manipulator = jest.requireMock('expo-image-manipulator') as {
  __calls: { uri: string; resize: unknown; options: { format?: string } }[];
  __failOn: (uri: string) => void;
  __reset: () => void;
};
const PHOTO = 'file:///data/user/0/com.pechelog.app/cache/ImagePicker/leurre.jpg';
const NETWORK_FAILURE = {
  data: null,
  error: { message: 'TypeError: Network request failed', code: '' },
  status: 0,
};

// Le magasin des leurres vit au niveau du module : chaque test a son utilisateur.
let userCount = 0;
let USER = '';

const serverLures = () => server.rows('user_lures');
const serverCards = () => server.rows('lure_catalog');
const goOffline = () => net.__setState({ isConnected: false, isInternetReachable: false });
const goOnline = () => net.__setState({ isConnected: true, isInternetReachable: true });
const names = (lures: UserLure[]) => lures.map((l) => l.name);

function lure(id: string, name: string): UserLure {
  return { id, user_id: USER, name, size: null, color: null, notes: null, photo_url: null, created_at: '2026-01-01T00:00:00Z' };
}

function draft(overrides: Partial<LureDraft> = {}): LureDraft {
  return {
    name: '',
    brand: null,
    model: null,
    size: null,
    color: null,
    category: null,
    depthMinM: null,
    depthMaxM: null,
    speedMinKmh: null,
    speedMaxKmh: null,
    targetSpecies: [],
    usageNotes: null,
    notes: null,
    localPhotoUri: undefined,
    ...overrides,
  };
}

/** Traduction factice : la clé, suivie du nom du leurre s'il est fourni. */
const t = (key: string, vars?: Record<string, string | number>) => (vars?.name ? `${key}|${vars.name}` : key);

/** Le serveur a le catalogue commun : fonctions publish_lure et is_admin. */
function installCatalog() {
  server.rpc.is_admin = () => ({ data: false, error: null, status: 200 });
  server.rpc.publish_lure = (args) => {
    const p = args.p_payload as Record<string, unknown>;
    const display = [p.brand, p.model, p.size_label, p.color_name].filter(Boolean).join(' ');
    const cards = serverCards();
    let card = cards.find((c) => c.display_name === display);
    const wasExisting = !!card;
    if (!card) {
      card = {
        id: `card-${cards.length + 1}`,
        brand: p.brand ?? null,
        model: p.model,
        size_label: p.size_label ?? null,
        color_name: p.color_name ?? null,
        display_name: display,
        category: p.category ?? null,
        target_species: p.target_species ?? [],
        photo_path: p.photo_path ?? null,
        created_by: server.sessionUserId,
        status: 'active',
      };
      cards.push(card);
    }
    const box = serverLures();
    let row = p.user_lure_id
      ? box.find((r) => r.id === p.user_lure_id)
      : box.find((r) => r.user_id === server.sessionUserId && r.catalog_lure_id === card!.id);
    const boxExisting = !!row && !p.user_lure_id;
    if (!row) {
      row = {
        id: `box-${box.length + 1}`,
        user_id: server.sessionUserId,
        name: p.label ?? display,
        size: card.size_label,
        color: card.color_name,
        notes: p.notes ?? null,
        photo_url: p.photo_url ?? null,
        created_at: '2026-01-01T00:00:00Z',
        catalog_lure_id: card.id,
      };
      box.push(row);
    } else if (p.user_lure_id) {
      row.catalog_lure_id = card.id;
    }
    return {
      data: { was_existing: wasExisting, box_existing: boxExisting, user_lure: { ...row }, catalog: { ...card } },
      error: null,
      status: 200,
    };
  };
}

let box: LureBox;
function Probe() {
  box = useLureBox();
  return null;
}

let renderer: ReactTestRenderer | null = null;

async function flush(ms = 25) {
  await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
}

/** Ouvre un écran qui montre la boîte à leurres et attend le chargement local. */
async function open() {
  await act(async () => { renderer = TestRenderer.create(<Probe />); });
  await flush();
}

async function close() {
  if (renderer) await act(async () => { renderer?.unmount(); });
  renderer = null;
}

async function create(overrides: Partial<LureDraft>): Promise<LureOutcome> {
  let outcome!: LureOutcome;
  await act(async () => { outcome = await box.createLure(draft(overrides)); });
  return outcome;
}

async function refresh() {
  await act(async () => { await box.refresh(true); });
  await flush();
}

beforeEach(async () => {
  USER = `user-${++userCount}`;
  await AsyncStorage.clear();
  server.reset();
  server.sessionUserId = USER;
  net.__reset();
  mockAuth.user = { id: USER };
  mockAuth.cachedUserId = USER;
  upload.mockReset();
  upload.mockResolvedValue(undefined);
  manipulator.__reset();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  await close();
  setLurePhotoFailureHandler(null);
  jest.restoreAllMocks();
});

describe('boîte à leurres : lecture', () => {
  it('régression : hors-ligne, la boîte vient du cache et le cache N\'EST PAS vidé', async () => {
    await setCachedLures(USER, [lure('l1', 'Rapala'), lure('l2', 'Williams')]);
    goOffline();

    await open();

    expect(names(box.lures)).toEqual(['Rapala', 'Williams']);
    expect(await getCachedLures(USER)).toHaveLength(2);
  });

  it('régression : une erreur serveur ne vide ni la boîte ni le cache', async () => {
    await setCachedLures(USER, [lure('l1', 'Rapala')]);
    server.online = false; // « connecté » selon l'OS, mais rien ne passe

    await open();

    expect(names(box.lures)).toEqual(['Rapala']);
    expect(await getCachedLures(USER)).toHaveLength(1);
  });

  it('en ligne : le cache est affiché tout de suite, puis mis à jour depuis le serveur', async () => {
    await setCachedLures(USER, [lure('l1', 'Ancien')]);
    serverLures().push(lure('l1', 'Rapala'), lure('l2', 'Mepps'));
    server.latencyMs = 40;

    await act(async () => { renderer = TestRenderer.create(<Probe />); });
    await flush(10);
    expect(names(box.lures)).toEqual(['Ancien']); // le serveur n'a pas encore répondu

    await flush(120);
    expect(names(box.lures)).toEqual(['Mepps', 'Rapala']);
    expect(names(await getCachedLures(USER))).toEqual(['Mepps', 'Rapala']);
  });

  it('un serveur réellement sans leurre vide bien la liste', async () => {
    await setCachedLures(USER, [lure('l1', 'Supprimé ailleurs')]);

    await open();

    expect(box.lures).toEqual([]);
  });

  it('utilisateur connu mais sans session : la boîte vient du cache, rien n\'est demandé au serveur', async () => {
    await setCachedLures(USER, [lure('l1', 'Rapala')]);
    mockAuth.user = null;
    server.sessionUserId = null;

    await open();

    expect(names(box.lures)).toEqual(['Rapala']);
    expect(box.canCreate).toBe(true);
    expect(box.canWrite).toBe(false);
    expect(server.log).toEqual([]);
  });
});

describe('boîte à leurres : créer sans réseau', () => {
  it('le leurre est créé sur l\'appareil, utilisable tout de suite', async () => {
    goOffline();
    await open();

    const outcome = await create({ name: 'Leurre du jour', color: 'Or' });

    expect(outcome).toMatchObject({ ok: true, pendingLocal: true, lure: { name: 'Leurre du jour', pending: true } });
    expect(outcome.ok && isUuid(outcome.lure.id)).toBe(true);
    expect(names(box.lures)).toEqual(['Leurre du jour']);
    expect(names(await getCachedLures(USER))).toEqual(['Leurre du jour']);
    expect(server.count('user_lures', 'insert')).toBe(0);
    expect(lureOutcomeNotice(outcome, t)).toEqual({
      title: 'lureBox.pendingTitle',
      body: 'lureBox.pendingBody|Leurre du jour',
    });
  });

  it('il est envoyé au retour du réseau, avec le même identifiant', async () => {
    goOffline();
    await open();
    const outcome = await create({ name: 'Leurre du jour' });

    goOnline();
    await refresh();

    expect(serverLures()).toHaveLength(1);
    expect(serverLures()[0]).toMatchObject({ id: outcome.ok && outcome.lure.id, name: 'Leurre du jour', user_id: USER });
    expect(box.lures[0].pending).toBeUndefined();
    expect((await getCachedLures(USER))[0].pending).toBeUndefined();
  });

  it('utilisateur connu mais session expirée : la création marche aussi (avant : « Sauvegarder » ne faisait rien)', async () => {
    mockAuth.user = null;
    server.sessionUserId = null;
    await open();

    const outcome = await create({ name: 'Sans session' });

    expect(outcome).toMatchObject({ ok: true, pendingLocal: true });
    expect(names(box.lures)).toEqual(['Sans session']);
    expect(server.log).toEqual([]);
  });

  it('signal faible : le serveur ne répond pas → gardé sur l\'appareil, renvoyé plus tard SANS doublon', async () => {
    await open();
    server.failures.push({ table: 'user_lures', op: 'insert', result: NETWORK_FAILURE });

    const outcome = await create({ name: 'Signal faible' });
    expect(outcome).toMatchObject({ ok: true, pendingLocal: true });

    await refresh();

    expect(serverLures()).toHaveLength(1);
    expect(serverLures()[0].id).toBe(outcome.ok && outcome.lure.id);
    expect(box.lures.map((l) => [l.name, l.pending])).toEqual([['Signal faible', undefined]]);
  });

  it('refus explicite du serveur : erreur affichée, rien n\'est gardé', async () => {
    await open();
    server.failures.push({
      table: 'user_lures', op: 'insert',
      result: { data: null, error: { message: 'value too long', code: '22001' }, status: 400 },
    });

    const outcome = await create({ name: 'Trop long' });

    expect(outcome).toEqual({ ok: false, reason: 'error' });
    expect(box.lures).toEqual([]);
    expect(await getCachedLures(USER)).toEqual([]);
  });

  it('un leurre en attente survit à un rafraîchissement depuis le serveur', async () => {
    goOffline();
    await open();
    await create({ name: 'Local' });
    goOnline();
    serverLures().push(lure('l1', 'Serveur'));
    // l'envoi du leurre local échoue cette fois-ci
    server.failures.push({ table: 'user_lures', op: 'insert', result: NETWORK_FAILURE });

    await refresh();

    expect(names(box.lures)).toEqual(['Local', 'Serveur']);
    expect(box.lures.find((l) => l.name === 'Local')?.pending).toBe(true);
  });

  it('retirer un leurre en attente ne demande pas le serveur', async () => {
    goOffline();
    await open();
    const outcome = await create({ name: 'À retirer' });

    let removal: unknown;
    await act(async () => { removal = outcome.ok ? await box.removeLure(outcome.lure) : null; });

    expect(removal).toEqual({ ok: true });
    expect(box.lures).toEqual([]);
    expect(server.log).toEqual([]);
  });

  it('un leurre du même nom est déjà dans la boîte : pas de doublon', async () => {
    await setCachedLures(USER, [lure('l1', 'Rapala')]);
    goOffline();
    await open();

    const outcome = await create({ name: 'rapala' });

    expect(outcome).toMatchObject({ ok: true, boxExisting: true, lure: { id: 'l1' } });
    expect(box.lures).toHaveLength(1);
  });

  it('des leurres envoyés par le moteur de synchronisation ne sont plus « en attente » dans la boîte', async () => {
    goOffline();
    await open();
    await create({ name: 'Envoyé par le moteur' });
    goOnline();

    await act(async () => { await syncPendingLures(USER); }); // ce que fait lib/syncEngine.ts
    await flush();

    expect(serverLures()).toHaveLength(1);
    expect(box.lures[0].pending).toBeUndefined();
  });
});

describe('boîte à leurres : catalogue commun', () => {
  it('en ligne : la fiche est publiée et le leurre arrive dans la boîte', async () => {
    installCatalog();
    await open();

    const outcome = await create({ name: 'Mon X-Rap', brand: 'Rapala', model: 'X-Rap', size: '10 cm', depthMinM: 1, depthMaxM: 2.5 });

    expect(outcome).toMatchObject({ ok: true, lure: { name: 'Mon X-Rap', catalog_lure_id: 'card-1' } });
    expect(outcome.ok && outcome.pendingLocal).toBeFalsy();
    expect(serverCards()).toHaveLength(1);
    expect(names(box.lures)).toEqual(['Mon X-Rap']);
    // Le champ « photo » du formulaire n'est pas envoyé à la fonction
    const payload = server.log.find((l) => l.table === 'rpc:publish_lure')?.payload as { p_payload: object };
    expect(payload.p_payload).toMatchObject({ model: 'X-Rap', brand: 'Rapala', label: 'Mon X-Rap', depth_max_m: 2.5 });
    expect(payload.p_payload).not.toHaveProperty('localPhotoUri');
  });

  it('catalogue non installé sur le serveur : le leurre est enregistré comme leurre privé, et c\'est dit', async () => {
    await open(); // aucune fonction publish_lure sur ce serveur

    const outcome = await create({ name: 'Mepps Aglia', brand: 'Mepps', model: 'Aglia' });

    expect(outcome).toMatchObject({ ok: true, savedPrivately: true, lure: { name: 'Mepps Aglia', catalog_lure_id: null } });
    expect(serverLures()).toHaveLength(1);
    expect(box.catalogAvailable).toBe(false);
    expect(lureOutcomeNotice(outcome, t)?.title).toBe('lureBox.savedPrivatelyTitle');
  });

  it('publication sans réponse (signal faible) : le leurre attend sur l\'appareil, la fiche reste à publier', async () => {
    installCatalog();
    await open();
    server.failures.push({ table: 'rpc:publish_lure', op: 'select', result: NETWORK_FAILURE });

    const outcome = await create({ name: 'Mepps Aglia', brand: 'Mepps', model: 'Aglia' });

    expect(outcome).toMatchObject({ ok: true, pendingLocal: true, cardNotPublished: true, lure: { pending: true } });
    expect(serverCards()).toHaveLength(0);
    expect(lureOutcomeNotice(outcome, t)).toEqual({
      title: 'lureBox.pendingTitle',
      body: 'lureBox.pendingBodyCard|Mepps Aglia',
    });
  });

  it('publier un leurre en attente le remplace par sa version publiée (un seul leurre dans la boîte)', async () => {
    goOffline();
    await open();
    const pending = await create({ name: 'Mepps Aglia', brand: 'Mepps', model: 'Aglia' });
    goOnline();
    installCatalog();

    let outcome!: LureOutcome;
    await act(async () => {
      outcome = pending.ok
        ? await box.saveLure(pending.lure, draft({ name: 'Mepps Aglia', brand: 'Mepps', model: 'Aglia' }), { publish: true })
        : pending;
    });

    expect(outcome).toMatchObject({ ok: true, lure: { name: 'Mepps Aglia', catalog_lure_id: 'card-1' } });
    expect(box.lures.map((l) => [l.name, l.pending, l.catalog_lure_id])).toEqual([['Mepps Aglia', undefined, 'card-1']]);
  });

  it('modifier un leurre déjà sur le serveur demande une connexion (message clair, rien n\'est changé)', async () => {
    serverLures().push(lure('l1', 'Rapala'));
    await open();
    goOffline();

    let outcome!: LureOutcome;
    await act(async () => { outcome = await box.saveLure(box.lures[0], draft({ name: 'Autre nom' })); });

    expect(outcome).toEqual({ ok: false, reason: 'offline' });
    expect(names(box.lures)).toEqual(['Rapala']);
  });
});

describe('boîte à leurres : photo', () => {
  it('en ligne : le leurre existe d\'abord, la photo est envoyée ensuite puis inscrite (serveur + boîte)', async () => {
    await open();

    const outcome = await create({ name: 'Cuillère maison', localPhotoUri: PHOTO });

    // Le leurre est utilisable sans attendre la photo
    expect(outcome).toMatchObject({ ok: true, lure: { name: 'Cuillère maison' } });
    await flush();

    expect(upload).toHaveBeenCalledTimes(1);
    // C'est la photo PRÉPARÉE (réduite, réenregistrée sans les données de l'appareil) qui part
    expect(upload.mock.calls[0][0]).toBe(`${PHOTO}.prepared.jpg`);
    expect(manipulator.__calls[0]).toMatchObject({ uri: PHOTO, options: { format: 'jpeg' } });
    expect(upload.mock.calls[0][1]).toMatch(new RegExp(`^lures/${USER}/\\d+-[a-z0-9]{6}\\.jpg$`));
    expect(upload.mock.calls[0][3]).toBe('lure-media'); // bucket public des leurres, pas celui des prises
    expect(String(box.lures[0].photo_url)).toContain(`/lure-media/lures/${USER}/`);
    expect(serverLures()[0].photo_url).toBe(box.lures[0].photo_url);
    expect((await getCachedLures(USER))[0].photo_url).toBe(box.lures[0].photo_url);
  });

  it('RÈGLE : photo impossible à préparer → RIEN n\'est envoyé (le fichier d\'origine porte la position GPS) ; l\'utilisateur est prévenu', async () => {
    const warned: string[] = [];
    setLurePhotoFailureHandler((l) => warned.push(l.name));
    manipulator.__failOn(PHOTO);
    await open();

    await create({ name: 'Cuillère maison', localPhotoUri: PHOTO });
    await flush();

    expect(upload).not.toHaveBeenCalled();
    expect(warned).toEqual(['Cuillère maison']);
    // Le leurre, lui, est bien créé — sans photo
    expect(box.lures[0]).toMatchObject({ name: 'Cuillère maison', photo_url: null });
    expect(serverLures()[0].photo_url).toBeNull();
  });

  it('hors-ligne : rien n\'est tenté, le leurre reste utilisable sans photo et l\'utilisateur est prévenu', async () => {
    goOffline();
    await open();

    const outcome = await create({ name: 'Cuillère maison', localPhotoUri: PHOTO });
    await flush();

    expect(upload).not.toHaveBeenCalled();
    expect(box.lures[0]).toMatchObject({ name: 'Cuillère maison', photo_url: null, pending: true });
    expect(lureOutcomeNotice(outcome, t)?.body).toBe('lureBox.pendingBodyCard|Cuillère maison');
  });

  it('envoi de la photo en échec : l\'utilisateur est prévenu, le leurre n\'est pas modifié', async () => {
    const warned: string[] = [];
    setLurePhotoFailureHandler((l) => warned.push(l.name));
    await open();
    upload.mockRejectedValue(new Error('Network request failed'));

    await create({ name: 'Cuillère maison', localPhotoUri: PHOTO });
    await flush();

    expect(warned).toEqual(['Cuillère maison']);
    expect(serverLures()[0].photo_url).toBeNull();
    expect(box.lures[0].photo_url).toBeNull();
  });

  it('photo envoyée mais leurre non mis à jour sur le serveur : pas de fausse photo locale', async () => {
    const warned: string[] = [];
    setLurePhotoFailureHandler((l) => warned.push(l.name));
    await open();
    server.failures.push({ table: 'user_lures', op: 'update', result: NETWORK_FAILURE });

    await create({ name: 'Cuillère maison', localPhotoUri: PHOTO });
    await flush();

    // Sinon la photo aurait disparu « toute seule » au rafraîchissement suivant
    expect(warned).toEqual(['Cuillère maison']);
    expect(box.lures[0].photo_url).toBeNull();
    expect((await getCachedLures(USER))[0].photo_url).toBeNull();
  });

  it('leurre encore en attente (signal faible) : la photo est gardée avec lui et part au moment de son envoi', async () => {
    await open();
    server.failures.push({ table: 'user_lures', op: 'insert', result: NETWORK_FAILURE });

    const outcome = await create({ name: 'Cuillère maison', localPhotoUri: PHOTO });
    await flush();

    expect(outcome).toMatchObject({ ok: true, pendingLocal: true, cardNotPublished: false });
    expect(box.lures[0].pending).toBe(true);
    expect(box.lures[0].photo_url).toBeTruthy();
    expect(serverLures()).toHaveLength(0); // le leurre n'est pas encore sur le serveur

    await refresh();

    expect(serverLures()[0]).toMatchObject({ id: outcome.ok && outcome.lure.id, photo_url: box.lures[0].photo_url });
  });

  it('fiche que je viens de créer : ma photo devient aussi sa photo de référence', async () => {
    installCatalog();
    await open();

    await create({ name: 'Mon X-Rap', brand: 'Rapala', model: 'X-Rap', localPhotoUri: PHOTO });
    await flush();

    expect(String(serverCards()[0].photo_path)).toMatch(new RegExp(`^lures/${USER}/\\d+-[a-z0-9]{6}\\.jpg$`));
    expect(box.lures[0].catalog?.photo_path).toBe(serverCards()[0].photo_path);
    expect(String(box.lures[0].photo_url)).toContain(String(serverCards()[0].photo_path));
  });
});
