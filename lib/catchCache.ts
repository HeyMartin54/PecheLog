import AsyncStorage from '@react-native-async-storage/async-storage';

// Type complet — couvre tous les champs utilisés par tous les écrans
export type CachedCatch = {
  id: string;
  species: string;
  latitude: number | null;
  longitude: number | null;
  lake_name: string | null;
  lure: string | null;
  weight_lbs: number | null;
  length_inches: number | null;
  depth_meters: number | null;
  depth_source: string | null;
  size_category: string | null;
  weather_conditions: string | null;
  temperature_c: number | null;
  wind_speed_kmh: number | null;
  wind_direction_deg: number | null;
  speed_kmh: number | null;
  notes: string | null;
  caught_at: string;
  // Optionnel : absent des caches écrits avant l'ajout du champ
  trip_id?: string | null;

  // ── Champs LOCAUX uniquement (jamais envoyés au serveur) ──
  /** Prise encore dans la file d'attente : pas (encore) confirmée par le serveur. */
  pending?: boolean;
  /** Dernière erreur de synchronisation pour cette prise, s'il y en a une. */
  sync_error?: string | null;
  /** Nombre de photos/vidéos locales attachées à une prise en attente. */
  pending_media?: number;
};

// Champs à sélectionner dans Supabase pour populer un cache complet
export const CATCH_SELECT_ALL =
  'id, species, latitude, longitude, lake_name, lure, weight_lbs, length_inches, ' +
  'depth_meters, depth_source, size_category, weather_conditions, temperature_c, ' +
  'wind_speed_kmh, wind_direction_deg, speed_kmh, notes, caught_at, trip_id';

const cacheKey  = (userId: string) => `catches_cache_${userId}`;
const metaKey   = (userId: string) => `catches_cache_meta_${userId}`;
const chunkKey  = (userId: string, index: number) => `catches_cache_${userId}_p${index}`;

// Le cache est réparti sur plusieurs clés.
//
// Sur Android, AsyncStorage est une base SQLite dont une valeur de plus de
// ~2 Mo peut être ÉCRITE mais plus RELUE (« Row too big to fit into
// CursorWindow »). Toutes les prises dans une seule valeur, cela se produisait
// vers 4 000 prises — et se manifestait justement hors-ligne : carte et accueil
// vides, alors qu'en ligne tout semblait normal (la liste était retéléchargée).
// Par paquets de 400 prises (~200 Ko), chaque valeur reste très en dessous.
const CHUNK_SIZE = 400;

/** Contenu de la clé principale : la liste elle-même (ancien format) ou ce manifeste. */
type CacheManifest = { v: 2; chunks: number; count: number };

function isManifest(value: unknown): value is CacheManifest {
  const m = value as CacheManifest | null;
  return !!m && typeof m === 'object' && m.v === 2 && Number.isInteger(m.chunks) && m.chunks >= 0;
}

/** Nombre de paquets actuellement stockés par utilisateur (pour nettoyer les anciens). */
const storedChunks = new Map<string, number>();

async function readStoredChunkCount(userId: string): Promise<number> {
  const known = storedChunks.get(userId);
  if (known != null) return known;
  try {
    const raw = await AsyncStorage.getItem(cacheKey(userId));
    const parsed = raw ? JSON.parse(raw) : null;
    return isManifest(parsed) ? parsed.chunks : 0;
  } catch {
    return 0;
  }
}

/**
 * Écrit le cache des prises.
 * `syncedAt` n'est fourni que lorsque la liste vient d'un rafraîchissement
 * COMPLET depuis le serveur : c'est la date affichée comme « dernière
 * synchronisation ». Une retouche locale du cache ne la modifie pas.
 */
export async function saveCatchesCache(
  userId: string,
  catches: CachedCatch[],
  syncedAt?: number,
): Promise<void> {
  try {
    const previousChunks = await readStoredChunkCount(userId);

    const pairs: [string, string][] = [];
    let chunks = 0;
    for (let from = 0; from < catches.length; from += CHUNK_SIZE) {
      pairs.push([chunkKey(userId, chunks), JSON.stringify(catches.slice(from, from + CHUNK_SIZE))]);
      chunks++;
    }
    const manifest: CacheManifest = { v: 2, chunks, count: catches.length };
    // Le manifeste est écrit avec les paquets qu'il décrit (une seule transaction sur Android)
    pairs.push([cacheKey(userId), JSON.stringify(manifest)]);
    if (syncedAt != null) pairs.push([metaKey(userId), JSON.stringify({ savedAt: syncedAt })]);
    await AsyncStorage.multiSet(pairs);
    storedChunks.set(userId, chunks);

    // La liste a raccourci : retirer les paquets devenus inutiles
    if (previousChunks > chunks) {
      const stale: string[] = [];
      for (let i = chunks; i < previousChunks; i++) stale.push(chunkKey(userId, i));
      await AsyncStorage.multiRemove(stale);
    }
  } catch (e) {
    console.warn('[CatchCache] Erreur sauvegarde', e);
  }
}

export async function loadCatchesCache(userId: string): Promise<CachedCatch[] | null> {
  try {
    const raw = await AsyncStorage.getItem(cacheKey(userId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);

    // Ancien format : toute la liste dans cette clé (réécrit au prochain enregistrement)
    if (Array.isArray(parsed)) return parsed as CachedCatch[];
    if (!isManifest(parsed)) return null;

    storedChunks.set(userId, parsed.chunks);
    if (parsed.chunks === 0) return [];
    const keys: string[] = [];
    for (let i = 0; i < parsed.chunks; i++) keys.push(chunkKey(userId, i));
    const stored = await AsyncStorage.multiGet(keys);

    const all: CachedCatch[] = [];
    for (const [key, value] of stored) {
      if (value == null) {
        // Paquet manquant (écriture interrompue) : on affiche ce qui est lisible,
        // le prochain rafraîchissement serveur réécrira tout.
        console.warn('[CatchCache] Paquet manquant', key);
        continue;
      }
      try {
        const rows: unknown = JSON.parse(value);
        if (Array.isArray(rows)) all.push(...(rows as CachedCatch[]));
      } catch {
        console.warn('[CatchCache] Paquet illisible', key);
      }
    }
    return all;
  } catch (e) {
    console.warn('[CatchCache] Erreur lecture', e);
    return null;
  }
}

export async function getCacheDate(userId: string): Promise<Date | null> {
  try {
    const raw = await AsyncStorage.getItem(metaKey(userId));
    if (!raw) return null;
    const meta = JSON.parse(raw) as { savedAt: number };
    return new Date(meta.savedAt);
  } catch {
    return null;
  }
}

/** Tests seulement. */
export function resetCatchCacheForTests(): void {
  storedChunks.clear();
}
