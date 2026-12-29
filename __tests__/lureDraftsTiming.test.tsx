// Réponse de l'IA perdue en route (signal faible) : l'analyse n'est JAMAIS redemandée
// avant que le brouillon ait été relu sur le serveur, une fois passé le temps que le
// serveur peut mettre à la terminer. Sinon elle serait payée deux fois — et la
// seconde réponse remplacerait la première.
// Horloge simulée : ces délais se comptent en dizaines de secondes.

import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import React from 'react';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';

import { server } from './helpers/fakeSupabase';
import { draftRow, installDraftFunctions, XRAP } from './helpers/lureDraftsServer';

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

import { useLureBox } from '@/lib/hooks/useLureBox';
import { resetLureDraftsForTests, useLureDrafts, type LureDrafts } from '@/lib/hooks/useLureDrafts';
import { resetLureIntakeForTests } from '@/lib/lureIntake';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const net = NetInfo as unknown as { __reset: () => void };
let userCount = 0;
let USER = '';
const serverDrafts = () => server.rows('lure_images');
const analysisCalls = () => server.count('fn:lure-vision', 'select');

let drafts: LureDrafts;
function Probe() {
  drafts = useLureDrafts();
  useLureBox();
  return null;
}

let renderer: ReactTestRenderer | null = null;

async function advance(ms: number) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

async function open() {
  await act(async () => { renderer = TestRenderer.create(<Probe />); });
  await advance(2_000);
}

/**
 * La fonction serveur travaille `workMs` puis range (ou non) sa proposition ; la
 * réponse, elle, n'arrive jamais : l'app abandonne après `giveUpMs`.
 */
function installLostAnswer(giveUpMs: number, options: { workMs?: number; stores?: boolean } = {}) {
  const { workMs = 8_000, stores = true } = options;
  let calls = 0;
  server.functions['lure-vision'] = (body) =>
    new Promise((resolve) => {
      calls += 1;
      const imageId = String((body as { image_id?: string }).image_id);
      const found = serverDrafts().find((r) => r.id === imageId)!;
      // La réservation (begin_lure_analysis) est immédiate
      found.ai_status = 'none';
      found.ai_attempts = Number(found.ai_attempts) + 1;
      found.ai_requested_at = new Date().toISOString();
      if (stores || calls > 1) {
        setTimeout(() => {
          found.ai_status = 'done';
          found.ai_suggestion = XRAP;
        }, workMs);
      }
      if (calls > 1) {
        // Un second appel, lui, répond normalement.
        setTimeout(() => resolve({ status: 200, body: { status: 'done', image: { ...found, ai_status: 'done', ai_suggestion: XRAP }, remaining_today: 100 } }), workMs + 100);
        return;
      }
      setTimeout(() => resolve({ status: 0, body: null }), giveUpMs);
    });
}

beforeEach(async () => {
  USER = `dddddddd-dddd-4ddd-8ddd-${String(++userCount).padStart(12, '0')}`;
  jest.useFakeTimers();
  await AsyncStorage.clear();
  server.reset();
  server.sessionUserId = USER;
  // Chaque requête prend un peu de temps : une relecture n'est pas instantanée.
  server.latencyMs = 300;
  net.__reset();
  resetLureIntakeForTests();
  resetLureDraftsForTests();
  mockAuth.user = { id: USER };
  mockAuth.cachedUserId = USER;
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  installDraftFunctions();
});

afterEach(async () => {
  if (renderer) await act(async () => { renderer?.unmount(); });
  renderer = null;
  resetLureIntakeForTests();
  resetLureDraftsForTests();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('proposition de l\'IA : réponse perdue en route', () => {
  it.each([
    ['la connexion tombe après 10 s', 10_000],
    ['l\'app abandonne après 75 s (délai des fonctions serveur)', 75_000],
  ])('%s : le serveur avait fini — AUCUN second appel, la proposition est relue', async (_label, giveUpMs) => {
    installLostAnswer(giveUpMs);
    serverDrafts().push(draftRow(USER, 1));

    await open();
    expect(analysisCalls()).toBe(1);

    await advance(giveUpMs); // l'app abandonne
    await advance(31_000); // pause, puis relecture
    expect(analysisCalls()).toBe(1);

    // Bien au-delà du délai du serveur : toujours un seul appel, et la proposition est là
    await advance(120_000);
    expect(analysisCalls()).toBe(1);
    expect(drafts.drafts[0].ai_status).toBe('done');
    expect(drafts.analyzingIds).toEqual([]);
  });

  it('le serveur n\'a jamais fini (fonction interrompue) : l\'analyse est redemandée, mais seulement après son délai ET une relecture', async () => {
    installLostAnswer(10_000, { stores: false });
    serverDrafts().push(draftRow(USER, 1));

    await open();
    await advance(10_000);
    expect(analysisCalls()).toBe(1);

    // Tant que le serveur peut encore être en train d'y travailler : rien
    await advance(80_000);
    expect(analysisCalls()).toBe(1);

    // Passé son délai, une relecture confirme qu'il n'y a pas de résultat : on redemande, une fois
    await advance(60_000);
    expect(analysisCalls()).toBe(2);
    await advance(20_000);
    expect(drafts.drafts[0].ai_status).toBe('done');
  });

  it('« Réessayer » sur cette photo pendant que l\'analyse court peut-être encore : pas de second appel', async () => {
    installLostAnswer(10_000, { workMs: 40_000 });
    serverDrafts().push(draftRow(USER, 1));

    await open();
    await advance(10_000);
    expect(analysisCalls()).toBe(1);

    await act(async () => { drafts.retryAnalysis(drafts.drafts[0]); });
    await advance(5_000);
    expect(analysisCalls()).toBe(1);

    await advance(120_000);
    expect(analysisCalls()).toBe(1);
    expect(drafts.drafts[0].ai_status).toBe('done');
  });

  it('une autre photo n\'attend pas : seule celle dont la réponse s\'est perdue est mise de côté', async () => {
    // Photo 1 : réponse perdue. Photo 2 : tout va bien.
    let first = true;
    server.functions['lure-vision'] = (body) =>
      new Promise((resolve) => {
        const imageId = String((body as { image_id?: string }).image_id);
        const found = serverDrafts().find((r) => r.id === imageId)!;
        found.ai_attempts = Number(found.ai_attempts) + 1;
        found.ai_requested_at = new Date().toISOString();
        if (first) {
          first = false;
          setTimeout(() => { found.ai_status = 'done'; found.ai_suggestion = XRAP; }, 5_000);
          setTimeout(() => resolve({ status: 0, body: null }), 10_000);
          return;
        }
        found.ai_status = 'done';
        found.ai_suggestion = XRAP;
        setTimeout(() => resolve({ status: 200, body: { status: 'done', image: { ...found }, remaining_today: 100 } }), 3_000);
      });
    serverDrafts().push(draftRow(USER, 1), draftRow(USER, 2));

    await open();
    await advance(180_000);

    expect(analysisCalls()).toBe(2); // une par photo, jamais trois
    expect(drafts.drafts.map((d) => d.ai_status)).toEqual(['done', 'done']);
  });
});
