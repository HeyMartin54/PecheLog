// Écran de carte NATIF (app/(tabs)/map.tsx) — jamais exécuté par le scénario
// navigateur, qui utilise map.web.tsx. Le composant de carte Google
// (react-native-maps) est simulé : on vérifie ce que l'écran lui demande
// d'afficher et comment il pilote la caméra.

import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import React from 'react';
import { ActivityIndicator, PixelRatio, StyleSheet, Text } from 'react-native';
import { Alert } from 'react-native';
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

// Retour sur l'onglet : useFocusEffect rejoue ses effets (comme React Navigation)
const mockFocusCallbacks = new Set<() => void>();
jest.mock('@react-navigation/native', () => {
  const ReactActual = require('react');
  return {
    useIsFocused: () => true,
    useFocusEffect: (callback: () => void | (() => void)) => {
      ReactActual.useEffect(() => {
        let cleanup = callback();
        const refocus = () => {
          if (typeof cleanup === 'function') cleanup();
          cleanup = callback();
        };
        mockFocusCallbacks.add(refocus);
        return () => {
          mockFocusCallbacks.delete(refocus);
          if (typeof cleanup === 'function') cleanup();
        };
      }, [callback]);
    },
  };
});

const mockPush = jest.fn();
jest.mock('expo-router', () => ({ useRouter: () => ({ push: mockPush, replace: jest.fn(), back: jest.fn() }) }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
// Sélecteur de date natif : on garde ses props pour simuler « OK » et « Annuler »
const mockDatePicker: { props: Record<string, any> | null } = { props: null };
// Android : le dialogue est ouvert par un appel ; on retient chaque ouverture
const mockAndroidPicker: { opened: Record<string, any>[] } = { opened: [] };
jest.mock('@react-native-community/datetimepicker', () => ({
  __esModule: true,
  default: (props: Record<string, any>) => {
    mockDatePicker.props = props;
    return null;
  },
  DateTimePickerAndroid: {
    open: (args: Record<string, any>) => { mockAndroidPicker.opened.push(args); },
  },
}));

// GPS de l'appareil
const mockLocation = {
  permission: 'granted' as 'granted' | 'denied' | 'undetermined',
  afterRequest: 'granted' as 'granted' | 'denied',
  position: { coords: { latitude: 46.8139, longitude: -71.2080 } } as null | { coords: { latitude: number; longitude: number } },
  requests: 0,
};
jest.mock('expo-location', () => ({
  Accuracy: { High: 4, Balanced: 3 },
  getForegroundPermissionsAsync: jest.fn(async () => ({ status: mockLocation.permission })),
  requestForegroundPermissionsAsync: jest.fn(async () => {
    mockLocation.requests++;
    mockLocation.permission = mockLocation.afterRequest;
    return { status: mockLocation.permission };
  }),
  getLastKnownPositionAsync: jest.fn(async () => mockLocation.position),
  getCurrentPositionAsync: jest.fn(async () => {
    if (!mockLocation.position) throw new Error('no fix');
    return mockLocation.position;
  }),
}));
// Capture des icônes de marqueurs (native) : réussit par défaut, peut échouer
const mockViewShot = { fails: false, calls: 0 };
jest.mock('react-native-view-shot', () => ({
  captureRef: jest.fn(async () => {
    mockViewShot.calls++;
    if (mockViewShot.fails) throw new Error('capture impossible');
    return `data:image/png;base64,${'A'.repeat(200)}`;
  }),
}));

// Carte Google simulée : enregistre les ordres de caméra et expose ses props
const mockMapApi = {
  animateToRegion: jest.fn(),
  getCamera: jest.fn(async () => ({ center: { latitude: 46.94, longitude: -71.39 } })),
};
const mockMapProps: { current: Record<string, any> } = { current: {} };
// Marqueurs NATIFS créés (+) et détruits (-) : « vue » = vue custom, « image » = bitmap
const mockMarkerLog: string[] = [];
jest.mock('react-native-maps', () => {
  const ReactActual = require('react');
  const { View } = require('react-native');
  const MapView = ReactActual.forwardRef((props: Record<string, any>, ref: unknown) => {
    ReactActual.useImperativeHandle(ref, () => mockMapApi);
    mockMapProps.current = props;
    ReactActual.useEffect(() => {
      props.onMapReady?.(); // la carte native signale qu'elle est prête
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return ReactActual.createElement(View, { testID: 'map-view' }, props.children);
  });
  const Marker = (props: Record<string, any>) => {
    ReactActual.useEffect(() => {
      const what = `${props.image ? 'image' : 'vue'}@${props.coordinate.latitude}`;
      mockMarkerLog.push(`+${what}`);
      return () => { mockMarkerLog.push(`-${what}`); };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return ReactActual.createElement(
      View,
      {
        testID: 'map-marker', coordinate: props.coordinate, onPress: props.onPress,
        image: props.image, anchor: props.anchor, pinColor: props.pinColor,
      },
      props.children,
    );
  };
  return { __esModule: true, default: MapView, Marker, Polygon: () => null };
});

// ─── Imports testés (après les simulations) ──────────────────────────────────

import MapScreen from '@/app/(tabs)/map';
import { markerSettings } from '@/components/MarkerIconFactory';
import { saveCatchesCache, type CachedCatch } from '@/lib/catchCache';
import { resetCatchStoreForTests } from '@/lib/catchStore';
import { enqueueCatch } from '@/lib/offlineQueue';
import { trySyncOfflineCatches } from '@/lib/offlineSync';
import type { CatchPayload } from '@/lib/types';

const net = NetInfo as unknown as { __setState: (s: object) => void; __reset: () => void };
const USER = 'user-1';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function cached(id: string, species: string, latitude: number, longitude: number, day: number): CachedCatch {
  return {
    id, species, latitude, longitude, lake_name: 'Lac Saint-Charles', lure: 'Rapala',
    weight_lbs: 3, length_inches: null, depth_meters: null, depth_source: null, size_category: 'medium',
    weather_conditions: 'Ensoleillé', temperature_c: 18, wind_speed_kmh: 10, wind_direction_deg: 180,
    speed_kmh: null, notes: null, caught_at: `2026-06-0${day}T12:00:00.000Z`, trip_id: null,
  };
}

function payload(latitude: number, longitude: number): CatchPayload {
  return {
    user_id: USER, map_id: null, trip_id: null, species: 'Brochet', lure: null, latitude, longitude,
    lake_name: null, depth_meters: null, depth_source: null, temperature_c: 18, wind_speed_kmh: 5,
    wind_direction_deg: 90, speed_kmh: null, weather_conditions: 'Ensoleillé', size_category: 'medium',
    weight_lbs: null, length_inches: null, notes: null, caught_at: new Date().toISOString(), local_id: null,
  };
}

/** Laisse s'exécuter la lecture locale et les mises à jour React. */
async function flush(ms = 30) {
  await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
}

/** Vue rapprochée sur le secteur des prises : chacune a son propre marqueur. */
async function zoomIn() {
  await act(async () => {
    mockMapProps.current.onRegionChangeComplete?.({
      latitude: 46.9431, longitude: -71.3881, latitudeDelta: 0.004, longitudeDelta: 0.004,
    });
  });
}

/** La carte rapporte la région affichée (fin d'un geste ou d'une animation). */
async function showRegion(latitude: number, longitude: number, latitudeDelta: number, longitudeDelta = latitudeDelta) {
  await act(async () => {
    mockMapProps.current.onRegionChangeComplete?.({ latitude, longitude, latitudeDelta, longitudeDelta });
  });
}

const textOf = (node: ReactTestInstance) =>
  node.findAllByType(Text).map((t) => ([] as unknown[]).concat(t.props.children).join('')).join(' | ');

/** Appuie sur le bouton (le plus précis) dont le texte contient `label`. */
async function pressText(r: ReactTestRenderer, label: string) {
  const candidates = r.root.findAll(
    (n) => typeof n.type !== 'string' && typeof n.props.onPress === 'function' && textOf(n).includes(label),
  );
  const target = candidates[candidates.length - 1];
  if (!target) throw new Error(`bouton introuvable : ${label}`);
  await act(async () => { target.props.onPress({ stopPropagation: () => undefined }); });
}

async function pressLabel(r: ReactTestRenderer, accessibilityLabel: string) {
  const target = r.root.find(
    (n) => n.props.accessibilityLabel === accessibilityLabel && typeof n.props.onPress === 'function',
  );
  await act(async () => { await target.props.onPress({ stopPropagation: () => undefined }); });
}

const markers = (r: ReactTestRenderer) => r.root.findAll((n) => n.props.testID === 'map-marker' && typeof n.type !== 'string' && n.props.coordinate != null);
const markerAt = (r: ReactTestRenderer, lat: number) =>
  markers(r).find((m) => Math.abs(m.props.coordinate.latitude - lat) < 1e-9);
const texts = (r: ReactTestRenderer) =>
  r.root.findAllByType(Text).map((t) => ([] as unknown[]).concat(t.props.children).join('')).join(' | ');

/**
 * Les vues de capture des icônes signalent leur mise en page (ce que fait
 * l'appareil, pas le moteur de rendu de test), puis on attend les captures.
 */
async function captureIcons(r: ReactTestRenderer, ms = 150) {
  const roots = r.root.findAll(
    (n) => typeof n.type === 'string' && n.props.collapsable === false && typeof n.props.onLayout === 'function',
  );
  await act(async () => { roots.forEach((v) => v.props.onLayout()); });
  await flush(ms);
}

/** Vues (hôtes) dessinées DANS un marqueur, de la racine vers les feuilles, avec leur style aplati. */
function viewsIn(marker: ReactTestInstance): Record<string, any>[] {
  return marker
    .findAll((n) => typeof n.type === 'string')
    .slice(1) // la première est le marqueur lui-même
    .map((n) => StyleSheet.flatten(n.props.style) ?? {});
}

let renderer: ReactTestRenderer | null = null;

beforeEach(async () => {
  await AsyncStorage.clear();
  server.reset();
  net.__reset();
  resetCatchStoreForTests();
  mockFocusCallbacks.clear();
  mockMapApi.animateToRegion.mockClear();
  mockPush.mockClear();
  mockDatePicker.props = null;
  mockAndroidPicker.opened.length = 0;
  mockMarkerLog.length = 0;
  Object.assign(mockViewShot, { fails: false, calls: 0 });
  Object.assign(mockLocation, {
    permission: 'granted', afterRequest: 'granted', requests: 0,
    position: { coords: { latitude: 46.8139, longitude: -71.2080 } },
  });
  Object.assign(mockAuth, { user: null, cachedUserId: USER, session: null, sessionStatus: 'restoring' });
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);

  // Données présentes sur l'appareil : 3 prises du cache + 1 prise en attente
  await saveCatchesCache(USER, [
    cached('aaaaaaaa-0000-4000-8000-000000000001', 'Doré jaune', 46.9412, -71.3871, 1),
    cached('aaaaaaaa-0000-4000-8000-000000000002', 'Brochet', 46.9437, -71.3902, 2),
    cached('aaaaaaaa-0000-4000-8000-000000000003', 'Truite mouchetée', 46.9450, -71.3860, 3),
  ]);
  await enqueueCatch({ payload: payload(46.9425, -71.3885) });
});

afterEach(async () => {
  if (renderer) await act(async () => { renderer?.unmount(); });
  renderer = null;
  jest.restoreAllMocks();
});

async function renderMap() {
  await act(async () => { renderer = TestRenderer.create(<MapScreen />); });
  await flush();
  return renderer as unknown as ReactTestRenderer;
}

describe('carte native : démarrage hors-ligne', () => {
  beforeEach(() => net.__setState({ isConnected: false, isInternetReachable: false }));

  it('affiche un marqueur par prise — cache ET prise en attente — sans aucune requête', async () => {
    const r = await renderMap();
    await zoomIn();

    expect(markers(r)).toHaveLength(4);
    expect(markerAt(r, 46.9425)).toBeDefined(); // la prise en attente
    expect(server.log).toEqual([]); // rien n'a été demandé au serveur
  });

  it('regroupe les prises proches au dézoom (un seul marqueur pour 4 prises)', async () => {
    const r = await renderMap();
    expect(markers(r)).toHaveLength(1); // vue initiale large : groupe unique
  });

  it('cadre la caméra une seule fois, sur toutes les prises', async () => {
    const r = await renderMap();
    await flush(400); // le cadrage initial attend 300 ms

    expect(mockMapApi.animateToRegion).toHaveBeenCalledTimes(1);
    const [region] = mockMapApi.animateToRegion.mock.calls[0];
    for (const lat of [46.9412, 46.9425, 46.9437, 46.9450]) {
      expect(Math.abs(lat - region.latitude)).toBeLessThanOrEqual(region.latitudeDelta / 2);
    }
    for (const lng of [-71.3871, -71.3885, -71.3902, -71.3860]) {
      expect(Math.abs(lng - region.longitude)).toBeLessThanOrEqual(region.longitudeDelta / 2);
    }
    expect(r.root.findAll((n) => n.type === ActivityIndicator)).toHaveLength(0); // aucun chargement bloqué
  });

  it('revenir sur l\'onglet ne déplace plus la caméra ; le bouton « tout voir » recadre', async () => {
    const r = await renderMap();
    await flush(400);
    expect(mockMapApi.animateToRegion).toHaveBeenCalledTimes(1);

    await act(async () => { mockFocusCallbacks.forEach((refocus) => refocus()); });
    await flush(400);
    expect(mockMapApi.animateToRegion).toHaveBeenCalledTimes(1);

    const fitAll = r.root.find((n) => n.props.accessibilityLabel === 'map.fitAll' && typeof n.props.onPress === 'function');
    await act(async () => { fitAll.props.onPress(); });
    expect(mockMapApi.animateToRegion).toHaveBeenCalledTimes(2);
  });

  it('toucher la prise en attente affiche sa fiche, marquée « en attente »', async () => {
    const r = await renderMap();
    await zoomIn();

    const pending = markerAt(r, 46.9425);
    await act(async () => { pending?.props.onPress({ stopPropagation: () => undefined }); });

    expect(texts(r)).toContain('Brochet');
    expect(texts(r)).toContain('sync.pendingBadge');
  });

  it('une prise enregistrée pendant que la carte est ouverte apparaît aussitôt', async () => {
    const r = await renderMap();
    await zoomIn();
    expect(markers(r)).toHaveLength(4);

    await act(async () => { await enqueueCatch({ payload: payload(46.9440, -71.3870) }); });
    await flush();

    expect(markers(r)).toHaveLength(5);
    expect(markerAt(r, 46.944)).toBeDefined();
  });
});

describe('carte native : retour du réseau', () => {
  it('après la synchronisation, la prise garde son marqueur et n\'est plus « en attente »', async () => {
    Object.assign(mockAuth, { user: { id: USER }, sessionStatus: 'active' });
    // En ligne, l'écran se met à jour depuis le serveur : il contient les 3 prises déjà synchronisées
    server.rows('catches').push(
      { ...cached('aaaaaaaa-0000-4000-8000-000000000001', 'Doré jaune', 46.9412, -71.3871, 1), user_id: USER },
      { ...cached('aaaaaaaa-0000-4000-8000-000000000002', 'Brochet', 46.9437, -71.3902, 2), user_id: USER },
      { ...cached('aaaaaaaa-0000-4000-8000-000000000003', 'Truite mouchetée', 46.9450, -71.3860, 3), user_id: USER },
    );
    const r = await renderMap();
    await zoomIn();
    expect(markers(r)).toHaveLength(4);

    await act(async () => { await trySyncOfflineCatches(USER); });
    await flush();

    expect(server.rows('catches')).toHaveLength(4);
    expect(markers(r)).toHaveLength(4); // ni doublon ni disparition
    const synced = markerAt(r, 46.9425);
    await act(async () => { synced?.props.onPress({ stopPropagation: () => undefined }); });
    expect(texts(r)).toContain('Brochet');
    expect(texts(r)).not.toContain('sync.pendingBadge');
  });
});

// ─── Second passage de revue : défauts de la carte ───────────────────────────

describe('carte native : ouvrir un groupe de prises', () => {
  beforeEach(async () => {
    net.__setState({ isConnected: false, isInternetReachable: false });
    await AsyncStorage.clear();
    resetCatchStoreForTests();
  });

  it('RÉGRESSION : toucher un groupe de prises proches l\'ouvre (avant : il restait groupé, sans issue)', async () => {
    // Un bon coin de pêche : 3 prises à moins de 40 m les unes des autres
    await saveCatchesCache(USER, [
      cached('bbbbbbbb-0000-4000-8000-000000000001', 'Doré jaune', 46.94120, -71.38710, 1),
      cached('bbbbbbbb-0000-4000-8000-000000000002', 'Brochet', 46.94145, -71.38720, 2),
      cached('bbbbbbbb-0000-4000-8000-000000000003', 'Doré jaune', 46.94100, -71.38690, 3),
    ]);
    const r = await renderMap();
    await flush(400);
    mockMapApi.animateToRegion.mockClear();
    expect(markers(r)).toHaveLength(1);

    await act(async () => { markers(r)[0].props.onPress({ stopPropagation: () => undefined }); });

    expect(mockMapApi.animateToRegion).toHaveBeenCalledTimes(1);
    const [requested] = mockMapApi.animateToRegion.mock.calls[0];
    // La carte fait tenir la région demandée dans un écran vertical : la hauteur déborde
    await showRegion(requested.latitude, requested.longitude, requested.longitudeDelta * 1.3, requested.longitudeDelta);

    expect(markers(r)).toHaveLength(3); // une épingle par prise : chacune peut être ouverte
  });

  it('RÉGRESSION : plusieurs prises AU MÊME ENDROIT restent toutes accessibles (avant : seule celle du dessus)', async () => {
    await saveCatchesCache(USER, [
      cached('cccccccc-0000-4000-8000-000000000001', 'Doré jaune', 46.941200, -71.387100, 1),
      cached('cccccccc-0000-4000-8000-000000000002', 'Brochet', 46.941210, -71.387105, 2),
      cached('cccccccc-0000-4000-8000-000000000003', 'Perchaude', 46.941195, -71.387095, 3),
    ]);
    const r = await renderMap();
    await showRegion(46.9412, -71.3871, 0.003);

    // Un seul marqueur, qui annonce 3 prises (au lieu de 3 épingles superposées)
    expect(markers(r)).toHaveLength(1);
    mockMapApi.animateToRegion.mockClear();
    await act(async () => { markers(r)[0].props.onPress({ stopPropagation: () => undefined }); });

    // Pas de zoom inutile : la fiche fait défiler les prises, la plus récente d'abord
    expect(mockMapApi.animateToRegion).not.toHaveBeenCalled();
    expect(texts(r)).toContain('Perchaude');
    expect(texts(r)).toContain('map.stackPosition');

    await pressLabel(r, 'map.stackNext');
    expect(texts(r)).toContain('Brochet');
    await pressLabel(r, 'map.stackNext');
    expect(texts(r)).toContain('Doré jaune');
    await pressLabel(r, 'map.stackNext'); // retour à la première
    expect(texts(r)).toContain('Perchaude');
    await pressLabel(r, 'map.stackPrev');
    expect(texts(r)).toContain('Doré jaune');

    // La fiche ouvre le détail de la prise AFFICHÉE
    await pressText(r, 'Doré jaune');
    expect(mockPush).toHaveBeenCalledWith('/catch-detail?id=cccccccc-0000-4000-8000-000000000001');
  });

  // ─── Durcissement : la carte refuse de zoomer autant que demandé ───────────
  // (zoom maximal atteint, par exemple en vue satellite loin des villes)

  /** Deux prises à ~22 m l'une de l'autre, seules sur leur lac. */
  async function twoCatchesOnOneSpot() {
    await saveCatchesCache(USER, [
      cached('eeeeeeee-0000-4000-8000-000000000001', 'Doré jaune', 46.94120, -71.38710, 1),
      cached('eeeeeeee-0000-4000-8000-000000000002', 'Brochet', 46.94100, -71.38690, 2),
    ]);
  }

  /** Le temps passe (sans attendre) : un second appui n'est plus un double appui. */
  function advanceClock() {
    const now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now + 5000);
  }

  const tapGroup = async (r: ReactTestRenderer) => {
    await act(async () => { markers(r)[0].props.onPress({ stopPropagation: () => undefined }); });
  };

  it('DURCISSEMENT : si la carte ne peut pas zoomer davantage, toucher le groupe une seconde fois fait défiler ses prises (avant : la même vue redemandée, sans fin)', async () => {
    await twoCatchesOnOneSpot();
    const r = await renderMap();
    await flush(400);
    // La carte est à son zoom maximal : la vue reste trop haute pour séparer les deux prises
    await showRegion(46.9411, -71.387, 0.0058, 0.0042);
    expect(markers(r)).toHaveLength(1);
    mockMapApi.animateToRegion.mockClear();

    await tapGroup(r);
    expect(mockMapApi.animateToRegion).toHaveBeenCalledTimes(1);
    const [requested] = mockMapApi.animateToRegion.mock.calls[0];
    expect(texts(r)).not.toContain('map.stackPosition');
    // La carte recentre mais ne zoome pas : elle rapporte la même taille de vue
    await showRegion(requested.latitude, requested.longitude, 0.0058, 0.0042);
    expect(markers(r)).toHaveLength(1);

    advanceClock();
    await tapGroup(r);

    expect(mockMapApi.animateToRegion).toHaveBeenCalledTimes(1); // pas de seconde demande identique
    expect(texts(r)).toContain('map.stackPosition');
    expect(texts(r)).toContain('Brochet'); // la plus récente d'abord
    await pressLabel(r, 'map.stackNext');
    expect(texts(r)).toContain('Doré jaune');
  });

  it('DURCISSEMENT : même si la carte ne rapporte rien après la demande (caméra déjà en place)', async () => {
    await twoCatchesOnOneSpot();
    const r = await renderMap();
    await flush(400);
    await showRegion(46.9411, -71.387, 0.0058, 0.0042);
    mockMapApi.animateToRegion.mockClear();

    await tapGroup(r);
    advanceClock();
    await tapGroup(r);

    expect(mockMapApi.animateToRegion).toHaveBeenCalledTimes(1);
    expect(texts(r)).toContain('map.stackPosition');
  });

  it('un double appui rapide sur un groupe ne montre pas la fiche : la caméra est encore en route', async () => {
    await twoCatchesOnOneSpot();
    const r = await renderMap();
    await flush(400);
    await showRegion(46.94, -71.39, 0.5, 0.4);
    mockMapApi.animateToRegion.mockClear();

    await tapGroup(r);
    await tapGroup(r);

    expect(mockMapApi.animateToRegion).toHaveBeenCalledTimes(2);
    expect(texts(r)).not.toContain('map.stackPosition');
  });

  it('une série d\'appuis rapprochés, même longue, ne montre pas la fiche : le délai repart du dernier appui', async () => {
    // Avant : le délai était compté depuis le PREMIER appui. Quatre appuis à
    // 0,4 s d'intervalle (téléphone lent à réagir) affichaient la fiche alors
    // que le groupe était en train de s'ouvrir.
    await twoCatchesOnOneSpot();
    const r = await renderMap();
    await flush(400);
    await showRegion(46.94, -71.39, 0.5, 0.4);
    mockMapApi.animateToRegion.mockClear();
    const realNow = Date.now;
    let clock = realNow();
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => clock);

    for (let tap = 0; tap < 4; tap++) {
      await tapGroup(r);
      clock += 400;
    }
    nowSpy.mockRestore();

    expect(mockMapApi.animateToRegion).toHaveBeenCalledTimes(4);
    expect(texts(r)).not.toContain('map.stackPosition');
  });

  it('un groupe qui s\'est ouvert, puis reformé en reculant, zoome de nouveau quand on le touche', async () => {
    await twoCatchesOnOneSpot();
    const r = await renderMap();
    await flush(400);
    await showRegion(46.94, -71.39, 0.5, 0.4);
    mockMapApi.animateToRegion.mockClear();

    await tapGroup(r);
    const [requested] = mockMapApi.animateToRegion.mock.calls[0];
    // La carte arrive : vue rapprochée, une épingle par prise
    await showRegion(requested.latitude, requested.longitude, requested.longitudeDelta * 1.3, requested.longitudeDelta);
    expect(markers(r)).toHaveLength(2);

    // Le pêcheur recule : le groupe se reforme ; il le touche de nouveau
    await showRegion(46.94, -71.39, 0.5, 0.4);
    expect(markers(r)).toHaveLength(1);
    advanceClock();
    await tapGroup(r);

    expect(mockMapApi.animateToRegion).toHaveBeenCalledTimes(2);
    expect(texts(r)).not.toContain('map.stackPosition');
  });

  it('après la fiche d\'un groupe impossible à ouvrir, reculer puis toucher le groupe zoome de nouveau', async () => {
    await twoCatchesOnOneSpot();
    const r = await renderMap();
    await flush(400);
    await showRegion(46.9411, -71.387, 0.0058, 0.0042);
    mockMapApi.animateToRegion.mockClear();
    await tapGroup(r);
    advanceClock();
    await tapGroup(r);
    expect(texts(r)).toContain('map.stackPosition');
    expect(mockMapApi.animateToRegion).toHaveBeenCalledTimes(1);

    // Vue d'ensemble : le même groupe, vu de loin
    await showRegion(46.94, -71.39, 0.5, 0.4);
    expect(markers(r)).toHaveLength(1);
    await tapGroup(r);

    expect(mockMapApi.animateToRegion).toHaveBeenCalledTimes(2);
    expect(texts(r)).not.toContain('map.stackPosition');
  });
});

describe('carte native : seuls les marqueurs utiles sont montés', () => {
  beforeEach(async () => {
    net.__setState({ isConnected: false, isInternetReachable: false });
    await AsyncStorage.clear();
    resetCatchStoreForTests();
    // 40 prises au lac Saint-Charles, 40 au lac Saint-Jean (≈ 200 km plus au nord)
    const list: CachedCatch[] = [];
    for (let i = 0; i < 40; i++) {
      list.push(cached(`dddddddd-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`, 'Doré jaune', 46.94 + i * 0.0004, -71.39, 1));
      list.push(cached(`dddddddd-0000-4000-8000-0000000002${String(i).padStart(2, '0')}`, 'Brochet', 48.60 + i * 0.0004, -72.05, 2));
    }
    await saveCatchesCache(USER, list);
  });

  it('en vue rapprochée, les prises d\'un autre lac ne sont pas dessinées', async () => {
    const r = await renderMap();
    // Avant que la carte ait rapporté une région : rien n'est écarté
    expect(markers(r).length).toBeGreaterThan(0);

    await showRegion(46.944, -71.39, 0.004);

    const shown = markers(r);
    expect(shown.length).toBeGreaterThan(5);
    expect(shown.length).toBeLessThanOrEqual(40);
    for (const marker of shown) expect(marker.props.coordinate.latitude).toBeLessThan(47);
  });

  it('se déplacer vers l\'autre lac y fait apparaître ses prises', async () => {
    const r = await renderMap();
    await showRegion(46.944, -71.39, 0.004);
    await showRegion(48.604, -72.05, 0.004);

    const shown = markers(r);
    expect(shown.length).toBeGreaterThan(5);
    for (const marker of shown) expect(marker.props.coordinate.latitude).toBeGreaterThan(48);
  });

  it('« tout voir » : les prises de la destination sont montées pendant le trajet', async () => {
    const r = await renderMap();
    await showRegion(46.944, -71.39, 0.004);
    expect(markers(r).every((mk) => mk.props.coordinate.latitude < 47)).toBe(true);

    await pressLabel(r, 'map.fitAll'); // la caméra part ; la carte n'a encore rien rapporté

    // Vue d'ensemble demandée : les deux lacs sont représentés (en groupes)
    const lats = markers(r).map((mk) => mk.props.coordinate.latitude);
    expect(lats.some((lat) => lat > 48)).toBe(true);
    expect(lats.some((lat) => lat < 47)).toBe(true);
  });

  it('une région inutilisable rapportée par la carte ne fait disparaître aucun marqueur', async () => {
    const r = await renderMap();
    const before = markers(r).length;
    await showRegion(0, 0, 0, 0);
    expect(markers(r).length).toBeGreaterThanOrEqual(before);
  });

  it('glisser la carte sans changer de zoom ne recrée pas les groupes', async () => {
    const r = await renderMap();
    await showRegion(47.7, -71.7, 4, 4);
    const before = markers(r).map((mk) => `${mk.props.coordinate.latitude},${mk.props.coordinate.longitude}`);
    await showRegion(47.9, -71.6, 4.03, 4); // même zoom, vue déplacée
    const after = markers(r).map((mk) => `${mk.props.coordinate.latitude},${mk.props.coordinate.longitude}`);
    expect(after).toEqual(before);
  });
});

describe('carte native : filtre de dates', () => {
  beforeEach(() => net.__setState({ isConnected: false, isInternetReachable: false }));

  async function openPicker(r: ReactTestRenderer, which: 'map.from' | 'map.to') {
    await pressText(r, 'map.dates');
    await pressText(r, which);
    expect(mockDatePicker.props).not.toBeNull();
  }

  it('RÉGRESSION : ANNULER le sélecteur de date n\'applique aucun filtre (avant : toutes les prises disparaissaient)', async () => {
    const r = await renderMap();
    await zoomIn();
    expect(markers(r)).toHaveLength(4);

    await openPicker(r, 'map.from');
    // Android : à l'annulation, le sélecteur renvoie la date qu'on lui avait fournie (maintenant)
    await act(async () => { mockDatePicker.props?.onChange({ type: 'dismissed' }, mockDatePicker.props?.value); });

    expect(markers(r)).toHaveLength(4);
    expect(texts(r)).not.toContain('map.result');
  });

  it('« du » commence au début de la journée choisie, pas à l\'heure où on la choisit', async () => {
    const r = await renderMap();
    await zoomIn();

    await openPicker(r, 'map.from');
    // On choisit le 2 juin… à 23 h 30 (le sélecteur garde l'heure courante)
    await act(async () => { mockDatePicker.props?.onChange({ type: 'set' }, new Date(2026, 5, 2, 23, 30)); });

    // Restent : la prise du 2 juin (midi UTC), celle du 3 juin et la prise en attente (aujourd'hui)
    expect(markers(r)).toHaveLength(3);
    expect(markerAt(r, 46.9412)).toBeUndefined(); // 1er juin : écartée
    expect(markerAt(r, 46.9437)).toBeDefined(); // 2 juin : gardée
  });

  it('« au » inclut toute la journée choisie', async () => {
    const r = await renderMap();
    await zoomIn();

    await openPicker(r, 'map.to');
    await act(async () => { mockDatePicker.props?.onChange({ type: 'set' }, new Date(2026, 5, 2, 0, 5)); });

    expect(markers(r)).toHaveLength(2); // 1er et 2 juin
    expect(markerAt(r, 46.9437)).toBeDefined();
    expect(markerAt(r, 46.9450)).toBeUndefined(); // 3 juin
  });

  // Android : le composant <DateTimePicker> rouvrait le dialogue à chaque rendu
  // de l'écran, et le dialogue déjà affiché revenait à sa date de départ. Le
  // dialogue natif ne peut pas être exécuté ici : on vérifie qu'il est ouvert
  // par UN appel, et que rien ne lui est renvoyé ensuite.
  describe('Android', () => {
    const RNPlatform = jest.requireActual('react-native').Platform as { OS: string };
    beforeEach(() => { RNPlatform.OS = 'android'; });
    afterEach(() => { RNPlatform.OS = 'ios'; });

    it('RÉGRESSION : le calendrier est ouvert UNE fois, par un appel ; un nouveau rendu de l\'écran ne le touche plus (avant : le jour touché était effacé)', async () => {
      const r = await renderMap();
      await zoomIn();
      await pressText(r, 'map.dates');
      await pressText(r, 'map.from');

      expect(mockAndroidPicker.opened).toHaveLength(1);
      expect(mockAndroidPicker.opened[0].mode).toBe('date');
      expect(mockDatePicker.props).toBeNull(); // le composant n'est plus rendu sur Android

      // Pendant que le calendrier est ouvert, l'écran est redessiné (nouvelle prise, synchronisation…)
      await act(async () => { await enqueueCatch({ payload: payload(46.9440, -71.3870) }); });
      await flush();
      expect(markers(r)).toHaveLength(5);
      expect(mockAndroidPicker.opened).toHaveLength(1);
      expect(mockDatePicker.props).toBeNull();

      // OK sur le 2 juin (le dialogue garde l'heure courante) : filtre depuis le début de cette journée
      await act(async () => { mockAndroidPicker.opened[0].onChange({ type: 'set' }, new Date(2026, 5, 2, 23, 30)); });
      expect(markerAt(r, 46.9412)).toBeUndefined(); // 1er juin : écartée
      expect(markerAt(r, 46.9437)).toBeDefined(); // 2 juin : gardée
      expect(markers(r)).toHaveLength(4);
    });

    it('ANNULER ne change rien (Android rappelle pourtant avec la date de départ)', async () => {
      const r = await renderMap();
      await zoomIn();
      await pressText(r, 'map.dates');
      await pressText(r, 'map.from');

      const [opened] = mockAndroidPicker.opened;
      await act(async () => { opened.onChange({ type: 'dismissed' }, opened.value); });

      expect(markers(r)).toHaveLength(4);
      expect(texts(r)).not.toContain('map.result');
    });

    it('« au » : le calendrier s\'ouvre sur la date déjà choisie, et la journée entière est incluse', async () => {
      const r = await renderMap();
      await zoomIn();
      await pressText(r, 'map.dates');
      await pressText(r, 'map.to');
      await act(async () => { mockAndroidPicker.opened[0].onChange({ type: 'set' }, new Date(2026, 5, 2, 0, 5)); });

      expect(markers(r)).toHaveLength(2); // 1er et 2 juin
      expect(markerAt(r, 46.9450)).toBeUndefined(); // 3 juin

      await pressText(r, 'map.to');
      expect(mockAndroidPicker.opened).toHaveLength(2);
      expect(mockAndroidPicker.opened[1].value).toEqual(new Date(2026, 5, 2, 0, 0));
    });
  });
});

describe('carte native : ma position', () => {
  beforeEach(() => net.__setState({ isConnected: false, isInternetReachable: false }));

  it('centre la carte sur la position GPS, sans réseau', async () => {
    const r = await renderMap();
    await flush(400);
    mockMapApi.animateToRegion.mockClear();

    await pressLabel(r, 'map.locateMe');
    await flush();

    expect(mockMapApi.animateToRegion).toHaveBeenCalledTimes(1);
    const [region] = mockMapApi.animateToRegion.mock.calls[0];
    expect(region.latitude).toBeCloseTo(46.8139);
    expect(region.longitude).toBeCloseTo(-71.2080);
    expect(server.log).toEqual([]);
    // Le point bleu est demandé à la carte puisque la permission est accordée
    expect(mockMapProps.current.showsUserLocation).toBe(true);
  });

  it('RÉGRESSION : en vue rapprochée, le zoom est gardé tel quel (avant : la carte reculait à chaque appui)', async () => {
    const r = await renderMap();
    await flush(400);
    // Téléphone tenu à la verticale : la vue est plus haute que large (en degrés)
    await showRegion(46.9431, -71.3881, 0.004, 0.0029);
    mockMapApi.animateToRegion.mockClear();

    await pressLabel(r, 'map.locateMe');
    await flush();

    expect(mockMapApi.animateToRegion).toHaveBeenCalledTimes(1);
    const [first] = mockMapApi.animateToRegion.mock.calls[0];
    // Seul le centre change : demander une largeur égale à la hauteur obligeait la carte à reculer
    expect(first).toEqual({ latitude: 46.8139, longitude: -71.2080, latitudeDelta: 0.004, longitudeDelta: 0.0029 });

    // La carte arrive et rapporte la vue demandée : un second appui ne recule pas non plus
    await showRegion(first.latitude, first.longitude, first.latitudeDelta, first.longitudeDelta);
    await pressLabel(r, 'map.locateMe');
    await flush();
    expect(mockMapApi.animateToRegion.mock.calls[1][0]).toEqual(first);
  });

  it('en vue large, la carte se rapproche en gardant les proportions de l\'écran', async () => {
    const r = await renderMap();
    await flush(400);
    await showRegion(47.5, -71.5, 2, 1.46);
    mockMapApi.animateToRegion.mockClear();

    await pressLabel(r, 'map.locateMe');
    await flush();

    const [region] = mockMapApi.animateToRegion.mock.calls[0];
    expect(region.latitudeDelta).toBeCloseTo(0.02, 10);
    expect(region.longitudeDelta).toBeCloseTo(0.0146, 10);
  });

  it('une région inutilisable rapportée par la carte ne donne pas une vue de taille nulle', async () => {
    const r = await renderMap();
    await flush(400);
    await showRegion(0, 0, 0, 0);
    mockMapApi.animateToRegion.mockClear();

    await pressLabel(r, 'map.locateMe');
    await flush();

    const [region] = mockMapApi.animateToRegion.mock.calls[0];
    expect(region).toMatchObject({ latitudeDelta: 0.02, longitudeDelta: 0.02 });
  });

  it('demande la permission au premier appui, puis affiche le point bleu', async () => {
    mockLocation.permission = 'undetermined';
    const r = await renderMap();
    await flush(400);
    expect(mockMapProps.current.showsUserLocation).toBe(false);
    expect(mockLocation.requests).toBe(0); // ouvrir la carte ne demande rien

    await pressLabel(r, 'map.locateMe');
    await flush();

    expect(mockLocation.requests).toBe(1);
    expect(mockMapProps.current.showsUserLocation).toBe(true);
  });

  it('permission refusée : un message, et la carte ne bouge pas', async () => {
    mockLocation.permission = 'undetermined';
    mockLocation.afterRequest = 'denied';
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const r = await renderMap();
    await flush(400);
    mockMapApi.animateToRegion.mockClear();

    await pressLabel(r, 'map.locateMe');
    await flush();

    expect(alert).toHaveBeenCalledWith('map.locationDeniedTitle', 'map.locationDeniedBody');
    expect(mockMapApi.animateToRegion).not.toHaveBeenCalled();
  });

  it('une permission accordée ailleurs (formulaire de prise) est vue au retour sur l\'onglet', async () => {
    mockLocation.permission = 'undetermined';
    await renderMap();
    await flush(50);
    expect(mockMapProps.current.showsUserLocation).toBe(false);

    mockLocation.permission = 'granted';
    await act(async () => { mockFocusCallbacks.forEach((refocus) => refocus()); });
    await flush(50);

    expect(mockMapProps.current.showsUserLocation).toBe(true);
  });
});

// ─── Revue indépendante : marqueurs dessinés par la carte Android ────────────
//
// Sur Android (nouvelle architecture), react-native-maps dessine TOUTE vue
// custom d'un marqueur dans un bitmap de 100 x 100 pixels, quelle que soit la
// taille de la vue. Le rendu natif ne peut pas être exécuté ici : on vérifie ce
// que l'écran DEMANDE à la carte (image ou vue, tailles, ancre), par plateforme.

const ANDROID_BITMAP_PX = 100;

/** L'épingle (carré tourné de 45°, pointe en bas) tient dans la boîte, pointe au milieu du bord inférieur. */
function expectPinFitsBox(views: Record<string, any>[], pixelRatio: number) {
  const [box, pin] = views;
  const side = ANDROID_BITMAP_PX / pixelRatio;
  expect(box.width).toBeCloseTo(side, 6);
  expect(box.height).toBeCloseTo(side, 6);

  expect(pin.transform).toEqual([{ rotate: '-45deg' }]);
  expect(pin.width).toBeCloseTo(pin.height, 6);
  const centerX = pin.left + pin.width / 2;
  const centerY = pin.top + pin.height / 2;
  const halfDiagonal = (pin.width * Math.SQRT2) / 2;
  // Pointe : au milieu du bord inférieur (c'est là que l'ancre 0.5, 1 la suppose)
  expect(centerX).toBeCloseTo(side / 2, 6);
  expect(centerY + halfDiagonal).toBeCloseTo(side, 6);
  // Tête ronde (rayon = demi-côté) : rien ne dépasse de la boîte
  expect(centerY - pin.width / 2).toBeGreaterThanOrEqual(0);
  expect(centerX - pin.width / 2).toBeGreaterThanOrEqual(0);
  expect(centerX + pin.width / 2).toBeLessThanOrEqual(side);
  expect(pin.width).toBeGreaterThan(side / 2); // et elle reste bien visible
}

describe('carte native Android : réglage par défaut (épingles en vue custom)', () => {
  const RNPlatform = jest.requireActual('react-native').Platform as { OS: string };

  beforeEach(() => {
    net.__setState({ isConnected: false, isInternetReachable: false });
    RNPlatform.OS = 'android';
  });
  afterEach(() => { RNPlatform.OS = 'ios'; });

  it.each([2.625, 3, 3.5, 4])(
    'RÉGRESSION : une prise seule garde son épingle en vue custom, tenue dans les 100 px ; aucune image n\'est demandée pour elle (densité %s)',
    async (pixelRatio) => {
      jest.spyOn(PixelRatio, 'get').mockReturnValue(pixelRatio);
      const r = await renderMap();
      await zoomIn();
      mockViewShot.calls = 0;
      await captureIcons(r);

      expect(mockViewShot.calls).toBe(0); // quatre prises seules : rien à capturer
      const shown = markers(r);
      expect(shown).toHaveLength(4);
      for (const marker of shown) {
        expect(marker.props.image).toBeUndefined();
        expect(marker.props.anchor).toEqual({ x: 0.5, y: 1 });
        expectPinFitsBox(viewsIn(marker), pixelRatio);
      }
      await act(async () => { markerAt(r, 46.9425)?.props.onPress({ stopPropagation: () => undefined }); });
      expect(texts(r)).toContain('Brochet');
    },
  );

  it('la pastille d\'un groupe porte la teinte de son espèce : l\'épingle par défaut de la carte, visible le temps de décoder l\'image, n\'est pas rouge', async () => {
    const r = await renderMap();
    await captureIcons(r);

    const [group] = markers(r);
    expect(group.props.image?.uri).toMatch(/^data:image\/png/);
    expect(typeof group.props.pinColor).toBe('string');
    expect(group.props.pinColor).toMatch(/^#|^rgb/);
  });
});

describe('carte native Android : épingles dessinées par une image (réglage optionnel)', () => {
  const RNPlatform = jest.requireActual('react-native').Platform as { OS: string };

  beforeEach(() => {
    net.__setState({ isConnected: false, isInternetReachable: false });
    RNPlatform.OS = 'android';
    markerSettings.androidPinsAsImages = true;
  });
  afterEach(() => {
    RNPlatform.OS = 'ios';
    markerSettings.androidPinsAsImages = false;
  });

  it('RÉGRESSION : une prise seule est dessinée par une IMAGE, ancrée à sa pointe (avant : vue custom coupée à 100 px)', async () => {
    const r = await renderMap();
    await zoomIn();
    await captureIcons(r);

    const shown = markers(r);
    expect(shown).toHaveLength(4);
    for (const marker of shown) {
      expect(marker.props.image?.uri).toMatch(/^data:image\/png/);
      expect(viewsIn(marker)).toHaveLength(0); // aucune vue custom à dessiner par la carte
      expect(marker.props.anchor.x).toBe(0.5);
      expect(marker.props.anchor.y).toBeCloseTo(46 / 48); // pointe de l'épingle de l'image
      expect(typeof marker.props.pinColor).toBe('string'); // teinte de l'épingle éphémère par défaut
    }
    // Toucher l'image ouvre toujours la fiche de la prise
    await act(async () => { markerAt(r, 46.9425)?.props.onPress({ stopPropagation: () => undefined }); });
    expect(texts(r)).toContain('Brochet');
  });

  it('le marqueur natif est RECRÉÉ quand son image arrive (une vue et une image ne se mélangent pas)', async () => {
    const r = await renderMap();
    await zoomIn();
    expect(markerAt(r, 46.9412)?.props.image).toBeUndefined(); // image pas encore prête : épingle de secours
    mockMarkerLog.length = 0;

    await captureIcons(r);

    expect(mockMarkerLog).toContain('-vue@46.9412');
    expect(mockMarkerLog).toContain('+image@46.9412');
  });

  it.each([2.625, 3, 3.5, 4])(
    'RÉGRESSION : en attendant l\'image, l\'épingle de secours tient dans les 100 px (densité %s)',
    async (pixelRatio) => {
      jest.spyOn(PixelRatio, 'get').mockReturnValue(pixelRatio);
      const r = await renderMap();
      await zoomIn();

      const shown = markers(r);
      expect(shown).toHaveLength(4);
      for (const marker of shown) {
        expect(marker.props.image).toBeUndefined();
        expect(marker.props.anchor).toEqual({ x: 0.5, y: 1 });
        expectPinFitsBox(viewsIn(marker), pixelRatio);
      }
    },
  );

  it('si la capture échoue pour de bon, chaque prise garde son épingle de secours', async () => {
    mockViewShot.fails = true;
    const r = await renderMap();
    await zoomIn();
    await captureIcons(r, 1900); // 6 tentatives espacées, puis abandon

    expect(mockViewShot.calls).toBeGreaterThanOrEqual(6);
    const shown = markers(r);
    expect(shown).toHaveLength(4);
    for (const marker of shown) {
      expect(marker.props.image).toBeUndefined();
      expectPinFitsBox(viewsIn(marker), PixelRatio.get());
    }
    // …et reste utilisable
    await act(async () => { markerAt(r, 46.9425)?.props.onPress({ stopPropagation: () => undefined }); });
    expect(texts(r)).toContain('Brochet');
  });

  it('RÉGRESSION : l\'épingle provisoire d\'un groupe tient aussi dans les 100 px, puis laisse place à la pastille', async () => {
    jest.spyOn(PixelRatio, 'get').mockReturnValue(3.5);
    const r = await renderMap();
    expect(markers(r)).toHaveLength(1); // vue large : un groupe de 4 prises
    expect(markers(r)[0].props.image).toBeUndefined();
    expectPinFitsBox(viewsIn(markers(r)[0]), 3.5);

    await captureIcons(r);

    expect(markers(r)).toHaveLength(1);
    expect(markers(r)[0].props.image?.uri).toMatch(/^data:image\/png/);
    expect(markers(r)[0].props.anchor).toEqual({ x: 0.5, y: 0.5 });
  });

  it.each([2.625, 3.5, 4])(
    'RÉGRESSION : les poignées du dessin de zone sont centrées dans les 100 px (densité %s ; avant : décalées du coin qu\'elles déplacent)',
    async (pixelRatio) => {
      jest.spyOn(PixelRatio, 'get').mockReturnValue(pixelRatio);
      const side = ANDROID_BITMAP_PX / pixelRatio;
      const r = await renderMap();

      // Dessin point par point : un sommet
      await pressText(r, 'zones.button');
      await pressText(r, 'zones.draw');
      await act(async () => {
        mockMapProps.current.onPress({ nativeEvent: { coordinate: { latitude: 46.95, longitude: -71.4 } } });
      });
      const vertex = markerAt(r, 46.95);
      expect(vertex?.props.anchor).toEqual({ x: 0.5, y: 0.5 });
      const [vertexBox, vertexHandle] = viewsIn(vertex as ReactTestInstance);
      expect(vertexBox).toMatchObject({ alignItems: 'center', justifyContent: 'center' });
      expect(vertexBox.width).toBeCloseTo(side, 6);
      expect(vertexBox.height).toBeCloseTo(side, 6);
      expect(vertexHandle.width).toBe(14);
      expect(vertexHandle.height).toBe(14);

      // Zone rapide : le centre du cercle (au centre de la vue : 46.94, -71.39)
      await pressText(r, 'zones.modeCircle');
      await flush();
      const center = markerAt(r, 46.94);
      expect(center?.props.anchor).toEqual({ x: 0.5, y: 0.5 });
      const [centerBox, centerHandle] = viewsIn(center as ReactTestInstance);
      expect(centerBox).toMatchObject({ alignItems: 'center', justifyContent: 'center' });
      expect(centerBox.width).toBeCloseTo(side, 6);
      expect(centerBox.height).toBeCloseTo(side, 6);
      // La poignée garde sa taille tant qu'elle tient dans la boîte, sinon elle la remplit
      expect(centerHandle.width).toBeCloseTo(Math.min(28, side), 6);
      expect(centerHandle.height).toBeCloseTo(centerHandle.width, 6);
      expect(centerHandle.borderRadius).toBeCloseTo(centerHandle.width / 2, 6);
    },
  );
});

describe('carte native iOS : marqueurs inchangés', () => {
  beforeEach(() => net.__setState({ isConnected: false, isInternetReachable: false }));

  it('une prise seule garde son épingle en vue custom ; seuls les groupes passent par une image', async () => {
    const r = await renderMap();
    await captureIcons(r);
    expect(markers(r)).toHaveLength(1);
    expect(markers(r)[0].props.image?.uri).toMatch(/^data:image\/png/); // le groupe
    expect(markers(r)[0].props.pinColor).toBeUndefined(); // la teinte n'est ajoutée que sur Android

    await zoomIn();
    await captureIcons(r);

    const shown = markers(r);
    expect(shown).toHaveLength(4);
    for (const marker of shown) {
      expect(marker.props.image).toBeUndefined();
      expect(marker.props.anchor).toEqual({ x: 0.5, y: 1 });
      const [container, pin] = viewsIn(marker);
      expect(container).toMatchObject({ width: 44, height: 44 });
      expect(pin).toMatchObject({ width: 26, height: 26 });
    }
    expect(mockViewShot.calls).toBe(1); // aucune image d'épingle n'est fabriquée
  });

  it('les poignées du dessin de zone gardent leur vue d\'origine', async () => {
    const r = await renderMap();
    await pressText(r, 'zones.button');
    await pressText(r, 'zones.draw');
    await act(async () => {
      mockMapProps.current.onPress({ nativeEvent: { coordinate: { latitude: 46.95, longitude: -71.4 } } });
    });
    const views = viewsIn(markerAt(r, 46.95) as ReactTestInstance);
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({ width: 14, height: 14 });
  });
});
