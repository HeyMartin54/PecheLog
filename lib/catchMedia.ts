import { isOnline, withTimeout } from '@/lib/net';
import { supabase } from '@/lib/supabase';
import type { CatchMedia } from '@/lib/types';

// ─── Photos et vidéos des prises : affichage par adresses signées ─────────────
// Le bucket `catch-media` est PRIVÉ (une photo peut révéler un coin de pêche) :
// une adresse publique (`getPublicUrl`) n'y fonctionne jamais — le serveur répond
// « Bucket not found ». Pour afficher un fichier, on demande au serveur une
// adresse signée, valable un temps limité. Il n'en donne que pour les fichiers
// que l'utilisateur connecté a le droit de lire : son propre dossier `<userId>/…`
// (règle « Users can read own media », voir DATABASE.md › Storage Buckets).
//
// Une adresse signée est lisible par quiconque la détient jusqu'à son
// expiration : elle n'est jamais journalisée, ni écrite sur disque, ni partagée.
//
// Même forme que lib/zones.ts et lib/lureCatalog.ts : l'appel réseau vérifie la
// connexion, borne sa durée et ne lance jamais d'exception.

/** Bucket privé des médias de prises — même nom que dans lib/uploadMedia.ts. */
export const CATCH_MEDIA_BUCKET = 'catch-media';

/** Durée de validité demandée pour une adresse signée (secondes). */
const SIGNED_URL_TTL_S = 60 * 60;
/** Une adresse est redemandée quand il lui reste moins que ceci à vivre. */
const RENEW_MARGIN_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 10000;

/** Adresse signée par chemin de stockage (absente = pas d'adresse pour ce fichier). */
export type SignedUrlMap = { readonly [storagePath: string]: string | undefined };

/** `thumbnail` = vignette de la liste · `full` = photo en taille réelle (carte de partage). */
export type CatchMediaSize = 'thumbnail' | 'full';

// ─── Quel fichier pour quel média (logique pure) ──────────────────────────────

/**
 * Chemin, dans le bucket, du fichier qui représente ce média à la taille voulue.
 * Retourne null quand il n'y a rien à demander au serveur :
 *   • média pas encore envoyé → seul le fichier local existe ;
 *   • vidéo sans vignette     → le fichier vidéo n'est pas une image : le donner
 *     à <Image> ne ferait que le télécharger en entier pour ne rien afficher.
 */
export function catchMediaPath(item: CatchMedia, size: CatchMediaSize): string | null {
  if (!item.uploaded) return null;
  const photo = item.media_type === 'photo' ? item.storage_path || null : null;
  if (size === 'full') return photo;
  return item.thumbnail_path || photo;
}

/** Tous les fichiers à signer pour afficher ces médias (sans doublon). */
export function catchMediaPathsToSign(items: readonly CatchMedia[]): string[] {
  const paths = new Set<string>();
  for (const item of items) {
    const thumbnail = catchMediaPath(item, 'thumbnail');
    const full = catchMediaPath(item, 'full');
    if (thumbnail) paths.add(thumbnail);
    if (full) paths.add(full);
  }
  return Array.from(paths);
}

/**
 * Adresse à donner à <Image> pour ce média, ou null s'il n'y a rien à afficher.
 *   • en ligne   : l'adresse signée ; à défaut le fichier local (`local_uri`) ;
 *   • hors-ligne : le fichier local d'abord (il ne demande aucun réseau) ; à défaut
 *     l'adresse signée déjà obtenue (l'image peut être restée en cache).
 * Sans l'un ni l'autre : null — la vignette reste vide, sans message d'erreur.
 */
export function catchMediaUri(
  item: CatchMedia,
  size: CatchMediaSize,
  signedUrls: SignedUrlMap,
  online: boolean,
): string | null {
  const path = catchMediaPath(item, size);
  const remote = (path ? signedUrls[path] : undefined) ?? null;
  const local = item.local_uri || null;
  return online ? remote ?? local : local ?? remote;
}

// ─── Adresses signées ─────────────────────────────────────────────────────────

type CacheEntry = { url: string; expiresAt: number };

// Adresses déjà obtenues, gardées en mémoire tant qu'elles sont valides : rouvrir
// une prise ne redemande rien au serveur et, l'adresse restant la même, l'image
// déjà téléchargée est reprise du cache d'images de l'appareil.
// Jamais écrites sur disque ; vidées dès que l'utilisateur change.
const cache = new Map<string, CacheEntry>();
let cacheOwner: string | null = null;

export type SignedCatchMedia = {
  /** Adresses encore valides, pour les chemins demandés qui en ont une. */
  urls: SignedUrlMap;
  /** Moment (ms, horloge de l'appareil) où redemander des adresses ; null = aucune adresse. */
  renewAt: number | null;
  /** La demande au serveur n'a pas abouti (hors-ligne, délai dépassé, erreur) : à retenter plus tard. */
  retry: boolean;
};

/** Enregistre les adresses reçues. `startedAt` = envoi de la demande (borne basse de la validité). */
function storeSignedUrls(
  userId: string,
  paths: readonly string[],
  data: readonly unknown[],
  startedAt: number,
): void {
  // L'utilisateur a changé pendant l'appel : ces adresses ne sont plus les siennes.
  if (cacheOwner !== userId) return;

  const requested = new Set(paths);
  const expiresAt = startedAt + SIGNED_URL_TTL_S * 1000;
  let refused = 0;

  data.forEach((raw, index) => {
    const item = (raw ?? {}) as { path?: unknown; signedUrl?: unknown; error?: unknown };
    // Le serveur répond dans l'ordre demandé et rappelle le chemin de chaque fichier.
    const path =
      typeof item.path === 'string' && requested.has(item.path)
        ? item.path
        : data.length === paths.length
          ? paths[index]
          : null;
    // Fichier absent ou non autorisé : `error` est rempli et `signedUrl` vaut null
    // (malgré le type déclaré par la bibliothèque). Les autres fichiers restent valides.
    if (path && !item.error && typeof item.signedUrl === 'string' && item.signedUrl !== '') {
      cache.set(path, { url: item.signedUrl, expiresAt });
    } else {
      refused += 1;
      // Le serveur ne donne plus accès à ce fichier : on oublie l'ancienne adresse.
      if (path) cache.delete(path);
    }
  });

  if (refused > 0) {
    console.warn(`[CatchMedia] ${refused} fichier(s) sans adresse signée (absent ou non autorisé)`);
  }
}

/** Demande des adresses signées au serveur. Retourne false si la demande n'a pas abouti. */
async function requestSignedUrls(userId: string, paths: string[]): Promise<boolean> {
  try {
    if (!(await isOnline())) return false;

    const startedAt = Date.now();
    // Les adresses sont enregistrées dès que le serveur répond, même si la réponse
    // arrive après le délai ci-dessous (signal faible) : l'essai suivant les trouvera.
    const request = supabase.storage
      .from(CATCH_MEDIA_BUCKET)
      .createSignedUrls(paths, SIGNED_URL_TTL_S)
      .then((response) => {
        if (!response.error && Array.isArray(response.data)) {
          storeSignedUrls(userId, paths, response.data, startedAt);
        }
        return response;
      });

    const { data, error } = await withTimeout(request, TIMEOUT_MS, 'signCatchMedia');
    if (error || !Array.isArray(data)) {
      console.warn('[CatchMedia] adresses signées refusées :', error?.message ?? 'réponse inattendue');
      return false;
    }
    return true;
  } catch (e) {
    console.warn('[CatchMedia] adresses signées indisponibles :', e instanceof Error ? e.message : e);
    return false;
  }
}

/**
 * Adresses signées de fichiers du bucket `catch-media`, pour l'utilisateur connecté.
 * Ne redemande au serveur que les adresses manquantes ou proches de leur fin.
 * Ne lance jamais d'exception : hors-ligne ou en cas d'échec, retourne ce qui est
 * encore valide (éventuellement rien) avec `retry: true`.
 */
export async function signCatchMediaPaths(
  userId: string,
  paths: readonly string[],
): Promise<SignedCatchMedia> {
  if (cacheOwner !== userId) {
    cache.clear();
    cacheOwner = userId;
  }

  const wanted = Array.from(new Set(paths.filter((path) => path !== '')));
  const askedAt = Date.now();
  const toRequest = wanted.filter((path) => {
    const entry = cache.get(path);
    if (!entry) return true;
    const remaining = entry.expiresAt - askedAt;
    // Plus de validité restante que la durée demandée = l'horloge de l'appareil a
    // reculé : on ne peut plus se fier à cette échéance, on redemande l'adresse.
    return remaining <= RENEW_MARGIN_MS || remaining > SIGNED_URL_TTL_S * 1000;
  });

  const retry = toRequest.length > 0 ? !(await requestSignedUrls(userId, toRequest)) : false;

  const urls: { [storagePath: string]: string } = {};
  let renewAt: number | null = null;
  // Un autre utilisateur a pu se connecter pendant l'appel : son cache n'est pas le nôtre.
  if (cacheOwner === userId) {
    const now = Date.now();
    for (const path of wanted) {
      const entry = cache.get(path);
      if (!entry || entry.expiresAt <= now) continue;
      urls[path] = entry.url;
      const renewPathAt = entry.expiresAt - RENEW_MARGIN_MS;
      if (renewAt === null || renewPathAt < renewAt) renewAt = renewPathAt;
    }
  }
  return { urls, renewAt, retry };
}
