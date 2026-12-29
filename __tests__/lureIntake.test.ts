// Import de photos de leurres : la file d'envoi (lib/lureIntake.ts).
//  • une photo choisie est préparée (réduite, réenregistrée) puis mise à l'abri
//    sur l'appareil AVANT tout appel réseau : elle ne peut plus être perdue ;
//  • l'envoi reprend là où il s'est arrêté, sans doublon ;
//  • une panne arrête le passage ; un refus du serveur marque la photo, qui reste visible ;
//  • la photo d'origine (avec les données de l'appareil) n'est jamais envoyée.

import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import * as FileSystem from 'expo-file-system/legacy';

import { server } from './helpers/fakeSupabase';

jest.mock('@/lib/supabase', () => require('./helpers/fakeSupabase'));
jest.mock('@/lib/uploadMedia', () => ({
  ...jest.requireActual('@/lib/uploadMedia'),
  uploadFileToStorage: jest.fn(),
}));

import type { LurePhotoDraft } from '@/lib/lureDrafts';
import {
  addPhotosToLureIntake,
  getLureIntake,
  lureIntakePath,
  processLureIntake,
  removeLureIntakeItem,
  resetLureIntakeForTests,
  retryLureIntakeItem,
  subscribeLureIntake,
  type IntakeEvent,
} from '@/lib/lureIntake';
import { LURE_PHOTO_MAX_EDGE } from '@/lib/lurePhoto';
import { UploadError, uploadFileToStorage } from '@/lib/uploadMedia';
import { isUuid } from '@/lib/uuid';

const net = NetInfo as unknown as { __setState: (s: object) => void; __reset: () => void };
const fs = FileSystem as unknown as {
  __addFile: (uri: string) => void;
  __hasFile: (uri: string) => boolean;
  __reset: () => void;
};
const manipulator = jest.requireMock('expo-image-manipulator') as {
  __calls: { uri: string; resize: { width?: number; height?: number } | null; options: { format?: string; compress?: number } }[];
  __setSize: (uri: string, width: number, height: number) => void;
  __failOn: (uri: string) => void;
  __reset: () => void;
};
const upload = uploadFileToStorage as jest.Mock;

const USER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const GALLERY = 'file:///cache/ImagePicker/';
const photo = (n: number) => `${GALLERY}photo-${n}.jpg`;

const NETWORK_FAILURE = {
  data: null,
  error: { message: 'TypeError: Network request failed', code: '' },
  status: 0,
};

/** Le serveur a le script de la Phase 2 : create_lure_draft range un brouillon. */
function installDrafts() {
  server.rpc.create_lure_draft = (args) => {
    const path = String(args.p_storage_path);
    const rows = server.rows('lure_images');
    let row = rows.find((r) => r.storage_path === path);
    if (!row) {
      row = {
        id: `img-${rows.length + 1}`,
        user_id: server.sessionUserId,
        lure_id: null,
        status: 'draft',
        storage_path: path,
        ai_status: 'none',
        ai_suggestion: null,
        ai_model: null,
        ai_attempts: 0,
        ai_requested_at: null,
        suggested_lure_id: null,
        created_at: `2026-12-28T10:00:${String(rows.length).padStart(2, '0')}Z`,
        updated_at: '2026-12-28T10:00:00Z',
      };
      rows.push(row);
    }
    return { data: { ...row }, error: null, status: 200 };
  };
}

/** Choisit des photos : le sélecteur les a copiées dans le cache de l'app. */
async function pick(count: number, userId = USER) {
  const photos = Array.from({ length: count }, (_, i) => {
    const uri = photo(i + 1);
    fs.__addFile(uri);
    fs.__addFile(`${uri}.prepared.jpg`); // ce que la préparation écrit
    return { uri, width: 3000, height: 4000 };
  });
  return addPhotosToLureIntake(userId, photos);
}

beforeEach(async () => {
  await AsyncStorage.clear();
  server.reset();
  server.sessionUserId = USER;
  net.__reset();
  fs.__reset();
  manipulator.__reset();
  resetLureIntakeForTests();
  upload.mockReset();
  upload.mockResolvedValue(undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  resetLureIntakeForTests();
  jest.restoreAllMocks();
});

describe('import de photos : ajout à la file', () => {
  it('chaque photo est réduite, réenregistrée en JPEG, copiée sur l\'appareil et inscrite — sans aucun appel réseau', async () => {
    net.__setState({ isConnected: false, isInternetReachable: false });

    const result = await pick(3);

    expect(result).toEqual({ added: 3, failed: 0 });
    const items = await getLureIntake(USER);
    expect(items).toHaveLength(3);
    for (const item of items) {
      expect(isUuid(item.id)).toBe(true);
      expect(item.uri).toBe(`file:///documents/offline_media/${item.id}.jpg`);
      expect(fs.__hasFile(item.uri)).toBe(true);
      expect(item).toMatchObject({ userId: USER, attempts: 0 });
    }
    // Photo en portrait 3000 × 4000 : c'est la hauteur qui est ramenée à 1024
    expect(manipulator.__calls).toHaveLength(3);
    expect(manipulator.__calls[0]).toMatchObject({
      uri: photo(1),
      resize: { height: LURE_PHOTO_MAX_EDGE },
      options: { format: 'jpeg' },
    });
    expect(upload).not.toHaveBeenCalled();
    expect(server.log).toEqual([]);
  });

  it('paysage : la largeur est ramenée à 1024 ; une petite photo n\'est pas agrandie', async () => {
    fs.__addFile(photo(1));
    fs.__addFile(`${photo(1)}.prepared.jpg`);
    fs.__addFile(photo(2));
    fs.__addFile(`${photo(2)}.prepared.jpg`);
    manipulator.__setSize(photo(1), 4000, 3000);
    manipulator.__setSize(photo(2), 800, 600);

    await addPhotosToLureIntake(USER, [
      { uri: photo(1), width: 4000, height: 3000 },
      { uri: photo(2), width: 800, height: 600 },
    ]);

    expect(manipulator.__calls[0].resize).toEqual({ width: LURE_PHOTO_MAX_EDGE });
    expect(manipulator.__calls[1].resize).toBeNull(); // réenregistrée, pas agrandie
  });

  it('dimensions inconnues : la photo est d\'abord mesurée', async () => {
    fs.__addFile(photo(1));
    fs.__addFile(`${photo(1)}.prepared.jpg`);
    manipulator.__setSize(photo(1), 6000, 2000);

    await addPhotosToLureIntake(USER, [{ uri: photo(1) }]);

    expect(manipulator.__calls[0].resize).toEqual({ width: LURE_PHOTO_MAX_EDGE });
  });

  it('les fichiers temporaires (copie du sélecteur, photo préparée) sont supprimés une fois la photo à l\'abri', async () => {
    await pick(1);

    expect(fs.__hasFile(photo(1))).toBe(false);
    expect(fs.__hasFile(`${photo(1)}.prepared.jpg`)).toBe(false);
    expect(fs.__hasFile((await getLureIntake(USER))[0].uri)).toBe(true);
  });

  it('RÈGLE : une photo illisible n\'entre pas dans la file — sa version d\'origine n\'est jamais envoyée', async () => {
    fs.__addFile(photo(1));
    fs.__addFile(photo(2));
    fs.__addFile(`${photo(2)}.prepared.jpg`);
    manipulator.__failOn(photo(1));
    manipulator.__setSize(photo(2), 100, 100);

    const result = await addPhotosToLureIntake(USER, [{ uri: photo(1) }, { uri: photo(2), width: 100, height: 100 }]);
    await processLureIntake(USER);

    expect(result).toEqual({ added: 1, failed: 1 });
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0][0]).not.toContain('photo-1');
  });

  it('la progression est annoncée photo par photo', async () => {
    const progress: [number, number][] = [];
    const photos = [1, 2, 3].map((n) => {
      fs.__addFile(photo(n));
      fs.__addFile(`${photo(n)}.prepared.jpg`);
      manipulator.__setSize(photo(n), 10, 10);
      return { uri: photo(n), width: 10, height: 10 };
    });

    await addPhotosToLureIntake(USER, photos, (done, total) => progress.push([done, total]));

    expect(progress).toEqual([[1, 3], [2, 3], [3, 3]]);
  });
});

describe('import de photos : le stockage de l\'appareil ne répond pas', () => {
  const QUEUE_KEY = '@pechelog_lure_intake_v1';
  // Le stockage de test est déjà une doublure : on remplace son comportement, puis on le rend.
  const setItem = AsyncStorage.setItem as unknown as jest.Mock;
  const removeItem = AsyncStorage.removeItem as unknown as jest.Mock;
  const realSet = setItem.getMockImplementation() as (key: string, value: string) => Promise<void>;
  const realRemove = removeItem.getMockImplementation() as (key: string) => Promise<void>;

  afterEach(() => {
    setItem.mockImplementation(realSet);
    removeItem.mockImplementation(realRemove);
  });

  /** Les écritures de la file échouent (stockage plein) ; le reste du stockage fonctionne. */
  function breakQueueWrites() {
    setItem.mockImplementation((key: string, value: string) =>
      key === QUEUE_KEY ? Promise.reject(new Error('stockage plein')) : realSet(key, value),
    );
    removeItem.mockImplementation((key: string) =>
      key === QUEUE_KEY ? Promise.reject(new Error('stockage plein')) : realRemove(key),
    );
  }

  it('RÈGLE : une photo qui n\'a pas pu être inscrite dans la file n\'est pas annoncée comme ajoutée', async () => {
    fs.__addFile(photo(1));
    fs.__addFile(`${photo(1)}.prepared.jpg`);
    breakQueueWrites();

    const result = await addPhotosToLureIntake(USER, [{ uri: photo(1), width: 3000, height: 4000 }]);

    expect(result).toEqual({ added: 0, failed: 1 });
    expect(await getLureIntake(USER)).toEqual([]);
  });

  it('régression à éviter : si la file ne peut plus être réécrite, la photo n\'est pas renvoyée en boucle', async () => {
    installDrafts();
    await pick(2);
    expect(await getLureIntake(USER)).toHaveLength(2);
    breakQueueWrites(); // les photos envoyées ne pourront pas être retirées de la file

    const run = await processLureIntake(USER);

    // Un envoi par photo dans ce passage, pas davantage ; on y reviendra plus tard
    expect(upload).toHaveBeenCalledTimes(2);
    expect(run).toMatchObject({ sent: 2, left: 2 });
    expect(server.rows('lure_images')).toHaveLength(2); // rejouable : pas de doublon côté serveur
  });
});

describe('import de photos : envoi', () => {
  it('chaque photo part dans MON dossier du bucket public des leurres, puis devient un brouillon', async () => {
    installDrafts();
    await pick(2);
    const [first, second] = await getLureIntake(USER);
    const events: IntakeEvent[] = [];
    const stop = subscribeLureIntake((e) => events.push(e));

    const run = await processLureIntake(USER);
    stop();

    expect(run).toEqual({ sent: 2, left: 0, stopped: null });
    expect(upload).toHaveBeenCalledTimes(2);
    expect(upload.mock.calls[0]).toEqual([first.uri, `lures/${USER}/${first.id}.jpg`, 'image/jpeg', 'lure-media']);
    expect(upload.mock.calls[1][1]).toBe(lureIntakePath(second));
    expect(server.rows('lure_images').map((r) => r.storage_path)).toEqual([lureIntakePath(first), lureIntakePath(second)]);
    // La file est vide et les copies locales sont supprimées
    expect(await getLureIntake(USER)).toEqual([]);
    expect(fs.__hasFile(first.uri)).toBe(false);
    // L'app est prévenue de chaque nouveau brouillon
    const drafts = events.filter((e): e is { type: 'draft'; draft: LurePhotoDraft } => e.type === 'draft');
    expect(drafts.map((e) => e.draft.storage_path)).toEqual([lureIntakePath(first), lureIntakePath(second)]);
  });

  it('sans réseau : rien n\'est tenté, tout attend', async () => {
    installDrafts();
    await pick(2);
    net.__setState({ isConnected: false, isInternetReachable: false });

    const run = await processLureIntake(USER);

    expect(run).toEqual({ sent: 0, left: 2, stopped: 'offline' });
    expect(upload).not.toHaveBeenCalled();
    expect(await getLureIntake(USER)).toHaveLength(2);
  });

  it('coupure pendant un envoi : le passage s\'arrête, puis reprend SANS doublon (même nom de fichier)', async () => {
    installDrafts();
    await pick(3);
    const items = await getLureIntake(USER);
    upload
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new UploadError('Network request failed', 0, true));

    const first = await processLureIntake(USER);

    expect(first).toEqual({ sent: 1, left: 2, stopped: 'network' });
    expect((await getLureIntake(USER)).map((i) => i.id)).toEqual([items[1].id, items[2].id]);

    const second = await processLureIntake(USER);

    expect(second).toEqual({ sent: 2, left: 0, stopped: null });
    // La 2e photo a été envoyée deux fois, vers le MÊME chemin : le stockage n'en garde qu'une
    const paths = upload.mock.calls.map((c) => c[1]);
    expect(paths).toEqual([items[0], items[1], items[1], items[2]].map(lureIntakePath));
    expect(server.rows('lure_images')).toHaveLength(3);
  });

  it('une coupure, même répétée, ne fait jamais abandonner une photo', async () => {
    installDrafts();
    await pick(1);
    upload.mockRejectedValue(new UploadError('Network request failed', 0, true));

    for (let i = 0; i < 12; i += 1) await processLureIntake(USER);

    const [item] = await getLureIntake(USER);
    expect(item.error).toBeUndefined();
    expect(item.attempts).toBe(0);
  });

  it('le stockage refuse le fichier : la photo est signalée, les suivantes partent quand même', async () => {
    installDrafts();
    await pick(3);
    const items = await getLureIntake(USER);
    upload.mockRejectedValueOnce(new UploadError('Storage 413: trop volumineux', 413, false));

    const run = await processLureIntake(USER);

    expect(run).toEqual({ sent: 2, left: 0, stopped: null });
    const left = await getLureIntake(USER);
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ id: items[0].id, error: 'refused' });
    expect(fs.__hasFile(left[0].uri)).toBe(true); // la photo reste sur l'appareil
  });

  it('un refus « réessayez plus tard » qui se répète finit par signaler la photo (pas de boucle sans fin)', async () => {
    installDrafts();
    await pick(1);
    upload.mockRejectedValue(new UploadError('Storage 403: Unauthorized', 403, true));

    for (let i = 0; i < 7; i += 1) await processLureIntake(USER);
    expect((await getLureIntake(USER))[0]).toMatchObject({ attempts: 7 });
    expect((await getLureIntake(USER))[0].error).toBeUndefined();

    await processLureIntake(USER);

    expect((await getLureIntake(USER))[0]).toMatchObject({ attempts: 8, error: 'refused' });
    expect(upload).toHaveBeenCalledTimes(8);
  });

  it('la copie locale a disparu : la photo est signalée, rien n\'est envoyé pour elle', async () => {
    installDrafts();
    await pick(1);
    const [item] = await getLureIntake(USER);
    await FileSystem.deleteAsync(item.uri);

    const run = await processLureIntake(USER);

    expect(run).toEqual({ sent: 0, left: 0, stopped: null });
    expect(upload).not.toHaveBeenCalled();
    expect((await getLureIntake(USER))[0]).toMatchObject({ error: 'file_missing' });
  });

  it('script SQL pas encore installé : la photo est envoyée mais attend, rien n\'est perdu', async () => {
    await pick(1); // aucune fonction create_lure_draft sur ce serveur

    const run = await processLureIntake(USER);

    expect(run).toEqual({ sent: 0, left: 1, stopped: 'unavailable' });
    const [item] = await getLureIntake(USER);
    expect(item.error).toBeUndefined();
    expect(fs.__hasFile(item.uri)).toBe(true);

    // Une fois le script installé, la même photo devient un brouillon
    installDrafts();
    expect(await processLureIntake(USER)).toEqual({ sent: 1, left: 0, stopped: null });
    expect(server.rows('lure_images')).toHaveLength(1);
  });

  it('le brouillon ne peut pas être enregistré (signal faible) : la photo attend, puis repart', async () => {
    installDrafts();
    await pick(1);
    server.failures.push({ table: 'rpc:create_lure_draft', op: 'select', result: NETWORK_FAILURE });

    expect(await processLureIntake(USER)).toEqual({ sent: 0, left: 1, stopped: 'network' });
    expect(await processLureIntake(USER)).toEqual({ sent: 1, left: 0, stopped: null });
    expect(server.rows('lure_images')).toHaveLength(1);
  });

  it('trop de photos déjà en attente de vérification : la photo est signalée avec sa raison', async () => {
    installDrafts();
    await pick(1);
    server.failures.push({
      table: 'rpc:create_lure_draft', op: 'select',
      result: { data: null, error: { message: 'too_many_drafts', code: 'P0001' }, status: 400 },
    });

    await processLureIntake(USER);

    expect((await getLureIntake(USER))[0]).toMatchObject({ error: 'too_many_drafts' });
  });

  it('session expirée au moment d\'enregistrer le brouillon : le passage s\'arrête, la photo attend', async () => {
    installDrafts();
    await pick(1);
    server.failures.push({
      table: 'rpc:create_lure_draft', op: 'select',
      result: { data: null, error: { message: 'JWT expired', code: 'PGRST303' }, status: 401 },
    });

    expect(await processLureIntake(USER)).toEqual({ sent: 0, left: 1, stopped: 'no_session' });
    expect((await getLureIntake(USER))[0].error).toBeUndefined();
  });

  it('deux demandes d\'envoi en même temps : un seul passage, aucune photo envoyée deux fois', async () => {
    installDrafts();
    await pick(3);

    const [a, b] = await Promise.all([processLureIntake(USER), processLureIntake(USER)]);

    expect(a).toEqual({ sent: 3, left: 0, stopped: null });
    expect(b).toBe(a);
    expect(upload).toHaveBeenCalledTimes(3);
  });

  it('les photos d\'un autre compte de l\'appareil ne sont ni montrées ni envoyées', async () => {
    installDrafts();
    await pick(1, OTHER);
    await pick(1, USER);

    const run = await processLureIntake(USER);

    expect(run).toEqual({ sent: 1, left: 0, stopped: null });
    expect(await getLureIntake(USER)).toEqual([]);
    expect(await getLureIntake(OTHER)).toHaveLength(1);
    expect(upload.mock.calls[0][1]).toContain(`lures/${USER}/`);
  });
});

describe('import de photos : gestion par l\'utilisateur', () => {
  it('retirer une photo de la file supprime aussi sa copie locale', async () => {
    await pick(2);
    const [first, second] = await getLureIntake(USER);

    await removeLureIntakeItem(first.id);

    expect((await getLureIntake(USER)).map((i) => i.id)).toEqual([second.id]);
    expect(fs.__hasFile(first.uri)).toBe(false);
    expect(fs.__hasFile(second.uri)).toBe(true);
  });

  it('« réessayer » remet en file une photo signalée', async () => {
    installDrafts();
    await pick(1);
    upload.mockRejectedValueOnce(new UploadError('Storage 413', 413, false));
    await processLureIntake(USER);
    const [refused] = await getLureIntake(USER);
    expect(refused.error).toBe('refused');

    await retryLureIntakeItem(refused.id);
    const run = await processLureIntake(USER);

    expect(run).toEqual({ sent: 1, left: 0, stopped: null });
    expect(await getLureIntake(USER)).toEqual([]);
  });

  it('la file survit à la fermeture de l\'app (elle est sur l\'appareil)', async () => {
    await pick(2);
    const before = await getLureIntake(USER);

    resetLureIntakeForTests(); // « redémarrage » : seule la mémoire est perdue

    expect(await getLureIntake(USER)).toEqual(before);
  });
});
