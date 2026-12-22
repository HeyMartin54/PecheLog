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
import { applyServerCatch, getCatchById, removeLocalCatch, resetCatchStoreForTests } from '@/lib/catchStore';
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

/**
 * Faux services météo. Open-Meteo (météo d'une heure passée) répond avec une
 * température égale à l'HEURE UTC de chaque relevé : la météo affichée dit donc
 * de quel moment elle est. OpenWeatherMap (météo de maintenant) répond 30 °C.
 */
const weatherServices = { down: false, requests: [] as string[] };
function mockWeatherServices() {
  weatherServices.down = false;
  weatherServices.requests = [];
  process.env.EXPO_PUBLIC_OPENWEATHER_API_KEY = 'test-key';
  global.fetch = jest.fn(async (input: string) => {
    const url = String(input);
    weatherServices.requests.push(url);
    if (weatherServices.down) throw new Error('Network request failed');
    if (url.includes('openweathermap')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ main: { temp: 30 }, wind: { speed: 2, deg: 10 }, weather: [{ main: 'Clear' }], clouds: { all: 0 } }),
      };
    }
    const start = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 20 * 24 * 3_600_000;
    const stamps: number[] = [];
    for (let i = 0; i < 22 * 24; i++) stamps.push(start + i * 3_600_000);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        hourly: {
          time: stamps.map((ts) => new Date(ts).toISOString().slice(0, 13) + ':00'),
          temperature_2m: stamps.map((ts) => new Date(ts).getUTCHours()),
          windspeed_10m: stamps.map(() => 22),
          winddirection_10m: stamps.map(() => 200),
          weathercode: stamps.map(() => 61),
        },
      }),
    };
  }) as unknown as typeof fetch;
}

/** Température que le faux Open-Meteo donne pour ce moment (heure UTC la plus proche). */
const historicalTemp = (at: Date) => new Date(Math.round(at.getTime() / 3_600_000) * 3_600_000).getUTCHours();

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

  /** Prise avec une photo, écran ouvert hors-ligne, puis synchronisation lancée avec un envoi de photo qui traîne. */
  async function openWithSlowUpload() {
    net.__setState({ isConnected: false, isInternetReachable: false });
    fs.__addFile(PHOTO);
    const item = await enqueueCatch({ payload: payload({ id: CATCH_ID }), media: [{ uri: PHOTO, type: 'photo' }] });
    const r = await renderDetail();
    let finishUpload: () => void = () => undefined;
    mockUpload.mockImplementation(
      (...args: Parameters<typeof uploadOk>) =>
        new Promise((resolve) => { finishUpload = () => resolve(uploadOk(...args)); }),
    );
    return { item, r, finish: () => finishUpload() };
  }
  const serverUrl = (mediaId: string) =>
    `https://fake.supabase.co/storage/v1/object/public/catch-media/${USER}/${CATCH_ID}/${mediaId}.jpg`;

  it('RÉGRESSION : envoi terminé alors que l\'OS dit encore « pas d\'internet » → la vignette reste à l\'écran, puis la version du serveur la remplace', async () => {
    // Au retour du réseau, l'OS annonce « connecté, internet pas encore validé »
    // pendant quelques secondes. L'écran ne relit alors pas le serveur ; avant,
    // la vignette locale était retirée dès la fin de l'envoi : plus AUCUNE photo.
    const { item, r, finish } = await openWithSlowUpload();
    net.__setState({ isConnected: true, isInternetReachable: false });
    let syncDone: Promise<unknown> = Promise.resolve();
    await act(async () => { syncDone = trySyncOfflineCatches(USER); });
    await flush(80);
    expect(imageUris(r)).toEqual([PHOTO]);

    await act(async () => { finish(); await syncDone; });
    await flush(80);

    expect(await getQueue()).toEqual([]);
    expect(server.rows('catch_media')).toHaveLength(1);
    expect(imageUris(r)).toEqual([PHOTO]); // toujours là…
    expect(textOf(r.root)).not.toContain('detail.mediaWaiting'); // … et plus « en attente » : elle est partie

    // L'OS valide enfin l'accès : la liste du serveur est relue, une seule photo
    await act(async () => { net.__setState({ isConnected: true, isInternetReachable: true }); });
    await flush(80);
    expect(imageUris(r)).toEqual([serverUrl(item.media[0].id)]);
  });

  it('RÉGRESSION : la liste du serveur ne peut pas être relue après l\'envoi (signal faible) → la vignette reste à l\'écran', async () => {
    const { r, finish } = await openWithSlowUpload();
    net.__setState({ isConnected: true, isInternetReachable: true });
    let syncDone: Promise<unknown> = Promise.resolve();
    await act(async () => { syncDone = trySyncOfflineCatches(USER); });
    await flush(80);
    expect(imageUris(r)).toEqual([PHOTO]);

    // Les relectures de catch_media qui suivent l'envoi échouent toutes
    const lost = { data: null, error: { message: 'Network request failed', code: '' }, status: 0 };
    server.failures.push(
      { table: 'catch_media', op: 'select', result: lost },
      { table: 'catch_media', op: 'select', result: lost },
      { table: 'catch_media', op: 'select', result: lost },
    );
    await act(async () => { finish(); await syncDone; });
    await flush(80);

    expect(await getQueue()).toEqual([]);
    expect(imageUris(r)).toEqual([PHOTO]);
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

// ─── Date et heure en mode édition ───────────────────────────────────────────

describe('détail : date et heure en mode édition', () => {
  // Une prise d'il y a 5 jours, à hh:10 (loin d'un changement d'heure du relevé météo)
  const caughtAt = new Date(Date.now() - 5 * 24 * 3_600_000);
  caughtAt.setMinutes(10, 0, 0);
  const dayAt = (daysBefore: number) => {
    const d = new Date(caughtAt);
    d.setDate(d.getDate() - daysBefore);
    d.setHours(0, 0, 0, 0);
    return d;
  };
  const savedRow = () => server.rows('catches')[0] as Record<string, unknown>;

  async function openEdit() {
    await seedSyncedCatch({ caught_at: caughtAt.toISOString() });
    const r = await renderDetail();
    await press(r, 'detail.edit');
    return r;
  }
  /** Répond au dernier dialogue Android ouvert (OK avec une valeur, ou Annuler). */
  async function answer(type: 'set' | 'dismissed', value?: Date) {
    const dialog = mockAndroidDialogs[mockAndroidDialogs.length - 1];
    await act(async () => { dialog.onChange({ type }, value ?? dialog.value); });
    await flush();
  }

  beforeEach(() => {
    jest.requireActual('react-native').Platform.OS = 'android';
    mockWeatherServices();
  });

  it('RÉGRESSION Android : les dialogues sont ouverts par un appel — un nouveau rendu de l\'écran ne les rouvre pas', async () => {
    const r = await openEdit();

    await press(r, '🕐');

    // Plus de composant <DateTimePicker> sur Android : un seul dialogue, ouvert une fois
    expect(mockDatePicker.renders).toBe(0);
    expect(mockAndroidDialogs).toHaveLength(1);
    expect(mockAndroidDialogs[0].mode).toBe('date');
    expect(mockAndroidDialogs[0].value.getTime()).toBe(caughtAt.getTime());
    expect(mockAndroidDialogs[0].maximumDate).toBeInstanceOf(Date);

    // L'écran se redessine pendant que le calendrier est ouvert (mise à jour du magasin)
    await act(async () => {
      applyServerCatch({ ...(savedRow() as unknown as CachedCatch), id: '22222222-2222-4222-8222-222222222222' });
    });
    await flush();
    expect(mockDatePicker.renders).toBe(0);
    expect(mockAndroidDialogs).toHaveLength(1);

    // Jour choisi → horloge, ouverte sur ce jour avec l'heure de la prise
    await answer('set', dayAt(2));
    expect(mockAndroidDialogs).toHaveLength(2);
    expect(mockAndroidDialogs[1].mode).toBe('time');
    const expectedDay = dayAt(2);
    expectedDay.setHours(caughtAt.getHours(), 10, 0, 0);
    expect(mockAndroidDialogs[1].value.getTime()).toBe(expectedDay.getTime());

    // Heure choisie → la prise prend ce moment, et la météo est celle de ce moment
    const chosenTime = dayAt(2);
    chosenTime.setHours(6, 5, 0, 0);
    await answer('set', chosenTime);
    await flush(60);
    await press(r, 'detail.save');
    await flush();

    expect(savedRow().caught_at).toBe(chosenTime.toISOString());
    expect(savedRow().temperature_c).toBe(historicalTemp(chosenTime));
    expect(savedRow().weather_conditions).toBe('Pluie');
  });

  it('Android : « Annuler » au calendrier ne change rien', async () => {
    const r = await openEdit();
    await press(r, '🕐');
    await answer('dismissed');

    expect(mockAndroidDialogs).toHaveLength(1); // l'horloge ne s'ouvre pas
    expect(weatherServices.requests).toEqual([]);

    await press(r, 'detail.save');
    await flush();
    expect(savedRow().caught_at).toBe(caughtAt.toISOString());
    expect(savedRow().temperature_c).toBe(18);
  });

  it('Android : « Annuler » à l\'horloge garde le jour choisi, sans changer l\'heure ; la météo suit', async () => {
    const r = await openEdit();
    await press(r, '🕐');
    await answer('set', dayAt(3));
    await answer('dismissed');
    await flush(60);

    const expected = dayAt(3);
    expected.setHours(caughtAt.getHours(), 10, 0, 0);
    await press(r, 'detail.save');
    await flush();
    expect(savedRow().caught_at).toBe(expected.toISOString());
    expect(savedRow().temperature_c).toBe(historicalTemp(expected));
  });

  it('Android : le résultat du dialogue est traité avec l\'état DU MOMENT (position changée entre-temps)', async () => {
    const r = await openEdit();
    await press(r, '🕐');

    // Pendant que le calendrier est ouvert, le point de la prise change
    await act(async () => { mockLocationPicker.props!.onCoordinateChange({ latitude: 48.9, longitude: -70.1 }); });
    await flush(60);
    weatherServices.requests = [];

    await answer('set', dayAt(1));
    const chosenTime = dayAt(1);
    chosenTime.setHours(7, 40, 0, 0);
    await answer('set', chosenTime);
    await flush(60);

    // La météo est demandée pour la position ACTUELLE, pas celle du rendu d'origine
    expect(weatherServices.requests).toHaveLength(1);
    expect(weatherServices.requests[0]).toContain('latitude=48.9&longitude=-70.1');

    await press(r, 'detail.save');
    await flush();
    expect(savedRow()).toMatchObject({ latitude: 48.9, longitude: -70.1, caught_at: chosenTime.toISOString() });
  });

  it('Android : deux appuis sur la date ne bloquent rien (aucun état « occupé » ne dépend du second dialogue)', async () => {
    const r = await openEdit();
    const dateButton = button(r, '🕐');
    await act(async () => { dateButton.props.onPress(); dateButton.props.onPress(); });
    expect(mockAndroidDialogs).toHaveLength(2);

    // Android ne répond jamais au second appel : seul le premier dialogue aboutit
    await act(async () => { mockAndroidDialogs[0].onChange({ type: 'dismissed' }, mockAndroidDialogs[0].value); });
    await flush();

    await press(r, '🕐');
    expect(mockAndroidDialogs).toHaveLength(3);
    expect(mockAndroidDialogs[2].mode).toBe('date');
  });

  it('iOS : le sélecteur intégré à l\'écran est conservé', async () => {
    jest.requireActual('react-native').Platform.OS = 'ios';
    const r = await openEdit();
    await press(r, '🕐');

    expect(mockAndroidDialogs).toHaveLength(0);
    expect(mockDatePicker.props?.mode).toBe('datetime');

    const chosen = dayAt(2);
    chosen.setHours(9, 20, 0, 0);
    await act(async () => { mockDatePicker.props!.onChange({ type: 'set' }, chosen); });
    await flush(60);
    await press(r, 'detail.save');
    await flush();

    expect(savedRow().caught_at).toBe(chosen.toISOString());
    expect(savedRow().temperature_c).toBe(historicalTemp(chosen));
  });
});

// ─── Navigation après une attente ────────────────────────────────────────────

describe('détail : navigation après une opération qui a pris du temps', () => {
  /**
   * Signal faible : le serveur exécute la requête, mais sa réponse n'arrive que
   * lorsque le test la relâche. (Un délai réel ne suffisait pas : au premier
   * lancement, cache de transformation vide, l'écran mettait plus longtemps que
   * ce délai à traiter l'appui, et la réponse arrivait « avant » le départ.)
   */
  function holdResponse(table: string, op: string) {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    server.onResponse = (t, o) => (t === table && o === op ? gate : undefined);
    return () => release();
  }

  it('suppression, cas normal : retour à l\'écran précédent, une seule fois', async () => {
    await seedSyncedCatch();
    const r = await renderDetail();

    await press(r, 'detail.delete');
    await press(r, 'detail.confirmYes');
    await flush();

    expect(server.rows('catches')).toHaveLength(0);
    expect(getCatchById(CATCH_ID)).toBeNull();
    expect(mockRouter.back).toHaveBeenCalledTimes(1);
  });

  it('RÉGRESSION : l\'écran a été quitté pendant la suppression → la prise est supprimée, mais « retour » ne ferme PAS l\'écran ouvert depuis', async () => {
    await seedSyncedCatch();
    const r = await renderDetail();
    await press(r, 'detail.delete');

    // Signal faible : la réponse du serveur tarde
    const answer = holdResponse('catches', 'delete');
    const confirm = button(r, 'detail.confirmYes');
    await act(async () => { void confirm.props.onPress(); });

    // Le pêcheur n'attend pas : il quitte l'écran et ouvre autre chose
    mockFocus.current = false;
    await act(async () => { renderer?.unmount(); });
    renderer = null;
    answer();
    await flush(100);

    // Le travail est fait…
    expect(server.rows('catches')).toHaveLength(0);
    expect(getCatchById(CATCH_ID)).toBeNull();
    // …sans toucher à la navigation (l'écran du dessus n'est plus celui-ci)
    expect(mockRouter.back).not.toHaveBeenCalled();
  });

  it('RÉGRESSION : suppression terminée pendant qu\'un autre écran est PAR-DESSUS → cet écran se ferme à son retour devant (avant : il restait affiché, modifiable, pour une prise supprimée)', async () => {
    await seedSyncedCatch();
    const r = await renderDetail();
    await press(r, 'detail.delete');
    const answer = holdResponse('catches', 'delete');
    const confirm = button(r, 'detail.confirmYes');
    await act(async () => { void confirm.props.onPress(); });

    // La copie de la prise s'ouvre par-dessus ; cet écran reste monté dessous
    mockFocus.current = false;
    await act(async () => { r.update(<CatchDetailScreen />); });
    await act(async () => { answer(); });
    await flush(100);
    expect(server.rows('catches')).toHaveLength(0);
    expect(mockRouter.back).not.toHaveBeenCalled(); // on ne ferme pas l'écran du dessus

    // Retour sur cet écran : la prise n'existe plus, il se ferme
    mockFocus.current = true;
    await act(async () => { r.update(<CatchDetailScreen />); });
    await flush();
    expect(mockRouter.back).toHaveBeenCalledTimes(1);
  });

  it('RÉGRESSION : même garde pour une prise en attente retirée de la file', async () => {
    net.__setState({ isConnected: false, isInternetReachable: false });
    await enqueueCatch({ payload: payload({ id: CATCH_ID }) });
    const r = await renderDetail();
    await press(r, 'detail.delete');

    const confirm = button(r, 'detail.confirmYes');
    await act(async () => {
      void confirm.props.onPress();
      mockFocus.current = false; // quitté avant la fin de l'écriture locale
    });
    await flush();

    expect(await getQueue()).toEqual([]);
    expect(mockRouter.back).not.toHaveBeenCalled();
  });

  it('duplication, cas normal : la copie s\'ouvre en édition', async () => {
    await seedSyncedCatch();
    const r = await renderDetail();

    await press(r, 'detail.duplicate');
    await flush();

    expect(server.rows('catches')).toHaveLength(2);
    const copy = server.rows('catches').find((c) => c.id !== CATCH_ID)!;
    expect(mockRouter.push).toHaveBeenCalledTimes(1);
    expect(mockRouter.push).toHaveBeenCalledWith(`/catch-detail?id=${copy.id}&edit=1`);
  });

  it('RÉGRESSION : l\'écran a été quitté pendant la duplication → la copie existe, mais rien ne s\'ouvre par-dessus l\'écran en cours', async () => {
    await seedSyncedCatch();
    const r = await renderDetail();

    const answer = holdResponse('catches', 'insert');
    const duplicate = button(r, 'detail.duplicate');
    await act(async () => { void duplicate.props.onPress(); });
    mockFocus.current = false;
    await act(async () => { answer(); });
    await flush(100);

    expect(server.rows('catches')).toHaveLength(2);
    const copy = server.rows('catches').find((c) => c.id !== CATCH_ID)!;
    expect(getCatchById(String(copy.id))).not.toBeNull(); // connue localement
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  it('RÉGRESSION : la prise disparaît (supprimée ailleurs) pendant qu\'un autre écran est au-dessus → cet écran ne se ferme qu\'à son retour au premier plan', async () => {
    await seedSyncedCatch();
    const r = await renderDetail();

    // Un autre écran est ouvert par-dessus (la copie, en cours de modification)
    mockFocus.current = false;
    await act(async () => { r.update(<CatchDetailScreen />); });
    await act(async () => { removeLocalCatch(CATCH_ID); });
    await flush();
    expect(mockRouter.back).not.toHaveBeenCalled();

    // Retour sur cet écran : la prise n'existe plus, il se ferme
    mockFocus.current = true;
    await act(async () => { r.update(<CatchDetailScreen />); });
    await flush();
    expect(mockRouter.back).toHaveBeenCalledTimes(1);
  });
});

// ─── Météo d'un autre moment ou d'un autre lieu ──────────────────────────────

describe('détail : la météo affichée est celle du lieu et du moment de la prise, ou rien', () => {
  const savedRow = () => server.rows('catches')[0] as Record<string, unknown>;
  const NO_WEATHER = { temperature_c: null, wind_speed_kmh: null, wind_direction_deg: null, weather_conditions: null };

  /** Choisit un moment dans les deux dialogues Android (calendrier puis horloge). */
  async function pickMoment(r: ReactTestRenderer, moment: Date) {
    await press(r, '🕐');
    const day = new Date(moment);
    day.setHours(0, 0, 0, 0);
    let dialog = mockAndroidDialogs[mockAndroidDialogs.length - 1];
    await act(async () => { dialog.onChange({ type: 'set' }, day); });
    await flush();
    dialog = mockAndroidDialogs[mockAndroidDialogs.length - 1];
    expect(dialog.mode).toBe('time');
    await act(async () => { dialog.onChange({ type: 'set' }, moment); });
    await flush(60);
  }

  beforeEach(() => {
    jest.requireActual('react-native').Platform.OS = 'android';
    mockWeatherServices();
  });

  it('RÉGRESSION : heure ramenée à « il y a 10 minutes » et météo du moment introuvable → la météo de l\'ancien moment n\'est PAS enregistrée', async () => {
    // Prise d'il y a 5 jours, avec la météo de ce jour-là
    await seedSyncedCatch({ caught_at: new Date(Date.now() - 5 * 24 * 3_600_000).toISOString() });
    const r = await renderDetail();
    await press(r, 'detail.edit');
    expect(textOf(r.root)).toContain('Ensoleillé');

    weatherServices.down = true; // le signal tombe au moment de la correction
    const recent = new Date(Date.now() - 10 * 60_000);
    recent.setSeconds(0, 0);
    await pickMoment(r, recent);

    // La météo d'il y a 5 jours n'est plus affichée…
    expect(textOf(r.root)).not.toContain('Ensoleillé');
    await press(r, 'detail.save');
    await flush();

    // …ni enregistrée : la synchronisation la complétera
    expect(savedRow().caught_at).toBe(recent.toISOString());
    expect(savedRow()).toMatchObject(NO_WEATHER);
  });

  it('RÉGRESSION : point déplacé sur la carte et météo introuvable → la météo de l\'ancien lieu n\'est PAS enregistrée', async () => {
    // Prise toute récente : la recherche porte sur la météo de maintenant
    await seedSyncedCatch({ caught_at: new Date(Date.now() - 10 * 60_000).toISOString() });
    const r = await renderDetail();
    await press(r, 'detail.edit');

    weatherServices.down = true;
    await act(async () => { mockLocationPicker.props!.onCoordinateChange({ latitude: 48.9, longitude: -70.1 }); });
    await flush(60);

    expect(textOf(r.root)).not.toContain('Ensoleillé');
    await press(r, 'detail.save');
    await flush();
    expect(savedRow()).toMatchObject({ latitude: 48.9, longitude: -70.1, ...NO_WEATHER });
  });

  it('même lieu et même moment, recherche en échec : la météo affichée est gardée (c\'est la bonne)', async () => {
    const caughtAt = new Date(Date.now() - 10 * 60_000);
    await seedSyncedCatch({ caught_at: caughtAt.toISOString() });
    const r = await renderDetail();
    await press(r, 'detail.edit');

    weatherServices.down = true;
    // « OK » deux fois sans rien changer (les dialogues rendent la même minute)
    await pickMoment(r, caughtAt);
    expect(weatherServices.requests.length).toBeGreaterThan(0);

    await press(r, 'detail.save');
    await flush();
    expect(savedRow()).toMatchObject({ temperature_c: 18, weather_conditions: 'Ensoleillé' });
  });

  it('après un échec, une recherche qui aboutit pour le nouveau moment est appliquée', async () => {
    await seedSyncedCatch({ caught_at: new Date(Date.now() - 5 * 24 * 3_600_000).toISOString() });
    const r = await renderDetail();
    await press(r, 'detail.edit');

    weatherServices.down = true;
    const recent = new Date(Date.now() - 10 * 60_000);
    recent.setSeconds(0, 0);
    await pickMoment(r, recent);
    expect(textOf(r.root)).not.toContain('Ensoleillé');

    // Le signal revient : le pêcheur valide de nouveau le même moment
    weatherServices.down = false;
    await pickMoment(r, recent);
    await press(r, 'detail.save');
    await flush();

    // Météo de maintenant (faux OpenWeatherMap : 30 °C, ensoleillé)
    expect(savedRow()).toMatchObject({ temperature_c: 30, weather_conditions: 'Ensoleillé' });
  });
});

// ─── Profondeur saisie avec une virgule ──────────────────────────────────────

describe('détail : profondeur en mode édition', () => {
  const savedRow = () => server.rows('catches')[0] as Record<string, unknown>;

  /** Ouvre l'édition d'une prise à 10 pi de profondeur et remplace la valeur du champ. */
  async function editDepth(typed: string) {
    await seedSyncedCatch({ depth_meters: 3.048 });
    const r = await renderDetail();
    await press(r, 'detail.edit');
    const field = r.root.findAll((n) => n.type === TextInput && n.props.value === '10.0')[0];
    await act(async () => { field.props.onChangeText(typed); });
    await press(r, 'detail.save');
    await flush();
    return r;
  }

  it('RÉGRESSION : « 12,5 » (virgule du clavier français) est enregistré comme 12,5 pi, pas 12', async () => {
    await editDepth('12,5');
    expect(savedRow().depth_meters).toBeCloseTo(12.5 * 0.3048, 6);
  });

  it('avec un point, rien ne change', async () => {
    await editDepth('12.5');
    expect(savedRow().depth_meters).toBeCloseTo(12.5 * 0.3048, 6);
  });

  it('une saisie qui n\'est pas un nombre est ignorée : pas de profondeur, et pas de « NaN » à l\'écran', async () => {
    const r = await editDepth(',');
    expect(savedRow().depth_meters).toBeNull();
    expect(textOf(r.root)).not.toContain('NaN');
  });
});
