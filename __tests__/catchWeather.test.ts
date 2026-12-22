/**
 * Météo des formulaires de prise : toujours celle du MOMENT de la prise.
 *
 * Régressions couvertes :
 *  - une prise du soir recevait la météo du lendemain (date UTC mélangée à
 *    l'heure locale) ;
 *  - sans réponse du service historique, la météo de l'instant de la saisie
 *    était enregistrée à la place.
 */
import { fetchWeatherForMoment, isPastMoment } from '@/lib/catchWeather';
import { fetchWeatherAtTime, weatherConditionIcon, wmoCodeToCondition } from '@/lib/weatherHistory';

const NOW = Date.parse('2026-07-16T15:00:00.000Z');

/** Réponse Open-Meteo (timezone=UTC) : une valeur par heure, sur deux jours. */
function hourly(startIso: string, hours: number) {
  const start = Date.parse(startIso);
  const time: string[] = [];
  const temperature_2m: number[] = [];
  const windspeed_10m: number[] = [];
  const winddirection_10m: number[] = [];
  const weathercode: number[] = [];
  for (let i = 0; i < hours; i++) {
    const d = new Date(start + i * 3_600_000);
    time.push(d.toISOString().slice(0, 16)); // « 2026-07-15T00:00 »
    temperature_2m.push(i); // la température vaut le rang de l'heure : facile à vérifier
    windspeed_10m.push(10 + i);
    winddirection_10m.push(180.4);
    weathercode.push(i % 2 === 0 ? 3 : 61);
  }
  return { hourly: { time, temperature_2m, windspeed_10m, winddirection_10m, weathercode } };
}

function mockFetchJson(body: unknown, init: { ok?: boolean; status?: number } = {}) {
  const fn = jest.fn(async (_url: string) => ({
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => body,
  }));
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(NOW);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  process.env.EXPO_PUBLIC_OPENWEATHER_API_KEY = 'test-key';
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('météo à un moment passé (Open-Meteo)', () => {
  it('RÉGRESSION : une prise du soir reçoit la météo de SON heure, pas celle du lendemain', async () => {
    // 20 h 30 à Québec (UTC−4) le 15 juillet = 00 h 30 UTC le 16 : la date UTC
    // est déjà « demain ». L'ancienne recherche prenait alors le 16 à 20 h.
    const caughtAt = '2026-07-16T00:30:00.000Z';
    mockFetchJson(hourly('2026-07-15T00:00:00.000Z', 48));

    const result = await fetchWeatherAtTime(46.8, -71.2, caughtAt);

    // Rang 24 = 2026-07-16T00:00Z, rang 25 = 01:00Z : le plus proche de 00:30 est l'un des deux
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect([24, 25]).toContain(result.weather.temperature_c);
    // … et surtout pas le rang 44 (= le lendemain 20 h, heure locale)
    expect(result.weather.temperature_c).not.toBe(44);
    expect(result.weather.wind_direction_deg).toBe(180); // entier : la colonne est INTEGER
  });

  it('interroge le service en UTC, sur une période qui contient le moment de la prise', async () => {
    const fetchMock = mockFetchJson(hourly('2026-07-13T00:00:00.000Z', 96));
    await fetchWeatherAtTime(46.8, -71.2, '2026-07-14T10:00:00.000Z');

    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain('timezone=UTC');
    expect(url).toContain('api.open-meteo.com/v1/forecast');
    expect(url).toMatch(/past_days=[3-9]/); // 2 jours d'écart → au moins 3 jours demandés
  });

  it('une prise de plus de 16 jours passe par les archives, à la bonne date', async () => {
    const fetchMock = mockFetchJson(hourly('2026-05-01T00:00:00.000Z', 24));
    const result = await fetchWeatherAtTime(46.8, -71.2, '2026-05-01T14:00:00.000Z');

    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain('archive-api.open-meteo.com');
    expect(url).toContain('start_date=2026-05-01&end_date=2026-05-01');
    expect(result).toMatchObject({ status: 'ok', weather: { temperature_c: 14 } });
  });

  it('RÉGRESSION : la période demandée contient TOUJOURS la prise, quel que soit son âge (prises de 16 à 17 jours)', async () => {
    // Faux service qui répond comme Open-Meteo en timezone=UTC :
    //  - prévisions : de 00 h UTC, `past_days` jours avant aujourd'hui, jusqu'à
    //    la fin d'aujourd'hui ;
    //  - archives : les journées UTC demandées.
    // La « température » de chaque relevé est son heure absolue (modulo 1000) :
    // on vérifie ainsi que le relevé retenu est bien voisin de la prise.
    const HOUR = 3_600_000;
    const DAY = 24 * HOUR;
    const serve = (url: string) => {
      const todayStart = Math.floor(Date.now() / DAY) * DAY;
      let from: number;
      let to: number;
      const past = /past_days=(\d+)/.exec(url);
      if (url.includes('/v1/forecast') && past) {
        from = todayStart - Number(past[1]) * DAY;
        to = todayStart + DAY;
      } else {
        const range = /start_date=(\d{4}-\d{2}-\d{2})&end_date=(\d{4}-\d{2}-\d{2})/.exec(url);
        if (!range) throw new Error(`requête inattendue : ${url}`);
        from = Date.parse(`${range[1]}T00:00:00Z`);
        to = Date.parse(`${range[2]}T00:00:00Z`) + DAY;
      }
      const time: string[] = [];
      const temperature_2m: number[] = [];
      for (let t = from; t < to; t += HOUR) {
        time.push(new Date(t).toISOString().slice(0, 16));
        temperature_2m.push((t / HOUR) % 1000);
      }
      const filler = time.map(() => 5);
      return {
        hourly: { time, temperature_2m, windspeed_10m: filler, winddirection_10m: filler, weathercode: time.map(() => 3) },
      };
    };
    global.fetch = jest.fn(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => serve(String(url)),
    })) as unknown as typeof fetch;

    // À trois moments de la journée UTC (juste après minuit : le pire cas)…
    const missed: string[] = [];
    for (const now of ['2026-12-22T01:00:00.000Z', '2026-12-22T15:00:00.000Z', '2026-12-22T23:30:00.000Z']) {
      (Date.now as jest.Mock).mockReturnValue(Date.parse(now));
      // … pour des prises âgées de 2 heures à 20 jours, par pas de 5 heures.
      for (let ageHours = 2; ageHours <= 20 * 24; ageHours += 5) {
        const catchTs = Date.parse(now) - ageHours * HOUR + 20 * 60_000; // à « h 20 »
        const result = await fetchWeatherAtTime(46.8, -71.2, new Date(catchTs).toISOString());
        // Le relevé retenu doit être l'une des deux heures qui encadrent la prise
        // (les archives ne couvrent que la journée UTC de la prise : à 23 h 50,
        // c'est le relevé de 23 h qui sert, pas celui de minuit le lendemain).
        const around = [Math.floor(catchTs / HOUR) % 1000, Math.ceil(catchTs / HOUR) % 1000];
        if (result.status !== 'ok' || !around.includes(result.weather.temperature_c as number)) {
          missed.push(`${now} − ${ageHours} h → ${result.status}`);
        }
      }
    }
    expect(missed).toEqual([]);
  });

  it('bascule vers les archives à 15 jours ; avant, les jours passés demandés ne dépassent jamais 16', async () => {
    const fetchMock = mockFetchJson({ hourly: { time: [] } });
    const DAY = 24 * 3_600_000;

    await fetchWeatherAtTime(46.8, -71.2, new Date(NOW - 14 * DAY - 23 * 3_600_000).toISOString()); // 14 j 23 h
    expect(String(fetchMock.mock.calls[0][0])).toContain('api.open-meteo.com/v1/forecast');
    expect(String(fetchMock.mock.calls[0][0])).toContain('past_days=16');

    await fetchWeatherAtTime(46.8, -71.2, new Date(NOW - 15 * DAY - 3_600_000).toISOString()); // 15 j 1 h
    expect(String(fetchMock.mock.calls[1][0])).toContain('archive-api.open-meteo.com');
  });

  it('ne renvoie jamais la météo d\'un AUTRE moment si la période reçue ne contient pas la prise', async () => {
    // Le service répond, mais pour une autre journée
    mockFetchJson(hourly('2026-07-10T00:00:00.000Z', 24));
    const result = await fetchWeatherAtTime(46.8, -71.2, '2026-07-14T10:00:00.000Z');
    expect(result).toEqual({ status: 'nodata' });
  });

  it('service injoignable ou surchargé → « à réessayer », refus net → « pas de donnée »', async () => {
    global.fetch = jest.fn(() => Promise.reject(new Error('Network request failed'))) as unknown as typeof fetch;
    expect(await fetchWeatherAtTime(46.8, -71.2, '2026-07-14T10:00:00.000Z')).toEqual({ status: 'unreachable' });

    mockFetchJson({}, { ok: false, status: 503 });
    expect(await fetchWeatherAtTime(46.8, -71.2, '2026-07-14T10:00:00.000Z')).toEqual({ status: 'unreachable' });

    mockFetchJson({}, { ok: false, status: 400 });
    expect(await fetchWeatherAtTime(46.8, -71.2, '2026-07-14T10:00:00.000Z')).toEqual({ status: 'nodata' });
  });

  it('date illisible → pas de requête', async () => {
    const fetchMock = mockFetchJson({});
    expect(await fetchWeatherAtTime(46.8, -71.2, 'pas une date')).toEqual({ status: 'nodata' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('libellés et icônes', () => {
  it('les libellés stockés sont en français, jamais un mot anglais brut', () => {
    // L'ancienne recherche des formulaires stockait « Overcast » dès 70 % de nuages
    expect(wmoCodeToCondition(3)).toBe('Nuageux');
    expect(wmoCodeToCondition(63)).toBe('Pluie');
    expect(wmoCodeToCondition(81)).toBe('Averses');
    expect(wmoCodeToCondition(999)).toBe('Orage');
    expect(wmoCodeToCondition(-1)).toBeNull();
  });

  it('chaque libellé a une icône, et un libellé inconnu une icône neutre', () => {
    for (const code of [0, 1, 2, 3, 45, 53, 63, 73, 81, 95]) {
      expect(weatherConditionIcon(wmoCodeToCondition(code))).not.toBe('🌡');
    }
    expect(weatherConditionIcon(null)).toBe('🌡');
    expect(weatherConditionIcon('Smoke')).toBe('🌡');
  });
});

describe('météo du formulaire', () => {
  it('prise « de maintenant » (moins d\'une heure) → météo courante', async () => {
    const fetchMock = mockFetchJson({
      main: { temp: 21.4 },
      wind: { speed: 5, deg: 270 },
      weather: [{ main: 'Clouds' }],
      clouds: { all: 80 },
    });

    const at = new Date(NOW - 20 * 60 * 1000);
    expect(isPastMoment(at)).toBe(false);
    const weather = await fetchWeatherForMoment(46.8, -71.2, at);

    expect(String(fetchMock.mock.calls[0][0])).toContain('api.openweathermap.org');
    expect(weather).toEqual({
      tempC: 21.4,
      windKmh: 18,
      windDeg: 270,
      conditions: 'Nuageux',
      conditionsIcon: '☁️',
    });
  });

  it('prise plus ancienne → météo de l\'époque (jamais la météo courante)', async () => {
    const fetchMock = mockFetchJson(hourly('2026-07-15T00:00:00.000Z', 48));

    const at = new Date('2026-07-15T18:00:00.000Z');
    expect(isPastMoment(at)).toBe(true);
    const weather = await fetchWeatherForMoment(46.8, -71.2, at);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('open-meteo.com');
    expect(weather).toEqual({
      tempC: 18,
      windKmh: 28,
      windDeg: 180,
      conditions: 'Nuageux',
      conditionsIcon: '☁️',
    });
  });

  it('RÉGRESSION : sans réponse du service historique, RIEN — pas la météo de l\'instant de la saisie', async () => {
    const fetchMock = jest.fn(() => Promise.reject(new Error('Network request failed')));
    global.fetch = fetchMock as unknown as typeof fetch;

    const weather = await fetchWeatherForMoment(46.8, -71.2, new Date('2026-07-15T18:00:00.000Z'));

    expect(weather).toBeNull();
    // Un seul appel (Open-Meteo) : aucun repli sur la météo courante
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('météo courante indisponible (clé absente, erreur) → null, sans exception', async () => {
    delete process.env.EXPO_PUBLIC_OPENWEATHER_API_KEY;
    const fetchMock = mockFetchJson({});
    expect(await fetchWeatherForMoment(46.8, -71.2, new Date(NOW))).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    process.env.EXPO_PUBLIC_OPENWEATHER_API_KEY = 'test-key';
    mockFetchJson({}, { ok: false, status: 401 });
    expect(await fetchWeatherForMoment(46.8, -71.2, new Date(NOW))).toBeNull();
  });
});
