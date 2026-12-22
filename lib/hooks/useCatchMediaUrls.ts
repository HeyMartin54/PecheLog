import { useCallback, useEffect, useMemo, useState } from 'react';

import { useAuth } from '@/contexts/AuthContext';
import {
  catchMediaPathsToSign,
  catchMediaUri,
  signCatchMediaPaths,
  type CatchMediaSize,
  type SignedUrlMap,
} from '@/lib/catchMedia';
import type { CatchMedia } from '@/lib/types';

// ─── useCatchMediaUrls — adresses d'affichage des médias d'une prise ──────────
//
// Le bucket `catch-media` est privé : les fichiers envoyés s'affichent par des
// adresses signées, demandées avec la session de l'utilisateur (lib/catchMedia.ts).
// Ce hook les demande pour les médias reçus et retourne une fonction qui donne,
// pour chaque média, l'adresse à passer à <Image> (ou null = rien à afficher).
//
//   • En ligne   : une seule demande pour tous les fichiers de la prise ; les
//     adresses sont renouvelées avant leur expiration tant que l'écran est ouvert.
//   • Signal faible : si la demande n'aboutit pas, quelques nouveaux essais
//     espacés, puis on attend le retour du réseau ou la réouverture de l'écran.
//   • Hors-ligne : aucune demande, aucun message — `local_uri` quand il existe,
//     sinon rien. La demande part d'elle-même au retour de la connexion.

const NO_URLS: SignedUrlMap = {};

/** Après une demande qui n'a pas abouti : délai avant le nouvel essai, et nombre d'essais. */
const RETRY_DELAY_MS = 20000;
const MAX_RETRIES = 3;
/** Jamais deux renouvellements à moins de 30 s d'écart, quoi que réponde le serveur. */
const MIN_RENEW_DELAY_MS = 30000;

type SignedState = { userId: string | null; urls: SignedUrlMap };

const INITIAL_STATE: SignedState = { userId: null, urls: NO_URLS };

/** Ajoute les nouvelles adresses ; retourne l'état tel quel si rien n'a changé (pas de rendu inutile). */
function mergeSigned(prev: SignedState, userId: string, urls: SignedUrlMap): SignedState {
  const sameUser = prev.userId === userId;
  const base = sameUser ? prev.urls : NO_URLS;
  const changed = !sameUser || Object.keys(urls).some((path) => base[path] !== urls[path]);
  return changed ? { userId, urls: { ...base, ...urls } } : prev;
}

/**
 * @param items        médias de la prise (lignes de `catch_media`)
 * @param isConnected  état du réseau donné par `useNetworkStatus()` (null = inconnu, traité comme en ligne)
 * @returns `(media, taille) => adresse | null`
 */
export function useCatchMediaUrls(
  items: readonly CatchMedia[],
  isConnected: boolean | null,
): (item: CatchMedia, size: CatchMediaSize) => string | null {
  const { user } = useAuth();
  // Une adresse signée ne s'obtient qu'avec une vraie session (pas le dernier utilisateur connu).
  const userId = user?.id ?? null;
  const online = isConnected !== false;

  // Empreinte stable de la liste des fichiers : l'effet ne repart que si elle change,
  // pas à chaque rendu ni quand `items` est simplement recréé avec le même contenu.
  const pathsKey = useMemo(() => JSON.stringify(catchMediaPathsToSign(items)), [items]);

  const [signed, setSigned] = useState<SignedState>(INITIAL_STATE);

  useEffect(() => {
    const paths = JSON.parse(pathsKey) as string[];
    if (!userId || !online || paths.length === 0) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let failures = 0;

    const run = async (): Promise<void> => {
      timer = null;
      const result = await signCatchMediaPaths(userId, paths);
      if (cancelled) return;
      setSigned((prev) => mergeSigned(prev, userId, result.urls));

      let delay: number | null = null;
      if (result.retry) {
        // Demande non aboutie : nombre d'essais borné, jamais de boucle sans fin.
        failures += 1;
        if (failures <= MAX_RETRIES) delay = RETRY_DELAY_MS;
      } else {
        failures = 0;
        // Prochain passage peu avant l'expiration de la première adresse.
        if (result.renewAt !== null) {
          delay = Math.max(result.renewAt - Date.now(), MIN_RENEW_DELAY_MS);
        }
      }
      if (delay !== null) timer = setTimeout(() => void run(), delay);
    };
    void run();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [userId, online, pathsKey]);

  // Tant que les adresses connues ne sont pas celles de cet utilisateur, on n'en montre aucune.
  const urls = signed.userId === userId ? signed.urls : NO_URLS;

  return useCallback(
    (item: CatchMedia, size: CatchMediaSize) => catchMediaUri(item, size, urls, online),
    [urls, online],
  );
}
