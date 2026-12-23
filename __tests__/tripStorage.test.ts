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

describe('voyages : installation utilisée avec deux comptes (un voyage adopté est à l\'autre)', () => {
  const OTHER = 'user-2';
  const serverRow = (id: string, userId: string, overrides: Record<string, unknown> = {}) => ({
    id, user_id: userId, started_at: '2026-05-01T08:00:00.000Z', ended_at: '2026-05-01T18:00:00.000Z',
    lakes: [], companions: [], lures_selected: [], notes: null, ...overrides,
  });
  const dirtyFlag = () => AsyncStorage.getItem(`@pechelog_trips_dirty:${USER}`);

  beforeEach(() => {
    // Le serveur applique la politique « chacun ses voyages » (RLS de DATABASE.md)
    server.ownerColumn = { trips: 'user_id' };
  });

  it('RÉGRESSION : le voyage d\'un autre compte ne bloque plus l\'envoi ; il quitte cet appareil et reste intact sur le serveur', async () => {
    // L'autre compte a utilisé ce téléphone avant : son voyage est sur le serveur…
    trips().push(serverRow('trip_autre', OTHER));
    // … et dans les clés communes de l'ancienne version, attribuées au compte courant
    await AsyncStorage.setItem(
      '@pechelog_trip_history',
      JSON.stringify([trip('trip_autre', { startedAt: '2026-05-01T08:00:00.000Z', endedAt: '2026-05-01T18:00:00.000Z' })]),
    );
    await AsyncStorage.setItem('@pechelog_trips_dirty', '0');
    await setTripStorageUser(USER);
    expect((await loadTripHistory()).map((t) => t.id)).toEqual(['trip_autre']);

    goOffline();
    await saveActiveTrip(trip('trip_moi'));
    goOnline();

    expect(await syncLocalTripsToSupabase()).toBe(true);

    // Mon voyage est arrivé, à mon nom ; celui de l'autre n'a pas bougé
    expect(trips().find((t) => t.id === 'trip_moi')).toMatchObject({ user_id: USER, ended_at: null });
    expect(trips().find((t) => t.id === 'trip_autre')).toEqual(serverRow('trip_autre', OTHER));
    // Ce n'était pas mon voyage : il n'est plus dans mon historique
    expect(await loadTripHistory()).toEqual([]);
    expect((await loadActiveTrip())?.id).toBe('trip_moi');
    expect(await dirtyFlag()).toBe('0');

    // … et la réconciliation avec le serveur fonctionne de nouveau
    const state = await refreshTripsFromServer();
    expect(state?.active?.id).toBe('trip_moi');
    expect(state?.history).toEqual([]);
  });

  it('le voyage ACTIF adopté qui appartient à un autre compte est retiré lui aussi ; les miens partent', async () => {
    trips().push(serverRow('trip_autre', OTHER, { ended_at: null }));
    await AsyncStorage.setItem('@pechelog_active_trip', JSON.stringify(trip('trip_autre')));
    await AsyncStorage.setItem(
      '@pechelog_trip_history',
      JSON.stringify([trip('trip_moi', { startedAt: '2026-04-01T08:00:00.000Z', endedAt: '2026-04-01T18:00:00.000Z' })]),
    );
    await AsyncStorage.setItem('@pechelog_trips_dirty', '1');
    await setTripStorageUser(USER);

    expect(await syncLocalTripsToSupabase()).toBe(true);

    expect(await loadActiveTrip()).toBeNull();
    expect((await loadTripHistory()).map((t) => t.id)).toEqual(['trip_moi']);
    expect(trips().find((t) => t.id === 'trip_moi')?.user_id).toBe(USER);
    expect(trips().find((t) => t.id === 'trip_autre')).toEqual(serverRow('trip_autre', OTHER, { ended_at: null }));
  });

  it('un refus pour une AUTRE raison ne retire rien : les autres voyages partent, l\'envoi reste en échec', async () => {
    await setTripStorageUser(USER);
    goOffline();
    await saveActiveTrip(trip('trip_ancien', { startedAt: '2026-04-01T08:00:00.000Z' }));
    await saveActiveTrip(trip('trip_actif'));
    goOnline();
    const refusal = {
      data: null,
      error: { message: 'new row for relation "trips" violates check constraint', code: '23514' },
      status: 400,
    };
    // L'envoi groupé est refusé, puis — un par un — le voyage actif (envoyé en premier)
    server.failures.push({ table: 'trips', op: 'upsert', result: refusal }, { table: 'trips', op: 'upsert', result: refusal });

    expect(await syncLocalTripsToSupabase()).toBe(false);

    expect(trips().map((t) => t.id)).toEqual(['trip_ancien']);
    expect((await loadActiveTrip())?.id).toBe('trip_actif');
    expect((await loadTripHistory()).map((t) => t.id)).toEqual(['trip_ancien']);
    expect(await dirtyFlag()).toBe('1');
  });

  it('une coupure réseau pendant l\'envoi un par un ne retire rien', async () => {
    trips().push(serverRow('trip_autre', OTHER));
    await setTripStorageUser(USER);
    await AsyncStorage.setItem(
      `@pechelog_trip_history:${USER}`,
      JSON.stringify([trip('trip_autre', { startedAt: '2026-05-01T08:00:00.000Z', endedAt: '2026-05-01T18:00:00.000Z' })]),
    );
    goOffline();
    await saveActiveTrip(trip('trip_moi'));
    goOnline();
    // Le serveur refuse l'envoi groupé, puis le réseau tombe
    let upserts = 0;
    server.onRequest = (table, op) => {
      if (table === 'trips' && op === 'upsert' && ++upserts === 2) server.online = false;
    };

    expect(await syncLocalTripsToSupabase()).toBe(false);
    expect((await loadTripHistory()).map((t) => t.id)).toEqual(['trip_autre']);
    expect((await loadActiveTrip())?.id).toBe('trip_moi');

    // Au retour du réseau, tout rentre dans l'ordre
    server.online = true;
    server.onRequest = null;
    expect(await syncLocalTripsToSupabase()).toBe(true);
    expect(await loadTripHistory()).toEqual([]);
    expect(trips().find((t) => t.id === 'trip_moi')?.user_id).toBe(USER);
  });

  it('la session passe à un autre compte pendant l\'envoi : le refus du serveur ne retire aucun voyage', async () => {
    await setTripStorageUser(USER);
    goOffline();
    await saveActiveTrip(trip('trip_ancien', { startedAt: '2026-04-01T08:00:00.000Z' }));
    await saveActiveTrip(trip('trip_actif'));
    goOnline();
    // Les lignes partent au nom de USER avec le jeton d'un autre : toutes refusées (42501)
    server.onRequest = (table, op) => {
      if (table === 'trips' && op === 'upsert') server.sessionUserId = OTHER;
    };

    expect(await syncLocalTripsToSupabase()).toBe(false);

    expect((await loadActiveTrip())?.id).toBe('trip_actif');
    expect((await loadTripHistory()).map((t) => t.id)).toEqual(['trip_ancien']);
    expect(trips()).toEqual([]);
    server.onRequest = null;
    server.sessionUserId = USER;
  });

  it('un refus 42501 qui ne vient pas d\'un voyage d\'un autre compte (accès à la table refusé) ne retire rien', async () => {
    await setTripStorageUser(USER);
    goOffline();
    await saveActiveTrip(trip('trip_actif'));
    goOnline();
    const denied = {
      data: null,
      error: { message: 'permission denied for table trips', code: '42501' },
      status: 403,
    };
    // Envoi groupé, envoi un par un, puis la lecture de vérification : tout est refusé
    server.failures.push(
      { table: 'trips', op: 'upsert', result: denied },
      { table: 'trips', op: 'upsert', result: denied },
      { table: 'trips', op: 'select', result: denied },
    );

    expect(await syncLocalTripsToSupabase()).toBe(false);

    expect(server.failures).toEqual([]);
    expect((await loadActiveTrip())?.id).toBe('trip_actif');
    expect(await dirtyFlag()).toBe('1');
  });

  it('RÉGRESSION : MON voyage pas encore envoyé n\'est jamais pris pour celui d\'un autre compte', async () => {
    // Le serveur refuse l'écriture avec 42501 pour une raison qui n'est PAS la
    // ligne d'un autre compte (droit d'écriture manquant), mais répond à la
    // lecture : « aucune ligne ». Un voyage à moi qui n'est pas encore sur le
    // serveur est invisible lui aussi. Sans preuve, il était retiré du
    // téléphone, n'existait nulle part, et l'envoi se disait réussi.
    await setTripStorageUser(USER);
    goOffline();
    await saveActiveTrip(trip('trip_actif'));
    goOnline();
    const denied = {
      data: null,
      error: { message: 'new row violates row-level security policy for table "trips"', code: '42501' },
      status: 403,
    };
    server.failures.push(
      { table: 'trips', op: 'upsert', result: denied }, // envoi groupé
      { table: 'trips', op: 'upsert', result: denied }, // envoi un par un
      { table: 'trips', op: 'insert', result: denied }, // la preuve par l'insertion : refusée aussi
    );

    expect(await syncLocalTripsToSupabase()).toBe(false);

    expect(server.failures).toEqual([]);
    expect((await loadActiveTrip())?.id).toBe('trip_actif'); // toujours sur le téléphone
    expect(await dirtyFlag()).toBe('1'); // et toujours à envoyer
    expect(trips()).toHaveLength(0);
  });

  it('un 42501 passager sur MON voyage : l\'insertion de preuve l\'envoie, il reste sur le téléphone', async () => {
    await setTripStorageUser(USER);
    goOffline();
    await saveActiveTrip(trip('trip_actif'));
    goOnline();
    const denied = {
      data: null,
      error: { message: 'new row violates row-level security policy for table "trips"', code: '42501' },
      status: 403,
    };
    server.failures.push(
      { table: 'trips', op: 'upsert', result: denied },
      { table: 'trips', op: 'upsert', result: denied },
    );

    expect(await syncLocalTripsToSupabase()).toBe(true);

    expect((await loadActiveTrip())?.id).toBe('trip_actif');
    expect(trips().map((t) => t.id)).toEqual(['trip_actif']);
    expect(await dirtyFlag()).toBe('0');
  });
});

describe('voyages : ils se suivent (un seul peut rester « en cours »)', () => {
  const serverRow = (id: string, startedAt: string, endedAt: string | null = null) => ({
    id, user_id: USER, started_at: startedAt, ended_at: endedAt,
    lakes: [], companions: [], lures_selected: [], notes: null,
  });
  const onServer = (id: string) => trips().find((t) => t.id === id);

  it('RÉGRESSION : un voyage laissé « en cours » sur le serveur par une ancienne version ne revient pas quand on termine le voyage actuel', async () => {
    // L'ancienne version : « Relancer ce voyage » pendant le voyage A démarrait B
    // sans terminer A. Le serveur a les deux « en cours », le téléphone a B.
    trips().push(serverRow('trip_A', '2026-05-01T08:00:00.000Z'), serverRow('trip_B', '2026-06-01T08:00:00.000Z'));
    await AsyncStorage.setItem('@pechelog_active_trip', JSON.stringify(trip('trip_B')));
    await AsyncStorage.setItem('@pechelog_trips_dirty', '0');
    await setTripStorageUser(USER);

    // Avant même de terminer B : A est rangé, terminé au démarrage de B
    const first = await refreshTripsFromServer();
    expect(first?.active?.id).toBe('trip_B');
    expect(first?.history).toEqual([expect.objectContaining({ id: 'trip_A', endedAt: '2026-06-01T08:00:00.000Z' })]);
    // … et ce changement part au serveur comme n'importe quel changement local
    expect(await syncLocalTripsToSupabase()).toBe(true);
    expect(onServer('trip_A')?.ended_at).toBe('2026-06-01T08:00:00.000Z');
    expect(onServer('trip_B')?.ended_at).toBeNull();

    await endActiveTrip();
    const state = await refreshTripsFromServer();

    expect(state?.active).toBeNull();
    expect(await loadActiveTrip()).toBeNull();
    expect(state?.history.map((t) => t.id)).toEqual(['trip_B', 'trip_A']);
  });

  it('le voyage actuel est terminé AVANT toute réconciliation : l\'ancien ne devient pas le voyage en cours', async () => {
    trips().push(serverRow('trip_A', '2026-05-01T08:00:00.000Z'), serverRow('trip_B', '2026-06-01T08:00:00.000Z'));
    await AsyncStorage.setItem('@pechelog_active_trip', JSON.stringify(trip('trip_B')));
    await AsyncStorage.setItem('@pechelog_trips_dirty', '0');
    await setTripStorageUser(USER);
    goOffline();
    await endActiveTrip();
    goOnline();

    const state = await refreshTripsFromServer();

    expect(state?.active).toBeNull();
    expect(await loadActiveTrip()).toBeNull();
    expect(state?.history.find((t) => t.id === 'trip_A')?.endedAt).toBe('2026-06-01T08:00:00.000Z');
    expect(await syncLocalTripsToSupabase()).toBe(true);
    expect(onServer('trip_A')?.ended_at).toBe('2026-06-01T08:00:00.000Z');
  });

  it('un voyage oublié est terminé au démarrage du voyage qui l\'a SUIVI, pas du plus récent', async () => {
    trips().push(
      serverRow('trip_A', '2026-03-01T08:00:00.000Z'),
      serverRow('trip_C', '2026-04-01T08:00:00.000Z', '2026-04-02T08:00:00.000Z'),
      serverRow('trip_B', '2026-06-01T08:00:00.000Z'),
    );
    await AsyncStorage.setItem('@pechelog_trips_dirty', '0');

    const state = await refreshTripsFromServer();

    expect(state?.active?.id).toBe('trip_B');
    expect(state?.history.find((t) => t.id === 'trip_A')?.endedAt).toBe('2026-04-01T08:00:00.000Z');
  });

  it('le voyage que je viens de démarrer ici (pas encore sur le serveur) n\'est jamais terminé par cette règle', async () => {
    trips().push(
      serverRow('trip_oublie', '2026-03-01T08:00:00.000Z'),
      serverRow('trip_fini', '2026-04-01T08:00:00.000Z', '2026-04-02T08:00:00.000Z'),
    );
    await AsyncStorage.setItem('@pechelog_trips_dirty', '0');
    goOffline();
    const startedAt = new Date().toISOString();
    await saveActiveTrip(trip('trip_nouveau', { startedAt }));
    goOnline();

    const state = await refreshTripsFromServer();

    expect(state?.active).toMatchObject({ id: 'trip_nouveau', startedAt });
    expect(state?.active?.endedAt).toBeUndefined();
    expect((await loadActiveTrip())?.id).toBe('trip_nouveau');
    expect(state?.history.map((t) => t.id)).toEqual(['trip_fini', 'trip_oublie']);
    await syncLocalTripsToSupabase();
    expect(onServer('trip_nouveau')?.ended_at).toBeNull();
    expect(onServer('trip_oublie')?.ended_at).toBe('2026-04-01T08:00:00.000Z');
  });

  it('la limite de l\'historique ne cache ni le voyage suivant ni la correction à envoyer', async () => {
    // Un voyage oublié, puis 25 voyages terminés : l'historique n'en lit que 20
    trips().push(serverRow('trip_oublie', '2026-01-01T08:00:00.000Z'));
    for (let day = 1; day <= 25; day++) {
      const d = String(day).padStart(2, '0');
      trips().push(serverRow(`trip_${d}`, `2026-02-${d}T08:00:00.000Z`, `2026-02-${d}T18:00:00.000Z`));
    }
    await AsyncStorage.setItem('@pechelog_trips_dirty', '0');

    const state = await refreshTripsFromServer();
    expect(state?.active).toBeNull();
    expect(await syncLocalTripsToSupabase()).toBe(true);

    // Terminé au démarrage du voyage qui l'a suivi (hors des 20 plus récents)
    expect(onServer('trip_oublie')?.ended_at).toBe('2026-02-01T08:00:00.000Z');

    // Une fois corrigé, c'est fini : plus rien à envoyer aux réconciliations suivantes
    const upserts = server.count('trips', 'upsert');
    const again = await refreshTripsFromServer();
    await syncLocalTripsToSupabase();
    expect(again?.active).toBeNull();
    expect(again?.history).toHaveLength(20);
    expect(server.count('trips', 'upsert')).toBe(upserts);
  });

  it('un seul voyage en cours, le plus récent de tous : il reste actif et rien n\'est renvoyé', async () => {
    trips().push(
      serverRow('trip_fini', '2026-04-01T08:00:00.000Z', '2026-04-02T08:00:00.000Z'),
      serverRow('trip_en_cours', '2026-06-01T08:00:00.000Z'),
    );
    await AsyncStorage.setItem('@pechelog_trips_dirty', '0');

    const state = await refreshTripsFromServer();
    await syncLocalTripsToSupabase();

    expect(state?.active?.id).toBe('trip_en_cours');
    expect(state?.history.map((t) => t.id)).toEqual(['trip_fini']);
    expect(server.count('trips', 'upsert')).toBe(0);
  });

  it('la recherche du voyage suivant échoue (réseau) : rien n\'est changé sur l\'appareil', async () => {
    trips().push(serverRow('trip_A', '2026-05-01T08:00:00.000Z'), serverRow('trip_B', '2026-06-01T08:00:00.000Z'));
    await AsyncStorage.setItem('@pechelog_active_trip', JSON.stringify(trip('trip_B')));
    await AsyncStorage.setItem('@pechelog_trips_dirty', '0');
    let selects = 0;
    server.onRequest = (table, op) => {
      if (table === 'trips' && op === 'select' && ++selects === 3) server.online = false;
    };

    expect(await refreshTripsFromServer()).toBeNull();

    expect((await loadActiveTrip())?.id).toBe('trip_B');
    expect(await loadTripHistory()).toEqual([]);
    server.online = true;
    server.onRequest = null;
  });
});

describe('voyages : une lecture du serveur partie AVANT un changement local ne l\'écrase pas', () => {
  const serverRow = (id: string, startedAt: string, endedAt: string | null = null) => ({
    id, user_id: USER, started_at: startedAt, ended_at: endedAt,
    lakes: [], companions: [], lures_selected: [], notes: null,
  });
  const dirtyFlag = () => AsyncStorage.getItem('@pechelog_trips_dirty');

  /**
   * Signal faible : le serveur exécute les lectures de la réconciliation, mais
   * leurs réponses tardent. `executed` : les `count` premières sont exécutées ;
   * `release` : leurs réponses arrivent enfin.
   */
  function holdTripReads(count = 2) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const executed = new Promise<void>((resolve) => { reached = resolve; });
    let seen = 0;
    server.onResponse = (table, op) => {
      if (table !== 'trips' || op !== 'select') return undefined;
      if (++seen === count) reached();
      return gate;
    };
    return { executed, release };
  }

  it('RÉGRESSION : voyage terminé pendant la lecture, la fin déjà envoyée : il ne redevient pas « en cours »', async () => {
    await saveActiveTrip(trip('t1'));
    expect(await syncLocalTripsToSupabase()).toBe(true);

    const reads = holdTripReads();
    const refreshing = refreshTripsFromServer();
    await reads.executed; // le serveur a répondu « t1 en cours », la réponse est en route

    await endActiveTrip();
    expect(await syncLocalTripsToSupabase()).toBe(true);
    expect(trips()[0].ended_at).not.toBeNull();
    // L'indicateur « à pousser » ne garde aucune trace du changement
    expect(await dirtyFlag()).toBe('0');

    reads.release();
    const state = await refreshing;

    expect(state?.active).toBeNull();
    expect(state?.history.map((t) => t.id)).toEqual(['t1']);
    expect(await loadActiveTrip()).toBeNull();
    expect((await loadTripHistory()).map((t) => [t.id, t.endedAt != null])).toEqual([['t1', true]]);
  });

  it('RÉGRESSION : voyage démarré pendant la lecture, déjà envoyé : il ne disparaît pas de l\'appareil', async () => {
    await AsyncStorage.setItem('@pechelog_trips_dirty', '0');

    const reads = holdTripReads();
    const refreshing = refreshTripsFromServer();
    await reads.executed; // le serveur a répondu « aucun voyage »

    await saveActiveTrip(trip('t1'));
    expect(await syncLocalTripsToSupabase()).toBe(true);
    expect(await dirtyFlag()).toBe('0');

    reads.release();
    const state = await refreshing;

    // Sans voyage actif, les prises suivantes n'auraient été rattachées à rien
    expect(state?.active?.id).toBe('t1');
    expect((await loadActiveTrip())?.id).toBe('t1');
  });

  it('RÉGRESSION : voyage supprimé pendant la lecture, suppression déjà envoyée : il ne revient pas', async () => {
    trips().push(serverRow('t1', '2026-06-01T08:00:00.000Z', '2026-06-01T18:00:00.000Z'));
    await AsyncStorage.setItem('@pechelog_trips_dirty', '0');
    expect((await refreshTripsFromServer())?.history.map((t) => t.id)).toEqual(['t1']);

    const reads = holdTripReads();
    const refreshing = refreshTripsFromServer();
    await reads.executed;

    await deleteTripFromHistory('t1');
    expect(await syncLocalTripsToSupabase()).toBe(true);
    expect(trips()).toEqual([]);

    reads.release();
    const state = await refreshing;

    expect(state?.history).toEqual([]);
    expect(await loadTripHistory()).toEqual([]);
  });

  it('RÉGRESSION : stockage lent — un changement commencé AVANT la réconciliation et fini pendant est protégé aussi', async () => {
    await saveActiveTrip(trip('t1'));
    expect(await syncLocalTripsToSupabase()).toBe(true);

    // L'écriture locale de la fin du voyage (historique) tarde
    let finishWrite!: () => void;
    const slow = new Promise<void>((resolve) => { finishWrite = resolve; });
    const storage = AsyncStorage.setItem as jest.MockedFunction<typeof AsyncStorage.setItem>;
    const write = storage.getMockImplementation()!;
    let slowKey = '';
    storage.mockImplementationOnce(async (key, value) => {
      slowKey = key;
      await slow;
      return write(key, value);
    });

    const ending = endActiveTrip();
    const reads = holdTripReads();
    const refreshing = refreshTripsFromServer();
    await reads.executed; // rien à pousser encore : le serveur a répondu « t1 en cours »
    expect(slowKey).toBe('@pechelog_trip_history');

    finishWrite();
    await ending;
    expect(await syncLocalTripsToSupabase()).toBe(true);
    expect(trips()[0].ended_at).not.toBeNull();
    expect(await dirtyFlag()).toBe('0');

    reads.release();
    const state = await refreshing;

    expect(state?.active).toBeNull();
    expect(await loadActiveTrip()).toBeNull();
    expect((await loadTripHistory()).map((t) => t.id)).toEqual(['t1']);
  });

  it('RÉGRESSION : deux réconciliations demandées en même temps n\'en font qu\'une, et rendent le même état', async () => {
    // L'onglet Voyage en lance deux à quelques millisecondes d'écart à son
    // ouverture. Menées séparément, la seconde pouvait lire l'appareil au milieu
    // des écritures de la première (voyage oublié en train d'être terminé) et
    // rendre « A en cours » alors que plus aucun voyage n'est actif.
    trips().push(
      serverRow('trip_A', '2026-05-01T08:00:00.000Z'),
      serverRow('trip_B', '2026-06-01T08:00:00.000Z', '2026-06-01T18:00:00.000Z'),
    );
    await AsyncStorage.setItem('@pechelog_trips_dirty', '0');
    await AsyncStorage.setItem('@pechelog_active_trip', JSON.stringify(trip('trip_A')));

    const first = refreshTripsFromServer();
    const second = refreshTripsFromServer();
    const [a, b] = await Promise.all([first, second]);

    expect(a?.active).toBeNull(); // A, oublié « en cours », est terminé
    expect(b).toEqual(a); // le même état pour les deux appels
    expect(await loadActiveTrip()).toBeNull();
    // … et le serveur n'a été lu qu'une fois : les deux listes, plus la recherche
    // du voyage qui a suivi A (deux réconciliations séparées en feraient au moins 4)
    expect(server.count('trips', 'select')).toBeLessThan(4);
  });

  it('une réconciliation terminée ne retient rien : la suivante relit le serveur', async () => {
    await saveActiveTrip(trip('t1'));
    expect((await refreshTripsFromServer())?.active?.id).toBe('t1');

    trips()[0].ended_at = '2026-06-01T18:00:00.000Z'; // terminé sur un autre appareil
    const next = await refreshTripsFromServer();

    expect(next?.active).toBeNull();
    expect(next?.history.map((t) => t.id)).toEqual(['t1']);
  });

  it('sans changement local pendant la lecture, une réponse tardive est appliquée normalement', async () => {
    await saveActiveTrip(trip('t1'));
    expect(await syncLocalTripsToSupabase()).toBe(true);

    const reads = holdTripReads();
    const refreshing = refreshTripsFromServer();
    await reads.executed;
    // Lire l'état local n'est pas un changement
    await loadActiveTrip();
    await loadTripHistory();
    // Pendant ce temps, un autre appareil termine le voyage : la PROCHAINE lecture le verra
    trips()[0].ended_at = '2026-06-01T18:00:00.000Z';

    reads.release();
    expect((await refreshing)?.active?.id).toBe('t1');
    const next = await refreshTripsFromServer();
    expect(next?.active).toBeNull();
    expect(next?.history.map((t) => t.id)).toEqual(['t1']);
    expect(await loadActiveTrip()).toBeNull();
  });

  it('un changement fait AVANT la réconciliation (et poussé par elle) n\'empêche pas de récupérer l\'état du serveur', async () => {
    trips().push(serverRow('ailleurs', '2026-05-01T08:00:00.000Z', '2026-05-01T18:00:00.000Z'));
    await AsyncStorage.setItem('@pechelog_trips_dirty', '0');
    goOffline();
    await saveActiveTrip(trip('t1'));
    goOnline();

    const state = await refreshTripsFromServer();

    expect(state?.active?.id).toBe('t1');
    expect(state?.history.map((t) => t.id)).toEqual(['ailleurs']);
    expect((await loadTripHistory()).map((t) => t.id)).toEqual(['ailleurs']);
  });
});
