import AsyncStorage from '@react-native-async-storage/async-storage';

// ─── Petite liste persistée (lecture-écriture sérialisée) ────────────────────
//
// Pour les listes de travail de la synchronisation qui doivent survivre à la
// fermeture de l'app (météo à compléter, suppressions à répercuter). Vivait
// dans lib/offlineSync.ts ; sortie de là pour que le magasin des prises puisse
// lire la liste des suppressions sans importer la synchronisation (cycle).

export function createStoredList<T>(key: string) {
  let chain: Promise<unknown> = Promise.resolve();

  const read = async (): Promise<T[]> => {
    try {
      const raw = await AsyncStorage.getItem(key);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  };

  /** Relit puis réécrit sous verrou. Ne lève jamais (meilleur effort). */
  const update = (fn: (list: T[]) => T[]): Promise<void> => {
    const run = chain.then(async () => {
      const list = await read();
      const next = fn(list);
      if (next === list) return; // rien n'a changé : pas d'écriture
      if (next.length === 0) await AsyncStorage.removeItem(key);
      else await AsyncStorage.setItem(key, JSON.stringify(next));
    });
    chain = run.catch(() => undefined);
    return run.catch((e) => { console.warn(`[Sync] Écriture de ${key} impossible`, e); });
  };

  return { read, update };
}
