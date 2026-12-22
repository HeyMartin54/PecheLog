import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import DateTimePicker from '@react-native-community/datetimepicker';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import LocationPickerMap from '@/components/LocationPickerMap';
import StaticMapView from '@/components/StaticMapView';
import LureFormModal from '@/components/LureFormModal';
import LurePicker from '@/components/LurePicker';
import {
  createUserLure,
  watchLures,
  type UserLure,
} from '@/lib/lureStorage';
import { attachLurePhoto, isLocalLurePhoto } from '@/lib/uploadLureMedia';
import { useNavigation } from '@react-navigation/native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import * as Location from 'expo-location';
import * as ImagePicker from 'expo-image-picker';

import { useAuth } from '@/contexts/AuthContext';
import { useSettings } from '@/contexts/SettingsContext';
import { storeLength, storeWeight } from '@/lib/settingsStorage';
import { useActiveSpecies } from '@/lib/hooks/useActiveSpecies';
import { dismissAndroidPickers, pickAndroidDateTime } from '@/lib/androidDateTimePicker';
import { getPositionSafe, watchFirstPosition } from '@/lib/locationSafe';
import { fetchWithTimeout, isOnline } from '@/lib/net';
import { getCatchStoreSnapshot } from '@/lib/catchStore';
import { fetchWeatherForMoment, type FormWeather } from '@/lib/catchWeather';
import { enqueueCatch, persistMediaForOffline } from '@/lib/offlineSync';
import { loadActiveTrip, saveLastCatchSettings, type Trip } from '@/lib/tripStorage';
import { generateUuid } from '@/lib/uuid';
import { DEFAULT_MAP_CENTER } from '@/lib/zones';

// ─── FONCTIONNALITÉ NOM DU LAC (désactivée) ──────────────────────────────────
// Nominatim + Overpass : trop lent et peu fiable en production.
// Pour réactiver : mettre LAKE_NAME_FEATURE = true
const LAKE_NAME_FEATURE = false;
// Tout appel réseau a un délai maximal (règle du mode hors-ligne) — y compris
// celui-ci, pour le jour où la fonctionnalité sera réactivée.
const LAKE_LOOKUP_TIMEOUT_MS = 8000;
// ─────────────────────────────────────────────────────────────────────────────

import type { CatchPayload, MediaItem, SizeCategory } from '@/lib/types';

type SizeMode = 'approx' | 'weight' | 'length';

import { colors, radius, spacing } from '@/lib/theme';

const BG_COLOR = colors.bg;
const CARD_COLOR = colors.surface;
const ACCENT_COLOR = colors.accent;
const TEXT_PRIMARY = colors.textPrimary;
const TEXT_MUTED = colors.textMuted;
const BORDER_COLOR = colors.border;

const WATER_CLASSES = new Set(['water', 'waterway', 'natural']);
const WATER_TYPES = new Set(['water', 'lake', 'reservoir', 'pond', 'bay', 'river', 'stream']);

function extractLakeFromNominatim(data: any): string | null {
  // Champs d'adresse explicitement liés à l'eau — toujours fiables
  const fromAddress =
    data?.address?.water ||
    data?.address?.lake ||
    data?.address?.reservoir ||
    data?.address?.bay ||
    data?.address?.river;
  if (fromAddress) return fromAddress;

  // data.name n'est utilisé que si l'objet Nominatim est lui-même un plan d'eau
  if (
    WATER_CLASSES.has(data?.class) ||
    WATER_TYPES.has(data?.type)
  ) {
    return data?.name ?? null;
  }
  return null;
}

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

// Résout dès qu'une des promesses retourne une valeur non-null.
// Évite d'attendre le plus lent quand le plus rapide a déjà répondu.
function raceNonNull<T>(promises: Promise<T | null>[]): Promise<T | null> {
  return new Promise((resolve) => {
    let remaining = promises.length;
    if (remaining === 0) { resolve(null); return; }
    for (const p of promises) {
      p.then((val) => {
        if (val != null) resolve(val);
        else if (--remaining === 0) resolve(null);
      }).catch(() => {
        if (--remaining === 0) resolve(null);
      });
    }
  });
}

// Requête bbox petite (~5 km) : rapide et précise pour petits ET grands lacs.
async function findLakeOverpassBbox(latitude: number, longitude: number): Promise<string | null> {
  const d = 0.05; // ~5 km de chaque côté
  const bbox = `${latitude - d},${longitude - d},${latitude + d},${longitude + d}`;
  const q =
    `[out:json][timeout:10];` +
    `(way["natural"="water"]["name"](${bbox});` +
    `relation["natural"="water"]["name"](${bbox});` +
    `way["water"="lake"]["name"](${bbox});` +
    `relation["water"="lake"]["name"](${bbox}););` +
    `out tags center 10;`;

  function pickNearest(data: any): string | null {
    const elements: any[] = data?.elements ?? [];
    let best: { name: string; distM: number } | null = null;
    for (const el of elements) {
      const name: string | undefined = el?.tags?.name;
      if (!name) continue;
      const lat: number | undefined = el?.center?.lat ?? el?.lat;
      const lon: number | undefined = el?.center?.lon ?? el?.lon;
      if (lat == null || lon == null) continue;
      const latDiff = (lat - latitude) * 111_000;
      const lonDiff = (lon - longitude) * 111_000 * Math.cos(latitude * (Math.PI / 180));
      const distM = Math.sqrt(latDiff ** 2 + lonDiff ** 2);
      if (!best || distM < best.distM) best = { name, distM };
    }
    return best?.name ?? null;
  }

  // Prendre le premier endpoint qui répond avec un résultat
  return raceNonNull(
    OVERPASS_ENDPOINTS.map((endpoint) =>
      fetchWithTimeout(`${endpoint}?data=${encodeURIComponent(q)}`, {}, LAKE_LOOKUP_TIMEOUT_MS)
        .then((r) => (r.ok ? r.json() : Promise.reject()))
        .then((data) => pickNearest(data))
        .catch(() => null),
    ),
  );
}

async function reverseGeocodeLakeName(
  latitude: number,
  longitude: number,
): Promise<string | null> {
  const base = `https://nominatim.openstreetmap.org/reverse?lat=${latitude}&lon=${longitude}&format=json`;
  const headers = { 'User-Agent': 'PecheLog/1.0' };

  try {
    // Lancer Nominatim z18 et Overpass bbox en parallèle — s'arrête dès le premier résultat
    const [data18, overpassName] = await Promise.all([
      fetchWithTimeout(`${base}&zoom=18`, { headers }, LAKE_LOOKUP_TIMEOUT_MS)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
      findLakeOverpassBbox(latitude, longitude),
    ]);

    // Priorité 1 : point directement sur un plan d'eau (Nominatim précis)
    const nom18 = data18 ? extractLakeFromNominatim(data18) : null;
    if (nom18) return nom18;

    // Priorité 2 : plan d'eau dans les 5 km (Overpass bbox)
    if (overpassName) return overpassName;

    return null;
  } catch (error) {
    console.warn('[Geocoding] Erreur reverse geocoding', error);
    return null;
  }
}

function windDegToCompass(deg: number): string {
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'];
  return dirs[Math.round(deg / 45) % 8];
}

function fmtDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function fmtTime(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export default function LogCatchScreen() {
  const router = useRouter();
  // `router.back()` agit sur l'écran du DESSUS, quel qu'il soit : avant de
  // naviguer après une attente, on demande à `navigation` si c'est encore nous.
  const navigation = useNavigation();
  const { user, cachedUserId } = useAuth();
  // Identité locale : suffit pour saisir une prise, même sans session valide
  const knownUserId = user?.id ?? cachedUserId;
  const { settings, t, locale, fmtTemp } = useSettings();
  const insets = useSafeAreaInsets();
  const { activeSpecies } = useActiveSpecies();
  const { prefillSpecies, prefillLure, returnTo } = useLocalSearchParams<{
    prefillSpecies?: string;
    prefillLure?: string;
    returnTo?: string;
  }>();

  const navigateAfterSave = () => {
    // Le formulaire est toujours ouvert PAR-DESSUS l'écran d'où l'on vient
    // (accueil ou onglet Voyage) : y revenir, c'est simplement fermer le
    // formulaire. L'ancien `replace('/(tabs)/trip')` ne revenait pas en arrière :
    // il empilait un NOUVEL exemplaire de tous les onglets à chaque prise
    // enregistrée depuis un voyage (carte comprise), sans jamais libérer les
    // précédents.
    if (router.canGoBack()) {
      router.back();
      return;
    }
    // Ouverture directe du formulaire (lien profond) : rien derrière lui.
    router.replace(returnTo === 'trip' ? '/(tabs)/trip' : '/(tabs)');
  };

  const [activeTrip, setActiveTrip] = useState<Trip | null>(null);

  // Auto-captured
  const [coords, setCoords] = useState<Location.LocationObject | null>(null);
  const [lakeName, setLakeName] = useState<string | null>(null);       // inutilisé si LAKE_NAME_FEATURE = false
  // lakeLoading : conservé pour réactivation, toujours false quand LAKE_NAME_FEATURE = false
  const lakeLoading = false;
  const [temperatureC, setTemperatureC] = useState<number | null>(null);
  const [windSpeedKmh, setWindSpeedKmh] = useState<number | null>(null);
  const [windDirectionDeg, setWindDirectionDeg] = useState<number | null>(null);
  const [weatherConditions, setWeatherConditions] = useState<string | null>(null);
  const [weatherConditionsIcon, setWeatherConditionsIcon] = useState<string>('🌡');
  const [speedKmh, setSpeedKmh] = useState<number | null>(null);
  const [speedInput, setSpeedInput] = useState('');       // valeur affichée (GPS pré-rempli, éditable)
  const [speedModified, setSpeedModified] = useState(false); // true si l'utilisateur a modifié
  const [autoLoading, setAutoLoading] = useState(true);
  // La recherche GPS d'ouverture s'est terminée SANS position (permission
  // accordée) : le formulaire continue d'écouter le GPS — voir plus bas.
  const [gpsSearchFailed, setGpsSearchFailed] = useState(false);

  // Manual fields — espèces actives depuis les réglages utilisateur
  const [selectedSpecies, setSelectedSpecies] = useState<string | null>(null);
  const [selectedLure, setSelectedLure] = useState<UserLure | null>(null);
  const [showLurePicker, setShowLurePicker] = useState(false);
  const [showLureForm, setShowLureForm] = useState(false);
  const [userLures, setUserLures] = useState<UserLure[]>([]);

  const [depthMeters, setDepthMeters] = useState<string>('');
  const [sonarDepthMeters] = useState<number | null>(null); // TODO: brancher sur useSonar quand dispo

  const [sizeMode, setSizeMode] = useState<SizeMode>('approx');
  const [sizeCategory, setSizeCategory] = useState<SizeCategory | null>('medium');
  const [weightLbs, setWeightLbs] = useState<string>('');
  const [lengthInches, setLengthInches] = useState<string>('');

  const [media, setMedia] = useState<MediaItem[]>([]);

  const [selectedMapOption, setSelectedMapOption] = useState<'personal' | 'shared'>(
    'personal',
  );

  const [notes, setNotes] = useState('');

  const [saving, setSaving] = useState(false);
  // Garde synchrone : deux appuis rapprochés sur « Enregistrer » ne doivent pas
  // créer deux prises (l'état `saving` n'est visible qu'au rendu suivant).
  const savingRef = useRef(false);

  // Chaque demande de météo reçoit un numéro : seule la réponse de la DERNIÈRE
  // demande est appliquée. Sans cela, une réponse lente (météo « de maintenant »
  // demandée à l'ouverture) pouvait écraser celle de l'heure choisie ensuite.
  const weatherSeq = useRef(0);
  // Moment de la prise tel qu'il est à l'instant (lu par la capture automatique,
  // qui se termine parfois après que le pêcheur a changé l'heure).
  const catchMomentRef = useRef<Date>(new Date());
  const applyWeather = (weather: FormWeather | null) => {
    setTemperatureC(weather?.tempC ?? null);
    setWindSpeedKmh(weather?.windKmh ?? null);
    setWindDirectionDeg(weather?.windDeg ?? null);
    setWeatherConditions(weather?.conditions ?? null);
    setWeatherConditionsIcon(weather?.conditionsIcon ?? '🌡');
  };
  // Lieu et moment auxquels appartient la météo AFFICHÉE (null : aucune).
  const shownWeatherFor = useRef<string | null>(null);
  /** La prise n'a plus de lieu : la météo affichée n'est plus celle de rien. */
  const clearWeather = () => {
    weatherSeq.current++;
    shownWeatherFor.current = null;
    applyWeather(null);
  };
  /** Met la météo du formulaire en accord avec le lieu et le moment de la prise. */
  const refreshWeather = async (latitude: number, longitude: number, at: Date) => {
    const seq = ++weatherSeq.current;
    // (À la minute : les sélecteurs de date rendent l'heure sans les secondes.
    // Comparer à la milliseconde faisait passer « OK sans rien changer » pour
    // un autre moment, et effaçait une météo qui était la bonne.)
    const wanted = `${latitude},${longitude},${Math.floor(at.getTime() / 60_000)}`;
    // La météo affichée est celle d'un AUTRE lieu ou d'un AUTRE moment : elle
    // n'est plus la bonne → on l'efface tout de suite, dans les deux sens
    // (heure reculée, ou ramenée d'hier à maintenant). Si la nouvelle n'arrive
    // pas (pas de réseau, service en panne), la prise part sans météo et la
    // synchronisation la complétera ; avec la météo d'un autre moment ou d'un
    // autre lieu, elle ne le serait jamais.
    if (shownWeatherFor.current !== wanted) {
      shownWeatherFor.current = null;
      applyWeather(null);
    }
    // Enrichissement facultatif : aucune tentative sans internet utilisable
    if (!(await isOnline())) return;
    const weather = await fetchWeatherForMoment(latitude, longitude, at);
    if (seq !== weatherSeq.current) return;
    if (weather) {
      applyWeather(weather);
      shownWeatherFor.current = wanted;
    }
  };

  const [manualLocation, setManualLocation] = useState<{ latitude: number; longitude: number } | null>(null);
  // Même valeur, lisible TOUT DE SUITE (l'état n'est visible qu'au rendu
  // suivant) : une position GPS tardive arrivée entre l'appui sur « Confirmer »
  // et ce rendu demandait la météo de la position GPS pour une prise placée à
  // la main.
  const manualLocationRef = useRef<{ latitude: number; longitude: number } | null>(null);
  const [showLocationPicker, setShowLocationPicker] = useState(false);
  const [pickerCoord, setPickerCoord] = useState<{ latitude: number; longitude: number } | null>(null);

  const effectiveCoords = manualLocation ?? (coords ? { latitude: coords.coords.latitude, longitude: coords.coords.longitude } : null);
  const hasLocation = !!effectiveCoords;

  /**
   * Applique une position GPS au formulaire : coordonnées, vitesse, puis météo
   * du MOMENT de la prise. Même traitement pour la position obtenue à
   * l'ouverture et pour celle qui arrive plus tard (écoute prolongée).
   */
  const applyPosition = async (loc: Location.LocationObject) => {
    setCoords(loc);

    const speed = typeof loc.coords.speed === 'number' ? loc.coords.speed : null;
    const computedSpeed = speed != null ? speed * 3.6 : null;
    setSpeedKmh(computedSpeed);
    // Pré-remplir le champ vitesse depuis le GPS seulement si l'utilisateur n'a pas déjà saisi
    if (computedSpeed != null) {
      setSpeedInput((prev) => (prev === '' ? computedSpeed.toFixed(1) : prev));
    }

    // Hors-ligne : on saute la météo/geocoding (la sync les complétera plus tard)
    const [lake] = await Promise.all([
      LAKE_NAME_FEATURE && (await isOnline())
        ? reverseGeocodeLakeName(loc.coords.latitude, loc.coords.longitude)
        : Promise.resolve(null),
      // Météo du MOMENT de la prise : l'heure a pu être changée pendant la
      // recherche GPS, et une réponse dépassée par une demande plus récente
      // est ignorée. Prise déjà placée à la main (pendant la recherche) : son
      // lieu n'est pas cette position, sa météo non plus.
      manualLocationRef.current
        ? Promise.resolve()
        : refreshWeather(loc.coords.latitude, loc.coords.longitude, catchMomentRef.current),
    ]);
    return lake;
  };
  // Toujours la version du dernier rendu : l'écoute prolongée peut répondre
  // bien après le rendu qui l'a lancée.
  const applyPositionRef = useRef(applyPosition);
  applyPositionRef.current = applyPosition;

  useEffect(() => {
    // Au montage, on tente de :
    // 1) Charger la localisation + vitesse
    // 2) Faire du reverse geocoding pour le lac
    // 3) Récupérer la météo
    // (La synchronisation de la file est gérée par le moteur — lib/syncEngine.)
    let isMounted = true;

    const init = async () => {
      // Voyage actif : lecture locale instantanée, jamais de réseau — ne doit
      // JAMAIS retarder la capture GPS (le pêcheur a un poisson dans les mains).
      loadActiveTrip()
        .then((trip) => { if (isMounted) setActiveTrip(trip); })
        .catch(() => {});

      try {
        setAutoLoading(true);
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (status !== 'granted') {
          console.warn('[Location] Permission refusée');
          return;
        }

        const loc = await getPositionSafe();
        if (!isMounted) return;
        if (!loc) {
          console.warn('[Location] Aucune position disponible');
          // GPS froid, pas de réseau : la position arrive souvent juste après
          // l'abandon de cette recherche. On continue de l'écouter (effet suivant).
          setGpsSearchFailed(true);
          return;
        }

        const lake = await applyPositionRef.current(loc);

        if (!isMounted) return;
        if (LAKE_NAME_FEATURE) setLakeName(lake);
      } catch (error) {
        console.warn('[AutoFields] Erreur lors de la capture auto', error);
      } finally {
        if (isMounted) {
          setAutoLoading(false);
        }
      }
    };

    init();

    return () => {
      isMounted = false;
    };
  }, []);

  // Écoute prolongée du GPS : tant que le formulaire est ouvert, n'a pas de
  // position et que le pêcheur n'a pas placé la prise à la main. La première
  // position reçue est appliquée comme celle de l'ouverture, puis l'écoute
  // s'arrête (elle s'arrête aussi à la fermeture, ou si la prise est placée à
  // la main). Permission refusée : la recherche n'a pas eu lieu, rien n'écoute.
  const hasGpsPosition = coords != null;
  const placedByHand = manualLocation != null;
  const gpsListening = gpsSearchFailed && !hasGpsPosition && !placedByHand;
  useEffect(() => {
    if (!gpsListening) return;
    return watchFirstPosition((loc) => {
      applyPositionRef.current(loc)
        .then((lake) => { if (LAKE_NAME_FEATURE) setLakeName(lake); })
        .catch((error) => console.warn('[AutoFields] Erreur lors de la capture auto', error));
    });
  }, [gpsListening]);

  // Initialise l'espèce sélectionnée quand la liste active change
  useEffect(() => {
    if (activeSpecies.length === 0) return;
    setSelectedSpecies((prev) => {
      if (prev && activeSpecies.includes(prev)) return prev;
      return prefillSpecies && activeSpecies.includes(prefillSpecies)
        ? prefillSpecies
        : activeSpecies[0];
    });
  }, [activeSpecies, prefillSpecies]);

  // Leurres : liste locale immédiate (disponible sans réseau), puis mise à jour
  // si le serveur répond.
  useEffect(() => {
    if (!knownUserId) return;
    return watchLures(knownUserId, (lures) => {
      setUserLures(lures);
      if (prefillLure) {
        const lureObj = lures.find((l) => l.name === prefillLure);
        if (lureObj) setSelectedLure((prev) => prev ?? lureObj);
      }
    });
  }, [knownUserId, prefillLure]);

  // Date et heure de la prise
  const [catchDateTime, setCatchDateTime] = useState<Date>(() => new Date());
  catchMomentRef.current = catchDateTime;
  // iOS seulement : sélecteur intégré à l'écran (Android : dialogues, voir plus bas)
  const [showDateTimePicker, setShowDateTimePicker] = useState(false);
  // Web : états string intermédiaires pour les TextInput
  const [webDate, setWebDate] = useState(() => fmtDate(new Date()));
  const [webTime, setWebTime] = useState(() => fmtTime(new Date()));

  // "Site prometteur" : aucun poisson — masque météo, leurre, grosseur, photos
  const isSitePrometteur = selectedSpecies === 'Site prometteur';


  const handleOpenLocationPicker = () => {
    // Sans position GPS (intérieur, démarrage à froid), on peut quand même
    // placer la prise à la main : la carte s'ouvre sur la dernière prise connue.
    let initial: { latitude: number; longitude: number } | null = effectiveCoords;
    if (!initial) {
      const last = getCatchStoreSnapshot().catches.find(
        (c) => typeof c.latitude === 'number' && typeof c.longitude === 'number',
      );
      initial = last
        ? { latitude: last.latitude as number, longitude: last.longitude as number }
        : DEFAULT_MAP_CENTER;
    }
    setPickerCoord({ latitude: initial.latitude, longitude: initial.longitude });
    setShowLocationPicker(true);
  };

  const handleConfirmLocation = async () => {
    if (!pickerCoord) return;
    setShowLocationPicker(false);
    manualLocationRef.current = pickerCoord;
    setManualLocation(pickerCoord);
    const [lake] = await Promise.all([
      LAKE_NAME_FEATURE
        ? reverseGeocodeLakeName(pickerCoord.latitude, pickerCoord.longitude)
        : Promise.resolve(null),
      refreshWeather(pickerCoord.latitude, pickerCoord.longitude, catchDateTime),
    ]);
    if (LAKE_NAME_FEATURE) setLakeName(lake);
  };

  const handleResetLocation = () => {
    manualLocationRef.current = null;
    setManualLocation(null);
    // Le lieu de la prise change : la météo du point placé à la main ne doit
    // pas rester.
    if (coords) {
      setPickerCoord({ latitude: coords.coords.latitude, longitude: coords.coords.longitude });
      refreshWeather(coords.coords.latitude, coords.coords.longitude, catchMomentRef.current)
        .catch((error) => console.warn('[Weather] Erreur lors du fetch météo', error));
    } else {
      clearWeather();
    }
  };

  const handleWebDateBlur = () => {
    const parts = webDate.trim().split('-').map(Number);
    if (parts.length === 3 && parts.every((n) => !isNaN(n))) {
      const [y, m, d] = parts;
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
        const dt = new Date(catchDateTime);
        dt.setFullYear(y, m - 1, d);
        handleDateTimeCommit(dt);
      }
    }
  };

  const handleWebTimeBlur = () => {
    const parts = webTime.trim().split(':').map(Number);
    if (parts.length >= 2 && parts.every((n) => !isNaN(n))) {
      const [h, min] = parts;
      if (h >= 0 && h <= 23 && min >= 0 && min <= 59) {
        const dt = new Date(catchDateTime);
        dt.setHours(h, min, 0, 0);
        handleDateTimeCommit(dt);
      }
    }
  };

  const handleDateTimeCommit = async (dt: Date) => {
    setCatchDateTime(dt);
    // Sans attendre le prochain rendu : une position qui arrive entre-temps
    // doit demander la météo de CE moment.
    catchMomentRef.current = dt;
    setWebDate(fmtDate(dt));
    setWebTime(fmtTime(dt));
    if (!effectiveCoords) return;
    await refreshWeather(effectiveCoords.latitude, effectiveCoords.longitude, dt);
  };
  // Toujours la version du dernier rendu : les dialogues Android répondent
  // bien après le rendu qui les a ouverts (position reçue entre-temps).
  const handleDateTimeCommitRef = useRef(handleDateTimeCommit);
  handleDateTimeCommitRef.current = handleDateTimeCommit;

  // iOS : sélecteur intégré à l'écran.
  const handlePickerChange = (_event: unknown, selected?: Date) => {
    if (selected) handleDateTimeCommit(selected);
  };

  // Android : calendrier puis horloge, ouverts UNE fois par un appel. Le
  // composant <DateTimePicker> rouvrait le dialogue à chaque nouveau rendu de
  // l'écran (position, météo, leurres…) : le jour en cours de choix était
  // effacé, et le résultat allait à la fonction d'un rendu périmé, qui ne
  // connaissait pas la position reçue entre-temps (météo d'une autre heure).
  //  - Annuler au calendrier : rien ne change ;
  //  - Annuler à l'horloge : le jour choisi est gardé, heure inchangée.
  // Aucun état « occupé » : la promesse d'un second appel fait pendant qu'un
  // dialogue est ouvert peut ne jamais revenir (lib/androidDateTimePicker.ts).
  // Formulaire fermé alors que le dialogue est ouvert (enregistrement en cours
  // qui se termine, retour) : le dialogue est fermé aussi, sinon il restait
  // affiché par-dessus l'écran précédent.
  useEffect(() => () => {
    if (Platform.OS === 'android') dismissAndroidPickers();
  }, []);

  const handlePickAndroidDateTime = () => {
    pickAndroidDateTime(catchMomentRef.current, { maximumDate: new Date() })
      .then((picked) => (picked ? handleDateTimeCommitRef.current(picked) : undefined))
      .catch((error) => console.warn('[LogCatch] Date de la prise', error));
  };

  const handlePickMedia = async () => {
    try {
      const permissionResult = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!permissionResult.granted) {
        Alert.alert(t('log.permTitle'), t('log.permBody'));
        return;
      }

      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ImagePicker.MediaTypeOptions.All,
        quality: 0.8,
      });

      if (result.canceled || !result.assets || result.assets.length === 0) return;

      const asset = result.assets[0];
      if (!asset.uri) return;

      const type: 'photo' | 'video' = asset.type === 'video' ? 'video' : 'photo';
      setMedia((prev) => [...prev, { uri: asset.uri, type }]);
    } catch (error) {
      console.warn('[Media] Erreur lors de la sélection', error);
    }
  };

  const handleSave = async () => {
    // Hors-ligne sans session active : cachedUserId permet de mettre la prise
    // en file d'attente — elle sera envoyée quand la session sera restaurée.
    const effectiveUserId = user?.id ?? cachedUserId;
    if (!effectiveUserId) {
      Alert.alert(t('common.error'), t('log.authBody'));
      return;
    }

    if (!selectedSpecies) {
      Alert.alert(t('log.speciesTitle'), t('log.speciesBody'));
      return;
    }

    if (!effectiveCoords) {
      Alert.alert(t('log.locationTitle'), t('log.locationBody'), [
        { text: t('common.cancel'), style: 'cancel' },
        { text: t('log.pickOnMap'), onPress: handleOpenLocationPicker },
      ]);
      return;
    }

    const depthFeet =
      depthMeters.trim().length > 0 ? Number.parseFloat(depthMeters.replace(',', '.')) : null;
    const depthValue = depthFeet != null && Number.isFinite(depthFeet) ? depthFeet * 0.3048 : null; // pieds → mètres
    // Les champs poids/longueur sont saisis dans l'unité préférée de
    // l'utilisateur, mais toujours stockés en lb / pouces dans Supabase.
    const weightInput =
      weightLbs.trim().length > 0 ? Number.parseFloat(weightLbs.replace(',', '.')) : null;
    const weightValue =
      weightInput != null && Number.isFinite(weightInput) ? storeWeight(weightInput, settings.weightUnit) : null;
    const lengthInput =
      lengthInches.trim().length > 0 ? Number.parseFloat(lengthInches.replace(',', '.')) : null;
    const lengthValue =
      lengthInput != null && Number.isFinite(lengthInput) ? storeLength(lengthInput, settings.lengthUnit) : null;
    const speedParsed = speedInput.trim() ? Number.parseFloat(speedInput.replace(',', '.')) : speedKmh;
    const speedValue = speedParsed != null && Number.isFinite(speedParsed) ? speedParsed : null;

    const sizeCategoryValue: SizeCategory | null =
      sizeMode === 'approx' ? sizeCategory : null;

    const payload: CatchPayload = {
      // UUID créé ici, une fois pour toutes : c'est lui qui rend l'envoi au
      // serveur rejouable sans créer de doublon.
      id: generateUuid(),
      user_id: effectiveUserId,
      map_id: null, // TODO: brancher sur la carte sélectionnée (personnelle / partagée)
      trip_id: activeTrip?.id ?? null,
      species: selectedSpecies,
      lure: isSitePrometteur ? null : (selectedLure?.name ?? null),
      latitude: effectiveCoords.latitude,
      longitude: effectiveCoords.longitude,
      lake_name: LAKE_NAME_FEATURE ? lakeName : null,
      depth_meters: depthValue,
      depth_source: depthValue != null ? 'manual' : sonarDepthMeters != null ? 'sonar' : null,
      temperature_c: isSitePrometteur ? null : temperatureC,
      wind_speed_kmh: isSitePrometteur ? null : windSpeedKmh,
      // La colonne est INTEGER
      wind_direction_deg: isSitePrometteur || windDirectionDeg == null ? null : Math.round(windDirectionDeg),
      speed_kmh: speedValue,
      weather_conditions: isSitePrometteur ? null : weatherConditions,
      size_category: isSitePrometteur ? null : sizeCategoryValue,
      weight_lbs: isSitePrometteur ? null : (sizeMode === 'weight' ? weightValue : null),
      length_inches: isSitePrometteur ? null : (sizeMode === 'length' ? lengthValue : null),
      notes: notes.trim().length > 0 ? notes.trim() : null,
      caught_at: catchDateTime.toISOString(),
      local_id: null,
    };

    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      // ── Enregistrement LOCAL : c'est lui, la sauvegarde ──────────────────
      // Un seul chemin, avec ou sans réseau : la prise (et ses médias) est
      // écrite dans la file d'attente de l'appareil, puis le moteur de
      // synchronisation l'envoie au serveur en arrière-plan. Le pêcheur
      // n'attend jamais le réseau, et rien ne dépend de la qualité du signal.
      const persistedMedia = isSitePrometteur ? [] : await persistMediaForOffline(media);
      await enqueueCatch({ payload, media: persistedMedia });
    } catch (error) {
      // L'écriture locale a échoué (stockage plein…) : on le DIT, on ne ferme pas
      // le formulaire — la saisie reste à l'écran pour un nouvel essai.
      console.warn('[LogCatch] Enregistrement local impossible', error);
      Alert.alert(t('common.error'), t('log.saveFailed'));
      savingRef.current = false;
      setSaving(false);
      return;
    }

    saveLastCatchSettings({
      species: payload.species,
      lure: selectedLure?.name ?? undefined,
      sizeCategory: sizeCategoryValue ?? undefined,
    }).catch(() => undefined);

    const online = await isOnline();
    setSaving(false);
    if (online && user?.id) {
      Alert.alert(t('log.savedTitle'), t('log.savedBody'));
    } else {
      Alert.alert(t('log.offlineTitle'), t('log.offlineBody'));
    }
    // Le pêcheur a pu quitter le formulaire pendant l'enregistrement (copie
    // d'une longue vidéo) et ouvrir autre chose : `router.back()` fermerait
    // CET écran-là. La prise est enregistrée ; la navigation n'est plus à nous.
    if (!navigation.isFocused()) return;
    navigateAfterSave();
  };

  return (
    <KeyboardAvoidingView
      style={styles.root}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <View style={[styles.header, { paddingTop: insets.top + 6 }]}>
        <TouchableOpacity
          onPress={() => router.back()}
          style={styles.backButton}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
        >
          <Text style={styles.backButtonText}>←</Text>
        </TouchableOpacity>
        <AutoFieldText style={styles.headerTitle}>{t('log.title')}</AutoFieldText>
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[styles.scrollContent, { paddingBottom: 100 + insets.bottom }]}
        showsVerticalScrollIndicator={false}
      >
        {/* Section Emplacement */}
        <View style={styles.section}>
          <SectionTitle>{t('log.sectionLocation')}</SectionTitle>

          {autoLoading && !hasLocation && (
            <View style={styles.autoLoadingRow}>
              <ActivityIndicator size="small" color={ACCENT_COLOR} />
              <AutoFieldText style={styles.autoLoadingText}>{t('log.locating')}</AutoFieldText>
            </View>
          )}
          {/* La recherche d'ouverture n'a rien donné : le GPS reste à l'écoute,
              et la carte reste proposée (bouton ci-dessous). */}
          {gpsListening && !autoLoading && (
            <View style={styles.autoLoadingRow}>
              <ActivityIndicator size="small" color={ACCENT_COLOR} />
              <AutoFieldText style={styles.autoLoadingText}>{t('log.gpsStillSearching')}</AutoFieldText>
            </View>
          )}

          <View style={styles.emplacementRow}>
            {/* Colonne gauche : badges GPS + date/heure éditables */}
            <View style={styles.emplacementLeft}>
              {LAKE_NAME_FEATURE && (
                <Text style={styles.lakeNameTitle}>
                  {lakeLoading || autoLoading ? '🏔  Récupération du lac…' : lakeName ?? '🏔  Lac inconnu'}
                </Text>
              )}

              <AutoFieldBadge
                icon="📍"
                value={
                  hasLocation
                    ? `${effectiveCoords!.latitude.toFixed(4)}, ${effectiveCoords!.longitude.toFixed(4)}`
                    : autoLoading ? t('log.gps') : t('log.pickOnMap')
                }
                onPress={hasLocation || !autoLoading ? handleOpenLocationPicker : undefined}
                modified={!!manualLocation}
              />

              {/* Date et heure */}
              {Platform.OS === 'web' ? (
                <View style={styles.dateTimeButton}>
                  <Text style={styles.dateTimeBtnIcon}>📅</Text>
                  <TextInput
                    style={[styles.dateTimeBtnDate, { flex: 1, padding: 0 }]}
                    value={webDate}
                    onChangeText={setWebDate}
                    onBlur={handleWebDateBlur}
                    placeholder={t('log.datePlaceholder')}
                    placeholderTextColor={ACCENT_COLOR}
                    maxLength={10}
                  />
                  <Text style={[styles.dateTimeBtnTime, { marginHorizontal: 8, opacity: 1 }]}>🕐</Text>
                  <TextInput
                    style={[styles.dateTimeBtnTime, { padding: 0, opacity: 1 }]}
                    value={webTime}
                    onChangeText={setWebTime}
                    onBlur={handleWebTimeBlur}
                    placeholder="HH:MM"
                    placeholderTextColor={ACCENT_COLOR}
                    maxLength={5}
                  />
                </View>
              ) : (
                <>
                  <TouchableOpacity
                    style={styles.dateTimeButton}
                    onPress={() => {
                      if (Platform.OS === 'android') handlePickAndroidDateTime();
                      else setShowDateTimePicker(true);
                    }}
                    activeOpacity={0.8}
                  >
                    <Text style={styles.dateTimeBtnIcon}>📅</Text>
                    <View style={styles.dateTimeBtnText}>
                      <Text style={styles.dateTimeBtnDate}>
                        {catchDateTime.toLocaleDateString(locale, { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' })}
                      </Text>
                      <Text style={styles.dateTimeBtnTime}>
                        🕐 {catchDateTime.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}
                      </Text>
                    </View>
                    <Text style={styles.dateTimeBtnChevron}>›</Text>
                  </TouchableOpacity>
                  {showDateTimePicker && (
                    <DateTimePicker
                      value={catchDateTime}
                      mode="datetime"
                      display="spinner"
                      maximumDate={new Date()}
                      onChange={handlePickerChange}
                      locale={locale}
                    />
                  )}
                </>
              )}

              {/* Vitesse — pré-remplie par GPS, éditable manuellement */}
              <View style={[
                styles.autoField,
                speedModified ? styles.autoFieldModified : styles.autoFieldAuto,
                { marginTop: 8 },
              ]}>
                <Text style={styles.badgeIconText}>🚤</Text>
                <TextInput
                  style={styles.badgeTextInput}
                  value={speedInput}
                  onChangeText={(v) => { setSpeedInput(v); setSpeedModified(true); }}
                  placeholder={autoLoading ? t('log.gps') : '—'}
                  placeholderTextColor={TEXT_MUTED}
                  keyboardType="decimal-pad"
                />
                <Text style={[styles.badgeIconText, { marginLeft: 2, marginRight: 0 }]}>km/h</Text>
              </View>
            </View>

            {/* Colonne droite : miniature de la carte */}
            {hasLocation && (
              <View style={styles.emplacementRight}>
                <StaticMapView
                  key={`${effectiveCoords!.latitude.toFixed(5)},${effectiveCoords!.longitude.toFixed(5)}`}
                  coordinate={effectiveCoords!}
                  height={225}
                  onPress={handleOpenLocationPicker}
                />
              </View>
            )}
          </View>
        </View>

        {/* Section Météo — masquée pour "Site prometteur" */}
        {!isSitePrometteur && (
          <View style={styles.section}>
            <SectionTitle>{t('log.sectionWeather')}</SectionTitle>
            <View style={styles.autoFieldsRow}>
              <AutoFieldBadge
                icon={weatherConditionsIcon}
                value={weatherConditions ?? (autoLoading ? t('home.weatherLoading') : '—')}
              />
              <AutoFieldBadge
                icon="🌡"
                value={temperatureC != null ? fmtTemp(temperatureC) : (autoLoading ? t('home.weatherLoading') : '—')}
              />
              <AutoFieldBadge
                icon="💨"
                value={
                  windSpeedKmh != null
                    ? windDirectionDeg != null
                      ? `${windDegToCompass(windDirectionDeg)} ${windSpeedKmh.toFixed(0)} km/h`
                      : `${windSpeedKmh.toFixed(0)} km/h`
                    : autoLoading ? t('home.weatherLoading') : '—'
                }
              />
            </View>
          </View>
        )}

        {/* Species */}
        <View style={styles.section}>
          <SectionTitle>{t('log.sectionSpecies')}</SectionTitle>
          <View style={styles.chipRow}>
            {activeSpecies.map((s) => (
              <Chip
                key={s}
                label={s}
                selected={selectedSpecies === s}
                onPress={() => setSelectedSpecies(s)}
              />
            ))}
          </View>
        </View>

        {/* Leurre — masqué pour "Site prometteur" */}
        {!isSitePrometteur && (
          <View style={styles.section}>
            <SectionTitle>{t('log.sectionLure')}</SectionTitle>
            <TouchableOpacity
              style={styles.lureButton}
              onPress={() => setShowLurePicker(true)}
              activeOpacity={0.8}
            >
              {selectedLure ? (
                <>
                  <Text style={styles.lureButtonEmoji}>🪝</Text>
                  <View style={styles.lureButtonInfo}>
                    <AutoFieldText style={styles.lureButtonName}>{selectedLure.name}</AutoFieldText>
                    {(selectedLure.size || selectedLure.color) ? (
                      <AutoFieldText style={styles.lureButtonBrand}>
                        {[selectedLure.size, selectedLure.color].filter(Boolean).join(' · ')}
                      </AutoFieldText>
                    ) : null}
                  </View>
                  <AutoFieldText style={styles.lureButtonChange}>{t('log.change')}</AutoFieldText>
                </>
              ) : (
                <>
                  <Text style={styles.lureButtonEmoji}>🪝</Text>
                  <AutoFieldText style={styles.lureButtonPlaceholder}>
                    {t('log.chooseLure')}
                  </AutoFieldText>
                  <AutoFieldText style={styles.lureButtonChange}>›</AutoFieldText>
                </>
              )}
            </TouchableOpacity>
            <LurePicker
              visible={showLurePicker}
              selectedLureName={selectedLure?.name ?? null}
              userLures={userLures}
              onSelect={(lure) => { setSelectedLure(lure); setShowLurePicker(false); }}
              onCreateNew={() => { setShowLurePicker(false); setShowLureForm(true); }}
              onClose={() => setShowLurePicker(false)}
            />
            <LureFormModal
              visible={showLureForm}
              onSave={async (data) => {
                if (!knownUserId) return;
                setShowLureForm(false);
                // Sans réseau, le leurre est créé localement et envoyé plus tard
                const created = await createUserLure(knownUserId, data);
                if (!created) {
                  Alert.alert(t('common.error'), t('lures.createError'));
                  return;
                }
                setUserLures((prev) =>
                  [...prev.filter((l) => l.id !== created.id), created]
                    .sort((a, b) => a.name.localeCompare(b.name)),
                );
                setSelectedLure(created);
                // La photo choisie part ensuite, sans faire attendre le formulaire
                if (isLocalLurePhoto(data.localPhotoUri)) {
                  const withPhoto = await attachLurePhoto(knownUserId, created, data.localPhotoUri);
                  if (withPhoto) {
                    setUserLures((prev) => prev.map((l) => (l.id === withPhoto.id ? withPhoto : l)));
                    setSelectedLure((prev) => (prev?.id === withPhoto.id ? withPhoto : prev));
                  } else {
                    Alert.alert(t('lures.photoWarnTitle'), t('lures.photoWarnBody'));
                  }
                }
              }}
              onClose={() => setShowLureForm(false)}
            />
          </View>
        )}

        {/* Depth */}
        <View style={styles.section}>
          <SectionTitle>{t('log.sectionDepth')}</SectionTitle>

          {sonarDepthMeters != null && (
            <View style={styles.autoFieldsRow}>
              <View style={styles.autoField}>
                <AutoFieldText style={styles.autoFieldIcon}>📡</AutoFieldText>
                <AutoFieldText style={styles.autoFieldLabel}>Sonar:</AutoFieldText>
                <AutoFieldText style={styles.autoFieldValue}>
                  {(sonarDepthMeters * 3.28084).toFixed(1)} pi
                </AutoFieldText>
              </View>
            </View>
          )}

          <View style={[styles.inputGroup, { maxWidth: 260 }]}>
            <TextInput
              style={styles.input}
              placeholder={t('log.depthPlaceholder')}
              placeholderTextColor={TEXT_MUTED}
              keyboardType="decimal-pad"
              value={depthMeters}
              onChangeText={setDepthMeters}
            />
          </View>
        </View>

        {/* Grosseur — masquée pour "Site prometteur" */}
        {!isSitePrometteur && <View style={styles.section}>
          <SectionTitle>{t('log.sectionSize')}</SectionTitle>

          <View style={styles.sizeToggleRow}>
            <SizeToggleButton
              label={t('log.sizeApprox')}
              active={sizeMode === 'approx'}
              onPress={() => setSizeMode('approx')}
            />
            <SizeToggleButton
              label={t('log.sizeWeight', { unit: t(`unit.${settings.weightUnit}`) })}
              active={sizeMode === 'weight'}
              onPress={() => setSizeMode('weight')}
            />
            <SizeToggleButton
              label={t('log.sizeLength', { unit: t(`unit.${settings.lengthUnit}`) })}
              active={sizeMode === 'length'}
              onPress={() => setSizeMode('length')}
            />
          </View>

          {sizeMode === 'approx' && (
            <View style={styles.chipRow}>
              <Chip
                label={t('log.small')}
                selected={sizeCategory === 'small'}
                onPress={() => setSizeCategory('small')}
              />
              <Chip
                label={t('log.medium')}
                selected={sizeCategory === 'medium'}
                onPress={() => setSizeCategory('medium')}
              />
              <Chip
                label={t('log.large')}
                selected={sizeCategory === 'large'}
                onPress={() => setSizeCategory('large')}
              />
              <Chip
                label={t('log.trophy')}
                selected={sizeCategory === 'trophy'}
                onPress={() => setSizeCategory('trophy')}
              />
            </View>
          )}

          {sizeMode === 'weight' && (
            <View style={styles.inputGroup}>
              <TextInput
                style={styles.input}
                placeholder={t(settings.weightUnit === 'kg' ? 'log.weightPlaceholderKg' : 'log.weightPlaceholderLb')}
                placeholderTextColor={TEXT_MUTED}
                keyboardType="decimal-pad"
                value={weightLbs}
                onChangeText={setWeightLbs}
              />
            </View>
          )}

          {sizeMode === 'length' && (
            <View style={styles.inputGroup}>
              <TextInput
                style={styles.input}
                placeholder={t(settings.lengthUnit === 'cm' ? 'log.lengthPlaceholderCm' : 'log.lengthPlaceholderIn')}
                placeholderTextColor={TEXT_MUTED}
                keyboardType="decimal-pad"
                value={lengthInches}
                onChangeText={setLengthInches}
              />
            </View>
          )}
        </View>}

        {/* Photos / Vidéos — masquées pour "Site prometteur" */}
        {!isSitePrometteur && (
          <View style={styles.section}>
            <SectionTitle>{t('log.sectionMedia')}</SectionTitle>
            <TouchableOpacity style={styles.mediaButton} onPress={handlePickMedia} activeOpacity={0.85}>
              <Text style={{ fontSize: 22 }}>📸</Text>
              <Text style={styles.mediaButtonText}>{t('log.addMedia')}</Text>
            </TouchableOpacity>
            {media.length > 0 && (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginTop: 10 }}>
                {media.map((item, idx) => (
                  <View key={idx} style={styles.mediaThumbnailContainer}>
                    <Image source={{ uri: item.uri }} style={styles.mediaThumbnailPreview} />
                    {item.type === 'video' && (
                      <View style={styles.mediaThumbnailVideoOverlay}>
                        <Text style={{ color: '#fff', fontSize: 14 }}>▶</Text>
                      </View>
                    )}
                    <TouchableOpacity
                      style={styles.mediaThumbnailRemove}
                      onPress={() => setMedia((prev) => prev.filter((_, i) => i !== idx))}
                      hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                    >
                      <Text style={{ color: '#fff', fontSize: 12, fontWeight: 'bold' }}>✕</Text>
                    </TouchableOpacity>
                  </View>
                ))}
              </ScrollView>
            )}
          </View>
        )}

        {/* Assignation de carte — désactivée, à réactiver plus tard */}
        {false && (
          <View style={styles.section}>
            <SectionTitle>🗺 Ajouter à quelle carte</SectionTitle>
            <View style={styles.mapSelector}>
              <MapOptionCard
                title="📌 Ma carte personnelle"
                description="Visible uniquement par vous"
                selected={selectedMapOption === 'personal'}
                onPress={() => setSelectedMapOption('personal')}
              />
              <MapOptionCard
                title="🤝 Carte partagée"
                description="Partagée avec vos partenaires de pêche"
                selected={selectedMapOption === 'shared'}
                onPress={() => setSelectedMapOption('shared')}
              />
            </View>
          </View>
        )}

        {/* Notes */}
        <View style={styles.section}>
          <SectionTitle>{t('log.sectionNotes')}</SectionTitle>
          <TextInput
            style={[styles.input, styles.notesInput]}
            multiline
            numberOfLines={4}
            placeholder={t('log.notesPlaceholder')}
            placeholderTextColor={TEXT_MUTED}
            value={notes}
            onChangeText={setNotes}
          />
        </View>

        <View style={styles.bottomSpacer} />
      </ScrollView>

      <TouchableOpacity
        style={[styles.saveButton, { bottom: insets.bottom + 16 }, saving && styles.saveButtonDisabled]}
        activeOpacity={0.9}
        onPress={saving ? undefined : handleSave}
      >
        {saving ? (
          <ActivityIndicator color="#0B1A2B" />
        ) : (
          <AutoFieldText style={styles.saveButtonText}>{t('log.save')}</AutoFieldText>
        )}
      </TouchableOpacity>

      <Modal visible={showLocationPicker} animationType="slide" statusBarTranslucent>
        <View style={styles.pickerContainer}>
          <View style={[styles.pickerHeader, { paddingTop: insets.top + 12 }]}>
            <TouchableOpacity onPress={() => setShowLocationPicker(false)} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
              <Text style={styles.pickerCancel}>{t('common.cancel')}</Text>
            </TouchableOpacity>
            <Text style={styles.pickerTitle}>{t('log.editLocation')}</Text>
            <TouchableOpacity onPress={handleConfirmLocation} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
              <Text style={styles.pickerConfirm}>{t('common.confirm')}</Text>
            </TouchableOpacity>
          </View>

          <Text style={styles.pickerHint}>{t('log.pickerHint')}</Text>

          {pickerCoord && (
            <LocationPickerMap
              coordinate={pickerCoord}
              onCoordinateChange={setPickerCoord}
            />
          )}

          <View style={[styles.pickerFooter, { paddingBottom: 14 + insets.bottom }]}>
            <Text style={styles.pickerCoordsText}>
              {pickerCoord
                ? `${pickerCoord.latitude.toFixed(5)}, ${pickerCoord.longitude.toFixed(5)}`
                : ''}
            </Text>
            {manualLocation && (
              <TouchableOpacity
                onPress={() => {
                  handleResetLocation();
                  setShowLocationPicker(false);
                }}
                style={styles.pickerResetBtn}
              >
                <Text style={styles.pickerResetText}>{t('log.resetGps')}</Text>
              </TouchableOpacity>
            )}
          </View>
        </View>
      </Modal>
    </KeyboardAvoidingView>
  );
}

type SectionTitleProps = {
  children: React.ReactNode;
};

function SectionTitle({ children }: SectionTitleProps) {
  return (
    <AutoFieldText style={styles.sectionTitleText}>
      {children}
    </AutoFieldText>
  );
}

type ChipProps = {
  label: string;
  selected: boolean;
  onPress: () => void;
};

function Chip({ label, selected, onPress }: ChipProps) {
  return (
    <TouchableOpacity
      onPress={onPress}
      style={[styles.chip, selected && styles.chipSelected]}
      activeOpacity={0.85}
    >
      <AutoFieldText style={[styles.chipText, selected && styles.chipTextSelected]}>
        {label}
      </AutoFieldText>
    </TouchableOpacity>
  );
}

type SizeToggleButtonProps = {
  label: string;
  active: boolean;
  onPress: () => void;
};

function SizeToggleButton({ label, active, onPress }: SizeToggleButtonProps) {
  return (
    <TouchableOpacity
      style={[styles.sizeToggleButton, active && styles.sizeToggleButtonActive]}
      onPress={onPress}
      activeOpacity={0.9}
    >
      <AutoFieldText
        style={[styles.sizeToggleButtonText, active && styles.sizeToggleButtonTextActive]}
      >
        {label}
      </AutoFieldText>
    </TouchableOpacity>
  );
}

type MapOptionCardProps = {
  title: string;
  description: string;
  selected: boolean;
  onPress: () => void;
};

function MapOptionCard({ title, description, selected, onPress }: MapOptionCardProps) {
  return (
    <TouchableOpacity
      style={[styles.mapOption, selected && styles.mapOptionSelected]}
      onPress={onPress}
      activeOpacity={0.9}
    >
      <View style={[styles.mapRadio, selected && styles.mapRadioSelected]} />
      <View style={styles.mapInfo}>
        <AutoFieldText style={styles.mapTitle}>{title}</AutoFieldText>
        <AutoFieldText style={styles.mapDescription}>{description}</AutoFieldText>
      </View>
    </TouchableOpacity>
  );
}


type AutoFieldTextProps = {
  children: React.ReactNode;
  style?: object;
};

function AutoFieldText({ children, style }: AutoFieldTextProps) {
  return <ActivityIndicatorText style={style}>{children}</ActivityIndicatorText>;
}

// Petit wrapper pour avoir un composant texte unique si l'app utilise un composant Thème plus tard.
function ActivityIndicatorText({
  children,
  style,
}: {
  children: React.ReactNode;
  style?: object;
}) {
  // On utilise simplement TextInput pour garder le Text natif sans importer de Themed.Text ici.
  // Cela permet d'éviter les conflits de thème tout en restant simple.
  // eslint-disable-next-line react-native/no-inline-styles
  return (
    <TextInput style={[{ color: TEXT_PRIMARY }, style]} editable={false} value={String(children)} />
  );
}

type AutoFieldBadgeProps = {
  icon: string;
  value: string;
  onPress?: () => void;
  modified?: boolean;
};

function AutoFieldBadge({ icon, value, onPress, modified }: AutoFieldBadgeProps) {
  const inner = (
    <View style={[styles.autoField, styles.autoFieldAuto, modified && styles.autoFieldModified]}>
      <AutoFieldText style={styles.autoFieldIcon}>{icon}</AutoFieldText>
      <AutoFieldText style={styles.autoFieldValue}>{value}</AutoFieldText>
      {onPress && <Text style={styles.autoFieldEditIcon}>✏️</Text>}
    </View>
  );

  if (onPress) {
    return (
      <TouchableOpacity onPress={onPress} activeOpacity={0.75}>
        {inner}
      </TouchableOpacity>
    );
  }
  return inner;
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: BG_COLOR,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingTop: 0,
    paddingBottom: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: BORDER_COLOR,
    backgroundColor: BG_COLOR,
  },
  backButton: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 12,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: BORDER_COLOR,
  },
  backButtonText: {
    fontSize: 17,
    color: TEXT_PRIMARY,
  },
  headerTitle: {
    fontSize: 20,
    fontWeight: '700',
    color: TEXT_PRIMARY,
    letterSpacing: -0.2,
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    paddingTop: 20,
  },
  section: {
    paddingHorizontal: 20,
    marginBottom: 24,
  },
  sectionTitleText: {
    fontSize: 11,
    textTransform: 'uppercase',
    letterSpacing: 1,
    color: ACCENT_COLOR,
    marginBottom: 12,
    fontWeight: '700',
  },
  autoFieldsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 8,
  },
  autoField: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 20,
    backgroundColor: CARD_COLOR,
    borderWidth: 1,
    borderColor: BORDER_COLOR,
  },
  autoFieldAuto: {
    borderColor: colors.accentGlow,
    backgroundColor: colors.accentSubtle,
  },
  autoFieldIcon: {
    fontSize: 13,
    marginRight: 5,
    width: 22,
    flexShrink: 0,
  },
  autoFieldLabel: {
    fontSize: 11,
    color: TEXT_MUTED,
    marginRight: 4,
  },
  autoFieldValue: {
    fontSize: 12,
    fontWeight: '600',
    color: ACCENT_COLOR,
  },
  autoLoadingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 8,
  },
  autoLoadingText: {
    fontSize: 13,
    color: TEXT_MUTED,
  },
  lakeNameTitle: {
    fontSize: 22,
    fontWeight: '700',
    color: TEXT_PRIMARY,
    marginBottom: 12,
    letterSpacing: -0.3,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  // ── Emplacement 2 colonnes ───────────────────────────────────────────────────
  emplacementRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
  },
  emplacementLeft: {
    flex: 1,
    maxWidth: 310,
  },
  emplacementRight: {
    width: 225,
    maxWidth: 225,
    borderRadius: 14,
    overflow: 'hidden',
  },
  badgeIconText: {
    fontSize: 13,
    marginRight: 5,
  },
  badgeTextInput: {
    fontSize: 12,
    fontWeight: '600',
    color: ACCENT_COLOR,
    flex: 1,
    padding: 0,
  },
  // ── Bouton média unique ──────────────────────────────────────────────────────
  mediaButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    paddingVertical: 16,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: BORDER_COLOR,
    borderStyle: 'dashed',
    backgroundColor: CARD_COLOR,
    maxWidth: 360,
    alignSelf: 'flex-start',
  },
  mediaButtonText: {
    fontSize: 14,
    color: TEXT_MUTED,
    fontWeight: '500',
  },
  mediaThumbnailContainer: {
    width: 72,
    height: 72,
    marginRight: 8,
    borderRadius: 10,
    overflow: 'hidden',
    position: 'relative',
  },
  mediaThumbnailPreview: {
    width: 72,
    height: 72,
  },
  mediaThumbnailVideoOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.35)',
  },
  mediaThumbnailRemove: {
    position: 'absolute',
    top: 4,
    right: 4,
    backgroundColor: 'rgba(0,0,0,0.55)',
    borderRadius: 10,
    width: 20,
    height: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // ── Chips ────────────────────────────────────────────────────────────────────
  chip: {
    paddingHorizontal: 16,
    paddingVertical: 9,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: BORDER_COLOR,
    backgroundColor: CARD_COLOR,
    maxWidth: 180,
  },
  chipSelected: {
    borderColor: ACCENT_COLOR,
    backgroundColor: colors.accentSubtle,
  },
  chipText: {
    fontSize: 13,
    color: TEXT_MUTED,
    fontWeight: '500',
  },
  chipTextSelected: {
    color: ACCENT_COLOR,
    fontWeight: '700',
  },
  inputGroup: {
    marginBottom: 14,
  },
  input: {
    borderRadius: 14,
    borderWidth: 1,
    borderColor: BORDER_COLOR,
    backgroundColor: CARD_COLOR,
    paddingHorizontal: 16,
    paddingVertical: Platform.OS === 'ios' ? 13 : 10,
    fontSize: 15,
    color: TEXT_PRIMARY,
  },
  notesInput: {
    height: 100,
    textAlignVertical: 'top',
  },
  sizeToggleRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 12,
  },
  sizeToggleButton: {
    flex: 1,
    maxWidth: 160,
    paddingVertical: 9,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: BORDER_COLOR,
    backgroundColor: CARD_COLOR,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sizeToggleButtonActive: {
    borderColor: ACCENT_COLOR,
    backgroundColor: colors.accentSubtle,
  },
  sizeToggleButtonText: {
    fontSize: 12,
    color: TEXT_MUTED,
    fontWeight: '500',
  },
  sizeToggleButtonTextActive: {
    color: ACCENT_COLOR,
    fontWeight: '700',
  },
  photoRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 10,
  },
  photoSlot: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 18,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: BORDER_COLOR,
    borderStyle: 'dashed',
    backgroundColor: CARD_COLOR,
  },
  photoSlotIcon: {
    fontSize: 22,
    marginBottom: 6,
  },
  photoSlotText: {
    fontSize: 12,
    color: TEXT_MUTED,
    fontWeight: '500',
  },
  mapSelector: {
    gap: 10,
  },
  mapOption: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 14,
    paddingHorizontal: 16,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: BORDER_COLOR,
    backgroundColor: CARD_COLOR,
  },
  mapOptionSelected: {
    borderColor: ACCENT_COLOR,
    backgroundColor: colors.accentSubtle,
  },
  mapRadio: {
    width: 18,
    height: 18,
    borderRadius: 9,
    borderWidth: 2,
    borderColor: TEXT_MUTED,
    marginRight: 12,
  },
  mapRadioSelected: {
    borderColor: ACCENT_COLOR,
    backgroundColor: colors.accentStrong,
  },
  mapInfo: {
    flex: 1,
  },
  mapTitle: {
    fontSize: 14,
    fontWeight: '600',
    color: TEXT_PRIMARY,
    marginBottom: 2,
  },
  mapDescription: {
    fontSize: 12,
    color: TEXT_MUTED,
  },
  bottomSpacer: {
    height: 40,
  },
  saveButton: {
    position: 'absolute',
    left: 16,
    right: 16,
    bottom: 0,
    paddingVertical: 16,
    borderRadius: 999,
    backgroundColor: ACCENT_COLOR,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: colors.accent,
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.35,
    shadowRadius: 20,
    elevation: 8,
  },
  saveButtonDisabled: {
    opacity: 0.65,
  },
  saveButtonText: {
    fontSize: 16,
    fontWeight: '700',
    color: colors.bg,
  },

  dateTimeButton: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 8,
    paddingVertical: 10,
    paddingHorizontal: 14,
    borderRadius: 14,
    backgroundColor: colors.accentSubtle,
    borderWidth: 1,
    borderColor: colors.accentGlow,
  },
  dateTimeBtnIcon: {
    fontSize: 16,
    marginRight: 8,
  },
  dateTimeBtnText: {
    flex: 1,
  },
  dateTimeBtnDate: {
    fontSize: 13,
    fontWeight: '700',
    color: ACCENT_COLOR,
  },
  dateTimeBtnTime: {
    fontSize: 12,
    color: ACCENT_COLOR,
    marginTop: 2,
    opacity: 0.8,
  },
  dateTimeBtnChevron: {
    fontSize: 20,
    color: ACCENT_COLOR,
    marginLeft: 6,
    fontWeight: '300',
  },

  // Auto-field badge: modified state
  autoFieldModified: {
    borderColor: colors.warning,
    backgroundColor: colors.warningSubtle,
  },
  autoFieldEditIcon: {
    fontSize: 10,
    marginLeft: 4,
  },

  // Location picker modal
  pickerContainer: {
    flex: 1,
    backgroundColor: BG_COLOR,
  },
  pickerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingTop: 0,
    paddingBottom: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: BORDER_COLOR,
  },
  pickerTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: TEXT_PRIMARY,
  },
  pickerCancel: {
    fontSize: 15,
    color: TEXT_MUTED,
  },
  pickerConfirm: {
    fontSize: 15,
    fontWeight: '600',
    color: ACCENT_COLOR,
  },
  pickerHint: {
    textAlign: 'center',
    fontSize: 12,
    color: TEXT_MUTED,
    paddingVertical: 8,
  },
  pickerMap: { flex: 1 },
  pickerFooter: {
    paddingHorizontal: 18,
    paddingTop: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: BORDER_COLOR,
    gap: 10,
  },
  pickerCoordsText: {
    fontSize: 13,
    color: TEXT_MUTED,
    textAlign: 'center',
  },
  pickerResetBtn: {
    alignSelf: 'center',
    paddingVertical: 7,
    paddingHorizontal: 18,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: colors.warning,
    backgroundColor: colors.warningSubtle,
  },
  pickerResetText: {
    fontSize: 13,
    color: colors.warning,
    fontWeight: '500',
  },

  // ── Bouton de sélection de leurre ─────────────────────────────────────────
  lureButton: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surface2,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm + 2,
    minHeight: 52,
  },
  lureButtonEmoji: {
    fontSize: 26,
    marginRight: spacing.md,
  },
  lureButtonInfo: {
    flex: 1,
  },
  lureButtonName: {
    fontSize: 15,
    color: colors.textPrimary,
    fontWeight: '500',
  },
  lureButtonBrand: {
    fontSize: 12,
    color: colors.textMuted,
    marginTop: 1,
  },
  lureButtonPlaceholder: {
    flex: 1,
    fontSize: 15,
    color: colors.textMuted,
  },
  lureButtonChange: {
    fontSize: 14,
    color: colors.accent,
    fontWeight: '600',
    marginLeft: spacing.sm,
  },
});

