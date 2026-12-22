import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';

import { server } from './helpers/fakeSupabase';

jest.mock('@/lib/supabase', () => require('./helpers/fakeSupabase'));
jest.mock('@/lib/uploadMedia', () => ({ uploadFileToStorage: jest.fn() }));

import { createUserLure, getCachedLures, syncPendingLures } from '@/lib/lureStorage';
import { attachLurePhoto, isLocalLurePhoto } from '@/lib/uploadLureMedia';
import { uploadFileToStorage } from '@/lib/uploadMedia';

// Photo d'un leurre : le leurre est créé d'abord (utilisable tout de suite),
// la photo est envoyée ensuite. Une photo qui n'a pas pu partir n'est jamais
// annoncée comme enregistrée.

const net = NetInfo as unknown as { __setState: (s: object) => void; __reset: () => void };
const upload = uploadFileToStorage as jest.Mock;
const USER = 'user-1';
const PHOTO = 'file:///data/user/0/com.pechelog.app/cache/ImagePicker/leurre.jpg';
const serverLures = () => server.rows('user_lures');
const goOffline = () => net.__setState({ isConnected: false, isInternetReachable: false });
const goOnline = () => net.__setState({ isConnected: true, isInternetReachable: true });
const input = { name: 'Cuillère maison', size: null, color: null, notes: null };

beforeEach(async () => {
  await AsyncStorage.clear();
  server.reset();
  net.__reset();
  upload.mockReset();
  upload.mockResolvedValue(undefined);
});

describe('photo d\'un leurre', () => {
  it('reconnaît une photo de l\'appareil (à envoyer) d\'une photo déjà en ligne', () => {
    expect(isLocalLurePhoto(PHOTO)).toBe(true);
    expect(isLocalLurePhoto('content://media/external/images/media/42')).toBe(true);
    expect(isLocalLurePhoto('https://xyz.supabase.co/storage/v1/object/public/catch-media/a.jpg')).toBe(false);
    expect(isLocalLurePhoto(null)).toBe(false);
    expect(isLocalLurePhoto(undefined)).toBe(false);
  });

  it('en ligne : la photo est envoyée puis inscrite sur le leurre (serveur + liste locale)', async () => {
    const created = (await createUserLure(USER, input))!;

    const withPhoto = await attachLurePhoto(USER, created, PHOTO);

    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0][0]).toBe(PHOTO);
    expect(upload.mock.calls[0][1]).toMatch(new RegExp(`^lures/${USER}/\\d+\\.jpg$`));
    expect(withPhoto?.photo_url).toContain('/catch-media/lures/user-1/');
    expect(serverLures()[0].photo_url).toBe(withPhoto?.photo_url);
    expect((await getCachedLures(USER))[0].photo_url).toBe(withPhoto?.photo_url);
  });

  it('hors-ligne : rien n\'est tenté, le leurre reste utilisable sans photo', async () => {
    goOffline();
    const created = (await createUserLure(USER, input))!;

    expect(await attachLurePhoto(USER, created, PHOTO)).toBeNull();

    expect(upload).not.toHaveBeenCalled();
    expect((await getCachedLures(USER))[0]).toMatchObject({ name: 'Cuillère maison', photo_url: null, pending: true });
  });

  it('envoi de la photo en échec : null (l\'écran prévient), le leurre n\'est pas modifié', async () => {
    const created = (await createUserLure(USER, input))!;
    upload.mockRejectedValue(new Error('Network request failed'));

    expect(await attachLurePhoto(USER, created, PHOTO)).toBeNull();

    expect(serverLures()[0].photo_url).toBeNull();
    expect((await getCachedLures(USER))[0].photo_url).toBeNull();
  });

  it('photo envoyée mais leurre non mis à jour sur le serveur : null, pas de fausse photo locale', async () => {
    const created = (await createUserLure(USER, input))!;
    server.failures.push({
      table: 'user_lures', op: 'update',
      result: { data: null, error: { message: 'TypeError: Network request failed', code: '' }, status: 0 },
    });

    expect(await attachLurePhoto(USER, created, PHOTO)).toBeNull();

    // Sinon la photo aurait disparu « toute seule » au rafraîchissement suivant
    expect((await getCachedLures(USER))[0].photo_url).toBeNull();
  });

  it('leurre encore en attente : la photo est gardée avec lui et part au moment de son envoi', async () => {
    server.online = false; // signal faible : la création reste locale
    const created = (await createUserLure(USER, input))!;
    expect(created.pending).toBe(true);
    server.online = true;

    const withPhoto = await attachLurePhoto(USER, created, PHOTO);
    expect(withPhoto?.photo_url).toBeTruthy();
    expect(serverLures()).toHaveLength(0); // le leurre n'est pas encore sur le serveur

    expect(await syncPendingLures(USER)).toBe(true);
    expect(serverLures()[0]).toMatchObject({ id: created.id, photo_url: withPhoto?.photo_url });
  });
});
