import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';

import { server } from './helpers/fakeSupabase';

jest.mock('@/lib/supabase', () => require('./helpers/fakeSupabase'));

import {
  deleteTripFromHistory,
  endActiveTrip,
  loadActiveTrip,
  loadTripHistory,
  addFrequentCompanions,
  loadFrequentCompanions,
  loadLastCatchSettings,
  loadPrefillTrip,
  refreshTripsFromServer,
  saveLastCatchSettings,
  resetTripStorageForTests,
  saveActiveTrip,
  savePrefillTrip,
  setTripStorageUser,
  syncLocalTripsToSupabase,
  type Trip,
} from '@/lib/tripStorage';

const net = NetInfo as unknown as { __setState: (s: object) => void; __reset: () => void };
const USER = 'user-1';
const trips = () => server.rows('trips');
const goOffline = () => net.__setState({ isConnected: false, isInternetReachable: false });
const goOnline = () => net.__setState({ isConnected: true, isInternetReachable: true });

function trip(id: string, overrides: Partial<Trip> = {}): Trip {
  return {
    id,
    startedAt: '2026-06-01T08:00:00.000Z',
    lakes: [{ name: 'Lac Test', targetSpecies: ['Doré jaune'] }],
    companions: [],
    luresSelected: [],
    ...overrides,
  };
}

beforeEach(async () => {
  await AsyncStorage.clear();
  server.reset();
  net.__reset();
  resetTripStorageForTests();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  await syncLocalTripsToSupabase(); // laisse finir un éventuel envoi en arrière-plan
  jest.restoreAllMocks();
});

describe('voyages : fonctionnement sans réseau', () => {
  it('démarrer un voyage hors-ligne est immédiat et ne contacte pas le serveur', async () => {
    goOffline();
    await saveActiveTrip(trip('t1'));
    expect((await loadActiveTrip())?.id).toBe('t1');
    await syncLocalTripsToSupabase();
    expect(server.log).toEqual([]);
  });

  it('lire le voyage actif ne fait jamais de requête (le formulaire de prise en dépend)', async () => {
    await saveActiveTrip(trip('t1'));
    await syncLocalTripsToSupabase();
    server.log.length = 0;
    await loadActiveTrip();
    await loadTripHistory();
    expect(server.log).toEqual([]);
  });

  it('un voyage créé hors-ligne est envoyé au retour du réseau', async () => {
    goOffline();
    await saveActiveTrip(trip('t1'));
    await syncLocalTripsToSupabase();
    expect(trips()).toHaveLength(0);

    goOnline();
    expect(await syncLocalTripsToSupabase()).toBe(true);
    expect(trips()).toHaveLength(1);
    expect(trips()[0]).toMatchObject({ id: 't1', user_id: USER, ended_at: null });
  });

  it('une fois à jour, plus aucune requête d\'envoi', async () => {
    await saveActiveTrip(trip('t1'));
    await syncLocalTripsToSupabase();
    const before = server.log.length;
    await syncLocalTripsToSupabase();
    await syncLocalTripsToSupabase();
    expect(server.log.length).toBe(before);
  });
});

describe('voyages : réconciliation avec le serveur', () => {
  it('régression : un voyage terminé hors-ligne ne « ressuscite » pas', async () => {
    await saveActiveTrip(trip('t1'));
    await syncLocalTripsToSupabase();
    expect(trips()[0].ended_at).toBeNull();

    goOffline();
    await endActiveTrip();
    expect(await loadActiveTrip()).toBeNull();
    expect((await loadTripHistory())[0].endedAt).toBeDefined();

    goOnline();
    // Le serveur croit encore le voyage actif : la réconciliation doit d'abord
    // pousser la fin du voyage, pas rétablir l'état du serveur.
    const result = await refreshTripsFromServer();

    expect(result?.active).toBeNull();
    expect(result?.history.map((t) => t.id)).toEqual(['t1']);
    expect(trips()[0].ended_at).not.toBeNull();
    expect(await loadActiveTrip()).toBeNull();
  });

  it('une suppression hors-ligne est rejouée et le voyage ne revient pas', async () => {
    await saveActiveTrip(trip('t1'));
    await endActiveTrip();
    await syncLocalTripsToSupabase();
    expect(trips()).toHaveLength(1);

    goOffline();
    await deleteTripFromHistory('t1');
    expect(await loadTripHistory()).toEqual([]);

    goOnline();
    const result = await refreshTripsFromServer();
    expect(trips()).toHaveLength(0);
    expect(result?.history).toEqual([]);
  });

  it('récupère un voyage démarré sur un autre appareil', async () => {
    trips().push({
      id: 'autre-appareil', user_id: USER, started_at: '2026-06-02T08:00:00.000Z', ended_at: null,
      lakes: [], companions: ['Paul'], lures_selected: [], notes: null,
    });
    await AsyncStorage.setItem('@pechelog_trips_dirty', '0');

    const result = await refreshTripsFromServer();

    expect(result?.active?.id).toBe('autre-appareil');
    expect((await loadActiveTrip())?.companions).toEqual(['Paul']);
  });

  it('serveur injoignable : null, et l\'état local reste valide', async () => {
    await saveActiveTrip(trip('t1'));
    await syncLocalTripsToSupabase();
    server.online = false;
    await AsyncStorage.setItem('@pechelog_trips_dirty', '1');

    expect(await refreshTripsFromServer()).toBeNull();
    expect((await loadActiveTrip())?.id).toBe('t1');
  });

  it('installation existante : un voyage terminé ailleurs n\'est pas ré-ouvert', async () => {
    // État laissé par une ancienne version : voyage actif local, pas d'indicateur
    await AsyncStorage.setItem('@pechelog_active_trip', JSON.stringify(trip('t1')));
    // …alors que le serveur sait qu'il a été terminé sur un autre appareil
    trips().push({
      id: 't1', user_id: USER, started_at: '2026-06-01T08:00:00.000Z', ended_at: '2026-06-01T18:00:00.000Z',
      lakes: [], companions: [], lures_selected: [], notes: null,
    });

    const result = await refreshTripsFromServer();

    expect(trips()[0].ended_at).toBe('2026-06-01T18:00:00.000Z'); // pas écrasé
    expect(result?.active).toBeNull();
    expect(await loadActiveTrip()).toBeNull();
  });

  it('une modification faite pendant l\'envoi est poussée aussi', async () => {
    await saveActiveTrip(trip('t1', { notes: 'v1' }));
    let edited = false;
    server.onRequest = async (table, op) => {
      if (table === 'trips' && op === 'upsert' && !edited) {
        edited = true;
        await AsyncStorage.setItem('@pechelog_active_trip', JSON.stringify(trip('t1', { notes: 'v2' })));
      }
    };
    expect(await syncLocalTripsToSupabase()).toBe(true);
    expect(trips()[0].notes).toBe('v2');
  });
});

describe('voyages : un seul voyage actif', () => {
  it('RÉGRESSION : démarrer un autre voyage termine le précédent (il ne reste pas « en cours » sur le serveur)', async () => {
    await saveActiveTrip(trip('trip_1'));
    await syncLocalTripsToSupabase();
    expect(trips().find((t) => t.id === 'trip_1')?.ended_at).toBeNull();

    // « Relancer ce voyage » pendant un voyage actif : un nouveau voyage démarre
    await saveActiveTrip(trip('trip_2', { startedAt: '2026-06-03T08:00:00.000Z' }));
    await syncLocalTripsToSupabase();

    expect((await loadActiveTrip())?.id).toBe('trip_2');
    // L'ancien est dans l'historique, terminé — localement ET sur le serveur
    const history = await loadTripHistory();
    expect(history.map((t) => t.id)).toEqual(['trip_1']);
    expect(history[0].endedAt).toBeTruthy();
    expect(trips().find((t) => t.id === 'trip_1')?.ended_at).toBeTruthy();

    // … il ne revient donc pas comme voyage actif quand on termine le nouveau
    await endActiveTrip();
    const state = await refreshTripsFromServer();
    expect(state?.active).toBeNull();
    expect(state?.history.map((t) => t.id).sort()).toEqual(['trip_1', 'trip_2']);
  });

  it('modifier le voyage actif (même identifiant) ne le termine pas', async () => {
    await saveActiveTrip(trip('trip_1'));
    await saveActiveTrip(trip('trip_1', { notes: 'vent du nord' }));

    expect((await loadActiveTrip())?.notes).toBe('vent du nord');
    expect(await loadTripHistory()).toEqual([]);
  });
});

describe('voyages : un rangement par compte', () => {
  const OTHER = 'user-2';
  /** Le compte `userId` utilise l'app (identité locale + session). */
  async function signIn(userId: string) {
    server.sessionUserId = userId;
    await setTripStorageUser(userId);
  }

  it('RÉGRESSION : après un changement de compte, le second ne voit pas les voyages du premier', async () => {
    await signIn(USER);
    await saveActiveTrip(trip('trip_a_actif'));
    await syncLocalTripsToSupabase();
    await saveActiveTrip(trip('trip_a_termine', { startedAt: '2026-05-01T08:00:00.000Z' }));
    await endActiveTrip();
    await syncLocalTripsToSupabase();

    await signIn(OTHER);

    // Lecture locale : rien de l'autre compte (avant : son voyage actif et son historique)
    expect(await loadActiveTrip()).toBeNull();
    expect(await loadTripHistory()).toEqual([]);
  });

  it('RÉGRESSION : les voyages non envoyés du premier compte ne partent JAMAIS sous le nom du second', async () => {
    await signIn(USER);
    goOffline();
    await saveActiveTrip(trip('trip_a_hors_ligne'));
    expect(trips()).toHaveLength(0);

    // Changement de compte, le réseau revient
    goOnline();
    await signIn(OTHER);
    await saveActiveTrip(trip('trip_b'));
    await syncLocalTripsToSupabase();

    // Seul le voyage du second compte est sur le serveur, à son nom
    expect(trips().map((t) => [t.id, t.user_id])).toEqual([['trip_b', OTHER]]);

    // Le premier compte revient : son voyage l'attendait et part à SON nom
    await signIn(USER);
    expect((await loadActiveTrip())?.id).toBe('trip_a_hors_ligne');
    await syncLocalTripsToSupabase();
    expect(trips().find((t) => t.id === 'trip_a_hors_ligne')?.user_id).toBe(USER);
  });

  it('chaque compte retrouve son propre voyage actif en revenant sur l\'appareil', async () => {
    await signIn(USER);
    await saveActiveTrip(trip('trip_a'));
    await syncLocalTripsToSupabase();
    await signIn(OTHER);
    await saveActiveTrip(trip('trip_b'));
    await syncLocalTripsToSupabase();

    await signIn(USER);
    expect((await loadActiveTrip())?.id).toBe('trip_a');
    await signIn(OTHER);
    expect((await loadActiveTrip())?.id).toBe('trip_b');
  });

  it('session d\'un AUTRE compte que celui affiché : rien n\'est envoyé ni récupéré', async () => {
    await setTripStorageUser(USER);
    server.sessionUserId = OTHER; // état passager pendant un changement de compte
    server.rows('trips').push({
      id: 'trip_b_serveur', user_id: OTHER, started_at: '2026-06-02T08:00:00.000Z', ended_at: null,
      lakes: [], companions: [], lures_selected: [], notes: null,
    });
    await saveActiveTrip(trip('trip_a'));

    expect(await syncLocalTripsToSupabase()).toBe(false);
    expect(await refreshTripsFromServer()).toBeNull();
    expect(trips().map((t) => t.id)).toEqual(['trip_b_serveur']);
    expect((await loadActiveTrip())?.id).toBe('trip_a');
  });

  it('compagnons fréquents et derniers réglages de prise : propres au compte aussi', async () => {
    await signIn(USER);
    await addFrequentCompanions(['Paul', 'Lucie']);
    await saveLastCatchSettings({ species: 'Doré jaune', lure: 'Rapala' });

    await signIn(OTHER);
    expect(await loadFrequentCompanions()).toEqual([]);
    expect(await loadLastCatchSettings()).toBeNull();

    await signIn(USER);
    expect(await loadFrequentCompanions()).toEqual(['Lucie', 'Paul']);
    expect((await loadLastCatchSettings())?.species).toBe('Doré jaune');
  });

  it('le voyage « à relancer » est lui aussi propre au compte', async () => {
    await signIn(USER);
    await savePrefillTrip(trip('trip_modele'));
    await signIn(OTHER);
    expect(await loadPrefillTrip()).toBeNull();
    await signIn(USER);
    expect((await loadPrefillTrip())?.id).toBe('trip_modele');
  });
});

describe('voyages : installation existante (avant le rangement par compte)', () => {
  it('les voyages déjà sur l\'appareil restent visibles après la mise à jour', async () => {
    // État laissé par l'ancienne version : clés communes à l'appareil
    await AsyncStorage.setItem('@pechelog_active_trip', JSON.stringify(trip('trip_en_cours')));
    await AsyncStorage.setItem(
      '@pechelog_trip_history',
      JSON.stringify([trip('trip_ancien', { endedAt: '2026-05-02T08:00:00.000Z' })]),
    );
    await AsyncStorage.setItem('@pechelog_trips_dirty', '1');

    await setTripStorageUser(USER);

    expect((await loadActiveTrip())?.id).toBe('trip_en_cours');
    expect((await loadTripHistory()).map((t) => t.id)).toEqual(['trip_ancien']);
    // … et ce qui restait à envoyer part toujours
    expect(await syncLocalTripsToSupabase()).toBe(true);
    expect(trips().map((t) => t.id).sort()).toEqual(['trip_ancien', 'trip_en_cours']);
  });

  it('ils sont attribués une seule fois : un autre compte ne les récupère pas', async () => {
    await AsyncStorage.setItem('@pechelog_active_trip', JSON.stringify(trip('trip_en_cours')));

    await setTripStorageUser(USER);
    expect((await loadActiveTrip())?.id).toBe('trip_en_cours');

    resetTripStorageForTests(); // l'app est relancée avec un autre compte
    await setTripStorageUser('user-2');
    expect(await loadActiveTrip()).toBeNull();

    resetTripStorageForTests();
    await setTripStorageUser(USER);
    expect((await loadActiveTrip())?.id).toBe('trip_en_cours');
  });

  it('une lecture lancée pendant la reprise attend qu\'elle soit finie', async () => {
    await AsyncStorage.setItem('@pechelog_active_trip', JSON.stringify(trip('trip_en_cours')));

    // Pas d'attente : l'écran lit tout de suite après le changement d'identité
    void setTripStorageUser(USER);
    expect((await loadActiveTrip())?.id).toBe('trip_en_cours');
  });
});
