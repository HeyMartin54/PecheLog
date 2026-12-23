import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import * as FileSystem from 'expo-file-system/legacy';

import { server } from './helpers/fakeSupabase';

jest.mock('@/lib/supabase', () => require('./helpers/fakeSupabase'));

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

import type { CachedCatch } from '@/lib/catchCache';
import {
  applyServerCatch,
  getCatchStoreSnapshot,
  refreshCatches,
  resetCatchStoreForTests,
  setCatchStoreUser,
} from '@/lib/catchStore';
import { enqueueCatch, getQueue, getQueueSummary, subscribeQueue, updateQueueItem } from '@/lib/offlineQueue';
import { discardPendingCatch, requestWeatherBackfill, trySyncOfflineCatches } from '@/lib/offlineSync';
import type { CatchPayload } from '@/lib/types';
import { UploadError } from '@/lib/uploadMedia';
import * as weatherHistory from '@/lib/weatherHistory';

const net = NetInfo as unknown as { __setState: (s: object) => void; __reset: () => void };
const fs = FileSystem as unknown as { __addFile: (u: string) => void; __hasFile: (u: string) => boolean; __reset: () => void };

const USER = 'user-1';

function payload(overrides: Partial<CatchPayload> = {}): CatchPayload {
  return {
    user_id: USER,
    map_id: null,
    trip_id: null,
    species: 'Doré jaune',
    lure: 'Rapala',
    latitude: 47.5,
    longitude: -71.5,
    lake_name: null,
    depth_meters: null,
    depth_source: null,
    // météo renseignée par défaut → pas d'appel météo, sauf test dédié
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

const catches = () => server.rows('catches');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const uploadOk = async (_uri: string, userId: string, catchId: string, _type: string, mediaId: string) => ({
  storagePath: `${userId}/${catchId}/${mediaId}.jpg`,
});

beforeEach(async () => {
  await AsyncStorage.clear();
  server.reset();
  net.__reset();
  fs.__reset();
  mockUpload.mockReset();
  mockUpload.mockImplementation(async (_uri: string, userId: string, catchId: string, _type: string, mediaId: string) => ({
    storagePath: `${userId}/${catchId}/${mediaId}.jpg`,
  }));
  resetCatchStoreForTests();
  await setCatchStoreUser(USER);
  global.fetch = jest.fn(() => Promise.reject(new Error('aucun appel réseau attendu'))) as unknown as typeof fetch;
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('synchronisation : cas nominal', () => {
  it('envoie les prises en attente avec LEUR identifiant et vide la file', async () => {
    const a = await enqueueCatch({ payload: payload({ notes: 'A' }) });
    const b = await enqueueCatch({ payload: payload({ notes: 'B' }) });

    const result = await trySyncOfflineCatches(USER);

    expect(result).toMatchObject({ status: 'done', synced: 2, remaining: 0, blocked: 0 });
    expect(catches().map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
    expect(catches().every((r) => !('local_id' in r))).toBe(true);
    expect(await getQueue()).toEqual([]);
  });

  it('rend la prise visible dans le magasin local dès la confirmation', async () => {
    const item = await enqueueCatch({ payload: payload() });
    expect(getCatchStoreSnapshot().pendingCount).toBe(0); // le magasin se met à jour de façon asynchrone
    await trySyncOfflineCatches(USER);
    await new Promise((r) => setTimeout(r, 0));

    const snap = getCatchStoreSnapshot();
    expect(snap.pendingCount).toBe(0);
    expect(snap.catches.map((c) => c.id)).toEqual([item.id]);
    expect(snap.catches[0].pending).toBeUndefined();
  });

  it('ne fait rien quand la file est vide', async () => {
    const result = await trySyncOfflineCatches(USER);
    expect(result.status).toBe('empty');
    expect(server.log).toEqual([]);
  });

  it('ne touche pas aux prises d\'un autre compte', async () => {
    await enqueueCatch({ payload: payload({ user_id: 'user-2' }) });
    const result = await trySyncOfflineCatches(USER);
    expect(result.status).toBe('empty');
    expect(catches()).toHaveLength(0);
    expect(await getQueue()).toHaveLength(1);
  });
});

describe('synchronisation : pas de doublon', () => {
  it('un envoi dont la réponse s\'est perdue est reconnu comme déjà fait', async () => {
    const item = await enqueueCatch({ payload: payload() });
    // La 1re tentative a atteint le serveur mais l'app n'a jamais reçu la réponse
    catches().push({ ...item.payload });

    const result = await trySyncOfflineCatches(USER);

    expect(result).toMatchObject({ status: 'done', synced: 1, remaining: 0 });
    expect(catches()).toHaveLength(1); // toujours UNE seule ligne
    expect(await getQueue()).toEqual([]);
  });

  it('rejouer la synchronisation 3 fois n\'insère la prise qu\'une fois', async () => {
    await enqueueCatch({ payload: payload() });
    await trySyncOfflineCatches(USER);
    await trySyncOfflineCatches(USER);
    await trySyncOfflineCatches(USER);
    expect(catches()).toHaveLength(1);
    expect(server.count('catches', 'insert')).toBe(1);
  });

  it('deux déclenchements simultanés partagent le même passage', async () => {
    await enqueueCatch({ payload: payload() });
    server.latencyMs = 20;
    const [r1, r2] = await Promise.all([trySyncOfflineCatches(USER), trySyncOfflineCatches(USER)]);
    expect(r1).toBe(r2);
    expect(server.count('catches', 'insert')).toBe(1);
    expect(catches()).toHaveLength(1);
  });

  it('une file au format ancien (sans UUID) est envoyée une seule fois malgré une coupure', async () => {
    await AsyncStorage.setItem(
      'offline_catches_queue_v1',
      JSON.stringify([{ payload: { ...payload(), local_id: 'local_1' }, media: [] }]),
    );

    server.online = false;
    const failed = await trySyncOfflineCatches(USER);
    expect(failed.status).toBe('interrupted');

    // Le serveur avait en réalité reçu la prise : même UUID à la 2e tentative
    const [queued] = await getQueue();
    catches().push({ ...queued.payload });
    server.online = true;

    await trySyncOfflineCatches(USER);
    expect(catches()).toHaveLength(1);
    expect(await getQueue()).toEqual([]);
  });
});

describe('synchronisation : pannes', () => {
  it('sans réseau : rien n\'est tenté, rien n\'est perdu', async () => {
    await enqueueCatch({ payload: payload() });
    net.__setState({ isConnected: false, isInternetReachable: false });

    const result = await trySyncOfflineCatches(USER);

    expect(result).toMatchObject({ status: 'offline', synced: 0, remaining: 1 });
    expect(server.log).toEqual([]);
    expect(await getQueue()).toHaveLength(1);
  });

  it('tente quand même si le réseau est présent mais « non validé » par l\'OS', async () => {
    // Situation au retour du signal : connecté, accès internet pas encore confirmé.
    // L'ancienne synchro abandonnait ici et ne réessayait jamais.
    await enqueueCatch({ payload: payload() });
    net.__setState({ isConnected: true, isInternetReachable: false });

    const result = await trySyncOfflineCatches(USER);

    expect(result).toMatchObject({ status: 'done', synced: 1, remaining: 0 });
  });

  it('coupure réseau : le passage s\'arrête, les prises restent, puis repartent', async () => {
    await enqueueCatch({ payload: payload({ notes: 'A' }) });
    await enqueueCatch({ payload: payload({ notes: 'B' }) });
    server.online = false;

    const failed = await trySyncOfflineCatches(USER);
    expect(failed).toMatchObject({ status: 'interrupted', synced: 0, remaining: 2, blocked: 0 });
    // une seule tentative : inutile d'essayer B si le réseau ne répond pas
    expect(server.count('catches', 'insert')).toBe(1);
    const [first] = await getQueue();
    expect(first.attempts).toBe(1);
    expect(first.lastError).toContain('Network request failed');
    expect(first.blocked).toBe(false);

    server.online = true;
    const ok = await trySyncOfflineCatches(USER);
    expect(ok).toMatchObject({ status: 'done', synced: 2, remaining: 0 });
    expect(catches()).toHaveLength(2);
  });

  it('session absente : considéré comme passager, rien n\'est bloqué', async () => {
    await enqueueCatch({ payload: payload() });
    server.sessionUserId = null;

    const result = await trySyncOfflineCatches(USER);
    expect(result).toMatchObject({ status: 'interrupted', remaining: 1, blocked: 0 });

    server.sessionUserId = USER;
    expect((await trySyncOfflineCatches(USER)).synced).toBe(1);
  });

  it('refus du serveur : la prise est marquée bloquée, CONSERVÉE, et les autres passent', async () => {
    const bad = await enqueueCatch({ payload: payload({ notes: 'refusée' }) });
    await new Promise((r) => setTimeout(r, 2));
    const good = await enqueueCatch({ payload: payload({ notes: 'ok' }) });
    server.failures.push({
      table: 'catches',
      op: 'insert',
      result: { data: null, error: { message: 'violates check constraint', code: '23514' }, status: 400 },
    });

    const result = await trySyncOfflineCatches(USER);

    expect(result).toMatchObject({ status: 'done', synced: 1, remaining: 1, blocked: 1 });
    expect(catches().map((r) => r.id)).toEqual([good.id]);
    const [left] = await getQueue();
    expect(left.id).toBe(bad.id);
    expect(left.blocked).toBe(true);
    expect(left.lastError).toContain('23514');
  });

  it('un élément bloqué n\'est réessayé que sur demande explicite', async () => {
    const item = await enqueueCatch({ payload: payload() });
    await updateQueueItem(item.id, { blocked: true, lastError: 'ancien refus' });

    const auto = await trySyncOfflineCatches(USER);
    expect(auto.synced).toBe(0);
    expect(server.count('catches', 'insert')).toBe(0);

    const manual = await trySyncOfflineCatches(USER, { includeBlocked: true });
    expect(manual).toMatchObject({ synced: 1, remaining: 0, blocked: 0 });
  });

  it('régression : une prise saisie PENDANT l\'envoi n\'est pas perdue', async () => {
    await enqueueCatch({ payload: payload({ notes: 'A' }) });

    let injected = false;
    server.onRequest = async (table, op) => {
      if (table === 'catches' && op === 'insert' && !injected) {
        injected = true;
        await enqueueCatch({ payload: payload({ notes: 'B, saisie pendant la synchro' }) });
      }
    };

    await trySyncOfflineCatches(USER);
    // B n'était pas dans la liste lue au départ : elle doit être intacte dans la file
    const queue = await getQueue();
    expect(queue).toHaveLength(1);
    expect(queue[0].payload.notes).toContain('B');

    await trySyncOfflineCatches(USER);
    expect(catches()).toHaveLength(2);
    expect(await getQueue()).toEqual([]);
  });
});

describe('synchronisation : suppression d\'une prise en attente', () => {
  it('RÉGRESSION : une prise supprimée PENDANT son envoi ne revient pas', async () => {
    const item = await enqueueCatch({ payload: payload() });
    let deleted = false;
    server.onRequest = async (table, op) => {
      if (table === 'catches' && op === 'insert' && !deleted) {
        deleted = true;
        await discardPendingCatch(item.id, USER); // l'utilisateur appuie sur « Supprimer »
      }
    };

    const result = await trySyncOfflineCatches(USER);
    await sleep(0);

    expect(result.synced).toBe(0);
    expect(catches()).toHaveLength(0); // retirée aussi du serveur, où l'envoi venait d'aboutir
    expect(getCatchStoreSnapshot().catches).toEqual([]);
    expect(await getQueue()).toEqual([]);
  });

  it('RÉGRESSION : une prise supprimée PENDANT la recherche de sa météo ne revient pas dans les listes', async () => {
    // La prise vient d'être confirmée par le serveur. Pendant la recherche de sa
    // météo (même passage), l'utilisateur la supprime depuis un écran qui la
    // montrait encore. Avant, la météo écrite ensuite sur le serveur ramenait la
    // prise dans le magasin, comme une prise ordinaire, jusqu'au passage suivant.
    const item = await enqueueCatch({
      payload: payload({ temperature_c: null, wind_speed_kmh: null, wind_direction_deg: null, weather_conditions: null }),
    });
    global.fetch = jest.fn(async () => {
      await discardPendingCatch(item.id, USER); // « Supprimer », pendant la recherche
      return {
        ok: true,
        json: async () => ({
          hourly: {
            time: ['2026-06-01T11:00', '2026-06-01T12:00', '2026-06-01T13:00'],
            temperature_2m: [15, 17.5, 19],
            windspeed_10m: [5, 12, 9],
            winddirection_10m: [90, 180, 200],
            weathercode: [0, 3, 61],
          },
        }),
      };
    }) as unknown as typeof fetch;

    const result = await trySyncOfflineCatches(USER);
    await sleep(0);

    expect(result.synced).toBe(1); // elle était bien partie…
    expect(getCatchStoreSnapshot().catches).toEqual([]); // … mais elle ne revient pas
    expect(server.count('catches', 'update')).toBe(0); // et sa météo n'est pas écrite
    expect(result.deletionsLeft).toBe(1);

    // La suppression est répercutée au passage suivant, et plus rien ne reste dû
    const next = await trySyncOfflineCatches(USER);
    expect(catches()).toHaveLength(0);
    expect(next).toMatchObject({ deletionsLeft: 0, weatherLeft: 0 });
  });

  it('une réponse perdue puis une suppression : la ligne est retirée du serveur au passage suivant', async () => {
    const item = await enqueueCatch({ payload: payload() });
    server.online = false;
    await trySyncOfflineCatches(USER); // l'envoi « échoue »…
    catches().push({ ...item.payload }); // … mais le serveur l'avait reçu
    await discardPendingCatch(item.id, USER);
    expect(await getQueue()).toEqual([]);

    server.online = true;
    await trySyncOfflineCatches(USER);

    expect(catches()).toHaveLength(0);
    expect(server.count('catches', 'delete')).toBe(1);
    // une seule fois : plus rien à faire ensuite
    await trySyncOfflineCatches(USER);
    expect(server.count('catches', 'delete')).toBe(1);
  });

  it('RÉGRESSION : app tuée pendant le PREMIER envoi (aucun essai noté) : la suppression est quand même répercutée', async () => {
    // L'envoi était parti quand l'app a été tuée : la ligne est sur le serveur,
    // mais la file ne garde aucune trace d'un essai. Avant, rien n'était noté :
    // la prise supprimée revenait pour de bon au rafraîchissement suivant.
    const item = await enqueueCatch({ payload: payload() });
    catches().push({ ...item.payload });
    net.__setState({ isConnected: false, isInternetReachable: false }); // relance sans réseau
    await discardPendingCatch(item.id, USER);
    expect(await getQueue()).toEqual([]);

    const offline = await trySyncOfflineCatches(USER);
    expect(offline.deletionsLeft).toBe(1);
    expect(server.log).toEqual([]);

    net.__setState({ isConnected: true, isInternetReachable: true });
    const online = await trySyncOfflineCatches(USER);

    expect(catches()).toHaveLength(0);
    expect(online.deletionsLeft).toBe(0);
  });

  it('supprimer une prise jamais envoyée coûte UNE suppression sans effet, puis plus rien', async () => {
    const item = await enqueueCatch({ payload: payload() });
    await discardPendingCatch(item.id, USER);

    const result = await trySyncOfflineCatches(USER);

    expect(result).toMatchObject({ status: 'empty', remaining: 0, deletionsLeft: 0 });
    expect(server.log.map((l) => `${l.table}.${l.op}`)).toEqual(['catches.delete']);

    await trySyncOfflineCatches(USER);
    expect(server.log).toHaveLength(1);
  });

  it('RÉGRESSION : une suppression qui échoue sur le réseau reste due et est rejouée', async () => {
    const item = await enqueueCatch({ payload: payload() });
    catches().push({ ...item.payload });
    await discardPendingCatch(item.id, USER);
    server.failures.push({
      table: 'catches',
      op: 'delete',
      result: { data: null, error: { message: 'TypeError: Network request failed', code: '' }, status: 0 },
    });

    const failed = await trySyncOfflineCatches(USER);
    expect(failed.deletionsLeft).toBe(1); // le moteur programmera un nouveau passage
    expect(catches()).toHaveLength(1);

    const retried = await trySyncOfflineCatches(USER);
    expect(retried.deletionsLeft).toBe(0);
    expect(catches()).toHaveLength(0);
  });

  it('RÉGRESSION : la prise supprimée ne réapparaît pas si le magasin se rafraîchit avant la suppression distante', async () => {
    const item = await enqueueCatch({ payload: payload() });
    server.online = false;
    await trySyncOfflineCatches(USER); // l'envoi « échoue »…
    server.online = true;
    catches().push({ ...item.payload }); // … mais le serveur l'avait reçu
    await discardPendingCatch(item.id, USER);

    // Retour sur la liste : l'écran demande un rafraîchissement avant tout passage
    await refreshCatches({ force: true });

    expect(getCatchStoreSnapshot().catches).toEqual([]);
  });

  it('supprimer une prise en attente demande un passage de synchronisation (événement de la file)', async () => {
    const item = await enqueueCatch({ payload: payload() });
    const events: string[] = [];
    const unsubscribe = subscribeQueue((event) => { events.push(event); });

    await discardPendingCatch(item.id, USER);
    unsubscribe();

    expect(events).toContain('sync');
  });

  it('une suppression notée depuis plus de 30 jours est oubliée sans requête', async () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    await AsyncStorage.setItem(
      '@pechelog_deleted_pending_v1',
      JSON.stringify([{ id: 'vieille', userId: USER, at: Date.now() - 31 * DAY_MS }]),
    );

    const result = await trySyncOfflineCatches(USER);

    expect(result.deletionsLeft).toBe(0);
    expect(server.log).toEqual([]);
    expect(await AsyncStorage.getItem('@pechelog_deleted_pending_v1')).toBeNull();
  });
});

describe('synchronisation : erreur locale', () => {
  it('RÉGRESSION : après une erreur de stockage, le résultat dit ce qui reste (le moteur réessaiera)', async () => {
    await enqueueCatch({ payload: payload() });
    server.online = false; // l'échec d'envoi doit être noté dans la file → écriture
    // (…Once : le stockage simulé est partagé par tous les tests)
    jest.spyOn(AsyncStorage, 'setItem').mockRejectedValueOnce(new Error('disk full'));

    const result = await trySyncOfflineCatches(USER);

    expect(result).toMatchObject({ status: 'interrupted', remaining: 1, blocked: 0 });
    expect(result.error).toContain('disk full');
    expect(await getQueue()).toHaveLength(1); // rien de perdu
  });
});

describe('synchronisation : photos et vidéos', () => {
  const PHOTO_1 = 'file:///documents/offline_media/p1.jpg';
  const PHOTO_2 = 'file:///documents/offline_media/p2.jpg';

  it('envoie les médias, crée catch_media et supprime les copies locales', async () => {
    fs.__addFile(PHOTO_1);
    const item = await enqueueCatch({ payload: payload(), media: [{ uri: PHOTO_1, type: 'photo' }] });

    const result = await trySyncOfflineCatches(USER);

    expect(result).toMatchObject({ status: 'done', synced: 1, mediaUploaded: 1, remaining: 0 });
    const media = server.rows('catch_media');
    expect(media).toHaveLength(1);
    expect(media[0]).toMatchObject({ catch_id: item.id, id: item.media[0].id, media_type: 'photo', uploaded: true });
    expect(fs.__hasFile(PHOTO_1)).toBe(false);
  });

  it('régression : une photo dont l\'envoi échoue n\'est plus perdue', async () => {
    fs.__addFile(PHOTO_1);
    fs.__addFile(PHOTO_2);
    await enqueueCatch({
      payload: payload(),
      media: [{ uri: PHOTO_1, type: 'photo' }, { uri: PHOTO_2, type: 'photo' }],
    });
    mockUpload
      .mockImplementationOnce(async (_u: string, u: string, c: string, _t: string, m: string) => ({ storagePath: `${u}/${c}/${m}.jpg` }))
      .mockRejectedValueOnce(new UploadError('Timeout envoi média', 0, true));

    const first = await trySyncOfflineCatches(USER);
    expect(first).toMatchObject({ status: 'interrupted', synced: 1, mediaUploaded: 1, remaining: 1 });
    expect(catches()).toHaveLength(1); // la prise, elle, est en sécurité

    const [left] = await getQueue();
    expect(left.catchSynced).toBe(true);
    expect(left.media.map((m) => m.uploaded)).toEqual([true, false]);
    expect(fs.__hasFile(PHOTO_2)).toBe(true); // la photo restante est toujours là

    const second = await trySyncOfflineCatches(USER);
    expect(second).toMatchObject({ status: 'done', synced: 0, mediaUploaded: 1, remaining: 0 });
    expect(server.count('catches', 'insert')).toBe(1); // la prise n'est PAS renvoyée
    expect(server.rows('catch_media')).toHaveLength(2);
    expect(mockUpload).toHaveBeenCalledTimes(3);
  });

  it('une prise synchronisée dont il reste des médias n\'est plus comptée « en attente »', async () => {
    fs.__addFile(PHOTO_1);
    const item = await enqueueCatch({ payload: payload(), media: [{ uri: PHOTO_1, type: 'photo' }] });
    mockUpload.mockRejectedValue(new UploadError('réseau', 0, true));

    await trySyncOfflineCatches(USER);
    await new Promise((r) => setTimeout(r, 0));

    const snap = getCatchStoreSnapshot();
    expect(snap.pendingCount).toBe(0);
    expect(snap.catches.map((c) => c.id)).toEqual([item.id]); // présente une seule fois
  });

  it('abandonne un fichier local disparu sans bloquer la prise', async () => {
    await enqueueCatch({ payload: payload(), media: [{ uri: 'file:///documents/offline_media/absent.jpg', type: 'photo' }] });
    const result = await trySyncOfflineCatches(USER);
    expect(result).toMatchObject({ status: 'done', synced: 1, mediaUploaded: 0, remaining: 0 });
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('RÉGRESSION : un fichier refusé par le serveur est CONSERVÉ et signalé, jamais supprimé en silence', async () => {
    fs.__addFile(PHOTO_1);
    fs.__addFile(PHOTO_2);
    await enqueueCatch({
      payload: payload(),
      media: [{ uri: PHOTO_1, type: 'video' }, { uri: PHOTO_2, type: 'photo' }],
    });
    mockUpload
      .mockRejectedValueOnce(new UploadError('Storage 413: The object exceeded the maximum allowed size', 413, false))
      .mockImplementation(uploadOk);

    const result = await trySyncOfflineCatches(USER);

    // La photo suivante part malgré le refus de la vidéo
    expect(result).toMatchObject({ status: 'done', synced: 1, mediaUploaded: 1, remaining: 1, blocked: 1 });
    expect(result.error).toContain('413');
    const [left] = await getQueue();
    expect(left.blocked).toBe(true);
    const waiting = left.media.filter((m) => !m.uploaded);
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({ uri: PHOTO_1, blocked: true });
    expect(waiting[0].lastError).toContain('413');
    expect(fs.__hasFile(PHOTO_1)).toBe(true); // le fichier est toujours sur l'appareil
    expect(await getQueueSummary(USER)).toMatchObject({ blocked: 1, pendingMedia: 1, blockedMedia: 1 });

    // Passage automatique : on n'insiste pas sur un fichier refusé
    mockUpload.mockClear();
    await trySyncOfflineCatches(USER);
    expect(mockUpload).not.toHaveBeenCalled();

    // « Synchroniser maintenant » : nouvel essai, qui peut réussir
    const manual = await trySyncOfflineCatches(USER, { includeBlocked: true });
    expect(manual).toMatchObject({ status: 'done', mediaUploaded: 1, remaining: 0, blocked: 0 });
    expect(server.rows('catch_media')).toHaveLength(2);
  });

  it('RÉGRESSION : les prises partent AVANT les photos — une photo qui ne passe pas ne les retient plus', async () => {
    fs.__addFile(PHOTO_1);
    const a = await enqueueCatch({ payload: payload({ notes: 'A' }), media: [{ uri: PHOTO_1, type: 'photo' }] });
    await sleep(2);
    const b = await enqueueCatch({ payload: payload({ notes: 'B' }) });
    await sleep(2);
    const c = await enqueueCatch({ payload: payload({ notes: 'C' }) });
    mockUpload.mockRejectedValue(new UploadError('Timeout envoi média', 0, true));

    const result = await trySyncOfflineCatches(USER);

    expect(result).toMatchObject({ status: 'interrupted', synced: 3, mediaUploaded: 0, remaining: 1, blocked: 0 });
    expect(catches().map((r) => r.id).sort()).toEqual([a.id, b.id, c.id].sort());
  });

  it('RÉGRESSION : une photo n\'est jamais mise de côté pour des pannes réseau, même nombreuses', async () => {
    fs.__addFile(PHOTO_1);
    await enqueueCatch({ payload: payload(), media: [{ uri: PHOTO_1, type: 'photo' }] });

    // Une barre de signal : 5 passages où la prise elle-même ne passe pas
    server.online = false;
    for (let i = 0; i < 5; i++) await trySyncOfflineCatches(USER);
    expect((await getQueue())[0].attempts).toBe(5);

    // Le signal revient mal : la prise passe, la photo échoue 8 fois de suite
    server.online = true;
    mockUpload.mockRejectedValue(new UploadError('Timeout envoi média', 0, true));
    for (let i = 0; i < 8; i++) {
      const attempt = await trySyncOfflineCatches(USER);
      expect(attempt).toMatchObject({ status: 'interrupted', remaining: 1, blocked: 0 });
    }
    const [left] = await getQueue();
    expect(left.blocked).toBe(false);
    expect(left.media[0].blocked).toBeUndefined();
    expect(fs.__hasFile(PHOTO_1)).toBe(true);

    // … et elle part d'elle-même, par un passage AUTOMATIQUE, quand le réseau le permet
    mockUpload.mockImplementation(uploadOk);
    const ok = await trySyncOfflineCatches(USER);
    expect(ok).toMatchObject({ status: 'done', mediaUploaded: 1, remaining: 0 });
    expect(server.rows('catch_media')).toHaveLength(1);
  });

  it('des réponses « non autorisé » répétées finissent par être signalées', async () => {
    fs.__addFile(PHOTO_1);
    await enqueueCatch({ payload: payload(), media: [{ uri: PHOTO_1, type: 'photo' }] });
    mockUpload.mockRejectedValue(new UploadError('Storage 403: new row violates row-level security policy', 403, true));

    // Les premières fois : sans doute un jeton à rafraîchir → on réessaie
    for (let i = 0; i < 4; i++) {
      expect(await trySyncOfflineCatches(USER)).toMatchObject({ status: 'interrupted', blocked: 0 });
    }
    // Toujours refusé : ce n'est plus une panne, on le montre à l'utilisateur
    const fifth = await trySyncOfflineCatches(USER);
    expect(fifth).toMatchObject({ status: 'done', remaining: 1, blocked: 1 });
    expect(fs.__hasFile(PHOTO_1)).toBe(true);
  });

  it('un fichier qui ne passe pas ne retient pas les photos des autres prises', async () => {
    fs.__addFile(PHOTO_1);
    fs.__addFile(PHOTO_2);
    const a = await enqueueCatch({ payload: payload({ notes: 'A' }), media: [{ uri: PHOTO_1, type: 'video' }] });
    await sleep(2);
    const b = await enqueueCatch({ payload: payload({ notes: 'B' }), media: [{ uri: PHOTO_2, type: 'photo' }] });
    // La vidéo de A est trop lourde pour le signal du moment ; la photo de B passerait
    mockUpload.mockImplementation(async (uri: string, u: string, c: string, t: string, m: string) => {
      if (uri === PHOTO_1) throw new UploadError('Timeout envoi média', 0, true);
      return uploadOk(uri, u, c, t, m);
    });

    const first = await trySyncOfflineCatches(USER);
    expect(first).toMatchObject({ status: 'interrupted', synced: 2, mediaUploaded: 0 });

    // Passage suivant : B d'abord, puisque A vient d'échouer
    const second = await trySyncOfflineCatches(USER);
    expect(second.mediaUploaded).toBe(1);
    expect(server.rows('catch_media').map((r) => r.catch_id)).toEqual([b.id]);
    expect((await getQueue()).map((i) => i.id)).toEqual([a.id]);
  });

  it('iOS : retrouve une photo dont le dossier de l\'app a changé de nom (mise à jour de l\'app)', async () => {
    // Chemin enregistré AVANT la mise à jour ; le fichier, lui, est dans le dossier actuel
    const OLD = 'file:///var/mobile/Containers/Data/Application/ANCIEN-UUID/Documents/offline_media/p9.jpg';
    const CURRENT = 'file:///documents/offline_media/p9.jpg';
    fs.__addFile(CURRENT);
    await enqueueCatch({ payload: payload(), media: [{ uri: OLD, type: 'photo' }] });

    const result = await trySyncOfflineCatches(USER);

    expect(result).toMatchObject({ status: 'done', mediaUploaded: 1, remaining: 0 });
    expect(mockUpload.mock.calls[0][0]).toBe(CURRENT);
    expect(fs.__hasFile(CURRENT)).toBe(false); // copie locale nettoyée après l'envoi
  });

  it('une vérification de fichier qui échoue ne fait PAS perdre la photo', async () => {
    fs.__addFile(PHOTO_1);
    await enqueueCatch({ payload: payload(), media: [{ uri: PHOTO_1, type: 'photo' }] });
    (FileSystem.getInfoAsync as jest.Mock).mockRejectedValueOnce(new Error('EIO'));

    const first = await trySyncOfflineCatches(USER);
    expect(first).toMatchObject({ synced: 1, mediaUploaded: 0, remaining: 1, blocked: 0 });
    expect(mockUpload).not.toHaveBeenCalled();

    const second = await trySyncOfflineCatches(USER);
    expect(second).toMatchObject({ status: 'done', mediaUploaded: 1, remaining: 0 });
  });

  it('RÉGRESSION : un élément dont la prise ET tous les médias sont déjà partis est retiré de la file', async () => {
    // App tuée juste après l'envoi de la dernière photo, avant le retrait de
    // l'élément : il restait dans la file pour toujours (réessais sans fin).
    const item = await enqueueCatch({ payload: payload(), media: [{ uri: PHOTO_1, type: 'photo' }] });
    catches().push({ ...item.payload });
    await updateQueueItem(item.id, (current) => ({
      ...current,
      catchSynced: true,
      media: current.media.map((m) => ({ ...m, uploaded: true })),
    }));

    const result = await trySyncOfflineCatches(USER);

    expect(result).toMatchObject({ status: 'done', remaining: 0, blocked: 0 });
    expect(await getQueue()).toEqual([]);
    expect(mockUpload).not.toHaveBeenCalled();
    expect(server.count('catches', 'insert')).toBe(0);
  });

  it('RÉGRESSION : un élément synchronisé sans aucun média (fichier disparu) est retiré lui aussi', async () => {
    const item = await enqueueCatch({ payload: payload() });
    catches().push({ ...item.payload });
    await updateQueueItem(item.id, { catchSynced: true });

    const result = await trySyncOfflineCatches(USER);

    expect(result).toMatchObject({ status: 'done', remaining: 0 });
    expect(await getQueue()).toEqual([]);
  });

  it('RÉGRESSION : un élément dont il ne reste que des fichiers refusés est signalé « bloqué », sans nouvel essai automatique', async () => {
    // App tuée entre « fichier refusé » et la mise à jour de l'élément : il
    // comptait comme envoyable (réessais sans fin) sans que rien ne soit tenté.
    fs.__addFile(PHOTO_1);
    const item = await enqueueCatch({ payload: payload(), media: [{ uri: PHOTO_1, type: 'photo' }] });
    catches().push({ ...item.payload });
    await updateQueueItem(item.id, (current) => ({
      ...current,
      catchSynced: true,
      blocked: false,
      media: current.media.map((m) => ({ ...m, blocked: true, lastError: 'Payload too large' })),
    }));

    const result = await trySyncOfflineCatches(USER);

    expect(result).toMatchObject({ status: 'done', remaining: 1, blocked: 1 });
    expect(mockUpload).not.toHaveBeenCalled(); // refusé : seulement sur demande
    const [left] = await getQueue();
    expect(left.blocked).toBe(true);
    expect(fs.__hasFile(PHOTO_1)).toBe(true); // le fichier reste sur l'appareil
  });

  it('un passage interrompu par le réseau règle quand même les éléments déjà complets', async () => {
    fs.__addFile(PHOTO_1);
    const done = await enqueueCatch({ payload: payload({ notes: 'complet' }), media: [{ uri: PHOTO_2, type: 'photo' }] });
    catches().push({ ...done.payload });
    await updateQueueItem(done.id, (current) => ({
      ...current,
      catchSynced: true,
      lastAttemptAt: Date.now(), // essayé récemment → après l'autre dans l'ordre d'envoi
      media: current.media.map((m) => ({ ...m, uploaded: true })),
    }));
    const stuck = await enqueueCatch({ payload: payload({ notes: 'photo en panne' }), media: [{ uri: PHOTO_1, type: 'photo' }] });
    mockUpload.mockRejectedValue(new UploadError('Timeout envoi média', 0, true));

    const result = await trySyncOfflineCatches(USER);

    expect(result).toMatchObject({ status: 'interrupted', remaining: 1 });
    expect((await getQueue()).map((i) => i.id)).toEqual([stuck.id]);
  });

  describe('un élément déjà complet est retiré sans attendre le réseau', () => {
    // Retirer un élément dont tout est parti ne demande aucune requête. Avant,
    // ce retrait venait après l'envoi des prises : si le passage s'arrêtait plus
    // tôt, l'élément restait compté « à envoyer » (Réglages, alerte de déconnexion).
    async function completeItemAndWaitingCatch() {
      const complete = await enqueueCatch({ payload: payload({ notes: 'complet' }), media: [{ uri: PHOTO_2, type: 'photo' }] });
      catches().push({ ...complete.payload });
      await updateQueueItem(complete.id, (current) => ({
        ...current,
        catchSynced: true,
        media: current.media.map((m) => ({ ...m, uploaded: true })),
      }));
      const waiting = await enqueueCatch({ payload: payload({ notes: 'à envoyer' }) });
      return waiting;
    }

    it('le serveur ne répond pas : le passage s\'arrête à la première prise, l\'élément complet est déjà retiré', async () => {
      const waiting = await completeItemAndWaitingCatch();
      server.online = false;

      const result = await trySyncOfflineCatches(USER);

      expect(result).toMatchObject({ status: 'interrupted', remaining: 1 });
      expect((await getQueue()).map((i) => i.id)).toEqual([waiting.id]);
    });

    it('aucun réseau : retiré aussi, sans la moindre requête', async () => {
      const waiting = await completeItemAndWaitingCatch();
      net.__setState({ isConnected: false, isInternetReachable: false });

      const result = await trySyncOfflineCatches(USER);

      expect(result).toMatchObject({ status: 'offline', remaining: 1 });
      expect((await getQueue()).map((i) => i.id)).toEqual([waiting.id]);
      expect(server.log).toEqual([]);
    });
  });

  it('un média dont la ligne catch_media existe déjà est reconnu comme envoyé', async () => {
    fs.__addFile(PHOTO_1);
    const item = await enqueueCatch({ payload: payload(), media: [{ uri: PHOTO_1, type: 'photo' }] });
    server.rows('catch_media').push({ id: item.media[0].id, catch_id: item.id });

    const result = await trySyncOfflineCatches(USER);
    expect(result).toMatchObject({ status: 'done', mediaUploaded: 1, remaining: 0 });
    expect(server.rows('catch_media')).toHaveLength(1);
  });
});

describe('synchronisation : météo rétroactive', () => {
  const openMeteo = {
    hourly: {
      time: ['2026-06-01T11:00', '2026-06-01T12:00', '2026-06-01T13:00'],
      temperature_2m: [15, 17.5, 19],
      windspeed_10m: [5, 12, 9],
      winddirection_10m: [90, 181.6, 200],
      weathercode: [0, 3, 61],
    },
  };
  const noWeather = { temperature_c: null, wind_speed_kmh: null, wind_direction_deg: null, weather_conditions: null };

  it('complète la météo d\'une prise saisie sans réseau', async () => {
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => openMeteo })) as unknown as typeof fetch;
    await enqueueCatch({ payload: payload(noWeather) });

    await trySyncOfflineCatches(USER);

    expect(catches()[0]).toMatchObject({
      temperature_c: 17.5,
      wind_speed_kmh: 12,
      wind_direction_deg: 182, // arrondi : la colonne est un entier
      weather_conditions: 'Nuageux',
    });
  });

  it('la prise est envoyée même si le service météo ne répond pas', async () => {
    global.fetch = jest.fn(() => Promise.reject(new Error('timeout'))) as unknown as typeof fetch;
    await enqueueCatch({ payload: payload(noWeather) });

    const result = await trySyncOfflineCatches(USER);

    expect(result).toMatchObject({ status: 'done', synced: 1, remaining: 0 });
    expect(catches()[0].temperature_c).toBeNull();
  });

  it('RÉGRESSION : la météo manquante est complétée à un passage ULTÉRIEUR, même file vide', async () => {
    global.fetch = jest.fn(() => Promise.reject(new Error('timeout'))) as unknown as typeof fetch;
    await enqueueCatch({ payload: payload(noWeather) });
    await trySyncOfflineCatches(USER);
    expect(catches()[0].temperature_c).toBeNull();
    expect(await getQueue()).toEqual([]); // la prise est partie ; seule la météo reste due

    const fetchMock = jest.fn(async () => ({ ok: true, json: async () => openMeteo }));
    global.fetch = fetchMock as unknown as typeof fetch;
    const later = await trySyncOfflineCatches(USER);

    expect(later.status).toBe('empty');
    expect(catches()[0]).toMatchObject({ temperature_c: 17.5, weather_conditions: 'Nuageux' });

    // … une seule fois : plus aucune requête ensuite
    fetchMock.mockClear();
    await trySyncOfflineCatches(USER);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('prise modifiée sans météo (heure changée) : la demande de complément REMPLACE l\'ancienne', async () => {
    // 1) prise envoyée sans météo, service météo injoignable : une demande reste due
    global.fetch = jest.fn(() => Promise.reject(new Error('timeout'))) as unknown as typeof fetch;
    const item = await enqueueCatch({ payload: payload(noWeather) });
    await trySyncOfflineCatches(USER);
    expect(catches()[0].temperature_c).toBeNull();

    // 2) l'utilisateur corrige l'heure de la prise (13 h au lieu de 12 h)
    const edited = { ...(catches()[0] as unknown as CachedCatch), caught_at: '2026-06-01T13:00:00.000Z' };
    server.rows('catches')[0].caught_at = edited.caught_at;
    applyServerCatch(edited, USER);
    await requestWeatherBackfill(edited, USER);

    // 3) le service répond : c'est la météo de 13 h qui est écrite, pas celle de 12 h
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => openMeteo })) as unknown as typeof fetch;
    await trySyncOfflineCatches(USER);

    expect(catches()[0]).toMatchObject({ id: item.id, temperature_c: 19, weather_conditions: 'Pluie' });
  });

  it('RÉGRESSION : une météo déjà présente n\'est jamais écrasée par le complément', async () => {
    global.fetch = jest.fn(() => Promise.reject(new Error('timeout'))) as unknown as typeof fetch;
    await enqueueCatch({ payload: payload(noWeather) });
    await trySyncOfflineCatches(USER);

    // Pendant la recherche météo, l'utilisateur enregistre la prise avec SA météo
    const fetchMock = jest.fn(async () => {
      const withWeather = {
        ...(catches()[0] as unknown as CachedCatch),
        temperature_c: 25, wind_speed_kmh: 3, wind_direction_deg: 10, weather_conditions: 'Ensoleillé',
      };
      Object.assign(server.rows('catches')[0], withWeather);
      applyServerCatch(withWeather, USER);
      return { ok: true, json: async () => openMeteo };
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    await trySyncOfflineCatches(USER);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(catches()[0]).toMatchObject({ temperature_c: 25, weather_conditions: 'Ensoleillé' });

    // … et la demande est close : plus aucune requête ensuite
    fetchMock.mockClear();
    await trySyncOfflineCatches(USER);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('requestWeatherBackfill ne fait rien pour une prise qui a déjà sa météo', async () => {
    const fetchMock = jest.fn(async () => ({ ok: true, json: async () => openMeteo }));
    global.fetch = fetchMock as unknown as typeof fetch;
    await enqueueCatch({ payload: payload() });
    await trySyncOfflineCatches(USER);
    fetchMock.mockClear();

    await requestWeatherBackfill(catches()[0] as unknown as CachedCatch, USER);
    await trySyncOfflineCatches(USER);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('RÉGRESSION : la météo est complétée même si une photo interrompt le passage', async () => {
    const PHOTO = 'file:///documents/offline_media/w1.jpg';
    fs.__addFile(PHOTO);
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => openMeteo })) as unknown as typeof fetch;
    await enqueueCatch({ payload: payload(noWeather), media: [{ uri: PHOTO, type: 'photo' }] });
    mockUpload.mockRejectedValue(new UploadError('Timeout envoi média', 0, true));

    const result = await trySyncOfflineCatches(USER);

    expect(result.status).toBe('interrupted');
    expect(catches()[0]).toMatchObject({ temperature_c: 17.5, wind_speed_kmh: 12 });
  });

  describe('pannes du service météo', () => {
    const BACKLOG_KEY = '@pechelog_weather_backlog_v1';
    const DAY_MS = 24 * 60 * 60 * 1000;
    const backlog = async (): Promise<{ id: string; notedAt?: number }[]> =>
      JSON.parse((await AsyncStorage.getItem(BACKLOG_KEY)) ?? '[]');
    const weatherOk = () => jest.fn(async () => ({ ok: true, json: async () => openMeteo }));

    it('RÉGRESSION : la demande n\'est jamais abandonnée pour des pannes, même nombreuses', async () => {
      // Au lac : « connecté » mais rien ne passe. Chaque passage échouait et, au
      // 8e, la demande était supprimée : la prise restait sans météo pour toujours.
      await enqueueCatch({ payload: payload(noWeather) });
      const failures = [
        () => Promise.reject(new Error('Network request failed')),
        () => Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), // délai dépassé
        async () => ({ ok: false, status: 503, json: async () => ({}) }),
        async () => ({ ok: false, status: 429, json: async () => ({}) }),
        async () => ({ ok: false, status: 408, json: async () => ({}) }),
      ];
      for (let pass = 0; pass < 12; pass++) {
        global.fetch = jest.fn(failures[pass % failures.length]) as unknown as typeof fetch;
        const result = await trySyncOfflineCatches(USER);
        expect(result.weatherLeft).toBe(1);
      }
      expect(await backlog()).toHaveLength(1);

      global.fetch = weatherOk() as unknown as typeof fetch;
      const result = await trySyncOfflineCatches(USER);

      expect(catches()[0]).toMatchObject({ temperature_c: 17.5, weather_conditions: 'Nuageux' });
      expect(result.weatherLeft).toBe(0);
      expect(await backlog()).toEqual([]);
    });

    it('RÉGRESSION : une écriture de la météo qui échoue sur le réseau ne fait pas non plus abandonner', async () => {
      global.fetch = weatherOk() as unknown as typeof fetch;
      await enqueueCatch({ payload: payload(noWeather) });
      for (let pass = 0; pass < 10; pass++) {
        server.failures.push({
          table: 'catches',
          op: 'update',
          result: { data: null, error: { message: 'TypeError: Network request failed', code: '' }, status: 0 },
        });
        await trySyncOfflineCatches(USER);
      }
      expect(catches()[0].temperature_c).toBeNull();
      expect(await backlog()).toHaveLength(1);

      await trySyncOfflineCatches(USER);

      expect(catches()[0]).toMatchObject({ temperature_c: 17.5 });
    });

    it('une demande qui échoue passe en fin de liste : elle ne retient pas les autres', async () => {
      const failing = await enqueueCatch({ payload: payload({ ...noWeather, latitude: 48.25, notes: 'A' }) });
      const fine = await enqueueCatch({ payload: payload({ ...noWeather, latitude: 46.75, notes: 'B' }) });
      const fetchMock = jest.fn(async (url: string) => {
        if (url.includes('latitude=48.25')) throw new Error('Network request failed');
        return { ok: true, json: async () => openMeteo };
      });
      global.fetch = fetchMock as unknown as typeof fetch;

      // 1er passage : A échoue → on s'arrête là pour la météo
      const first = await trySyncOfflineCatches(USER);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(first.weatherLeft).toBe(2);
      expect((await backlog()).map((t) => t.id)).toEqual([fine.id, failing.id]);

      // 2e passage : B passe en premier
      const second = await trySyncOfflineCatches(USER);
      expect(catches().find((r) => r.id === fine.id)).toMatchObject({ temperature_c: 17.5 });
      expect(catches().find((r) => r.id === failing.id)).toMatchObject({ temperature_c: null });
      expect(second.weatherLeft).toBe(1);
      expect((await backlog()).map((t) => t.id)).toEqual([failing.id]);
    });

    it('une erreur inattendue pendant la recherche ne fait perdre ni le résultat des prises, ni la demande', async () => {
      // Étape secondaire : son échec, quel qu'il soit, vaut une panne passagère.
      jest.spyOn(weatherHistory, 'fetchWeatherAtTime').mockRejectedValueOnce(new Error('réponse inattendue'));
      global.fetch = weatherOk() as unknown as typeof fetch;
      await enqueueCatch({ payload: payload(noWeather) });

      const result = await trySyncOfflineCatches(USER);

      expect(result).toMatchObject({ status: 'done', synced: 1, remaining: 0, weatherLeft: 1 });
      expect(await backlog()).toHaveLength(1);

      await trySyncOfflineCatches(USER);
      expect(catches()[0]).toMatchObject({ temperature_c: 17.5 });
    });

    it('une demande est abandonnée 30 jours après avoir été notée, pas avant', async () => {
      const start = Date.parse('2026-06-02T12:00:00.000Z');
      const now = jest.spyOn(Date, 'now').mockReturnValue(start);
      global.fetch = jest.fn(() => Promise.reject(new Error('timeout'))) as unknown as typeof fetch;
      await enqueueCatch({ payload: payload(noWeather) });
      await trySyncOfflineCatches(USER);
      expect((await backlog())[0].notedAt).toBe(start);

      // 29 jours plus tard : toujours tentée
      now.mockReturnValue(start + 29 * DAY_MS);
      const stillTried = jest.fn(() => Promise.reject(new Error('timeout')));
      global.fetch = stillTried as unknown as typeof fetch;
      await trySyncOfflineCatches(USER);
      expect(stillTried).toHaveBeenCalledTimes(1);
      expect(await backlog()).toHaveLength(1);

      // 31 jours : abandonnée sans requête
      now.mockReturnValue(start + 31 * DAY_MS);
      const tooLate = weatherOk();
      global.fetch = tooLate as unknown as typeof fetch;
      const result = await trySyncOfflineCatches(USER);

      expect(tooLate).not.toHaveBeenCalled();
      expect(result.weatherLeft).toBe(0);
      expect(await backlog()).toEqual([]);
      expect(catches()[0].temperature_c).toBeNull();
    });

    it('MISE À JOUR : une demande écrite par la version précédente (compteur d\'essais, pas de date) est reprise et datée', async () => {
      const start = Date.parse('2026-06-02T12:00:00.000Z');
      const now = jest.spyOn(Date, 'now').mockReturnValue(start);
      const row = { ...payload(noWeather), id: '11111111-1111-4111-8111-111111111111' };
      delete (row as { local_id?: unknown }).local_id;
      catches().push(row);
      await AsyncStorage.setItem(BACKLOG_KEY, JSON.stringify([
        { id: row.id, userId: USER, latitude: row.latitude, longitude: row.longitude, caught_at: row.caught_at, tries: 7 },
      ]));

      // 8e échec : l'ancienne version supprimait la demande ici
      global.fetch = jest.fn(() => Promise.reject(new Error('timeout'))) as unknown as typeof fetch;
      const failed = await trySyncOfflineCatches(USER);
      expect(failed.weatherLeft).toBe(1);
      expect((await backlog())[0]).toMatchObject({ id: row.id, notedAt: start });

      // Les 30 jours comptent à partir de ce premier passage
      now.mockReturnValue(start + 20 * DAY_MS);
      global.fetch = weatherOk() as unknown as typeof fetch;
      await trySyncOfflineCatches(USER);

      expect(catches()[0]).toMatchObject({ temperature_c: 17.5, weather_conditions: 'Nuageux' });
      expect(await backlog()).toEqual([]);
    });
  });

  it('ne met pas de météo sur un « Site prometteur »', async () => {
    const fetchMock = jest.fn(async () => ({ ok: true, json: async () => openMeteo }));
    global.fetch = fetchMock as unknown as typeof fetch;
    await enqueueCatch({ payload: payload({ ...noWeather, species: 'Site prometteur' }) });

    await trySyncOfflineCatches(USER);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(catches()[0].temperature_c).toBeNull();
  });
});
