import * as Location from 'expo-location';

import { withTimeout } from '@/lib/net';

// ─── Acquisition GPS robuste (Android) ────────────────────────────────────────
// Sur Android, getCurrentPositionAsync(High) peut bloquer très longtemps
// (démarrage GPS à froid, intérieur, ciel obstrué). Stratégie en cascade :
//   1. Dernière position connue très récente (< 30 s) → instantané
//   2. Fix GPS précis avec timeout
//   3. Précision réduite (réseau/wifi) — souvent instantané sur Android
//   4. Dernière position connue (≤ 10 min) — mieux que rien
// Retourne null si aucune position n'est disponible.

export async function getPositionSafe(timeoutMs = 12000): Promise<Location.LocationObject | null> {
  // 1) Position connue très récente — instantané (utile en bateau, GPS déjà chaud)
  try {
    const recent = await Location.getLastKnownPositionAsync({ maxAge: 30 * 1000 });
    if (recent) return recent;
  } catch { /* on continue */ }

  // 2) Fix GPS précis, mais borné dans le temps
  try {
    return await withTimeout(
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }),
      timeoutMs,
      'GPS précis',
    );
  } catch { /* on continue */ }

  // 3) Précision réduite (cellulaire/wifi)
  try {
    return await withTimeout(
      Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }),
      5000,
      'GPS approximatif',
    );
  } catch { /* on continue */ }

  // 4) Dernière position connue, même un peu vieille
  try {
    return await Location.getLastKnownPositionAsync({ maxAge: 10 * 60 * 1000 });
  } catch {
    return null;
  }
}

// ─── Écoute prolongée : la position qui arrive APRÈS la recherche ─────────────
// getPositionSafe() abandonne au bout d'environ 17 s. Avec un GPS froid et sans
// réseau (premier lancer de la journée sur un lac isolé), la première position
// demande souvent 30 s ou plus : elle arrivait juste après l'abandon, et
// personne ne l'écoutait plus.

/** Même limite que l'étape 4 de getPositionSafe : au-delà, ce n'est plus « ici ». */
const MAX_WATCHED_POSITION_AGE_MS = 10 * 60 * 1000;

/**
 * Écoute le GPS jusqu'à la PREMIÈRE position, la remet à `onPosition`, puis
 * s'arrête. Retourne la fonction d'arrêt (sans effet si l'écoute est finie).
 *
 * À n'appeler qu'avec la permission de localisation accordée : sans elle,
 * l'écoute ne démarre pas et `onPosition` n'est jamais appelée.
 *
 * `maxWaitMs` : arrêt de lui-même après ce délai (un écran qui reste monté,
 * comme un onglet, ne doit pas laisser le GPS allumé indéfiniment).
 */
export function watchFirstPosition(
  onPosition: (loc: Location.LocationObject) => void,
  options: { maxWaitMs?: number } = {},
): () => void {
  let stopped = false;
  let subscription: Location.LocationSubscription | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const stop = () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    try { subscription?.remove(); } catch { /* déjà retirée */ }
    subscription = null;
  };

  if (options.maxWaitMs != null) timer = setTimeout(stop, options.maxWaitMs);

  Location.watchPositionAsync(
    {
      accuracy: Location.Accuracy.High,
      // Android : ne pas rouvrir le dialogue système « améliorer la précision »
      // (la recherche d'ouverture l'a déjà proposé ; il surgirait une 2e fois).
      mayShowUserSettingsDialog: false,
    },
    (loc) => {
      if (stopped) return;
      // iOS remet parfois d'abord une position gardée en mémoire (de la veille,
      // à la maison) : ce n'est pas l'endroit de la prise.
      if (Date.now() - loc.timestamp > MAX_WATCHED_POSITION_AGE_MS) return;
      stop();
      onPosition(loc);
    },
  )
    .then((sub) => {
      // L'abonnement n'existe qu'une fois la promesse tenue : un arrêt demandé
      // entre-temps (écran fermé, position déjà reçue) doit quand même le retirer.
      if (stopped) sub.remove();
      else subscription = sub;
    })
    .catch((e) => {
      // Permission retirée, localisation coupée : comme avant, pas de position.
      console.warn('[Location] Écoute GPS impossible', e);
    });

  return stop;
}
