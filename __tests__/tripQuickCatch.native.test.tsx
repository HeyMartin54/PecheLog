// Onglet Voyage (app/(tabs)/trip.tsx) — bouton « prise rapide » et position GPS.
// Le bouton n'enregistre jamais une prise tout seul plus tard ; mais après une
// recherche sans résultat, le GPS reste à l'écoute pour que le second appui
// réussisse.

import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import React from 'react';
import { Alert, Text } from 'react-native';
import TestRenderer, { act, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

import { server } from './helpers/fakeSupabase';

// ─── Simulations ─────────────────────────────────────────────────────────────

jest.mock('@/lib/supabase', () => require('./helpers/fakeSupabase'));

const mockAuth = {
  user: null as null | { id: string },
  cachedUserId: 'user-1' as string | null,
  session: null,
  sessionStatus: 'restoring',
};
jest.mock('@/contexts/AuthContext', () => ({ useAuth: () => mockAuth }));

// L'onglet lit la boîte à leurres par useLureBox, qui se met à jour au retour
// sur l'écran (useFocusEffect de React Navigation) : ici l'écran est rendu sans navigateur.
jest.mock('@react-navigation/native', () => {
  const ReactActual = require('react');
  return {
    useIsFocused: () => true,
    useFocusEffect: (callback: () => void | (() => void)) => {
      ReactActual.useEffect(() => callback(), [callback]);
    },
  };
});

// useFocusEffect : l'effet tourne tant que l'écran est monté ; `mockBlur()`
// rejoue son nettoyage, comme quand on change d'onglet.
const mockBlurCallbacks = new Set<() => void>();
jest.mock('expo-router', () => {
  const ReactActual = require('react');
  return {
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
    useFocusEffect: (callback: () => void | (() => void)) => {
      ReactActual.useEffect(() => {
        const cleanup = callback();
        const blur = () => { if (typeof cleanup === 'function') cleanup(); };
        mockBlurCallbacks.add(blur);
        return () => {
          mockBlurCallbacks.delete(blur);
          blur();
        };
      }, [callback]);
    },
  };
});
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('@/components/ConnectionBadge', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/LurePicker', () => ({ __esModule: true, default: () => null }));

type MockPosition = { coords: { latitude: number; longitude: number; speed: number | null }; timestamp: number };
const mockLocation = {
  permission: 'granted' as 'granted' | 'denied',
  /** Ce que la recherche (getPositionSafe) trouve ; null = rien en 17 s. */
  position: null as null | MockPosition,
  watches: [] as { options: Record<string, unknown>; callback: (loc: MockPosition) => void; remove: jest.Mock }[],
};
jest.mock('expo-location', () => ({
  Accuracy: { High: 4, Balanced: 3 },
  requestForegroundPermissionsAsync: jest.fn(async () => ({ status: mockLocation.permission })),
  getLastKnownPositionAsync: jest.fn(async () => mockLocation.position),
  getCurrentPositionAsync: jest.fn(async () => {
    if (!mockLocation.position) throw new Error('no fix');
    return mockLocation.position;
  }),
  watchPositionAsync: jest.fn(async (options: Record<string, unknown>, callback: (loc: MockPosition) => void) => {
    const remove = jest.fn();
    mockLocation.watches.push({ options, callback, remove });
    return { remove };
  }),
}));

// ─── Imports testés (après les simulations) ──────────────────────────────────

import TripScreen from '@/app/(tabs)/trip';
import { resetCatchStoreForTests } from '@/lib/catchStore';
import { getQueue } from '@/lib/offlineQueue';
import { resetTripStorageForTests, saveActiveTrip, setTripStorageUser } from '@/lib/tripStorage';

const net = NetInfo as unknown as { __setState: (s: object) => void; __reset: () => void };
const USER = 'user-1';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush(ms = 30) {
  await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
}

const textOf = (node: ReactTestInstance) =>
  node.findAllByType(Text).map((n) => ([] as unknown[]).concat(n.props.children).join('')).join(' | ');

function button(r: ReactTestRenderer, label: string): ReactTestInstance {
  const candidates = r.root.findAll(
    (n) => typeof n.type !== 'string' && typeof n.props.onPress === 'function' && textOf(n).includes(label),
  );
  const target = candidates[candidates.length - 1];
  if (!target) throw new Error(`bouton introuvable : ${label}`);
  return target;
}

async function pressQuickCatch(r: ReactTestRenderer) {
  const target = button(r, 'trip.quickBtn');
  await act(async () => { await target.props.onPress(); });
  await flush();
}

const fix = (latitude: number, ageMs = 0): MockPosition => ({
  coords: { latitude, longitude: -72.25, speed: 1 },
  timestamp: Date.now() - ageMs,
});

let renderer: ReactTestRenderer | null = null;
let alertSpy: jest.SpyInstance;

beforeEach(async () => {
  await AsyncStorage.clear();
  server.reset();
  net.__reset();
  // Sans réseau : c'est la situation du lac isolé, et rien ne part au serveur
  net.__setState({ isConnected: false, isInternetReachable: false });
  resetCatchStoreForTests();
  resetTripStorageForTests();
  mockBlurCallbacks.clear();
  Object.assign(mockLocation, { permission: 'granted', position: null, watches: [] });
  Object.assign(mockAuth, { user: null, cachedUserId: USER, session: null, sessionStatus: 'restoring' });
  alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);

  await setTripStorageUser(USER);
  await saveActiveTrip({
    id: 'trip-1',
    startedAt: new Date().toISOString(),
    lakes: [{ name: 'Lac Test', targetSpecies: ['Doré jaune'] }],
    companions: [],
    luresSelected: [],
  });
});

afterEach(async () => {
  if (renderer) await act(async () => { renderer?.unmount(); });
  renderer = null;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

async function renderTrip() {
  await act(async () => { renderer = TestRenderer.create(<TripScreen />); });
  await flush(60);
  return renderer as unknown as ReactTestRenderer;
}

describe('prise rapide : position GPS', () => {
  it('position disponible : la prise est enregistrée, aucune écoute prolongée', async () => {
    mockLocation.position = fix(47.1);
    const r = await renderTrip();

    await pressQuickCatch(r);

    const queue = await getQueue();
    expect(queue).toHaveLength(1);
    expect(queue[0].payload).toMatchObject({ latitude: 47.1, trip_id: 'trip-1', species: 'Doré jaune' });
    expect(mockLocation.watches).toHaveLength(0);
  });

  it('RÉGRESSION : après une recherche sans résultat, le GPS reste à l\'écoute et le SECOND appui enregistre la prise', async () => {
    const r = await renderTrip();

    await pressQuickCatch(r);

    // Rien n'est enregistré, et le message invite à réessayer
    expect(await getQueue()).toHaveLength(0);
    expect(alertSpy).toHaveBeenCalledWith('log.locationTitle', 'trip.gpsNotFound');
    // Le GPS n'est pas abandonné pour autant
    expect(mockLocation.watches).toHaveLength(1);
    expect(mockLocation.watches[0].options).toMatchObject({ accuracy: 4 });

    // La position arrive enfin. Elle n'enregistre RIEN toute seule.
    await act(async () => { mockLocation.watches[0].callback(fix(47.2)); });
    await flush();
    expect(await getQueue()).toHaveLength(0);
    expect(mockLocation.watches[0].remove).toHaveBeenCalledTimes(1);

    // Second appui : la recherche ne trouverait toujours rien par elle-même,
    // mais la position reçue entre-temps est utilisée.
    await pressQuickCatch(r);

    const queue = await getQueue();
    expect(queue).toHaveLength(1);
    expect(queue[0].payload).toMatchObject({ latitude: 47.2, longitude: -72.25, trip_id: 'trip-1' });
    expect(alertSpy).toHaveBeenCalledTimes(1);
  });

  it('une position reçue il y a plus de 30 s n\'est pas réutilisée telle quelle (nouvelle recherche)', async () => {
    const r = await renderTrip();
    await pressQuickCatch(r);
    await act(async () => { mockLocation.watches[0].callback(fix(47.2, 45_000)); });

    // Le bateau a bougé : la recherche (GPS désormais chaud) donne la position du moment
    mockLocation.position = fix(47.3);
    await pressQuickCatch(r);

    const queue = await getQueue();
    expect(queue).toHaveLength(1);
    expect(queue[0].payload.latitude).toBe(47.3);
  });

  it('permission refusée : rien ne change (message, aucune écoute)', async () => {
    mockLocation.permission = 'denied';
    const r = await renderTrip();

    await pressQuickCatch(r);

    expect(alertSpy).toHaveBeenCalledWith('log.locationTitle', 'trip.gpsDenied');
    expect(mockLocation.watches).toHaveLength(0);
    expect(await getQueue()).toHaveLength(0);
  });

  it('deux recherches sans résultat de suite : une seule écoute à la fois', async () => {
    const r = await renderTrip();
    await pressQuickCatch(r);
    await pressQuickCatch(r);

    expect(mockLocation.watches).toHaveLength(2);
    expect(mockLocation.watches[0].remove).toHaveBeenCalledTimes(1);
    expect(mockLocation.watches[1].remove).not.toHaveBeenCalled();
  });

  it('on quitte l\'onglet pendant l\'écoute : le GPS est relâché', async () => {
    const r = await renderTrip();
    await pressQuickCatch(r);
    expect(mockLocation.watches).toHaveLength(1);

    await act(async () => { mockBlurCallbacks.forEach((blur) => blur()); });

    expect(mockLocation.watches[0].remove).toHaveBeenCalledTimes(1);
    expect(r.root).toBeTruthy();
  });
});
