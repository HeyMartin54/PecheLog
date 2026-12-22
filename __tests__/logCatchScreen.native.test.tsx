// Formulaire de saisie (app/log-catch.tsx) — LE chemin « enregistrer une prise ».
// On vérifie ce que l'écran écrit dans la file locale, où il renvoie
// l'utilisateur ensuite, et que la météo enregistrée est bien celle du moment
// de la prise.

import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import React from 'react';
import { Alert, Text, TextInput } from 'react-native';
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

// Sélecteur de date natif : on garde ses props pour simuler « OK » et « Annuler »
const mockDatePicker: { props: Record<string, any> | null } = { props: null };
jest.mock('@react-native-community/datetimepicker', () => ({
  __esModule: true,
  default: (props: Record<string, any>) => {
    mockDatePicker.props = props;
    return null;
  },
}));

type MockPosition = { coords: { latitude: number; longitude: number; speed: number | null } };
const mockLocation = {
  permission: 'granted' as 'granted' | 'denied',
  position: { coords: { latitude: 46.9412, longitude: -71.3871, speed: 1.5 } } as null | MockPosition,
  /** Écoutes prolongées du GPS (watchPositionAsync) ouvertes par l'écran. */
  watches: [] as { options: Record<string, unknown>; callback: (loc: MockPosition) => void; remove: jest.Mock }[],
};
jest.mock('expo-location', () => ({
  Accuracy: { High: 4, Balanced: 3 },
  getForegroundPermissionsAsync: jest.fn(async () => ({ status: mockLocation.permission })),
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
jest.mock('expo-image-picker', () => ({
  MediaTypeOptions: { All: 'All' },
  requestMediaLibraryPermissionsAsync: jest.fn(async () => ({ granted: true })),
  launchImageLibraryAsync: jest.fn(async () => ({ canceled: true, assets: [] })),
}));

// Composants de carte et de leurres : hors sujet ici
jest.mock('@/components/LocationPickerMap', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/StaticMapView', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/LurePicker', () => ({ __esModule: true, default: () => null }));
jest.mock('@/components/LureFormModal', () => ({ __esModule: true, default: () => null }));

// ─── Imports testés (après les simulations) ──────────────────────────────────

import LogCatchScreen from '@/app/log-catch';
import { resetCatchStoreForTests } from '@/lib/catchStore';
import { getQueue } from '@/lib/offlineQueue';

const net = NetInfo as unknown as { __setState: (s: object) => void; __reset: () => void };
const USER = 'user-1';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flush(ms = 30) {
  await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
}

/**
 * Tout le texte visible sous un nœud. Dans ce formulaire, la plupart des
 * libellés sont des champs de texte non modifiables (AutoFieldText) : leur
 * texte est dans la prop `value`.
 */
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

/** Réponses des deux services météo, reconnaissables à leurs valeurs. */
function mockWeatherServices(options: { historyFails?: boolean } = {}) {
  const fn = jest.fn(async (url: string) => {
    if (String(url).includes('openweathermap')) {
      // Météo « de maintenant » : 30 °C, ensoleillé
      return {
        ok: true,
        status: 200,
        json: async () => ({ main: { temp: 30 }, wind: { speed: 2, deg: 10 }, weather: [{ main: 'Clear' }], clouds: { all: 0 } }),
      };
    }
    if (options.historyFails) throw new Error('Network request failed');
    // Météo historique : 5 °C partout, pluie
    const start = Date.now() - 20 * 24 * 3_600_000;
    const time: string[] = [];
    for (let i = 0; i < 22 * 24; i++) time.push(new Date(start + i * 3_600_000).toISOString().slice(0, 13) + ':00');
    return {
      ok: true,
      status: 200,
      json: async () => ({
        hourly: {
          time,
          temperature_2m: time.map(() => 5),
          windspeed_10m: time.map(() => 22),
          winddirection_10m: time.map(() => 200),
          weathercode: time.map(() => 61),
        },
      }),
    };
  });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

let renderer: ReactTestRenderer | null = null;
let alertSpy: jest.SpyInstance;

beforeEach(async () => {
  await AsyncStorage.clear();
  server.reset();
  net.__reset();
  resetCatchStoreForTests();
  mockRouter.push.mockClear();
  mockRouter.replace.mockClear();
  mockRouter.back.mockClear();
  mockRouter.canGoBack.mockReset();
  mockRouter.canGoBack.mockReturnValue(true);
  mockParams.current = {};
  mockDatePicker.props = null;
  Object.assign(mockLocation, {
    permission: 'granted',
    position: { coords: { latitude: 46.9412, longitude: -71.3871, speed: 1.5 } },
    watches: [],
  });
  Object.assign(mockAuth, { user: null, cachedUserId: USER, session: null, sessionStatus: 'restoring' });
  process.env.EXPO_PUBLIC_OPENWEATHER_API_KEY = 'test-key';
  mockWeatherServices();
  alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  if (renderer) await act(async () => { renderer?.unmount(); });
  renderer = null;
  jest.restoreAllMocks();
});

async function renderForm() {
  await act(async () => { renderer = TestRenderer.create(<LogCatchScreen />); });
  await flush(60);
  return renderer as unknown as ReactTestRenderer;
}

describe('formulaire de prise : enregistrement local', () => {
  it('SANS réseau ni session : la prise est écrite dans la file locale avec sa position', async () => {
    net.__setState({ isConnected: false, isInternetReachable: false });
    const r = await renderForm();

    await press(r, 'log.save');
    await flush();

    const queue = await getQueue();
    expect(queue).toHaveLength(1);
    expect(queue[0].payload).toMatchObject({
      user_id: USER,
      latitude: 46.9412,
      longitude: -71.3871,
      size_category: 'medium',
      // Pas de réseau : pas de météo — la synchronisation la complétera
      temperature_c: null,
      weather_conditions: null,
    });
    expect(queue[0].payload.species).toBeTruthy();
    expect(queue[0].id).toMatch(/^[0-9a-f-]{36}$/);
    expect(queue[0].catchSynced).toBe(false);
    // Message « enregistrée localement », puis retour à l'écran précédent
    expect(alertSpy).toHaveBeenCalledWith('log.offlineTitle', 'log.offlineBody');
    expect(mockRouter.back).toHaveBeenCalledTimes(1);
  });

  it('en ligne : même chemin (file locale), avec la météo du moment', async () => {
    mockAuth.user = { id: USER };
    mockAuth.sessionStatus = 'active';
    const r = await renderForm();

    await press(r, 'log.save');
    await flush();

    const queue = await getQueue();
    // L'écran n'écrit JAMAIS directement sur le serveur : il passe par la file
    expect(queue.length + server.rows('catches').length).toBe(1);
    expect(server.count('catches', 'insert')).toBe(0);
    expect(queue[0].payload).toMatchObject({ temperature_c: 30, weather_conditions: 'Ensoleillé' });
    expect(alertSpy).toHaveBeenCalledWith('log.savedTitle', 'log.savedBody');
  });

  it('RÉGRESSION : deux appuis rapprochés sur « Enregistrer » ne créent qu\'UNE prise', async () => {
    const r = await renderForm();
    const save = button(r, 'log.save');

    await act(async () => {
      // Même instant : le second appui arrive avant que l'écran se soit redessiné
      const first = save.props.onPress();
      const second = save.props.onPress();
      await Promise.all([first, second]);
    });
    await flush();

    expect(await getQueue()).toHaveLength(1);
    expect(mockRouter.back).toHaveBeenCalledTimes(1);
  });

  it('écriture locale impossible : erreur affichée, formulaire conservé, nouvel essai possible', async () => {
    const r = await renderForm();
    // Une seule écriture échoue (ne pas « restaurer » ce simulacre : il est
    // partagé par tous les tests, voir jest.setup.js)
    jest.spyOn(AsyncStorage, 'setItem').mockRejectedValueOnce(new Error('SQLITE_FULL'));

    await press(r, 'log.save');
    await flush();

    expect(alertSpy).toHaveBeenCalledWith('common.error', 'log.saveFailed');
    expect(mockRouter.back).not.toHaveBeenCalled();
    expect(await getQueue()).toHaveLength(0);

    // Le stockage refonctionne : le même formulaire enregistre la prise
    await press(r, 'log.save');
    await flush();
    expect(await getQueue()).toHaveLength(1);
    expect(mockRouter.back).toHaveBeenCalledTimes(1);
  });

  it('sans position GPS : pas d\'enregistrement, on propose de placer la prise sur la carte', async () => {
    mockLocation.position = null;
    const r = await renderForm();

    await press(r, 'log.save');
    await flush();

    expect(await getQueue()).toHaveLength(0);
    expect(alertSpy.mock.calls[0][0]).toBe('log.locationTitle');
    expect(mockRouter.back).not.toHaveBeenCalled();
  });
});

describe('formulaire de prise : position GPS qui arrive après la recherche d\'ouverture', () => {
  const LATE_FIX: MockPosition = { coords: { latitude: 48.4321, longitude: -71.0567, speed: 2 } };

  /** La position arrive enfin (GPS froid, sans réseau : souvent plus de 17 s). */
  async function deliverLateFix(position: MockPosition = LATE_FIX) {
    const watch = mockLocation.watches[mockLocation.watches.length - 1];
    await act(async () => { watch.callback(position); });
    await flush(60);
  }

  it('RÉGRESSION : la position reçue APRÈS l\'abandon de la recherche est appliquée (coordonnées, vitesse, météo)', async () => {
    mockAuth.user = { id: USER };
    mockAuth.sessionStatus = 'active';
    mockLocation.position = null;
    const r = await renderForm();

    // La recherche d'ouverture n'a rien donné : le formulaire continue d'écouter
    expect(mockLocation.watches).toHaveLength(1);
    expect(mockLocation.watches[0].options).toMatchObject({ accuracy: 4 });
    expect(textOf(r.root)).toContain('log.gpsStillSearching');

    await deliverLateFix();

    expect(textOf(r.root)).toContain('48.4321, -71.0567');
    expect(textOf(r.root)).not.toContain('log.gpsStillSearching');
    // Une seule position suffit : l'écoute est arrêtée
    expect(mockLocation.watches[0].remove).toHaveBeenCalledTimes(1);

    await press(r, 'log.save');
    await flush();

    const [item] = await getQueue();
    expect(item.payload).toMatchObject({
      latitude: 48.4321,
      longitude: -71.0567,
      speed_kmh: 2 * 3.6,
      // Météo du moment de la prise, demandée à l'arrivée de la position
      temperature_c: 30,
      weather_conditions: 'Ensoleillé',
    });
    expect(mockRouter.back).toHaveBeenCalledTimes(1);
  });

  it('position trouvée à l\'ouverture : aucune écoute prolongée', async () => {
    await renderForm();
    expect(mockLocation.watches).toHaveLength(0);
  });

  it('permission refusée : rien ne change (aucune écoute, la carte reste proposée)', async () => {
    mockLocation.permission = 'denied';
    mockLocation.position = null;
    const r = await renderForm();

    expect(mockLocation.watches).toHaveLength(0);
    expect(textOf(r.root)).not.toContain('log.gpsStillSearching');
    expect(textOf(r.root)).toContain('log.pickOnMap');
  });

  it('prise placée à la main : l\'écoute s\'arrête et une position tardive ne déplace pas la prise', async () => {
    mockLocation.position = null;
    const r = await renderForm();
    expect(mockLocation.watches).toHaveLength(1);

    // Ouvre la carte (dernière prise connue ou centre par défaut) et confirme
    await press(r, 'log.pickOnMap');
    await press(r, 'common.confirm');
    await flush();

    expect(mockLocation.watches[0].remove).toHaveBeenCalledTimes(1);
    const placed = textOf(r.root);

    await deliverLateFix();
    expect(textOf(r.root)).toBe(placed);
    expect(textOf(r.root)).not.toContain('48.4321');
  });

  it('formulaire fermé pendant l\'écoute : le GPS est relâché', async () => {
    mockLocation.position = null;
    await renderForm();
    expect(mockLocation.watches).toHaveLength(1);

    await act(async () => { renderer?.unmount(); });
    renderer = null;

    expect(mockLocation.watches[0].remove).toHaveBeenCalledTimes(1);
  });
});

describe('formulaire de prise : retour après l\'enregistrement', () => {
  it('RÉGRESSION : depuis un voyage, on REVIENT à l\'onglet Voyage (sans empiler de nouveaux onglets)', async () => {
    mockParams.current = { returnTo: 'trip' };
    const r = await renderForm();

    await press(r, 'log.save');
    await flush();

    expect(await getQueue()).toHaveLength(1);
    expect(mockRouter.back).toHaveBeenCalledTimes(1);
    // Avant : replace('/(tabs)/trip') créait un deuxième jeu d'onglets à chaque prise
    expect(mockRouter.replace).not.toHaveBeenCalled();
  });

  it('formulaire ouvert sans écran derrière lui : on va à l\'onglet voulu', async () => {
    mockRouter.canGoBack.mockReturnValue(false);
    mockParams.current = { returnTo: 'trip' };
    const r = await renderForm();

    await press(r, 'log.save');
    await flush();

    expect(mockRouter.back).not.toHaveBeenCalled();
    expect(mockRouter.replace).toHaveBeenCalledWith('/(tabs)/trip');
  });
});

describe('formulaire de prise : date, heure et météo', () => {
  /** Ouvre le sélecteur Android puis choisit une date et une heure. */
  async function pickMoment(r: ReactTestRenderer, date: Date) {
    await press(r, '📅');
    expect(mockDatePicker.props?.mode).toBe('date');
    await act(async () => { mockDatePicker.props!.onChange({ type: 'set' }, date); });
    expect(mockDatePicker.props?.mode).toBe('time');
    await act(async () => { mockDatePicker.props!.onChange({ type: 'set' }, date); });
    await flush(60);
  }

  beforeEach(() => {
    jest.requireActual('react-native').Platform.OS = 'android';
  });
  afterEach(() => {
    jest.requireActual('react-native').Platform.OS = 'ios';
  });

  it('prise datée d\'hier : la météo enregistrée est celle d\'HIER, pas celle de maintenant', async () => {
    mockAuth.user = { id: USER };
    mockAuth.sessionStatus = 'active';
    const r = await renderForm();
    const yesterday = new Date(Date.now() - 26 * 3_600_000);

    await pickMoment(r, yesterday);
    await press(r, 'log.save');
    await flush();

    const [item] = await getQueue();
    expect(Math.abs(Date.parse(item.payload.caught_at) - yesterday.getTime())).toBeLessThan(60_000);
    expect(item.payload).toMatchObject({
      temperature_c: 5,
      wind_speed_kmh: 22,
      wind_direction_deg: 200,
      weather_conditions: 'Pluie',
    });
  });

  it('RÉGRESSION : météo d\'hier introuvable → la prise part SANS météo (jamais avec celle de maintenant)', async () => {
    mockAuth.user = { id: USER };
    mockAuth.sessionStatus = 'active';
    mockWeatherServices({ historyFails: true });
    const r = await renderForm();
    // La météo courante (30 °C) est affichée à l'ouverture
    expect(textOf(r.root)).toContain('30.0 °C');

    await pickMoment(r, new Date(Date.now() - 26 * 3_600_000));
    await press(r, 'log.save');
    await flush();

    const [item] = await getQueue();
    expect(item.payload).toMatchObject({
      temperature_c: null,
      wind_speed_kmh: null,
      wind_direction_deg: null,
      weather_conditions: null,
    });
  });

  it('RÉGRESSION Android : « Annuler » dans le calendrier ferme le sélecteur sans rien changer', async () => {
    const r = await renderForm();
    await press(r, '📅');
    const shown = mockDatePicker.props!.value as Date;

    // Android rappelle onChange avec la valeur de DÉPART quand on annule
    mockDatePicker.props = { ...mockDatePicker.props!, mode: 'closed-marker' };
    const onChange = (r.root.findAll((n) => typeof n.props.onChange === 'function' && n.props.mode === 'date')[0]).props.onChange;
    await act(async () => { onChange({ type: 'dismissed' }, shown); });
    await flush();

    // Le sélecteur d'heure ne s'ouvre PAS à la suite (avant : il s'ouvrait)
    expect(r.root.findAll((n) => typeof n.props.onChange === 'function' && (n.props.mode === 'date' || n.props.mode === 'time'))).toHaveLength(0);

    await press(r, 'log.save');
    await flush();
    const [item] = await getQueue();
    expect(Math.abs(Date.parse(item.payload.caught_at) - shown.getTime())).toBeLessThan(1000);
  });

  it('Android : date choisie puis « Annuler » à l\'étape de l\'heure → la date choisie est gardée', async () => {
    const r = await renderForm();
    const initial = new Date();
    const threeDaysAgo = new Date(initial.getTime() - 3 * 24 * 3_600_000);

    await press(r, '📅');
    await act(async () => { mockDatePicker.props!.onChange({ type: 'set' }, threeDaysAgo); });
    expect(mockDatePicker.props?.mode).toBe('time');
    const timeValue = mockDatePicker.props!.value as Date;
    await act(async () => { mockDatePicker.props!.onChange({ type: 'dismissed' }, timeValue); });
    await flush(60);

    await press(r, 'log.save');
    await flush();
    const [item] = await getQueue();
    const saved = new Date(item.payload.caught_at);
    expect(saved.getDate()).toBe(threeDaysAgo.getDate());
    expect(saved.getHours()).toBe(initial.getHours());
  });
});
