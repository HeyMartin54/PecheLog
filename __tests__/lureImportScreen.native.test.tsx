// Écran « Leurres par photo » (app/lure-import.tsx) et formulaire de vérification :
//  • les photos choisies deviennent des fiches à vérifier, avec la proposition de l'IA ;
//  • le formulaire s'ouvre pré-rempli ; enregistrer publie le leurre et passe à la
//    photo suivante SANS se fermer ;
//  • une proposition qui arrive pendant que le formulaire est ouvert n'écrase jamais
//    ce que le pêcheur a déjà saisi.

import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import * as FileSystem from 'expo-file-system/legacy';
import { encode as encodeJpeg } from 'jpeg-js';
import React from 'react';
import { Alert, Modal, Text, TextInput } from 'react-native';
import TestRenderer, { act, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

import { server, type FunctionReply } from './helpers/fakeSupabase';
import { draftRow, installDraftFunctions, installVision, XRAP } from './helpers/lureDraftsServer';
import { BLUE, GOLD, RED, ellipse, floorScene } from './helpers/lureSheetScene';

// ─── Simulations ─────────────────────────────────────────────────────────────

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
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }) }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: jest.fn(),
  launchCameraAsync: jest.fn(),
  requestCameraPermissionsAsync: jest.fn(async () => ({ status: 'granted' })),
}));

// ─── Imports testés (après les simulations) ──────────────────────────────────

import * as ImagePicker from 'expo-image-picker';

import LureImportScreen from '@/app/lure-import';
import { resetLureDraftsForTests } from '@/lib/hooks/useLureDrafts';
import { resetLureIntakeForTests } from '@/lib/lureIntake';
import { setCachedLures, type UserLure } from '@/lib/lureStorage';
import { uploadFileToStorage } from '@/lib/uploadMedia';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const net = NetInfo as unknown as { __reset: () => void };
const fs = FileSystem as unknown as { __addFile: (uri: string) => void; __reset: () => void };
const manipulator = jest.requireMock('expo-image-manipulator') as {
  __reset: () => void;
  __setBase64: (uri: string, base64: string) => void;
};
const upload = uploadFileToStorage as jest.Mock;
const pickLibrary = ImagePicker.launchImageLibraryAsync as jest.Mock;

let userCount = 0;
let USER = '';
const row = (n: number, overrides: Record<string, unknown> = {}) => draftRow(USER, n, overrides);
const serverDrafts = () => server.rows('lure_images');

const MEPPS = {
  ...XRAP,
  brand: 'Mepps',
  model: 'Aglia',
  size_label: '#3',
  color_name: 'Or',
  category: 'Cuillère tournante',
  depth_min_m: 0.6096,
  depth_max_m: 1.8288,
  speed_min_kmh: null,
  speed_max_kmh: null,
  target_species: ['Perchaude'],
  usage_notes: '',
};

/** Un peu plus que le délai pendant lequel « Sauvegarder » n'agit pas après le passage à la photo suivante. */
const NEXT_PHOTO_DELAY_MS = 800;

async function flush(ms = 30) {
  await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
}

const textOf = (node: ReactTestInstance) =>
  node.findAllByType(Text).map((n) => ([] as unknown[]).concat(n.props.children).join('')).join(' | ');

let renderer: ReactTestRenderer | null = null;
let alertSpy: jest.SpyInstance;

function screen(): ReactTestRenderer {
  if (!renderer) throw new Error("l'écran n'est pas affiché");
  return renderer;
}

/** Bouton (zone pressable) dont le texte contient `label` — le plus profond dans l'arbre. */
function button(label: string): ReactTestInstance {
  const candidates = screen().root.findAll(
    (n) => typeof n.type !== 'string' && typeof n.props.onPress === 'function' && textOf(n).includes(label),
  );
  const target = candidates[candidates.length - 1];
  if (!target) throw new Error(`bouton introuvable : ${label}`);
  return target;
}

async function press(label: string) {
  const target = button(label);
  await act(async () => { await target.props.onPress(); });
  await flush();
}

const allText = () => textOf(screen().root);
const input = (placeholder: string, nth = 0): ReactTestInstance => {
  const found = screen().root.findAllByType(TextInput).filter((n) => n.props.placeholder === placeholder);
  if (!found[nth]) throw new Error(`champ introuvable : ${placeholder}`);
  return found[nth];
};
const valueOf = (placeholder: string, nth = 0) => String(input(placeholder, nth).props.value ?? '');
async function type(placeholder: string, text: string, nth = 0) {
  await act(async () => { input(placeholder, nth).props.onChangeText(text); });
}
const formOpen = () => screen().root.findAllByType(Modal).some((m) => m.props.visible === true);
const rpcPayload = (name: string) =>
  server.log.filter((l) => l.table === `rpc:${name}`).map((l) => l.payload as Record<string, unknown>);

async function renderScreen() {
  await act(async () => { renderer = TestRenderer.create(<LureImportScreen />); });
  await flush(60);
}

beforeEach(async () => {
  USER = `cccccccc-cccc-4ccc-8ccc-${String(++userCount).padStart(12, '0')}`;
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
  pickLibrary.mockReset();
  // Une confirmation (Alert à boutons) est acceptée ; un simple message est noté.
  alertSpy = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
    const confirm = buttons?.[buttons.length - 1];
    confirm?.onPress?.();
  });
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  installDraftFunctions();
});

afterEach(async () => {
  if (renderer) await act(async () => { renderer?.unmount(); });
  renderer = null;
  resetLureIntakeForTests();
  resetLureDraftsForTests();
  jest.restoreAllMocks();
});

describe('leurres par photo : import', () => {
  it('les photos choisies dans la galerie deviennent des fiches à vérifier, avec la proposition de l\'IA', async () => {
    installVision();
    const assets = [1, 2].map((n) => {
      const uri = `file:///cache/ImagePicker/galerie-${n}.jpg`;
      fs.__addFile(uri);
      fs.__addFile(`${uri}.prepared.jpg`);
      return { uri, width: 3000, height: 4000 };
    });
    pickLibrary.mockResolvedValue({ canceled: false, assets });
    await renderScreen();
    expect(allText()).toContain('lureImport.empty');

    await press('lureImport.pick');
    await flush(150);

    // Plusieurs photos d'un coup, sans recompression par le sélecteur
    expect(pickLibrary).toHaveBeenCalledWith(expect.objectContaining({ allowsMultipleSelection: true, quality: 1 }));
    expect(upload).toHaveBeenCalledTimes(2);
    expect(upload.mock.calls.every((c) => String(c[1]).startsWith(`lures/${USER}/`) && c[3] === 'lure-media')).toBe(true);
    expect(serverDrafts()).toHaveLength(2);
    expect(allText()).toContain('lureImport.sectionReview');
    expect(allText()).toContain('Rapala X-Rap 10 cm Perch');
    expect(allText()).not.toContain('lureImport.empty');
  });

  it('une photo de plusieurs leurres est découpée : chaque leurre devient une fiche à vérifier', async () => {
    installVision();
    const sheet = 'file:///cache/ImagePicker/groupe.jpg';
    // Ce que l'app lira de la photo : trois leurres posés sur un sol gris.
    const scene = floorScene(480, 640);
    ellipse(scene, 120, 110, 55, 20, RED);
    ellipse(scene, 330, 300, 18, 50, GOLD);
    ellipse(scene, 150, 500, 50, 18, BLUE);
    manipulator.__setBase64(sheet, Buffer.from(encodeJpeg({ data: scene.data, width: 480, height: 640 }, 92).data).toString('base64'));
    // Fichiers que l'outil d'image produira : les découpes, puis leur version préparée pour l'envoi.
    for (const n of [0, 1, 2]) {
      fs.__addFile(`${sheet}.crop${n}.jpg`);
      fs.__addFile(`${sheet}.crop${n}.jpg.prepared.jpg`);
    }
    pickLibrary.mockResolvedValue({ canceled: false, assets: [{ uri: sheet, width: 3000, height: 4000 }] });
    await renderScreen();

    await press('lureImport.cutPhotos');
    await flush(900);

    // L'écran de découpe s'ouvre sur la photo, avec un cadre par leurre ; rien n'est encore envoyé.
    expect(allText()).toContain('lureSheet.title');
    expect(screen().root.findAll((n) => typeof n.type === 'string' && n.props.testID === 'lure-sheet-frame')).toHaveLength(3);
    expect(upload).not.toHaveBeenCalled();

    await press('lureSheet.import');
    await flush(300);

    // Trois photos de leurres — jamais la photo d'origine — suivent le chemin habituel.
    expect(allText()).not.toContain('lureSheet.title');
    expect(upload).toHaveBeenCalledTimes(3);
    const sent = upload.mock.calls.map((c) => String(c[0]));
    expect(sent.every((uri) => !uri.endsWith('groupe.jpg'))).toBe(true);
    expect(serverDrafts()).toHaveLength(3);
    expect(allText()).toContain('lureImport.sectionReview');
  });

  it('sélection annulée : rien ne change', async () => {
    pickLibrary.mockResolvedValue({ canceled: true, assets: null });
    await renderScreen();

    await press('lureImport.pick');

    expect(upload).not.toHaveBeenCalled();
    expect(allText()).toContain('lureImport.empty');
  });

  it('double appui sur le bouton des photos : un seul sélecteur s\'ouvre', async () => {
    let release: (value: unknown) => void = () => undefined;
    pickLibrary.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    await renderScreen();

    const target = button('lureImport.pick');
    await act(async () => {
      void target.props.onPress();
      void target.props.onPress();
    });
    await act(async () => { release({ canceled: true, assets: null }); });

    expect(pickLibrary).toHaveBeenCalledTimes(1);
  });

  it('IA indisponible : le bandeau le dit, et la fiche se remplit quand même à la main', async () => {
    serverDrafts().push(row(1)); // aucune fonction serveur déployée
    await renderScreen();
    await flush(80);

    expect(allText()).toContain('lureImport.aiUnavailable');
    expect(allText()).toContain('lureImport.noProposal');

    await press('lureImport.noProposal');
    expect(formOpen()).toBe(true);
    expect(allText()).toContain('lureImport.notice.none');
    await type('lureForm.modelPlaceholder', 'Wabler');
    await press('detail.save');

    expect(rpcPayload('publish_lure_from_draft')[0]).toMatchObject({ p_image_id: 'img-1', p_payload: { model: 'Wabler' } });
    expect(formOpen()).toBe(false);
  });
});

describe('leurres par photo : vérification', () => {
  it('le formulaire s\'ouvre pré-rempli par la proposition (profondeur en pieds)', async () => {
    serverDrafts().push(row(1, { ai_status: 'done', ai_suggestion: XRAP, ai_attempts: 1 }));
    await renderScreen();

    await press('Rapala X-Rap 10 cm Perch');

    expect(formOpen()).toBe(true);
    expect(allText()).toContain('lureForm.titleReview');
    expect(allText()).toContain('lureImport.notice.ai');
    expect(valueOf('lureForm.brandPlaceholder')).toBe('Rapala');
    expect(valueOf('lureForm.modelPlaceholder')).toBe('X-Rap');
    expect(valueOf('lureForm.sizePlaceholder')).toBe('10 cm');
    expect(valueOf('lureForm.colorPlaceholder')).toBe('Perch');
    expect([valueOf('lureForm.min', 0), valueOf('lureForm.max', 0)]).toEqual(['3', '8']); // 0,91–2,44 m
    expect([valueOf('lureForm.min', 1), valueOf('lureForm.max', 1)]).toEqual(['3', '6']);
    expect(valueOf('lureForm.usageNotesPlaceholder')).toBe('Traîne lente.');
    // La photo est celle du brouillon : on ne la change pas ici
    expect(allText()).not.toContain('lureForm.change');
    expect(allText()).not.toContain('lureForm.addPhoto');
  });

  it('enregistrer publie le leurre et passe à la photo suivante, dans le même formulaire', async () => {
    serverDrafts().push(
      row(1, { ai_status: 'done', ai_suggestion: XRAP, ai_attempts: 1 }),
      row(2, { ai_status: 'done', ai_suggestion: MEPPS, ai_attempts: 1 }),
    );
    await renderScreen();
    await press('Rapala X-Rap 10 cm Perch');

    await type('lureForm.max', '10', 0); // le pêcheur corrige la profondeur
    await press('detail.save');

    const sent = rpcPayload('publish_lure_from_draft')[0] as { p_image_id: string; p_payload: Record<string, unknown> };
    expect(sent.p_image_id).toBe('img-1');
    expect(sent.p_payload).toMatchObject({ brand: 'Rapala', model: 'X-Rap', label: 'Rapala X-Rap 10 cm Perch' });
    expect(sent.p_payload.depth_max_m).toBeCloseTo(3.048, 3); // 10 pi
    expect(sent.p_payload.depth_min_m).toBeCloseTo(0.9144, 3);
    // Photo suivante, dans le même formulaire
    expect(formOpen()).toBe(true);
    expect(valueOf('lureForm.brandPlaceholder')).toBe('Mepps');
    expect(valueOf('lureForm.modelPlaceholder')).toBe('Aglia');
    expect([valueOf('lureForm.min', 1), valueOf('lureForm.max', 1)]).toEqual(['', '']); // pas de vitesse proposée

    await flush(NEXT_PHOTO_DELAY_MS); // le temps de lire la photo suivante (voir le test du double appui)
    await press('detail.save');
    expect(rpcPayload('publish_lure_from_draft')).toHaveLength(2);
    expect(formOpen()).toBe(false); // plus rien à vérifier
    expect(allText()).toContain('lureImport.empty');
  });

  it('double appui sur « Enregistrer » : un seul leurre est publié', async () => {
    serverDrafts().push(row(1, { ai_status: 'done', ai_suggestion: XRAP, ai_attempts: 1 }));
    await renderScreen();
    await press('Rapala X-Rap 10 cm Perch');

    const save = button('detail.save');
    await act(async () => {
      void save.props.onPress();
      void save.props.onPress();
    });
    await flush(80);

    expect(rpcPayload('publish_lure_from_draft')).toHaveLength(1);
  });

  it('refus du serveur : le formulaire reste ouvert, la saisie n\'est pas perdue', async () => {
    serverDrafts().push(row(1, { ai_status: 'done', ai_suggestion: XRAP, ai_attempts: 1 }));
    await renderScreen();
    await press('Rapala X-Rap 10 cm Perch');
    await type('lureForm.colorPlaceholder', 'Perche dorée');
    server.failures.push({
      table: 'rpc:publish_lure_from_draft', op: 'select',
      result: { data: null, error: { message: 'TypeError: Network request failed', code: '' }, status: 0 },
    });

    await press('detail.save');

    expect(alertSpy).toHaveBeenCalledWith('lureBox.fail.network.title', 'lureBox.fail.network.body');
    expect(formOpen()).toBe(true);
    expect(valueOf('lureForm.colorPlaceholder')).toBe('Perche dorée');
    expect(serverDrafts()[0].status).toBe('draft');
  });

  it('associer à un leurre que j\'ai déjà : c\'est lui qui est relié', async () => {
    const mine: UserLure = {
      id: 'old-1', user_id: USER, name: 'Ma vieille Rapala', size: null, color: null, notes: null,
      photo_url: null, created_at: '2026-01-01T00:00:00Z', catalog_lure_id: null, catalog: null,
    };
    server.rows('user_lures').push({ ...mine, catalog: undefined });
    await setCachedLures(USER, [mine]);
    serverDrafts().push(row(1, { ai_status: 'done', ai_suggestion: XRAP, ai_attempts: 1 }));
    await renderScreen();
    await press('Rapala X-Rap 10 cm Perch');

    expect(allText()).toContain('lureForm.linkLabel');
    await press('Ma vieille Rapala');
    // Le nom du leurre existant est conservé : le champ « mon nom » disparaît
    expect(allText()).toContain('lureForm.linkChosen');
    await press('detail.save');

    const sent = rpcPayload('publish_lure_from_draft')[0] as { p_payload: Record<string, unknown> };
    expect(sent.p_payload.user_lure_id).toBe('old-1');
  });

  it('écarter une photo : confirmation demandée, puis photo suivante', async () => {
    serverDrafts().push(
      row(1, { ai_status: 'empty', ai_suggestion: { reason: 'several_lures', lure_count: 3 }, ai_attempts: 1 }),
      row(2, { ai_status: 'done', ai_suggestion: MEPPS, ai_attempts: 1 }),
    );
    await renderScreen();
    expect(allText()).toContain('lureImport.reason.several_lures');

    await press('lureImport.reason.several_lures');
    expect(allText()).toContain('lureImport.notice.several');
    await press('lureForm.rejectPhoto');

    expect(alertSpy.mock.calls[0][0]).toBe('lureForm.rejectTitle');
    expect(serverDrafts()[0].status).toBe('rejected');
    expect(formOpen()).toBe(true);
    expect(valueOf('lureForm.brandPlaceholder')).toBe('Mepps');
  });

  it('RÈGLE : le formulaire ouvert ne dépend pas de la liste — une photo qui en sort ne le ferme pas sous les doigts', async () => {
    // (C'est aussi ce qui évite que le formulaire se ferme puis se rouvre entre deux
    // photos : la photo publiée quitte la liste AVANT que la suivante soit choisie.)
    serverDrafts().push(
      row(1, { ai_status: 'done', ai_suggestion: XRAP, ai_attempts: 1 }),
      row(2, { ai_status: 'done', ai_suggestion: MEPPS, ai_attempts: 1 }),
    );
    await renderScreen();
    expect(allText()).toContain('Poisson nageur · '); // la ligne de la photo, dans la liste
    await press('Rapala X-Rap 10 cm Perch');
    await type('lureForm.colorPlaceholder', 'Perche dorée');

    // La photo est publiée depuis un autre appareil ; la liste est relue
    serverDrafts()[0].status = 'reference';
    const refresher = screen().root.findAll((n) => typeof n.props.onRefresh === 'function')[0];
    await act(async () => { await refresher.props.onRefresh(); });
    await flush(60);

    expect(allText()).not.toContain('Poisson nageur · '); // sa ligne a quitté la liste
    expect(formOpen()).toBe(true); // le formulaire, lui, est toujours là
    expect(valueOf('lureForm.colorPlaceholder')).toBe('Perche dorée'); // avec la saisie en cours

    // Enregistrer : le serveur répond que la photo n'est plus à vérifier — c'est dit, sans rien casser
    await press('detail.save');
    expect(alertSpy).toHaveBeenCalledWith('lureBox.fail.draft_gone.title', 'lureBox.fail.draft_gone.body');
    expect(formOpen()).toBe(false);
    expect(allText()).toContain('Mepps Aglia #3 Or');
  });

  it('RÈGLE : un appui en trop sur « Sauvegarder » (double appui, serveur rapide) ne confirme PAS la photo suivante sans relecture', async () => {
    serverDrafts().push(
      row(1, { ai_status: 'done', ai_suggestion: XRAP, ai_attempts: 1 }),
      row(2, { ai_status: 'done', ai_suggestion: MEPPS, ai_attempts: 1 }),
    );
    await renderScreen();
    await press('Rapala X-Rap 10 cm Perch');

    await press('detail.save'); // photo 1 enregistrée ; le formulaire montre maintenant la photo 2
    expect(valueOf('lureForm.brandPlaceholder')).toBe('Mepps');
    await press('detail.save'); // l'appui en trop, tout de suite après
    await press('detail.save');

    expect(rpcPayload('publish_lure_from_draft')).toHaveLength(1);
    expect(serverDrafts()[1].status).toBe('draft');

    // Après le temps de la lire, l'appui est accepté
    await flush(NEXT_PHOTO_DELAY_MS);
    await press('detail.save');
    expect(rpcPayload('publish_lure_from_draft')).toHaveLength(2);
    expect(rpcPayload('publish_lure_from_draft')[1]).toMatchObject({ p_image_id: 'img-2', p_payload: { model: 'Aglia' } });
  });

  it('écarter avec un serveur lent : le formulaire est verrouillé jusqu\'à la réponse — ni « Annuler » ni « Sauvegarder » ne partent', async () => {
    serverDrafts().push(
      row(1, { ai_status: 'done', ai_suggestion: XRAP, ai_attempts: 1 }),
      row(2, { ai_status: 'done', ai_suggestion: MEPPS, ai_attempts: 1 }),
    );
    // Le serveur ne répond au rejet que lorsqu'on le décide (signal faible).
    const realReject = server.rpc.reject_lure_draft;
    let answer: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { answer = resolve; });
    server.rpc.reject_lure_draft = async (args) => {
      await gate;
      return realReject(args);
    };
    await renderScreen();
    await press('Rapala X-Rap 10 cm Perch');

    await press('lureForm.rejectPhoto'); // confirmation acceptée ; le serveur n'a pas encore répondu
    expect(serverDrafts()[0].status).toBe('draft');

    await press('common.cancel');
    expect(formOpen()).toBe(true); // « Annuler » n'agit pas pendant l'appel
    expect(allText()).not.toContain('detail.save'); // « Sauvegarder » a laissé la place à l'indicateur d'attente
    await press('lureForm.rejectPhoto'); // un second rejet ne part pas non plus

    await act(async () => { answer(); });
    await flush(80);

    expect(serverDrafts()[0].status).toBe('rejected');
    expect(formOpen()).toBe(true);
    expect(valueOf('lureForm.brandPlaceholder')).toBe('Mepps'); // photo suivante
    expect(server.count('rpc:reject_lure_draft', 'select')).toBe(1);
  });

  it('le leurre à relier n\'existe plus (supprimé ailleurs) : le formulaire reste ouvert avec la saisie, la photo reste à vérifier', async () => {
    const stale: UserLure = {
      id: '11111111-1111-4111-8111-111111111111', user_id: USER, name: 'Rapala X-Rap 10 cm Perch', size: null, color: null, notes: null,
      photo_url: null, created_at: '2026-01-01T00:00:00Z', catalog_lure_id: null, catalog: null,
    };
    await setCachedLures(USER, [stale]); // dans le cache seulement
    server.failures.push({
      table: 'user_lures', op: 'select',
      result: { data: null, error: { message: 'TypeError: Network request failed', code: '' }, status: 0 },
    });
    serverDrafts().push(
      row(1, { ai_status: 'done', ai_suggestion: XRAP, ai_attempts: 1 }),
      row(2, { ai_status: 'done', ai_suggestion: MEPPS, ai_attempts: 1 }),
    );
    await renderScreen();
    await flush(80);
    await press('Rapala X-Rap 10 cm Perch');
    await type('lureForm.usageNotesPlaceholder', 'Mon conseil tapé à la main');

    await press('detail.save'); // même nom qu'un leurre privé → relié d'office… mais il n'existe plus

    expect(alertSpy).toHaveBeenCalledWith('lureBox.fail.not_found.title', 'lureBox.fail.not_found.body');
    expect(serverDrafts()[0].status).toBe('draft');
    expect(formOpen()).toBe(true);
    expect(valueOf('lureForm.brandPlaceholder')).toBe('Rapala'); // toujours la même photo
    expect(valueOf('lureForm.usageNotesPlaceholder')).toBe('Mon conseil tapé à la main');

    // Second essai : publié, sans chercher à relier le leurre disparu
    await press('detail.save');
    expect(serverDrafts()[0].status).toBe('reference');
    const sent = rpcPayload('publish_lure_from_draft').map((p) => p.p_payload as Record<string, unknown>);
    expect(sent[1]).not.toHaveProperty('user_lure_id');
    expect(sent[1].usage_notes).toBe('Mon conseil tapé à la main');
  });

  it('« Annuler » ferme le formulaire et laisse la photo à vérifier', async () => {
    serverDrafts().push(row(1, { ai_status: 'done', ai_suggestion: XRAP, ai_attempts: 1 }));
    await renderScreen();
    await press('Rapala X-Rap 10 cm Perch');

    await press('common.cancel');

    expect(formOpen()).toBe(false);
    expect(allText()).toContain('Rapala X-Rap 10 cm Perch');
    expect(rpcPayload('publish_lure_from_draft')).toEqual([]);
  });
});

describe('leurres par photo : proposition qui arrive pendant la vérification', () => {
  /** Une analyse dont on choisit le moment de la réponse. */
  function slowVision() {
    let answer: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { answer = resolve; });
    installVision(async (imageId): Promise<FunctionReply> => {
      await gate;
      const found = serverDrafts().find((r) => r.id === imageId)!;
      found.ai_status = 'done';
      found.ai_suggestion = XRAP;
      found.ai_attempts = 1;
      return { status: 200, body: { status: 'done', image: { ...found }, remaining_today: 149 } };
    });
    return () => answer();
  }

  it('formulaire encore vide : la proposition le remplit', async () => {
    const answer = slowVision();
    serverDrafts().push(row(1));
    await renderScreen();
    expect(allText()).toContain('lureImport.analyzing');

    await press('lureImport.analyzing');
    expect(allText()).toContain('lureImport.notice.pending');
    expect(valueOf('lureForm.modelPlaceholder')).toBe('');

    await act(async () => { answer(); });
    await flush(80);

    expect(valueOf('lureForm.brandPlaceholder')).toBe('Rapala');
    expect(valueOf('lureForm.modelPlaceholder')).toBe('X-Rap');
    expect(allText()).toContain('lureImport.notice.ai');
  });

  it('RÈGLE : si le pêcheur a déjà saisi quelque chose, la proposition n\'écrase rien', async () => {
    const answer = slowVision();
    serverDrafts().push(row(1));
    await renderScreen();
    await press('lureImport.analyzing');
    await type('lureForm.modelPlaceholder', 'Mon modèle');

    await act(async () => { answer(); });
    await flush(80);

    expect(valueOf('lureForm.modelPlaceholder')).toBe('Mon modèle');
    expect(valueOf('lureForm.brandPlaceholder')).toBe('');
  });
});
