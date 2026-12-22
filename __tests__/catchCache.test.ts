import AsyncStorage from '@react-native-async-storage/async-storage';

import {
  getCacheDate,
  loadCatchesCache,
  resetCatchCacheForTests,
  saveCatchesCache,
  type CachedCatch,
} from '@/lib/catchCache';

const USER = 'user-1';

function rows(count: number, prefix = 'c'): CachedCatch[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${i}`,
    species: 'Doré jaune',
    latitude: 47.5 + i / 10_000,
    longitude: -71.5,
    lake_name: 'Lac Saint-Jean',
    lure: 'Rapala Original Floater',
    weight_lbs: 3.2,
    length_inches: 18,
    depth_meters: 4,
    depth_source: 'manual',
    size_category: 'medium',
    weather_conditions: 'Partiellement nuageux',
    temperature_c: 18.4,
    wind_speed_kmh: 12,
    wind_direction_deg: 180,
    speed_kmh: 3.1,
    notes: 'Près de la pointe, au coucher du soleil',
    caught_at: '2026-06-01T12:00:00.000Z',
    trip_id: null,
  }));
}

/** Android : une valeur AsyncStorage de plus de ~2 Mo ne peut plus être relue. */
const ANDROID_ROW_LIMIT = 2 * 1024 * 1024;

async function storedValueSizes(): Promise<number[]> {
  const keys = await AsyncStorage.getAllKeys();
  const pairs = await AsyncStorage.multiGet(keys);
  return pairs.map(([, value]) => (value ?? '').length);
}

beforeEach(async () => {
  await AsyncStorage.clear();
  resetCatchCacheForTests();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('cache des prises', () => {
  it('relit ce qui a été écrit, dans le même ordre', async () => {
    const list = rows(25);
    await saveCatchesCache(USER, list, 1_750_000_000_000);

    expect(await loadCatchesCache(USER)).toEqual(list);
    expect((await getCacheDate(USER))?.getTime()).toBe(1_750_000_000_000);
  });

  it('aucun cache → null (à distinguer d\'un cache vide)', async () => {
    expect(await loadCatchesCache(USER)).toBeNull();
    await saveCatchesCache(USER, []);
    expect(await loadCatchesCache(USER)).toEqual([]);
  });

  it('RÉGRESSION : 6 000 prises restent relisibles — aucune valeur ne dépasse la limite d\'Android', async () => {
    const list = rows(6000);
    // Dans une seule valeur (ancien format), cette liste dépasserait la limite
    expect(JSON.stringify(list).length).toBeGreaterThan(ANDROID_ROW_LIMIT);

    await saveCatchesCache(USER, list, Date.now());

    const sizes = await storedValueSizes();
    expect(Math.max(...sizes)).toBeLessThan(ANDROID_ROW_LIMIT / 4);
    const loaded = await loadCatchesCache(USER);
    expect(loaded).toHaveLength(6000);
    expect(loaded?.[0].id).toBe('c-0');
    expect(loaded?.[5999].id).toBe('c-5999');
  });

  it('lit toujours l\'ancien format (liste complète dans une seule clé)', async () => {
    const legacy = rows(3, 'ancien');
    await AsyncStorage.setItem(`catches_cache_${USER}`, JSON.stringify(legacy));

    expect(await loadCatchesCache(USER)).toEqual(legacy);

    // … et le remplace proprement au premier enregistrement
    await saveCatchesCache(USER, rows(2, 'nouveau'));
    expect((await loadCatchesCache(USER))?.map((c) => c.id)).toEqual(['nouveau-0', 'nouveau-1']);
  });

  it('une liste qui raccourcit ne laisse pas d\'anciens paquets derrière elle', async () => {
    await saveCatchesCache(USER, rows(1000));
    const keysBefore = (await AsyncStorage.getAllKeys()).length;

    await saveCatchesCache(USER, rows(10));

    expect((await AsyncStorage.getAllKeys()).length).toBeLessThan(keysBefore);
    expect(await loadCatchesCache(USER)).toHaveLength(10);
  });

  it('nettoie aussi après un redémarrage de l\'app (rien en mémoire)', async () => {
    await saveCatchesCache(USER, rows(1000));
    resetCatchCacheForTests(); // l'app redémarre

    await saveCatchesCache(USER, rows(10));

    const keys = await AsyncStorage.getAllKeys();
    expect(keys.filter((k) => k.includes('_p'))).toEqual([`catches_cache_${USER}_p0`]);
  });

  it('un paquet manquant ne fait pas perdre les autres', async () => {
    await saveCatchesCache(USER, rows(1000));
    await AsyncStorage.removeItem(`catches_cache_${USER}_p1`);

    const loaded = await loadCatchesCache(USER);

    expect(loaded).toHaveLength(600); // paquets 0 et 2
  });

  it('les caches de deux comptes ne se mélangent pas', async () => {
    await saveCatchesCache('user-a', rows(500, 'a'));
    await saveCatchesCache('user-b', rows(3, 'b'));

    expect(await loadCatchesCache('user-a')).toHaveLength(500);
    expect((await loadCatchesCache('user-b'))?.map((c) => c.id)).toEqual(['b-0', 'b-1', 'b-2']);
  });

  it('une écriture qui échoue ne lève pas (le cache précédent reste en place)', async () => {
    await saveCatchesCache(USER, rows(5));
    jest.spyOn(AsyncStorage, 'multiSet').mockRejectedValueOnce(new Error('disk full'));

    await expect(saveCatchesCache(USER, rows(9))).resolves.toBeUndefined();

    expect(await loadCatchesCache(USER)).toHaveLength(5);
  });
});
