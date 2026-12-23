import { fetchWithTimeout } from '@/lib/net';

/**
 * Météo à une date et une heure PASSÉES (Open-Meteo, sans clé).
 *
 * Un seul endroit pour cette recherche, utilisé par :
 *  - la synchronisation, qui complète la météo des prises saisies sans réseau ;
 *  - les formulaires, quand le pêcheur change l'heure ou le lieu d'une prise.
 *
 * Tout est comparé en UTC, sur l'instant exact de la prise. L'ancienne version
 * des formulaires mélangeait la date UTC et l'heure locale : une prise du soir
 * (à partir de 20 h en été au Québec) recevait la météo du LENDEMAIN à la même
 * heure, et à défaut la météo du moment de la saisie.
 */

export type HistoricalWeather = {
  temperature_c: number | null;
  wind_speed_kmh: number | null;
  wind_direction_deg: number | null;
  weather_conditions: string | null;
};

export type WeatherLookup =
  | { status: 'ok'; weather: HistoricalWeather }
  /** Le service a répondu, mais sans donnée pour ce moment : inutile d'insister. */
  | { status: 'nodata' }
  /** Pas de réponse exploitable : à réessayer plus tard. */
  | { status: 'unreachable' };

/** Code météo OMM → libellé stocké (une DONNÉE : toujours en français). */
export function wmoCodeToCondition(code: number): string | null {
  if (code === 0) return 'Ensoleillé';
  if (code === 1) return 'Peu nuageux';
  if (code === 2) return 'Partiellement nuageux';
  if (code === 3) return 'Nuageux';
  if (code === 45 || code === 48) return 'Brume';
  if (code >= 51 && code <= 57) return 'Bruine';
  if (code >= 61 && code <= 67) return 'Pluie';
  if (code >= 71 && code <= 77) return 'Neige';
  if (code >= 80 && code <= 82) return 'Averses';
  if (code >= 85 && code <= 86) return 'Neige';
  if (code >= 95) return 'Orage';
  // Code inconnu : mieux vaut « pas d'information » qu'un tiret stocké comme donnée
  return null;
}

/** Icône d'un libellé météo stocké (pour l'affichage dans les formulaires). */
export function weatherConditionIcon(condition: string | null | undefined): string {
  switch (condition) {
    case 'Ensoleillé': return '☀️';
    case 'Peu nuageux': return '🌤';
    case 'Partiellement nuageux': return '⛅';
    case 'Nuageux': return '☁️';
    case 'Brume': return '🌫';
    case 'Bruine':
    case 'Pluie': return '🌧';
    case 'Averses': return '🌦';
    case 'Neige': return '🌨';
    case 'Orage': return '⛈';
    default: return '🌡';
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Écart toléré entre l'heure de la prise et le relevé horaire retenu. */
const MAX_HOUR_GAP_MS = 90 * 60 * 1000;
/** Âge maximal (en jours de 24 h) servi par les prévisions ; au-delà, les archives. */
const FORECAST_MAX_AGE_DAYS = 14;

export async function fetchWeatherAtTime(
  latitude: number,
  longitude: number,
  isoDateTime: string,
): Promise<WeatherLookup> {
  const catchDate = new Date(isoDateTime);
  const catchTs = catchDate.getTime();
  if (!Number.isFinite(catchTs)) return { status: 'nodata' };
  const dateStr = catchDate.toISOString().split('T')[0];
  const daysDiff = Math.floor((Date.now() - catchTs) / DAY_MS);

  const params = 'hourly=temperature_2m,windspeed_10m,winddirection_10m,weathercode&windspeed_unit=kmh&timezone=UTC';
  const coords = `latitude=${latitude}&longitude=${longitude}`;
  // Prises récentes : service de prévisions, avec ses jours passés. Au-delà, les
  // archives. `daysDiff` compte des tranches de 24 h, alors que le service compte
  // des JOURS UTC entiers avant aujourd'hui : une prise vieille de « N jours et
  // quelques heures » peut être N + 1 jours de calendrier en arrière. On demande
  // donc N + 2 jours (un jour de marge). L'ancien plafond de 16 jours rognait
  // cette marge pour les prises de 16 jours : la période reçue ne contenait
  // plus la prise, la réponse était « pas de donnée » et sa météo était
  // abandonnée pour de bon. La bascule vers les archives se fait donc à 15 jours
  // (N + 2 ≤ 16, la plage déjà utilisée).
  const url =
    daysDiff <= FORECAST_MAX_AGE_DAYS
      ? `https://api.open-meteo.com/v1/forecast?${coords}&past_days=${Math.max(daysDiff, 0) + 2}&forecast_days=1&${params}`
      : `https://archive-api.open-meteo.com/v1/archive?${coords}&start_date=${dateStr}&end_date=${dateStr}&${params}`;

  let data: {
    hourly?: {
      time?: string[];
      temperature_2m?: (number | null)[];
      windspeed_10m?: (number | null)[];
      winddirection_10m?: (number | null)[];
      weathercode?: (number | null)[];
    };
  } | null;
  try {
    const res = await fetchWithTimeout(url, {}, 8000);
    if (!res.ok) {
      const retry = res.status === 408 || res.status === 429 || res.status >= 500;
      return { status: retry ? 'unreachable' : 'nodata' };
    }
    data = await res.json();
  } catch {
    return { status: 'unreachable' };
  }

  const times: string[] = data?.hourly?.time ?? [];
  if (times.length === 0) return { status: 'nodata' };

  // timezone=UTC : les heures renvoyées sont en UTC, sans suffixe → on l'ajoute
  // pour que la comparaison ne dépende pas du fuseau du téléphone.
  let closestIdx = 0;
  let minDiff = Infinity;
  for (let i = 0; i < times.length; i++) {
    const diff = Math.abs(Date.parse(`${times[i]}:00Z`) - catchTs);
    if (diff < minDiff) { minDiff = diff; closestIdx = i; }
  }

  // L'heure la plus proche doit vraiment être celle de la prise. Si la période
  // renvoyée ne la contient pas (date future, archive incomplète), mieux vaut
  // « pas de donnée » que la météo d'un autre moment.
  if (minDiff > MAX_HOUR_GAP_MS) return { status: 'nodata' };

  const wind = data?.hourly?.winddirection_10m?.[closestIdx];
  const weather: HistoricalWeather = {
    temperature_c: data?.hourly?.temperature_2m?.[closestIdx] ?? null,
    wind_speed_kmh: data?.hourly?.windspeed_10m?.[closestIdx] ?? null,
    // La colonne est INTEGER : une valeur décimale ferait échouer l'écriture
    wind_direction_deg: typeof wind === 'number' ? Math.round(wind) : null,
    weather_conditions: wmoCodeToCondition(data?.hourly?.weathercode?.[closestIdx] ?? -1),
  };
  if (weather.temperature_c == null && weather.wind_speed_kmh == null && weather.weather_conditions == null) {
    return { status: 'nodata' };
  }
  return { status: 'ok', weather };
}
