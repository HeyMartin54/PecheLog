import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';

import { useAuth } from '@/contexts/AuthContext';
import { dateLocale, translate } from '@/lib/i18n';
import {
  AppSettings,
  DEFAULT_SETTINGS,
  displayLength,
  displayTemp,
  displayWeight,
  loadSettingsState,
  pullSettingsFromProfile,
  pushSettingsToProfile,
  sameUnits,
  saveSettings,
  saveSettingsMeta,
  type SettingsMeta,
} from '@/lib/settingsStorage';

type SettingsContextValue = {
  settings: AppSettings;
  settingsLoaded: boolean;
  updateSettings: (partial: Partial<AppSettings>) => void;
  /** Traduction UI : t('settings.units') */
  t: (key: string, vars?: Record<string, string | number>) => string;
  /** Locale pour toLocaleDateString / toLocaleTimeString */
  locale: string;
  /** Formate une température stockée en °C selon la préférence (ex: "21.3 °C"). */
  fmtTemp: (celsius: number, decimals?: number) => string;
  /** Formate un poids stocké en lb selon la préférence (ex: "3.2 lb" / "1.5 kg"). */
  fmtWeight: (lbs: number, decimals?: number) => string;
  /** Formate une longueur stockée en pouces selon la préférence (ex: "18.0 po" / "45.7 cm"). */
  fmtLength: (inches: number, decimals?: number) => string;
};

const SettingsContext = createContext<SettingsContextValue>({
  settings: DEFAULT_SETTINGS,
  settingsLoaded: false,
  updateSettings: () => {},
  t: (key) => key,
  locale: 'fr-CA',
  fmtTemp: (c) => `${c.toFixed(1)} °C`,
  fmtWeight: (lbs) => `${lbs.toFixed(1)} lb`,
  fmtLength: (inches) => `${inches.toFixed(1)} po`,
});

export function SettingsProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  // Valeur courante, lisible par les traitements asynchrones
  const settingsRef = useRef<AppSettings>(DEFAULT_SETTINGS);
  // Suivi PERSISTÉ de la synchronisation des unités (voir settingsStorage)
  const metaRef = useRef<SettingsMeta>({ unitsKnown: false, unitsUnsynced: false });
  const setMeta = (patch: Partial<SettingsMeta>) => {
    metaRef.current = { ...metaRef.current, ...patch };
    saveSettingsMeta(metaRef.current);
  };

  // Chargement initial : AsyncStorage est la source de vérité.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { settings: local, meta } = await loadSettingsState();
      if (cancelled) return;
      metaRef.current = meta;
      settingsRef.current = local;
      setSettings(local);
      setSettingsLoaded(true);
    })();
    return () => { cancelled = true; };
  }, []);

  // Session disponible :
  //  - un choix d'unités fait sur CET appareil attend encore d'être envoyé
  //    (fait hors-ligne, ou envoi échoué) → on l'envoie, on ne l'écrase jamais ;
  //  - les unités de cet appareil ne sont pas encore connues (nouvel appareil)
  //    → on reprend celles du profil, une seule fois.
  useEffect(() => {
    if (!settingsLoaded || !user?.id) return;
    const userId = user.id;
    let cancelled = false;
    (async () => {
      if (metaRef.current.unitsUnsynced) {
        const sent = settingsRef.current;
        const ok = await pushSettingsToProfile(userId, sent);
        // (sauf si un autre choix a été fait pendant l'envoi : il reste à envoyer)
        if (ok && sameUnits(sent, settingsRef.current)) setMeta({ unitsUnsynced: false });
        return;
      }
      if (metaRef.current.unitsKnown) return;
      const remote = await pullSettingsFromProfile(userId);
      if (cancelled || !remote || metaRef.current.unitsKnown) return;
      setMeta({ unitsKnown: true });
      const merged = { ...settingsRef.current, ...remote };
      settingsRef.current = merged;
      setSettings(merged);
      saveSettings(merged);
    })();
    return () => { cancelled = true; };
  }, [settingsLoaded, user?.id]);

  const updateSettings = useCallback((partial: Partial<AppSettings>) => {
    const merged = { ...settingsRef.current, ...partial };
    const unitsChanged = !sameUnits(merged, settingsRef.current);
    settingsRef.current = merged;
    setSettings(merged);
    saveSettings(merged);
    // La langue est une préférence d'appareil : elle ne concerne pas le profil.
    if (!unitsChanged) return;
    setMeta({ unitsKnown: true, unitsUnsynced: true });
    if (!user?.id) return; // sera envoyé dès qu'une session sera disponible
    pushSettingsToProfile(user.id, merged).then((ok) => {
      if (ok && sameUnits(merged, settingsRef.current)) setMeta({ unitsUnsynced: false });
    });
  }, [user?.id]);

  const value = useMemo<SettingsContextValue>(() => {
    const { language, tempUnit, weightUnit, lengthUnit } = settings;
    const t = (key: string, vars?: Record<string, string | number>) => translate(language, key, vars);
    return {
      settings,
      settingsLoaded,
      updateSettings,
      t,
      locale: dateLocale(language),
      fmtTemp: (celsius, decimals = 1) =>
        `${displayTemp(celsius, tempUnit).toFixed(decimals)} ${t(`unit.${tempUnit}`)}`,
      fmtWeight: (lbs, decimals = 1) =>
        `${displayWeight(lbs, weightUnit).toFixed(decimals)} ${t(`unit.${weightUnit}`)}`,
      fmtLength: (inches, decimals = 1) =>
        `${displayLength(inches, lengthUnit).toFixed(decimals)} ${t(`unit.${lengthUnit}`)}`,
    };
  }, [settings, settingsLoaded, updateSettings]);

  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
}

export function useSettings(): SettingsContextValue {
  return useContext(SettingsContext);
}
