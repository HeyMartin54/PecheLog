// Formulaire de saisie (app/log-catch.tsx) — LE chemin « enregistrer une prise ».
// On vérifie ce que l'écran écrit dans la file locale, où il renvoie
// l'utilisateur ensuite, et que la météo enregistrée est bien celle du moment
// de la prise.

import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import * as Location from 'expo-location';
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
// Le formulaire est-il encore l'écran du dessus ? (navigation.isFocused())
const mockNavigation = { focused: true };
jest.mock('@react-navigation/native', () => {
  const ReactActual = require('react');
  return {
    useNavigation: () => ({ isFocused: () => mockNavigation.focused }),
    // Le formulaire lit la boîte à leurres par useLureBox, qui se met à jour au
    // retour sur l'écran (useFocusEffect) : ici l'écran est rendu sans navigateur.
    useIsFocused: () => true,
    useFocusEffect: (callback: () => void | (() => void)) => {
      ReactActual.useEffect(() => callback(), [callback]);
    },
  };
});
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

// Sélecteur de date et d'heure. Android : le VRAI code JavaScript de la
// bibliothèque (le composant et DateTimePickerAndroid.open), au-dessus de
// dialogues natifs simulés d'après son code Java (DatePickerModule.java /
// TimePickerModule.java, open()) : un appel reçu pendant que le dialogue est
// affiché ne l'ouvre pas une 2e fois — il REMET sa valeur à celle reçue, et la
// promesse de cet appel n'est jamais tenue. iOS : on garde les props du
// composant intégré à l'écran.
type MockDialog = {
  mode: 'date' | 'time';
  /** Valeur affichée par le dialogue (ms). */
  value: number;
  settle: (result: { action: string; timestamp?: number; utcOffset?: number }) => void;
};
const mockDialogs = {
  shown: { date: null, time: null } as Record<'date' | 'time', MockDialog | null>,
  /** Dialogues réellement ouverts, dans l'ordre. */
  opened: [] as MockDialog[],
  /** Appels reçus pendant que le dialogue était affiché : sa valeur est écrasée. */
  resets: [] as { mode: 'date' | 'time'; value: number }[],
};
const mockIosPicker: { props: Record<string, any> | null } = { props: null };
jest.mock('@react-native-community/datetimepicker/src/picker', () => {
  const picker = (mode: 'date' | 'time') => ({
    open: (options: { value: number }) =>
      new Promise((resolve) => {
        const shown = mockDialogs.shown[mode];
        if (shown) {
          shown.value = options.value;
          mockDialogs.resets.push({ mode, value: options.value });
          return;
        }
        const dialog: MockDialog = {
          mode,
          value: options.value,
          settle: (result) => {
            if (mockDialogs.shown[mode] !== dialog) return;
            mockDialogs.shown[mode] = null;
            resolve(result);
          },
        };
        mockDialogs.shown[mode] = dialog;
        mockDialogs.opened.push(dialog);
      }),
    dismiss: async () => {
      const shown = mockDialogs.shown[mode];
      shown?.settle({ action: 'dismissedAction' });
      return !!shown;
    },
  });
  return { __esModule: true, default: { date: picker('date'), time: picker('time') } };
});
jest.mock('@react-native-community/datetimepicker/src/DateTimePickerAndroid', () =>
  jest.requireActual('@react-native-community/datetimepicker/src/DateTimePickerAndroid.android.js'),
);
jest.mock('@react-native-community/datetimepicker', () => {
  const ReactActual = require('react');
  const { DateTimePickerAndroid } = require('@react-native-community/datetimepicker/src/DateTimePickerAndroid');
  const AndroidComponent = jest.requireActual('@react-native-community/datetimepicker/src/datetimepicker.android.js').default;
  return {
    __esModule: true,
    DateTimePickerAndroid,
    default: (props: Record<string, any>) => {
      if (require('react-native').Platform.OS === 'android') return ReactActual.createElement(AndroidComponent, props);
      mockIosPicker.props = props;
      return null;
    },
  };
});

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
function mockWeatherServices(options: { historyFails?: boolean; currentFails?: boolean } = {}) {
  const fn = jest.fn(async (url: string) => {
    if (String(url).includes('openweathermap')) {
      if (options.currentFails) throw new Error('Network request failed');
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
  mockNavigation.focused = true;
  mockDialogs.shown.date = null;
  mockDialogs.shown.time = null;
  mockDialogs.opened = [];
  mockDialogs.resets = [];
  mockIosPicker.props = null;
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

  it('RÉGRESSION : formulaire quitté PENDANT l\'enregistrement → la prise est enregistrée, aucun autre écran n\'est fermé', async () => {
    const r = await renderForm();
    const save = button(r, 'log.save');

    await act(async () => {
      const saving = save.props.onPress();
      // Copie d'une longue vidéo : le pêcheur appuie sur « retour » et ouvre
      // autre chose. Le formulaire n'est plus l'écran du dessus.
      mockNavigation.focused = false;
      await saving;
    });
    await flush();

    expect(await getQueue()).toHaveLength(1);
    // La prise est enregistrée, et on le dit
    expect(alertSpy).toHaveBeenCalledWith('log.offlineTitle', 'log.offlineBody');
    // Avant : router.back() fermait l'écran ouvert entre-temps
    expect(mockRouter.back).not.toHaveBeenCalled();
    expect(mockRouter.replace).not.toHaveBeenCalled();
  });

  it('formulaire sans écran derrière lui, quitté pendant l\'enregistrement : pas de remplacement non plus', async () => {
    mockRouter.canGoBack.mockReturnValue(false);
    const r = await renderForm();
    const save = button(r, 'log.save');

    await act(async () => {
      const saving = save.props.onPress();
      mockNavigation.focused = false;
      await saving;
    });
    await flush();

    expect(await getQueue()).toHaveLength(1);
    expect(mockRouter.back).not.toHaveBeenCalled();
    expect(mockRouter.replace).not.toHaveBeenCalled();
  });
});

describe('formulaire de prise : la météo affichée est celle du LIEU de la prise', () => {
  const ELSEWHERE = { latitude: 47.5, longitude: -72.25 };
  const NO_WEATHER = {
    temperature_c: null,
    wind_speed_kmh: null,
    wind_direction_deg: null,
    weather_conditions: null,
  };

  /** Ouvre la carte, déplace le repère (ou non) et confirme. */
  async function placeByHand(r: ReactTestRenderer, coordinate: { latitude: number; longitude: number } | null) {
    await press(r, '46.9412, -71.3871');
    if (coordinate) {
      const map = r.root.findAll((n) => typeof n.props.onCoordinateChange === 'function')[0];
      await act(async () => { map.props.onCoordinateChange(coordinate); });
    }
    await press(r, 'common.confirm');
    await flush(60);
  }

  it('RÉGRESSION : prise déplacée à la main SANS réseau → la météo de l\'ancien lieu n\'est pas gardée', async () => {
    mockAuth.user = { id: USER };
    mockAuth.sessionStatus = 'active';
    const r = await renderForm();
    // Météo de la position GPS, obtenue à l'ouverture
    expect(textOf(r.root)).toContain('30.0 °C');

    net.__setState({ isConnected: false, isInternetReachable: false });
    await placeByHand(r, ELSEWHERE);
    expect(textOf(r.root)).not.toContain('30.0 °C');

    await press(r, 'log.save');
    await flush();
    const [item] = await getQueue();
    expect(item.payload).toMatchObject({ ...ELSEWHERE, ...NO_WEATHER });
  });

  it('prise déplacée à la main, en ligne : météo du nouveau lieu', async () => {
    mockAuth.user = { id: USER };
    mockAuth.sessionStatus = 'active';
    const fetchSpy = mockWeatherServices();
    const r = await renderForm();

    await placeByHand(r, ELSEWHERE);
    expect(String(fetchSpy.mock.calls[fetchSpy.mock.calls.length - 1][0])).toContain('lat=47.5&lon=-72.25');

    await press(r, 'log.save');
    await flush();
    const [item] = await getQueue();
    expect(item.payload).toMatchObject({ ...ELSEWHERE, temperature_c: 30, weather_conditions: 'Ensoleillé' });
  });

  it('même lieu et même moment confirmés SANS réseau : la météo affichée reste (c\'est la bonne)', async () => {
    mockAuth.user = { id: USER };
    mockAuth.sessionStatus = 'active';
    const r = await renderForm();

    net.__setState({ isConnected: false, isInternetReachable: false });
    await placeByHand(r, null);

    await press(r, 'log.save');
    await flush();
    const [item] = await getQueue();
    expect(item.payload).toMatchObject({ latitude: 46.9412, temperature_c: 30, weather_conditions: 'Ensoleillé' });
  });

  it('RÉGRESSION : « revenir au GPS » SANS réseau → la météo du point placé à la main n\'est pas gardée', async () => {
    mockAuth.user = { id: USER };
    mockAuth.sessionStatus = 'active';
    const r = await renderForm();
    await placeByHand(r, ELSEWHERE);
    expect(textOf(r.root)).toContain('30.0 °C');

    net.__setState({ isConnected: false, isInternetReachable: false });
    await press(r, '47.5000, -72.2500');
    await press(r, 'log.resetGps');
    await flush(60);

    await press(r, 'log.save');
    await flush();
    const [item] = await getQueue();
    expect(item.payload).toMatchObject({ latitude: 46.9412, longitude: -71.3871, ...NO_WEATHER });
  });

  it('RÉGRESSION : prise placée à la main PENDANT la recherche GPS → la position qui arrive ensuite n\'impose pas sa météo', async () => {
    mockAuth.user = { id: USER };
    mockAuth.sessionStatus = 'active';
    const fetchSpy = mockWeatherServices();
    // La recherche GPS d'ouverture ne répond pas tout de suite
    let deliverFix: (loc: MockPosition) => void = () => undefined;
    (Location.getLastKnownPositionAsync as jest.Mock).mockResolvedValueOnce(null);
    (Location.getCurrentPositionAsync as jest.Mock).mockImplementationOnce(
      () => new Promise<MockPosition>((resolve) => { deliverFix = resolve; }),
    );
    const r = await renderForm();

    // « Enregistrer » sans position → « Choisir sur la carte »
    await press(r, 'log.save');
    const buttons = alertSpy.mock.calls[0][2] as { text: string; onPress?: () => void }[];
    await act(async () => { buttons[1].onPress?.(); });
    const map = r.root.findAll((n) => typeof n.props.onCoordinateChange === 'function')[0];
    await act(async () => { map.props.onCoordinateChange(ELSEWHERE); });
    await press(r, 'common.confirm');
    await flush(60);
    expect(textOf(r.root)).toContain('47.5000, -72.2500');

    // La position GPS arrive enfin (ailleurs : le pêcheur saisit depuis la maison)
    await act(async () => { deliverFix(mockLocation.position as MockPosition); });
    await flush(60);

    // La seule météo demandée est celle du lieu de la prise
    const asked = fetchSpy.mock.calls.map((c) => String(c[0]));
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((url) => url.includes('lat=47.5&lon=-72.25'))).toBe(true);

    await press(r, 'log.save');
    await flush();
    const [item] = await getQueue();
    expect(item.payload).toMatchObject({ ...ELSEWHERE, temperature_c: 30 });
  });

  it('RÉGRESSION : « revenir au GPS » alors que le GPS n\'a encore rien donné → plus de lieu, plus de météo', async () => {
    mockAuth.user = { id: USER };
    mockAuth.sessionStatus = 'active';
    mockLocation.position = null;
    const r = await renderForm();

    // Prise placée à la main, en ligne : météo de ce point
    await press(r, 'log.pickOnMap');
    const map = r.root.findAll((n) => typeof n.props.onCoordinateChange === 'function')[0];
    await act(async () => { map.props.onCoordinateChange(ELSEWHERE); });
    await press(r, 'common.confirm');
    await flush(60);
    expect(textOf(r.root)).toContain('30.0 °C');

    net.__setState({ isConnected: false, isInternetReachable: false });
    await press(r, '47.5000, -72.2500');
    await press(r, 'log.resetGps');
    await flush(60);
    expect(textOf(r.root)).not.toContain('30.0 °C');

    // Le GPS, de nouveau écouté, finit par répondre (sans réseau : pas de météo)
    const watch = mockLocation.watches[mockLocation.watches.length - 1];
    await act(async () => { watch.callback({ coords: { latitude: 48.4321, longitude: -71.0567, speed: 2 } }); });
    await flush(60);

    await press(r, 'log.save');
    await flush();
    const [item] = await getQueue();
    expect(item.payload).toMatchObject({ latitude: 48.4321, longitude: -71.0567, ...NO_WEATHER });
  });

  it('« revenir au GPS », en ligne : météo de la position GPS', async () => {
    mockAuth.user = { id: USER };
    mockAuth.sessionStatus = 'active';
    const fetchSpy = mockWeatherServices();
    const r = await renderForm();
    await placeByHand(r, ELSEWHERE);

    await press(r, '47.5000, -72.2500');
    await press(r, 'log.resetGps');
    await flush(60);
    expect(String(fetchSpy.mock.calls[fetchSpy.mock.calls.length - 1][0])).toContain('lat=46.9412&lon=-71.3871');

    await press(r, 'log.save');
    await flush();
    const [item] = await getQueue();
    expect(item.payload).toMatchObject({ latitude: 46.9412, temperature_c: 30, weather_conditions: 'Ensoleillé' });
  });
});

describe('formulaire de prise : date, heure et météo', () => {
  /** Le dialogue affiché (échec net s'il n'y en a pas). */
  function dialog(mode: 'date' | 'time'): MockDialog {
    const shown = mockDialogs.shown[mode];
    if (!shown) throw new Error(`aucun dialogue « ${mode} » affiché`);
    return shown;
  }

  /** « OK » : Android rend le jour choisi (calendrier) ou l'heure choisie (horloge). */
  async function confirmDialog(mode: 'date' | 'time', picked: Date) {
    const shown = dialog(mode);
    const result = new Date(shown.value);
    if (mode === 'date') result.setFullYear(picked.getFullYear(), picked.getMonth(), picked.getDate());
    else result.setHours(picked.getHours(), picked.getMinutes(), 0, 0);
    await act(async () => { shown.settle({ action: `${mode}SetAction`, timestamp: result.getTime(), utcOffset: 0 }); });
  }

  /** « Annuler », retour, toucher à côté. */
  async function cancelDialog(mode: 'date' | 'time') {
    const shown = dialog(mode);
    await act(async () => { shown.settle({ action: 'dismissedAction' }); });
  }

  /** Ouvre le sélecteur Android puis choisit une date et une heure. */
  async function pickMoment(r: ReactTestRenderer, date: Date) {
    await press(r, '📅');
    await confirmDialog('date', date);
    await confirmDialog('time', date);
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

  const NO_WEATHER = {
    temperature_c: null,
    wind_speed_kmh: null,
    wind_direction_deg: null,
    weather_conditions: null,
  };

  it('RÉGRESSION : heure ramenée d\'hier à « à l\'instant », météo actuelle en panne → SANS météo (jamais celle d\'hier)', async () => {
    mockAuth.user = { id: USER };
    mockAuth.sessionStatus = 'active';
    const r = await renderForm();

    // Erreur de date : la météo d'hier (5 °C, pluie) est chargée
    await pickMoment(r, new Date(Date.now() - 26 * 3_600_000));
    expect(textOf(r.root)).toContain('5.0 °C');

    // Correction, au moment où le service de météo actuelle ne répond plus
    mockWeatherServices({ currentFails: true });
    const tenMinutesAgo = new Date(Date.now() - 10 * 60_000);
    await pickMoment(r, tenMinutesAgo);
    expect(textOf(r.root)).not.toContain('5.0 °C');

    await press(r, 'log.save');
    await flush();
    const [item] = await getQueue();
    expect(Math.abs(Date.parse(item.payload.caught_at) - tenMinutesAgo.getTime())).toBeLessThan(60_000);
    // Sans météo, la synchronisation complétera ; avec celle d'hier, jamais
    expect(item.payload).toMatchObject(NO_WEATHER);
  });

  it('RÉGRESSION : heure ramenée d\'hier à « à l\'instant » SANS réseau → SANS météo (jamais celle d\'hier)', async () => {
    mockAuth.user = { id: USER };
    mockAuth.sessionStatus = 'active';
    const r = await renderForm();

    await pickMoment(r, new Date(Date.now() - 26 * 3_600_000));
    expect(textOf(r.root)).toContain('5.0 °C');

    // Le signal tombe : aucune recherche n'est possible pour le nouveau moment
    net.__setState({ isConnected: false, isInternetReachable: false });
    await pickMoment(r, new Date(Date.now() - 10 * 60_000));

    await press(r, 'log.save');
    await flush();
    const [item] = await getQueue();
    expect(item.payload).toMatchObject(NO_WEATHER);
  });

  it('heure changée, nouvelle météo obtenue : c\'est elle qui est enregistrée', async () => {
    mockAuth.user = { id: USER };
    mockAuth.sessionStatus = 'active';
    const r = await renderForm();

    await pickMoment(r, new Date(Date.now() - 26 * 3_600_000));
    await pickMoment(r, new Date(Date.now() - 10 * 60_000));

    await press(r, 'log.save');
    await flush();
    const [item] = await getQueue();
    expect(item.payload).toMatchObject({ temperature_c: 30, weather_conditions: 'Ensoleillé' });
  });

  it('RÉGRESSION Android : « Annuler » dans le calendrier ferme le sélecteur sans rien changer', async () => {
    const r = await renderForm();
    await press(r, '📅');
    const shown = new Date(dialog('date').value);

    await cancelDialog('date');
    await flush();

    // Le sélecteur d'heure ne s'ouvre PAS à la suite (avant : il s'ouvrait)
    expect(mockDialogs.shown.time).toBeNull();
    expect(mockDialogs.opened).toHaveLength(1);

    await press(r, 'log.save');
    await flush();
    const [item] = await getQueue();
    expect(Math.abs(Date.parse(item.payload.caught_at) - shown.getTime())).toBeLessThan(1000);
  });

  it('RÉGRESSION Android : date et heure confirmées SANS les changer, hors-ligne → la météo affichée reste (c\'est la bonne)', async () => {
    // Les sélecteurs rendent l'heure sans les secondes. Comparée à la
    // milliseconde, cette « même » heure passait pour un autre moment : la météo
    // affichée était effacée, et sans réseau la prise partait sans météo.
    mockAuth.user = { id: USER };
    mockAuth.sessionStatus = 'active';
    const r = await renderForm(); // en ligne : la météo du moment est affichée
    net.__setState({ isConnected: false, isInternetReachable: false });

    await press(r, '📅');
    await confirmDialog('date', new Date(dialog('date').value)); // OK, même jour
    await confirmDialog('time', new Date(dialog('time').value)); // OK, même heure
    await flush(60);

    await press(r, 'log.save');
    await flush();
    const [item] = await getQueue();
    expect(item.payload).toMatchObject({ temperature_c: 30, weather_conditions: 'Ensoleillé' });
  });

  it('RÉGRESSION Android : même jour confirmé puis « Annuler » à l\'horloge, hors-ligne → la météo affichée reste', async () => {
    mockAuth.user = { id: USER };
    mockAuth.sessionStatus = 'active';
    const r = await renderForm();
    net.__setState({ isConnected: false, isInternetReachable: false });

    await press(r, '📅');
    await confirmDialog('date', new Date(dialog('date').value));
    await cancelDialog('time');
    await flush(60);

    await press(r, 'log.save');
    await flush();
    const [item] = await getQueue();
    expect(item.payload).toMatchObject({ temperature_c: 30, weather_conditions: 'Ensoleillé' });
  });

  it('Android : date choisie puis « Annuler » à l\'étape de l\'heure → la date choisie est gardée', async () => {
    const r = await renderForm();
    const initial = new Date();
    const threeDaysAgo = new Date(initial.getTime() - 3 * 24 * 3_600_000);

    await press(r, '📅');
    await confirmDialog('date', threeDaysAgo);
    await cancelDialog('time');
    await flush(60);

    await press(r, 'log.save');
    await flush();
    const [item] = await getQueue();
    const saved = new Date(item.payload.caught_at);
    expect(saved.getDate()).toBe(threeDaysAgo.getDate());
    expect(saved.getHours()).toBe(initial.getHours());
  });

  it('RÉGRESSION Android : un nouveau rendu de l\'écran ne touche pas au dialogue ouvert (le jour en cours de choix n\'est pas effacé)', async () => {
    const r = await renderForm();
    const initial = new Date();
    const twoDaysAgo = new Date(initial.getTime() - 2 * 24 * 3_600_000);

    await press(r, '📅');
    expect(mockDialogs.opened.map((d) => d.mode)).toEqual(['date']);

    // N'importe quel nouveau rendu : position, météo, liste des leurres…
    await act(async () => { r.update(<LogCatchScreen />); });
    await flush();
    expect(mockDialogs.resets).toEqual([]);
    expect(mockDialogs.opened).toHaveLength(1);

    await confirmDialog('date', twoDaysAgo);
    expect(mockDialogs.opened.map((d) => d.mode)).toEqual(['date', 'time']);
    // L'horloge s'ouvre sur le jour choisi, à l'heure de départ
    expect(new Date(dialog('time').value).getDate()).toBe(twoDaysAgo.getDate());
    expect(new Date(dialog('time').value).getHours()).toBe(initial.getHours());

    await act(async () => { r.update(<LogCatchScreen />); });
    await flush();
    expect(mockDialogs.resets).toEqual([]);
    expect(mockDialogs.opened).toHaveLength(2);

    await confirmDialog('time', twoDaysAgo);
    await flush(60);
    await press(r, 'log.save');
    await flush();
    const [item] = await getQueue();
    expect(Math.abs(Date.parse(item.payload.caught_at) - twoDaysAgo.getTime())).toBeLessThan(60_000);
  });

  it('RÉGRESSION Android : position reçue pendant que l\'horloge est ouverte → la météo est celle de l\'heure CHOISIE', async () => {
    mockAuth.user = { id: USER };
    mockAuth.sessionStatus = 'active';
    mockLocation.position = null;
    const r = await renderForm();
    const threeHoursAgo = new Date(Date.now() - 3 * 3_600_000);

    // Le pêcheur ouvre le sélecteur AVANT que le GPS ait répondu
    await press(r, '📅');
    await confirmDialog('date', threeHoursAgo);
    expect(mockDialogs.shown.time).not.toBeNull();

    // La position arrive : l'écran se redessine, la météo de l'heure de départ est demandée
    const watch = mockLocation.watches[mockLocation.watches.length - 1];
    await act(async () => { watch.callback({ coords: { latitude: 48.4321, longitude: -71.0567, speed: 2 } }); });
    await flush(60);
    expect(mockDialogs.resets).toEqual([]);

    // OK sur l'horloge : le résultat est traité avec la position du MOMENT
    await confirmDialog('time', threeHoursAgo);
    await flush(60);
    await press(r, 'log.save');
    await flush();

    const [item] = await getQueue();
    expect(Math.abs(Date.parse(item.payload.caught_at) - threeHoursAgo.getTime())).toBeLessThan(60_000);
    expect(item.payload).toMatchObject({
      latitude: 48.4321,
      // Météo d'il y a trois heures (historique), pas celle de maintenant (30 °C)
      temperature_c: 5,
      weather_conditions: 'Pluie',
    });
  });

  it('Android : deux appuis sur le bouton de date → un seul dialogue, et le choix est quand même appliqué', async () => {
    const r = await renderForm();
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 3_600_000);

    // Le second appel ne reçoit jamais de réponse d'Android : rien ne doit en dépendre
    await press(r, '📅');
    await press(r, '📅');
    expect(mockDialogs.opened).toHaveLength(1);

    await confirmDialog('date', twoDaysAgo);
    await confirmDialog('time', twoDaysAgo);
    await flush(60);
    expect(mockDialogs.opened.map((d) => d.mode)).toEqual(['date', 'time']);

    await press(r, 'log.save');
    await flush();
    const [item] = await getQueue();
    expect(Math.abs(Date.parse(item.payload.caught_at) - twoDaysAgo.getTime())).toBeLessThan(60_000);
  });

  it('Android : le calendrier ne propose pas de date future, et aucun composant <DateTimePicker> n\'est monté', async () => {
    const r = await renderForm();
    const before = Date.now();
    const spy = jest.spyOn(
      jest.requireMock('@react-native-community/datetimepicker').DateTimePickerAndroid,
      'open',
    );

    await press(r, '📅');

    expect(spy).toHaveBeenCalledTimes(1);
    const args = spy.mock.calls[0][0] as { mode: string; value: Date; maximumDate?: Date };
    expect(args.mode).toBe('date');
    expect(Math.abs(args.value.getTime() - before)).toBeLessThan(5000);
    expect(Math.abs((args.maximumDate as Date).getTime() - before)).toBeLessThan(5000);
    expect(mockIosPicker.props).toBeNull();
    expect(r.root.findAll((n) => typeof n.props.onChange === 'function' && n.props.maximumDate != null)).toHaveLength(0);
    await cancelDialog('date');
  });

  it('iOS : le sélecteur intégré à l\'écran est gardé, et la météo suit le moment choisi', async () => {
    jest.requireActual('react-native').Platform.OS = 'ios';
    mockAuth.user = { id: USER };
    mockAuth.sessionStatus = 'active';
    const r = await renderForm();
    const yesterday = new Date(Date.now() - 26 * 3_600_000);

    await press(r, '📅');
    expect(mockDialogs.opened).toHaveLength(0);
    expect(mockIosPicker.props).toMatchObject({ mode: 'datetime', display: 'spinner' });
    await act(async () => { mockIosPicker.props!.onChange({ type: 'set' }, yesterday); });
    await flush(60);

    await press(r, 'log.save');
    await flush();
    const [item] = await getQueue();
    expect(Date.parse(item.payload.caught_at)).toBe(yesterday.getTime());
    expect(item.payload).toMatchObject({ temperature_c: 5, weather_conditions: 'Pluie' });
  });
});
