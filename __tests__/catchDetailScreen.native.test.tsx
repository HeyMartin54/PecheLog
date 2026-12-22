// Détail d'une prise (app/catch-detail.tsx). L'écran réel est rendu avec la
// vraie file d'attente, la vraie synchronisation et le vrai magasin local ;
// seuls le serveur (faux Supabase), l'envoi natif des fichiers et les
// composants natifs (carte, sélecteurs) sont simulés.

import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import * as FileSystem from 'expo-file-system/legacy';
import React from 'react';
import { Alert, Image, Text, TextInput } from 'react-native';
import TestRenderer, { act, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

import { server } from './helpers/fakeSupabase';

// ─── Simulations ─────────────────────────────────────────────────────────────

jest.mock('@/lib/supabase', () => require('./helpers/fakeSupabase'));

const mockAuth = {
  user: { id: 'user-1' } as null | { id: string },
  cachedUserId: 'user-1' as string | null,
  session: null,
  sessionStatus: 'active',
};
jest.mock('@/contexts/AuthContext', () => ({ useAuth: () => mockAuth }));

// Cet écran est-il celui du dessus ? (piloté par les tests)
const mockFocus = { current: true };
jest.mock('@react-navigation/native', () => {
  const ReactActual = require('react');
  return {
    useIsFocused: () => mockFocus.current,
    useNavigation: () => ({ isFocused: () => mockFocus.current }),
    useFocusEffect: (callback: () => void | (() => void)) => {
      ReactActual.useEffect(() => callback(), [callback]);
    },
  };
});

const mockRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  back: jest.fn(),
  canGoBack: jest.fn(() => true),
};
const mockParams: { current: Record<string, string> } = { current: {} };
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => mockParams.current,
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));

// Sélecteur de date : le composant (iOS) garde ses props ; les dialogues
// d'Android, ouverts par un appel, sont retenus pour que le test y « réponde ».
type AndroidOpenArgs = {
  mode: 'date' | 'time';
  value: Date;
  maximumDate?: Date;
  onChange: (event: { type: string }, date?: Date) => void;
};
const mockDatePicker: { props: Record<string, any> | null; renders: number } = { props: null, renders: 0 };
const mockAndroidDialogs: AndroidOpenArgs[] = [];
jest.mock('@react-native-community/datetimepicker', () => ({
  __esModule: true,
  default: (props: Record<string, any>) => {
    mockDatePicker.props = props;
    mockDatePicker.renders++;
    return null;
  },
  DateTimePickerAndroid: {
    open: (args: AndroidOpenArgs) => { mockAndroidDialogs.push(args); },
    dismiss: jest.fn(async () => true),
  },
}));

jest.mock('expo-image-picker', () => ({
  MediaTypeOptions: { All: 'All' },
  requestMediaLibraryPermissionsAsync: jest.fn(async () => ({ granted: true })),
  requestCameraPermissionsAsync: jest.fn(async () => ({ status: 'granted' })),
  launchImageLibraryAsync: jest.fn(async () => ({ canceled: true, assets: [] })),
  launchCameraAsync: jest.fn(async () => ({ canceled: true, assets: [] })),
}));

// Envoi de fichiers piloté par les tests (le vrai passe par le système natif)
const mockUpload = jest.fn();
jest.mock('@/lib/uploadMedia', () => {
  class UploadError extends Error {
    status: number;
    transient: boolean;
    constructor(message: string, status: number, transient: boolean) {
      super(message);
      this.name = 'UploadError';
      this.status = status;
      this.transient = transient;
    }
  }
  return {
    UploadError,
    uploadMediaFile: (...args: unknown[]) => mockUpload(...args),
  };
});

// Carte : on garde ses props pour simuler un déplacement du point
const mockLocationPicker: { props: Record<string, any> | null } = { props: null };
jest.mock('@/components/LocationPickerMap', () => ({
  __esModule: true,
  default: (props: Record<string, any>) => {
    mockLocationPicker.props = props;
    return null;
  },
}));
// Carte de partage : on garde ses props (photo utilisée)
const mockShareCard: { props: Record<string, any> | null } = { props: null };
jest.mock('@/components/ShareCatchCard', () => ({
  __esModule: true,
  default: (props: Record<string, any>) => {
    mockShareCard.props = props;
    return null;
  },
}));
jest.mock('@/components/LurePicker', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/LureFormModal', () => ({ __esModule: true, default: () => null }));

// ─── Imports testés (après les simulations) ──────────────────────────────────

import CatchDetailScreen from '@/app/catch-detail';
import { saveCatchesCache, type CachedCatch } from '@/lib/catchCache';
import { resetCatchStoreForTests } from '@/lib/catchStore';
import { enqueueCatch, getQueue, updateQueueItem } from '@/lib/offlineQueue';
import { resetSyncForTests, trySyncOfflineCatches } from '@/lib/offlineSync';
import type { CatchPayload } from '@/lib/types';

const net = NetInfo as unknown as { __setState: (s: object) => void; __reset: () => void };
const fs = FileSystem as unknown as { __addFile: (u: string) => void; __hasFile: (u: string) => boolean; __reset: () => void };
const USER = 'user-1';
const CATCH_ID = '11111111-1111-4111-8111-111111111111';
const PHOTO = 'file:///documents/offline_media/p1.jpg';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush(ms = 30) {
  await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
}

function payload(overrides: Partial<CatchPayload> = {}): CatchPayload {
  return {
    user_id: USER,
    map_id: null,
    trip_id: null,
    species: 'Doré jaune',
    lure: 'Rapala',
    latitude: 47.5,
    longitude: -71.5,
    lake_name: 'Lac Test',
    depth_meters: null,
    depth_source: null,
    temperature_c: 18,
    wind_speed_kmh: 10,
    wind_direction_deg: 180,
    speed_kmh: null,
    weather_conditions: 'Ensoleillé',
    size_category: 'medium',
    weight_lbs: null,
    length_inches: null,
    notes: null,
    caught_at: '2026-06-01T12:00:00.000Z',
    local_id: null,
    ...overrides,
  };
}

/** Une prise déjà synchronisée : sur le serveur ET dans le cache de l'appareil. */
async function seedSyncedCatch(overrides: Partial<CatchPayload> = {}): Promise<CachedCatch> {
  const { local_id: _localId, ...columns } = payload(overrides);
  const row = { ...columns, id: CATCH_ID, created_at: '2026-06-01T12:00:05.000Z' } as unknown as CachedCatch;
  server.rows('catches').push({ ...row });
  await saveCatchesCache(USER, [row]);
  return row;
}

const textOf = (node: ReactTestInstance) =>
  node
    .findAll((n) => n.type === Text || n.type === TextInput)
    .map((n) => (n.type === Text ? ([] as unknown[]).concat(n.props.children).join('') : String(n.props.value ?? '')))
    .join(' | ');

function button(r: ReactTestRenderer, label: string): ReactTestInstance {
  const candidates = r.root.findAll(
    (n) => typeof n.type !== 'string' && typeof n.props.onPress === 'function' && textOf(n).includes(label),
  );
  const target = candidates[candidates.length - 1];
  if (!target) throw new Error(`bouton introuvable : ${label}`);
  return target;
}

async function press(r: ReactTestRenderer, label: string) {
  const target = button(r, label);
  await act(async () => { await target.props.onPress(); });
}

/** Adresses des images affichées par l'écran (vignettes des photos). */
const imageUris = (r: ReactTestRenderer): string[] =>
  r.root.findAllByType(Image).map((i) => String(i.props.source?.uri));

const uploadOk = async (_uri: string, userId: string, catchId: string, _type: string, mediaId: string) => ({
  storagePath: `${userId}/${catchId}/${mediaId}.jpg`,
});

let renderer: ReactTestRenderer | null = null;
let alertSpy: jest.SpyInstance;

beforeEach(async () => {
  await AsyncStorage.clear();
  server.reset();
  net.__reset();
  fs.__reset();
  resetCatchStoreForTests();
  resetSyncForTests();
  mockUpload.mockReset();
  mockUpload.mockImplementation(uploadOk);
  mockRouter.push.mockClear();
  mockRouter.replace.mockClear();
  mockRouter.back.mockClear();
  mockParams.current = { id: CATCH_ID };
  mockFocus.current = true;
  mockDatePicker.props = null;
  mockDatePicker.renders = 0;
  mockAndroidDialogs.length = 0;
  mockLocationPicker.props = null;
  mockShareCard.props = null;
  Object.assign(mockAuth, { user: { id: USER }, cachedUserId: USER, session: null, sessionStatus: 'active' });
  global.fetch = jest.fn(() => Promise.reject(new Error('aucun appel réseau attendu'))) as unknown as typeof fetch;
  alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  if (renderer) await act(async () => { renderer?.unmount(); });
  renderer = null;
  jest.requireActual('react-native').Platform.OS = 'ios';
  jest.restoreAllMocks();
});

async function renderDetail() {
  await act(async () => { renderer = TestRenderer.create(<CatchDetailScreen />); });
  await flush(60);
  return renderer as unknown as ReactTestRenderer;
}

// ─── Photos en attente d'envoi ───────────────────────────────────────────────

describe('détail : photos pas encore envoyées', () => {
  it('RÉGRESSION : la photo reste visible entre la synchronisation de la prise et la fin de son envoi, puis c\'est la version du serveur qui s\'affiche', async () => {
    net.__setState({ isConnected: false, isInternetReachable: false });
    fs.__addFile(PHOTO);
    const item = await enqueueCatch({
      payload: payload({ id: CATCH_ID }),
      media: [{ uri: PHOTO, type: 'photo' }],
    });
    const r = await renderDetail();

    // Hors-ligne : la copie locale, marquée « en attente »
    expect(imageUris(r)).toEqual([PHOTO]);
    expect(textOf(r.root)).toContain('detail.mediaWaiting');

    // Le réseau revient. La ligne de la prise part tout de suite ; l'envoi de
    // la photo, lui, traîne (signal faible).
    let finishUpload: () => void = () => undefined;
    mockUpload.mockImplementation(
      (...args: Parameters<typeof uploadOk>) =>
        new Promise((resolve) => { finishUpload = () => resolve(uploadOk(...args)); }),
    );
    net.__setState({ isConnected: true, isInternetReachable: true });
    let syncDone: Promise<unknown> = Promise.resolve();
    await act(async () => { syncDone = trySyncOfflineCatches(USER); });
    await flush(80);

    expect(server.rows('catches')).toHaveLength(1);
    expect(mockUpload).toHaveBeenCalledTimes(1);
    expect((await getQueue())[0]).toMatchObject({ catchSynced: true, media: [{ uploaded: false }] });
    // La prise n'est plus « en attente », mais sa photo l'est encore : visible
    expect(imageUris(r)).toEqual([PHOTO]);
    expect(textOf(r.root)).toContain('detail.mediaWaiting');

    // L'envoi aboutit : la photo s'affiche UNE fois, dans sa version du serveur
    await act(async () => { finishUpload(); await syncDone; });
    await flush(80);

    expect(await getQueue()).toEqual([]);
    expect(server.rows('catch_media')).toHaveLength(1);
    expect(imageUris(r)).toEqual([
      `https://fake.supabase.co/storage/v1/object/public/catch-media/${USER}/${CATCH_ID}/${item.media[0].id}.jpg`,
    ]);
    expect(textOf(r.root)).not.toContain('detail.mediaWaiting');
  });

  it('RÉGRESSION : à l\'ouverture d\'une prise déjà synchronisée, une photo encore en attente est affichée', async () => {
    await seedSyncedCatch();
    fs.__addFile(PHOTO);
    await enqueueCatch({ payload: payload({ id: CATCH_ID }), media: [{ uri: PHOTO, type: 'photo' }] });
    await updateQueueItem(CATCH_ID, { catchSynced: true });

    const r = await renderDetail();

    expect(imageUris(r)).toEqual([PHOTO]);
    expect(textOf(r.root)).toContain('detail.mediaWaiting');
    expect(textOf(r.root)).not.toContain('detail.mediaRefused');
  });

  it('RÉGRESSION : une photo refusée par le serveur est affichée, marquée comme refusée', async () => {
    await seedSyncedCatch();
    fs.__addFile(PHOTO);
    await enqueueCatch({ payload: payload({ id: CATCH_ID }), media: [{ uri: PHOTO, type: 'photo' }] });
    await updateQueueItem(CATCH_ID, (current) => ({
      ...current,
      catchSynced: true,
      blocked: true,
      media: current.media.map((m) => ({ ...m, blocked: true, lastError: 'Payload too large' })),
    }));

    const r = await renderDetail();

    expect(imageUris(r)).toEqual([PHOTO]);
    expect(textOf(r.root)).toContain('detail.mediaRefused');
    expect(textOf(r.root)).not.toContain('detail.mediaWaiting');
  });

  it('un fichier déjà sur le serveur n\'est jamais affiché deux fois (file pas encore mise à jour)', async () => {
    await seedSyncedCatch();
    fs.__addFile(PHOTO);
    const item = await enqueueCatch({ payload: payload({ id: CATCH_ID }), media: [{ uri: PHOTO, type: 'photo' }] });
    await updateQueueItem(CATCH_ID, { catchSynced: true });
    // L'envoi a abouti, mais l'app a été tuée avant de le noter dans la file
    const mediaId = item.media[0].id;
    server.rows('catch_media').push({
      id: mediaId,
      catch_id: CATCH_ID,
      media_type: 'photo',
      storage_path: `${USER}/${CATCH_ID}/${mediaId}.jpg`,
      thumbnail_path: null,
      local_uri: null,
      uploaded: true,
      created_at: '2026-06-01T12:01:00.000Z',
    });

    const r = await renderDetail();

    expect(imageUris(r)).toEqual([
      `https://fake.supabase.co/storage/v1/object/public/catch-media/${USER}/${CATCH_ID}/${mediaId}.jpg`,
    ]);
    expect(textOf(r.root)).not.toContain('detail.mediaWaiting');
  });

  it('RÉGRESSION : le partage utilise la photo locale quand le serveur n\'en a pas encore', async () => {
    net.__setState({ isConnected: false, isInternetReachable: false });
    fs.__addFile(PHOTO);
    await enqueueCatch({ payload: payload({ id: CATCH_ID }), media: [{ uri: PHOTO, type: 'photo' }] });
    const r = await renderDetail();

    await press(r, 'share.button');

    expect(mockShareCard.props?.photoUri).toBe(PHOTO);
  });
});
