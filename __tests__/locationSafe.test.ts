// Écoute prolongée du GPS (lib/locationSafe.ts → watchFirstPosition).
// Le module natif est remplacé par un faux : on vérifie ce qui lui est demandé
// (précision, pas de dialogue système), et que l'écoute s'arrête toujours.

type WatchCall = {
  options: Record<string, unknown>;
  callback: (loc: unknown) => void;
  remove: jest.Mock;
  /** Tient la promesse de watchPositionAsync (l'abonnement existe à partir de là). */
  ready: () => void;
  fail: (e: Error) => void;
};

const mockWatches: WatchCall[] = [];

jest.mock('expo-location', () => ({
  Accuracy: { High: 4, Balanced: 3 },
  getLastKnownPositionAsync: jest.fn(async () => null),
  getCurrentPositionAsync: jest.fn(async () => { throw new Error('no fix'); }),
  watchPositionAsync: jest.fn(
    (options: Record<string, unknown>, callback: (loc: unknown) => void) =>
      new Promise((resolve, reject) => {
        const remove = jest.fn();
        mockWatches.push({
          options,
          callback,
          remove,
          ready: () => resolve({ remove }),
          fail: reject,
        });
      }),
  ),
}));

import { watchFirstPosition } from '@/lib/locationSafe';

const tick = () => new Promise((r) => setImmediate(r));
const fix = (ageMs = 0) => ({
  coords: { latitude: 47.5, longitude: -72.1, speed: 0 },
  timestamp: Date.now() - ageMs,
});

beforeEach(() => {
  mockWatches.length = 0;
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('watchFirstPosition', () => {
  test('écoute en haute précision, sans dialogue système Android', () => {
    const stop = watchFirstPosition(() => undefined);
    expect(mockWatches).toHaveLength(1);
    expect(mockWatches[0].options).toEqual({ accuracy: 4, mayShowUserSettingsDialog: false });
    stop();
  });

  test('la première position est remise UNE fois, puis l\'écoute s\'arrête', async () => {
    const received: unknown[] = [];
    watchFirstPosition((loc) => received.push(loc));
    mockWatches[0].ready();
    await tick();

    const first = fix();
    mockWatches[0].callback(first);
    mockWatches[0].callback(fix());

    expect(received).toEqual([first]);
    expect(mockWatches[0].remove).toHaveBeenCalledTimes(1);
  });

  test('position reçue AVANT que l\'abonnement existe : il est retiré dès qu\'il arrive', async () => {
    const received: unknown[] = [];
    watchFirstPosition((loc) => received.push(loc));

    mockWatches[0].callback(fix());
    expect(received).toHaveLength(1);
    expect(mockWatches[0].remove).not.toHaveBeenCalled();

    mockWatches[0].ready();
    await tick();
    expect(mockWatches[0].remove).toHaveBeenCalledTimes(1);
  });

  test('arrêt demandé (écran fermé) : plus aucune position n\'est remise, l\'abonnement est retiré', async () => {
    const received: unknown[] = [];
    const stop = watchFirstPosition((loc) => received.push(loc));
    mockWatches[0].ready();
    await tick();

    stop();
    stop(); // un second arrêt est sans effet
    mockWatches[0].callback(fix());

    expect(received).toHaveLength(0);
    expect(mockWatches[0].remove).toHaveBeenCalledTimes(1);
  });

  test('arrêt demandé avant que l\'abonnement existe : retiré dès qu\'il arrive', async () => {
    const stop = watchFirstPosition(() => undefined);
    stop();
    mockWatches[0].ready();
    await tick();
    expect(mockWatches[0].remove).toHaveBeenCalledTimes(1);
  });

  test('une position gardée en mémoire depuis plus de 10 min est ignorée, l\'écoute continue', async () => {
    const received: unknown[] = [];
    watchFirstPosition((loc) => received.push(loc));
    mockWatches[0].ready();
    await tick();

    mockWatches[0].callback(fix(3 * 3_600_000)); // position de ce matin
    expect(received).toHaveLength(0);
    expect(mockWatches[0].remove).not.toHaveBeenCalled();

    const fresh = fix(2000);
    mockWatches[0].callback(fresh);
    expect(received).toEqual([fresh]);
  });

  test('écoute impossible (permission retirée) : aucune erreur, aucune position', async () => {
    const received: unknown[] = [];
    const stop = watchFirstPosition((loc) => received.push(loc));
    mockWatches[0].fail(new Error('Not authorized to use location services'));
    await tick();
    expect(received).toHaveLength(0);
    expect(() => stop()).not.toThrow();
  });

  test('maxWaitMs : l\'écoute s\'arrête d\'elle-même', async () => {
    jest.useFakeTimers();
    const received: unknown[] = [];
    watchFirstPosition((loc) => received.push(loc), { maxWaitMs: 60_000 });
    mockWatches[0].ready();
    await Promise.resolve();
    await Promise.resolve();

    jest.advanceTimersByTime(59_000);
    expect(mockWatches[0].remove).not.toHaveBeenCalled();
    jest.advanceTimersByTime(2_000);
    expect(mockWatches[0].remove).toHaveBeenCalledTimes(1);

    mockWatches[0].callback(fix());
    expect(received).toHaveLength(0);
  });
});
