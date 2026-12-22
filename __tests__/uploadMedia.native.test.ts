// Envoi NATIF des photos/vidéos (branche iOS / Android de lib/uploadMedia.ts).
// Le module système de fichiers est simulé : on vérifie la requête construite
// et la façon dont chaque réponse du Storage est interprétée.

import * as FileSystem from 'expo-file-system/legacy';
import { Platform } from 'react-native';

import { server } from './helpers/fakeSupabase';

jest.mock('@/lib/supabase', () => require('./helpers/fakeSupabase'));

import { uploadLureMedia } from '@/lib/uploadLureMedia';
import { UploadError, contentTypeForPath, storageErrorStatus, uploadMediaFile } from '@/lib/uploadMedia';

const createUploadTask = FileSystem.createUploadTask as unknown as jest.Mock;
const LOCAL = 'file:///documents/offline_media/11111111-1111-4111-8111-111111111111.jpg';

function respondWith(status: number, body = '') {
  const cancelAsync = jest.fn(async () => undefined);
  createUploadTask.mockImplementation(() => ({ uploadAsync: async () => ({ status, body, headers: {} }), cancelAsync }));
  return cancelAsync;
}

beforeEach(() => {
  server.reset();
  createUploadTask.mockReset();
});

it('ces tests exercent bien la branche mobile', () => {
  expect(Platform.OS).not.toBe('web');
});

describe('envoi natif : requête construite', () => {
  it('envoie le fichier en binaire vers le bon objet du Storage, avec le jeton de l\'utilisateur', async () => {
    respondWith(200, '{"Key":"catch-media/x"}');

    const { storagePath } = await uploadMediaFile(LOCAL, 'user-1', 'catch-1', 'photo', 'media-1');

    expect(storagePath).toBe('user-1/catch-1/media-1.jpg');
    expect(createUploadTask).toHaveBeenCalledTimes(1);
    const [url, fileUri, options] = createUploadTask.mock.calls[0];
    expect(url).toBe('https://fake.supabase.co/storage/v1/object/catch-media/user-1/catch-1/media-1.jpg');
    expect(fileUri).toBe(LOCAL);
    expect(options.httpMethod).toBe('POST');
    expect(options.uploadType).toBe(FileSystem.FileSystemUploadType.BINARY_CONTENT);
    expect(options.headers).toMatchObject({
      Authorization: 'Bearer jwt',
      apikey: 'anon-key',
      'Content-Type': 'image/jpeg',
      'x-upsert': 'false',
    });
  });

  it('le chemin est déterministe : rejouer l\'envoi vise le même objet', async () => {
    respondWith(200);
    const first = await uploadMediaFile(LOCAL, 'user-1', 'catch-1', 'photo', 'media-1');
    const second = await uploadMediaFile(LOCAL, 'user-1', 'catch-1', 'photo', 'media-1');
    expect(second.storagePath).toBe(first.storagePath);
  });

  it('photo d\'un leurre : même envoi natif, mais vers le bucket public des leurres et le dossier de l\'utilisateur', async () => {
    respondWith(200, '{"Key":"lure-media/x"}');

    const { storagePath } = await uploadLureMedia('file:///cache/ImagePicker/leurre.png', 'user-1');

    // Chemin accepté par la base : lures/<userId>/<horodatage>-<6 caractères>.jpg
    expect(storagePath).toMatch(/^lures\/user-1\/\d+-[a-z0-9]{6}\.jpg$/);
    const [url, fileUri, options] = createUploadTask.mock.calls[0];
    // Jamais dans catch-media : ce bucket est privé et n'accepte que le dossier <userId>/…
    expect(url).toBe(`https://fake.supabase.co/storage/v1/object/lure-media/${storagePath}`);
    expect(fileUri).toBe('file:///cache/ImagePicker/leurre.png');
    // Le type envoyé est celui du fichier choisi (ici PNG) : le bucket n'accepte que des images
    expect(options.headers).toMatchObject({ Authorization: 'Bearer jwt', 'Content-Type': 'image/png' });
  });

  it('conserve l\'extension et le type d\'une vidéo iOS (.mov)', async () => {
    respondWith(200);
    const { storagePath } = await uploadMediaFile('file:///documents/offline_media/v.mov', 'u', 'c', 'video', 'm');
    expect(storagePath).toBe('u/c/m.mov');
    expect(createUploadTask.mock.calls[0][2].headers['Content-Type']).toBe('video/quicktime');
    expect(contentTypeForPath('x.mp4', 'application/octet-stream')).toBe('video/mp4');
  });
});

describe('envoi natif : interprétation des réponses', () => {
  it('« Duplicate » = l\'objet existe déjà = envoi déjà réussi', async () => {
    respondWith(400, '{"statusCode":"409","error":"Duplicate","message":"The resource already exists"}');
    await expect(uploadMediaFile(LOCAL, 'u', 'c', 'photo', 'm')).resolves.toEqual({ storagePath: 'u/c/m.jpg' });
  });

  it.each([
    [401, 'jeton expiré'],
    [403, 'jeton refusé'],
    [429, 'trop de requêtes'],
    [500, 'erreur serveur'],
    [503, 'service indisponible'],
  ])('HTTP %i (%s) → à réessayer plus tard', async (status) => {
    respondWith(status, 'erreur');
    const error = await uploadMediaFile(LOCAL, 'u', 'c', 'photo', 'm').catch((e) => e);
    expect(error).toBeInstanceOf(UploadError);
    expect(error.transient).toBe(true);
    expect(error.status).toBe(status);
  });

  it('HTTP 413 (fichier trop gros) → refus définitif', async () => {
    respondWith(413, 'Payload too large');
    const error = await uploadMediaFile(LOCAL, 'u', 'c', 'photo', 'm').catch((e) => e);
    expect(error).toBeInstanceOf(UploadError);
    expect(error.transient).toBe(false);
  });

  // Le Storage de Supabase répond presque toutes ses erreurs en HTTP 400 et met
  // le vrai code dans le corps. Se fier au seul code HTTP faisait passer un
  // jeton expiré pour un refus définitif — et la photo était abandonnée.
  it.each([
    ['403', 'jwt expired'],
    ['423', 'resource locked'],
    ['503', 'database unavailable'],
  ])('RÉGRESSION : HTTP 400 dont le corps dit %s (%s) → à réessayer', async (statusCode, message) => {
    respondWith(400, JSON.stringify({ statusCode, error: 'x', message }));
    const error = await uploadMediaFile(LOCAL, 'u', 'c', 'photo', 'm').catch((e) => e);
    expect(error).toBeInstanceOf(UploadError);
    expect(error.transient).toBe(true);
    expect(error.status).toBe(Number(statusCode));
    expect(error.message).toContain(message);
  });

  it('HTTP 400 dont le corps dit 413 (fichier trop volumineux) → refus, avec le motif', async () => {
    respondWith(400, '{"statusCode":"413","error":"Payload too large","message":"The object exceeded the maximum allowed size"}');
    const error = await uploadMediaFile(LOCAL, 'u', 'c', 'video', 'm').catch((e) => e);
    expect(error).toBeInstanceOf(UploadError);
    expect(error.transient).toBe(false);
    expect(error.status).toBe(413);
    expect(error.message).toContain('maximum allowed size');
  });

  it('un corps non JSON (proxy, page d\'erreur) : on se fie au code HTTP', () => {
    expect(storageErrorStatus(502, '<html>Bad gateway</html>')).toBe(502);
    expect(storageErrorStatus(400, '')).toBe(400);
    expect(storageErrorStatus(400, '{"statusCode":"n/a"}')).toBe(400);
  });

  it('coupure réseau pendant l\'envoi → à réessayer', async () => {
    createUploadTask.mockImplementation(() => ({
      uploadAsync: async () => { throw new Error('Network request failed'); },
      cancelAsync: jest.fn(),
    }));
    const error = await uploadMediaFile(LOCAL, 'u', 'c', 'photo', 'm').catch((e) => e);
    expect(error).toBeInstanceOf(UploadError);
    expect(error.transient).toBe(true);
  });

  it('sans session : rien n\'est envoyé, à réessayer', async () => {
    server.sessionUserId = null;
    const error = await uploadMediaFile(LOCAL, 'u', 'c', 'photo', 'm').catch((e) => e);
    expect(error).toBeInstanceOf(UploadError);
    expect(error.transient).toBe(true);
    expect(createUploadTask).not.toHaveBeenCalled();
  });

  it('un envoi qui n\'avance pas du tout est ANNULÉ après 2 minutes (il ne peut plus bloquer la synchro)', async () => {
    jest.useFakeTimers();
    try {
      let finish: (value: undefined) => void = () => undefined;
      const cancelAsync = jest.fn(async () => { finish(undefined); });
      createUploadTask.mockImplementation(() => ({
        uploadAsync: () => new Promise<undefined>((resolve) => { finish = resolve; }),
        cancelAsync,
      }));

      const pending = uploadMediaFile(LOCAL, 'u', 'c', 'photo', 'm').catch((e) => e);
      await jest.advanceTimersByTimeAsync(119_000);
      expect(cancelAsync).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(2_000);

      const error = await pending;
      expect(cancelAsync).toHaveBeenCalledTimes(1);
      expect(error).toBeInstanceOf(UploadError);
      expect(error.transient).toBe(true);
      expect(error.message).toContain('Timeout');
    } finally {
      jest.useRealTimers();
    }
  });
  it('RÉGRESSION : un envoi lent mais qui AVANCE n\'est pas annulé ; il l\'est une minute après le dernier octet', async () => {
    jest.useFakeTimers();
    try {
      let finish: (value: undefined) => void = () => undefined;
      let onProgress: (p: { totalBytesSent: number; totalBytesExpectedToSend: number }) => void = () => undefined;
      const cancelAsync = jest.fn(async () => { finish(undefined); });
      createUploadTask.mockImplementation((_url: string, _uri: string, _options: unknown, callback: typeof onProgress) => {
        onProgress = callback;
        return { uploadAsync: () => new Promise<undefined>((resolve) => { finish = resolve; }), cancelAsync };
      });

      const pending = uploadMediaFile(LOCAL, 'u', 'c', 'video', 'm').catch((e) => e);

      // Vidéo de 30 Mo sur un réseau faible : 5 minutes, un peu de données toutes les 20 s
      for (let step = 1; step <= 15; step++) {
        await jest.advanceTimersByTimeAsync(20_000);
        onProgress({ totalBytesSent: step * 1_000_000, totalBytesExpectedToSend: 30_000_000 });
      }
      expect(cancelAsync).not.toHaveBeenCalled(); // avant : annulé à 2 min, à chaque essai

      // Puis plus un octet : annulé 60 s après le dernier
      await jest.advanceTimersByTimeAsync(55_000);
      expect(cancelAsync).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(10_000);
      expect(cancelAsync).toHaveBeenCalledTimes(1);

      const error = await pending;
      expect(error).toBeInstanceOf(UploadError);
      expect(error.transient).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
