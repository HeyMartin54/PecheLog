import { type ComponentProps, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import DateTimePicker from '@react-native-community/datetimepicker';
import {
  ActivityIndicator,
  Alert,
  Modal,
  PixelRatio,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import MapView, { Marker, Polygon, Region } from 'react-native-maps';
import { useFocusEffect } from '@react-navigation/native';
import * as Location from 'expo-location';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useAuth } from '@/contexts/AuthContext';
import { useSettings } from '@/contexts/SettingsContext';
import {
  useMarkerIcons,
  androidMarkerBox,
  fallbackPinLayout,
  CLUSTER_ANCHOR,
  PIN_ANCHOR,
  type MarkerSpec,
  markerSettings,
} from '@/components/MarkerIconFactory';
import { useCatches } from '@/lib/hooks/useCatches';
import { useSpeciesColors } from '@/lib/hooks/useSpeciesColors';
import { pickAndroid } from '@/lib/androidDateTimePicker';
import { getPositionSafe } from '@/lib/locationSafe';
import {
  clusterCatches,
  clusterOpenRegion,
  endOfLocalDay,
  isNearRegion,
  isTightView,
  quantizeDelta,
  regionForPoints,
  sortByRecent,
  startOfLocalDay,
  type Cluster as MapCluster,
} from '@/lib/mapClusters';
import {
  DEFAULT_MAP_CENTER,
  DEFAULT_QUICK_ZONE_RADIUS_IDX,
  QUICK_ZONE_RADII,
  createZone,
  deleteZone,
  fetchZoneCatches,
  formatRadius,
  leaveZone,
  loadCachedZoneCatches,
  loadCachedZones,
  loadZones,
  makeCirclePolygon,
  pointInPolygon,
  redeemZoneCode,
  type SharedZone,
  type ZonePoint,
} from '@/lib/zones';
import { colors } from '@/lib/theme';

// ─── Types ───────────────────────────────────────────────────────────────────

type CatchPin = {
  id: string;
  species: string;
  latitude: number;
  longitude: number;
  lake_name: string | null;
  lure: string | null;
  weight_lbs: number | null;
  size_category: string | null;
  weather_conditions: string | null;
  caught_at: string;
  /** Prise encore en file d'attente (pas confirmée par le serveur). */
  pending?: boolean;
};

type FilterState = {
  species: string[];
  lures: string[];
  dateFrom: Date | null;
  dateTo: Date | null;
  weather: string[];
};

type FilterPanel = 'search' | 'zones' | 'species' | 'lure' | 'dates' | 'weather' | null;

type Cluster = MapCluster<CatchPin>;

/** Prise(s) sélectionnée(s) : plusieurs quand elles sont au même endroit. */
type Selection = { ids: string[]; index: number };

const EMPTY_FILTERS: FilterState = { species: [], lures: [], dateFrom: null, dateTo: null, weather: [] };

// ─── Constantes ──────────────────────────────────────────────────────────────

const WEATHER_OPTIONS = ['☀️ Ensoleillé', '⛅ Nuageux', '🌧️ Pluie', '💨 Vent', '❄️ Froid'];

/** Hauteur (en degrés) de la vue « autour de moi » du bouton « Ma position ». */
const LOCATE_ME_DELTA = 0.02;

// Groupe touché de nouveau (voir openCluster) : en deçà de ce délai, c'est un
// double appui pendant que la caméra se déplace (400 ms) ; et deux hauteurs de
// vue qui diffèrent de moins de 5 % sont le même zoom (la hauteur en degrés
// varie un peu quand la carte glisse).
const SAME_GROUP_RETAP_MS = 1000;
const SAME_ZOOM_TOLERANCE = 0.05;

// ─── Helpers ─────────────────────────────────────────────────────────────────


function formatDate(iso: string, locale: string): string {
  return new Date(iso).toLocaleDateString(locale, {
    day: 'numeric', month: 'short', year: 'numeric',
  });
}


function countActiveFilters(f: FilterState): number {
  return f.species.length + f.lures.length + (f.dateFrom ? 1 : 0) + (f.dateTo ? 1 : 0) + f.weather.length;
}

function formatShortDate(d: Date, locale: string): string {
  return d.toLocaleDateString(locale, { day: 'numeric', month: 'short' });
}

function toggleItem(arr: string[], item: string): string[] {
  return arr.includes(item) ? arr.filter((x) => x !== item) : [...arr, item];
}

// ─── Marqueur auto-traqué ──────────────────────────────────────────────────────
// Sur Android, react-native-maps capture la vue custom d'un marqueur dans un bitmap.
// Avec tracksViewChanges=false dès le départ, la capture a lieu AVANT que la vue ait
// sa taille finale → marqueur rogné (typiquement à droite/en bas) ou invisible.
// Ici chaque marqueur traque ses changements le temps d'être peint à la bonne taille,
// puis fige (tracksViewChanges=false) pour éviter la re-capture continue (fuite mémoire
// / ANR / OOM au zoom). Le remount (changement de key au reclustering) relance la traque.
function TrackedMarker({ children, ...props }: ComponentProps<typeof Marker>) {
  const [tracks, setTracks] = useState(true);
  useEffect(() => {
    const t = setTimeout(() => setTracks(false), 800);
    return () => clearTimeout(t);
  }, []);
  return (
    <Marker {...props} tracksViewChanges={tracks}>
      {children}
    </Marker>
  );
}

// ─── Vues custom des marqueurs ────────────────────────────────────────────────
// Android dessine toute vue custom d'un marqueur dans un bitmap de 100 x 100
// pixels (voir MarkerIconFactory). L'épingle d'une prise seule est donc dessinée
// dans un carré de 100 pixels exactement (PinView) : plus rien n'est coupé, et
// sa pointe tombe sur la position. Elle peut aussi être dessinée par une IMAGE,
// comme les groupes : voir `markerSettings.androidPinsAsImages`.

/**
 * Android : tant que l'image d'un marqueur n'est pas décodée (la première fois
 * pour chaque image), la carte dessine son épingle par défaut — ROUGE. Avec
 * `pinColor`, cette épingle éphémère prend la teinte de l'espèce. Sans effet
 * une fois l'image affichée. iOS : rien n'est ajouté (aucun changement).
 */
const androidHue = (color: string) => (Platform.OS === 'android' ? { pinColor: color } : null);

const PIN_SIZE = 26;
const PIN_DOT_SIZE = 8;
const CIRCLE_CENTER_SIZE = 28;

/**
 * Épingle en vue custom : marqueur d'une prise seule sur iOS ; sur Android,
 * épingle de secours tant que l'image n'est pas prête (ou si sa capture échoue).
 */
function PinView({ color }: { color: string }) {
  if (Platform.OS !== 'android') {
    return (
      <View style={styles.pinContainer}>
        <View style={[styles.pinShape, { backgroundColor: color }]}>
          <View style={styles.pinDot} />
        </View>
      </View>
    );
  }
  // Android : carré de 100 pixels, épingle entière dedans, pointe en bas au centre
  const box = androidMarkerBox(PixelRatio.get());
  const { size, left, top } = fallbackPinLayout(box, PIN_SIZE);
  const dot = (size * PIN_DOT_SIZE) / PIN_SIZE;
  return (
    <View style={{ width: box, height: box }}>
      <View
        style={[
          styles.pinShape,
          {
            position: 'absolute', left, top, width: size, height: size,
            borderTopLeftRadius: size / 2, borderTopRightRadius: size / 2, borderBottomRightRadius: size / 2,
            backgroundColor: color,
          },
        ]}
      >
        <View style={[styles.pinDot, { width: dot, height: dot, borderRadius: dot / 2 }]} />
      </View>
    </View>
  );
}

/**
 * Poignée du dessin de zone (ancre 0.5, 0.5). Android : centrée dans le carré
 * de 100 pixels — sinon l'ancre tombait à côté du coin qu'elle déplace.
 */
function HandleBox({ children }: { children: ReactNode }) {
  if (Platform.OS !== 'android') return <>{children}</>;
  const box = androidMarkerBox(PixelRatio.get());
  return (
    <View style={{ width: box, height: box, alignItems: 'center', justifyContent: 'center' }}>
      {children}
    </View>
  );
}

/** Android, écran très dense : une poignée ronde plus grande que la boîte est ramenée à sa taille. */
function fitHandle(size: number) {
  if (Platform.OS !== 'android') return null;
  const box = androidMarkerBox(PixelRatio.get());
  return size <= box ? null : { width: box, height: box, borderRadius: box / 2 };
}

// ─── Composant principal ──────────────────────────────────────────────────────

export default function MapScreen() {
  const router = useRouter();
  const { user, cachedUserId } = useAuth();
  const { t, locale, fmtWeight } = useSettings();
  const insets = useSafeAreaInsets();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mapRef = useRef<any>(null);
  // Dernière région affichée — sert de centre au mode « Zone rapide »
  const lastRegionRef = useRef<Region | null>(null);

  const { getColor, refresh: refreshColors } = useSpeciesColors();

  // ─── Prises : magasin local (cache + file d'attente) ──────────────────────
  // Les marqueurs s'affichent immédiatement, avec ou sans réseau, y compris les
  // prises saisies hors-ligne. La mise à jour depuis le serveur se fait en
  // arrière-plan : elle ne bloque ni la carte ni les gestes, et ne déplace
  // jamais la caméra.
  const { catches: allCatches, loading, fromCache } = useCatches();
  const catches = useMemo(
    () =>
      allCatches.filter(
        (c) => typeof c.latitude === 'number' && typeof c.longitude === 'number',
      ) as CatchPin[],
    [allCatches],
  );

  const [mapReady, setMapReady] = useState(false);
  const [satellite, setSatellite] = useState(false);
  const [filters, setFilters] = useState<FilterState>(EMPTY_FILTERS);
  const [openPanel, setOpenPanel] = useState<FilterPanel>(null);
  const [showDatePicker, setShowDatePicker] = useState<'from' | 'to' | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  // Taille de la vue, arrondie par paliers : le regroupement ne change que
  // lorsque le zoom change vraiment (pas à chaque glissement de la carte).
  const [mapDeltas, setMapDeltas] = useState({ lat: 8, lng: 8 });
  // Dernière région rapportée par la carte, et destination d'un déplacement
  // en cours : seuls les marqueurs proches de l'une ou l'autre sont montés.
  const [viewRegion, setViewRegion] = useState<Region | null>(null);
  const [targetRegion, setTargetRegion] = useState<Region | null>(null);
  const [lakeQuery, setLakeQuery] = useState('');
  // Position de l'utilisateur : le point bleu n'est demandé à la carte qu'une
  // fois la permission accordée (Android ignore la demande sinon, pour de bon).
  const [locationGranted, setLocationGranted] = useState(false);
  const [locating, setLocating] = useState(false);

  // ─── Zones partagées ───────────────────────────────────────────────────────
  const [zones, setZones] = useState<SharedZone[]>([]);
  const [mapSource, setMapSource] = useState<'mine' | string>('mine'); // 'mine' ou zoneId
  const [zoneCatches, setZoneCatches] = useState<CatchPin[]>([]);
  const [zoneLoading, setZoneLoading] = useState(false);
  const [drawing, setDrawing] = useState(false);
  const [drawMode, setDrawMode] = useState<'points' | 'circle'>('points');
  const [circleCenter, setCircleCenter] = useState<ZonePoint | null>(null);
  const [circleRadiusIdx, setCircleRadiusIdx] = useState(DEFAULT_QUICK_ZONE_RADIUS_IDX);
  const [draftPoints, setDraftPoints] = useState<ZonePoint[]>([]);
  // Sauvegarde du tracé manuel pendant un passage en mode cercle (bascule non destructive)
  const manualPointsRef = useRef<ZonePoint[]>([]);
  const [showNameModal, setShowNameModal] = useState(false);
  const [zoneName, setZoneName] = useState('');
  const [savingZone, setSavingZone] = useState(false);
  const [joinCode, setJoinCode] = useState('');
  const [joining, setJoining] = useState(false);

  const myId = user?.id ?? cachedUserId;
  const activeZone = mapSource !== 'mine' ? zones.find((z) => z.id === mapSource) ?? null : null;
  const isOwnActiveZone = activeZone != null && activeZone.owner_id === myId;

  // Couleurs personnalisées : relues à chaque retour sur la carte (elles ont pu
  // être modifiées dans Réglages > Espèces & marqueurs).
  useFocusEffect(useCallback(() => { refreshColors(); }, [refreshColors]));

  // ─── Déplacement de la caméra par l'app ────────────────────────────────────
  // La destination est mémorisée : ses marqueurs sont montés pendant le trajet
  // (sinon ils n'apparaîtraient qu'une fois la caméra arrêtée).
  const moveCamera = useCallback((region: Region, duration: number) => {
    setTargetRegion(region);
    mapRef.current?.animateToRegion(region, duration);
  }, []);

  // ─── Cadrage initial ───────────────────────────────────────────────────────
  // Une seule fois, quand la carte est prête et que des prises sont connues.
  // Ensuite la caméra appartient à l'utilisateur : revenir sur l'onglet ou
  // recevoir une mise à jour ne la déplace plus.
  const didInitialFit = useRef(false);
  useEffect(() => { didInitialFit.current = false; }, [myId]);
  useEffect(() => {
    if (didInitialFit.current || !mapReady || catches.length === 0) return;
    const region = regionForPoints(catches);
    if (!region) return;
    const timer = setTimeout(() => {
      didInitialFit.current = true;
      moveCamera(region, 700);
    }, 300);
    return () => clearTimeout(timer);
  }, [catches, mapReady, moveCamera]);

  const setSelectedCatch = useCallback((c: CatchPin | null) => {
    setSelection(c ? { ids: [c.id], index: 0 } : null);
  }, []);

  // ─── Ma position ───────────────────────────────────────────────────────────
  // Vérification SANS demande à l'utilisateur, à chaque retour sur l'onglet
  // (la permission a pu être accordée depuis le formulaire de prise).
  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      Location.getForegroundPermissionsAsync()
        .then((p) => { if (!cancelled) setLocationGranted(p?.status === 'granted'); })
        .catch(() => undefined);
      return () => { cancelled = true; };
    }, []),
  );

  const locateMe = useCallback(async () => {
    if (locating) return;
    setLocating(true);
    try {
      let granted = locationGranted;
      if (!granted) {
        const asked = await Location.requestForegroundPermissionsAsync();
        granted = asked?.status === 'granted';
        setLocationGranted(granted);
      }
      if (!granted) {
        Alert.alert(t('map.locationDeniedTitle'), t('map.locationDeniedBody'));
        return;
      }
      // GPS de l'appareil : fonctionne sans réseau
      const position = await getPositionSafe(8000);
      if (!position) {
        Alert.alert(t('map.locationUnavailableTitle'), t('map.locationUnavailableBody'));
        return;
      }
      // On garde le zoom courant s'il est déjà plus serré qu'une vue « autour de moi ».
      // La hauteur et la largeur de la vue (en degrés) ne sont PAS égales : sur un
      // téléphone vertical, demander une largeur égale à la hauteur obligeait la
      // carte à reculer d'un tiers à chaque appui. Vue déjà serrée : mêmes
      // dimensions que la vue rapportée par la carte, seul le centre change.
      // Sinon : hauteur par défaut, largeur dans la proportion de la vue.
      const current = lastRegionRef.current;
      const usable =
        current != null &&
        Number.isFinite(current.latitudeDelta) && current.latitudeDelta > 0 &&
        Number.isFinite(current.longitudeDelta) && current.longitudeDelta > 0;
      let latitudeDelta = LOCATE_ME_DELTA;
      let longitudeDelta = LOCATE_ME_DELTA;
      if (current && usable) {
        if (current.latitudeDelta <= LOCATE_ME_DELTA) {
          latitudeDelta = current.latitudeDelta;
          longitudeDelta = current.longitudeDelta;
        } else {
          longitudeDelta = (LOCATE_ME_DELTA * current.longitudeDelta) / current.latitudeDelta;
        }
      }
      moveCamera(
        {
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
          latitudeDelta,
          longitudeDelta,
        },
        600,
      );
    } catch (e) {
      console.warn('[Map] position indisponible', e);
      Alert.alert(t('map.locationUnavailableTitle'), t('map.locationUnavailableBody'));
    } finally {
      setLocating(false);
    }
  }, [locating, locationGranted, moveCamera, t]);

  // ─── Chargement des zones ──────────────────────────────────────────────────

  const refreshZones = useCallback(async () => {
    if (!myId) return;
    // Zones mémorisées d'abord (immédiat), puis état du serveur s'il répond
    const cached = await loadCachedZones(myId);
    setZones((prev) => (prev.length === 0 ? cached : prev));
    const loaded = await loadZones(myId);
    setZones(loaded);
    // La zone affichée a pu être supprimée / quittée → retour à ma carte
    setMapSource((prev) => (prev === 'mine' || loaded.some((z) => z.id === prev) ? prev : 'mine'));
  }, [myId]);

  useFocusEffect(useCallback(() => { refreshZones().catch(console.warn); }, [refreshZones]));

  // Charge les prises d'une zone reçue quand elle devient la source affichée
  useEffect(() => {
    if (!activeZone || isOwnActiveZone) { setZoneCatches([]); return; }
    let cancelled = false;
    (async () => {
      setZoneLoading(true);
      const toPins = (rows: { latitude: number | null; longitude: number | null }[]) =>
        rows.filter(
          (c) => typeof c.latitude === 'number' && typeof c.longitude === 'number',
        ) as unknown as CatchPin[];
      try {
        // Dernier résultat connu d'abord, puis mise à jour si le serveur répond
        const cached = await loadCachedZoneCatches(activeZone.id);
        if (cancelled) return;
        if (cached.length > 0) setZoneCatches(toPins(cached));
        const rows = await fetchZoneCatches(activeZone.id);
        if (cancelled) return;
        setZoneCatches(toPins(rows));
      } finally {
        if (!cancelled) setZoneLoading(false);
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeZone?.id, isOwnActiveZone]);

  // ─── Actions zones ─────────────────────────────────────────────────────────

  const selectMapSource = (source: 'mine' | string) => {
    setMapSource(source);
    setSelectedCatch(null);
    setOpenPanel(null);
    if (source !== 'mine') {
      const zone = zones.find((z) => z.id === source);
      if (zone && zone.polygon.length > 0) {
        const region = regionForPoints(zone.polygon);
        if (region) moveCamera(region, 600);
      }
    }
  };

  const startDrawing = () => {
    setOpenPanel(null);
    setSelectedCatch(null);
    setDraftPoints([]);
    manualPointsRef.current = [];
    setDrawMode('points');
    setCircleCenter(null);
    setDrawing(true);
  };

  /** Centre actuel de la vue — getCamera est fiable même avant le premier
   *  onRegionChangeComplete (carte encore en cours d'animation). */
  const resolveMapCenter = async (): Promise<ZonePoint> => {
    try {
      const cam = await mapRef.current?.getCamera();
      if (cam?.center?.latitude != null && cam?.center?.longitude != null) {
        return { latitude: cam.center.latitude, longitude: cam.center.longitude };
      }
    } catch {}
    const r = lastRegionRef.current;
    return r ? { latitude: r.latitude, longitude: r.longitude } : DEFAULT_MAP_CENTER;
  };

  // Zone rapide : cercle ajustable centré sur la vue actuelle de la carte
  const startQuickZone = async () => {
    setOpenPanel(null);
    setSelectedCatch(null);
    manualPointsRef.current = [];
    const center = await resolveMapCenter();
    setDrawMode('circle');
    moveCircle(center, circleRadiusIdx);
    setDrawing(true);
  };

  const moveCircle = (center: ZonePoint, radiusIdx: number) => {
    setCircleCenter(center);
    setCircleRadiusIdx(radiusIdx);
    setDraftPoints(makeCirclePolygon(center, QUICK_ZONE_RADII[radiusIdx]));
  };

  // Bascule non destructive : le tracé manuel est sauvegardé puis restauré
  const switchToCircleMode = async () => {
    if (drawMode === 'circle') return;
    manualPointsRef.current = draftPoints;
    const center = circleCenter ?? (await resolveMapCenter());
    setDrawMode('circle');
    moveCircle(center, circleRadiusIdx);
  };

  const switchToPointsMode = () => {
    if (drawMode === 'points') return;
    setDrawMode('points');
    setDraftPoints(manualPointsRef.current);
  };

  const cancelDrawing = () => {
    setDrawing(false);
    setDraftPoints([]);
    manualPointsRef.current = [];
    setCircleCenter(null);
    setZoneName('');
    setShowNameModal(false);
  };

  const handleCreateZone = async () => {
    const name = zoneName.trim();
    if (!name || draftPoints.length < 3 || !myId || savingZone) return;
    setSavingZone(true);
    try {
      const zone = await createZone(myId, name, draftPoints);
      if (!zone) {
        Alert.alert(t('common.error'), t('zones.offline'));
        return;
      }
      setShowNameModal(false);
      setDrawing(false);
      setDraftPoints([]);
      setCircleCenter(null);
      setZoneName('');
      await refreshZones();
      setMapSource(zone.id);
      Alert.alert(t('zones.nameTitle'), t('zones.created', { name: zone.name, code: zone.invite_code }));
    } finally {
      setSavingZone(false);
    }
  };

  const handleShareZone = async (zone: SharedZone) => {
    try {
      await Share.share({
        message: t('zones.shareMessage', { name: zone.name, code: zone.invite_code }),
      });
    } catch {}
  };

  const handleDeleteZone = (zone: SharedZone) => {
    Alert.alert(
      t('zones.deleteConfirmTitle'),
      t('zones.deleteConfirmBody', { name: zone.name }),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('common.delete'),
          style: 'destructive',
          onPress: async () => {
            const ok = await deleteZone(zone.id);
            if (!ok) { Alert.alert(t('common.error'), t('zones.offline')); return; }
            if (mapSource === zone.id) setMapSource('mine');
            await refreshZones();
          },
        },
      ],
    );
  };

  const handleLeaveZone = (zone: SharedZone) => {
    if (!myId) return;
    Alert.alert(
      t('zones.leaveConfirmTitle'),
      t('zones.leaveConfirmBody', { name: zone.name }),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('zones.leave'),
          style: 'destructive',
          onPress: async () => {
            const ok = await leaveZone(zone.id, myId);
            if (!ok) { Alert.alert(t('common.error'), t('zones.offline')); return; }
            if (mapSource === zone.id) setMapSource('mine');
            await refreshZones();
          },
        },
      ],
    );
  };

  const handleJoinZone = async () => {
    const code = joinCode.trim();
    if (!code || joining) return;
    setJoining(true);
    try {
      const result = await redeemZoneCode(code);
      if (!result.ok) {
        const msg =
          result.reason === 'invalid_code' ? t('zones.invalidCode')
          : result.reason === 'own_zone' ? t('zones.ownZone')
          : result.reason === 'offline' ? t('zones.offline')
          : t('zones.error');
        Alert.alert(t('common.error'), msg);
        return;
      }
      setJoinCode('');
      await refreshZones();
      Alert.alert(t('zones.panelTitle'), t('zones.joined', { name: result.zoneName }));
    } finally {
      setJoining(false);
    }
  };

  // ─── Source affichée : ma carte ou une zone partagée ──────────────────────

  const baseCatches = useMemo(() => {
    if (!activeZone) return catches;
    if (isOwnActiveZone) {
      // Ma propre zone : filtrage local (fonctionne hors-ligne)
      return catches.filter((c) =>
        pointInPolygon({ latitude: c.latitude, longitude: c.longitude }, activeZone.polygon),
      );
    }
    return zoneCatches;
  }, [catches, activeZone, isOwnActiveZone, zoneCatches]);

  // ─── Listes dynamiques pour les filtres ────────────────────────────────────

  const lureList = useMemo(
    () => Array.from(new Set(baseCatches.map((c) => c.lure).filter(Boolean) as string[])).sort(),
    [baseCatches],
  );

  const weatherList = useMemo(
    () => Array.from(new Set(baseCatches.map((c) => c.weather_conditions).filter(Boolean) as string[])).sort(),
    [baseCatches],
  );

  const speciesList = useMemo(
    () => Array.from(new Set(baseCatches.map((c) => c.species))).sort(),
    [baseCatches],
  );

  // ─── Recherche de lac (dans les prises de l'utilisateur, fonctionne hors-ligne) ─

  const lakeList = useMemo(
    () => Array.from(new Set(catches.map((c) => c.lake_name?.trim()).filter(Boolean) as string[])).sort(),
    [catches],
  );

  const lakeMatches = useMemo(() => {
    const q = lakeQuery.trim().toLowerCase();
    if (!q) return lakeList.slice(0, 8);
    return lakeList.filter((l) => l.toLowerCase().includes(q)).slice(0, 8);
  }, [lakeList, lakeQuery]);

  const goToLake = useCallback((lake: string) => {
    const pins = catches.filter((c) => c.lake_name?.trim() === lake);
    const region = regionForPoints(pins);
    if (region) moveCamera(region, 600);
    setOpenPanel(null);
    setLakeQuery('');
  }, [catches, moveCamera]);

  // ─── Filtrage ──────────────────────────────────────────────────────────────

  const visibleCatches = useMemo(() => {
    let list = baseCatches;
    if (filters.species.length > 0)
      list = list.filter((c) => filters.species.includes(c.species));
    if (filters.lures.length > 0)
      list = list.filter((c) => c.lure && filters.lures.includes(c.lure));
    // Journées entières, en heure locale : « du 1er juin » commence à 0 h
    if (filters.dateFrom) {
      const from = startOfLocalDay(filters.dateFrom).getTime();
      list = list.filter((c) => new Date(c.caught_at).getTime() >= from);
    }
    if (filters.dateTo) {
      const to = endOfLocalDay(filters.dateTo).getTime();
      list = list.filter((c) => new Date(c.caught_at).getTime() <= to);
    }
    if (filters.weather.length > 0)
      list = list.filter((c) => c.weather_conditions && filters.weather.includes(c.weather_conditions));
    return list;
  }, [baseCatches, filters]);

  const activeCount = countActiveFilters(filters);

  // La prise sélectionnée est relue dans la liste courante : son statut
  // « en attente » se met à jour dès qu'elle est synchronisée.
  const selectedCatchId = selection ? selection.ids[selection.index] ?? null : null;
  const selectedCatch = useMemo(
    () => (selectedCatchId ? baseCatches.find((c) => c.id === selectedCatchId) ?? null : null),
    [selectedCatchId, baseCatches],
  );

  /** Passe à la prise précédente / suivante parmi celles du même endroit. */
  const stepSelection = useCallback((step: number) => {
    setSelection((prev) => {
      if (!prev || prev.ids.length < 2) return prev;
      const n = prev.ids.length;
      return { ids: prev.ids, index: (prev.index + step + n) % n };
    });
  }, []);

  const fitAll = useCallback(() => {
    const region = regionForPoints(visibleCatches);
    if (region) moveCamera(region, 600);
  }, [visibleCatches, moveCamera]);

  const clusters = useMemo(
    () => clusterCatches(visibleCatches, mapDeltas.lat, mapDeltas.lng),
    [visibleCatches, mapDeltas.lat, mapDeltas.lng],
  );

  // Seuls les marqueurs proches de la vue (ou de la destination d'un
  // déplacement en cours) sont montés : la carte native redessine chaque
  // marqueur personnalisé en image, même s'il est à 300 km de l'écran.
  // Tant que la carte n'a rapporté aucune région, tout est monté.
  const renderedClusters = useMemo(() => {
    if (!viewRegion) return clusters;
    return clusters.filter(
      (c) => isNearRegion(c, viewRegion) || (targetRegion != null && isNearRegion(c, targetRegion)),
    );
  }, [clusters, viewRegion, targetRegion]);

  // Dernière vue demandée pour ouvrir un groupe, et hauteur de la vue au moment
  // de l'appui. Oubliée dès que la carte rapporte une vue de taille différente
  // (la demande a eu un effet, ou le pêcheur a zoomé lui-même).
  const lastOpenRequestRef = useRef<{ key: string; latDelta: number; at: number } | null>(null);

  /** Appui sur un groupe : l'ouvrir. */
  const openCluster = useCallback((cluster: Cluster) => {
    setOpenPanel(null);
    if (isTightView(mapDeltas.lat)) {
      // Vue rapprochée : ces prises sont au même endroit, zoomer ne les
      // séparerait pas → on les fait défiler dans la fiche.
      setSelection({ ids: sortByRecent(cluster.catches).map((c) => c.id), index: 0 });
      return;
    }
    setSelection(null);
    const region = clusterOpenRegion(cluster.catches);
    if (region) {
      // Durcissement : la même vue a déjà été demandée pour ce groupe et la carte
      // n'a pas changé de zoom depuis (zoom maximal atteint, par exemple en vue
      // satellite loin des villes). La redemander ne changerait rien, à chaque
      // appui : on fait défiler les prises du groupe dans la fiche.
      const key = `${region.latitude}:${region.longitude}:${region.latitudeDelta}:${region.longitudeDelta}`;
      const previous = lastOpenRequestRef.current;
      if (previous?.key !== key) {
        lastOpenRequestRef.current = {
          key,
          latDelta: lastRegionRef.current?.latitudeDelta ?? Infinity,
          at: Date.now(),
        };
      } else if (Date.now() - previous.at >= SAME_GROUP_RETAP_MS) {
        setSelection({ ids: sortByRecent(cluster.catches).map((c) => c.id), index: 0 });
        return;
      } else {
        // Appui répété avant ce délai : la caméra est encore en route, on
        // redemande — et le délai repart de CET appui. Sinon une série d'appuis
        // rapprochés finissait par afficher la fiche alors que le groupe était
        // en train de s'ouvrir.
        previous.at = Date.now();
      }
      moveCamera(region, 400);
    }
  }, [mapDeltas.lat, moveCamera]);

  // ─── Icônes de marqueurs (PNG générés hors-écran) ──────────────────────────
  // Calcule la signature d'un cluster/pin de façon cohérente avec MarkerIconFactory.
  const clusterSpec = useCallback(
    (cluster: Cluster): MarkerSpec => {
      if (cluster.catches.length <= 1) {
        const color = getColor(cluster.catches[0].species);
        return { kind: 'pin', sig: `p:${color}`, color };
      }
      const sorted = Object.entries(cluster.speciesCounts).sort((a, b) => b[1] - a[1]);
      const color1 = getColor(sorted[0][0]);
      const multi = sorted.length > 1;
      const color2 = multi ? getColor(sorted[1][0]) : color1;
      const total = cluster.catches.length;
      const n1 = sorted[0][1];
      const n2 = total - n1;
      const label = total > 99 ? '99+' : String(total);
      return {
        kind: 'cluster',
        sig: `c:${color1}:${multi ? color2 : ''}:${label}:${n1}:${n2}`,
        color1,
        color2,
        multi,
        label,
        big: total > 99,
        n1,
        n2,
      };
    },
    [getColor],
  );

  const pinsAsImages = markerSettings.androidPinsAsImages && Platform.OS === 'android';

  const markerSpecs = useMemo<MarkerSpec[]>(() => {
    const seen = new Set<string>();
    const list: MarkerSpec[] = [];
    for (const c of renderedClusters) {
      // iOS : seuls les groupes utilisent une image ; les prises seules restent en épingle custom.
      if (c.catches.length <= 1 && !pinsAsImages) continue;
      const spec = clusterSpec(c);
      if (!seen.has(spec.sig)) {
        seen.add(spec.sig);
        list.push(spec);
      }
    }
    return list;
  }, [renderedClusters, clusterSpec, pinsAsImages]);

  const { icons: markerIcons, renderer: markerIconRenderer } = useMarkerIcons(markerSpecs);

  // ─── Filtre de dates : ouverture du sélecteur ──────────────────────────────
  // Android : le composant <DateTimePicker> rouvre son dialogue à chaque rendu
  // de l'écran (prise reçue, synchronisation, icône capturée…) et le dialogue
  // déjà affiché revient alors à sa date de départ : le jour que le pêcheur
  // vient de toucher est effacé. Le dialogue est donc ouvert UNE fois, par un
  // appel. iOS garde le composant (sélecteur intégré à l'écran).
  const openDatePicker = (which: 'from' | 'to') => {
    if (Platform.OS !== 'android') {
      setShowDatePicker(which);
      return;
    }
    const current = which === 'from' ? filters.dateFrom : filters.dateTo;
    pickAndroid('date', current ?? new Date()).then((picked) => {
      if (!picked) return; // Annuler : rien ne change
      if (which === 'from') setFilters((f) => ({ ...f, dateFrom: startOfLocalDay(picked) }));
      else setFilters((f) => ({ ...f, dateTo: startOfLocalDay(picked) }));
    });
  };

  // ─── Panneau de filtre ─────────────────────────────────────────────────────

  const FilterPanelContent = () => {
    if (openPanel === 'search') {
      return (
        <View style={styles.panelSection}>
          <Text style={styles.panelTitle}>{t('map.searchLake')}</Text>
          <View style={styles.searchInputRow}>
            <Ionicons name="search" size={16} color={colors.textMuted} />
            <TextInput
              style={styles.searchInput}
              value={lakeQuery}
              onChangeText={setLakeQuery}
              placeholder={t('map.searchPlaceholder')}
              placeholderTextColor={colors.textSubtle}
              autoFocus
              autoCorrect={false}
            />
            {lakeQuery.length > 0 && (
              <TouchableOpacity onPress={() => setLakeQuery('')} activeOpacity={0.7}>
                <Ionicons name="close-circle" size={16} color={colors.textMuted} />
              </TouchableOpacity>
            )}
          </View>
          {lakeMatches.length === 0 ? (
            <Text style={styles.panelEmpty}>{t('map.noLakeFound')}</Text>
          ) : (
            <View style={styles.panelChips}>
              {lakeMatches.map((lake) => (
                <TouchableOpacity
                  key={lake}
                  style={styles.pChip}
                  onPress={() => goToLake(lake)}
                  activeOpacity={0.8}
                >
                  <Text style={styles.pChipText}>📍 {lake}</Text>
                </TouchableOpacity>
              ))}
            </View>
          )}
        </View>
      );
    }

    if (openPanel === 'zones') {
      const myZones = zones.filter((z) => z.owner_id === myId);
      const receivedZones = zones.filter((z) => z.owner_id !== myId);
      return (
        <View style={styles.panelSection}>
          <Text style={styles.panelTitle}>{t('zones.displayedMap')}</Text>
          <View style={styles.panelChips}>
            <TouchableOpacity
              style={[styles.pChip, mapSource === 'mine' && styles.pChipActive]}
              onPress={() => selectMapSource('mine')}
              activeOpacity={0.8}
            >
              <Text style={[styles.pChipText, mapSource === 'mine' && styles.pChipTextActive]}>
                🐟 {t('zones.myMap')}
              </Text>
            </TouchableOpacity>
            {zones.map((z) => {
              const active = mapSource === z.id;
              const mine = z.owner_id === myId;
              return (
                <TouchableOpacity
                  key={z.id}
                  style={[styles.pChip, active && styles.pChipActive]}
                  onPress={() => selectMapSource(z.id)}
                  activeOpacity={0.8}
                >
                  <Text style={[styles.pChipText, active && styles.pChipTextActive]}>
                    {mine ? '📐' : '👥'} {z.name}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>

          <Text style={[styles.panelTitle, { marginTop: 14 }]}>{t('zones.myZones')}</Text>
          {myZones.length === 0 ? (
            <Text style={styles.panelEmpty}>{t('zones.noZones')}</Text>
          ) : (
            myZones.map((z) => (
              <View key={z.id} style={styles.zoneRow}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.zoneName} numberOfLines={1}>{z.name}</Text>
                  <Text style={styles.zoneCode}>{t('zones.code', { code: z.invite_code })}</Text>
                </View>
                <TouchableOpacity style={styles.zoneActionBtn} onPress={() => handleShareZone(z)} activeOpacity={0.8}>
                  <Ionicons name="share-social-outline" size={15} color={ACCENT} />
                  <Text style={styles.zoneActionText}>{t('zones.share')}</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.zoneDeleteBtn} onPress={() => handleDeleteZone(z)} activeOpacity={0.8} hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}>
                  <Ionicons name="trash-outline" size={15} color="#E74C3C" />
                </TouchableOpacity>
              </View>
            ))
          )}
          <View style={styles.drawButtonsPair}>
            <TouchableOpacity style={[styles.drawZoneBtn, { flex: 1 }]} onPress={startQuickZone} activeOpacity={0.85}>
              <Text style={styles.drawZoneBtnText}>{t('zones.quickZone')}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[styles.drawZoneBtn, { flex: 1 }]} onPress={startDrawing} activeOpacity={0.85}>
              <Text style={styles.drawZoneBtnText}>{t('zones.draw')}</Text>
            </TouchableOpacity>
          </View>

          {receivedZones.length > 0 && (
            <>
              <Text style={[styles.panelTitle, { marginTop: 14 }]}>{t('zones.received')}</Text>
              {receivedZones.map((z) => (
                <View key={z.id} style={styles.zoneRow}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.zoneName} numberOfLines={1}>👥 {z.name}</Text>
                  </View>
                  <TouchableOpacity style={styles.zoneActionBtn} onPress={() => handleLeaveZone(z)} activeOpacity={0.8}>
                    <Ionicons name="exit-outline" size={15} color="#E74C3C" />
                    <Text style={[styles.zoneActionText, { color: '#E74C3C' }]}>{t('zones.leave')}</Text>
                  </TouchableOpacity>
                </View>
              ))}
            </>
          )}

          <Text style={[styles.panelTitle, { marginTop: 14 }]}>{t('zones.join')}</Text>
          <View style={styles.joinRow}>
            <TextInput
              style={styles.joinInput}
              value={joinCode}
              onChangeText={setJoinCode}
              placeholder={t('zones.codePlaceholder')}
              placeholderTextColor={colors.textSubtle}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <TouchableOpacity
              style={[styles.joinBtn, (!joinCode.trim() || joining) && { opacity: 0.5 }]}
              onPress={handleJoinZone}
              disabled={!joinCode.trim() || joining}
              activeOpacity={0.85}
            >
              {joining ? (
                <ActivityIndicator size="small" color={colors.bg} />
              ) : (
                <Text style={styles.joinBtnText}>{t('zones.joinBtn')}</Text>
              )}
            </TouchableOpacity>
          </View>
        </View>
      );
    }

    if (openPanel === 'species') {
      return (
        <View style={styles.panelSection}>
          <Text style={styles.panelTitle}>{t('map.species')}</Text>
          <View style={styles.panelChips}>
            {speciesList.map((s) => {
              const active = filters.species.includes(s);
              return (
                <TouchableOpacity
                  key={s}
                  style={[styles.pChip, active && { backgroundColor: 'rgba(0,230,181,0.15)', borderColor: getColor(s) }]}
                  onPress={() => setFilters((f) => ({ ...f, species: toggleItem(f.species, s) }))}
                  activeOpacity={0.8}
                >
                  <View style={[styles.pChipDot, { backgroundColor: getColor(s) }]} />
                  <Text style={[styles.pChipText, active && styles.pChipTextActive]}>{s}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>
      );
    }

    if (openPanel === 'lure') {
      return (
        <View style={styles.panelSection}>
          <Text style={styles.panelTitle}>{t('map.lure')}</Text>
          {lureList.length === 0 ? (
            <Text style={styles.panelEmpty}>{t('map.noLures')}</Text>
          ) : (
            <View style={styles.panelChips}>
              {lureList.map((l) => {
                const active = filters.lures.includes(l);
                return (
                  <TouchableOpacity
                    key={l}
                    style={[styles.pChip, active && styles.pChipActive]}
                    onPress={() => setFilters((f) => ({ ...f, lures: toggleItem(f.lures, l) }))}
                    activeOpacity={0.8}
                  >
                    <Text style={[styles.pChipText, active && styles.pChipTextActive]}>🪝 {l}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          )}
        </View>
      );
    }

    if (openPanel === 'dates') {
      return (
        <View style={styles.panelSection}>
          <Text style={styles.panelTitle}>{t('map.dateRange')}</Text>
          <View style={styles.dateRow}>
            <TouchableOpacity
              style={[styles.dateBtn, filters.dateFrom && styles.dateBtnActive]}
              onPress={() => openDatePicker('from')}
              activeOpacity={0.8}
            >
              <Text style={styles.dateBtnLabel}>{t('map.from')}</Text>
              <Text style={[styles.dateBtnValue, filters.dateFrom && styles.dateBtnValueActive]}>
                {filters.dateFrom ? formatShortDate(filters.dateFrom, locale) : t('map.start')}
              </Text>
            </TouchableOpacity>
            <Text style={styles.dateSep}>→</Text>
            <TouchableOpacity
              style={[styles.dateBtn, filters.dateTo && styles.dateBtnActive]}
              onPress={() => openDatePicker('to')}
              activeOpacity={0.8}
            >
              <Text style={styles.dateBtnLabel}>{t('map.to')}</Text>
              <Text style={[styles.dateBtnValue, filters.dateTo && styles.dateBtnValueActive]}>
                {filters.dateTo ? formatShortDate(filters.dateTo, locale) : t('map.end')}
              </Text>
            </TouchableOpacity>
            {(filters.dateFrom || filters.dateTo) && (
              <TouchableOpacity
                style={styles.dateClearBtn}
                onPress={() => setFilters((f) => ({ ...f, dateFrom: null, dateTo: null }))}
                activeOpacity={0.8}
              >
                <Text style={styles.dateClearText}>✕</Text>
              </TouchableOpacity>
            )}
          </View>
          {showDatePicker && Platform.OS !== 'android' && (
            <DateTimePicker
              value={showDatePicker === 'from' ? (filters.dateFrom ?? new Date()) : (filters.dateTo ?? new Date())}
              mode="date"
              display="default"
              onChange={(event, selectedDate) => {
                setShowDatePicker(null);
                // Android : à l'annulation, le sélecteur renvoie la date qu'on lui
                // avait fournie (aujourd'hui). L'appliquer masquait toutes les prises.
                if (event?.type === 'dismissed' || !selectedDate) return;
                if (showDatePicker === 'from') setFilters((f) => ({ ...f, dateFrom: startOfLocalDay(selectedDate) }));
                else setFilters((f) => ({ ...f, dateTo: startOfLocalDay(selectedDate) }));
              }}
            />
          )}
        </View>
      );
    }

    if (openPanel === 'weather') {
      const list = weatherList.length > 0 ? weatherList : WEATHER_OPTIONS;
      return (
        <View style={styles.panelSection}>
          <Text style={styles.panelTitle}>{t('map.weather')}</Text>
          <View style={styles.panelChips}>
            {list.map((w) => {
              const active = filters.weather.includes(w);
              return (
                <TouchableOpacity
                  key={w}
                  style={[styles.pChip, active && styles.pChipActive]}
                  onPress={() => setFilters((f) => ({ ...f, weather: toggleItem(f.weather, w) }))}
                  activeOpacity={0.8}
                >
                  <Text style={[styles.pChipText, active && styles.pChipTextActive]}>{w}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>
      );
    }

    return null;
  };

  // ─── Render ────────────────────────────────────────────────────────────────

  return (
    <View style={styles.container}>
      {/* Carte */}
      <MapView
        ref={mapRef}
        style={styles.map}
        mapType={satellite ? 'hybrid' : 'standard'}
        initialRegion={{ latitude: 47.5, longitude: -71.5, latitudeDelta: 8, longitudeDelta: 8 }}
        showsUserLocation={locationGranted}
        // Le bouton natif (Android seulement) se trouvait sous la barre de
        // filtres : remplacé par le bouton « Ma position » ci-dessous.
        showsMyLocationButton={false}
        onMapReady={() => setMapReady(true)}
        onPress={(e) => {
          if (drawing) {
            const { latitude, longitude } = e.nativeEvent.coordinate;
            if (drawMode === 'circle') {
              // Zone rapide : toucher la carte déplace le cercle
              moveCircle({ latitude, longitude }, circleRadiusIdx);
            } else {
              setDraftPoints((prev) => [...prev, { latitude, longitude }]);
            }
          } else {
            setSelectedCatch(null);
          }
        }}
        onRegionChangeComplete={(r) => {
          lastRegionRef.current = r;
          // Le zoom a changé depuis le dernier groupe touché : le toucher de
          // nouveau redemandera sa vue (au lieu de faire défiler ses prises).
          const opened = lastOpenRequestRef.current;
          if (opened && !(Math.abs(r.latitudeDelta / opened.latDelta - 1) <= SAME_ZOOM_TOLERANCE)) {
            lastOpenRequestRef.current = null;
          }
          setViewRegion(r);
          setTargetRegion(null);
          const lat = quantizeDelta(r.latitudeDelta);
          const lng = quantizeDelta(r.longitudeDelta);
          setMapDeltas((prev) => (prev.lat === lat && prev.lng === lng ? prev : { lat, lng }));
        }}
      >
        {/* Polygone de la zone affichée */}
        {activeZone && activeZone.polygon.length >= 3 && (
          <Polygon
            coordinates={activeZone.polygon}
            strokeColor={ACCENT}
            strokeWidth={2}
            fillColor="rgba(0,230,181,0.08)"
          />
        )}

        {/* Polygone en cours de dessin */}
        {drawing && draftPoints.length >= 2 && (
          <Polygon
            coordinates={draftPoints}
            strokeColor={ACCENT}
            strokeWidth={2}
            fillColor="rgba(0,230,181,0.15)"
          />
        )}
        {/* Mode points : sommets déplaçables par glisser */}
        {drawing && drawMode === 'points' && draftPoints.map((p, idx) => (
          <TrackedMarker
            key={`draft-${idx}`}
            coordinate={p}
            anchor={{ x: 0.5, y: 0.5 }}
            draggable
            onDragEnd={(e) => {
              const { latitude, longitude } = e.nativeEvent.coordinate;
              setDraftPoints((prev) => prev.map((pt, i) => (i === idx ? { latitude, longitude } : pt)));
            }}
          >
            <HandleBox>
              <View style={styles.draftVertex} />
            </HandleBox>
          </TrackedMarker>
        ))}
        {/* Mode cercle : centre déplaçable par glisser */}
        {drawing && drawMode === 'circle' && circleCenter && (
          <TrackedMarker
            key="circle-center"
            coordinate={circleCenter}
            anchor={{ x: 0.5, y: 0.5 }}
            draggable
            onDragEnd={(e) => {
              const { latitude, longitude } = e.nativeEvent.coordinate;
              moveCircle({ latitude, longitude }, circleRadiusIdx);
            }}
          >
            {/* Vues simples uniquement (pas de glyphe de police) : la capture bitmap
                Android rogne les vues custom complexes — cf. mémoire projet marqueurs */}
            <HandleBox>
              <View style={[styles.circleCenterMarker, fitHandle(CIRCLE_CENTER_SIZE)]}>
                <View style={styles.circleCenterDot} />
              </View>
            </HandleBox>
          </TrackedMarker>
        )}
        {renderedClusters.map((cluster) => {
          const isCluster = cluster.catches.length > 1;

          // ── Prise unique ──
          if (!isCluster) {
            const singleCatch = cluster.catches[0];
            const pinColor = getColor(singleCatch.species);
            const selectCatch = (e: { stopPropagation: () => void }) => {
              e.stopPropagation();
              setSelectedCatch(singleCatch);
              setOpenPanel(null);
            };
            // Android : image PNG (générée hors-écran), comme les groupes. La clé
            // diffère de celle de l'épingle de secours : le marqueur natif est
            // recréé (une vue custom et une image ne se mélangent pas).
            const pinSig = clusterSpec(cluster).sig;
            const pinUri = pinsAsImages ? markerIcons[pinSig] : undefined;
            if (pinUri) {
              return (
                <Marker
                  key={`${cluster.id}:img:${pinSig}`}
                  coordinate={{ latitude: cluster.latitude, longitude: cluster.longitude }}
                  anchor={PIN_ANCHOR}
                  tracksViewChanges={false}
                  onPress={selectCatch}
                  image={{ uri: pinUri }}
                  {...androidHue(pinColor)}
                />
              );
            }
            // iOS, ou Android tant que l'image n'est pas prête (ou si sa capture
            // échoue durablement) : épingle en vue custom.
            return (
              <TrackedMarker
                // La couleur fait partie de la clé : si une couleur personnalisée
                // arrive après la capture du marqueur, il est recréé (sinon
                // l'ancienne image resterait figée).
                key={`${cluster.id}:${pinColor}`}
                coordinate={{ latitude: cluster.latitude, longitude: cluster.longitude }}
                anchor={{ x: 0.5, y: 1 }}
                onPress={selectCatch}
              >
                <PinView color={pinColor} />
              </TrackedMarker>
            );
          }

          // ── Cluster : marqueur image PNG (généré hors-écran) ──
          const spec = clusterSpec(cluster);
          const uri = markerIcons[spec.sig];
          const clusterColor = spec.kind === 'cluster' ? spec.color1 : '#888';
          const zoomToCluster = (e: { stopPropagation: () => void }) => {
            e.stopPropagation();
            openCluster(cluster);
          };

          // Tant que l'image n'est pas prête (ou si la capture échoue durablement) :
          // épingle custom colorée — fiable et JAMAIS rouge (contrairement au pinColor natif).
          if (!uri) {
            return (
              <TrackedMarker
                key={`${cluster.id}:ph:${clusterColor}`}
                coordinate={{ latitude: cluster.latitude, longitude: cluster.longitude }}
                anchor={{ x: 0.5, y: 1 }}
                onPress={zoomToCluster}
              >
                <PinView color={clusterColor} />
              </TrackedMarker>
            );
          }

          return (
            <Marker
              // La signature de l'image fait partie de la clé : un groupe dont
              // l'effectif ou les couleurs changent est recréé avec sa nouvelle image.
              key={`${cluster.id}:img:${spec.sig}`}
              coordinate={{ latitude: cluster.latitude, longitude: cluster.longitude }}
              anchor={CLUSTER_ANCHOR}
              tracksViewChanges={false}
              onPress={zoomToCluster}
              image={{ uri }}
              {...androidHue(clusterColor)}
            />
          );
        })}
      </MapView>

      {/* Fabrique d'icônes : vues de capture cachées hors-écran (génèrent les PNG). */}
      {markerIconRenderer}

      {/* Callout personnalisé (fonctionne sur Android + iOS).
          Zone reçue : pas de navigation vers le détail (prise d'un autre utilisateur). */}
      {selectedCatch && (
        <TouchableOpacity
          style={styles.customCallout}
          onPress={() => {
            if (activeZone && !isOwnActiveZone) return;
            setSelectedCatch(null);
            router.push(`/catch-detail?id=${selectedCatch.id}`);
          }}
          activeOpacity={0.92}
        >
          <View style={styles.calloutInner}>
            <View style={[styles.calloutAccent, { backgroundColor: getColor(selectedCatch.species) }]} />
            <View style={styles.calloutBody}>
              <Text style={styles.calloutSpecies}>{selectedCatch.species}</Text>
              {selectedCatch.pending && (
                <Text style={styles.calloutPending}>⏳ {t('sync.pendingBadge')}</Text>
              )}
              {!!selectedCatch.lake_name && <Text style={styles.calloutRow}>📍 {selectedCatch.lake_name}</Text>}
              {!!selectedCatch.lure && <Text style={styles.calloutRow}>🪝 {selectedCatch.lure}</Text>}
              {selectedCatch.weight_lbs != null && (
                <Text style={styles.calloutRow}>⚖️ {fmtWeight(selectedCatch.weight_lbs)}</Text>
              )}
              <Text style={styles.calloutDate}>{formatDate(selectedCatch.caught_at, locale)}</Text>
              {selection != null && selection.ids.length > 1 && (
                <View style={styles.calloutPager}>
                  <TouchableOpacity
                    style={styles.calloutPagerBtn}
                    onPress={() => stepSelection(-1)}
                    hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                    accessibilityLabel={t('map.stackPrev')}
                  >
                    <Ionicons name="chevron-back" size={18} color="#0D1E2F" />
                  </TouchableOpacity>
                  <Text style={styles.calloutPagerText}>
                    {t('map.stackPosition', { i: selection.index + 1, n: selection.ids.length })}
                  </Text>
                  <TouchableOpacity
                    style={styles.calloutPagerBtn}
                    onPress={() => stepSelection(1)}
                    hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                    accessibilityLabel={t('map.stackNext')}
                  >
                    <Ionicons name="chevron-forward" size={18} color="#0D1E2F" />
                  </TouchableOpacity>
                </View>
              )}
            </View>
            {(!activeZone || isOwnActiveZone) && (
              <View style={styles.calloutArrow}>
                <Text style={styles.calloutLink}>→</Text>
              </View>
            )}
          </View>
        </TouchableOpacity>
      )}

      {/* Indicateur données locales */}
      {fromCache && (
        <View style={styles.cacheNotice}>
          <Ionicons name="cloud-offline-outline" size={12} color={colors.warning} />
          <Text style={styles.cacheNoticeText}>{t('home.localData')}</Text>
        </View>
      )}

      {/* Bouton satellite */}
      <TouchableOpacity style={styles.satelliteBtn} onPress={() => setSatellite((v) => !v)} activeOpacity={0.85}>
        <Text style={styles.satelliteBtnText}>{satellite ? t('map.standard') : t('map.satellite')}</Text>
      </TouchableOpacity>

      {/* Ma position (GPS de l'appareil : fonctionne hors-ligne) */}
      {!drawing && (
        <TouchableOpacity
          style={styles.locateBtn}
          onPress={locateMe}
          disabled={locating}
          activeOpacity={0.85}
          accessibilityLabel={t('map.locateMe')}
        >
          {locating ? (
            <ActivityIndicator size="small" color={ACCENT} />
          ) : (
            <Ionicons name="locate-outline" size={19} color={colors.textPrimary} />
          )}
        </TouchableOpacity>
      )}

      {/* Recadrer sur toutes les prises affichées (la caméra n'est plus
          recadrée automatiquement à chaque retour sur l'onglet) */}
      {!drawing && visibleCatches.length > 0 && (
        <TouchableOpacity
          style={styles.fitAllBtn}
          onPress={fitAll}
          activeOpacity={0.85}
          accessibilityLabel={t('map.fitAll')}
        >
          <Ionicons name="scan-outline" size={18} color={colors.textPrimary} />
        </TouchableOpacity>
      )}

      {/* Barre de filtres (masquée en mode dessin) */}
      {!drawing && (
      <View style={[styles.filterBar, { top: insets.top }]}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filterScroll}>

          {/* Bouton Recherche de lac */}
          <TouchableOpacity
            style={[styles.filterBtn, openPanel === 'search' && styles.filterBtnActive]}
            onPress={() => setOpenPanel((p) => p === 'search' ? null : 'search')}
            activeOpacity={0.8}
          >
            <Text style={[styles.filterBtnText, openPanel === 'search' && styles.filterBtnTextActive]}>
              🔍 {t('map.searchLake')}
            </Text>
          </TouchableOpacity>

          {/* Bouton Zones partagées */}
          <TouchableOpacity
            style={[styles.filterBtn, (openPanel === 'zones' || mapSource !== 'mine') && styles.filterBtnActive]}
            onPress={() => setOpenPanel((p) => p === 'zones' ? null : 'zones')}
            activeOpacity={0.8}
          >
            <Text style={[styles.filterBtnText, (openPanel === 'zones' || mapSource !== 'mine') && styles.filterBtnTextActive]}>
              📐 {t('zones.button')}{activeZone ? ` · ${activeZone.name}` : ''}
            </Text>
          </TouchableOpacity>

          {/* Bouton Espèce */}
          <TouchableOpacity
            style={[styles.filterBtn, (openPanel === 'species' || filters.species.length > 0) && styles.filterBtnActive]}
            onPress={() => setOpenPanel((p) => p === 'species' ? null : 'species')}
            activeOpacity={0.8}
          >
            <Text style={[styles.filterBtnText, (openPanel === 'species' || filters.species.length > 0) && styles.filterBtnTextActive]}>
              🐟 {t('map.species')}{filters.species.length > 0 ? ` (${filters.species.length})` : ''}
            </Text>
          </TouchableOpacity>

          {/* Bouton Leurre */}
          <TouchableOpacity
            style={[styles.filterBtn, (openPanel === 'lure' || filters.lures.length > 0) && styles.filterBtnActive]}
            onPress={() => setOpenPanel((p) => p === 'lure' ? null : 'lure')}
            activeOpacity={0.8}
          >
            <Text style={[styles.filterBtnText, (openPanel === 'lure' || filters.lures.length > 0) && styles.filterBtnTextActive]}>
              🪝 {t('map.lure')}{filters.lures.length > 0 ? ` (${filters.lures.length})` : ''}
            </Text>
          </TouchableOpacity>

          {/* Bouton Dates */}
          <TouchableOpacity
            style={[styles.filterBtn, (openPanel === 'dates' || filters.dateFrom || filters.dateTo) && styles.filterBtnActive]}
            onPress={() => setOpenPanel((p) => p === 'dates' ? null : 'dates')}
            activeOpacity={0.8}
          >
            <Text style={[styles.filterBtnText, (openPanel === 'dates' || filters.dateFrom || filters.dateTo) && styles.filterBtnTextActive]}>
              {filters.dateFrom || filters.dateTo
                ? `📅 ${filters.dateFrom ? formatShortDate(filters.dateFrom, locale) : '…'} → ${filters.dateTo ? formatShortDate(filters.dateTo, locale) : '…'}`
                : `📅 ${t('map.dates')}`}
            </Text>
          </TouchableOpacity>

          {/* Bouton Météo */}
          <TouchableOpacity
            style={[styles.filterBtn, (openPanel === 'weather' || filters.weather.length > 0) && styles.filterBtnActive]}
            onPress={() => setOpenPanel((p) => p === 'weather' ? null : 'weather')}
            activeOpacity={0.8}
          >
            <Text style={[styles.filterBtnText, (openPanel === 'weather' || filters.weather.length > 0) && styles.filterBtnTextActive]}>
              ☀️ {t('map.weather')}{filters.weather.length > 0 ? ` (${filters.weather.length})` : ''}
            </Text>
          </TouchableOpacity>

          {/* Réinitialiser */}
          {activeCount > 0 && (
            <TouchableOpacity
              style={styles.resetBtn}
              onPress={() => { setFilters(EMPTY_FILTERS); setOpenPanel(null); }}
              activeOpacity={0.8}
            >
              <Text style={styles.resetBtnText}>✕ {t('map.reset')}</Text>
            </TouchableOpacity>
          )}
        </ScrollView>

        {/* Panneau d'options (sous la barre) */}
        {openPanel && (
          <View style={styles.panel}>
            {FilterPanelContent()}
          </View>
        )}
      </View>
      )}

      {/* Bandeau zone partagée affichée */}
      {activeZone && !drawing && (
        <View style={[styles.zoneBadge, { top: insets.top + 54 }]}>
          {zoneLoading ? (
            <ActivityIndicator size="small" color={ACCENT} />
          ) : (
            <Ionicons name={isOwnActiveZone ? 'create-outline' : 'people-outline'} size={13} color={ACCENT} />
          )}
          <Text style={styles.zoneBadgeText} numberOfLines={1}>
            {t('zones.sharedBadge', { name: activeZone.name })}
          </Text>
          <TouchableOpacity onPress={() => selectMapSource('mine')} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
            <Ionicons name="close-circle" size={16} color={colors.textMuted} />
          </TouchableOpacity>
        </View>
      )}

      {/* Barre d'outils du mode dessin */}
      {drawing && (
        <View style={[styles.drawToolbar, { bottom: 24 }]}>
          {/* Bascule Points / Cercle */}
          <View style={styles.drawModeRow}>
            <TouchableOpacity
              style={[styles.drawModeBtn, drawMode === 'points' && styles.drawModeBtnActive]}
              onPress={switchToPointsMode}
              activeOpacity={0.8}
            >
              <Text style={[styles.drawModeText, drawMode === 'points' && styles.drawModeTextActive]}>
                {t('zones.modePoints')}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.drawModeBtn, drawMode === 'circle' && styles.drawModeBtnActive]}
              onPress={switchToCircleMode}
              activeOpacity={0.8}
            >
              <Text style={[styles.drawModeText, drawMode === 'circle' && styles.drawModeTextActive]}>
                {t('zones.modeCircle')}
              </Text>
            </TouchableOpacity>
          </View>

          <Text style={styles.drawHint}>
            {drawMode === 'circle'
              ? t('zones.quickZoneHint')
              : draftPoints.length < 3
                ? t('zones.drawMin')
                : t('zones.drawHint', { n: draftPoints.length })}
          </Text>

          {/* Contrôle du rayon (mode cercle) */}
          {drawMode === 'circle' && (
            <View style={styles.radiusRow}>
              <TouchableOpacity
                style={[styles.radiusBtn, circleRadiusIdx === 0 && { opacity: 0.4 }]}
                onPress={() => { if (circleRadiusIdx > 0 && circleCenter) moveCircle(circleCenter, circleRadiusIdx - 1); }}
                disabled={circleRadiusIdx === 0}
                activeOpacity={0.8}
              >
                <Ionicons name="remove" size={18} color={colors.textPrimary} />
              </TouchableOpacity>
              <Text style={styles.radiusLabel}>
                {t('zones.radius', { r: formatRadius(QUICK_ZONE_RADII[circleRadiusIdx]) })}
              </Text>
              <TouchableOpacity
                style={[styles.radiusBtn, circleRadiusIdx === QUICK_ZONE_RADII.length - 1 && { opacity: 0.4 }]}
                onPress={() => { if (circleRadiusIdx < QUICK_ZONE_RADII.length - 1 && circleCenter) moveCircle(circleCenter, circleRadiusIdx + 1); }}
                disabled={circleRadiusIdx === QUICK_ZONE_RADII.length - 1}
                activeOpacity={0.8}
              >
                <Ionicons name="add" size={18} color={colors.textPrimary} />
              </TouchableOpacity>
            </View>
          )}

          <View style={styles.drawButtonsRow}>
            <TouchableOpacity style={styles.drawCancelBtn} onPress={cancelDrawing} activeOpacity={0.8}>
              <Text style={styles.drawCancelText}>{t('common.cancel')}</Text>
            </TouchableOpacity>
            {drawMode === 'points' && (
              <TouchableOpacity
                style={[styles.drawUndoBtn, draftPoints.length === 0 && { opacity: 0.4 }]}
                onPress={() => setDraftPoints((prev) => prev.slice(0, -1))}
                disabled={draftPoints.length === 0}
                activeOpacity={0.8}
              >
                <Ionicons name="arrow-undo-outline" size={15} color={colors.textPrimary} />
              </TouchableOpacity>
            )}
            <TouchableOpacity
              style={[styles.drawFinishBtn, draftPoints.length < 3 && { opacity: 0.4 }]}
              onPress={() => setShowNameModal(true)}
              disabled={draftPoints.length < 3}
              activeOpacity={0.85}
            >
              <Text style={styles.drawFinishText}>✓ {t('zones.finish')}</Text>
            </TouchableOpacity>
          </View>
        </View>
      )}

      {/* Modal nom de la zone */}
      <Modal visible={showNameModal} transparent animationType="fade" onRequestClose={() => setShowNameModal(false)}>
        <Pressable style={styles.nameModalOverlay} onPress={() => setShowNameModal(false)}>
          <Pressable style={styles.nameModalCard} onPress={() => {}}>
            <Text style={styles.nameModalTitle}>{t('zones.nameTitle')}</Text>
            <TextInput
              style={styles.nameModalInput}
              value={zoneName}
              onChangeText={setZoneName}
              placeholder={t('zones.namePlaceholder')}
              placeholderTextColor={colors.textSubtle}
              autoFocus
              maxLength={50}
            />
            <View style={styles.nameModalRow}>
              <TouchableOpacity style={styles.nameModalCancel} onPress={() => setShowNameModal(false)} activeOpacity={0.8}>
                <Text style={styles.drawCancelText}>{t('common.cancel')}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.nameModalCreate, (!zoneName.trim() || savingZone) && { opacity: 0.5 }]}
                onPress={handleCreateZone}
                disabled={!zoneName.trim() || savingZone}
                activeOpacity={0.85}
              >
                {savingZone ? (
                  <ActivityIndicator size="small" color={colors.bg} />
                ) : (
                  <Text style={styles.drawFinishText}>{t('zones.create')}</Text>
                )}
              </TouchableOpacity>
            </View>
          </Pressable>
        </Pressable>
      </Modal>

      {/* Compteur de résultats */}
      {activeCount > 0 && (
        <View style={styles.resultBadge}>
          <Text style={styles.resultBadgeText}>
            {t(visibleCatches.length === 1 ? 'map.result1' : 'map.resultN', { n: visibleCatches.length })}
          </Text>
        </View>
      )}

      {/* Lecture locale en cours (quelques ms) : indicateur discret qui ne capte
          AUCUN geste — la carte reste utilisable en toutes circonstances. */}
      {loading && (
        <View style={styles.loadingPill} pointerEvents="none">
          <ActivityIndicator color={ACCENT} size="small" />
        </View>
      )}

      {/* Empty state */}
      {!loading && !drawing && !zoneLoading && visibleCatches.length === 0 && (
        <View style={styles.emptyCard}>
          <Text style={styles.emptyTitle}>
            {activeCount > 0
              ? t('map.emptyFiltered')
              : activeZone
                ? t('zones.zoneEmpty')
                : t('map.empty')}
          </Text>
          <Text style={styles.emptySubtitle}>
            {activeCount > 0 ? t('map.emptyFilteredSub') : activeZone ? '' : t('map.emptySub')}
          </Text>
        </View>
      )}

      {/* Overlay pour fermer le panneau */}
      {openPanel && (
        <Pressable style={styles.dismissOverlay} onPress={() => setOpenPanel(null)} />
      )}
    </View>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const ACCENT = colors.accent;
const CARD_BG = colors.surface;

const styles = StyleSheet.create({
  container: { flex: 1 },
  map: { flex: 1 },

  // ── Épingle d'une prise unique (vue custom, comme avant le fix clusters) ──
  pinContainer: {
    width: 44, height: 44,
    alignItems: 'center', justifyContent: 'center',
  },
  pinShape: {
    width: 26, height: 26,
    borderTopLeftRadius: 13, borderTopRightRadius: 13,
    borderBottomRightRadius: 13, borderBottomLeftRadius: 0,
    transform: [{ rotate: '-45deg' }],
    alignItems: 'center', justifyContent: 'center',
    shadowColor: '#000', shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.5, shadowRadius: 4, elevation: 6,
  },
  pinDot: {
    width: 8, height: 8, borderRadius: 4,
    backgroundColor: 'rgba(255,255,255,0.85)',
  },

  customCallout: {
    position: 'absolute',
    bottom: 120,
    left: 20,
    right: 20,
    zIndex: 20,
    borderRadius: 16,
    backgroundColor: '#F0F6FF',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.25,
    shadowRadius: 12,
    elevation: 12,
    overflow: 'hidden',
  },
  calloutInner: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  calloutAccent: {
    width: 6,
    alignSelf: 'stretch',
  },
  calloutBody: {
    flex: 1,
    padding: 14,
  },
  calloutArrow: {
    paddingHorizontal: 16,
    justifyContent: 'center',
    alignItems: 'center',
  },
  calloutSpecies: { fontSize: 15, fontWeight: '700', color: '#0D1E2F', marginBottom: 5 },
  calloutRow: { fontSize: 13, color: '#3A5068', marginBottom: 3 },
  calloutDate: { marginTop: 4, fontSize: 11, color: '#6B8BA4' },
  calloutPending: { fontSize: 12, fontWeight: '600', color: '#B26A00', marginBottom: 3 },
  // Plusieurs prises au même endroit : ‹ 2 / 3 ›
  calloutPager: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginTop: 8,
  },
  calloutPagerBtn: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(13,30,47,0.08)',
  },
  calloutPagerText: { fontSize: 12, fontWeight: '700', color: '#3A5068' },
  calloutLink: { fontSize: 22, color: colors.accent, fontWeight: '700' },

  // ── Barre de filtres ──
  filterBar: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 10,
  },
  filterScroll: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 8,
    flexDirection: 'row',
  },
  filterBtn: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 20,
    backgroundColor: 'rgba(6,15,26,0.92)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.16)',
  },
  filterBtnActive: {
    backgroundColor: colors.accentSubtle,
    borderColor: ACCENT,
  },
  filterBtnText: {
    fontSize: 12,
    color: 'rgba(255,255,255,0.72)',
    fontWeight: '500',
  },
  filterBtnTextActive: {
    color: ACCENT,
    fontWeight: '700',
  },
  resetBtn: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 20,
    backgroundColor: colors.errorSubtle,
    borderWidth: 1,
    borderColor: colors.error,
  },
  resetBtnText: {
    fontSize: 12,
    color: colors.error,
    fontWeight: '600',
  },

  // ── Panneau d'options ──
  panel: {
    backgroundColor: 'rgba(6,15,26,0.97)',
    borderBottomLeftRadius: 18,
    borderBottomRightRadius: 18,
    borderTopWidth: 0,
    borderWidth: 1,
    borderColor: colors.border,
    paddingBottom: 16,
  },
  panelSection: { paddingHorizontal: 16, paddingTop: 12 },
  panelTitle: {
    fontSize: 11,
    fontWeight: '700',
    color: ACCENT,
    textTransform: 'uppercase',
    letterSpacing: 1,
    marginBottom: 10,
  },
  panelChips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  panelEmpty: { fontSize: 13, color: colors.textSubtle, fontStyle: 'italic' },
  searchInputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: colors.bg,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 12,
    paddingVertical: 8,
    marginBottom: 10,
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    color: colors.textPrimary,
    padding: 0,
  },

  // ── Zones partagées ──
  draftVertex: {
    width: 14,
    height: 14,
    borderRadius: 7,
    backgroundColor: ACCENT,
    borderWidth: 2,
    borderColor: '#fff',
  },
  circleCenterMarker: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: ACCENT,
    borderWidth: 2,
    borderColor: '#fff',
    alignItems: 'center',
    justifyContent: 'center',
  },
  circleCenterDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: '#fff',
  },
  drawButtonsPair: {
    flexDirection: 'row',
    gap: 8,
  },
  drawModeRow: {
    flexDirection: 'row',
    gap: 8,
  },
  drawModeBtn: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: 'transparent',
  },
  drawModeBtnActive: {
    borderColor: ACCENT,
    backgroundColor: 'rgba(0,230,181,0.12)',
  },
  drawModeText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textMuted,
  },
  drawModeTextActive: {
    color: ACCENT,
  },
  radiusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 14,
  },
  radiusBtn: {
    width: 40,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    backgroundColor: colors.surface2,
  },
  radiusLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textPrimary,
    minWidth: 110,
    textAlign: 'center',
  },
  zoneRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  zoneName: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  zoneCode: {
    fontSize: 11,
    color: colors.textMuted,
    marginTop: 1,
  },
  zoneActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.bg,
  },
  zoneActionText: {
    fontSize: 12,
    fontWeight: '600',
    color: ACCENT,
  },
  zoneDeleteBtn: {
    padding: 6,
  },
  drawZoneBtn: {
    marginTop: 10,
    alignItems: 'center',
    paddingVertical: 9,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: ACCENT,
    backgroundColor: 'rgba(0,230,181,0.10)',
  },
  drawZoneBtnText: {
    fontSize: 13,
    fontWeight: '600',
    color: ACCENT,
  },
  joinRow: {
    flexDirection: 'row',
    gap: 8,
    alignItems: 'center',
  },
  joinInput: {
    flex: 1,
    backgroundColor: colors.bg,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 13,
    color: colors.textPrimary,
  },
  joinBtn: {
    paddingHorizontal: 16,
    paddingVertical: 9,
    borderRadius: 10,
    backgroundColor: ACCENT,
    alignItems: 'center',
    justifyContent: 'center',
  },
  joinBtnText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.bg,
  },
  zoneBadge: {
    position: 'absolute',
    left: 14,
    right: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: CARD_BG,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: 'rgba(0,230,181,0.35)',
    paddingHorizontal: 12,
    paddingVertical: 6,
    zIndex: 15,
  },
  zoneBadgeText: {
    flex: 1,
    fontSize: 12,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  drawToolbar: {
    position: 'absolute',
    left: 16,
    right: 16,
    backgroundColor: CARD_BG,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 12,
    gap: 10,
    zIndex: 30,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 10,
    elevation: 10,
  },
  drawHint: {
    fontSize: 12,
    color: colors.textMuted,
    textAlign: 'center',
  },
  drawButtonsRow: {
    flexDirection: 'row',
    gap: 8,
  },
  drawCancelBtn: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
  },
  drawCancelText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textMuted,
  },
  drawUndoBtn: {
    width: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
  },
  drawFinishBtn: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: ACCENT,
  },
  drawFinishText: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.bg,
  },
  nameModalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.55)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  nameModalCard: {
    width: '100%',
    maxWidth: 360,
    backgroundColor: CARD_BG,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 18,
    gap: 12,
  },
  nameModalTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: colors.textPrimary,
  },
  nameModalInput: {
    backgroundColor: colors.bg,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    color: colors.textPrimary,
  },
  nameModalRow: {
    flexDirection: 'row',
    gap: 8,
  },
  nameModalCancel: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
  },
  nameModalCreate: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: ACCENT,
  },
  pChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 13,
    paddingVertical: 8,
    borderRadius: 20,
    backgroundColor: 'rgba(255,255,255,0.05)',
    borderWidth: 1,
    borderColor: colors.border,
  },
  pChipActive: {
    backgroundColor: colors.accentSubtle,
    borderColor: ACCENT,
  },
  pChipDot: { width: 8, height: 8, borderRadius: 4 },
  pChipText: { fontSize: 13, color: colors.textMuted, fontWeight: '500' },
  pChipTextActive: { color: ACCENT, fontWeight: '700' },

  // ── Résultats ──
  resultBadge: {
    position: 'absolute',
    bottom: 84,
    alignSelf: 'center',
    backgroundColor: 'rgba(6,15,26,0.92)',
    paddingHorizontal: 16,
    paddingVertical: 7,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: ACCENT,
  },
  resultBadgeText: { fontSize: 12, color: ACCENT, fontWeight: '700' },

  // ── Données locales ──
  cacheNotice: {
    position: 'absolute',
    bottom: 68,
    left: 14,
    zIndex: 5,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 20,
    backgroundColor: 'rgba(6,15,26,0.92)',
    borderWidth: 1,
    borderColor: 'rgba(245, 166, 35, 0.4)',
  },
  cacheNoticeText: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.warning,
  },

  // ── Satellite ──
  satelliteBtn: {
    position: 'absolute',
    bottom: 28,
    right: 14,
    zIndex: 5,
    backgroundColor: 'rgba(6,15,26,0.9)',
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderRadius: 20,
    paddingHorizontal: 16,
    paddingVertical: 9,
  },
  satelliteBtnText: { color: colors.textPrimary, fontSize: 13, fontWeight: '600' },

  // ── Loading ──
  loadingPill: {
    position: 'absolute',
    bottom: 68,
    alignSelf: 'center',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 20,
    backgroundColor: 'rgba(6,15,26,0.85)',
  },

  // ── Ma position ──
  locateBtn: {
    position: 'absolute',
    bottom: 124,
    right: 14,
    zIndex: 5,
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(6,15,26,0.9)',
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },

  // ── Tout voir ──
  fitAllBtn: {
    position: 'absolute',
    bottom: 76,
    right: 14,
    zIndex: 5,
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(6,15,26,0.9)',
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },

  // ── Empty ──
  emptyCard: {
    position: 'absolute',
    bottom: 40,
    left: 20,
    right: 20,
    backgroundColor: CARD_BG,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 20,
    alignItems: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 12,
    elevation: 8,
  },
  emptyTitle: { fontSize: 15, fontWeight: '700', color: colors.textPrimary, marginBottom: 6 },
  emptySubtitle: { fontSize: 13, color: colors.textMuted, textAlign: 'center', lineHeight: 19 },

  // ── Dismiss overlay ──
  dismissOverlay: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 5,
  },

  // ── Date picker ──
  dateRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flexWrap: 'wrap',
  },
  dateBtn: {
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 12,
    backgroundColor: 'rgba(255,255,255,0.05)',
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    minWidth: 90,
  },
  dateBtnActive: {
    backgroundColor: colors.accentSubtle,
    borderColor: ACCENT,
  },
  dateBtnLabel: {
    fontSize: 10,
    color: colors.textSubtle,
    textTransform: 'uppercase',
    letterSpacing: 0.6,
    marginBottom: 2,
  },
  dateBtnValue: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.textMuted,
  },
  dateBtnValueActive: {
    color: ACCENT,
  },
  dateSep: {
    fontSize: 16,
    color: colors.textSubtle,
  },
  dateClearBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: colors.errorSubtle,
    borderWidth: 1,
    borderColor: colors.error,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dateClearText: {
    fontSize: 13,
    color: colors.error,
    fontWeight: '700',
  },
});
