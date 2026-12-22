import { fetchWithTimeout } from '@/lib/net';
import { fetchWeatherAtTime, weatherConditionIcon } from '@/lib/weatherHistory';

/**
 * Météo affichée dans les formulaires de prise (saisie et modification).
 *
 * Règle : la météo enregistrée avec une prise est celle du MOMENT de la prise.
 *  - prise « de maintenant » (moins d'une heure) → météo courante ;
 *  - prise plus ancienne → météo de l'époque, ou RIEN si on ne peut pas l'obtenir.
 *    Une prise sans météo est complétée plus tard par la synchronisation ; une
 *    prise enregistrée avec la météo d'un autre moment ne le serait jamais.
 */

export type FormWeather = {
  tempC: number | null;
  windKmh: number | null;
  windDeg: number | null;
  conditions: string | null;
  conditionsIcon: string;
};

/** En deçà de ce délai, la prise est considérée comme « de maintenant ». */
export const CURRENT_WEATHER_WINDOW_MS = 60 * 60 * 1000;

export function isPastMoment(at: Date, now: number = Date.now()): boolean {
  return now - at.getTime() >= CURRENT_WEATHER_WINDOW_MS;
}

/** Libellé (donnée, toujours en français) + icône d'une réponse OpenWeatherMap. */
function openWeatherCondition(main: string, cloudiness: number): { label: string; icon: string } {
  switch (main) {
    case 'Clear':
      return { label: 'Ensoleillé', icon: '☀️' };
    case 'Clouds':
      if (cloudiness < 25) return { label: 'Peu nuageux', icon: '🌤' };
      if (cloudiness < 75) return { label: 'Partiellement nuageux', icon: '⛅' };
      return { label: 'Nuageux', icon: '☁️' };
    case 'Rain':
    case 'Drizzle':
      return { label: 'Pluie', icon: '🌧' };
    case 'Thunderstorm':
      return { label: 'Orage', icon: '⛈' };
    case 'Snow':
      return { label: 'Neige', icon: '🌨' };
    case 'Mist':
    case 'Fog':
    case 'Haze':
      return { label: 'Brume', icon: '🌫' };
    default:
      return { label: main, icon: '🌡' };
  }
}

/** Météo courante (OpenWeatherMap). `null` si indisponible. */
export async function fetchCurrentWeather(latitude: number, longitude: number): Promise<FormWeather | null> {
  const apiKey = process.env.EXPO_PUBLIC_OPENWEATHER_API_KEY;
  if (!apiKey) {
    console.warn('[Weather] EXPO_PUBLIC_OPENWEATHER_API_KEY manquante');
    return null;
  }

  try {
    const url = `https://api.openweathermap.org/data/2.5/weather?lat=${latitude}&lon=${longitude}&units=metric&appid=${apiKey}`;
    const res = await fetchWithTimeout(url, {}, 8000);
    if (!res.ok) {
      console.warn('[Weather] Réponse non OK', res.status);
      return null;
    }

    const data = await res.json();
    const tempC = typeof data?.main?.temp === 'number' ? data.main.temp : null;
    const windMs = typeof data?.wind?.speed === 'number' ? data.wind.speed : null;
    const windKmh = windMs != null ? windMs * 3.6 : null;
    const windDeg = typeof data?.wind?.deg === 'number' ? data.wind.deg : null;

    const weatherMain: string = data?.weather?.[0]?.main ?? '';
    const cloudiness: number = typeof data?.clouds?.all === 'number' ? data.clouds.all : 50;
    const { label, icon } = weatherMain
      ? openWeatherCondition(weatherMain, cloudiness)
      : { label: null, icon: '🌡' };

    return { tempC, windKmh, windDeg, conditions: label, conditionsIcon: icon };
  } catch (error) {
    console.warn('[Weather] Erreur lors du fetch météo', error);
    return null;
  }
}

/**
 * Météo au moment `at`. `null` = inconnue : l'appelant ne doit alors RIEN
 * garder d'un autre moment (voir l'en-tête).
 */
export async function fetchWeatherForMoment(
  latitude: number,
  longitude: number,
  at: Date,
): Promise<FormWeather | null> {
  if (!isPastMoment(at)) return fetchCurrentWeather(latitude, longitude);

  const lookup = await fetchWeatherAtTime(latitude, longitude, at.toISOString());
  if (lookup.status !== 'ok') return null;
  const w = lookup.weather;
  return {
    tempC: w.temperature_c,
    windKmh: w.wind_speed_kmh,
    windDeg: w.wind_direction_deg,
    conditions: w.weather_conditions,
    conditionsIcon: weatherConditionIcon(w.weather_conditions),
  };
}
