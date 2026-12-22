import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import { AppState } from 'react-native';

import { server } from './helpers/fakeSupabase';

jest.mock('@/lib/supabase', () => require('./helpers/fakeSupabase'));
jest.mock('@/lib/uploadMedia', () => ({
  UploadError: class UploadError extends Error {},
  uploadMediaFile: jest.fn(),
}));

import * as catchStore from '@/lib/catchStore';
import { getCatchStoreSnapshot, resetCatchStoreForTests, setCatchStoreUser } from '@/lib/catchStore';
import { enqueueCatch, getQueue } from '@/lib/offlineQueue';
import { discardPendingCatch } from '@/lib/offlineSync';
import {
  getSyncEngineState,
  setSyncIdentity,
  startSyncEngine,
  stopSyncEngine,
  syncNow,
} from '@/lib/syncEngine';
import * as tripStorage from '@/lib/tripStorage';
import {
  endActiveTrip,
  resetTripStorageForTests,
  saveActiveTrip,
  setTripStorageUser,
  type Trip,
} from '@/lib/tripStorage';
import type { CatchPayload } from '@/lib/types';

const net = NetInfo as unknown as { __setState: (s: object) => void; __reset: () => void };
const USER = 'user-1';
const catches = () => server.rows('catches');

function payload(overrides: Partial<CatchPayload> = {}): CatchPayload {
  return {
    user_id: USER, map_id: null, trip_id: null, species: 'Doré jaune', lure: null,
    latitude: 47.5, longitude: -71.5, lake_name: null, depth_meters: null, depth_source: null,
    temperature_c: 18, wind_speed_kmh: 5, wind_direction_deg: 90, speed_kmh: null,
    weather_conditions: 'Ensoleillé', size_category: null, weight_lbs: null, length_inches: null,
    notes: null, caught_at: '2026-06-01T12:00:00.000Z', local_id: null,
    ...overrides,
  };
}

/** Laisse passer le temps simulé ET les promesses en attente. */
const advance = (ms: number) => jest.advanceTimersByTimeAsync(ms);

let appStateHandler: ((status: string) => void) | null = null;

/** L'app passe au premier plan ou le quitte, comme le rapporte React Native. */
function setAppState(status: 'active' | 'background'): void {
  (AppState as { currentState: string }).currentState = status;
  appStateHandler?.(status);
}

beforeEach(async () => {
  jest.useFakeTimers();
  await AsyncStorage.clear();
  server.reset();
  net.__reset();
  resetCatchStoreForTests();
  resetTripStorageForTests();
  await setCatchStoreUser(USER);
  appStateHandler = null;
  (AppState as { currentState: string }).currentState = 'active';
  jest.spyOn(AppState, 'addEventListener').mockImplementation(((_type: string, handler: (s: string) => void) => {
    appStateHandler = handler;
    return { remove: jest.fn() };
  }) as never);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  // les voyages n'ont rien à pousser dans ces tests
  await AsyncStorage.setItem('@pechelog_trips_dirty', '0');
});

afterEach(async () => {
  stopSyncEngine();
  setSyncIdentity(null, null);
  await advance(1000);
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('moteur de synchronisation : déclencheurs', () => {
  it('au démarrage, envoie ce qui attendait d\'une session précédente', async () => {
    await enqueueCatch({ payload: payload() });
    setSyncIdentity(USER, USER);
    startSyncEngine();

    await advance(1000);

    expect(catches()).toHaveLength(1);
    expect(await getQueue()).toEqual([]);
  });

  it('une prise enregistrée en ligne part toute seule vers le serveur', async () => {
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await advance(1000);

    await enqueueCatch({ payload: payload() });
    await advance(1000);

    expect(catches()).toHaveLength(1);
    expect(getCatchStoreSnapshot().pendingCount).toBe(0);
  });

  it('RÉGRESSION : au retour du réseau, la synchronisation part même si l\'OS n\'a pas encore validé l\'accès internet', async () => {
    // Séquence réelle sur Android : (1) aucun réseau ; (2) réseau présent,
    // internet « non validé » ; (3) quelques secondes plus tard, validé.
    // L'ancienne version tentait à l'étape 2, abandonnait, et ne réessayait
    // JAMAIS : les prises restaient dans le téléphone.
    net.__setState({ isConnected: false, isInternetReachable: false });
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await enqueueCatch({ payload: payload({ notes: 'saisie hors-ligne' }) });
    await advance(2000);
    expect(catches()).toHaveLength(0);
    expect(await getQueue()).toHaveLength(1);

    net.__setState({ isConnected: true, isInternetReachable: false }); // étape 2
    await advance(1000);

    expect(catches()).toHaveLength(1);
    expect(await getQueue()).toEqual([]);
  });

  it('relance aussi quand l\'accès internet est validé après coup', async () => {
    net.__setState({ isConnected: true, isInternetReachable: false });
    server.online = false; // le réseau est là mais rien ne passe encore
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await enqueueCatch({ payload: payload() });
    await advance(1000);
    expect(catches()).toHaveLength(0);

    server.online = true;
    net.__setState({ isConnected: true, isInternetReachable: true }); // validé
    await advance(1000);

    expect(catches()).toHaveLength(1);
  });

  it('réessaie tout seul, sans aucun événement réseau, tant qu\'il reste des prises', async () => {
    server.online = false; // « connecté », mais le serveur ne répond pas
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await enqueueCatch({ payload: payload() });
    await advance(2000);
    expect(catches()).toHaveLength(0);
    expect(await getQueue()).toHaveLength(1);

    server.online = true; // le signal revient, sans que l'OS ne prévienne
    await advance(16_000); // 1er réessai automatique à 15 s

    expect(catches()).toHaveLength(1);
    expect(await getQueue()).toEqual([]);
  });

  it('RÉGRESSION : réessaie aussi après une erreur LOCALE (stockage) pendant un passage', async () => {
    server.online = false;
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await enqueueCatch({ payload: payload() });
    // L'écriture de l'échec dans la file échoue une fois (stockage saturé)
    jest.spyOn(AsyncStorage, 'setItem').mockRejectedValueOnce(new Error('disk full'));
    await advance(2000);
    expect(getSyncEngineState().lastResult).toMatchObject({ status: 'interrupted', remaining: 1 });

    // Avant : « 0 restant » était rapporté, donc aucun réessai n'était programmé
    server.online = true;
    await advance(16_000);

    expect(catches()).toHaveLength(1);
    expect(await getQueue()).toEqual([]);
  });

  it('espace les réessais (15 s, 30 s, 1 min…) au lieu de marteler le serveur', async () => {
    server.online = false;
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await enqueueCatch({ payload: payload() });
    await advance(1000);
    const afterFirst = server.count('catches', 'insert');
    expect(afterFirst).toBe(1);

    await advance(15_500); // +15 s → 2e tentative
    expect(server.count('catches', 'insert')).toBe(2);
    await advance(15_500); // +15 s : trop tôt (prochain essai à +30 s)
    expect(server.count('catches', 'insert')).toBe(2);
    await advance(15_500);
    expect(server.count('catches', 'insert')).toBe(3);
  });

  it('synchronise au retour de l\'app au premier plan', async () => {
    server.online = false;
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await enqueueCatch({ payload: payload() });
    await advance(1000);
    expect(catches()).toHaveLength(0);

    server.online = true;
    expect(appStateHandler).not.toBeNull();
    appStateHandler?.('active');
    await advance(1000);

    expect(catches()).toHaveLength(1);
  });

  it('une prise saisie pendant un envoi déclenche un nouveau passage', async () => {
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await advance(1000);
    server.latencyMs = 300;

    await enqueueCatch({ payload: payload({ notes: 'A' }) });
    await advance(500); // l'envoi de A est en cours
    await enqueueCatch({ payload: payload({ notes: 'B' }) });
    await advance(3000);

    expect(catches()).toHaveLength(2);
    expect(await getQueue()).toEqual([]);
  });
});

describe('moteur de synchronisation : suppression d\'une prise en attente', () => {
  it('RÉGRESSION : la suppression est répercutée sur le serveur sans attendre un autre déclencheur', async () => {
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await advance(1000);
    // Prise en attente dont l'envoi a abouti sans que l'app le sache
    net.__setState({ isConnected: false, isInternetReachable: false });
    const item = await enqueueCatch({ payload: payload() });
    await advance(1000);
    catches().push({ ...item.payload });
    net.__setState({ isConnected: true, isInternetReachable: true });
    server.online = false; // le réseau revient, mais rien ne passe encore
    await advance(1000);
    server.online = true;
    const passesBefore = server.count('catches', 'insert');

    await discardPendingCatch(item.id, USER); // depuis l'écran de détail : aucun appel au moteur
    await advance(1000);

    expect(server.count('catches', 'delete')).toBe(1);
    expect(catches()).toHaveLength(0);
    expect(server.count('catches', 'insert')).toBe(passesBefore); // rien n'a été renvoyé
  });
});

describe('moteur de synchronisation : travail secondaire (météo, suppressions)', () => {
  const noWeather = { temperature_c: null, wind_speed_kmh: null, wind_direction_deg: null, weather_conditions: null };
  const openMeteo = {
    hourly: {
      time: ['2026-06-01T11:00', '2026-06-01T12:00', '2026-06-01T13:00'],
      temperature_2m: [15, 17.5, 19],
      windspeed_10m: [5, 12, 9],
      winddirection_10m: [90, 180, 200],
      weathercode: [0, 3, 61],
    },
  };
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; });

  it('RÉGRESSION : la météo qui n\'a pas pu être complétée est redemandée toute seule, file vide', async () => {
    // Avant : la prise partie, plus rien dans la file → aucun réessai programmé.
    // La météo n'était retentée qu'au prochain événement (réseau, premier plan…).
    global.fetch = jest.fn(() => Promise.reject(new Error('Network request failed'))) as unknown as typeof fetch;
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await enqueueCatch({ payload: payload(noWeather) });
    await advance(2000);
    expect(catches()).toHaveLength(1);
    expect(await getQueue()).toEqual([]);
    expect(getSyncEngineState().lastResult).toMatchObject({ remaining: 0, weatherLeft: 1 });

    global.fetch = jest.fn(async () => ({ ok: true, json: async () => openMeteo })) as unknown as typeof fetch;
    await advance(16_000); // 1er réessai automatique à 15 s

    expect(catches()[0]).toMatchObject({ temperature_c: 17.5, weather_conditions: 'Nuageux' });
    expect(getSyncEngineState().lastResult).toMatchObject({ weatherLeft: 0 });
  });

  it('RÉGRESSION : une suppression qui n\'a pas pu être répercutée est rejouée toute seule', async () => {
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await advance(1000);
    net.__setState({ isConnected: false, isInternetReachable: false });
    const item = await enqueueCatch({ payload: payload() });
    await advance(1000);
    catches().push({ ...item.payload }); // la ligne est en fait sur le serveur
    net.__setState({ isConnected: true, isInternetReachable: true });
    server.online = false;
    await advance(1000);

    await discardPendingCatch(item.id, USER);
    await advance(1000); // la suppression distante échoue (réseau)
    expect(catches()).toHaveLength(1);
    expect(getSyncEngineState().lastResult).toMatchObject({ remaining: 0, deletionsLeft: 1 });

    server.online = true; // le signal revient, sans que l'OS ne prévienne
    await advance(16_000);

    expect(catches()).toHaveLength(0);
    expect(getSyncEngineState().lastResult).toMatchObject({ deletionsLeft: 0 });
  });

  it('un réessai qui n\'a rien envoyé ne retélécharge pas la liste des prises', async () => {
    // Service météo en panne : six réessais en un quart d'heure pour une seule
    // demande en retard. Chacun relisait toute la liste des prises sur le serveur.
    global.fetch = jest.fn(() => Promise.reject(new Error('Network request failed'))) as unknown as typeof fetch;
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await enqueueCatch({ payload: payload(noWeather) });
    await advance(2000);
    expect(getSyncEngineState().lastResult).toMatchObject({ remaining: 0, weatherLeft: 1 });
    const readsBefore = server.count('catches', 'select');

    await advance(20 * 60_000); // toute la séquence de réessais

    expect((global.fetch as jest.Mock).mock.calls.length).toBeGreaterThan(3); // les réessais ont bien eu lieu
    expect(server.count('catches', 'select')).toBe(readsBefore);
  });

  it('un réessai qui ENVOIE une prise relit la liste, comme avant', async () => {
    setSyncIdentity(USER, USER);
    startSyncEngine();
    server.online = false;
    await enqueueCatch({ payload: payload() });
    await advance(2000);
    expect(catches()).toHaveLength(0);
    const readsBefore = server.count('catches', 'select');

    server.online = true;
    await advance(40_000); // réessai à 15 s (et lecture espacée de 20 s au plus)

    expect(catches()).toHaveLength(1);
    expect(server.count('catches', 'select')).toBeGreaterThan(readsBefore);
  });

  it('pour du travail secondaire seul, les réessais s\'arrêtent après la séquence complète (dernier palier deux fois)', async () => {
    const fetchMock = jest.fn(() => Promise.reject(new Error('Network request failed')));
    global.fetch = fetchMock as unknown as typeof fetch;
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await enqueueCatch({ payload: payload(noWeather) });
    await advance(2000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 15 s + 30 s + 1 min + 2 min + 5 min = 8 min 45 s : cinq réessais…
    await advance(9 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(6);
    // … + 5 min : le dernier palier une seconde fois
    await advance(5 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(7);

    // … puis plus rien : on ne sonde pas indéfiniment un service qui ne répond pas
    await advance(2 * 60 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(7);

    // Un déclencheur extérieur (retour au premier plan) repart du premier palier
    appStateHandler?.('active');
    await advance(1000);
    expect(fetchMock).toHaveBeenCalledTimes(8);
    await advance(16_000);
    expect(fetchMock).toHaveBeenCalledTimes(9);
  });

  it('des réessais déjà épuisés pour une prise ne sont pas prolongés pour du travail secondaire', async () => {
    // Une prise refusée par le serveur n'est plus « envoyable » : s'il ne reste
    // alors que de la météo, la séquence ne repart pas de zéro toute seule.
    const fetchMock = jest.fn(() => Promise.reject(new Error('Network request failed')));
    global.fetch = fetchMock as unknown as typeof fetch;
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await enqueueCatch({ payload: payload(noWeather) });
    await advance(2000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    server.online = false;
    await enqueueCatch({ payload: payload({ notes: 'ne passe pas' }) });
    await advance(30 * 60_000); // la séquence est à son dernier palier depuis longtemps
    const before = fetchMock.mock.calls.length;

    // La prise est maintenant refusée (plus rien d'envoyable) ; la météo reste due
    server.online = true;
    server.failures.push({
      table: 'catches',
      op: 'insert',
      result: { data: null, error: { message: 'new row violates row-level security policy', code: '42501' }, status: 403 },
    });
    await advance(5 * 60_000 + 1000);
    expect(getSyncEngineState().lastResult).toMatchObject({ remaining: 1, blocked: 1, weatherLeft: 1 });
    const after = fetchMock.mock.calls.length;
    expect(after).toBeGreaterThan(before);

    await advance(60 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(after);
  });

  it('tant qu\'une prise reste à envoyer, les réessais ne s\'arrêtent jamais', async () => {
    server.online = false;
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await enqueueCatch({ payload: payload() });
    await advance(3 * 60 * 60_000); // trois heures sans réponse du serveur
    const attempts = server.count('catches', 'insert');

    server.online = true;
    await advance(5 * 60_000 + 1000); // au plus tard au prochain palier (5 min)

    expect(attempts).toBeGreaterThan(30);
    expect(catches()).toHaveLength(1);
  });
});

describe('moteur de synchronisation : voyages', () => {
  const trips = () => server.rows('trips');
  const trip = (id: string): Trip => ({
    id,
    startedAt: '2026-06-01T08:00:00.000Z',
    lakes: [{ name: 'Lac Test', targetSpecies: [] }],
    companions: [],
    luresSelected: [],
  });
  const goOffline = () => net.__setState({ isConnected: false, isInternetReachable: false });
  const goOnline = () => net.__setState({ isConnected: true, isInternetReachable: true });

  it('RÉGRESSION : un voyage terminé hors-ligne part avec le réessai automatique, comme la prise', async () => {
    // Avant : les passages « réessai » et « prise ajoutée » sautaient les voyages.
    // La prise partait 15 s plus tard ; le voyage restait « en cours » sur le
    // serveur jusqu'au prochain événement (réseau, premier plan, onglet Voyage).
    await setTripStorageUser(USER);
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await saveActiveTrip(trip('t1'));
    await advance(1000);
    expect(trips()).toHaveLength(1);

    goOffline();
    await endActiveTrip();
    await enqueueCatch({ payload: payload({ trip_id: 't1' }) });
    await advance(1000);
    server.online = false; // le réseau revient, mais rien ne passe encore
    goOnline();
    await advance(1000);
    expect(catches()).toHaveLength(0);
    expect(trips()[0].ended_at).toBeNull();

    server.online = true; // le signal revient, sans que l'OS ne prévienne
    await advance(16_000); // 1er réessai automatique à 15 s

    expect(catches()).toHaveLength(1);
    expect(trips()[0].ended_at).not.toBeNull();
    expect(getSyncEngineState().lastResult).toMatchObject({ remaining: 0, tripsPending: false });
  });

  it('RÉGRESSION : un voyage démarré hors-ligne est réessayé tout seul, même avec une file vide', async () => {
    // Avant : aucun réessai n'était programmé (seule la file des prises comptait).
    await setTripStorageUser(USER);
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await advance(1000);
    goOffline();
    await saveActiveTrip(trip('t1'));
    await advance(1000);
    server.online = false;
    goOnline();
    await advance(1000);
    expect(trips()).toHaveLength(0);
    expect(getSyncEngineState().lastResult).toMatchObject({ remaining: 0, tripsPending: true });

    server.online = true;
    await advance(16_000);

    expect(trips()).toHaveLength(1);
    expect(getSyncEngineState().lastResult).toMatchObject({ tripsPending: false });
  });

  it('RÉGRESSION : un voyage démarré avec « du réseau mais rien qui passe » est renvoyé tout seul', async () => {
    // Signal faible : le téléphone se dit connecté, l'envoi fait par le stockage
    // des voyages au moment du changement échoue. Avant, rien n'était demandé au
    // moteur : le voyage attendait une nouvelle prise ou un changement de réseau.
    await setTripStorageUser(USER);
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await advance(1000);
    server.online = false; // connecté, mais le serveur ne répond pas

    await saveActiveTrip(trip('t1'));
    await advance(2000);
    expect(trips()).toHaveLength(0);
    expect(getSyncEngineState().lastResult).toMatchObject({ tripsPending: true });

    server.online = true; // le signal revient, sans aucun événement de l'OS
    await advance(16_000); // 1er réessai automatique à 15 s

    expect(trips()).toHaveLength(1);
    expect(getSyncEngineState().lastResult).toMatchObject({ tripsPending: false });
  });

  it('un voyage terminé hors-ligne ne lance aucune requête (le retour du réseau s\'en chargera)', async () => {
    await setTripStorageUser(USER);
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await saveActiveTrip(trip('t1'));
    await advance(1000);
    goOffline();
    await advance(1000);
    const requestsBefore = server.log.length;

    await endActiveTrip();
    await advance(60_000);

    expect(server.log.length).toBe(requestsBefore);
  });

  it('les prises partent AVANT les voyages ; la liste des prises est relue en dernier', async () => {
    await setTripStorageUser(USER);
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await advance(1000);
    goOffline();
    await saveActiveTrip(trip('t1'));
    await enqueueCatch({ payload: payload({ trip_id: 't1' }) });
    await advance(30_000); // au-delà du délai anti-rafale de la relecture des prises
    server.log.length = 0;

    goOnline();
    await advance(1000);

    expect(server.log.map((l) => `${l.table}.${l.op}`)).toEqual(['catches.insert', 'trips.upsert', 'catches.select']);
  });

  it('une erreur pendant l\'envoi des voyages ne fait pas perdre le résultat des prises', async () => {
    await enqueueCatch({ payload: payload() });
    setSyncIdentity(USER, USER);
    jest.spyOn(tripStorage, 'syncLocalTripsToSupabase').mockRejectedValueOnce(new Error('stockage illisible'));

    const pending = syncNow();
    await advance(100);
    const result = await pending;

    expect(catches()).toHaveLength(1);
    expect(result).toMatchObject({ status: 'done', synced: 1, remaining: 0, tripsPending: true });
  });

  it('une erreur pendant la relecture des prises ne fait pas perdre le résultat de l\'envoi', async () => {
    await enqueueCatch({ payload: payload() });
    setSyncIdentity(USER, USER);
    jest.spyOn(catchStore, 'refreshCatches').mockRejectedValueOnce(new Error('cache illisible'));

    const pending = syncNow();
    await advance(100);
    const result = await pending;

    expect(catches()).toHaveLength(1);
    expect(result).toMatchObject({ status: 'done', synced: 1, remaining: 0, error: null });
  });
});

describe('moteur de synchronisation : app en arrière-plan', () => {
  // Sur Android, les minuteurs JavaScript ne se déclenchent pas tant que l'app
  // est en arrière-plan (JavaTimerManager les suspend avec l'activité). Jest ne
  // peut pas reproduire cela : ces tests vérifient le côté JavaScript, c'est-à-
  // dire qu'AUCUN minuteur n'est nécessaire pour lancer le passage (le temps
  // simulé n'avance pas).
  const withoutTimers = () => advance(0);

  it('RÉGRESSION : un retour du réseau reçu en arrière-plan lance le passage sans attendre de minuteur', async () => {
    // Avant : l'événement armait le minuteur de regroupement (400 ms), suspendu
    // en arrière-plan → rien ne partait avant le retour au premier plan.
    net.__setState({ isConnected: false, isInternetReachable: false });
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await enqueueCatch({ payload: payload() });
    await advance(1000);
    setAppState('background'); // téléphone verrouillé, ou autre app devant
    await withoutTimers();
    expect(catches()).toHaveLength(0);

    net.__setState({ isConnected: true, isInternetReachable: true });
    await withoutTimers();

    expect(catches()).toHaveLength(1);
    expect(await getQueue()).toEqual([]);
  });

  it('RÉGRESSION : une prise enregistrée juste avant de verrouiller le téléphone part quand même', async () => {
    // La demande attendait son minuteur de regroupement quand l'app a quitté le
    // premier plan : elle est lancée à ce moment-là.
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await advance(1000);
    await enqueueCatch({ payload: payload() });
    expect(catches()).toHaveLength(0);

    setAppState('background');
    await withoutTimers();

    expect(catches()).toHaveLength(1);
  });

  it('en arrière-plan, un passage en échec ne tourne pas en boucle : le réessai attend son minuteur', async () => {
    server.online = false;
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await advance(1000);
    setAppState('background');
    await enqueueCatch({ payload: payload() });
    for (let i = 0; i < 5; i++) await withoutTimers();
    expect(server.count('catches', 'insert')).toBe(1);

    // Retour au premier plan : le passage est demandé comme avant
    server.online = true;
    setAppState('active');
    await advance(1000);
    expect(catches()).toHaveLength(1);
  });

  it('au premier plan, les demandes rapprochées restent regroupées', async () => {
    setSyncIdentity(USER, USER);
    startSyncEngine();
    await advance(1000);
    await enqueueCatch({ payload: payload({ notes: 'A' }) });
    await advance(300);
    expect(server.count('catches', 'insert')).toBe(0);
    await enqueueCatch({ payload: payload({ notes: 'B' }) });
    await advance(300); // le délai est reparti de zéro avec la seconde demande
    expect(server.count('catches', 'insert')).toBe(0);

    await advance(200);
    expect(catches()).toHaveLength(2);
  });
});

describe('moteur de synchronisation : session', () => {
  it('sans session, les prises attendent ; elles partent dès qu\'elle revient', async () => {
    // Jeton expiré pendant la sortie : utilisateur connu, session pas restaurée
    server.sessionUserId = null;
    setSyncIdentity(null, USER);
    startSyncEngine();
    await enqueueCatch({ payload: payload() });
    await advance(1000);
    expect(catches()).toHaveLength(0);
    expect(getSyncEngineState().lastResult?.status).toBe('no-session');

    server.sessionUserId = USER; // Supabase a rafraîchi le jeton
    setSyncIdentity(USER, USER);
    await advance(1000);

    expect(catches()).toHaveLength(1);
  });

  it('demande la restauration de la session dès qu\'un réseau est là', async () => {
    // L'app ne connaît pas encore la session (setSyncIdentity(null, …)) mais
    // le serveur peut la restaurer : le moteur n'attend pas un autre signal.
    setSyncIdentity(null, USER);
    startSyncEngine();
    await enqueueCatch({ payload: payload() });
    await advance(1000);
    expect(catches()).toHaveLength(1);
  });

  it('personne de connecté : aucune activité', async () => {
    server.sessionUserId = null;
    setSyncIdentity(null, null);
    startSyncEngine();
    await advance(60_000);
    expect(server.log).toEqual([]);
  });
});

describe('moteur de synchronisation : bouton « Synchroniser maintenant »', () => {
  it('rapporte « hors-ligne » sans rien toucher', async () => {
    await enqueueCatch({ payload: payload() });
    net.__setState({ isConnected: false, isInternetReachable: false });
    setSyncIdentity(USER, USER);

    const pending = syncNow();
    await advance(100);
    const result = await pending;

    expect(result).toMatchObject({ status: 'offline', synced: 0, remaining: 1 });
    expect(await getQueue()).toHaveLength(1);
  });

  it('rapporte le résultat réel d\'un envoi réussi', async () => {
    await enqueueCatch({ payload: payload() });
    await enqueueCatch({ payload: payload() });
    setSyncIdentity(USER, USER);

    const pending = syncNow();
    await advance(100);
    const result = await pending;

    expect(result).toMatchObject({ status: 'done', synced: 2, remaining: 0, blocked: 0 });
    expect(getSyncEngineState().running).toBe(false);
  });

  it('rapporte un envoi incomplet quand le serveur ne répond pas', async () => {
    await enqueueCatch({ payload: payload() });
    server.online = false;
    setSyncIdentity(USER, USER);

    const pending = syncNow();
    await advance(100);
    const result = await pending;

    // L'écran Réglages affiche alors « Envoi incomplet … nouvel essai automatique »
    expect(result).toMatchObject({ status: 'interrupted', synced: 0, remaining: 1, blocked: 0 });
    expect(await getQueue()).toHaveLength(1);
  });
});
