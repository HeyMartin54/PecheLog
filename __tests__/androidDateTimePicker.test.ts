// Sélecteurs de date / d'heure d'Android ouverts par un appel (lib/androidDateTimePicker.ts).
// Le module natif est remplacé par un faux qui retient chaque ouverture : le
// test « répond » ensuite comme le ferait le dialogue (OK ou Annuler).

type OpenArgs = {
  mode: 'date' | 'time';
  value: Date;
  minimumDate?: Date;
  maximumDate?: Date;
  is24Hour?: boolean;
  onChange: (event: { type: string }, date?: Date) => void;
  onError?: (e: Error) => void;
};

const mockOpened: OpenArgs[] = [];
let mockOpenThrows = false;
const mockDismiss = jest.fn(async (_mode: string) => true);

jest.mock('@react-native-community/datetimepicker', () => ({
  __esModule: true,
  DateTimePickerAndroid: {
    open: (args: OpenArgs) => {
      if (mockOpenThrows) throw new Error('aucune activité');
      mockOpened.push(args);
    },
    dismiss: (mode: string) => mockDismiss(mode),
  },
}));

import { dismissAndroidPickers, pickAndroid, pickAndroidDateTime } from '@/lib/androidDateTimePicker';

const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  mockOpened.length = 0;
  mockOpenThrows = false;
  mockDismiss.mockReset();
  mockDismiss.mockImplementation(async () => true);
});

describe('pickAndroid', () => {
  test('OK : retourne la valeur choisie', async () => {
    const start = new Date(2026, 5, 10, 14, 30);
    const promise = pickAndroid('date', start, { maximumDate: new Date(2026, 5, 20) });

    expect(mockOpened).toHaveLength(1);
    expect(mockOpened[0].mode).toBe('date');
    expect(mockOpened[0].value).toBe(start);
    expect(mockOpened[0].maximumDate).toEqual(new Date(2026, 5, 20));

    const chosen = new Date(2026, 5, 8, 0, 0);
    mockOpened[0].onChange({ type: 'set' }, chosen);
    await expect(promise).resolves.toBe(chosen);
  });

  test('Annuler : Android rappelle onChange AVEC la valeur de départ → null', async () => {
    const start = new Date(2026, 5, 10, 14, 30);
    const promise = pickAndroid('date', start);
    mockOpened[0].onChange({ type: 'dismissed' }, start);
    await expect(promise).resolves.toBeNull();
  });

  test('bouton neutre : pas un choix → null', async () => {
    const start = new Date(2026, 5, 10, 14, 30);
    const promise = pickAndroid('time', start);
    mockOpened[0].onChange({ type: 'neutralButtonPressed' }, start);
    await expect(promise).resolves.toBeNull();
  });

  test('erreur du module natif (rapportée ou levée) → null, jamais de promesse en suspens', async () => {
    const reported = pickAndroid('date', new Date());
    mockOpened[0].onError?.(new Error('dialogue impossible'));
    await expect(reported).resolves.toBeNull();

    mockOpenThrows = true;
    await expect(pickAndroid('date', new Date())).resolves.toBeNull();
  });

  test('les bornes absentes ne sont pas transmises au dialogue', async () => {
    void pickAndroid('time', new Date());
    expect('minimumDate' in mockOpened[0]).toBe(false);
    expect('maximumDate' in mockOpened[0]).toBe(false);
    expect('is24Hour' in mockOpened[0]).toBe(false);
  });
});

describe('pickAndroidDateTime', () => {
  const start = new Date(2026, 5, 10, 14, 30, 45, 500);

  test('date puis heure : jour choisi + heure choisie, secondes à zéro', async () => {
    const promise = pickAndroidDateTime(start, { maximumDate: new Date(2026, 5, 20), is24Hour: true });

    // 1) calendrier
    expect(mockOpened).toHaveLength(1);
    expect(mockOpened[0].mode).toBe('date');
    mockOpened[0].onChange({ type: 'set' }, new Date(2026, 5, 7, 0, 0));
    await tick();

    // 2) horloge, ouverte sur le jour choisi avec l'heure de départ
    expect(mockOpened).toHaveLength(2);
    expect(mockOpened[1].mode).toBe('time');
    expect(mockOpened[1].value).toEqual(new Date(2026, 5, 7, 14, 30, 0, 0));
    expect(mockOpened[1].is24Hour).toBe(true);
    // la borne ne concerne que le calendrier
    expect('maximumDate' in mockOpened[1]).toBe(false);

    mockOpened[1].onChange({ type: 'set' }, new Date(2026, 5, 7, 6, 5));
    await expect(promise).resolves.toEqual(new Date(2026, 5, 7, 6, 5, 0, 0));
  });

  test('Annuler au calendrier : null, et l\'horloge ne s\'ouvre pas', async () => {
    const promise = pickAndroidDateTime(start);
    mockOpened[0].onChange({ type: 'dismissed' }, start);
    await expect(promise).resolves.toBeNull();
    await tick();
    expect(mockOpened).toHaveLength(1);
  });

  test('Annuler à l\'horloge : le jour choisi est gardé, avec l\'heure de départ', async () => {
    const promise = pickAndroidDateTime(start);
    mockOpened[0].onChange({ type: 'set' }, new Date(2026, 5, 3, 0, 0));
    await tick();
    mockOpened[1].onChange({ type: 'dismissed' }, mockOpened[1].value);
    await expect(promise).resolves.toEqual(new Date(2026, 5, 3, 14, 30, 0, 0));
  });

  test('la valeur de départ n\'est jamais modifiée', async () => {
    const before = start.getTime();
    const promise = pickAndroidDateTime(start);
    mockOpened[0].onChange({ type: 'set' }, new Date(2026, 0, 1));
    await tick();
    mockOpened[1].onChange({ type: 'set' }, new Date(2026, 0, 1, 23, 59));
    await promise;
    expect(start.getTime()).toBe(before);
  });
});

describe('dismissAndroidPickers', () => {
  test('ferme le calendrier ET l\'horloge', () => {
    dismissAndroidPickers();
    expect(mockDismiss.mock.calls.map((c) => c[0])).toEqual(['date', 'time']);
  });

  test('ne lève jamais : module natif absent, refus, ou aucun dialogue ouvert', async () => {
    mockDismiss.mockImplementationOnce(() => { throw new Error('module natif indisponible'); });
    mockDismiss.mockImplementationOnce(() => Promise.reject(new Error('aucune activité')));
    expect(() => dismissAndroidPickers()).not.toThrow();
    await new Promise((r) => setTimeout(r, 0)); // le refus de la promesse ne remonte pas non plus
  });
});
