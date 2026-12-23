import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';

import { server } from './helpers/fakeSupabase';

jest.mock('@/lib/supabase', () => require('./helpers/fakeSupabase'));

import {
  createPrivateLure,
  fetchUserLures,
  getCachedLures,
  isTransientLureError,
  mergePendingLures,
  newPendingLure,
  setCachedLures,
  subscribeLureCache,
  syncPendingLures,
  type UserLure,
} from '@/lib/lureStorage';
import { isUuid } from '@/lib/uuid';

// Accès bas niveau à la boîte à leurres (table `user_lures` + cache local).
// Le comportement vu par les écrans (liste jamais vidée, création hors-ligne,
// photo) est testé dans lureBox.test.tsx, par le hook useLureBox.

const net = NetInfo as unknown as { __setState: (s: object) => void; __reset: () => void };
const USER = 'user-1';
const serverLures = () => server.rows('user_lures');
const goOffline = () => net.__setState({ isConnected: false, isInternetReachable: false });
const goOnline = () => net.__setState({ isConnected: true, isInternetReachable: true });
const NETWORK_FAILURE = {
  data: null,
  error: { message: 'TypeError: Network request failed', code: '' },
  status: 0,
};
const fields = { name: 'Cuillère maison', size: '2', color: 'Argent', notes: null, photo_url: null };
const LURE_TABLE_COLUMNS = ['id', 'user_id', 'name', 'size', 'color', 'notes', 'photo_url', 'created_at', 'updated_at'];

function lure(id: string, name: string): UserLure {
  return { id, user_id: USER, name, size: null, color: null, notes: null, photo_url: null, created_at: '2026-01-01T00:00:00Z' };
}

beforeEach(async () => {
  await AsyncStorage.clear();
  server.reset();
  net.__reset();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('leurres : lecture du serveur', () => {
  it('régression : hors-ligne, la lecture répond « pas pu lire » (null), jamais une liste vide', async () => {
    await setCachedLures(USER, [lure('l1', 'Rapala'), lure('l2', 'Williams')]);
    goOffline();

    expect(await fetchUserLures(USER)).toBeNull();

    // Rien n'a été demandé au serveur et le cache est intact
    expect(server.log).toEqual([]);
    expect(await getCachedLures(USER)).toHaveLength(2);
  });

  it('régression : une erreur serveur donne null (l\'appelant garde son cache)', async () => {
    server.online = false; // « connecté » selon l'OS, mais rien ne passe
    expect(await fetchUserLures(USER)).toBeNull();
  });

  it('sans session : null (une requête sans session ne doit pas passer pour une boîte vide)', async () => {
    server.sessionUserId = null;
    expect(await fetchUserLures(USER)).toBeNull();
  });

  it('en ligne : la liste du serveur, triée par nom', async () => {
    serverLures().push(lure('l1', 'Rapala'), lure('l2', 'Mepps'));

    const fetched = await fetchUserLures(USER);

    expect(fetched?.lures.map((l) => l.name)).toEqual(['Mepps', 'Rapala']);
    expect(fetched?.catalogAvailable).toBe(true);
    // Un leurre sans fiche du catalogue est un leurre privé
    expect(fetched?.lures[0]).toMatchObject({ catalog_lure_id: null, catalog: null });
  });

  it('un serveur réellement sans leurre répond une liste vide (≠ null)', async () => {
    expect(await fetchUserLures(USER)).toEqual({ lures: [], catalogAvailable: true });
  });

  it('catalogue non installé sur le serveur : la boîte se lit quand même (ancienne requête)', async () => {
    serverLures().push(lure('l1', 'Rapala'));
    server.failures.push({
      table: 'user_lures', op: 'select',
      result: {
        data: null,
        error: { message: "Could not find a relationship between 'user_lures' and 'lure_catalog'", code: 'PGRST200' },
        status: 400,
      },
    });

    const fetched = await fetchUserLures(USER);

    expect(fetched?.catalogAvailable).toBe(false);
    expect(fetched?.lures.map((l) => l.name)).toEqual(['Rapala']);
  });
});

describe('leurres créés hors-ligne', () => {
  it('un leurre « en attente » a un identifiant créé sur l\'appareil et est privé', () => {
    const pending = newPendingLure(USER, fields);

    expect(isUuid(pending.id)).toBe(true);
    expect(pending).toMatchObject({ user_id: USER, name: 'Cuillère maison', pending: true, catalog_lure_id: null });
  });

  it('la liste du serveur garde les leurres en attente qui n\'y sont pas encore', () => {
    const local = [lure('l1', 'Ancien nom'), { ...lure('p1', 'Local'), pending: true }];
    const remote = [lure('l1', 'Rapala'), lure('l2', 'Mepps')];

    const merged = mergePendingLures(remote, local);

    expect(merged.map((l) => l.name)).toEqual(['Local', 'Mepps', 'Rapala']);
    expect(merged.find((l) => l.name === 'Local')?.pending).toBe(true);
  });

  it('un leurre en attente déjà reçu par le serveur n\'est pas gardé en double', () => {
    const local = [{ ...lure('p1', 'Local'), pending: true }];
    const merged = mergePendingLures([lure('p1', 'Local')], local);

    expect(merged).toHaveLength(1);
    expect(merged[0].pending).toBeUndefined();
  });

  it('envoi au retour du réseau, avec le même identifiant, et seulement les colonnes de la table', async () => {
    server.columns.user_lures = LURE_TABLE_COLUMNS; // le vrai serveur refuse toute autre clé
    const pending = newPendingLure(USER, fields);
    await setCachedLures(USER, [pending]);

    expect(await syncPendingLures(USER)).toBe(true);

    expect(serverLures()).toHaveLength(1);
    expect(serverLures()[0]).toMatchObject({ id: pending.id, name: 'Cuillère maison', user_id: USER });
    expect(Object.keys(serverLures()[0]).sort()).toEqual(
      ['color', 'id', 'name', 'notes', 'photo_url', 'size', 'user_id'],
    );
    expect((await getCachedLures(USER))[0].pending).toBeUndefined();
  });

  it('un envoi rejoué ne crée pas de doublon', async () => {
    const pending = newPendingLure(USER, fields);
    await setCachedLures(USER, [pending]);
    serverLures().push({ id: pending.id, user_id: USER, name: fields.name }); // déjà reçu par le serveur

    expect(await syncPendingLures(USER)).toBe(true);

    expect(serverLures()).toHaveLength(1);
    expect((await getCachedLures(USER))[0].pending).toBeUndefined();
  });

  it('coupure réseau pendant l\'envoi : le leurre reste en attente, rien n\'est perdu', async () => {
    const pending = newPendingLure(USER, fields);
    await setCachedLures(USER, [pending]);
    server.failures.push({ table: 'user_lures', op: 'insert', result: NETWORK_FAILURE });

    expect(await syncPendingLures(USER)).toBe(false);

    expect(serverLures()).toHaveLength(0);
    expect((await getCachedLures(USER))[0]).toMatchObject({ id: pending.id, pending: true });
  });

  it('le magasin des leurres est prévenu quand des leurres en attente sont partis', async () => {
    const notified: string[] = [];
    const stop = subscribeLureCache((userId) => notified.push(userId));
    await setCachedLures(USER, [newPendingLure(USER, fields)]);

    await syncPendingLures(USER);
    await syncPendingLures(USER); // plus rien en attente : pas de second avis
    stop();

    expect(notified).toEqual([USER]);
  });

  it('un leurre créé PENDANT l\'envoi des leurres en attente n\'est pas effacé du cache', async () => {
    const first = newPendingLure(USER, fields);
    await setCachedLures(USER, [first]);
    // Pendant que le serveur reçoit le premier leurre, l'utilisateur en crée un second
    const second = newPendingLure(USER, { ...fields, name: 'Créé pendant l\'envoi' });
    server.onRequest = async () => {
      server.onRequest = null;
      await setCachedLures(USER, [first, second]);
    };

    await syncPendingLures(USER);

    const cached = await getCachedLures(USER);
    expect(cached.map((l) => [l.name, l.pending])).toEqual([
      ['Cuillère maison', undefined],
      ['Créé pendant l\'envoi', true],
    ]);
  });

  it('les écritures du cache se font dans l\'ordre où elles sont demandées', async () => {
    const writes = [1, 2, 3, 4, 5].map((n) => setCachedLures(USER, [lure(`l${n}`, `Leurre ${n}`)]));
    await Promise.all(writes);
    expect((await getCachedLures(USER)).map((l) => l.name)).toEqual(['Leurre 5']);
  });

  it('sans rien en attente : aucune requête', async () => {
    await setCachedLures(USER, [lure('l1', 'Rapala')]);
    expect(await syncPendingLures(USER)).toBe(true);
    expect(server.log).toEqual([]);
  });
});

describe('leurres : création d\'un leurre privé sur le serveur', () => {
  beforeEach(() => {
    server.columns.user_lures = LURE_TABLE_COLUMNS;
  });

  it('RÉGRESSION : seules les colonnes de la table sont envoyées (pas un champ du formulaire)', async () => {
    // Ce que le formulaire remet à l'écran : les champs du leurre PLUS la photo
    // choisie, qui n'est pas une colonne. Envoyée telle quelle, elle faisait
    // refuser toute la création (« colonne inconnue ») dès que l'on était en ligne.
    const formData = { ...fields, localPhotoUri: 'file:///photo.jpg' };

    const created = await createPrivateLure(USER, formData);

    expect(created.ok).toBe(true);
    expect(serverLures()).toHaveLength(1);
    expect(Object.keys(serverLures()[0]).sort()).toEqual(
      ['color', 'id', 'name', 'notes', 'photo_url', 'size', 'user_id'],
    );
  });

  it('l\'identifiant vient de l\'appareil : l\'envoi peut être rejoué sans doublon', async () => {
    const id = '11111111-1111-4111-8111-111111111111';

    const created = await createPrivateLure(USER, fields, id);

    expect(created).toMatchObject({ ok: true, lure: { id, name: 'Cuillère maison' } });
    expect(serverLures()[0].id).toBe(id);
  });

  it('hors-ligne : pas de réponse (réessayable), aucune requête', async () => {
    goOffline();
    expect(await createPrivateLure(USER, fields)).toEqual({ ok: false, transient: true });
    expect(server.log).toEqual([]);
    goOnline();
  });

  it('signal faible (la requête échoue) : réessayable', async () => {
    server.failures.push({ table: 'user_lures', op: 'insert', result: NETWORK_FAILURE });
    expect(await createPrivateLure(USER, fields)).toEqual({ ok: false, transient: true });
  });

  it('refus explicite du serveur : définitif (l\'écran affiche une erreur)', async () => {
    server.failures.push({
      table: 'user_lures', op: 'insert',
      result: { data: null, error: { message: 'value too long', code: '22001' }, status: 400 },
    });
    expect(await createPrivateLure(USER, fields)).toEqual({ ok: false, transient: false });
  });
});

describe('leurres : erreur passagère ou refus ?', () => {
  it('reconnaît ce qui mérite un nouvel essai', () => {
    expect(isTransientLureError(null)).toBe(true); // pas de réponse exploitable
    expect(isTransientLureError({ message: 'TypeError: Network request failed' })).toBe(true);
    expect(isTransientLureError(new Error('Timeout publishLure (15000 ms)'))).toBe(true);
    expect(isTransientLureError({ message: 'Error: SESSION_MISSING' })).toBe(true);
  });

  it('un refus du serveur n\'est pas réessayé', () => {
    expect(isTransientLureError({ message: 'value too long', code: '22001' })).toBe(false);
    expect(isTransientLureError({ message: 'model_required', code: 'P0001' })).toBe(false);
  });
});
