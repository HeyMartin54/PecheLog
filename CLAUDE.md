# CLAUDE.md — PêcheLog : Spécifications complètes du projet

> Ce fichier contient toutes les spécifications et décisions prises pour le projet PêcheLog.
> Il sert de contexte pour Claude Code ET pour Cursor AI.
> Mis à jour : Décembre 2026 — **État réel du code inclus (✅ Implémenté / ⚠️ Partiel / ❌ Pas encore)**

---

## 🎯 Vision du projet

PêcheLog est une application de journal de pêche intelligente qui permet aux pêcheurs de :
- Logger leurs prises en **1 clic** avec capture automatique des données (GPS, météo, lac, vitesse)
- Visualiser leurs données sur une **carte interactive** avec bathymétrie
- Analyser leurs **statistiques** de pêche (par espèce, leurre, lac, période)
- **Planifier et gérer leurs voyages** de pêche (lacs, compagnons, leurres cibles)
- **Partager** leurs cartes et spots avec d'autres pêcheurs *(à venir)*
- Fonctionner en **mode hors-ligne** complet (essentiel pour la pêche en région éloignée)

## 📱 Plateformes cibles

| Plateforme | Technologie | Notes |
|------------|------------|-------|
| Android    | React Native via Expo | Version principale |
| iOS        | React Native via Expo | Même codebase |
| Web        | Expo Web export | Accès navigateur, fonctions limitées |

Les 3 versions partagent le même code source (monorepo Expo). Les fichiers `.web.tsx` surchargent les composants natifs pour la version web.

---

## 🔐 Authentification ✅ IMPLÉMENTÉ

### Fournisseurs de login
- **Google** — OAuth via Supabase Auth avec PKCE (mobile) / implicit flow (web)
- **Apple** — Sign In with Apple via Supabase Auth
- **Facebook** — OAuth via Supabase Auth
- **Email/Password** — Formulaire email + mot de passe (UI présente, flow Supabase)

### Flow
1. L'utilisateur choisit un fournisseur sur l'écran de login (`app/login.tsx`)
2. Redirection OAuth via `expo-web-browser` (mobile) ou redirect URL (web)
3. Le callback OAuth est traité dans `app/auth/callback.tsx`
4. Retour dans l'app avec session Supabase
5. Création automatique du profil dans `profiles` si première connexion
6. `AuthContext` (`contexts/AuthContext.tsx`) maintient l'état de connexion globalement
7. `AuthContext` expose `useAuth()` → `{ session, user, profile, signOut, ... }`

### Notes d'implémentation
- PKCE flow sur mobile, implicit flow sur web (détecté automatiquement)
- Logs détaillés via objet `authLog` dans AuthContext (utile pour debugging)
- Cold-start deep link géré pour le retour OAuth sur Android
- **Gardes de navigation** (pièges connus) :
  - `login` est la route initiale de la pile : l'écran reste monté **sous** l'app une fois connecté. Sa redirection
    vers `/(tabs)` ne s'exécute donc que lorsqu'il est l'écran affiché (`useIsFocused`). Sans ce garde, chaque
    changement de réseau (signal perdu / retrouvé) ramenait l'utilisateur à l'accueil — formulaire de prise fermé.
  - `(tabs)/_layout.tsx` attend de connaître l'état du réseau (`isConnected !== null`) avant de renvoyer un
    utilisateur déjà connu vers le login ; sinon l'accès hors-ligne depuis le login bouclait (login ↔ onglets).
  - Règle générale : un écran qui redirige dans un `useEffect` dépendant du réseau doit vérifier qu'il est affiché.

---

## 📝 Formulaire de saisie rapide ✅ IMPLÉMENTÉ

### Philosophie
Le pêcheur est sur l'eau, potentiellement en train de gérer un poisson. La saisie doit être **la plus rapide possible**. Tout ce qui peut être automatisé l'est.

### Champs automatiques (badges dans l'UI)
| Champ | Source | Fonctionne hors-ligne? | État |
|-------|--------|----------------------|------|
| Coordonnées GPS | `expo-location` | ✅ Oui (GPS natif) | ✅ |
| Nom du lac | Reverse geocoding Nominatim/OpenStreetMap | ❌ Nécessite internet | ✅ |
| Température °C | API OpenWeatherMap | ❌ Nécessite internet | ✅ |
| Vent (km/h + direction) | API OpenWeatherMap | ❌ Nécessite internet | ✅ |
| Date et heure | Horloge du téléphone | ✅ Toujours | ✅ |
| Vitesse (km/h) | GPS du téléphone | ✅ Oui | ✅ |
| Profondeur (m) | Sonar Bluetooth si connecté | ✅ Oui (Bluetooth local) | ❌ |

### Champs manuels
| Champ | Type d'input | État |
|-------|-------------|------|
| Espèce | Chips sélectionnables (catalogue SPECIES_CONFIG, 11 espèces) | ✅ |
| Leurre | Composant LurePicker modal (ma boîte à leurres + création d'une fiche du catalogue commun) | ✅ |
| Profondeur | Numérique (mètres) | ✅ |
| Grosseur | Toggle 3 modes : P/M/G/Trophée OU poids (lb) OU longueur (po) | ✅ |
| Photos/vidéos | `expo-image-picker`, 1 ou plusieurs | ✅ |
| Carte destination | Radio : personnelle / partagée / publique | ❌ (UI absente) |
| Notes | Textarea | ✅ |

### Enregistrement : local d'abord (un seul chemin, avec ou sans réseau)
- Toute prise est d'abord écrite dans la file locale via `enqueueCatch()` (clé `offline_catches_queue_v1`), puis envoyée à Supabase en arrière-plan par le moteur de synchronisation. **Aucun écran ne fait d'insert direct.**
- L'`id` de la prise est un UUID créé sur l'appareil (`lib/uuid.ts`) : un envoi rejoué ne peut pas créer de doublon.
- Si l'écriture locale échoue, une erreur est affichée et le formulaire reste ouvert (jamais de faux « enregistré »).
- Les photos/médias sont copiés localement (`persistMediaForOffline`) et envoyés par la synchronisation ; un envoi en échec est réessayé ✅
- **Météo = celle du MOMENT de la prise** (`lib/catchWeather.ts`) : prise de moins d'une heure → météo actuelle (OpenWeatherMap) ; prise plus ancienne → météo historique de cette heure-là (Open-Meteo, `lib/weatherHistory.ts`) ou **rien**. Jamais la météo d'un autre moment. Une prise enregistrée sans météo est complétée plus tard par la synchronisation ✅
- Après l'enregistrement, le formulaire revient à l'écran d'où il a été ouvert (`router.back()`), sans recréer les onglets
- Un double appui sur « Enregistrer » ne crée qu'une prise (garde synchrone `savingRef`)
- Sans position GPS, la prise peut être placée à la main sur la carte. Si la recherche d'ouverture n'aboutit pas (GPS « froid », sans réseau), le formulaire continue d'écouter : la position est appliquée dès qu'elle arrive.

### Préconfiguration depuis Voyage
- Le dernier espèce/leurre utilisé est sauvegardé via `saveLastCatchSettings()` dans `tripStorage.ts`
- Pré-remplit le formulaire au prochain lancer depuis un voyage actif

---

## 🗺 Carte interactive ✅ IMPLÉMENTÉ

### Bibliothèque utilisée
- **`react-native-maps`** (Apple Maps / Google Maps) — **pas MapBox**
- Web : `react-leaflet` + `leaflet` (intégration partielle, fichier `map.web.tsx`)

### Fonctionnalités implémentées
- Affichage des prises comme **marqueurs colorés** par espèce (couleurs custom via `useSpeciesColors`)
- **Clustering des marqueurs** au dézoom (natif ET web, segments bicolores multi-espèces) — calcul commun aux deux cartes dans `lib/mapClusters.ts` (testé) ✅
- Toucher un groupe l'**ouvre** (zoom sur ses prises) ; des prises **au même endroit** se parcourent une à une dans la bulle ; seuls les marqueurs de la zone visible sont affichés
- Bouton **« Ma position »** (natif)
- **Barre de filtres** horizontale scrollable : 🔍 Recherche de lac, Espèce, Leurre, Plage de dates, Météo
- **Recherche de lac** — cherche parmi les lacs des prises de l'utilisateur (fonctionne hors-ligne) et centre la carte sur le lac choisi ✅
- **Toggle satellite** / carte standard
- **Callout au clic** sur un marqueur → affiche espèce, leurre, poids, date
- **Cadrage initial** sur l'ensemble des prises, une seule fois ; ensuite la caméra appartient à l'utilisateur (bouton « tout voir » pour recadrer)
- Données lues dans le magasin local (`useCatches()`) : marqueurs affichés immédiatement, **y compris les prises pas encore synchronisées** ; la mise à jour serveur se fait en arrière-plan sans bloquer la carte
- Web : feuille de style Leaflet embarquée dans le bundle (aucun CDN)

### Fonctionnalités prévues mais non implémentées ❌
- Couche bathymétrique (GeoJSON du MELCC — nécessite des données externes)
- Légende de profondeur
- Cartes par lac avec statistiques
- Tuiles hors-ligne (MapBox Offline Packs non applicable avec react-native-maps)

---

## 🧭 Voyages de pêche ✅ NOUVEAU (non prévu à l'origine)

### Description
Module de planification et suivi de sorties de pêche. Permet d'organiser une sortie avant de partir, puis d'y associer les prises en temps réel.

### Écrans
- **`app/(tabs)/trip.tsx`** — Onglet "Voyage" (icône bateau)
  - Si voyage actif : affiche les infos + bouton "Logguer une prise" + "Terminer le voyage"
  - Si pas de voyage actif : bouton "Planifier un nouveau voyage" + historique
  - Historique : 20 derniers voyages avec option "Relancer ce voyage"
- **`app/plan-trip.tsx`** — Formulaire de planification (modal stack)
  - Lacs cibles (multi-entrée)
  - Compagnons (suggestions depuis `loadFrequentCompanions()`)
  - Espèces cibles par lac
  - Leurres prévus (LurePicker)
  - Notes libres

### Persistance
- `lib/tripStorage.ts` — AsyncStorage (cache local) + **sync Supabase** (table `trips`) ✅
- Types : `Trip`, `TripLake`, `LastCatchSettings`
- Fonctions : `saveActiveTrip`, `loadActiveTrip`, `endActiveTrip`, `loadTripHistory`, `deleteTripFromHistory`, `syncLocalTripsToSupabase`, `savePrefillTrip`, `loadPrefillTrip`, `addFrequentCompanions`, `loadFrequentCompanions`
- Local d'abord : `loadActiveTrip()` / `loadTripHistory()` lisent AsyncStorage et ne font **jamais** de requête réseau. Toute modification est écrite localement, marquée « à pousser », puis envoyée en arrière-plan.
- **Rangés par compte** (`setTripStorageUser()`, appelé par `SyncManager`) : voyage actif, historique, compagnons, derniers réglages. Rien n'est envoyé ni récupéré si la session ouverte est celle d'un autre compte. Les voyages d'une installation antérieure sont attribués une seule fois au premier compte connu.
- **Un seul voyage actif** : `saveActiveTrip()` d'un AUTRE voyage termine le précédent (il rejoint l'historique).
- `refreshTripsFromServer()` pousse d'abord les changements locaux, puis récupère ceux d'un autre appareil (un voyage terminé hors-ligne ne « ressuscite » pas).

---

## 📊 Statistiques et visualisation ✅ IMPLÉMENTÉ (plus complet que prévu)

### KPI Cards
- Total prises, Lacs visités, Espèces différentes, Record de poids (lb)

### Graphiques et tableaux
- **Prises par mois** — 12 derniers mois, barres verticales
- **Par espèce** — Barres horizontales avec nombre
- **Meilleurs leurres** — Top 7, barres horizontales
- **Par heure de la journée** — Distribution des prises (Matin/Midi/Après-midi/Soir)
- **Distribution de profondeur** — En mètres
- **Records** : prise la plus lourde, plus longue, total trophées, meilleure journée

### Filtres (chips horizontaux scrollables)
- Période : 7 jours, 30 jours, cette année, tout
- Par espèce (si >1 espèce dans les données)
- Par lac (si >1 lac dans les données)

### Données
- Lues dans le magasin local (`useCatches()`), avec ou sans réseau — y compris les prises pas encore synchronisées
- Journées et heures calculées en **heure locale** (`lib/statsMath.ts`, testé) : les dates sont stockées en UTC, et une journée UTC n'est pas la journée du pêcheur

---

## 🤝 Partage de cartes par zones ✅ IMPLÉMENTÉ

### Principe
L'utilisateur **dessine une zone** (polygone) sur sa carte, lui donne un **nom**, et obtient un
**code d'invitation**. Toute prise située à l'intérieur de la zone est partagée avec les
utilisateurs qui rejoignent la zone avec ce code. Le destinataire bascule entre **sa carte**
et les **zones reçues** via le panneau « Zones » de la carte.

### Flux utilisateur
1. Carte > bouton **📐 Zones** > « ✏️ Dessiner une zone »
2. Mode dessin : chaque touche sur la carte ajoute un sommet (min. 3) — annuler / défaire / terminer
3. Nommer la zone → création dans Supabase → code d'invitation affiché
4. « Partager » envoie le code (Share natif / clipboard sur web)
5. Le destinataire entre le code dans « Rejoindre une zone » → la zone apparaît dans ses sources
6. En sélectionnant une zone reçue : polygone affiché + prises du propriétaire dans la zone
   (marqueurs/clusters habituels, callout **sans** navigation vers le détail)

### Sécurité (côté serveur — SQL dans DATABASE.md, à exécuter dans Supabase)
- Tables `shared_zones` (polygone JSONB + invite_code) et `zone_shares` (adhésions), RLS strict
- `redeem_zone_code(code)` — RPC SECURITY DEFINER : seule façon de rejoindre une zone
- `get_zone_catches(zone_id)` — RPC SECURITY DEFINER : vérifie l'adhésion puis ne retourne
  QUE les prises du propriétaire **strictement à l'intérieur** du polygone (`point_in_polygon` en plpgsql)
- Le destinataire peut quitter ; le propriétaire peut supprimer la zone (cascade sur les adhésions)

### Côté client
- `lib/zones.ts` — `loadZones`, `createZone`, `deleteZone`, `leaveZone`, `redeemZoneCode`,
  `fetchZoneCatches`, `pointInPolygon` (même ray-casting que le SQL) + cache AsyncStorage
- Ma propre zone sélectionnée = filtrage **local** de mes prises (fonctionne hors-ligne) ;
  zone reçue = RPC (avec cache du dernier résultat pour la lecture hors-ligne)
- Implémenté sur **les deux cartes** : `map.tsx` (react-native-maps `Polygon`) et `map.web.tsx` (Leaflet)

> ⚠️ **Prérequis** : exécuter le bloc SQL `shared_zones` / `zone_shares` / fonctions de DATABASE.md
> dans Supabase > SQL Editor avant d'utiliser la fonctionnalité.

---

## 📤 Partage d'une prise ✅ IMPLÉMENTÉ

### Principe
Depuis le détail d'une prise (`app/catch-detail.tsx`), le bouton **« 📤 Partager cette prise »**
ouvre un modal avec un **aperçu de carte visuelle** (branding PêcheLog, photo, espèce, taille,
lac, date, leurre, météo) et deux actions :
- **Partager l'image** (mobile) — la carte est capturée en PNG via `react-native-view-shot`
  puis envoyée à la feuille de partage native via `expo-sharing`
- **Partager le texte** — message multi-lignes avec émojis via `Share` natif
  (web : `navigator.share`, sinon copie presse-papiers — même pattern que le partage de zones)

### Confidentialité
Les **coordonnées GPS ne sont jamais incluses par défaut** — un interrupteur
« Inclure les coordonnées GPS » (off par défaut) permet de les ajouter au texte
et à la carte. Le spot reste secret sauf choix explicite.

### Côté client
- `lib/shareCatch.ts` — `buildCatchShareMessage` (texte localisé FR/EN, unités selon
  préférences via `fmtWeight`/`fmtLength`/`fmtTemp`), `shareCatchText` (Share natif / web),
  helpers `formatSizeLine` / `formatWeatherLine` / `formatCaughtAt`
- `components/ShareCatchCard.tsx` — carte visuelle capturable (thème sombre, couleur d'espèce)
- Fonctionne aussi **hors-ligne** (prise chargée du cache) — partage texte, photo si locale

---

## 🖼 Photos et vidéos des prises ✅ AFFICHAGE PAR ADRESSES SIGNÉES (à confirmer sur appareil)

- Les médias d'une prise sont dans le bucket **privé** `catch-media` (`<userId>/<catchId>/<fichier>`) : une photo
  peut révéler un coin de pêche. Une adresse publique n'y fonctionne **jamais** (« Bucket not found »).
- **Convention** : ne jamais appeler `getPublicUrl` sur `catch-media`. Pour afficher un média, passer par
  `useCatchMediaUrls(medias, isConnected)` (`lib/hooks/useCatchMediaUrls.ts`), qui retourne la fonction
  `(media, 'thumbnail' | 'full') => adresse | null` (null = rien à afficher).
- `lib/catchMedia.ts` — adresses signées (`createSignedUrls`, 1 h, une seule demande pour tous les fichiers d'une
  prise), gardées **en mémoire seulement** (jamais journalisées, ni écrites sur disque, ni partagées) et
  renouvelées avant leur expiration tant que l'écran est ouvert.
- En ligne : l'adresse signée, à défaut `local_uri`. Hors-ligne : `local_uri` s'il existe, sinon rien — jamais de
  message d'erreur. La demande part d'elle-même au retour du réseau.
- Le serveur ne signe que les fichiers du dossier de l'utilisateur connecté : un autre compte (ex. le destinataire
  d'une zone partagée) ne peut pas voir ces photos.
- ❌ Aucune vignette n'est générée pour une vidéo (`thumbnail_path` n'est jamais rempli) : elle s'affiche comme une
  tuile « ▶ » sans image ; le fichier vidéo n'est jamais téléchargé pour une vignette.

---

## 📡 Connexion sonar Bluetooth ❌ PAS ENCORE IMPLÉMENTÉ

### Objectif
Connecter l'app à un sonar de pêche portable via Bluetooth pour obtenir :
- La **profondeur** en temps réel (ajoutée automatiquement au formulaire)
- La possibilité de créer des **waypoints** avec profondeur

### Technologie prévue
- `react-native-ble-plx` pour le Bluetooth Low Energy
- Protocole GATT spécifique au modèle de sonar
- Commencer par supporter le **Deeper PRO+** (le plus populaire)

### Flux prévu
1. Dans Réglages > Sonar Bluetooth, l'utilisateur scanne les appareils
2. Il se connecte au sonar
3. La profondeur s'affiche en temps réel dans le formulaire de saisie
4. Badge "Sonar: 4.2m" dans les champs automatiques

> **Note**: `lib/hooks/useSonar.ts` n'existe pas encore.

---

## 📴 Mode hors-ligne ✅ « LOCAL D'ABORD »

### Principe
L'app doit fonctionner **à 100%** sans connexion internet. C'est non-négociable pour la pêche en régions éloignées.

Le cas à ne jamais oublier est le **signal faible** : le téléphone se dit connecté, mais rien ne passe. L'app ne décide donc jamais « en ligne ou hors-ligne » pour choisir d'où lire : **elle lit toujours localement**, et parle au serveur en arrière-plan.

```
écran ──lit───▶ lib/catchStore.ts ──▶ cache serveur (AsyncStorage) + file d'attente
écran ──écrit─▶ lib/offlineQueue.ts (file, verrou) ──▶ lib/offlineSync.ts ──▶ Supabase
                                          ▲
                               lib/syncEngine.ts (QUAND synchroniser)
```

### Règles (à respecter dans tout nouveau code)
1. **Lire les prises** : `useCatches()` (`lib/hooks/useCatches.ts`). Ne jamais interroger `catches` depuis un écran.
2. **Enregistrer une prise** : `enqueueCatch()`. Ne jamais faire d'insert direct depuis un écran.
3. **Qui est l'utilisateur hors-ligne** : `useAuth().cachedUserId`. Ne pas appeler `supabase.auth.getSession()` pour cela : avec un jeton expiré elle tente un rafraîchissement réseau (~30 s de réessais).
4. **Tout appel réseau a un timeout.** Les appels Supabase l'ont d'office (`supabaseFetch`) ; les autres passent par `fetchWithTimeout` / `withTimeout` de `lib/net.ts`.
5. **Aucun indicateur de chargement ne doit dépendre du réseau** : afficher les données locales, rafraîchir ensuite.
6. La garde `isFocused` de `app/login.tsx` ne doit pas être retirée (voir « Pièges »).

### Modules

| Fichier | Rôle |
|---------|------|
| `lib/net.ts` | `isOnline()` = internet utilisable (enrichissements facultatifs) ; `mayReachNetwork()` = un réseau existe (la synchro tente quand même) ; `withTimeout`, `fetchWithTimeout`, `isNetworkError` |
| `lib/supabase.ts` | `supabaseFetch` : timeout sur chaque requête + refus local des requêtes de données sans session ; `readStoredAuthUser()` (identité locale, sans réseau) |
| `lib/uuid.ts` | UUID créé sur l'appareil = clé primaire de la prise |
| `lib/offlineQueue.ts` | File d'attente : chaque modification relit et réécrit sous verrou ; migration de l'ancien format ; médias locaux |
| `lib/offlineSync.ts` | Un passage de synchro : TOUTES les prises d'abord (une photo en échec ne retient jamais une prise) → suppressions demandées → médias (le moins récemment tenté d'abord) → météo manquante (liste conservée sur l'appareil, jamais abandonnée pour une panne, oubliée après 30 jours). Erreur réseau = arrêt, on réessaiera. Refus du serveur = élément « bloqué », conservé et visible dans Réglages. Le résultat dit aussi ce qui reste de travail secondaire (`weatherLeft`, `deletionsLeft`) |
| `lib/deletedPending.ts`, `lib/storedList.ts` | Prises en attente supprimées par l'utilisateur : suppression toujours notée, rejouée sur le serveur, et écartée des réponses du serveur d'ici là (la prise ne « revient » pas) |
| `lib/weatherHistory.ts`, `lib/catchWeather.ts` | Météo d'une prise : celle de son moment, ou rien (formulaires + synchronisation) |
| `lib/syncEngine.ts` | Déclencheurs : changement réseau, retour au premier plan, ajout à la file, suppression d'une prise en attente, voyage dont l'envoi a échoué, session disponible, réessais 15 s → 5 min. Un passage = les prises, PUIS les voyages (à chaque passage), puis la relecture de la liste. Tant qu'il reste du travail secondaire (météo, suppressions, voyages), une séquence de réessais est accordée |
| `lib/catchStore.ts` | Source unique des prises (cache serveur + file d'attente), rafraîchie en arrière-plan |
| `lib/catchCache.ts` | Cache AsyncStorage des prises (`catches_cache_{userId}`), découpé en blocs (une ligne AsyncStorage est limitée en taille sur Android) |
| `lib/tripStorage.ts` | Voyages (par compte) : lecture locale, envoi différé |
| `lib/lureStorage.ts` + `lib/hooks/useLureBox.ts` | Leurres : boîte lue du cache (jamais vidée par une panne), leurre créé sans réseau gardé sur l'appareil (`pending`) et envoyé par `syncPendingLures` — voir « 🪝 Leurres » |
| `lib/lureIntake.ts` + `lib/hooks/useLureDrafts.ts` | Photos de leurres importées : mises à l'abri sur l'appareil, envoyées au retour du réseau (sans doublon), brouillons lus du cache — voir « Phase 2 » |
| `lib/settingsStorage.ts` | Unités : un changement fait hors-ligne est gardé et poussé plus tard ; le profil n'écrase jamais un choix local non envoyé |

### Authentification et hors-ligne
`useAuth().sessionStatus` :
- `active` — session valide
- `restoring` — utilisateur connu, jeton expiré pas encore rafraîchi (typique hors-ligne) : l'app est pleinement utilisable en local
- `expired` — session définitivement perdue : l'app reste utilisable en local, un bandeau invite à se reconnecter
- `signedOut` — personne de connu sur l'appareil → écran de login

`cachedUserId` n'est effacé que par une déconnexion explicite.

### Pièges connus
- **L'écran de login reste monté sous les onglets** (route initiale de la pile). Une redirection sans garde `isFocused` s'y exécutait à chaque rafraîchissement du jeton et fermait l'écran ouvert (formulaire de prise en cours).
- **Requête sans jeton valide** : le RLS répond « 0 ligne » sans erreur. `supabaseFetch` refuse ces requêtes ; sinon la liste vide écraserait le cache.
- **Joignabilité rapportée par l'OS** : fausse quelques secondes au retour du réseau. La synchro se base sur la présence d'un réseau, pas sur ce drapeau.
- **Blob + FormData** : inutilisable sur React Native. L'envoi de fichiers passe par `expo-file-system` (`lib/uploadMedia.ts`).
- **Données de formulaire ≠ colonnes** : ne jamais passer un objet de formulaire tel quel à `insert()` / `update()`. Une clé inconnue fait refuser toute la requête (c'est ce qui empêchait de créer un leurre en ligne depuis le formulaire de prise). Les fonctions de `lib/` choisissent les colonnes une à une.
- **Jour UTC ≠ jour local** : `toISOString().slice(0, 10)` donne le jour UTC, et `new Date('AAAA-MM-JJ')` est minuit UTC (la veille au Québec). Passer par `lib/statsMath.ts` / `lib/mapClusters.ts`.
- **Sélecteur de date Android** : ne pas afficher `<DateTimePicker>` sur Android. Le composant rouvre le dialogue natif à chaque nouveau rendu de l'écran (le jour en cours de choix est effacé) et remet son résultat à la fonction d'un rendu périmé. Passer par `lib/androidDateTimePicker.ts` (`pickAndroid`, `pickAndroidDateTime` : `null` si le dialogue est annulé ; `dismissAndroidPickers()` quand l'écran disparaît). iOS garde le composant.
- **Marqueurs de carte sur Android** (nouvelle architecture) : une vue custom de marqueur est dessinée dans une image de 100 × 100 pixels, quelle que soit sa taille → sa racine doit mesurer `100 / PixelRatio.get()` (`androidMarkerBox`, `components/MarkerIconFactory.tsx`), sinon elle est rognée et décalée. Une IMAGE de marqueur est dessinée pixel pour pixel → la capturer à la taille réelle de la vue (pas de `width` / `height` sur Android).
- **Naviguer après une attente** : avant `router.back()` ou `router.push()` qui suit un `await`, vérifier que l'écran est toujours au premier plan (`navigation.isFocused()`), sinon c'est un AUTRE écran qui est fermé.
- **Minuteurs en arrière-plan (Android)** : `setTimeout` ne se déclenche pas tant que l'app n'est pas au premier plan. Le moteur de synchro lance alors son passage sans minuteur ; un processus gelé ou tué par Android ne synchronise pas (le retour au premier plan le fait).
- **Double appui** : l'état React n'est visible qu'au rendu suivant. Toute action qui crée une donnée (prise, voyage, leurre) est protégée par une référence synchrone (`useRef`).
- **Images décodées** (`expo-image-manipulator`) : une photo de téléphone décodée occupe des dizaines de Mo. Libérer
  (`release()`) le contexte et l'image dès la fin du traitement (`lib/lurePhoto.ts`) — attendre le ramasse-miettes
  suffit à faire fermer l'app pendant un lot de photos.
- **Fonctions serveur** : `supabaseFetch` leur laisse 75 s (une analyse par l'IA dépasse les 20 s des données). Une
  réponse abandonnée trop tôt est un travail fait, et payé, pour rien.
- **Tests d'écran et `act()`** : `act()` regroupe plusieurs changements d'état en un seul rendu ; un état qui ne
  dure qu'un rendu (ex. un formulaire fermé puis rouvert) n'y est pas observable. Tester la règle qui l'empêche.
- **Retour Android sur l'accueil** : l'écran de login est sous les onglets ; l'accueil intercepte « retour » pour quitter l'app.

### Tests
- `npm test` — tests Jest (`__tests__/`) : file, synchronisation, moteur, magasin et cache des prises, voyages, leurres et leurs photos, import de photos de leurres, découpe d'une photo de plusieurs leurres et fonction serveur `lure-vision`, unités, météo d'une prise, GPS, calculs de la carte et des statistiques, client Supabase, envoi natif des photos, écrans natifs (carte, formulaire de prise, détail d'une prise, prise rapide, import de photos de leurres, découpe). La suite tourne dans le fuseau du Québec (`jest.globalSetup.js`) ; le faux serveur (`__tests__/helpers/fakeSupabase.ts`) refuse les doublons et les colonnes inconnues comme le vrai.
- `e2e/` — scénario navigateur contre un faux serveur Supabase : en ligne → serveur injoignable → redémarrage → retour du réseau (voir l'en-tête de `e2e/offline-scenario.mjs`).

### Non implémenté ❌
- **Fond de carte hors-ligne** : les marqueurs s'affichent toujours, mais les tuiles dépendent de ce que Google/Apple Maps a gardé en mémoire. Une vraie carte hors-ligne demande un fournisseur de tuiles (les conditions d'OpenStreetMap interdisent le téléchargement en masse).
- **Modifier / supprimer / dupliquer une prise déjà synchronisée** exige le réseau (lecture seule hors-ligne). Une prise en attente peut être supprimée.
- **Web** : pas de service worker (la page ne se recharge pas sans réseau).
- **WatermelonDB** : installé mais non utilisé ; AsyncStorage couvre les besoins actuels.
- **Météo précachée** avant une sortie.

### Indicateurs UI
- `ConnectionBadge` : « En ligne » seulement si internet est réellement utilisable
- `SyncStatusBanner` (accueil) : prises en attente (appui = synchroniser) et session expirée
- Badge « En attente » sur les prises non synchronisées (accueil, carte, détail)
- Réglages > Synchronisation : compteurs, résultat réel du dernier envoi, éléments refusés ✅

---

## ⚙️ Réglages ✅ IMPLÉMENTÉ

### État actuel (`app/(tabs)/settings.tsx`)
- **Profil** : affiche l'email de l'utilisateur ✅
- **Langue** : FR/EN fonctionnel — i18n complet de l'interface via `lib/i18n.ts` + `useSettings().t()` ✅
  - Les **données** (noms d'espèces, leurres, lacs, conditions météo stockées) restent en français — ne jamais les traduire
- **Unités** : °C/°F, lb/kg, po/cm fonctionnelles sur tous les écrans (accueil, stats, carte, formulaire, détail) ✅
  - Stockage canonique inchangé (°C, lb, pouces) — conversion à l'affichage ET à la saisie via `lib/settingsStorage.ts`
  - Envoyées vers `profiles.units_*` dès que possible (un changement fait hors-ligne est gardé et poussé plus tard) ; récupérées du profil une seule fois, sur un appareil qui n'a encore aucun choix local
- **Synchronisation** : prises et médias en attente (mis à jour en direct), bouton « Synchroniser maintenant » avec le résultat réel, éléments refusés par le serveur, avertissement avant déconnexion s'il reste des prises non envoyées ✅
- **Équipement** : Mes leurres (`my-lures.tsx` → détail `lure-detail.tsx`, catalogue commun `lure-catalog.tsx`, ajout par photos `lure-import.tsx`) + Espèces & marqueurs (`my-species.tsx`, couleurs custom) ✅
- **Déconnexion** : bouton fonctionnel ✅

### Sections prévues non implémentées ❌
1. **Sonar Bluetooth** — Toggle + scan BLE (nécessite `react-native-ble-plx`, dev build et matériel)
2. **Cartes hors-ligne** — Gestion des régions téléchargées

### Architecture des préférences
- `lib/settingsStorage.ts` — types (`AppSettings`), persistance AsyncStorage (`@pechelog_settings_v1`), conversions d'unités, sync profil
- `lib/i18n.ts` — dictionnaires FR/EN (`translate`, `dateLocale`)
- `contexts/SettingsContext.tsx` — `useSettings()` → `{ settings, updateSettings, t, locale, fmtTemp, fmtWeight, fmtLength }`
- **Convention** : tout nouvel écran doit utiliser `t()` pour ses chaînes UI et `fmt*()` pour afficher température/poids/longueur
- **Convention** : messages et confirmations via `lib/dialogs.ts` (`notify`, `confirmAction`) — `Alert.alert` ne fait
  **rien** sur le web (react-native-web), ces deux fonctions utilisent `window.alert` / `window.confirm` à la place

---

## 🗂 Catalogues de données ✅ IMPLÉMENTÉ

### Espèces — `lib/species.ts`
11 espèces québécoises configurées dans `SPECIES_CONFIG` :
- Doré jaune, Brochet, Brochet du nord, Truite mouchetée, Truite arc-en-ciel
- Touladi, Achigan à grande bouche, Achigan à petite bouche, Maskinongé, Perchaude
- "Site prometteur" (entrée spéciale sans poisson)

Chaque espèce a : `color`, `bgColor`, `code` (2 lettres), `photoUrl` (Wikimedia)

Fonctions : `getSpeciesConfig(species)`, `getSpeciesColor(species)`

### Leurres — catalogue commun + boîte à leurres (base de données)
Il n'y a **plus de catalogue de leurres dans le code** (`lib/lures.ts` et `LURES_CATALOG` n'existent plus ;
la table `lures` de `supabase/lures_migration.sql` n'est lue par aucun écran — dépréciée).
Les leurres vivent dans Supabase : voir la section **« 🪝 Leurres »** ci-dessous.

9 catégories (valeurs en français, jamais traduites) dans `LURE_CATEGORIES` (`lib/lureSpecs.ts`) :
Cuillère tournante, Cuillère ondulante, Poisson nageur, Surface, Jig, Leurre souple, Mouche, Naturel, Autre

---

## 🪝 Leurres : catalogue commun + boîte à leurres ✅ PHASES 1 ET 2 IMPLÉMENTÉES

### Trois notions distinctes
| Notion | Table | Visibilité | Contenu |
|--------|-------|-----------|---------|
| **Fiche du catalogue** (le produit : marque + modèle + grosseur + couleur) | `lure_catalog` | commune à tous les utilisateurs connectés | identité, catégorie, profondeur visée, vitesse de traîne, espèces ciblées, conseil, photo de référence |
| **Leurre de ma boîte** (« je le possède ») | `user_lures` + `catalog_lure_id` | privée | mon nom, ma photo, mes notes |
| **Photo de leurre** : importée « à vérifier », puis photo de référence d'une fiche | `lure_images` | brouillon : son auteur · référence : tous | chemin du fichier, proposition de l'IA (✅ Phase 2). L'empreinte pour la reconnaissance : ❌ Phase 3 |

- Les prises et les voyages référencent toujours le leurre **par son nom** (`catches.lure`, `trips.lures_selected`)
  = `user_lures.name`, « mon nom pour ce leurre ». **Le chemin d'enregistrement d'une prise n'a pas changé**
  (ni `catches`, ni la file hors-ligne). Renommer un leurre ne réécrit pas les prises déjà enregistrées.
- Catalogue **ouvert** : tout utilisateur connecté ajoute une fiche ; seuls **son créateur et l'administrateur**
  la modifient. Aucune suppression : l'administrateur masque (`status = 'hidden'`) ou fusionne (`merge_lures`).
- Garde anti-doublon : `identity_key` (nom sans accents, casse, espaces ni ponctuation) **unique parmi les
  fiches actives**. Publier un leurre déjà présent réutilise la fiche existante telle quelle.

### Flux utilisateur
1. **Créer** (Réglages › Mes leurres « + », ou « ＋ Créer un nouveau leurre » dans n'importe quel sélecteur) :
   photo, marque, **modèle (seul champ obligatoire)**, grosseur, couleur, catégorie, profondeur min–max (pi),
   vitesse min–max (km/h), espèces ciblées, conseil → la fiche va au catalogue ET le leurre dans ma boîte,
   en une seule transaction (`publish_lure`). « Déjà au catalogue ? » propose les fiches ressemblantes pendant la saisie.
2. **Catalogue commun** (`lure-catalog`, depuis Mes leurres) : recherche + catégories → « Ajouter » à ma boîte.
3. **Détail** (`lure-detail`) : fiche, **Mes résultats** (calculés sur mes prises portant ce nom : espèces,
   profondeur et vitesse médianes, records, lac le plus productif), modifier, publier un ancien leurre privé, retirer.
4. Le sélecteur, le formulaire de prise et l'onglet Voyage affichent la ligne de caractéristiques
   (« 8–15 pi · 3–5 km/h · Doré jaune, Brochet +1 »).
5. Les leurres créés avant le catalogue restent **privés** jusqu'à « Publier dans le catalogue commun »
   (leur nom est conservé → les anciennes prises restent associées).

### Hors-ligne
- Ma boîte est mise en cache **avec les caractéristiques des fiches liées** → choisir un leurre et voir ses
  caractéristiques fonctionne toujours hors-ligne.
- **Créer un leurre marche toujours.** Sans réseau, sans session ou sans réponse du serveur, il est gardé sur
  l'appareil comme leurre **privé « en attente »** (`pending`, identifiant créé sur l'appareil) : utilisable tout
  de suite dans une prise, envoyé plus tard par `syncPendingLures` (moteur de synchronisation et rafraîchissement
  de la boîte), sans doublon. Sa fiche du catalogue se publie ensuite, en ligne (« Publier »). Le formulaire ouvert
  sans réseau se limite à ce qui peut être enregistré (pas de fiche, pas de photo) et le dit.
- **La photo est envoyée APRÈS l'enregistrement**, sans bloquer l'écran (le leurre est disponible immédiatement).
  Envoi natif en flux (`lib/uploadMedia.ts`) vers le bucket `lure-media`. Si elle ne part pas, l'utilisateur est
  prévenu par `SyncManager` (`setLurePhotoFailureHandler`) et le leurre reste sans photo — jamais de fausse photo locale.
- **Modifier / retirer un leurre déjà sur le serveur, publier, ajouter depuis le catalogue demandent une connexion**
  (message explicite sinon). Un leurre encore en attente se modifie et se retire sur l'appareil.
- Un échec réseau ne remplace **jamais** la liste en cache (`fetchUserLures` retourne `null`, pas `[]`).

### Sécurité (côté serveur — `supabase/lure_catalog_migration.sql`, résumé dans DATABASE.md)
- `lure_catalog` : lecture = utilisateurs connectés (fiche masquée : son créateur et l'admin seulement) ;
  **aucun insert direct** (création uniquement par `publish_lure`) ; update = créateur ou admin, colonnes
  métier seulement (jamais `created_by`, `status`, `merged_into`) ; aucun delete.
- `photo_path` = chemin dans notre bucket **public `lure-media`** (`lures/<userId>/…`), jamais une URL externe.
  Ce bucket (`supabase/lure_media_bucket.sql`) n'accepte un envoi que dans le dossier de l'utilisateur, images de
  10 Mo au plus. Il est séparé de `catch-media` (photos de prises), qui reste **privé**.
- `app_admins` : table sans policy (gérée dans le SQL Editor) + `is_admin()`. Volontairement **pas** une colonne
  de `profiles`, qu'un utilisateur peut modifier lui-même.
- RPC SECURITY DEFINER : `publish_lure(payload)`, `add_lure_to_box(lure_id)`, `merge_lures(from, into)` (admin).

### Côté client
- `lib/hooks/useLureBox.ts` — **source unique** de la liste des leurres : magasin au niveau du module
  (`useSyncExternalStore`), cache d'abord puis réseau, `createLure` / `saveLure` / `removeLure` / `addFromCatalog`,
  `lureOutcomeNotice()` pour les messages. **Tout écran passe par ce hook** — ne jamais recharger `user_lures` ailleurs.
  `canCreate` (utilisateur connu de l'appareil) ≠ `canWrite` (session valide).
- `lib/lureCatalog.ts` — accès Supabase au catalogue (`searchCatalog`, `publishLure`, `addCatalogLureToBox`,
  `updateCatalogLure`, `setCatalogLurePhoto`, `getCatalogLure`, URL des photos). Un échec `'network'` = pas de
  réponse du serveur (réessayable) — distinct d'un refus.
- « Mes résultats » (`lure-detail`) se calcule sur le magasin local des prises (`useCatches`) : hors-ligne aussi,
  prises en attente comprises.
- `lib/lureSpecs.ts` — logique **pure** (aucun import React Native) : types `CatalogLure` / `LureDraft`, normalisation
  identique au SQL (`normalizeLureText` = `lure_norm`), `composeLureName` = `lure_display_name`, conversions pi ↔ m,
  `formatLureSpecs`, `validateLureDraft`, `computeLureStats`.
- `lib/lureStorage.ts` — lecture/écriture de `user_lures` + cache AsyncStorage (`user_lures_cache_<userId>`),
  leurres en attente (`newPendingLure`, `syncPendingLures`, `mergePendingLures`).
- Tests : `__tests__/lureStorage.test.ts` (accès bas niveau) et `__tests__/lureBox.test.tsx` (ce que voient les écrans).
- `components/LurePicker.tsx` — sélecteur ; **il gère lui-même la création** (plus de props `userLures` / `onCreateNew`).
- `components/LureFormModal.tsx` — formulaire unique (création, fiche que je gère, fiche d'un autre en lecture seule,
  ancien leurre privé + « Publier »). `components/LureSpecsView.tsx` — caractéristiques en lecture seule.
- Unités : stockage canonique en **mètres et km/h** ; la profondeur est saisie et affichée en **pieds**.
- Si le script SQL n'a pas été exécuté, l'app reste utilisable : la boîte se charge avec l'ancienne requête et un
  nouveau leurre est enregistré comme leurre privé (`catalogAvailable === false`).

> **Prérequis côté Supabase** : `supabase/lure_catalog_migration.sql` (catalogue), `supabase/lure_media_bucket.sql`
> (bucket public des photos de leurres) et le compte du propriétaire dans `app_admins`. Leur état sur le projet
> réel est tenu à jour dans « 🛠 Appliquer un changement sur Supabase ».

### Phase 2 — « Leurres par photo » : import en lot + proposition de l'IA ✅

**Principe** — le pêcheur a déjà des photos de ses leurres (ou les prend) : il en choisit plusieurs d'un coup,
chacune devient une **fiche à vérifier** pré-remplie par l'IA, et il confirme. **Une photo = un leurre** : une
photo qui en montre plusieurs est d'abord **découpée sur l'appareil** (voir « Photo de plusieurs leurres » plus bas).
**L'IA propose, l'utilisateur dispose** : rien n'est publié sans relecture, et une valeur que l'IA ne connaît pas
reste vide plutôt qu'inventée.

```
photo de groupe ─▶ lib/lureSheet.ts (un cadre par leurre, corrigé à l'écran) ─▶ une photo par leurre ─┐
photo choisie ◀───────────────────────────────────────────────────────────────────────────────────────┘
photo choisie ─▶ lib/lurePhoto.ts (1024 px, JPEG, sans données de l'appareil)
              ─▶ lib/lureIntake.ts (file locale, copie à l'abri) ─▶ bucket lure-media ─▶ create_lure_draft
brouillon     ─▶ fonction serveur lure-vision ─▶ begin_lure_analysis ─▶ IA ─▶ save_lure_analysis
vérification  ─▶ LureFormModal (mode « review ») ─▶ publish_lure_from_draft ─▶ catalogue + ma boîte
```

**Flux utilisateur** (Réglages › Mes leurres › « 📷 Ajouter par photos », écran `lure-import`)
1. « Photos d'un seul leurre » (sélection multiple, 40 par sélection), « Photos de plusieurs leurres » (10 par
   sélection ; chacune passe par l'écran de découpe) ou « Prendre une photo ».
2. **En attente d'envoi** : la photo est visible tout de suite, avec ou sans réseau.
3. **À vérifier** : la ligne dit toujours où en est la photo — nom proposé et caractéristiques, « Analyse en cours… »,
   « Plusieurs leurres sur la photo », « Analyse impossible pour l'instant » (+ « Réessayer »), « Sans proposition de l'IA ».
4. Toucher une photo ouvre le formulaire pré-rempli (profondeur en pieds), la photo en tête. Trois issues :
   **Sauvegarder** (fiche au catalogue + leurre dans ma boîte, la photo devient la photo de la fiche — puis la photo
   suivante s'ouvre, sans fermer le formulaire), **associer à un leurre privé que j'ai déjà** (il garde son nom, donc
   ses prises), ou **Écarter cette photo**. Si la fiche existe déjà (« Déjà au catalogue »), le formulaire la propose :
   la photo devient une photo de référence de plus pour cette fiche.

**Règles de conception (à respecter)**
- **L'IA est un plus, jamais un prérequis.** Fonction serveur non déployée, clé absente, plafond atteint : un
  bandeau le dit, la fiche se remplit à la main, et l'app n'insiste pas (nouvelle vérification après 10 minutes ou
  sur « Réessayer »).
- **Confidentialité.** Le bucket est public par adresse : **toute** photo de leurre passe par `prepareLurePhoto`
  avant l'envoi (réenregistrée → plus de position GPS). La photo d'origine n'est jamais envoyée — ni par l'import,
  ni par le formulaire d'un leurre : une photo impossible à préparer est refusée et signalée, pas envoyée telle quelle.
- **Rien ne se perd, rien ne se double.** La photo est copiée sur l'appareil avant tout appel réseau ; le nom du
  fichier dans le bucket vient de l'identifiant créé sur l'appareil ; `create_lure_draft` et
  `publish_lure_from_draft` sont rejouables.
- **Coût borné.** Chaque analyse est réservée par `begin_lure_analysis` AVANT l'appel à l'IA : 5 par photo, 150 par
  utilisateur et par jour, 2 000 par jour au total (administrateurs dispensés des deux derniers). Ordre de grandeur :
  0,1 ¢ par photo, ou moins (`claude-haiku-5-5`) — estimation, pas encore mesurée sur de vraies photos. Une demande restée sans réponse (signal faible) n'est **pas** refaite
  aussitôt — elle serait payée deux fois : elle ne l'est qu'après une RELECTURE du brouillon faite une fois passé le
  temps de traitement du serveur (`SERVER_ANALYSIS_MS`) ; le serveur refuse aussi de son côté (`already_analysed`,
  `analysis_in_progress`). Après trois échecs
  de suite (service en panne, crédit épuisé), l'app cesse d'envoyer des photos jusqu'à « Réessayer » : le lot n'y passe pas.
- **Le formulaire ouvert n'appartient qu'à l'utilisateur** : une proposition qui arrive pendant la vérification ne
  remplit le formulaire que si rien n'y a été saisi ; une photo qui sort de la liste ne le ferme pas ; après une
  attente (enregistrement, rejet), l'écran ne le déplace que s'il montre encore la même photo.
- **Rien n'est confirmé sans avoir été lu** : quand le formulaire passe à la photo suivante, ses boutons n'agissent
  pas tant que les champs ne sont pas ceux de cette photo, puis pendant 0,7 s (`NEXT_PHOTO_SETTLE_MS`) — un appui
  en trop sur « Sauvegarder » ne publie pas la suivante. Le formulaire est verrouillé pendant un rejet.

**Photo de plusieurs leurres : la découpe** (`components/LureSheetCutter.tsx`)

Les photos réelles montrent souvent 10 à 50 leurres posés côte à côte (avec un ruban à mesurer, des plombs, des
boîtes). L'app les sépare **sur l'appareil, sans réseau et sans IA** :

```
ouvrir   photo d'origine ─▶ aperçu (affiché) + image de 640 px lue pixel par pixel (jpeg-js) ─▶ scanLureSheet
corriger un appui : « Ajouter » (toucher un leurre) · « Retirer » (un cadre) · « Réunir » (deux cadres)
découper photo d'origine, à sa pleine définition ─▶ un fichier par cadre ─▶ file d'import habituelle
```

- **Proposition** (`scanLureSheet`, `lib/lureSheet.ts`, pur) : ce qui n'est pas la surface (une couleur que le sol
  n'a pas, la crête d'un contour net, bien plus sombre, ou plus clair AVEC un contour net) ; un objet par « corps »
  épais du masque, séparés là où il se resserre ; les parties fines (hameçons, fils) rendues au corps le plus
  proche. Un reflet de lampe et une ombre douce restent du sol. Ce qui est long et étroit, très grand ou coupé par
  le bord de la photo est du **décor** (ruban à mesurer, plinthe, boîte) : pas de cadre.
- **Corrections, toutes d'un appui** : toucher un leurre sans cadre — ou CHACUN des leurres d'un cadre qui en
  réunit plusieurs : le groupe est partagé entre les points touchés, le long de leurs limites (contour net, partie
  fine), pas à mi-chemin des doigts ; retirer un cadre ; réunir deux cadres posés sur le même leurre.
- **Retirer ou réunir des cadres ne change JAMAIS les autres cadres** : ce qui est retiré reste « à personne »
  (cadre proposé `removed`, point touché `off`) — sinon le cadre voisin s'étendrait dessus, et l'on ne pourrait pas
  séparer un leurre du plomb qui le touche. Un leurre retiré revient en le touchant. Un test le vérifie sur des
  centaines de corrections au hasard.
- **Les corrections sont le travail de l'utilisateur** : `SheetSelection` est immuable, chaque correction
  s'annule (bouton « Annuler », y compris « Recommencer » et « Tout retirer ») ; quitter une photo corrigée
  (fermer, « Passer ») demande confirmation ; si rien n'a pu être découpé ou mis à l'abri, l'écran reste ouvert.
- **La photo d'origine n'est jamais envoyée** : chaque cadre est découpé dans l'original (marge de 14 %), puis
  passe par `addPhotos` → `prepareLurePhoto` comme toute photo de leurre.
- **Mémoire** : le fichier est décodé UNE fois par étape (ouverture, puis découpe) et libéré aussitôt ; sur le
  téléphone, les découpes partent de l'image déjà décodée (`ImageManipulator.manipulate(image)`). Une photo de
  plus de 4096 px (`WORK_EDGE`) est d'abord réduite. Sur iOS, l'outil redessine l'image entière à chaque
  opération (deux fois la photo en mémoire) ; dans un navigateur, `release()` ne rend rien : `free()`
  (`lib/lurePhoto.ts`) rend lui-même l'adresse « blob: » de chaque image rendue.
- **L'écran répond pendant l'analyse** : `scanLureSheetGently` rend la main entre ses étapes (quelques secondes
  de calcul sur un téléphone).
- **Aucun accès natif aux pixels dans Expo** : l'outil d'image rend une petite image JPEG en base64, décodée en
  JavaScript (`jpeg-js`, sans `Buffer` : `useTArray`). Ne pas grossir l'image d'analyse sans mesurer sur un
  téléphone (le moteur Hermes est bien plus lent que Node sur ces boucles).
- **L'IA sait que la photo est découpée** : ses consignes (`proposal.ts`) disent de décrire le leurre du centre et
  d'ignorer les morceaux de voisins qui dépassent sur les bords ; un test le garde.
- **Limites** — surface unie attendue (sur un motif, tout est à encadrer à la main) ; des leurres qui se touchent
  ou se chevauchent sont proposés dans le même cadre (à toucher un par un) ; une cuillère tournante dont l'axe
  n'est pas vu peut recevoir deux cadres (« Réunir ») ; pas de redimensionnement d'un cadre au doigt.
  Relevé sur les dix photos d'exemple de l'utilisateur (comptage à l'œil, pas un banc d'essai) : tous les leurres
  encadrés un par un sur les photos où ils sont espacés ; environ 85 % sur l'ensemble ; les cadres en trop sont
  surtout des plombs et des emballages.

**Hors-ligne** — choisir des photos marche toujours (file `@pechelog_lure_intake_v1`, copie dans `offline_media/`) ;
elles partent au retour du réseau (moteur de synchronisation + réessais propres à la file), dans l'ordre. Vérifier et
publier demandent une connexion. Web : la copie locale ne survit pas au rechargement de la page (comme les médias
de prises) — la photo est alors signalée « introuvable sur cet appareil ».

**Côté serveur** (détail dans DATABASE.md)
- `supabase/lure_images_migration.sql` — tables `lure_images` et `lure_ai_usage`, fonctions `create_lure_draft`,
  `begin_lure_analysis`, `save_lure_analysis`, `reject_lure_draft`, `publish_lure_from_draft`. Aucune écriture directe.
- `supabase/functions/lure-vision/` — `index.ts` (branchement Deno : HTTP, base, bucket, SDK), `analyze.ts`
  (déroulement, sans dépendance à Deno) et `proposal.ts` (schéma, consignes, nettoyage de la réponse) — ces deux
  derniers sont testés par Jest. Déployée avec `--no-verify-jwt` (jetons ES256) : c'est la base qui authentifie,
  chaque appel SQL portant le jeton de l'appelant. **Aucune clé `service_role`.**
- Secret `ANTHROPIC_API_KEY` : saisi par le propriétaire dans Supabase (Edge Functions › Secrets).
- Le modèle est UNE constante (`LURE_VISION_MODEL`, `proposal.ts`). Les catégories et les espèces du schéma sont
  celles de l'app : `__tests__/lureVision.test.ts` échoue si les listes divergent.

**Côté client**
- `lib/hooks/useLureDrafts.ts` — **source unique** des photos importées (magasin au niveau du module) : `intake`
  (en attente d'envoi), `drafts` (à vérifier), disponibilité de l'IA, analyses en arrière-plan (deux à la fois),
  `addPhotos` / `publish` / `publishToExisting` / `reject` / `retryAnalysis`. **Tout écran passe par ce hook.**
- `lib/lureIntake.ts` — file d'envoi ; `lib/lureDrafts.ts` — accès au serveur (brouillons, fonction `lure-vision`) et
  lecture de la proposition (`draftPrefill`) ; `lib/lurePhoto.ts` — préparation d'une photo.
- `publishLurePhotoDraft` (`lib/hooks/useLureBox.ts`) — publication : le leurre entre dans le magasin de la boîte.
- `components/LureFormModal.tsx`, prop `review` — vérification d'une photo.
- `lib/lureSheet.ts` (analyse et corrections, pur), `lib/lureSheetImage.ts` (lecture de l'image, découpe) et
  `components/LureSheetCutter.tsx` (écran) — découpe d'une photo de plusieurs leurres.
- Tests : `lureVision` (fonction serveur), `lurePhoto`, `lureIntake`, `lureDrafts` (magasin),
  `lureImportScreen.native` (écran et formulaire), `lureSheet` (analyse, sur des scènes dessinées :
  `__tests__/helpers/lureSheetScene.ts`), `lureSheetImage`, `lureSheetCutter.native` ; serveur de test partagé
  `__tests__/helpers/lureDraftsServer.ts`.

> ⚠️ **À confirmer sur appareil** : sélection multiple dans la galerie, préparation des photos (orientation des
> photos prises en portrait), envoi natif d'un lot ; pour la découpe : le temps de « Recherche des leurres… »
> (analyse en JavaScript), la position des appuis sur la photo, la mémoire sur une photo de 12 Mpx ou plus.
> Vérifié ici dans un navigateur, de bout en bout, avec la vraie fonction serveur sous Deno et une doublure du
> service d'IA ; la découpe l'a été avec de vraies photos de l'utilisateur.
> L'état des éléments côté serveur (script, fonction, clé) est tenu à jour dans « 🛠 Appliquer un changement sur Supabase ».

### Phases suivantes ❌ (pas commencées — chacune démarre après essai de la précédente sur appareil)
- **Phase 3 — Reconnaissance par photo** : empreinte de chaque photo de référence (`lure_images`, pgvector),
  recherche par similarité (ma boîte d'abord, puis le catalogue), bouton « 📷 Identifier » dans le sélecteur.
- **Phase 4 — Conseils** (optionnel) : vitesse recommandée vs vitesse GPS, suggestions par espèce ciblée.
- **Phase 5 — Reconnaissance sur l'appareil** (optionnel).

---

## 🏗 Architecture des fichiers (état actuel)

```
PecheLog/
├── app/
│   ├── (tabs)/
│   │   ├── index.tsx          # ✅ Accueil — météo, stats résumé, prises récentes
│   │   ├── map.tsx            # ✅ Carte native (clustering, recherche de lac, filtres)
│   │   ├── map.web.tsx        # ✅ Carte web (react-leaflet — mêmes fonctionnalités)
│   │   ├── stats.tsx          # ✅ Statistiques complètes
│   │   ├── trip.tsx           # ✅ Voyages de pêche (prise rapide, historique)
│   │   ├── settings.tsx       # ✅ Réglages (langue, unités, sync, équipement)
│   │   └── _layout.tsx        # ✅ 5 onglets : Accueil, Carte, Stats, Voyage, Réglages
│   ├── log-catch.tsx          # ✅ Formulaire de saisie rapide
│   ├── catch-detail.tsx       # ✅ Détail d'une prise (édition complète)
│   ├── plan-trip.tsx          # ✅ Planifier un voyage
│   ├── my-lures.tsx           # ✅ Ma boîte à leurres (liste, création, accès au catalogue)
│   ├── lure-detail.tsx        # ✅ Détail d'un leurre : fiche + « Mes résultats » (NOUVEAU)
│   ├── lure-catalog.tsx       # ✅ Catalogue commun : recherche + « Ajouter à ma boîte » (NOUVEAU)
│   ├── lure-import.tsx        # ✅ Leurres par photo : import en lot, découpe des photos de groupe, vérification (Phase 2)
│   ├── my-species.tsx         # ✅ Gestion espèces actives + couleurs marqueurs
│   ├── login.tsx              # ✅ Écran de login OAuth
│   ├── modal.tsx              # Route modale générique
│   ├── auth/callback.tsx      # ✅ Callback OAuth (web)
│   └── _layout.tsx            # ✅ Layout + AuthProvider + SettingsProvider + SyncManager (branche le moteur de synchro)
├── components/
│   ├── LurePicker.tsx         # ✅ Sélecteur de leurre modal (gère aussi la création)
│   ├── LureFormModal.tsx      # ✅ Création/édition de leurre : fiche du catalogue + partie privée
│   ├── LureSpecsView.tsx      # ✅ Caractéristiques d'une fiche en lecture seule (NOUVEAU)
│   ├── LureSheetCutter.tsx    # ✅ Découpe d'une photo de plusieurs leurres : cadres proposés, corrections d'un appui
│   ├── SpeciesDetailModal.tsx # ✅ Création/édition d'espèce custom
│   ├── ConnectionBadge.tsx    # ✅ Badge statut réseau
│   ├── SyncStatusBanner.tsx   # ✅ Bandeau prises en attente / session expirée
│   ├── LocationPickerMap.tsx  # ✅ Carte pour choisir un point GPS (+ .web.tsx)
│   ├── StaticMapView.tsx      # ✅ Carte en lecture seule (+ .web.tsx)
│   ├── Themed.tsx / StyledText.tsx / ExternalLink.tsx
├── lib/
│   ├── supabase.ts            # ✅ Client Supabase (URL hardcodée)
│   ├── theme.ts               # ✅ Couleurs, typographie, spacing, radius, shadows
│   ├── types.ts               # ✅ Types partagés (CatchPayload, MediaItem, SizeCategory…)
│   ├── zones.ts               # ✅ Zones de partage (polygones, codes, RPC) (NOUVEAU)
│   ├── i18n.ts                # ✅ Dictionnaires FR/EN + translate() (NOUVEAU)
│   ├── settingsStorage.ts     # ✅ Préférences unités/langue + conversions (NOUVEAU)
│   ├── species.ts             # ✅ Catalogue 11 espèces
│   ├── lureSpecs.ts           # ✅ Leurres : types, normalisation, unités, validation, stats (pur) (NOUVEAU)
│   ├── lureCatalog.ts         # ✅ Catalogue commun de leurres (recherche, RPC, photos) (NOUVEAU)
│   ├── lureStorage.ts         # ✅ Ma boîte : table user_lures + cache (jamais vidé), leurres créés hors-ligne
│   ├── lurePhoto.ts           # ✅ Préparation d'une photo de leurre (1024 px, JPEG) — OBLIGATOIRE avant tout envoi
│   ├── lureSheet.ts           # ✅ Photo de plusieurs leurres : trouver chaque leurre, corrections (pur)
│   ├── lureSheetImage.ts      # ✅ Photo de plusieurs leurres : lecture de l'image (jpeg-js), découpe de l'original
│   ├── lureIntake.ts          # ✅ File d'envoi des photos de leurres importées (Phase 2)
│   ├── lureDrafts.ts          # ✅ Brouillons (lure_images), fonction serveur lure-vision, lecture de la proposition
│   ├── dialogs.ts             # ✅ notify / confirmAction (fonctionnent aussi sur le web) (NOUVEAU)
│   ├── net.ts                 # ✅ fetchWithTimeout / isOnline / mayReachNetwork / withTimeout (OBLIGATOIRES)
│   ├── locationSafe.ts        # ✅ getPositionSafe (OBLIGATOIRE, jamais getCurrentPositionAsync brut) ; watchFirstPosition (position qui arrive après la recherche)
│   ├── uuid.ts                # ✅ UUID créé sur l'appareil (clé primaire des prises)
│   ├── offlineQueue.ts        # ✅ File d'attente des prises (verrou, médias locaux)
│   ├── offlineSync.ts         # ✅ Envoi de la file vers Supabase (idempotent)
│   ├── syncEngine.ts          # ✅ Déclenchement de la synchronisation
│   ├── catchStore.ts          # ✅ Magasin local des prises (source unique des écrans)
│   ├── catchCache.ts          # ✅ Cache AsyncStorage des prises
│   ├── tripStorage.ts         # ✅ Voyages : lecture locale, envoi différé
│   ├── uploadMedia.ts / uploadLureMedia.ts  # ✅ Envoi vers Supabase Storage (natif en flux) ; photo d'un leurre attachée après sa création
│   ├── deletedPending.ts / storedList.ts  # ✅ Suppressions de prises en attente à rejouer sur le serveur
│   ├── androidDateTimePicker.ts  # ✅ Dialogues de date / d'heure Android ouverts par un appel (OBLIGATOIRE sur Android)
│   ├── weatherHistory.ts      # ✅ Météo historique d'un instant (Open-Meteo)
│   ├── catchWeather.ts        # ✅ Météo d'une prise : actuelle si récente, sinon historique, sinon rien
│   ├── mapClusters.ts         # ✅ Regroupement des marqueurs, cadrages, filtres de dates (commun natif/web)
│   ├── statsMath.ts           # ✅ Journées et tranches horaires en heure locale
│   ├── catchMedia.ts          # ✅ Médias de prises : adresses signées du bucket privé (NOUVEAU)
│   ├── hooks/
│   │   ├── useLocation.ts     # ✅ GPS + reverse geocoding Nominatim
│   │   ├── useWeather.ts      # ✅ OpenWeatherMap (EXPO_PUBLIC_OPENWEATHER_API_KEY)
│   │   ├── useNetworkStatus.ts# ✅ NetInfo (« en ligne » = internet utilisable)
│   │   ├── useCatches.ts      # ✅ Prises de l'utilisateur (magasin local) — À UTILISER dans les écrans
│   │   ├── useQueueSummary.ts # ✅ Compteurs de la file (prises et médias en attente, refusés)
│   │   ├── useSpeciesColors.ts# ✅ Couleurs custom espèces
│   │   ├── useActiveSpecies.ts# ✅ Espèces actives de l'utilisateur
│   │   ├── useCustomSpecies.ts# ✅ Espèces personnalisées
│   │   ├── useCatchMediaUrls.ts # ✅ Adresse d'affichage de chaque média d'une prise (NOUVEAU)
│   │   ├── useLureBox.ts      # ✅ Boîte à leurres : source unique pour tous les écrans (NOUVEAU)
│   │   └── useLureDrafts.ts   # ✅ Photos de leurres importées : source unique (envoi, brouillons, analyses)
│   │   # ❌ NON CRÉÉ : useSonar.ts (matériel requis)
├── contexts/
│   ├── AuthContext.tsx        # ✅ Auth globale avec useAuth()
│   └── SettingsContext.tsx    # ✅ useSettings() — langue, unités, t(), fmt* (NOUVEAU)
├── assets/                    # Images, fonts
├── __tests__/                 # ✅ Tests Jest (npm test)
├── e2e/                       # ✅ Scénario navigateur + faux serveur Supabase
├── supabase/                  # ✅ Scripts SQL versionnés + functions/lure-vision (fonction serveur, Deno)
├── CLAUDE.md                  # Ce fichier
├── DATABASE.md                # Schéma SQL complet
└── prototype/
    └── PecheLog-Prototype.html # Prototype de référence
```

---

## 📦 Dépendances clés (`package.json`)

| Paquet | Version | Usage |
|--------|---------|-------|
| expo | 54.0.33 | Framework principal |
| react / react-native | 19.1.0 / 0.81.5 | UI |
| expo-router | — | Navigation fichiers |
| @supabase/supabase-js | 2.95.3 | Backend + Auth |
| react-native-maps | — | Carte native |
| react-leaflet / leaflet | — | Carte web (partiel) |
| @react-native-async-storage/async-storage | — | Persistance locale |
| @react-native-community/netinfo | — | Détection réseau |
| @nozbe/watermelondb | 0.28.0 | **Installé mais non utilisé** |
| jest / jest-expo (dev) | 29 / 54 | Tests (`npm test`) |
| expo-location | — | GPS |
| expo-image-picker | — | Photos/vidéos |
| expo-camera | — | Caméra |
| react-native-reanimated | — | Animations |
| expo-image-manipulator | ~14.0.8 | Réduction / réenregistrement / découpe des photos de leurres (module natif → nouvelle compilation) |
| jpeg-js | ^0.4.4 | Lecture des pixels d'une petite image (découpe d'une photo de plusieurs leurres) — JavaScript pur |

---

## 🗄 Schéma Supabase (tables utilisées)

### `catches`
```sql
id, user_id, map_id, species, lure,
latitude, longitude, lake_name,
depth_meters, depth_source (manual|sonar|bathymetric|null),
temperature_c, wind_speed_kmh, wind_direction_deg, speed_kmh,
weather_conditions,
size_category (small|medium|large|trophy), weight_lbs, length_inches,
notes, caught_at, created_at
```

### `profiles`
```sql
id (= auth.uid), display_name, avatar_url,
preferred_species[], preferred_lures[], preferred_lakes[],
units_temp (C|F), units_weight (lb|kg), units_length (in|cm)
```

### Autres tables (voir DATABASE.md)
- `trips` — voyages synchronisés ✅
- `user_lures` — ma boîte à leurres (privée) ; `catalog_lure_id` la relie à une fiche du catalogue ✅
- `lure_catalog` — catalogue commun de leurres (identité, profondeur, vitesse, espèces ciblées) ✅
- `app_admins` — administrateurs du catalogue (gérée dans le SQL Editor) ✅
- `lure_images` — photos de leurres : brouillons importés (proposition de l'IA), photos de référence ✅ (Phase 2)
- `lure_ai_usage` — compteur quotidien des analyses par l'IA, invisible pour l'app ✅ (Phase 2)
- `lures` — ancienne table de 80 leurres pré-remplis, **dépréciée, lue par aucun écran**
- `catch_media` — photos/vidéos ✅
- `maps` / `map_shares` — définies dans DATABASE.md, **pas encore utilisées par le client** (partage à venir)

---

## 🛠 Appliquer un changement sur Supabase (procédure)

Projet Supabase : `qgkwbjnqzhcesxtucrvt`. C'est la **base réelle** de l'utilisateur (ses prises) : il n'existe
**pas de base d'essai**. L'utilisateur ne veut pas exécuter de SQL à la main : quand une session dispose d'un
accès (connecteur Supabase, ou jeton d'accès enregistré sur l'environnement), l'assistant applique lui-même
les scripts — en respectant ces règles, quel que soit l'outil :

1. **Scripts versionnés seulement** : tout changement de schéma est un fichier de `supabase/`, additif et
   rejouable, déjà poussé sur la branche. Pas de SQL improvisé qui modifie le schéma.
2. **Essai à blanc d'abord** : exécuter le script dans une transaction **annulée** pour prouver qu'il s'applique
   au schéma réel. Les scripts portent leur propre `begin; … commit;` : pour l'essai, remplacer le `commit;`
   final par `rollback;`. Avec un outil de migration qui ouvre sa propre transaction, retirer ces deux lignes.
3. **Appliquer**, puis **vérifier** par des requêtes en lecture seule (tables, policies, fonctions, droits) et
   rapporter le résultat tel quel.
4. **Ne jamais exécuter `supabase/reset_database.sql`** sur ce projet (il détruit toutes les données), ni aucune
   instruction destructrice (`DROP TABLE`, `TRUNCATE`, `DELETE` / `UPDATE` de masse) sans demande explicite de
   l'utilisateur dans la conversation.
5. Ne pas créer, mettre en pause ni supprimer de projet Supabase ; ne pas modifier les réglages d'authentification.
6. **Secrets** (clés d'API d'IA, etc.) : jamais dans le chat ni dans le dépôt. L'utilisateur les saisit lui-même
   dans Supabase (Edge Functions › Secrets).
7. Mettre à jour le tableau ci-dessous après chaque application.

| Script | État sur le projet réel |
|--------|-------------------------|
| `supabase/lure_catalog_migration.sql` (leurres, Phase 1) | ✅ **appliqué et vérifié** le 22 décembre 2026 ; compte Google du propriétaire ajouté à `app_admins` |
| `supabase/lure_media_bucket.sql` (bucket public des photos de leurres) | ✅ **appliqué et vérifié** le 22 décembre 2026 (`catch-media` inchangé, toujours privé) |
| `supabase/lure_images_migration.sql` (leurres, Phase 2 : photos importées, analyses) | ✅ **appliqué et vérifié** le 29 décembre 2026 (version du commit `308dd9b`) |
| Fonction serveur `lure-vision` (`supabase/functions/lure-vision/`) | ✅ **déployée** le 29 décembre 2026 — **version 2** (fichiers du commit `216eab8` : consignes pour les photos découpées), sans vérification du jeton par la passerelle. À redéployer après toute modification de ses trois fichiers |
| Secret `ANTHROPIC_API_KEY` (clé de l'IA, pour `lure-vision`) | ❌ **pas encore saisi** — à faire par le propriétaire dans Supabase › Edge Functions › Secrets. D'ici là la fonction répond `503 ai_not_configured` et l'import de photos fonctionne sans proposition |
| Zones de partage — `shared_zones`, `zone_shares`, RPC (SQL dans DATABASE.md) | ❌ **absent du projet réel**, et pas encore de script versionné dans `supabase/` : la fonctionnalité « Zones » ne peut pas fonctionner tant que ce n'est pas fait |

### Accès et méthode (en place depuis le 22 décembre 2026)

- L'environnement infonuagique **« PecheLog »** détient un jeton d'accès Supabase : un secret réseau pour
  `api.supabase.com`, ajouté aux requêtes par le réseau de la session (aucune clé dans le dépôt ni dans une
  variable). Une session lancée sur un autre environnement n'a pas cet accès.
- SQL par l'API de gestion : `POST https://api.supabase.com/v1/projects/qgkwbjnqzhcesxtucrvt/database/query`,
  corps `{"query": "…"}`, exécuté par le rôle `postgres`. Pour lire seulement : la même adresse suivie de
  `/read-only`. Un script à plusieurs instructions retourne le dernier résultat non vide.
- L'API répond parfois `502` sans raison. Réessayer une **lecture** ; après une **écriture**, relire d'abord
  l'état (les scripts sont transactionnels et rejouables) plutôt que de la renvoyer à l'aveugle.
- Essai à blanc complet : après les instructions du script et avant le `rollback;`, jouer les règles comme un
  vrai utilisateur — `set local role authenticated;` puis
  `select set_config('request.jwt.claims', '{"sub":"<id>","role":"authenticated"}', true);` font agir `auth.uid()`.
  Vérifier ensuite, en lecture seule, qu'il ne reste rien.
- La base est en **PostgreSQL 17**. Le rôle `postgres` peut créer des policies sur `storage.objects` et un bucket
  par `insert into storage.buckets`. Supprimer une ligne de `storage.objects` par SQL est bloqué (API de stockage seulement).
- Désigner un compte sans manipuler de courriel : comparer `md5(lower(email))` lu dans `auth.users` à l'empreinte
  calculée localement.
- **Expo (compilation de l'APK)** : le même environnement « PecheLog » détient un jeton Expo (secret réseau pour
  `api.expo.dev`, compte de service du compte `nitram54`). Commande, variables et historique des compilations :
  `HANDOFF.md`, section « Compiler l'APK Android (EAS) ». **Jamais de compilation sans l'accord de l'utilisateur**
  (quota mensuel).
- **Déployer une fonction serveur** : `POST https://api.supabase.com/v1/projects/qgkwbjnqzhcesxtucrvt/functions/deploy?slug=<nom>`,
  en `multipart/form-data` — un champ `metadata` (JSON : `entrypoint_path`, `verify_jwt`, `name`) et un champ `file`
  par fichier source, nommé par son chemin dans le dépôt (`supabase/functions/<nom>/index.ts`…). C'est ce que fait
  `supabase functions deploy --use-api`. Vérifier ensuite : `GET …/functions` (état `ACTIVE`, `verify_jwt`), puis un
  appel sans jeton à `https://qgkwbjnqzhcesxtucrvt.supabase.co/functions/v1/<nom>`. `GET …/secrets` ne rend que
  les NOMS des secrets — ne jamais appeler `…/api-keys`, dont la réponse contient des clés.
- Vérification de bout en bout : l'adresse de l'API du projet (`qgkwbjnqzhcesxtucrvt.supabase.co`) est ouverte sur
  l'environnement « PecheLog ». Avec la clé publique de `lib/supabase.ts`, un appel **anonyme** à une fonction
  réservée répond `42501` (elle est connue de l'API et refusée) ; une fonction absente du cache de l'API répond
  `PGRST202`. Une adresse `…/storage/v1/object/public/<bucket>/…` répond « Object not found » pour un bucket
  public et « Bucket not found » pour un bucket privé.

### Relevé du projet réel — Phase 2 (29 décembre 2026)

- Essai à blanc du script (transaction annulée, règles jouées comme le compte ordinaire, l'administrateur et un
  visiteur anonyme) réussi ; rien n'est resté. Puis application : tables `lure_images` et `lure_ai_usage` (RLS
  actif, 0 ligne), une règle de lecture sur `lure_images`, cinq fonctions SECURITY DEFINER au `search_path` vide,
  refusées à `anon` et à `PUBLIC`. `authenticated` : lecture seule sur `lure_images`, rien sur `lure_ai_usage`.
- Inchangé : 33 prises, 2 voyages, 6 leurres en boîte (aucun lié), catalogue vide, 2 comptes, 1 administrateur ;
  `catch-media` toujours privé. Aucun fichier dans `lure-media` : rien n'a encore été envoyé depuis un téléphone.
- De l'extérieur, en visiteur anonyme : les cinq fonctions et les deux tables répondent `42501`.
- `lure-vision` : sans jeton → `401 not_authenticated` ; avec la seule clé publique → `503 ai_not_configured`
  (pas de clé d'IA) ; demande mal formée → `400`. Mêmes réponses après le redéploiement en version 2 (29 décembre
  2026, consignes pour les photos découpées) ; les secrets listés (noms seulement) ne comptent toujours pas
  `ANTHROPIC_API_KEY`. ⚠️ **Pas encore vérifié sur le projet réel** : un appel avec la
  session d'un vrai compte (réservation, lecture de la photo, IA) — il faut la clé de l'IA et une photo envoyée.

### Relevé du projet réel (22 décembre 2026)

- 2 comptes ; l'administrateur du catalogue est le compte Google du propriétaire. Catalogue vide, aucun leurre lié.
- `catch-media` est **privé** (envoi et lecture limités au dossier `<userId>/…`) et ne contient aucun fichier.
  Les photos de prises s'affichent par **adresses signées** (voir « 🖼 Photos et vidéos des prises ») : le défaut
  « `getPublicUrl` sur un bucket privé » est corrigé depuis le 22 décembre 2026, côté client seulement — rien n'a
  été changé sur Supabase. ⚠️ **À confirmer sur appareil** : aucun fichier n'étant stocké, un vrai envoi suivi
  d'un affichage n'a pas pu être essayé. **Ne pas** rendre ce bucket public sans demande explicite.

---

## 🌐 Variables d'environnement

| Variable | Obligatoire | Usage |
|----------|------------|-------|
| `EXPO_PUBLIC_OPENWEATHER_API_KEY` | Oui | `useWeather.ts` |

| `EXPO_PUBLIC_GOOGLE_MAPS_KEY` | Oui (Android) | Carte native (`app.config.js`) |
| `EXPO_PUBLIC_SUPABASE_URL` | Non | Remplace l'URL Supabase par défaut (tests, autre projet) |
| `EXPO_PUBLIC_SUPABASE_ANON_KEY` | Non | Remplace la clé publique par défaut |

> **Note**: Les valeurs Supabase par défaut (URL + clé publique) sont dans `lib/supabase.ts` ; les deux variables ci-dessus permettent de les remplacer sans toucher au code.

---

## 📋 État d'avancement et prochaines étapes

### ✅ Complété
1. Setup Expo + Supabase + thème + catalogues espèces/leurres
2. Auth OAuth complet (Google, Apple, Facebook + email/password)
3. Écran d'accueil avec météo, stats résumé, prises récentes
4. Formulaire de saisie rapide (GPS, météo, espèce, leurre, photos)
5. Carte interactive : filtres, clustering, recherche de lac (natif + web)
6. Statistiques complètes (7 vues de données, filtres, records)
7. Voyages de pêche (planification + prise rapide + historique + sync Supabase)
8. Mode hors-ligne « local d'abord » : magasin local des prises, file d'attente protégée, médias, météo rétroactive
9. Synchronisation idempotente, relancée au retour du signal, au premier plan et par réessais + sync manuelle dans Réglages
10. Réglages fonctionnels : langue FR/EN (i18n complet), unités °C/°F lb/kg po/cm
11. Central `lib/types.ts` (types partagés consolidés)
12. Gestion leurres personnels + espèces custom (couleurs, actives/inactives) — leurres refondus au point 15
13. **Partage de cartes par zones** — dessin de polygone nommé, code d'invitation, prises de la
    zone visibles par les destinataires, bascule ma carte / zones reçues (natif + web).
    ⚠️ SQL de DATABASE.md (`shared_zones`, `zone_shares`, RPC) à exécuter dans Supabase.
14. **Partage d'une prise** — carte visuelle + texte, GPS exclu par défaut.
15. **Catalogue commun de leurres — Phase 1** — fiche partagée (profondeur, vitesse, espèces ciblées),
    boîte à leurres liée au catalogue, détail avec « Mes résultats », recherche dans le catalogue.
    Scripts Supabase : voir leur état dans « 🛠 Appliquer un changement sur Supabase ».

16. **Leurres par photo — Phase 2** — import en lot des photos de leurres, découpe sur l'appareil des photos
    qui en montrent plusieurs, proposition de l'IA (marque, modèle, profondeur, vitesse, espèces), vérification
    puis publication ; file d'envoi hors-ligne.
    Côté serveur : voir l'état dans « 🛠 Appliquer un changement sur Supabase ».

### ❌ Pas encore commencé (et pourquoi)
17. Leurres — Phase 3 (reconnaissance par photo) — voir « 🪝 Leurres » ;
    chaque phase attend l'essai de la précédente sur appareil et demande une clé d'API côté serveur
18. Sonar Bluetooth (Deeper PRO+) — nécessite `react-native-ble-plx` (non installé), un dev build EAS et le matériel pour tester
19. Couche bathymétrique (MELCC) — nécessite les données GeoJSON externes
20. Fond de carte hors-ligne (tuiles téléchargées) — demande un fournisseur de tuiles et des essais sur appareil
21. WatermelonDB — installé mais non activé ; le cache AsyncStorage couvre les besoins actuels
22. Publication EAS + soumission stores
