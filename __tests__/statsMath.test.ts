// Ces tests supposent le fuseau du Québec, fixé pour toute la suite dans
// jest.globalSetup.js (le premier test le vérifie).

import { bestDay, dayKeyToLocalDate, daySlotIndex, localDayKey } from '@/lib/statsMath';

const at = (iso: string) => ({ caught_at: iso });

describe('statistiques : journées et heures en heure LOCALE', () => {
  it('le test tourne bien dans le fuseau du Québec', () => {
    expect(new Date('2026-07-01T12:00:00Z').getHours()).toBe(8); // HAE = UTC−4
  });

  it('une prise du soir appartient à la journée du pêcheur, pas au lendemain UTC', () => {
    // 1er juillet 21 h 30 à Montréal = 2 juillet 01 h 30 UTC
    expect(localDayKey('2026-07-02T01:30:00.000Z')).toBe('2026-07-01');
    expect(localDayKey('2026-07-01T15:00:00.000Z')).toBe('2026-07-01');
    expect(localDayKey('pas une date')).toBeNull();
  });

  it('RÉGRESSION : la meilleure journée regroupe toute la journée locale', () => {
    const journee = [
      at('2026-07-01T14:00:00.000Z'), // 10 h
      at('2026-07-01T21:00:00.000Z'), // 17 h
      at('2026-07-02T00:30:00.000Z'), // 20 h 30
      at('2026-07-02T01:45:00.000Z'), // 21 h 45
      at('2026-07-02T02:30:00.000Z'), // 22 h 30
    ];
    const lendemain = [at('2026-07-02T15:00:00.000Z'), at('2026-07-02T16:00:00.000Z')];

    // Avant (regroupement UTC) : 2 prises le 1er, 5 le 2 → « 5 prises le 2 juillet »
    expect(bestDay([...journee, ...lendemain])).toEqual({ key: '2026-07-01', count: 5 });
  });

  it('RÉGRESSION : la journée affichée est la bonne (et non la veille)', () => {
    const shown = dayKeyToLocalDate('2026-07-01');
    expect([shown.getFullYear(), shown.getMonth() + 1, shown.getDate()]).toEqual([2026, 7, 1]);
    // Ce que faisait l'écran : minuit UTC, soit le 30 juin à Montréal
    expect(new Date('2026-07-01').getDate()).toBe(30);
  });

  it('égalité : la journée la plus récente', () => {
    expect(
      bestDay([at('2026-06-10T15:00:00Z'), at('2026-07-01T15:00:00Z'), at('2026-05-01T15:00:00Z')]),
    ).toEqual({ key: '2026-07-01', count: 1 });
  });

  it('aucune prise : aucune journée', () => {
    expect(bestDay([])).toEqual({ key: null, count: 0 });
  });

  it('RÉGRESSION : les prises de nuit (minuit à 5 h) sont comptées, avec la soirée', () => {
    expect([5, 9].map(daySlotIndex)).toEqual([0, 0]);
    expect([10, 13].map(daySlotIndex)).toEqual([1, 1]);
    expect([14, 17].map(daySlotIndex)).toEqual([2, 2]);
    expect([18, 23].map(daySlotIndex)).toEqual([3, 3]);
    // Avant : aucune tranche pour ces heures → prises absentes du graphique
    expect([0, 2, 4].map(daySlotIndex)).toEqual([3, 3, 3]);
  });

  it('chaque heure de la journée tombe dans une tranche', () => {
    const counts = [0, 0, 0, 0];
    for (let h = 0; h < 24; h++) counts[daySlotIndex(h)]++;
    expect(counts).toEqual([5, 4, 4, 11]);
  });
});
