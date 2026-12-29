import * as ImagePicker from 'expo-image-picker';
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
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import LureSpecsView from '@/components/LureSpecsView';
import { useSettings } from '@/contexts/SettingsContext';
import { confirmAction, notify } from '@/lib/dialogs';
import { useActiveSpecies } from '@/lib/hooks/useActiveSpecies';
import { useSpeciesColors } from '@/lib/hooks/useSpeciesColors';
import { catalogPhotoUrl, lurePhotoUrl, searchCatalog } from '@/lib/lureCatalog';
import {
  cleanText,
  composeLureName,
  feetToMeters,
  formatLureSpecs,
  formatNumber,
  LURE_CATEGORIES,
  LURE_LIMITS,
  metersToFeet,
  normalizeLureText,
  parseDecimalInput,
  validateLureDraft,
  type CatalogLure,
  type LureDraft,
  type LurePrefill,
} from '@/lib/lureSpecs';
import type { UserLure } from '@/lib/lureStorage';
import { colors, radius, spacing, typography } from '@/lib/theme';

// ─── Formulaire de leurre ─────────────────────────────────────────────────────
// Un seul formulaire, quatre situations :
//   A. création                        → fiche complète, publiée au catalogue commun
//   B. leurre lié à une fiche que je gère (créateur / admin) → fiche + partie privée
//   C. leurre lié à la fiche d'un autre → fiche en lecture seule + partie privée
//   D. ancien leurre privé             → champs d'origine, avec l'option « Publier »
//   E. photo importée à vérifier (`review`) → comme A, pré-rempli par la proposition
//      de l'IA ; la photo est déjà envoyée, elle ne se change pas ici
// Si le catalogue n'est pas installé côté serveur (`catalogEnabled = false`), la
// création retombe sur l'ancien formulaire (leurre privé).

const SPECIES_WITHOUT_FISH = 'Site prometteur';
/**
 * Vérification de photos à la suite : après le passage à la photo suivante, les
 * boutons n'agissent pas tout de suite. Un appui en trop sur « Sauvegarder » (double
 * appui, serveur rapide) confirmerait sinon la photo suivante sans qu'elle ait été lue.
 */
const NEXT_PHOTO_SETTLE_MS = 700;
const LABEL_MAX = 120;
const NOTES_MAX = 1000;

/** Fond translucide de la couleur d'une espèce (couleurs au format #RRGGBB). */
const tint = (color: string): string =>
  /^#[0-9a-f]{6}$/i.test(color) ? `${color}22` : colors.surface2;

type FormState = {
  /** Nom dans ma boîte (texte enregistré dans les prises). */
  name: string;
  brand: string;
  model: string;
  size: string;
  color: string;
  category: string | null;
  /** Saisie en pieds. */
  depthMin: string;
  depthMax: string;
  /** Saisie en km/h. */
  speedMin: string;
  speedMax: string;
  species: string[];
  usageNotes: string;
  notes: string;
};

const EMPTY_FORM: FormState = {
  name: '',
  brand: '',
  model: '',
  size: '',
  color: '',
  category: null,
  depthMin: '',
  depthMax: '',
  speedMin: '',
  speedMax: '',
  species: [],
  usageNotes: '',
  notes: '',
};

/** Création à partir d'une photo importée (brouillon) — voir app/lure-import.tsx. */
export type LureFormReview = {
  /** Identifiant de la photo : quand il change, le formulaire repart de zéro. */
  key: string;
  /** Photo du brouillon, déjà dans le bucket : affichée, non modifiable. */
  photoUrl: string;
  /** Valeurs proposées (par l'IA), ou null s'il n'y en a pas. */
  prefill: LurePrefill | null;
  /** Message en tête du formulaire (d'où viennent les valeurs, quoi vérifier). */
  notice?: string | null;
  /** Mes leurres privés auxquels ce leurre peut être associé — leur nom est conservé. */
  linkCandidates?: UserLure[];
  /** Écarter cette photo. Le formulaire reste verrouillé tant que la promesse n'est pas résolue. */
  onReject?: () => Promise<void> | void;
};

type Props = {
  visible: boolean;
  /** Leurre à modifier. Absent = création. */
  lure?: UserLure;
  /** L'utilisateur peut modifier la fiche du catalogue liée (créateur ou administrateur). */
  canEditCatalog?: boolean;
  /** false = catalogue non installé côté serveur → ancien formulaire (leurre privé). */
  catalogEnabled?: boolean;
  /**
   * Création sans réseau : le leurre sera gardé sur l'appareil et envoyé plus tard.
   * Le formulaire se limite alors à ce qui peut être enregistré (pas de fiche du
   * catalogue, pas de photo) et le dit.
   */
  offline?: boolean;
  /** Ouvre un leurre privé directement en mode « Publier ». */
  startPublishing?: boolean;
  /** Création : texte proposé comme modèle (ex. ce qui vient d'être cherché). */
  initialModel?: string;
  /** Création à partir d'une photo importée : valeurs proposées, photo déjà envoyée. */
  review?: LureFormReview;
  /**
   * Enregistre. Retourner `false` garde le formulaire ouvert (ex. refus du
   * serveur) pour que la saisie ne soit pas perdue.
   * `linkLureId` (vérification d'une photo) : leurre privé à associer à la fiche.
   */
  onSave: (
    draft: LureDraft,
    options: { publish: boolean; linkLureId?: string | null },
  ) => Promise<boolean> | boolean;
  /** Création : l'utilisateur choisit une fiche existante au lieu d'en créer une. */
  onUseExisting?: (catalogLure: CatalogLure) => Promise<boolean> | boolean;
  onDelete?: () => void;
  onClose: () => void;
};

function buildInitialForm(
  lure: UserLure | undefined,
  initialModel: string | undefined,
  prefill?: LurePrefill | null,
): FormState {
  const feet = (m: number | null | undefined) => (m != null ? formatNumber(metersToFeet(m)) : '');
  const plain = (v: number | null | undefined) => (v != null ? formatNumber(v) : '');
  if (!lure && prefill) {
    return {
      ...EMPTY_FORM,
      // Le nom dans ma boîte suit la fiche tant qu'il n'est pas retouché.
      name: composeLureName(prefill.brand, prefill.model, prefill.size, prefill.color),
      brand: prefill.brand,
      model: prefill.model,
      size: prefill.size,
      color: prefill.color,
      category: prefill.category,
      depthMin: feet(prefill.depthMinM),
      depthMax: feet(prefill.depthMaxM),
      speedMin: plain(prefill.speedMinKmh),
      speedMax: plain(prefill.speedMaxKmh),
      species: prefill.targetSpecies,
      usageNotes: prefill.usageNotes,
    };
  }
  if (!lure) return { ...EMPTY_FORM, model: initialModel ?? '' };
  const c = lure.catalog ?? null;
  return {
    name: lure.name,
    brand: c?.brand ?? '',
    // Leurre privé : son nom actuel sert de point de départ pour le modèle.
    model: c?.model ?? (lure.catalog_lure_id ? '' : lure.name),
    size: c?.size_label ?? lure.size ?? '',
    color: c?.color_name ?? lure.color ?? '',
    category: c?.category ?? null,
    depthMin: feet(c?.depth_min_m),
    depthMax: feet(c?.depth_max_m),
    speedMin: plain(c?.speed_min_kmh),
    speedMax: plain(c?.speed_max_kmh),
    species: c?.target_species ?? [],
    usageNotes: c?.usage_notes ?? '',
    notes: lure.notes ?? '',
  };
}

export default function LureFormModal({
  visible,
  lure,
  canEditCatalog = false,
  catalogEnabled: catalogEnabledProp = true,
  offline = false,
  startPublishing = false,
  initialModel,
  review,
  onSave,
  onUseExisting,
  onDelete,
  onClose,
}: Props) {
  const insets = useSafeAreaInsets();
  const { t } = useSettings();
  const { activeSpecies } = useActiveSpecies();
  const { getColor } = useSpeciesColors();

  const isCreate = !lure;
  // Sans réseau, une fiche du catalogue ne peut pas être publiée : formulaire simple.
  const catalogEnabled = catalogEnabledProp && !(offline && isCreate);
  const isLinked = !!lure?.catalog_lure_id;
  const isPrivateEdit = !!lure && !isLinked;
  const linkedCatalog = isLinked ? (lure?.catalog ?? null) : null;

  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  /** undefined = photo inchangée · null = retirée · texte = nouvelle photo locale. */
  const [photoUri, setPhotoUri] = useState<string | null | undefined>(undefined);
  const [nameTouched, setNameTouched] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [similar, setSimilar] = useState<CatalogLure[]>([]);
  /** Vérification d'une photo : leurre privé de ma boîte à associer (null = aucun). */
  const [linkLureId, setLinkLureId] = useState<string | null>(null);
  /** Ce pour quoi les champs AFFICHÉS ont été chargés (null = rien encore). */
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  /** Photo suivante tout juste affichée : les boutons n'agissent pas encore. */
  const [settling, setSettling] = useState(false);
  const settlingRef = useRef(false);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const initialForm = useRef<FormState>(EMPTY_FORM);
  /** Ce pour quoi le formulaire est ouvert (null = fermé) : il se réinitialise quand cela change. */
  const openedFor = useRef<string | null>(null);
  /** Le formulaire a-t-il été rempli par une proposition (photo à vérifier) ? */
  const prefillApplied = useRef(false);
  const formRef = useRef<FormState>(EMPTY_FORM);
  formRef.current = form;
  const scrollRef = useRef<ScrollView>(null);
  // Un seul enregistrement à la fois : deux appuis rapprochés passent tous deux
  // avant que l'état `saving` ne soit rendu — une référence, elle, est immédiate.
  const savingRef = useRef(false);
  const similarTicket = useRef(0);

  // (Ré)initialise le formulaire à l'OUVERTURE seulement (ou quand on passe à une
  // autre photo à vérifier) : la liste des leurres et la proposition de l'IA
  // peuvent être rafraîchies en arrière-plan sans effacer ce qui est en cours de saisie.
  const reviewKey = review?.key ?? null;
  const target = visible ? (reviewKey ?? 'form') : null;
  // Entre le moment où une autre photo est confiée au formulaire et celui où ses
  // champs sont chargés (un rendu plus tard), les champs affichés sont encore ceux de
  // la photo précédente : rien ne doit pouvoir être enregistré pendant ce rendu-là.
  const ready = target !== null && loadedFor === target;
  useEffect(() => {
    if (target !== null && target !== openedFor.current) {
      const switched = openedFor.current !== null; // d'une photo à la suivante, sans fermeture
      const init = buildInitialForm(lure, initialModel, review?.prefill);
      initialForm.current = init;
      setForm(init);
      setPhotoUri(undefined);
      setNameTouched(!!lure);
      setPublishing(!!lure && !lure.catalog_lure_id && startPublishing && catalogEnabled);
      setSaving(false);
      savingRef.current = false;
      setSimilar([]);
      setLinkLureId(null);
      prefillApplied.current = !lure && !!review?.prefill;
      // Photo suivante : on repart du haut (la photo, puis la proposition).
      scrollRef.current?.scrollTo({ y: 0, animated: false });

      if (settleTimer.current) clearTimeout(settleTimer.current);
      settleTimer.current = null;
      settlingRef.current = switched;
      setSettling(switched);
      if (switched) {
        settleTimer.current = setTimeout(() => {
          settleTimer.current = null;
          settlingRef.current = false;
          setSettling(false);
        }, NEXT_PHOTO_SETTLE_MS);
      }
    }
    openedFor.current = target;
    setLoadedFor(target);
    // `review.prefill` est lu à l'ouverture ; il n'est volontairement pas une dépendance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, reviewKey, lure, initialModel, startPublishing, catalogEnabled]);

  useEffect(
    () => () => {
      if (settleTimer.current) clearTimeout(settleTimer.current);
    },
    [],
  );

  /** Vrai si un appui doit être ignoré : enregistrement en cours, champs pas encore ceux de cette photo, ou photo tout juste affichée. */
  const locked = () => saving || savingRef.current || !ready || settlingRef.current;

  // Photo ouverte AVANT la fin de son analyse : la proposition qui arrive remplit le
  // formulaire seulement si rien n'y a encore été saisi.
  const hasPrefill = !!review?.prefill;
  useEffect(() => {
    if (!visible || !hasPrefill || lure || prefillApplied.current) return;
    const untouched = JSON.stringify(formRef.current) === JSON.stringify(initialForm.current);
    prefillApplied.current = true;
    if (!untouched) return;
    const init = buildInitialForm(undefined, undefined, review?.prefill);
    initialForm.current = init;
    setForm(init);
    setNameTouched(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, hasPrefill, reviewKey]);

  /** La partie « fiche du catalogue » est-elle saisie dans ce formulaire ? */
  const showCatalogFields =
    (isCreate && catalogEnabled) ||
    (isLinked && canEditCatalog && !!linkedCatalog) ||
    (isPrivateEdit && publishing);
  /** Fiche d'un autre utilisateur : affichée, non modifiable. */
  const showReadOnlyCatalog = isLinked && !showCatalogFields && !!linkedCatalog;
  const autoName = isCreate && showCatalogFields && !nameTouched;

  const catalogName = composeLureName(form.brand, form.model, form.size, form.color);

  // ── Photo ─────────────────────────────────────────────────────────────────
  const storedPhotoUrl = review ? review.photoUrl : lurePhotoUrl(lure);
  const shownPhotoUri = photoUri === undefined ? storedPhotoUrl : photoUri;
  const linkCandidates = review?.linkCandidates ?? [];
  const linkedLure = linkLureId ? (linkCandidates.find((l) => l.id === linkLureId) ?? null) : null;
  // Fiche d'un autre : sa photo de référence ne se retire pas, seule la mienne.
  const canRemovePhoto =
    typeof photoUri === 'string' ||
    (photoUri === undefined && (showReadOnlyCatalog ? !!lure?.photo_url : !!storedPhotoUrl));

  const pickPhoto = async (useCamera: boolean) => {
    const options: ImagePicker.ImagePickerOptions = {
      mediaTypes: ['images'],
      allowsEditing: true,
      aspect: [1, 1],
      quality: 0.6,
    };
    try {
      let result: ImagePicker.ImagePickerResult;
      if (useCamera) {
        const { status } = await ImagePicker.requestCameraPermissionsAsync();
        if (status !== 'granted') {
          notify(t('detail.permDenied'), t('detail.cameraPerm'));
          return;
        }
        result = await ImagePicker.launchCameraAsync(options);
      } else {
        result = await ImagePicker.launchImageLibraryAsync(options);
      }
      if (!result.canceled && result.assets[0]) setPhotoUri(result.assets[0].uri);
    } catch (e) {
      console.warn('[LureForm] photo:', e);
      notify(t('common.error'), t('lureForm.photoError'));
    }
  };

  const choosePhotoSource = () => {
    if (Platform.OS === 'web') {
      void pickPhoto(false);
      return;
    }
    Alert.alert(t('lureForm.photoTitle'), t('detail.chooseSource'), [
      { text: t('detail.takePhoto'), onPress: () => void pickPhoto(true) },
      { text: t('detail.fromLibrary'), onPress: () => void pickPhoto(false) },
      { text: t('common.cancel'), style: 'cancel' },
    ]);
  };

  // ── Champs ────────────────────────────────────────────────────────────────
  const setField = (patch: Partial<FormState>) => setForm((prev) => ({ ...prev, ...patch }));

  /** Marque / modèle / grosseur / couleur : le nom proposé suit tant qu'il n'a pas été retouché. */
  const setIdentity = (patch: Partial<Pick<FormState, 'brand' | 'model' | 'size' | 'color'>>) =>
    setForm((prev) => {
      const next = { ...prev, ...patch };
      if (autoName) next.name = composeLureName(next.brand, next.model, next.size, next.color);
      return next;
    });

  const toggleSpecies = (name: string) =>
    setForm((prev) => {
      if (prev.species.includes(name)) return { ...prev, species: prev.species.filter((s) => s !== name) };
      if (prev.species.length >= LURE_LIMITS.maxSpecies) return prev;
      return { ...prev, species: [...prev.species, name] };
    });

  const speciesChoices = useMemo(() => {
    const base = activeSpecies.filter((s) => s !== SPECIES_WITHOUT_FISH);
    const extra = form.species.filter((s) => !base.includes(s));
    return [...base, ...extra];
  }, [activeSpecies, form.species]);

  // ── « Déjà au catalogue ? » — fiches ressemblantes pendant la création ─────
  const similarQuery = `${form.brand} ${form.model}`;
  const wantSimilar =
    visible && isCreate && showCatalogFields && normalizeLureText(form.model).length >= 2;

  useEffect(() => {
    const ticket = ++similarTicket.current;
    if (!wantSimilar) {
      setSimilar([]);
      return;
    }
    const timer = setTimeout(async () => {
      const result = await searchCatalog({ query: similarQuery, limit: 4 });
      if (ticket !== similarTicket.current) return; // une saisie plus récente a pris le relais
      setSimilar(result.ok ? result.lures : []);
    }, 600);
    return () => clearTimeout(timer);
  }, [wantSimilar, similarQuery]);

  const handleUseExisting = async (catalogLure: CatalogLure) => {
    if (!onUseExisting || locked()) return;
    const confirmed = await confirmAction({
      title: t('lureForm.useExistingTitle'),
      message: t('lureForm.useExistingBody', { name: catalogLure.display_name }),
      confirmLabel: t('lureForm.useExistingConfirm'),
      cancelLabel: t('common.cancel'),
    });
    if (!confirmed || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      await onUseExisting(catalogLure);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  // ── Enregistrer ───────────────────────────────────────────────────────────
  const buildDraft = (): LureDraft => {
    const init = initialForm.current;
    const original = linkedCatalog;
    // Champ numérique laissé tel quel → on garde la valeur exacte d'origine
    // (évite qu'un aller-retour pieds ↔ mètres ne modifie la fiche sans raison).
    const numberField = (
      text: string,
      initialText: string,
      originalValue: number | null | undefined,
      convert: (v: number) => number,
    ): number | null => {
      if (original && text.trim() === initialText.trim()) return originalValue ?? null;
      const parsed = parseDecimalInput(text);
      return parsed == null ? null : convert(parsed);
    };
    const same = (v: number) => v;

    return {
      name: cleanText(form.name) || (showCatalogFields ? catalogName : ''),
      // Sans partie « fiche », marque et modèle ne s'appliquent pas (leurre privé).
      brand: showCatalogFields ? form.brand : null,
      model: showCatalogFields ? form.model : null,
      size: form.size,
      color: form.color,
      category: form.category,
      depthMinM: numberField(form.depthMin, init.depthMin, original?.depth_min_m, feetToMeters),
      depthMaxM: numberField(form.depthMax, init.depthMax, original?.depth_max_m, feetToMeters),
      speedMinKmh: numberField(form.speedMin, init.speedMin, original?.speed_min_kmh, same),
      speedMaxKmh: numberField(form.speedMax, init.speedMax, original?.speed_max_kmh, same),
      targetSpecies: form.species,
      usageNotes: form.usageNotes,
      notes: form.notes,
      // Photo à vérifier : elle est déjà sur le serveur, rien à envoyer d'ici.
      localPhotoUri: review ? undefined : photoUri,
    };
  };

  const handleSave = async () => {
    if (locked()) return;
    const draft = buildDraft();
    const problem = validateLureDraft(draft, showCatalogFields);
    if (problem) {
      const maxDepthFt = formatNumber(Math.floor(metersToFeet(LURE_LIMITS.maxDepthM)));
      switch (problem) {
        case 'name_required':
          notify(t('lureForm.nameRequired'), t('lureForm.nameRequiredBody'));
          break;
        case 'model_required':
          notify(t('lureForm.modelRequired'), t('lureForm.modelRequiredBody'));
          break;
        case 'depth_range':
          notify(t('lureForm.rangeTitle'), t('lureForm.depthRangeBody'));
          break;
        case 'depth_limit':
          notify(t('lureForm.rangeTitle'), t('lureForm.depthLimitBody', { max: maxDepthFt, unit: t('unit.ft') }));
          break;
        case 'speed_range':
          notify(t('lureForm.rangeTitle'), t('lureForm.speedRangeBody'));
          break;
        case 'speed_limit':
          notify(
            t('lureForm.rangeTitle'),
            t('lureForm.speedLimitBody', { max: LURE_LIMITS.maxSpeedKmh, unit: t('unit.kmh') }),
          );
          break;
      }
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      await onSave(draft, { publish: isPrivateEdit && publishing, linkLureId: review ? linkLureId : undefined });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!onDelete || saving) return;
    const confirmed = await confirmAction({
      title: isLinked ? t('lureForm.removeFromBox') : t('lureForm.delete'),
      message: isLinked
        ? t('lureForm.removeConfirm', { name: lure?.name ?? '' })
        : t('lureForm.deleteConfirm', { name: lure?.name ?? '' }),
      confirmLabel: isLinked ? t('lureForm.removeConfirmButton') : t('common.delete'),
      cancelLabel: t('common.cancel'),
      destructive: true,
    });
    if (confirmed) onDelete();
  };

  const handleReject = async () => {
    const reject = review?.onReject;
    if (!reject || locked()) return;
    const confirmed = await confirmAction({
      title: t('lureForm.rejectTitle'),
      message: t('lureForm.rejectBody'),
      confirmLabel: t('lureForm.rejectConfirm'),
      cancelLabel: t('common.cancel'),
      destructive: true,
    });
    if (!confirmed || savingRef.current) return;
    // Verrouillé pendant l'appel (il peut durer avec un signal faible) : ni « Annuler »,
    // ni « Sauvegarder », ni un second rejet ne partent entre-temps.
    savingRef.current = true;
    setSaving(true);
    try {
      await reject();
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleClose = () => {
    if (!saving) onClose();
  };

  // ── Rendu ─────────────────────────────────────────────────────────────────
  const hitSlop = { top: 8, bottom: 8, left: 8, right: 8 };

  const rangeInputs = (
    minValue: string,
    maxValue: string,
    onMin: (v: string) => void,
    onMax: (v: string) => void,
  ) => (
    <View style={styles.rangeRow}>
      <TextInput
        style={[styles.input, styles.rangeInput]}
        placeholder={t('lureForm.min')}
        placeholderTextColor={colors.textMuted}
        value={minValue}
        onChangeText={onMin}
        keyboardType="decimal-pad"
        maxLength={6}
      />
      <Text style={styles.rangeDash}>–</Text>
      <TextInput
        style={[styles.input, styles.rangeInput]}
        placeholder={t('lureForm.max')}
        placeholderTextColor={colors.textMuted}
        value={maxValue}
        onChangeText={onMax}
        keyboardType="decimal-pad"
        maxLength={6}
      />
    </View>
  );

  const photoBlock = (
    <View style={styles.fieldGroup}>
      <Text style={styles.fieldLabel}>{t('lureForm.photo')}</Text>
      {shownPhotoUri ? (
        <View style={styles.photoRow}>
          <Image
            source={{ uri: shownPhotoUri }}
            style={review ? styles.photoReview : styles.photoPreview}
            resizeMode={review ? 'contain' : 'cover'}
          />
          {!review && (
          <View style={styles.photoActions}>
            <TouchableOpacity style={styles.photoActionBtn} onPress={choosePhotoSource} activeOpacity={0.8}>
              <Text style={styles.photoActionText}>{t('lureForm.change')}</Text>
            </TouchableOpacity>
            {canRemovePhoto && (
              <TouchableOpacity
                style={styles.photoActionBtn}
                onPress={() => setPhotoUri(null)}
                activeOpacity={0.8}
              >
                <Text style={[styles.photoActionText, styles.photoRemoveText]}>
                  {t('lureForm.removePhoto')}
                </Text>
              </TouchableOpacity>
            )}
          </View>
          )}
        </View>
      ) : (
        <TouchableOpacity style={styles.photoAddBtn} onPress={choosePhotoSource} activeOpacity={0.8}>
          <Text style={styles.photoAddIcon}>📷</Text>
          <Text style={styles.photoAddText}>{t('lureForm.addPhoto')}</Text>
        </TouchableOpacity>
      )}
    </View>
  );

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={handleClose}
    >
      <KeyboardAvoidingView
        style={styles.container}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        {/* En-tête */}
        <View style={[styles.header, { paddingTop: insets.top + spacing.md }]}>
          <TouchableOpacity onPress={handleClose} hitSlop={hitSlop} disabled={saving}>
            <Text style={styles.cancelText}>{t('common.cancel')}</Text>
          </TouchableOpacity>
          <Text style={styles.headerTitle}>
            {review ? t('lureForm.titleReview') : isCreate ? t('lureForm.titleNew') : t('lureForm.titleEdit')}
          </Text>
          <TouchableOpacity onPress={handleSave} hitSlop={hitSlop} disabled={saving || !ready || settling}>
            {saving ? (
              <ActivityIndicator color={colors.accent} />
            ) : (
              <Text style={[styles.saveText, (!ready || settling) && styles.saveTextWaiting]}>{t('detail.save')}</Text>
            )}
          </TouchableOpacity>
        </View>

        <ScrollView
          ref={scrollRef}
          contentContainerStyle={[styles.scrollContent, { paddingBottom: spacing.xl + insets.bottom }]}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {/* Photo à vérifier : la photo d'abord (c'est elle qu'on compare aux valeurs), puis leur origine */}
          {!!review && photoBlock}
          {!!review?.notice && (
            <View style={[styles.notice, styles.noticeReview]}>
              <Text style={styles.noticeText}>{review.notice}</Text>
            </View>
          )}

          {/* Avis : ce qui est partagé (photo à vérifier : dit une fois, sur l'écran d'import) */}
          {showCatalogFields && !review && (
            <View style={styles.notice}>
              <Text style={styles.noticeText}>
                {isLinked ? t('lureForm.sharedEditNotice') : t('lureForm.sharedNotice')}
              </Text>
            </View>
          )}

          {/* Création sans réseau : ce qui sera enregistré, et ce qui attendra */}
          {offline && isCreate && (
            <View style={styles.notice}>
              <Text style={styles.noticeText}>{t('lureForm.offlineHint')}</Text>
            </View>
          )}

          {/* Photo (pas en création sans réseau : elle ne pourrait pas être envoyée) */}
          {!review && !(offline && isCreate) && photoBlock}

          {/* C. Fiche d'un autre utilisateur — lecture seule */}
          {showReadOnlyCatalog && linkedCatalog && (
            <View style={styles.readOnlyCard}>
              <Text style={styles.readOnlyTitle}>{linkedCatalog.display_name}</Text>
              <LureSpecsView catalog={linkedCatalog} />
              <Text style={styles.hint}>{t('lureForm.readOnlyNotice')}</Text>
            </View>
          )}

          {/* A / B / D+publier — identification de la fiche */}
          {showCatalogFields && (
            <>
              <Text style={styles.sectionTitle}>{t('lureForm.sectionIdentity')}</Text>

              <View style={styles.fieldGroup}>
                <Text style={styles.fieldLabel}>{t('lureForm.brand')}</Text>
                <TextInput
                  style={styles.input}
                  placeholder={t('lureForm.brandPlaceholder')}
                  placeholderTextColor={colors.textMuted}
                  value={form.brand}
                  onChangeText={(v) => setIdentity({ brand: v })}
                  maxLength={LURE_LIMITS.brand}
                  returnKeyType="next"
                />
              </View>

              <View style={styles.fieldGroup}>
                <Text style={styles.fieldLabel}>{t('lureForm.model')}</Text>
                <TextInput
                  style={styles.input}
                  placeholder={t('lureForm.modelPlaceholder')}
                  placeholderTextColor={colors.textMuted}
                  value={form.model}
                  onChangeText={(v) => setIdentity({ model: v })}
                  maxLength={LURE_LIMITS.model}
                  returnKeyType="next"
                />
              </View>

              <View style={styles.twoColumns}>
                <View style={[styles.fieldGroup, styles.column]}>
                  <Text style={styles.fieldLabel}>{t('lureForm.size')}</Text>
                  <TextInput
                    style={styles.input}
                    placeholder={t('lureForm.sizePlaceholder')}
                    placeholderTextColor={colors.textMuted}
                    value={form.size}
                    onChangeText={(v) => setIdentity({ size: v })}
                    maxLength={LURE_LIMITS.size}
                    returnKeyType="next"
                  />
                </View>
                <View style={[styles.fieldGroup, styles.column]}>
                  <Text style={styles.fieldLabel}>{t('lureForm.color')}</Text>
                  <TextInput
                    style={styles.input}
                    placeholder={t('lureForm.colorPlaceholder')}
                    placeholderTextColor={colors.textMuted}
                    value={form.color}
                    onChangeText={(v) => setIdentity({ color: v })}
                    maxLength={LURE_LIMITS.color}
                    returnKeyType="next"
                  />
                </View>
              </View>

              {catalogName !== '' && (
                <Text style={styles.hint}>
                  {t('lureForm.catalogName')} : <Text style={styles.hintStrong}>{catalogName}</Text>
                </Text>
              )}

              {similar.length > 0 && (
                <View style={styles.similarBox}>
                  <Text style={styles.similarTitle}>{t('lureForm.similarTitle')}</Text>
                  <Text style={styles.hint}>{t('lureForm.similarHint')}</Text>
                  {similar.map((item) => {
                    const photo = catalogPhotoUrl(item);
                    const specs = formatLureSpecs(item, t);
                    return (
                      <TouchableOpacity
                        key={item.id}
                        style={styles.similarRow}
                        onPress={() => void handleUseExisting(item)}
                        activeOpacity={0.8}
                        disabled={!onUseExisting}
                      >
                        {photo ? (
                          <Image source={{ uri: photo }} style={styles.similarPhoto} resizeMode="cover" />
                        ) : (
                          <View style={[styles.similarPhoto, styles.similarPhotoEmpty]}>
                            <Text style={styles.similarPhotoIcon}>🪝</Text>
                          </View>
                        )}
                        <View style={styles.similarInfo}>
                          <Text style={styles.similarName} numberOfLines={1}>{item.display_name}</Text>
                          {!!(specs ?? item.category) && (
                            <Text style={styles.similarSpecs} numberOfLines={1}>{specs ?? item.category}</Text>
                          )}
                        </View>
                        <Text style={styles.similarAdd}>＋</Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              )}

              {/* Caractéristiques */}
              <Text style={styles.sectionTitle}>{t('lureForm.sectionSpecs')}</Text>

              <View style={styles.fieldGroup}>
                <Text style={styles.fieldLabel}>{t('lureForm.category')}</Text>
                <View style={styles.chips}>
                  {LURE_CATEGORIES.map((category) => {
                    const selected = form.category === category;
                    return (
                      <TouchableOpacity
                        key={category}
                        style={[styles.chip, selected && styles.chipSelected]}
                        onPress={() => setField({ category: selected ? null : category })}
                        activeOpacity={0.8}
                      >
                        <Text style={[styles.chipText, selected && styles.chipTextSelected]}>{category}</Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              </View>

              <View style={styles.twoColumns}>
                <View style={[styles.fieldGroup, styles.column]}>
                  <Text style={styles.fieldLabel}>{t('lureForm.depth', { unit: t('unit.ft') })}</Text>
                  {rangeInputs(
                    form.depthMin,
                    form.depthMax,
                    (v) => setField({ depthMin: v }),
                    (v) => setField({ depthMax: v }),
                  )}
                </View>
                <View style={[styles.fieldGroup, styles.column]}>
                  <Text style={styles.fieldLabel}>{t('lureForm.speed', { unit: t('unit.kmh') })}</Text>
                  {rangeInputs(
                    form.speedMin,
                    form.speedMax,
                    (v) => setField({ speedMin: v }),
                    (v) => setField({ speedMax: v }),
                  )}
                </View>
              </View>
              <Text style={styles.hint}>{t('lureForm.specsHint')}</Text>

              <View style={styles.fieldGroup}>
                <Text style={styles.fieldLabel}>{t('lureForm.species')}</Text>
                <View style={styles.chips}>
                  {speciesChoices.map((name) => {
                    const selected = form.species.includes(name);
                    const color = getColor(name);
                    return (
                      <TouchableOpacity
                        key={name}
                        style={[styles.chip, selected && { borderColor: color, backgroundColor: tint(color) }]}
                        onPress={() => toggleSpecies(name)}
                        activeOpacity={0.8}
                      >
                        <View style={[styles.chipDot, { backgroundColor: color }]} />
                        <Text style={[styles.chipText, selected && styles.chipTextStrong]}>{name}</Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              </View>

              <View style={styles.fieldGroup}>
                <Text style={styles.fieldLabel}>{t('lureForm.usageNotes')}</Text>
                <TextInput
                  style={[styles.input, styles.notesInput]}
                  placeholder={t('lureForm.usageNotesPlaceholder')}
                  placeholderTextColor={colors.textMuted}
                  value={form.usageNotes}
                  onChangeText={(v) => setField({ usageNotes: v })}
                  maxLength={LURE_LIMITS.usageNotes}
                  multiline
                  numberOfLines={3}
                  textAlignVertical="top"
                />
              </View>

              <Text style={styles.sectionTitle}>{t('lureForm.sectionMine')}</Text>
            </>
          )}

          {/* E. Photo à vérifier : associer à un leurre que j'ai déjà (son nom est conservé) */}
          {!!review && linkCandidates.length > 0 && (
            <View style={styles.fieldGroup}>
              <Text style={styles.fieldLabel}>{t('lureForm.linkLabel')}</Text>
              <View style={styles.chips}>
                {linkCandidates.map((candidate) => {
                  const selected = candidate.id === linkLureId;
                  return (
                    <TouchableOpacity
                      key={candidate.id}
                      style={[styles.chip, selected && styles.chipSelected]}
                      onPress={() => setLinkLureId(selected ? null : candidate.id)}
                      activeOpacity={0.8}
                    >
                      <Text style={[styles.chipText, selected && styles.chipTextSelected]} numberOfLines={1}>
                        {candidate.name}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
              <Text style={styles.hint}>
                {linkedLure ? t('lureForm.linkChosen', { name: linkedLure.name }) : t('lureForm.linkHint')}
              </Text>
            </View>
          )}

          {/* Nom dans ma boîte (pas quand un leurre existant est associé : il garde le sien) */}
          {!linkedLure && (
          <View style={styles.fieldGroup}>
            <Text style={styles.fieldLabel}>
              {showCatalogFields || isLinked ? t('lureForm.label') : t('lureForm.name')}
            </Text>
            <TextInput
              style={styles.input}
              placeholder={showCatalogFields ? catalogName || t('lureForm.namePlaceholder') : t('lureForm.namePlaceholder')}
              placeholderTextColor={colors.textMuted}
              value={form.name}
              onChangeText={(v) => {
                setNameTouched(true);
                setField({ name: v });
              }}
              maxLength={LABEL_MAX}
              returnKeyType="next"
            />
            {(showCatalogFields || isLinked) && <Text style={styles.hint}>{t('lureForm.labelHint')}</Text>}
          </View>
          )}

          {/* D. Leurre privé : grosseur et couleur d'origine */}
          {!showCatalogFields && !isLinked && (
            <>
              <View style={styles.fieldGroup}>
                <Text style={styles.fieldLabel}>{t('lureForm.size')}</Text>
                <TextInput
                  style={styles.input}
                  placeholder={t('lureForm.sizePlaceholder')}
                  placeholderTextColor={colors.textMuted}
                  value={form.size}
                  onChangeText={(v) => setField({ size: v })}
                  maxLength={LURE_LIMITS.size}
                  returnKeyType="next"
                />
              </View>
              <View style={styles.fieldGroup}>
                <Text style={styles.fieldLabel}>{t('lureForm.color')}</Text>
                <TextInput
                  style={styles.input}
                  placeholder={t('lureForm.colorPlaceholder')}
                  placeholderTextColor={colors.textMuted}
                  value={form.color}
                  onChangeText={(v) => setField({ color: v })}
                  maxLength={LURE_LIMITS.color}
                  returnKeyType="next"
                />
              </View>
            </>
          )}

          {/* Notes personnelles (toujours privées) */}
          <View style={styles.fieldGroup}>
            <Text style={styles.fieldLabel}>
              {showCatalogFields || isLinked ? t('lureForm.myNotes') : t('lureForm.other')}
            </Text>
            <TextInput
              style={[styles.input, styles.notesInput]}
              placeholder={t('lureForm.notesPlaceholder')}
              placeholderTextColor={colors.textMuted}
              value={form.notes}
              onChangeText={(v) => setField({ notes: v })}
              maxLength={NOTES_MAX}
              multiline
              numberOfLines={3}
              textAlignVertical="top"
            />
          </View>

          {/* D. Option « Publier dans le catalogue commun » */}
          {isPrivateEdit && catalogEnabled && (
            <View style={styles.publishRow}>
              <View style={styles.publishInfo}>
                <Text style={styles.publishTitle}>{t('lureForm.publishSwitch')}</Text>
                <Text style={styles.hint}>{t('lureForm.publishHint')}</Text>
              </View>
              <Switch
                value={publishing}
                onValueChange={setPublishing}
                trackColor={{ false: colors.surface2, true: colors.accentStrong }}
                thumbColor={publishing ? colors.accent : colors.textMuted}
              />
            </View>
          )}

          {/* E. Écarter la photo */}
          {!!review?.onReject && (
            <TouchableOpacity
              style={styles.deleteBtn}
              onPress={() => void handleReject()}
              activeOpacity={0.8}
              disabled={saving}
            >
              <Text style={styles.deleteBtnText}>{t('lureForm.rejectPhoto')}</Text>
            </TouchableOpacity>
          )}

          {/* Supprimer / retirer */}
          {!isCreate && onDelete && (
            <TouchableOpacity
              style={styles.deleteBtn}
              onPress={() => void handleDelete()}
              activeOpacity={0.8}
              disabled={saving}
            >
              <Text style={styles.deleteBtnText}>
                {isLinked ? t('lureForm.removeFromBox') : t('lureForm.delete')}
              </Text>
            </TouchableOpacity>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  headerTitle: {
    ...typography.h3,
    color: colors.textPrimary,
  },
  cancelText: {
    fontSize: 15,
    color: colors.textMuted,
  },
  saveText: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.accent,
  },
  // Photo suivante tout juste affichée : le bouton n'agit pas encore.
  saveTextWaiting: {
    opacity: 0.4,
  },
  scrollContent: {
    padding: spacing.lg,
    gap: spacing.lg,
  },
  notice: {
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.accentSubtle,
    borderWidth: 1,
    borderColor: colors.accentStrong,
  },
  noticeText: {
    fontSize: 13,
    lineHeight: 19,
    color: colors.textPrimary,
  },
  // Proposition de l'IA : un avis qui se distingue de l'information « partagé ».
  noticeReview: {
    backgroundColor: colors.surface2,
    borderColor: colors.warning,
  },
  sectionTitle: {
    ...typography.h3,
    color: colors.textPrimary,
    marginTop: spacing.sm,
  },
  fieldGroup: {
    gap: spacing.sm,
  },
  fieldLabel: {
    ...typography.caption,
    color: colors.textMuted,
  },
  hint: {
    fontSize: 12,
    lineHeight: 17,
    color: colors.textMuted,
  },
  hintStrong: {
    color: colors.textPrimary,
    fontWeight: '600',
  },
  input: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: spacing.md,
    paddingVertical: Platform.OS === 'ios' ? 13 : 10,
    fontSize: 15,
    color: colors.textPrimary,
  },
  notesInput: {
    height: 90,
    textAlignVertical: 'top',
  },
  twoColumns: {
    flexDirection: 'row',
    gap: spacing.md,
  },
  column: {
    flex: 1,
    minWidth: 0,
  },
  rangeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
  },
  rangeInput: {
    flex: 1,
    minWidth: 0,
    paddingHorizontal: spacing.sm,
    textAlign: 'center',
  },
  rangeDash: {
    fontSize: 15,
    color: colors.textMuted,
  },
  chips: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
    borderRadius: radius.full,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  chipSelected: {
    borderColor: colors.accent,
    backgroundColor: colors.accentSubtle,
  },
  chipDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  chipText: {
    fontSize: 13,
    color: colors.textMuted,
  },
  chipTextSelected: {
    color: colors.accent,
    fontWeight: '600',
  },
  chipTextStrong: {
    color: colors.textPrimary,
    fontWeight: '600',
  },
  photoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.lg,
  },
  photoPreview: {
    width: 100,
    height: 100,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
  },
  // Photo à vérifier : grande, entière — c'est elle qu'on compare à la proposition.
  photoReview: {
    flex: 1,
    height: 220,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  photoActions: {
    gap: spacing.sm,
  },
  photoActionBtn: {
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.borderStrong,
  },
  photoActionText: {
    fontSize: 14,
    fontWeight: '500',
    color: colors.accent,
  },
  photoRemoveText: {
    color: colors.error,
  },
  photoAddBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.md,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    borderStyle: 'dashed',
  },
  photoAddIcon: {
    fontSize: 18,
  },
  photoAddText: {
    fontSize: 14,
    color: colors.accent,
    fontWeight: '500',
  },
  readOnlyCard: {
    gap: spacing.md,
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  readOnlyTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  similarBox: {
    gap: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.warningSubtle,
    borderWidth: 1,
    borderColor: 'rgba(245, 166, 35, 0.30)',
  },
  similarTitle: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.warning,
  },
  similarRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  similarPhoto: {
    width: 36,
    height: 36,
    borderRadius: 18,
  },
  similarPhotoEmpty: {
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surface2,
  },
  similarPhotoIcon: {
    fontSize: 16,
  },
  similarInfo: {
    flex: 1,
    minWidth: 0,
  },
  similarName: {
    fontSize: 14,
    fontWeight: '500',
    color: colors.textPrimary,
  },
  similarSpecs: {
    fontSize: 12,
    color: colors.textMuted,
  },
  similarAdd: {
    fontSize: 18,
    fontWeight: '600',
    color: colors.accent,
    paddingHorizontal: spacing.xs,
  },
  publishRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    padding: spacing.md,
    borderRadius: radius.md,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  publishInfo: {
    flex: 1,
    gap: 4,
  },
  publishTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  deleteBtn: {
    marginTop: spacing.xl,
    paddingVertical: spacing.md,
    alignItems: 'center',
    borderRadius: radius.md,
    backgroundColor: colors.errorSubtle,
    borderWidth: 1,
    borderColor: 'rgba(255,94,94,0.25)',
  },
  deleteBtnText: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.error,
  },
});
