// ─── Calculs des statistiques (fonctions pures, testées) ─────────────────────
//
// Les dates des prises sont stockées en UTC. Pour le pêcheur, « une journée »
// et « l'heure de la prise » sont celles de SA montre : tout regroupement se
// fait donc en heure locale. (Avant, la meilleure journée était calculée en
// UTC — les prises du soir passaient au lendemain — puis affichée avec un jour
// de retard.)

/** Jour calendaire LOCAL d'un instant, sous la forme 'AAAA-MM-JJ'. */
export function localDayKey(iso: string): string | null {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${month}-${day}`;
}

/**
 * Date locale (minuit) d'une clé de jour. Ne PAS utiliser `new Date(clé)` :
 * une date seule y est lue comme minuit UTC, soit la veille au Québec.
 */
export function dayKeyToLocalDate(key: string): Date {
  const [year, month, day] = key.split('-').map(Number);
  return new Date(year, month - 1, day);
}

/** Journée (locale) comptant le plus de prises ; la plus récente en cas d'égalité. */
export function bestDay(list: readonly { caught_at: string }[]): { key: string | null; count: number } {
  const perDay = new Map<string, number>();
  for (const c of list) {
    const key = localDayKey(c.caught_at);
    if (key) perDay.set(key, (perDay.get(key) ?? 0) + 1);
  }
  let best: { key: string | null; count: number } = { key: null, count: 0 };
  for (const [key, count] of perDay) {
    if (count > best.count || (count === best.count && best.key != null && key > best.key)) {
      best = { key, count };
    }
  }
  return best;
}

/**
 * Tranches de la journée, en heures locales [début, fin[. La dernière couvre
 * la soirée ET la nuit : elle passe minuit (18 h → 5 h).
 */
export const DAY_SLOTS = [
  { start: 5, end: 10 },
  { start: 10, end: 14 },
  { start: 14, end: 18 },
  { start: 18, end: 5 },
] as const;

/** Indice de la tranche contenant cette heure locale (0-23). */
export function daySlotIndex(hour: number): number {
  const index = DAY_SLOTS.findIndex(({ start, end }) =>
    start < end ? hour >= start && hour < end : hour >= start || hour < end,
  );
  return index === -1 ? DAY_SLOTS.length - 1 : index;
}
