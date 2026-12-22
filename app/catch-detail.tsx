import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import DateTimePicker from '@react-native-community/datetimepicker';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useIsFocused, useNavigation } from '@react-navigation/native';
import * as ImagePicker from 'expo-image-picker';
import { Ionicons } from '@expo/vector-icons';

import LocationPickerMap from '@/components/LocationPickerMap';
import LureFormModal from '@/components/LureFormModal';
import LurePicker from '@/components/LurePicker';
import ShareCatchCard from '@/components/ShareCatchCard';
import { buildCatchShareMessage, shareCatchText } from '@/lib/shareCatch';
import { withTimeout } from '@/lib/net';
import { dismissAndroidPickers, pickAndroidDateTime } from '@/lib/androidDateTimePicker';
import { supabase } from '@/lib/supabase';
import { uploadMediaFile } from '@/lib/uploadMedia';
import { CATCH_SELECT_ALL, type CachedCatch } from '@/lib/catchCache';
import { applyServerCatch, removeLocalCatch } from '@/lib/catchStore';
import { fetchWeatherForMoment, type FormWeather } from '@/lib/catchWeather';
import { discardPendingCatch, requestWeatherBackfill } from '@/lib/offlineSync';
import { requestSync } from '@/lib/syncEngine';
import { generateUuid } from '@/lib/uuid';
import { getQueueItem, removeQueueItem, resolveMediaUri, subscribeQueue } from '@/lib/offlineQueue';
import { useCatches } from '@/lib/hooks/useCatches';
import { useNetworkStatus } from '@/lib/hooks/useNetworkStatus';
import { useAuth } from '@/contexts/AuthContext';
import { useSettings } from '@/contexts/SettingsContext';
import { displayLength, displayWeight, storeLength, storeWeight } from '@/lib/settingsStorage';
import {
  createUserLure,
  loadLuresWithCache,
  type UserLure,
} from '@/lib/lureStorage';
import { attachLurePhoto, isLocalLurePhoto } from '@/lib/uploadLureMedia';

import type { CatchMedia, SizeCategory } from '@/lib/types';

type SizeMode = 'approx' | 'measures';

function windDegToCompass(deg: number): string {
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'];
  return dirs[Math.round(deg / 45) % 8];
}

function dtFmtDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Un lieu et un moment (à la minute, comme les sélecteurs) : voir refreshEditWeather. */
function weatherKey(lat: number | null, lon: number | null, at: Date): string {
  return `${lat},${lon},${Math.floor(at.getTime() / 60000)}`;
}

function dtFmtTime(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

type CatchDetail = {
  id: string;
  species: string;
  lure: string | null;
  latitude: number | null;
  longitude: number | null;
  lake_name: string | null;
  depth_meters: number | null;
  depth_source: string | null;
  temperature_c: number | null;
  wind_speed_kmh: number | null;
  wind_direction_deg: number | null;
  speed_kmh: number | null;
  weather_conditions: string | null;
  size_category: SizeCategory | null;
  weight_lbs: number | null;
  length_inches: number | null;
  notes: string | null;
  caught_at: string;
};

const SIZE_OPTIONS: SizeCategory[] = ['small', 'medium', 'large', 'trophy'];

export default function CatchDetailScreen() {
  const router = useRouter();
  // router.back() et router.push() agissent sur l'écran DU DESSUS, quel que
  // soit celui qui les appelle. Après une attente (réseau, stockage), le
  // pêcheur a pu quitter cet écran : on ne navigue que s'il est encore devant,
  // sinon c'est l'écran ouvert depuis (un formulaire de prise en cours de
  // saisie) qui serait fermé ou recouvert.
  const navigation = useNavigation();
  const isFocused = useIsFocused();
  const { id, edit } = useLocalSearchParams<{ id: string; edit?: string }>();
  const isWeb = Platform.OS === 'web';
  const { user, cachedUserId } = useAuth();
  const knownUserId = user?.id ?? cachedUserId;
  const { settings, t, locale, fmtTemp, fmtWeight, fmtLength } = useSettings();
  const isConnected = useNetworkStatus();
  const insets = useSafeAreaInsets();

  // ─── Source des données ────────────────────────────────────────────────────
  // La prise est lue dans le magasin local (cache du serveur + file d'attente) :
  // elle s'affiche tout de suite, avec ou sans réseau, y compris si elle n'a
  // pas encore été synchronisée. Le serveur n'est consulté qu'en arrière-plan,
  // pour rafraîchir la ligne et récupérer ses médias.
  const { catches, loading: storeLoading } = useCatches();
  const stored = useMemo(
    () => (id ? catches.find((c) => c.id === id) ?? null : null),
    [catches, id],
  );
  const isPending = stored?.pending === true;

  const [catch_, setCatch] = useState<CatchDetail | null>(null);
  // Le serveur a-t-il été consulté (avec ou sans succès) pour cette prise ?
  const [remoteTried, setRemoteTried] = useState(false);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [duplicating, setDuplicating] = useState(false);
  const editParamConsumed = useRef(false);
  // Numéro de la dernière demande de météo (voir refreshEditWeather)
  const weatherSeq = useRef(0);
  // Lieu et moment auxquels appartient la météo affichée en édition (null :
  // aucune, elle a été effacée)
  const weatherOwner = useRef<string | null>(null);
  // Identifiant de la copie en cours de création : le MÊME d'un essai à l'autre,
  // pour qu'un deuxième appui après une réponse perdue ne crée pas deux copies.
  const duplicateIdRef = useRef<string | null>(null);
  const editingRef = useRef(false);
  editingRef.current = editing;
  const leavingRef = useRef(false);

  // Modifier / supprimer / dupliquer exigent une session et le réseau. Une prise
  // en attente n'existe pas encore côté serveur : lecture seule (ou retrait).
  const readOnly = isPending || !user?.id || isConnected === false;

  // Partage
  const [showShareModal, setShowShareModal] = useState(false);
  const [shareIncludeCoords, setShareIncludeCoords] = useState(false);
  const [sharingImage, setSharingImage] = useState(false);
  const shareCardRef = useRef<View>(null);

  // Editable fields
  const [species, setSpecies] = useState('');
  const [lure, setLure] = useState('');
  const [lakeName, setLakeName] = useState('');
  const [depthMeters, setDepthMeters] = useState('');
  const [sizeMode, setSizeMode] = useState<SizeMode>('approx');
  const [sizeCategory, setSizeCategory] = useState<SizeCategory | null>(null);
  const [weightLbs, setWeightLbs] = useState('');
  const [lengthInches, setLengthInches] = useState('');
  const [mediaItems, setMediaItems] = useState<CatchMedia[]>([]);
  const [newMedia, setNewMedia] = useState<{ uri: string; type: 'photo' | 'video' }[]>([]);
  // Fichiers locaux de la file d'attente pour cette prise : pas encore envoyés,
  // ou refusés par le serveur (la prise elle-même peut déjà être synchronisée)
  const [pendingMedia, setPendingMedia] = useState<
    { id: string; uri: string; type: 'photo' | 'video'; refused: boolean; sent?: boolean }[]
  >([]);
  // Augmente quand les médias en file changent → la liste du serveur est relue
  const [mediaVersion, setMediaVersion] = useState(0);
  const [notes, setNotes] = useState('');
  const [latitude, setLatitude] = useState<number | null>(null);
  const [longitude, setLongitude] = useState<number | null>(null);
  const [showLocationPicker, setShowLocationPicker] = useState(false);
  const [pickerCoord, setPickerCoord] = useState<{ latitude: number; longitude: number } | null>(null);
  const [showLurePicker, setShowLurePicker] = useState(false);
  const [showLureForm, setShowLureForm] = useState(false);
  const [userLures, setUserLures] = useState<UserLure[]>([]);
  // Position du moment, pour ce qui s'exécute APRÈS une attente (le résultat
  // d'un dialogue Android arrive bien après le rendu qui l'a ouvert)
  const coordsRef = useRef<{ latitude: number | null; longitude: number | null }>({ latitude: null, longitude: null });
  coordsRef.current = { latitude, longitude };

  // Date/heure éditable + météo associée
  const [editDateTime, setEditDateTime] = useState<Date>(() => new Date());
  const [showDateTimePicker, setShowDateTimePicker] = useState(false);
  const [editTempC, setEditTempC] = useState<number | null>(null);
  const [editWindKmh, setEditWindKmh] = useState<number | null>(null);
  const [editWindDeg, setEditWindDeg] = useState<number | null>(null);
  const [editConditions, setEditConditions] = useState<string | null>(null);
  // Web : états string intermédiaires
  const [webDate, setWebDate] = useState(() => dtFmtDate(new Date()));
  const [webTime, setWebTime] = useState(() => dtFmtTime(new Date()));

  // 1) Affichage immédiat depuis le magasin local. Une mise à jour arrivée
  //    pendant une édition n'écrase pas ce que l'utilisateur est en train de saisir.
  useEffect(() => {
    if (!stored || editingRef.current) return;
    const detail = stored as unknown as CatchDetail;
    setCatch(detail);
    populateForm(detail);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stored]);

  // 2) Rafraîchissement depuis le serveur + médias, en arrière-plan et borné.
  //    Le résultat passe par le magasin (→ effet 1) : une seule source de vérité.
  useEffect(() => {
    if (!id) return;
    if (!user?.id || isPending || isConnected === false) {
      setRemoteTried(true);
      return;
    }
    let cancelled = false;
    setRemoteTried(false);
    (async () => {
      try {
        const [catchRes, mediaRes] = await withTimeout(
          Promise.all([
            supabase.from('catches').select(CATCH_SELECT_ALL).eq('id', id).maybeSingle(),
            supabase
              .from('catch_media')
              .select('id, media_type, storage_path, thumbnail_path, local_uri, uploaded')
              .eq('catch_id', id)
              .order('created_at'),
          ]),
          15000,
          'détail de la prise',
        );
        if (cancelled) return;
        if (!catchRes.error) {
          if (catchRes.data) {
            if (!editingRef.current) applyServerCatch(catchRes.data as unknown as CachedCatch);
          } else {
            // Le serveur confirme que la prise n'existe plus (supprimée ailleurs)
            removeLocalCatch(id);
          }
        }
        if (!mediaRes.error && mediaRes.data) setMediaItems(mediaRes.data as CatchMedia[]);
      } catch (e) {
        console.warn('[CatchDetail] Rafraîchissement impossible (données locales affichées)', e);
      } finally {
        if (!cancelled) setRemoteTried(true);
      }
    })();
    return () => { cancelled = true; };
  }, [id, user?.id, isPending, isConnected, mediaVersion]);

  // 3) Fichiers locaux de la file d'attente, tant qu'ils ne sont pas envoyés —
  //    que la prise soit encore en attente ou déjà synchronisée. Les prises
  //    partent AVANT leurs photos : ne regarder la file que pour une prise en
  //    attente faisait disparaître la photo dès la confirmation de la prise,
  //    et une photo refusée par le serveur n'était jamais affichée.
  //    L'écran suit la file : quand un envoi aboutit, ou quand l'élément
  //    disparaît, la liste du serveur est relue (effet 2).
  useEffect(() => {
    if (!id) { setPendingMedia([]); return; }
    let cancelled = false;
    let known: string | null | undefined; // undefined = file pas encore lue
    const read = () => {
      getQueueItem(id).then((item) => {
        if (cancelled) return;
        const signature = item
          ? item.media.map((m) => `${m.id}:${m.uploaded ? 1 : 0}:${m.blocked ? 1 : 0}`).join('|')
          : null;
        if (signature === known) return;
        const firstRead = known === undefined;
        known = signature;
        const local: { id: string; uri: string; type: 'photo' | 'video'; refused: boolean; sent?: boolean }[] = [];
        for (const m of item?.media ?? []) {
          if (m.uploaded) continue; // envoyé : c'est la version du serveur qui s'affiche
          const uri = resolveMediaUri(m.uri);
          if (uri) local.push({ id: m.id, uri, type: m.type, refused: m.blocked === true });
        }
        // Une vignette DÉJÀ à l'écran dont le fichier vient d'être envoyé reste
        // affichée (sans mention) jusqu'à ce que la liste du serveur la
        // contienne : c'est alors la version du serveur qui la remplace (même
        // identifiant, voir `localMedia`). Sinon la photo disparaissait entre la
        // fin de l'envoi et la relecture du serveur — qui peut tarder, ou
        // échouer, sur un signal faible.
        setPendingMedia((shown) => [
          ...local,
          ...shown
            .filter((p) => !local.some((l) => l.id === p.id))
            .map((p) => ({ ...p, refused: false, sent: true })),
        ]);
        if (!firstRead) setMediaVersion((v) => v + 1);
      });
    };
    read();
    // Tout événement de la file est traité de la même façon : relire l'élément
    const unsubscribe = subscribeQueue(() => read());
    return () => { cancelled = true; unsubscribe(); };
  }, [id]);

  // 4) Introuvable partout (ni localement, ni sur le serveur) → retour
  useEffect(() => {
    if (!id || stored || catch_ || storeLoading || !remoteTried || leavingRef.current) return;
    leavingRef.current = true;
    if (isConnected === false || !user?.id) {
      Alert.alert(t('detail.offlineTitle'), t('detail.offlineBody'));
    } else {
      Alert.alert(t('common.error'), t('detail.loadError'));
    }
    router.back();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, stored, catch_, storeLoading, remoteTried]);

  // La prise a disparu du magasin alors qu'elle était affichée (supprimée sur
  // un autre appareil) → on quitte l'écran. Si un autre écran est ouvert
  // par-dessus (la copie d'une prise, en cours de modification), on attend
  // d'être revenu devant : « retour » fermerait cet autre écran.
  useEffect(() => {
    if (!isFocused || !catch_ || stored || storeLoading || !remoteTried || leavingRef.current || deleting) return;
    leavingRef.current = true;
    router.back();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stored, catch_, storeLoading, remoteTried, isFocused]);

  useEffect(() => {
    if (!knownUserId) return;
    loadLuresWithCache(knownUserId).then(setUserLures);
  }, [knownUserId]);

  // Arrivée depuis « Dupliquer » : ouvrir directement en mode édition (une seule fois)
  useEffect(() => {
    if (catch_ && edit === '1' && !readOnly && !editParamConsumed.current) {
      editParamConsumed.current = true;
      setEditing(true);
    }
  }, [catch_, edit, readOnly]);

  const loading = !catch_;

  function populateForm(data: CatchDetail) {
    setSpecies(data.species ?? '');
    setLure(data.lure ?? '');
    setLakeName(data.lake_name ?? '');
    setDepthMeters(data.depth_meters != null ? (data.depth_meters * 3.28084).toFixed(1) : '');
    const hasMeasures = data.weight_lbs != null || data.length_inches != null;
    setSizeMode(hasMeasures ? 'measures' : 'approx');
    setSizeCategory(data.size_category ?? null);
    // Les champs d'édition affichent l'unité préférée ; la valeur est
    // reconvertie en lb / pouces à la sauvegarde.
    setWeightLbs(
      data.weight_lbs != null
        ? String(Math.round(displayWeight(data.weight_lbs, settings.weightUnit) * 100) / 100)
        : '',
    );
    setLengthInches(
      data.length_inches != null
        ? String(Math.round(displayLength(data.length_inches, settings.lengthUnit) * 100) / 100)
        : '',
    );
    setNotes(data.notes ?? '');
    setLatitude(data.latitude ?? null);
    setLongitude(data.longitude ?? null);
    if (data.latitude != null && data.longitude != null) {
      setPickerCoord({ latitude: data.latitude, longitude: data.longitude });
    }
    const dt = new Date(data.caught_at);
    setEditDateTime(dt);
    setWebDate(dtFmtDate(dt));
    setWebTime(dtFmtTime(dt));
    setEditTempC(data.temperature_c ?? null);
    setEditWindKmh(data.wind_speed_kmh ?? null);
    setEditWindDeg(data.wind_direction_deg ?? null);
    setEditConditions(data.weather_conditions ?? null);
    weatherOwner.current = weatherKey(data.latitude ?? null, data.longitude ?? null, dt);
  }

  function handleEditToggle() {
    if (editing && catch_) {
      // Abandon : une réponse météo encore en route ne doit plus rien modifier
      weatherSeq.current += 1;
      populateForm(catch_);
      setNewMedia([]);
    }
    setEditing((v) => !v);
  }

  const handleWebDateBlur = () => {
    const parts = webDate.trim().split('-').map(Number);
    if (parts.length === 3 && parts.every((n) => !isNaN(n))) {
      const [y, m, d] = parts;
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
        const dt = new Date(editDateTime);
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
        const dt = new Date(editDateTime);
        dt.setHours(h, min, 0, 0);
        handleDateTimeCommit(dt);
      }
    }
  };

  const applyEditWeather = (weather: FormWeather | null) => {
    setEditTempC(weather?.tempC ?? null);
    setEditWindKmh(weather?.windKmh ?? null);
    setEditWindDeg(weather?.windDeg ?? null);
    setEditConditions(weather?.conditions ?? null);
  };

  /**
   * Heure ou lieu modifiés : la météo enregistrée doit rester celle du moment
   * et du lieu de la prise. La météo affichée appartient à un lieu et à un
   * moment (weatherOwner) : dès qu'une demande en concerne d'autres, elle est
   * effacée AVANT la recherche, et n'est remise qu'en cas de succès. Si la
   * recherche échoue ou est impossible, la prise est donc enregistrée sans
   * météo (la synchronisation la complétera) — jamais avec celle d'un autre
   * moment ou d'un autre lieu, que la synchronisation ne corrigerait pas.
   * Seule la réponse de la DERNIÈRE demande est appliquée.
   */
  const refreshEditWeather = async (lat: number, lon: number, at: Date = editDateTime) => {
    const seq = ++weatherSeq.current;
    const owner = weatherKey(lat, lon, at);
    if (owner !== weatherOwner.current) {
      applyEditWeather(null);
      weatherOwner.current = null;
    }
    const weather = await fetchWeatherForMoment(lat, lon, at);
    if (seq !== weatherSeq.current) return;
    if (weather) {
      applyEditWeather(weather);
      weatherOwner.current = owner;
    }
  };

  const handleDateTimeCommit = async (dt: Date) => {
    setEditDateTime(dt);
    setWebDate(dtFmtDate(dt));
    setWebTime(dtFmtTime(dt));
    const { latitude: lat, longitude: lon } = coordsRef.current;
    if (lat == null || lon == null) return;
    await refreshEditWeather(lat, lon, dt);
  };

  // iOS seulement (sélecteur intégré à l'écran)
  const handlePickerChange = (_event: unknown, selected?: Date) => {
    if (selected) handleDateTimeCommit(selected);
  };

  /**
   * Android : date puis heure dans des dialogues ouverts par un APPEL (voir
   * lib/androidDateTimePicker.ts). Le composant <DateTimePicker> rouvrait le
   * dialogue à chaque nouveau rendu de l'écran, ce qui effaçait le choix en
   * cours, et son résultat arrivait à la fonction d'un rendu périmé.
   * Annuler au calendrier : rien ne change. Annuler à l'horloge : le jour
   * choisi est gardé, avec l'heure inchangée.
   * Aucun état « occupé » ne dépend de cet appel : si un dialogue est déjà
   * ouvert, Android ne répond jamais au second.
   */
  const openAndroidDateTime = async () => {
    const picked = await pickAndroidDateTime(editDateTime, { maximumDate: new Date() });
    // Rien de choisi, ou édition terminée pendant que le dialogue était ouvert
    if (!picked || !editingRef.current) return;
    handleDateTimeCommit(picked);
  };
  // Écran fermé alors que le dialogue de date est ouvert : le fermer aussi
  // (le composant <DateTimePicker> le faisait en se démontant).
  useEffect(() => () => {
    if (Platform.OS === 'android') dismissAndroidPickers();
  }, []);

  const pickMediaFile = async (useCamera: boolean) => {
    let result: ImagePicker.ImagePickerResult;
    const options = { mediaTypes: ImagePicker.MediaTypeOptions.All, quality: 0.8 as const };
    if (useCamera) {
      const { status } = await ImagePicker.requestCameraPermissionsAsync();
      if (status !== 'granted') {
        Alert.alert(t('detail.permDenied'), t('detail.cameraPerm'));
        return;
      }
      result = await ImagePicker.launchCameraAsync(options);
    } else {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        Alert.alert(t('log.permTitle'), t('log.permBody'));
        return;
      }
      result = await ImagePicker.launchImageLibraryAsync(options);
    }
    if (!result.canceled && result.assets[0]) {
      const asset = result.assets[0];
      const type: 'photo' | 'video' = asset.type === 'video' ? 'video' : 'photo';
      setNewMedia((prev) => [...prev, { uri: asset.uri, type }]);
    }
  };

  const handlePickMedia = () => {
    if (Platform.OS === 'web') {
      pickMediaFile(false);
      return;
    }
    Alert.alert(t('detail.addMediaTitle'), t('detail.chooseSource'), [
      { text: t('detail.takePhoto'), onPress: () => pickMediaFile(true) },
      { text: t('detail.fromLibrary'), onPress: () => pickMediaFile(false) },
      { text: t('common.cancel'), style: 'cancel' },
    ]);
  };

  async function handleSave() {
    if (!catch_) return;
    if (!species.trim()) {
      Alert.alert(t('detail.validation'), t('detail.speciesRequired'));
      return;
    }

    setSaving(true);
    try {
      // Saisie en pieds. Le clavier numérique français propose la virgule :
      // sans la remplacer, « 12,5 » était enregistré comme 12. Une saisie qui
      // n'est pas un nombre est ignorée (pas de profondeur).
      const depthFeet = parseFloat(depthMeters.replace(',', '.'));
      const updates = {
        species: species.trim(),
        lure: lure.trim() || null,
        lake_name: lakeName.trim() || null,
        depth_meters: Number.isFinite(depthFeet) ? depthFeet * 0.3048 : null,
        size_category: sizeMode === 'approx' ? sizeCategory : null,
        weight_lbs:
          sizeMode === 'measures' && weightLbs !== ''
            ? storeWeight(parseFloat(weightLbs.replace(',', '.')), settings.weightUnit)
            : null,
        length_inches:
          sizeMode === 'measures' && lengthInches !== ''
            ? storeLength(parseFloat(lengthInches.replace(',', '.')), settings.lengthUnit)
            : null,
        notes: notes.trim() || null,
        latitude,
        longitude,
        caught_at: editDateTime.toISOString(),
        temperature_c: editTempC,
        wind_speed_kmh: editWindKmh,
        // La colonne est INTEGER : une valeur décimale ferait échouer l'écriture
        wind_direction_deg: editWindDeg != null ? Math.round(editWindDeg) : null,
        weather_conditions: editConditions,
      };

      const { error } = await supabase
        .from('catches')
        .update(updates)
        .eq('id', catch_.id);

      if (error) {
        Alert.alert(t('common.error'), t('detail.saveError'));
        return;
      }

      const updated = { ...catch_, ...updates };
      setCatch(updated);
      // Répercuter tout de suite sur l'accueil, la carte et les stats
      const merged = { ...(stored ?? {}), ...updated } as unknown as CachedCatch;
      applyServerCatch(merged);

      // Météo effacée (heure ou lieu changés sans pouvoir obtenir celle du
      // moment) : la synchronisation la complétera dès que possible.
      if (user?.id) {
        requestWeatherBackfill(merged, user.id)
          .then(() => requestSync('queue'))
          .catch(() => undefined);
      }

      // Envoi des nouveaux médias ajoutés en mode édition. Un envoi en échec
      // n'est JAMAIS abandonné en silence : le média reste dans la liste, le
      // mode édition reste ouvert et l'utilisateur est prévenu (avant, la photo
      // disparaissait de l'écran sans un mot et n'était jamais envoyée).
      const failed: typeof newMedia = [];
      for (const item of newMedia) {
        try {
          const { storagePath } = await uploadMediaFile(item.uri, user!.id, catch_.id, item.type);
          const { data: inserted, error: mediaError } = await supabase
            .from('catch_media')
            .insert({ catch_id: catch_.id, media_type: item.type, storage_path: storagePath, uploaded: true })
            .select()
            .single();
          if (mediaError || !inserted) throw mediaError ?? new Error('catch_media : aucune ligne créée');
          setMediaItems((prev) => [...prev, inserted as CatchMedia]);
        } catch (mediaErr) {
          console.warn('[CatchDetail] Erreur upload media', mediaErr);
          failed.push(item);
        }
      }
      setNewMedia(failed);
      if (failed.length > 0) {
        Alert.alert(t('detail.mediaFailedTitle'), t('detail.mediaFailedBody', { n: failed.length }));
        return;
      }
      setEditing(false);
    } finally {
      setSaving(false);
    }
  }

  async function handleDuplicate() {
    if (!catch_ || !user?.id) return;
    setDuplicating(true);
    try {
      // Copie tous les champs sauf l'id (et hors médias) → nouvelle prise éditable.
      // caught_at est conservé pour que l'utilisateur ajuste légèrement l'heure.
      const newId = duplicateIdRef.current ?? (duplicateIdRef.current = generateUuid());
      const copy = {
        id: newId,
        user_id: user.id,
        species: catch_.species,
        lure: catch_.lure,
        latitude: catch_.latitude,
        longitude: catch_.longitude,
        lake_name: catch_.lake_name,
        depth_meters: catch_.depth_meters,
        depth_source: catch_.depth_source,
        temperature_c: catch_.temperature_c,
        wind_speed_kmh: catch_.wind_speed_kmh,
        wind_direction_deg: catch_.wind_direction_deg,
        speed_kmh: catch_.speed_kmh,
        weather_conditions: catch_.weather_conditions,
        size_category: catch_.size_category,
        weight_lbs: catch_.weight_lbs,
        length_inches: catch_.length_inches,
        notes: catch_.notes,
        caught_at: catch_.caught_at,
      };

      let { data, error } = await supabase
        .from('catches')
        .insert(copy)
        .select(CATCH_SELECT_ALL)
        .single();

      if (error && (error as { code?: string }).code === '23505') {
        // « Déjà là » : un essai précédent avait abouti sans que la réponse
        // nous parvienne. On récupère cette copie au lieu d'en créer une autre.
        ({ data, error } = await supabase
          .from('catches')
          .select(CATCH_SELECT_ALL)
          .eq('id', newId)
          .single());
      }

      if (error || !data) {
        Alert.alert(t('common.error'), t('detail.duplicateError'));
        return;
      }
      duplicateIdRef.current = null;

      // La copie est connue localement avant même d'ouvrir son écran
      const created = data as unknown as CachedCatch;
      applyServerCatch(created);

      // Ouvre la nouvelle prise par-dessus l'originale, directement en édition
      // (sauf si cet écran a été quitté pendant la requête : la copie existe,
      // elle est dans la liste).
      if (navigation.isFocused()) router.push(`/catch-detail?id=${created.id}&edit=1`);
    } finally {
      setDuplicating(false);
    }
  }

  // Un fichier de la file déjà présent dans la liste du serveur (même
  // identifiant) n'est pas affiché une seconde fois.
  const localMedia = pendingMedia.filter((p) => !mediaItems.some((m) => m.id === p.id));

  // Première photo de la prise, pour la carte visuelle de partage
  const sharePhotoUri = (() => {
    const photo = mediaItems.find((m) => m.media_type === 'photo');
    // Pas encore de photo sur le serveur : celle qui attend sur l'appareil
    if (!photo) return localMedia.find((m) => m.type === 'photo')?.uri ?? null;
    if (photo.uploaded) {
      return supabase.storage.from('catch-media').getPublicUrl(photo.storage_path).data.publicUrl;
    }
    return photo.local_uri;
  })();

  async function handleShareText() {
    if (!catch_) return;
    const message = buildCatchShareMessage(catch_, {
      t,
      locale,
      fmtTemp,
      fmtWeight,
      fmtLength,
      includeCoords: shareIncludeCoords,
    });
    await shareCatchText(message, t('share.copied'));
  }

  async function handleShareImage() {
    if (sharingImage) return;
    setSharingImage(true);
    try {
      // Imports paresseux : view-shot n'a pas d'implémentation web et ce
      // handler n'est accessible que sur mobile.
      const { captureRef } = require('react-native-view-shot');
      const Sharing = require('expo-sharing');
      const uri: string = await captureRef(shareCardRef, { format: 'png', quality: 1 });
      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(uri.startsWith('file://') ? uri : `file://${uri}`, {
          mimeType: 'image/png',
          dialogTitle: t('share.title'),
        });
      } else {
        await handleShareText();
      }
    } catch (e) {
      console.warn('[CatchDetail] Erreur partage image', e);
      Alert.alert(t('common.error'), t('share.error'));
    } finally {
      setSharingImage(false);
    }
  }

  async function handleDelete() {
    setDeleting(true);
    try {
      // Prise jamais synchronisée : elle n'existe que dans la file locale
      if (isPending) {
        leavingRef.current = true;
        // Pas un simple retrait de la file : si un envoi est en cours ou a déjà
        // été tenté, la prise est peut-être sur le serveur — elle y sera
        // supprimée aussi (sinon elle réapparaissait plus tard).
        if (knownUserId) await discardPendingCatch(catch_!.id, knownUserId);
        else await removeQueueItem(catch_!.id, { deleteMedia: true });
        if (navigation.isFocused()) router.back();
        return;
      }

      const { error } = await supabase.from('catches').delete().eq('id', catch_!.id);
      if (error) {
        setConfirmDelete(false);
        Alert.alert(t('common.error'), t('detail.deleteError'));
      } else {
        leavingRef.current = true;
        // Des photos de cette prise attendaient peut-être encore leur envoi :
        // elles n'ont plus de destination (elles finiraient en « refusées »).
        await removeQueueItem(catch_!.id, { deleteMedia: true }).catch(() => undefined);
        removeLocalCatch(catch_!.id);
        // Écran quitté pendant la requête : la suppression est faite, on ne
        // touche pas à la navigation. Si un autre écran est seulement ouvert
        // PAR-DESSUS (la copie d'une prise), celui-ci doit quand même se fermer
        // quand il reviendra devant : on rend la main à l'effet « la prise a
        // disparu du magasin » (sinon il restait affiché, modifiable, pour une
        // prise qui n'existe plus).
        if (navigation.isFocused()) router.back();
        else leavingRef.current = false;
      }
    } finally {
      setDeleting(false);
    }
  }

  if (loading) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator color={ACCENT} size="large" />
      </View>
    );
  }

  if (!catch_) return null;

  const caughtDate = new Date(catch_.caught_at).toLocaleDateString(locale, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
  const caughtTime = new Date(catch_.caught_at).toLocaleTimeString(locale, {
    hour: '2-digit',
    minute: '2-digit',
  });


  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      {/* Header */}
      <View style={[styles.header, { paddingTop: insets.top + 6 }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backBtn}>
          <Text style={styles.backBtnText}>{t('detail.back')}</Text>
        </TouchableOpacity>
        {readOnly ? (
          <View style={styles.offlineBadge}>
            <Ionicons
              name={isPending ? 'time-outline' : 'cloud-offline-outline'}
              size={12}
              color={colors.warning}
            />
            <Text style={styles.offlineBadgeText}>
              {isPending ? t('sync.pendingBadge') : t('detail.readOnly')}
            </Text>
          </View>
        ) : (
          <TouchableOpacity
            onPress={editing ? handleSave : handleEditToggle}
            style={[styles.editBtn, editing && styles.saveBtn]}
            disabled={saving}
          >
            {saving ? (
              <ActivityIndicator color="#fff" size="small" />
            ) : (
              <Text style={[styles.editBtnText, editing && { color: '#fff' }]}>{editing ? t('detail.save') : t('detail.edit')}</Text>
            )}
          </TouchableOpacity>
        )}
      </View>

      <ScrollView
        contentContainerStyle={[styles.scrollContent, { paddingBottom: 48 + insets.bottom }]}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        style={{ flex: 1 }}
      >
        {/* Title row */}
        <View style={styles.titleRow}>
          <View style={styles.emojiCircle}>
            <Text style={styles.emojiText}>🐟</Text>
          </View>
          <View style={{ flex: 1 }}>
            {editing ? (
              <TextInput
                style={styles.speciesInput}
                value={species}
                onChangeText={setSpecies}
                placeholder={t('log.speciesTitle')}
                placeholderTextColor={TEXT_MUTED}
              />
            ) : (
              <Text style={styles.speciesTitle}>{catch_.species}</Text>
            )}
          </View>
        </View>

        {/* Section: Lieu */}
        <SectionCard title={t('detail.sectionPlace')}>
          {/* Carte dans la card — hauteur fixe, aucun problème de flex */}
          {pickerCoord != null && (
            <View style={styles.cardMap}>
              <LocationPickerMap
                coordinate={pickerCoord}
                height={280}
                onCoordinateChange={(c) => {
                  if (!editing) return;
                  setPickerCoord(c);
                  setLatitude(c.latitude);
                  setLongitude(c.longitude);
                  refreshEditWeather(c.latitude, c.longitude);
                }}
              />
              {/* Overlay bloquant les interactions hors mode édition */}
              {!editing && (
                <View style={[StyleSheet.absoluteFill, { zIndex: 500 }]} />
              )}
              {/* Bouton Modifier visible en mode édition — mobile uniquement */}
              {!isWeb && editing && (
                <TouchableOpacity
                  style={styles.cardMapEditBtn}
                  onPress={() => setShowLocationPicker(true)}
                  activeOpacity={0.85}
                >
                  <Text style={styles.cardMapEditBtnText}>{t('detail.chooseOnMap')}</Text>
                </TouchableOpacity>
              )}
            </View>
          )}

          <View style={styles.lieuContent}>
            <View style={{ flex: 1 }}>
              {editing ? (
                <TextInput
                  style={styles.lakeNameInput}
                  value={lakeName}
                  onChangeText={setLakeName}
                  placeholder={t('detail.lakePlaceholder')}
                  placeholderTextColor={TEXT_MUTED}
                />
              ) : (
                <Text style={styles.lakeNameTitle}>
                  {catch_.lake_name ?? '—'}
                </Text>
              )}
              <InfoRow
                label={t('detail.gpsCoords')}
                value={
                  latitude != null && longitude != null
                    ? `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`
                    : '—'
                }
              />
              {editing ? (
                Platform.OS === 'web' ? (
                  <View style={styles.dateTimeButton}>
                    <Text style={styles.dateTimeBtnIcon}>📅</Text>
                    <TextInput
                      style={[styles.dateTimeBtnDate, { flex: 1, padding: 0 }]}
                      value={webDate}
                      onChangeText={setWebDate}
                      onBlur={handleWebDateBlur}
                      placeholder={t('log.datePlaceholder')}
                      placeholderTextColor={ACCENT}
                      maxLength={10}
                    />
                    <Text style={[styles.dateTimeBtnTime, { marginHorizontal: 8, opacity: 1 }]}>🕐</Text>
                    <TextInput
                      style={[styles.dateTimeBtnTime, { padding: 0, opacity: 1 }]}
                      value={webTime}
                      onChangeText={setWebTime}
                      onBlur={handleWebTimeBlur}
                      placeholder="HH:MM"
                      placeholderTextColor={ACCENT}
                      maxLength={5}
                    />
                  </View>
                ) : (
                  <>
                    <TouchableOpacity
                      style={styles.dateTimeButton}
                      onPress={() => {
                        if (Platform.OS === 'android') openAndroidDateTime();
                        else setShowDateTimePicker(true);
                      }}
                      activeOpacity={0.8}
                    >
                      <Text style={styles.dateTimeBtnIcon}>📅</Text>
                      <View style={styles.dateTimeBtnText}>
                        <Text style={styles.dateTimeBtnDate}>
                          {editDateTime.toLocaleDateString(locale, { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' })}
                        </Text>
                        <Text style={styles.dateTimeBtnTime}>
                          🕐 {editDateTime.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}
                        </Text>
                      </View>
                      <Text style={styles.dateTimeBtnChevron}>›</Text>
                    </TouchableOpacity>
                    {showDateTimePicker && (
                      <DateTimePicker
                        value={editDateTime}
                        mode="datetime"
                        display="spinner"
                        maximumDate={new Date()}
                        onChange={handlePickerChange}
                        locale={locale}
                      />
                    )}
                  </>
                )
              ) : (
                <View style={styles.dateTimeBlock}>
                  <View style={styles.dateTimeBlockRow}>
                    <Ionicons name="calendar-outline" size={15} color={ACCENT} />
                    <Text style={styles.dateTimeBlockDate}>{caughtDate}</Text>
                  </View>
                  <View style={styles.dateTimeBlockRow}>
                    <Ionicons name="time-outline" size={15} color={TEXT_MUTED} />
                    <Text style={styles.dateTimeBlockTime}>{caughtTime}</Text>
                  </View>
                </View>
              )}
            </View>
          </View>
        </SectionCard>

        {/* Section: Prise */}
        <SectionCard title={t('detail.sectionCatch')}>
          {editing ? (
            <>
              {/* Toggle Approximatif / Mesures */}
              <View style={[styles.fieldRow, { borderTopWidth: 0, paddingBottom: 4 }]}>
                {(['approx', 'measures'] as SizeMode[]).map((m) => (
                  <TouchableOpacity
                    key={m}
                    style={[styles.sizeChip, sizeMode === m && styles.sizeChipActive]}
                    onPress={() => setSizeMode(m)}
                    activeOpacity={0.8}
                  >
                    <Text style={[styles.sizeChipText, sizeMode === m && styles.sizeChipTextActive]}>
                      {m === 'approx' ? t('log.sizeApprox') : t('detail.sizeMeasures')}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>

              {sizeMode === 'approx' ? (
                <View style={styles.fieldRow}>
                  <Text style={styles.fieldLabel}>{t('detail.size')}</Text>
                  <View style={styles.sizeChipsRow}>
                    {SIZE_OPTIONS.map((opt) => (
                      <TouchableOpacity
                        key={opt}
                        style={[styles.sizeChip, sizeCategory === opt && styles.sizeChipActive]}
                        onPress={() => setSizeCategory(sizeCategory === opt ? null : opt)}
                        activeOpacity={0.8}
                      >
                        <Text style={[styles.sizeChipText, sizeCategory === opt && styles.sizeChipTextActive]}>
                          {t(`size.${opt}`)}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                </View>
              ) : (
                <>
                  <EditableRow label={t('log.sizeWeight', { unit: t(`unit.${settings.weightUnit}`) })} value={weightLbs} editing onChangeText={setWeightLbs} placeholder="0.0" keyboardType="decimal-pad" />
                  <EditableRow label={t('log.sizeLength', { unit: t(`unit.${settings.lengthUnit}`) })} value={lengthInches} editing onChangeText={setLengthInches} placeholder="0.0" keyboardType="decimal-pad" />
                </>
              )}
            </>
          ) : (
            <>
              {catch_.size_category && (
                <InfoRow label={t('detail.size')} value={t(`size.${catch_.size_category}`)} />
              )}
              {catch_.weight_lbs != null && (
                <InfoRow label={t('settings.weight')} value={fmtWeight(catch_.weight_lbs)} />
              )}
              {catch_.length_inches != null && (
                <InfoRow label={t('settings.length')} value={fmtLength(catch_.length_inches)} />
              )}
              {!catch_.size_category && catch_.weight_lbs == null && catch_.length_inches == null && (
                <InfoRow label={t('detail.size')} value="—" />
              )}
            </>
          )}

          {/* Thumbnails des médias */}
          {(mediaItems.length > 0 || newMedia.length > 0 || localMedia.length > 0 || editing) && (
            <View style={styles.mediaThumbnailRow}>
              {localMedia.map((item) => (
                <View key={`pending-${item.id}`} style={styles.mediaThumbnail}>
                  <Image source={{ uri: item.uri }} style={styles.mediaThumbnailImg} />
                  {item.type === 'video' && (
                    <View style={styles.videoOverlay}>
                      <Text style={styles.videoIcon}>▶</Text>
                    </View>
                  )}
                  {!item.sent && (
                    <View style={[styles.mediaStateBadge, item.refused && styles.mediaStateBadgeRefused]}>
                      <Text style={styles.mediaStateText} numberOfLines={1}>
                        {t(item.refused ? 'detail.mediaRefused' : 'detail.mediaWaiting')}
                      </Text>
                    </View>
                  )}
                </View>
              ))}
              {mediaItems.map((item) => {
                const uri = item.uploaded
                  ? supabase.storage.from('catch-media').getPublicUrl(item.thumbnail_path ?? item.storage_path).data.publicUrl
                  : item.local_uri ?? undefined;
                return (
                  <View key={item.id} style={styles.mediaThumbnail}>
                    {uri ? (
                      <Image source={{ uri }} style={styles.mediaThumbnailImg} />
                    ) : null}
                    {item.media_type === 'video' && (
                      <View style={styles.videoOverlay}>
                        <Text style={styles.videoIcon}>▶</Text>
                      </View>
                    )}
                  </View>
                );
              })}
              {newMedia.map((item, idx) => (
                <View key={`new-${idx}`} style={styles.mediaThumbnail}>
                  <Image source={{ uri: item.uri }} style={styles.mediaThumbnailImg} />
                  {editing && (
                    <TouchableOpacity
                      style={styles.mediaThumbnailDelete}
                      onPress={() => setNewMedia((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      <Text style={styles.mediaThumbnailDeleteText}>✕</Text>
                    </TouchableOpacity>
                  )}
                </View>
              ))}
              {editing && (
                <TouchableOpacity style={styles.mediaAddBtn} onPress={handlePickMedia} activeOpacity={0.8}>
                  <Text style={styles.mediaAddIcon}>📷</Text>
                </TouchableOpacity>
              )}
            </View>
          )}
        </SectionCard>

        {/* Section: Technique */}
        <SectionCard title={t('detail.sectionTechnique')}>
          {editing ? (
            <View style={styles.fieldRow}>
              <Text style={styles.fieldLabel}>{t('map.lure')}</Text>
              <TouchableOpacity
                style={styles.lurePickerBtn}
                onPress={() => setShowLurePicker(true)}
                activeOpacity={0.8}
              >
                <Text style={lure ? styles.lurePickerBtnValue : styles.lurePickerBtnPlaceholder}>
                  {lure || t('log.chooseLure')}
                </Text>
                <Text style={styles.lurePickerBtnChevron}>›</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <InfoRow label={t('map.lure')} value={catch_.lure ?? '—'} />
          )}
          <LurePicker
            visible={showLurePicker}
            selectedLureName={lure || null}
            userLures={userLures}
            onSelect={(l) => { setLure(l.name); setShowLurePicker(false); }}
            onCreateNew={() => { setShowLurePicker(false); setShowLureForm(true); }}
            onClose={() => setShowLurePicker(false)}
          />
          <LureFormModal
            visible={showLureForm}
            onSave={async (data) => {
              if (!user?.id) return;
              setShowLureForm(false);
              const userId = user.id;
              const created = await createUserLure(userId, data);
              if (!created) {
                Alert.alert(t('common.error'), t('lures.createError'));
                return;
              }
              setUserLures((prev) =>
                [...prev.filter((l) => l.id !== created.id), created]
                  .sort((a, b) => a.name.localeCompare(b.name)),
              );
              setLure(created.name);
              // La photo choisie part ensuite, sans faire attendre le formulaire
              if (isLocalLurePhoto(data.localPhotoUri)) {
                const withPhoto = await attachLurePhoto(userId, created, data.localPhotoUri);
                if (withPhoto) {
                  setUserLures((prev) => prev.map((l) => (l.id === withPhoto.id ? withPhoto : l)));
                } else {
                  Alert.alert(t('lures.photoWarnTitle'), t('lures.photoWarnBody'));
                }
              }
            }}
            onClose={() => setShowLureForm(false)}
          />
          <EditableRow
            label={t('detail.depthFt')}
            value={editing ? depthMeters : catch_.depth_meters != null ? `${(catch_.depth_meters * 3.28084).toFixed(1)} ${t('unit.ft')}` : '—'}
            editing={editing}
            onChangeText={setDepthMeters}
            placeholder="0.0"
            keyboardType="decimal-pad"
          />
          <InfoRow
            label={t('detail.boatSpeed')}
            value={catch_.speed_kmh != null ? `${catch_.speed_kmh.toFixed(1)} km/h` : '—'}
          />
        </SectionCard>

        {/* Section: Météo */}
        <SectionCard title={t('log.sectionWeather')}>
          <InfoRow
            label={t('detail.sky')}
            value={(editing ? editConditions : catch_.weather_conditions) ?? '—'}
          />
          <InfoRow
            label={t('settings.temperature')}
            value={
              (editing ? editTempC : catch_.temperature_c) != null
                ? fmtTemp((editing ? editTempC : catch_.temperature_c)!)
                : '—'
            }
          />
          <InfoRow
            label={t('detail.wind')}
            value={
              (editing ? editWindKmh : catch_.wind_speed_kmh) != null
                ? (editing ? editWindDeg : catch_.wind_direction_deg) != null
                  ? `${windDegToCompass((editing ? editWindDeg : catch_.wind_direction_deg)!)} ${(editing ? editWindKmh : catch_.wind_speed_kmh)!.toFixed(1)} km/h`
                  : `${(editing ? editWindKmh : catch_.wind_speed_kmh)!.toFixed(1)} km/h`
                : '—'
            }
          />
        </SectionCard>

        {/* Section: Notes */}
        <SectionCard title={t('detail.sectionNotes')}>
          {editing ? (
            <TextInput
              style={styles.notesInput}
              value={notes}
              onChangeText={setNotes}
              placeholder={t('detail.notesPlaceholder')}
              placeholderTextColor={TEXT_MUTED}
              multiline
              numberOfLines={4}
              textAlignVertical="top"
            />
          ) : (
            <Text style={[styles.fieldValue, !catch_.notes && { color: TEXT_MUTED }]}>
              {catch_.notes || t('detail.noNotes')}
            </Text>
          )}
        </SectionCard>

        {/* Cancel / Delete */}
        {editing && (
          <TouchableOpacity style={styles.cancelBtn} onPress={handleEditToggle}>
            <Text style={styles.cancelBtnText}>{t('common.cancel')}</Text>
          </TouchableOpacity>
        )}

        {!editing && !confirmDelete && (
          <TouchableOpacity
            style={styles.shareBtn}
            onPress={() => setShowShareModal(true)}
            activeOpacity={0.85}
          >
            <Text style={styles.shareBtnText}>{t('share.button')}</Text>
          </TouchableOpacity>
        )}

        {!editing && !confirmDelete && !readOnly && (
          <TouchableOpacity
            style={styles.duplicateBtn}
            onPress={handleDuplicate}
            disabled={duplicating}
            activeOpacity={0.85}
          >
            {duplicating ? (
              <ActivityIndicator color={ACCENT} size="small" />
            ) : (
              <Text style={styles.duplicateBtnText}>{t('detail.duplicate')}</Text>
            )}
          </TouchableOpacity>
        )}

        {/* Une prise en attente peut être retirée de la file (saisie par erreur) */}
        {!editing && !confirmDelete && (!readOnly || isPending) && (
          <TouchableOpacity style={styles.deleteBtn} onPress={() => setConfirmDelete(true)}>
            <Text style={styles.deleteBtnText}>{t('detail.delete')}</Text>
          </TouchableOpacity>
        )}

        {!editing && confirmDelete && (
          <View style={styles.confirmDeleteCard}>
            <Text style={styles.confirmDeleteText}>{t('detail.confirmDelete')}</Text>
            <View style={styles.confirmDeleteRow}>
              <TouchableOpacity
                style={styles.confirmDeleteCancelBtn}
                onPress={() => setConfirmDelete(false)}
                disabled={deleting}
              >
                <Text style={styles.confirmDeleteCancelText}>{t('common.cancel')}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.confirmDeleteConfirmBtn}
                onPress={handleDelete}
                disabled={deleting}
              >
                {deleting ? (
                  <ActivityIndicator color="#fff" size="small" />
                ) : (
                  <Text style={styles.confirmDeleteConfirmText}>{t('detail.confirmYes')}</Text>
                )}
              </TouchableOpacity>
            </View>
          </View>
        )}
      </ScrollView>

      {/* Modal de partage de la prise */}
      <Modal
        visible={showShareModal}
        animationType="slide"
        statusBarTranslucent
        onRequestClose={() => setShowShareModal(false)}
      >
        <View style={styles.pickerContainer}>
          <View style={[styles.pickerHeader, { paddingTop: insets.top + 12 }]}>
            <TouchableOpacity onPress={() => setShowShareModal(false)}>
              <Text style={styles.backBtnText}>{t('detail.back')}</Text>
            </TouchableOpacity>
            <Text style={styles.pickerHeaderTitle}>{t('share.title')}</Text>
            <View style={{ width: 70 }} />
          </View>

          <ScrollView
            contentContainerStyle={[styles.shareModalContent, { paddingBottom: 24 + insets.bottom }]}
            showsVerticalScrollIndicator={false}
          >
            {/* Aperçu de la carte — capturé tel quel en image */}
            <View ref={shareCardRef} collapsable={false}>
              <ShareCatchCard
                catch_={catch_}
                photoUri={sharePhotoUri}
                includeCoords={shareIncludeCoords}
              />
            </View>

            {/* Option coordonnées GPS */}
            <View style={styles.shareCoordsRow}>
              <View style={{ flex: 1 }}>
                <Text style={styles.shareCoordsLabel}>{t('share.includeCoords')}</Text>
                <Text style={styles.shareCoordsHint}>{t('share.coordsHint')}</Text>
              </View>
              <Switch
                value={shareIncludeCoords}
                onValueChange={setShareIncludeCoords}
                trackColor={{ false: colors.surface2, true: colors.accentStrong }}
                thumbColor={shareIncludeCoords ? ACCENT : TEXT_MUTED}
              />
            </View>

            {/* Actions de partage */}
            {!isWeb && (
              <TouchableOpacity
                style={styles.shareActionPrimary}
                onPress={handleShareImage}
                disabled={sharingImage}
                activeOpacity={0.85}
              >
                {sharingImage ? (
                  <ActivityIndicator color="#fff" size="small" />
                ) : (
                  <Text style={styles.shareActionPrimaryText}>🖼 {t('share.image')}</Text>
                )}
              </TouchableOpacity>
            )}
            <TouchableOpacity
              style={styles.shareActionSecondary}
              onPress={handleShareText}
              activeOpacity={0.85}
            >
              <Text style={styles.shareActionSecondaryText}>💬 {t('share.text')}</Text>
            </TouchableOpacity>
          </ScrollView>
        </View>
      </Modal>

      {/* Modal sélection GPS — mobile uniquement */}
      <Modal visible={!isWeb && showLocationPicker} animationType="slide" statusBarTranslucent>
        <View style={styles.pickerContainer}>
          <View style={[styles.pickerHeader, { paddingTop: insets.top + 12 }]}>
            <TouchableOpacity onPress={() => setShowLocationPicker(false)}>
              <Text style={styles.backBtnText}>{t('detail.cancelBack')}</Text>
            </TouchableOpacity>
            <Text style={styles.pickerHeaderTitle}>{t('detail.choosePosition')}</Text>
            <View style={{ width: 70 }} />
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
            <TouchableOpacity
              style={styles.pickerConfirmBtn}
              onPress={() => {
                if (pickerCoord) {
                  setLatitude(pickerCoord.latitude);
                  setLongitude(pickerCoord.longitude);
                  refreshEditWeather(pickerCoord.latitude, pickerCoord.longitude);
                }
                setShowLocationPicker(false);
              }}
            >
              <Text style={styles.pickerConfirmBtnText}>{t('detail.confirmPosition')}</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </KeyboardAvoidingView>
  );
}

// ── Sub-components ────────────────────────────────────────────────────────────

function SectionCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <View style={styles.sectionCard}>
      <Text style={styles.sectionTitle}>{title}</Text>
      {children}
    </View>
  );
}

function InfoRow({ label, value, auto }: { label: string; value: string; auto?: boolean }) {
  return (
    <View style={styles.fieldRow}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <View style={styles.fieldValueRow}>
        {auto && <Text style={styles.autoBadge}>auto</Text>}
        <Text style={styles.fieldValue}>{value}</Text>
      </View>
    </View>
  );
}

function EditableRow({
  label,
  value,
  editing,
  onChangeText,
  placeholder,
  keyboardType,
}: {
  label: string;
  value: string;
  editing: boolean;
  onChangeText: (v: string) => void;
  placeholder?: string;
  keyboardType?: 'default' | 'decimal-pad';
}) {
  return (
    <View style={styles.fieldRow}>
      <Text style={styles.fieldLabel}>{label}</Text>
      {editing ? (
        <TextInput
          style={styles.inlineInput}
          value={value}
          onChangeText={onChangeText}
          placeholder={placeholder}
          placeholderTextColor={TEXT_MUTED}
          keyboardType={keyboardType ?? 'default'}
        />
      ) : (
        <Text style={styles.fieldValue}>{value}</Text>
      )}
    </View>
  );
}

// ── Styles ────────────────────────────────────────────────────────────────────

import { colors } from '@/lib/theme';

const BG = colors.bg;
const CARD_BG = colors.surface;
const ACCENT = colors.accent;
const TEXT_PRIMARY = colors.textPrimary;
const TEXT_MUTED = colors.textMuted;
const BORDER = colors.border;

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: BG,
  },
  loadingContainer: {
    flex: 1,
    backgroundColor: BG,
    alignItems: 'center',
    justifyContent: 'center',
  },

  // Header
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingTop: 0,
    paddingBottom: 14,
    backgroundColor: BG,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: BORDER,
  },
  backBtn: {
    paddingVertical: 7,
    paddingHorizontal: 14,
    borderRadius: 20,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: BORDER,
  },
  backBtnText: {
    color: ACCENT,
    fontSize: 14,
    fontWeight: '600',
  },
  offlineBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    backgroundColor: colors.warningSubtle,
    borderWidth: 1,
    borderColor: 'rgba(245, 166, 35, 0.35)',
  },
  offlineBadgeText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.warning,
  },
  editBtn: {
    paddingHorizontal: 18,
    paddingVertical: 8,
    borderRadius: 20,
    backgroundColor: colors.accentSubtle,
    borderWidth: 1,
    borderColor: ACCENT,
    minWidth: 95,
    alignItems: 'center',
  },
  saveBtn: {
    backgroundColor: ACCENT,
  },
  editBtnText: {
    color: ACCENT,
    fontSize: 14,
    fontWeight: '600',
  },

  scrollContent: {
    paddingHorizontal: 20,
    paddingTop: 20,
    gap: 16,
  },

  // Title row
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    marginBottom: 4,
  },
  emojiCircle: {
    width: 58,
    height: 58,
    borderRadius: 29,
    backgroundColor: colors.surface2,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: BORDER,
  },
  emojiText: {
    fontSize: 30,
  },
  speciesTitle: {
    fontSize: 26,
    fontWeight: '700',
    color: TEXT_PRIMARY,
    letterSpacing: -0.4,
  },
  speciesInput: {
    fontSize: 22,
    fontWeight: '700',
    color: TEXT_PRIMARY,
    borderBottomWidth: 1,
    borderBottomColor: ACCENT,
    paddingBottom: 2,
    marginBottom: 4,
  },
  dateSubtitle: {
    fontSize: 13,
    color: TEXT_MUTED,
    marginTop: 3,
    textTransform: 'capitalize',
  },

  // Section card
  sectionCard: {
    backgroundColor: CARD_BG,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: BORDER,
    paddingHorizontal: 16,
    paddingVertical: 6,
    gap: 2,
  },
  sectionTitle: {
    fontSize: 11,
    fontWeight: '700',
    color: ACCENT,
    textTransform: 'uppercase',
    letterSpacing: 1,
    paddingTop: 12,
    paddingBottom: 6,
  },

  // Field rows
  fieldRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    borderTopWidth: 1,
    borderTopColor: BORDER,
    gap: 8,
  },
  fieldLabel: {
    fontSize: 14,
    color: TEXT_MUTED,
    minWidth: 110,
  },
  fieldValueRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
  },
  fieldValue: {
    fontSize: 14,
    color: TEXT_PRIMARY,
    flex: 1,
  },
  autoBadge: {
    fontSize: 10,
    color: ACCENT,
    backgroundColor: colors.accentSubtle,
    borderWidth: 1,
    borderColor: colors.accentGlow,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 8,
    overflow: 'hidden',
    fontWeight: '700',
  },
  lurePickerBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: colors.surface2,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: BORDER,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  lurePickerBtnValue: {
    fontSize: 14,
    color: TEXT_PRIMARY,
    flex: 1,
  },
  lurePickerBtnPlaceholder: {
    fontSize: 14,
    color: TEXT_MUTED,
    flex: 1,
  },
  lurePickerBtnChevron: {
    fontSize: 16,
    color: ACCENT,
    marginLeft: 8,
  },

  // Inline input
  inlineInput: {
    flex: 1,
    textAlign: 'left',
    fontSize: 14,
    color: TEXT_PRIMARY,
    borderBottomWidth: 1,
    borderBottomColor: ACCENT,
    paddingBottom: 2,
  },

  // Size chips
  sizeChipsRow: {
    flexDirection: 'row',
    gap: 6,
    flexWrap: 'wrap',
    justifyContent: 'flex-start',
    flex: 1,
    marginLeft: 8,
  },
  sizeChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.2)',
    backgroundColor: 'rgba(255,255,255,0.04)',
  },
  sizeChipActive: {
    borderColor: ACCENT,
    backgroundColor: 'rgba(0,230,181,0.15)',
  },
  sizeChipText: {
    fontSize: 12,
    color: TEXT_MUTED,
    fontWeight: '500',
  },
  sizeChipTextActive: {
    color: ACCENT,
  },

  lakeNameTitle: {
    fontSize: 20,
    fontWeight: '700',
    color: TEXT_PRIMARY,
    paddingVertical: 10,
    borderTopWidth: 1,
    borderTopColor: BORDER,
  },
  lakeNameInput: {
    fontSize: 20,
    fontWeight: '700',
    color: TEXT_PRIMARY,
    paddingVertical: 10,
    borderTopWidth: 1,
    borderTopColor: BORDER,
    borderBottomWidth: 1,
    borderBottomColor: ACCENT,
  },

  // Notes input
  notesInput: {
    fontSize: 14,
    color: TEXT_PRIMARY,
    paddingTop: 4,
    paddingBottom: 8,
    minHeight: 80,
    lineHeight: 20,
  },

  // Buttons
  cancelBtn: {
    alignItems: 'center',
    paddingVertical: 14,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  cancelBtnText: {
    color: TEXT_MUTED,
    fontSize: 15,
    fontWeight: '500',
  },
  shareBtn: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 14,
    borderRadius: 16,
    backgroundColor: ACCENT,
  },
  shareBtnText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '700',
  },
  duplicateBtn: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 14,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: ACCENT,
    backgroundColor: colors.accentSubtle,
  },
  duplicateBtnText: {
    color: ACCENT,
    fontSize: 15,
    fontWeight: '600',
  },
  deleteBtn: {
    alignItems: 'center',
    paddingVertical: 14,
  },
  deleteBtnText: {
    color: colors.error,
    fontSize: 14,
    fontWeight: '500',
  },
  confirmDeleteCard: {
    backgroundColor: colors.errorSubtle,
    borderWidth: 1,
    borderColor: 'rgba(255,94,94,0.25)',
    borderRadius: 16,
    padding: 16,
    gap: 12,
  },
  confirmDeleteText: {
    color: colors.error,
    fontSize: 14,
    textAlign: 'center',
    fontWeight: '500',
  },
  confirmDeleteRow: {
    flexDirection: 'row',
    gap: 10,
  },
  confirmDeleteCancelBtn: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    alignItems: 'center',
  },
  confirmDeleteCancelText: {
    color: TEXT_MUTED,
    fontSize: 14,
    fontWeight: '500',
  },
  confirmDeleteConfirmBtn: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 12,
    backgroundColor: colors.error,
    alignItems: 'center',
  },
  confirmDeleteConfirmText: {
    color: '#fff',
    fontSize: 14,
    fontWeight: '700',
  },
  gpsPickerBtn: {
    flex: 1,
    marginLeft: 12,
    alignItems: 'flex-end',
    gap: 2,
  },
  gpsPickerBtnText: {
    fontSize: 12,
    color: TEXT_MUTED,
    textAlign: 'right',
  },
  gpsPickerBtnAction: {
    fontSize: 13,
    color: ACCENT,
    fontWeight: '600',
  },
  // Location picker modal
  pickerContainer: {
    flex: 1,
    backgroundColor: BG,
  },
  pickerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingTop: 0,
    paddingBottom: 14,
    borderBottomWidth: 1,
    borderBottomColor: BORDER,
  },
  pickerHeaderTitle: {
    fontSize: 17,
    fontWeight: '600',
    color: TEXT_PRIMARY,
  },
  pickerHint: {
    textAlign: 'center',
    fontSize: 13,
    color: TEXT_MUTED,
    paddingVertical: 10,
    paddingHorizontal: 20,
  },
  pickerFooter: {
    paddingHorizontal: 20,
    paddingTop: 14,
    borderTopWidth: 1,
    borderTopColor: BORDER,
    gap: 10,
  },
  pickerCoordsText: {
    fontSize: 13,
    color: TEXT_MUTED,
    textAlign: 'center',
  },
  pickerConfirmBtn: {
    backgroundColor: ACCENT,
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
  },
  pickerConfirmBtnText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '700',
  },
  // Carte dans la card Lieu (hauteur fixe, évite tous les problèmes de flex web)
  cardMap: {
    height: 280,
    borderRadius: 10,
    overflow: 'hidden',
    marginTop: 8,
    marginBottom: 4,
  },
  cardMapEditBtn: {
    position: 'absolute',
    bottom: 12,
    left: 12,
    zIndex: 501,
    backgroundColor: 'rgba(0,212,170,0.9)',
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  cardMapEditBtnText: {
    color: '#fff',
    fontSize: 12,
    fontWeight: '600',
  },

  // Modal de partage
  shareModalContent: {
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingTop: 20,
    gap: 16,
  },
  shareCoordsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    width: 320,
    backgroundColor: CARD_BG,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: BORDER,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  shareCoordsLabel: {
    fontSize: 14,
    fontWeight: '600',
    color: TEXT_PRIMARY,
  },
  shareCoordsHint: {
    fontSize: 12,
    color: TEXT_MUTED,
    marginTop: 2,
  },
  shareActionPrimary: {
    width: 320,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 14,
    borderRadius: 16,
    backgroundColor: ACCENT,
  },
  shareActionPrimaryText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '700',
  },
  shareActionSecondary: {
    width: 320,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 14,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: ACCENT,
    backgroundColor: colors.accentSubtle,
  },
  shareActionSecondaryText: {
    color: ACCENT,
    fontSize: 15,
    fontWeight: '600',
  },

  // Thumbnails médias
  mediaThumbnailRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingVertical: 10,
    borderTopWidth: 1,
    borderTopColor: BORDER,
  },
  mediaThumbnail: {
    width: 72,
    height: 72,
    borderRadius: 8,
    overflow: 'hidden',
    backgroundColor: colors.surface2,
  },
  mediaThumbnailImg: {
    width: '100%',
    height: '100%',
  },
  mediaThumbnailDelete: {
    position: 'absolute',
    top: 3,
    right: 3,
    width: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: 'rgba(0,0,0,0.6)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  mediaThumbnailDeleteText: {
    color: '#fff',
    fontSize: 10,
    fontWeight: '700',
  },
  mediaStateBadge: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingVertical: 2,
    backgroundColor: 'rgba(0,0,0,0.65)',
    alignItems: 'center',
  },
  mediaStateBadgeRefused: {
    backgroundColor: 'rgba(170, 30, 30, 0.85)',
  },
  mediaStateText: {
    color: '#fff',
    fontSize: 10,
    fontWeight: '600',
  },
  mediaAddBtn: {
    width: 72,
    height: 72,
    borderRadius: 8,
    backgroundColor: colors.surface2,
    borderWidth: 1,
    borderColor: BORDER,
    borderStyle: 'dashed',
    alignItems: 'center',
    justifyContent: 'center',
  },
  mediaAddIcon: {
    fontSize: 26,
  },
  videoOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.35)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  videoIcon: {
    color: '#fff',
    fontSize: 20,
  },

  // Section Lieu
  lieuContent: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },

  // Bloc date/heure — mode vue (read-only)
  dateTimeBlock: {
    marginTop: 10,
    paddingVertical: 10,
    paddingHorizontal: 14,
    borderRadius: 12,
    backgroundColor: CARD_BG,
    borderLeftWidth: 3,
    borderLeftColor: ACCENT,
    gap: 4,
  },
  dateTimeBlockRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  dateTimeBlockDate: {
    fontSize: 14,
    fontWeight: '700',
    color: TEXT_PRIMARY,
  },
  dateTimeBlockTime: {
    fontSize: 13,
    color: TEXT_MUTED,
  },

  // Bouton date/heure — mode édition
  dateTimeButton: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 10,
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
    color: ACCENT,
  },
  dateTimeBtnTime: {
    fontSize: 12,
    color: ACCENT,
    marginTop: 2,
    opacity: 0.8,
  },
  dateTimeBtnChevron: {
    fontSize: 20,
    color: ACCENT,
    marginLeft: 6,
    fontWeight: '300',
  },
});
