# Passation — refonte du mode hors-ligne de PêcheLog

> À donner tel quel au prochain modèle / à la prochaine session.
> Branche d'origine : `claude/affectionate-curie-utsmwc` (figée à `3ae91be`). Ce chantier a été réuni avec le
> catalogue de leurres dans `claude/youthful-lovelace-nv8sy5`, puis fusionné dans la branche par défaut (`master`)
> par la PR nº 4, le 23 décembre 2026, à la demande de l'utilisateur après son essai de l'APK `f4a2708a` sur téléphone.

## ✂️ Leurres, Phase 2 — photos de PLUSIEURS leurres (29 décembre 2026)

L'utilisateur a montré dix de ses photos : chacune porte de 8 à 50 leurres, posés sur un sol peint, avec un ruban
à mesurer, des plombs, des émerillons, des boîtes, des emballages, des ombres et le reflet d'une lampe. L'hypothèse
« une photo = un leurre » ne tenait donc pas. Réponse : une **découpe sur l'appareil** (sans réseau, sans IA) avant
le chemin habituel. Décrite dans `CLAUDE.md` (« Photo de plusieurs leurres : la découpe »).

**Ce qui a été vérifié, et comment** (rien sur un appareil) :

| Vérification | Résultat |
|---|---|
| `npm test` | 700 tests réussis (35 fichiers) — dont 30 sur l'analyse et les corrections, 17 sur la lecture de l'image et la découpe, 24 sur l'écran |
| Chaque protection cassée exprès, une à la fois (27) | toutes relevées par un test (trois tests trop faibles ont été renforcés ou ajoutés) |
| `npx tsc --noEmit` | seule l'erreur antérieure d'`ExternalLink.tsx` |
| L'analyse de l'app sur les dix photos de l'utilisateur (hors dépôt), résultat regardé photo par photo | tous les leurres encadrés un par un quand ils sont espacés (3 photos sur 3) ; environ 85 % sur l'ensemble — comptage à l'œil, pas un banc d'essai. Les leurres qui se touchent partagent un cadre ; cadres en trop : plombs, emballages |
| Scénario navigateur de la découpe, avec deux vraies photos (vrai écran, photos réellement stockées) | 31 contrôles : cadres proposés, retirer, toucher chaque leurre d'un cadre commun (le cadre voisin ne bouge pas quand on en retire un), « Annuler », réunir, agrandir, « Recommencer », import ; 34 photos de leurres stockées, en JPEG, sans données de l'appareil |
| Scénario navigateur de l'import photo par photo, du catalogue (Phase 1) et scénario hors-ligne du dépôt | 112, 158 et 25 : rien n'a régressé |
| Fonction `lure-vision` sous Deno (consignes modifiées) contre une doublure du service d'IA | 38 contrôles |
| Bundles web et Android | compilés |

**Revue indépendante** (une seconde lecture du code de la découpe, sans connaître mes conclusions) : rien trouvé
sur les indices, les coordonnées ni l'envoi de la photo d'origine ; sept constats, tous traités et couverts par un test :
- retirer (ou réunir) un cadre rendait son contenu au cadre voisin posé à la main : impossible de séparer un
  leurre du plomb qui le touche → ce qui est retiré reste « à personne » ;
- « Passer », « Recommencer » et « Tout retirer » effaçaient les corrections d'un appui, et un import où rien
  n'avait pu être découpé fermait quand même l'écran → bouton « Annuler », confirmation avant de quitter une photo
  corrigée, écran maintenu si rien n'est importé ;
- iOS : l'outil d'image redessine la photo entière à chaque opération (documenté ; photo très grande réduite d'abord) ;
- navigateur : chaque image rendue restait en mémoire jusqu'au rechargement de la page → rendue explicitement ;
- la copie de la photo de groupe faite par le sélecteur restait dans le cache de l'app → supprimée ;
- l'analyse bloquait l'app pendant son calcul → elle rend la main entre ses étapes ;
- « Passer » ou « retour » pendant un import, liste de photos remplacée pendant un import → sans effet.

**Ce qui n'a PAS été vérifié** :
- sur un téléphone : le temps de « Recherche des leurres… ». L'analyse tourne en JavaScript : ~0,15 s ici sous
  Node, ~1 s avec son compilateur rapide désactivé (`node --jitless`, plus proche du moteur du téléphone) — donc
  sans doute quelques secondes par photo sur un téléphone ; un appui de correction reste instantané (quelques ms) ;
- sur un téléphone encore : la position des appuis sur la photo, la mémoire avec une photo de 12 Mpx ou plus,
  l'orientation des photos prises en portrait ;
- la réaction de l'IA aux photos découpées (morceaux de leurres voisins sur les bords) : ses consignes le
  prévoient, mais aucun appel réel n'a été fait (pas de clé) ;
- d'autres surfaces que ce sol gris uni : les réglages ont été ajustés sur ces dix photos, et vérifiés sur des
  scènes dessinées (sol clair, sol à gros grain). Sur une surface à motif, la proposition sera mauvaise — tout
  reste faisable à la main (« Tout retirer », puis toucher chaque leurre).

**Conseil à donner à l'utilisateur** pour de prochaines photos : une surface unie, un doigt d'écart entre deux
leurres, aucun qui en chevauche un autre.

**Décisions laissées à l'utilisateur** (non faites) :
- un leurre sans marque lisible arrive avec un « Modèle » vide, à saisir à la main. L'app pourrait proposer un nom
  descriptif (« Cuillère ondulante rouge et blanc ») pour enregistrer d'un appui — au prix de fiches génériques
  dans le catalogue commun ;
- la grosseur : le ruban à mesurer est sur chaque photo ; l'app pourrait en tirer la longueur de chaque leurre.

## 🪝 Leurres, Phase 2 — « Leurres par photo » (28 décembre 2026)

Branche `claude/youthful-lovelace-nv8sy5`, repartie de `master` (`1a5b7b5`) après la fusion de la PR nº 4.
Décrite dans `CLAUDE.md` (section « 🪝 Leurres », « Phase 2 ») et `DATABASE.md`. L'utilisateur a dit avoir **déjà
des photos de tous ses leurres** : la saisie est donc un import en lot depuis la galerie, pas une prise de vues
en rafale dans l'app.

**Ce qui a été vérifié, et comment** (rien sur un appareil) :

| Vérification | Résultat |
|---|---|
| `npm test` | 627 tests réussis (32 fichiers) |
| `npx tsc --noEmit` | seule l'erreur antérieure d'`ExternalLink.tsx` |
| Script SQL sur un PostgreSQL local (exécuté trois fois, dont une sur une base avec des données) | 117 contrôles : droits de chaque rôle, plafonds, rejeu, reprise des photos ; plafond global essayé avec deux comptes au même instant |
| Fonction `lure-vision` sous Deno, contre les vraies fonctions SQL (PostgREST local) et une doublure du service d'IA | 38 contrôles : qui peut appeler, proposition, « rien à proposer », pannes du service, clé absente ou refusée, plafonds, jamais deux analyses pour rien |
| Scénario navigateur de l'import (vrai écran, vraie fonction, photos réellement stockées) | 112 contrôles : envoi sans données GPS, proposition, vérification, appui en trop, hors-ligne, IA indisponible, clé refusée, script absent |
| Scénario navigateur du catalogue (Phase 1) et scénario hors-ligne du dépôt (`e2e/`) | 158 sur 158 et 25 sur 25 : rien n'a régressé |
| Bundles web et Android | compilés |
| Essai à blanc du script sur le projet Supabase réel (transaction annulée, règles jouées comme de vrais comptes) | réussi ; rien n'est resté (vérifié en lecture seule) |
| Application sur le projet réel (29 décembre 2026) : script, puis fonction `lure-vision` | vérifiée en lecture seule et de l'extérieur — détail dans `CLAUDE.md`, « Relevé du projet réel — Phase 2 » |

Le banc d'essai local (PostgreSQL, PostgREST, Deno, doublure du service d'IA, scénarios Playwright) n'est **pas**
dans le dépôt, comme pour la Phase 1 : il vivait dans le dossier de travail de la session.

**Revue indépendante** (une seconde lecture, sans connaître mes conclusions, avant toute application sur le projet
réel) : rien trouvé dans les règles de la base ni dans la fonction serveur ; neuf constats, tous corrigés et
couverts par un test avant l'application :
- un appui sur « Sauvegarder » pouvait publier la photo SUIVANTE — avec la fiche de la précédente (pendant un
  rendu), ou sans relecture (double appui, serveur rapide) ;
- un rejet lent laissait le formulaire actif : il se rouvrait ou changeait de photo tout seul ;
- une réponse de l'IA perdue après 75 s était redemandée avant que la relecture du brouillon soit appliquée ;
- « leurre à relier introuvable » était pris pour « photo déjà traitée » : la saisie était perdue ;
- la photo d'un leurre créé par le formulaire partait telle quelle si sa préparation échouait ;
- la reprise des photos de la Phase 1 rendait partagée la photo PERSONNELLE d'un leurre lié à la fiche d'un autre ;
- le plafond global pouvait être dépassé d'une unité par deux réservations simultanées ;
- « Réessayer » sur une photo ignorait une analyse peut-être encore en cours ;
- la file d'envoi n'était pas protégée contre un stockage de l'appareil qui n'enregistre plus.

**Ce qui n'a PAS été vérifié** :
- un vrai appel au service d'IA (aucune clé au moment d'écrire) : la qualité des propositions sur de vraies photos
  de leurres et le coût réel par photo sont des estimations ;
- sur un téléphone : la sélection multiple dans la galerie, la préparation des photos (`expo-image-manipulator`,
  orientation des photos prises en portrait, mémoire sur un lot de 40), l'envoi natif d'un lot ;
- ~~l'hypothèse « une photo = un leurre »~~ : infirmée le 29 décembre 2026 par les photos de l'utilisateur — voir
  la section « photos de PLUSIEURS leurres » ci-dessus.

**Pour essayer sur le téléphone**, dans l'ordre :
1. côté serveur : script `supabase/lure_images_migration.sql` et fonction `lure-vision` — **faits le 29 décembre
   2026** (état tenu à jour dans `CLAUDE.md`, « 🛠 Appliquer un changement sur Supabase ») ;
2. la clé d'API de l'IA, créée par l'utilisateur et saisie par lui dans Supabase (Edge Functions › Secrets, nom
   `ANTHROPIC_API_KEY`). Sans elle l'import fonctionne, sans proposition ;
3. une **nouvelle compilation** de l'APK (nouveau module natif `expo-image-manipulator`) — **faite le 30 décembre
   2026** : build `c7c14fa3` du commit `4fddb37` (voir « Compiler l'APK Android (EAS) ») ;
4. Réglages › Mes leurres › « Ajouter par photos » — pour ses photos de groupe : « Photos de plusieurs leurres ».
   À relever pendant l'essai : la durée de « Recherche des leurres… », si les cadres tombent bien sur les leurres
   et si les appuis agissent au bon endroit, la tenue avec une photo de pleine définition.

**Limites connues**
- Une photo écartée reste dans le bucket (aucune suppression depuis l'app) ; elle n'est plus listée nulle part.
- Web : la copie locale d'une photo en attente ne survit pas au rechargement de la page.
- Pas de bouton pour redemander l'IA sur une photo dont la proposition existe déjà (on corrige à la main).

## ⚠️ Fusion du 22 décembre 2026 avec le catalogue commun de leurres

La branche `claude/youthful-lovelace-nv8sy5` réunit maintenant **ce chantier en entier** (jusqu'à son dernier
commit `3ae91be`, corrections de la troisième revue comprises — seconde fusion : commit `eeea47d`)
**et le catalogue commun de leurres** (Phase 1, décrit dans `CLAUDE.md`, section « 🪝 Leurres »). C'est elle
qui sert à compiler l'APK. `claude/affectionate-curie-utsmwc` est figée : toute suite se fait sur la branche réunie.

Ce qui a changé pour ce chantier dans la fusion :

- **Leurres : une seule liste pour toute l'app, par `useLureBox()`** (`lib/hooks/useLureBox.ts`). Les fonctions
  `watchLures`, `loadLuresWithCache`, `loadUserLures`, `createUserLure` et `attachLurePhoto` n'existent plus ;
  les écrans (prise, détail, voyage, planification, Mes leurres) n'ont plus leur propre copie de la liste ni
  leur propre `LureFormModal` : le sélecteur `LurePicker` gère la création.
- Les garanties de ce chantier sont conservées, et testées dans `__tests__/lureBox.test.tsx` et
  `__tests__/lureStorage.test.ts` : liste jamais vidée par une panne, leurre créé sans réseau / sans session /
  sans réponse gardé sur l'appareil puis envoyé sans doublon (`syncPendingLures`, appelé aussi par
  `lib/syncEngine.ts` — cela traite R-S4 pour les leurres), photo envoyée après la création et jamais annoncée
  à tort, retrait d'un leurre en attente sans serveur, double appui sans doublon.
- **Photos de leurres : bucket public `lure-media`**, plus `catch-media`. Sur le projet Supabase réel,
  `catch-media` est **privé** et n'accepte un envoi que dans `<userId>/…` : l'envoi vers `lures/<userId>/…`
  y était refusé. `uploadFileToStorage` prend maintenant le bucket en paramètre.
- `catch-media` privé avait une autre conséquence : `catch-detail.tsx` affichait les photos de prises par
  `getPublicUrl`, qui ne fonctionne que pour un bucket public → une photo de prise envoyée ne pouvait pas
  s'afficher. **Corrigé dans cette branche** : adresses signées (`lib/catchMedia.ts`,
  `lib/hooks/useCatchMediaUrls.ts`), le bucket reste privé. À relire avec le constat R-C2 (photos du détail).
- Gardes de navigation (`login`, `(tabs)/_layout`) : la version de ce chantier a été gardée telle quelle.
- Vérifications faites sur la branche réunie après la SECONDE fusion (commit `eeea47d`, 22 décembre 2026) :
  `npx tsc --noEmit` (seule l'erreur antérieure d'`ExternalLink.tsx`) ; `npm test` : **25 fichiers, 479 tests
  réussis** ; `e2e/offline-scenario.mjs` : **25 vérifications sur 25** ; exports web et Android réussis ; scénario
  navigateur des leurres contre un vrai PostgreSQL + PostgREST (hors dépôt) : 158 vérifications sur 158, dont
  « créer un leurre hors-ligne → envoyé au retour du réseau, sans doublon ». Rien n'a été vérifié sur un appareil.
- Ce que la seconde fusion a tranché (les deux points « à reprendre sur le code combiné » de la note de portage) :
  - **R-L1** : le formulaire de leurre se réarme dès que l'enregistrement rend la main (`finally`), l'écran le
    ferme en cas de succès et le garde ouvert, avec sa saisie, en cas d'échec ; `createLure` rend la main dès que
    le leurre existe (la photo part ensuite) ; les écritures du cache des leurres passent par une seule file
    (`lib/lureStorage.ts`), dans l'ordre.
  - **Leurres créés hors-ligne** : poussés par le moteur à CHAQUE passage, comme les voyages
    (`EngineResult.luresPending`, travail secondaire réessayé tant qu'il en reste).
  - **Photos du détail d'une prise** : la version du serveur s'affiche par son adresse signée ; tant que cette
    adresse n'est pas connue (elle se demande au serveur), le fichier local de la file sert de repli.
- **Piège rencontré** : `npx expo export` réutilise le cache de Metro même quand `EXPO_PUBLIC_SUPABASE_URL` change.
  Après un export sans la variable, l'export « faux serveur » gardait l'adresse réelle (l'app restait sur l'écran de
  connexion, 3 vérifications sur 25). Ajouter `--clear` à la commande d'export du scénario navigateur.

## Objectif fixé par l'utilisateur

Revue complète de l'app, en particulier la carte et le mode hors-ligne, puis correction.
Quatre exigences : (1) l'app se charge hors-ligne, (2) la carte et les marqueurs
fonctionnent, (3) on peut enregistrer une prise, (4) la synchronisation repart au retour du réseau.

## Causes racines trouvées

L'app était « en ligne d'abord » : le repli local ne se déclenchait que si le téléphone
annonçait *aucun réseau*. Avec un signal faible (connecté, mais rien ne passe), presque
tout attendait le réseau sans limite de temps.

| # | Défaut | Où |
|---|---|---|
| 1 | Aucun timeout sur les appels Supabase → écrans figés sur un indicateur de chargement | partout |
| 2 | Entrée dans l'app liée au rafraîchissement du jeton (jusqu'à ~60 s de réessais) et à `isConnected === false` → renvoi vers le login avec un signal faible | `AuthContext`, `(tabs)/_layout`, `login` |
| 3 | **L'écran de login reste monté sous les onglets** (route initiale de la pile) et redirigeait vers l'accueil à chaque changement de session ou de réseau → l'écran ouvert (formulaire de prise en cours) était fermé, saisie perdue | `app/login.tsx` |
| 4 | File d'attente lue au début d'une synchro et réécrite à la fin → une prise saisie *pendant* la synchro était effacée | `lib/offlineSync.ts` |
| 5 | La synchro n'était tentée qu'une fois, à l'instant du retour du réseau, quand l'OS n'a pas encore validé l'accès internet → abandon, jamais de réessai | `SyncManager` dans `app/_layout.tsx` |
| 6 | Un envoi de photo sans timeout laissait le verrou de synchro bloqué pour toute la session ; les photos en échec étaient abandonnées | `lib/offlineSync.ts` |
| 7 | Envoi des photos impossible sur React Native : supabase-js met le Blob dans un FormData que la couche réseau native refuse (« Unrecognized FormData part ») ; erreur avalée | `lib/uploadMedia.ts` |
| 8 | Une requête partie sans jeton valide reçoit « 0 ligne » sans erreur (RLS) → cette liste vide écrasait le cache local | écrans + `lib/catchCache.ts` |
| 9 | Hors-ligne, la liste des leurres était remplacée par une liste vide et le cache détruit | `lib/lureStorage.ts` |
| 10 | Carte : voile qui bloquait les gestes à chaque chargement ; recadrage à chaque retour sur l'onglet ; sur web la carte était détruite et recréée, et sa feuille de style venait d'un CDN | `map.tsx`, `map.web.tsx` |
| 11 | Les prises saisies hors-ligne n'apparaissaient nulle part avant d'être synchronisées | écrans |
| 12 | Doublon possible : un envoi dont la réponse se perdait était réinséré | `log-catch.tsx`, synchro |

## Nouvelle architecture (« local d'abord »)

```
écran ──lit──▶ lib/catchStore.ts ──▶ cache serveur (AsyncStorage) + file d'attente
écran ──écrit─▶ lib/offlineQueue.ts (file, verrou)  ──▶ lib/offlineSync.ts ──▶ Supabase
                                         ▲
                              lib/syncEngine.ts (QUAND synchroniser)
```

| Fichier | Rôle |
|---|---|
| `lib/net.ts` | `isOnline()` (internet utilisable) vs `mayReachNetwork()` (un réseau existe : la synchro tente quand même) ; `withTimeout`, `fetchWithTimeout`, `isNetworkError` |
| `lib/supabase.ts` | `supabaseFetch` : timeout sur chaque requête + refus local des requêtes de données sans session ; `readStoredAuthUser()` (identité locale, sans réseau) ; URL/clé surchargeables par `EXPO_PUBLIC_SUPABASE_URL` / `EXPO_PUBLIC_SUPABASE_ANON_KEY` |
| `lib/uuid.ts` | UUID créé sur l'appareil = clé primaire de la prise → envoi rejouable sans doublon (erreur 23505 traitée comme un succès) |
| `lib/offlineQueue.ts` | File d'attente : toute modification relit et réécrit sous verrou ; migration de l'ancien format ; médias locaux |
| `lib/offlineSync.ts` | Un passage de synchro : prise, puis médias, puis météo rétroactive ; erreur réseau = on arrête et on réessaiera ; refus serveur = élément « bloqué », conservé |
| `lib/syncEngine.ts` | Déclencheurs : changement réseau, premier plan, ajout à la file, session disponible, réessais 15 s → 5 min |
| `lib/catchStore.ts` + `lib/hooks/useCatches.ts` | Source unique des prises pour accueil, carte, stats, détail |
| `lib/tripStorage.ts` | Voyages : lecture locale instantanée, envoi en arrière-plan, `refreshTripsFromServer()` |
| `lib/lureStorage.ts` + `lib/hooks/useLureBox.ts` | Leurres : cache jamais vidé sur échec, création possible hors-ligne (`pending`, `syncPendingLures`) — depuis la fusion du 22 décembre, les écrans passent par `useLureBox()` (voir ci-dessous) |
| `lib/uploadMedia.ts` | Envoi natif en flux (`expo-file-system` `createUploadTask`) ; Blob sur web |
| `contexts/AuthContext.tsx` | `sessionStatus` : `loading / active / restoring / expired / signedOut` ; `cachedUserId` effacé seulement par une déconnexion explicite |
| `components/SyncStatusBanner.tsx` | Bandeau « n prises en attente » / « session expirée » |

Règles à respecter dans tout nouveau code :
- un écran ne lit jamais les prises dans Supabase directement : `useCatches()` ;
- enregistrer une prise = `enqueueCatch()` (jamais d'insert direct depuis un écran) ;
- ne pas utiliser `supabase.auth.getSession()` pour connaître l'utilisateur hors-ligne
  (elle déclenche un rafraîchissement réseau) : `useAuth().cachedUserId` ou `readStoredAuthUser()` ;
- la garde `isFocused` dans `app/login.tsx` ne doit pas être retirée (défaut n° 3).

## Deuxième revue complète (après la compilation de l'APK)

Faite après le commit `e6bf32f` (celui de l'APK installé). **Aucune de ces corrections
n'est dans cet APK** : il faut recompiler pour les avoir sur le téléphone.

« Test » = un test de régression de `__tests__/` couvre le défaut (pour A2, C1, C2, C3 et
L1, il a été vérifié que ce test échoue sur l'ancien code). « Raisonné » = établi en
lisant le code ou la bibliothèque, sans test. Rien n'a été vérifié sur un appareil.

| # | Défaut | Preuve | Commit |
|---|---|---|---|
| S1 | Une photo en échec retenait l'envoi de **toutes les prises suivantes** | Test | `f66f98a` |
| S2 | Une photo était marquée « refusée » après de simples coupures réseau | Test | `f66f98a` |
| S3 | Envoi natif : une photo refusée par le serveur disparaissait sans trace | Test | `f66f98a` |
| S4 | Délai fixe sur l'envoi d'une photo : un envoi lent mais qui avance était annulé | Test | `f66f98a` |
| S5 | La météo à compléter n'était gardée qu'en mémoire (perdue au redémarrage) | Test | `f66f98a` |
| S6 | Une prise en attente supprimée pendant son envoi revenait du serveur | Test | `f66f98a` |
| S8 | iOS : chemins absolus des photos invalides après une mise à jour de l'app | Raisonné | `f66f98a` |
| S9 | Android : tout le cache des prises dans une seule ligne AsyncStorage (taille limitée) | Test | `f66f98a` |
| M1 | Android : annuler le calendrier du filtre de la carte appliquait la date du jour | Test | `efed6c0` |
| M2 | Toucher un groupe serré de marqueurs ne l'ouvrait jamais | Test | `efed6c0` |
| M3 | Prises au même endroit : une seule atteignable | Test | `efed6c0` |
| M4 | Carte : tous les marqueurs recalculés et affichés à chaque geste | Test | `efed6c0` |
| W1 | Web : filtre de dates décalé d'un jour (UTC / local) | Test du calcul commun | `efed6c0` |
| A2 | Chaque prise saisie depuis un voyage empilait une copie de tous les onglets | Test | `56c41e5` |
| C1 | Double appui sur « Enregistrer » = deux prises | Test | `56c41e5` |
| C2 | Prise saisie après coup : météo du mauvais moment (jour UTC + heure locale ; repli sur la météo actuelle) | Test | `56c41e5` |
| C3 | Android : annuler le calendrier du formulaire ouvrait quand même l'heure | Test | `56c41e5` |
| C4 | Photo ajoutée en modification : perdue sans message si l'envoi échouait | Raisonné | `56c41e5` |
| C5 | « Dupliquer » rejoué après une réponse perdue = deux copies | Raisonné | `56c41e5` |
| A1 | Unités changées hors-ligne écrasées au lancement suivant par le profil | Test | `f236b1f` |
| A4 | Android : « retour » sur l'accueil ramenait à l'écran de connexion | Raisonné | `f236b1f` |
| T1 | Voyages communs à l'appareil : un second compte voyait ceux du premier, et ses envois étaient refusés | Test | `f236b1f` |
| T2 | « Relancer ce voyage » pendant un voyage : l'ancien restait « en cours » sur le serveur et revenait | Test | `f236b1f` |
| T3 | Double appui sur la prise rapide / le démarrage rapide = doublon | Raisonné | `f236b1f` |
| L1 | **Créer un leurre depuis le formulaire de prise échouait dès que l'on était en ligne** (champ du formulaire envoyé comme colonne) — défaut d'origine | Test | `f236b1f` |
| L2 | « Mes leurres » : hors-ligne avec session expirée, « Sauvegarder » ne faisait rien | Raisonné | `f236b1f` |
| L3 | Photo d'un leurre créé depuis le formulaire de prise : ignorée | Test de la fonction (pas des écrans) | `f236b1f` |
| ST1 | Stats : meilleure journée calculée en UTC et affichée avec un jour de retard | Test | `f236b1f` |
| ST2 | Stats : prises de nuit (minuit à 5 h) dans aucune tranche horaire | Test | `f236b1f` |

Nouveaux modules : `lib/weatherHistory.ts`, `lib/catchWeather.ts`, `lib/mapClusters.ts`,
`lib/statsMath.ts`, `lib/hooks/useQueueSummary.ts`.

### Constaté, non corrigé

- « Site prometteur » compte comme une prise et comme une espèce dans les statistiques et
  le résumé de l'accueil (choix de produit à confirmer).
- Espèces personnalisées, espèces actives et couleurs des marqueurs : propres à l'appareil
  (ni par compte, ni synchronisées).
- Modifier ou supprimer un leurre exige le réseau (un leurre en attente peut être retiré).
- Un lien profond portant des jetons est accepté tel quel par `setSession` (durcissement).
- `createZone` peut créer une zone en double si la réponse se perd (pas d'identifiant client).
- Détail d'une prise : une modification qui ne touche aucune ligne (prise supprimée
  ailleurs) est annoncée comme réussie ; l'écran se corrige au rafraîchissement suivant.

## Troisième revue, indépendante (sur le code du second APK)

Faite sur le commit `89fbeca` (celui du second APK, build `662669be`) par cinq relecteurs
indépendants, un par domaine (mise à jour par-dessus l'app installée, synchronisation,
carte native, saisie d'une prise, voyages / réglages / leurres), chacun suivi d'un
vérificateur chargé de RÉFUTER ses constats, tests temporaires à l'appui.

Résultat : 24 constats (21 distincts), **23 confirmés, 1 incertain, aucun réfuté, aucun de
gravité haute**. Aucun n'empêchait les quatre exigences avec l'app au premier plan ;
plusieurs se voyaient sur le terrain (R-C1, R-C2, R-M1, R-S5).

**Corrigés et poussés** : commits `2584f83` à `09f7ca8` (29 commits). **Aucune de ces
corrections n'est dans l'APK `662669be`.** Chaque lot a été écrit par un agent, puis
contre-vérifié par un second chargé de le prendre en défaut : 20 correctifs jugés
solides, 3 incomplets, 1 défectueux, tous repris dans les commits « suites de la
contre-vérification ». Rien n'a été vérifié sur un appareil.

« Origine » : R = régression (cela marchait dans l'APK d'origine `e6bf32f`), I = correction
incomplète de la deuxième revue, A = antérieur au chantier de la deuxième revue.

| # | Constat | Gravité | Origine | État | Commits |
|---|---|---|---|---|---|
| R-S1 | File : un élément « prise envoyée, plus rien à envoyer » (app tuée juste après la dernière photo) n'était jamais retiré → « 1 restant » permanent, réessais sans fin | faible | R | Corrigé (test) | `79db3a7`, `f25905a` |
| R-S2 | Météo à compléter : abandonnée après 8 échecs, y compris de simples coupures réseau | moyenne | I | Corrigé (test) : jamais abandonnée pour une panne ; oubliée après 30 jours | `8ca2211`, `8c90995` |
| R-S3 | Prise en attente supprimée : aucun passage demandé, suppression serveur non réessayée, envoi « en vol » non noté → la prise pouvait revenir | faible | I | Corrigé (test) | `d326798`, `f25905a` |
| R-S4 | Voyages et leurres modifiés hors-ligne : non renvoyés par les réessais du moteur | faible | A | Corrigé pour les VOYAGES (test). Leurres et unités : non (voir plus bas) | `d5bcc0e`, `8c90995`, `f25905a` |
| R-S5 | Android : aucun passage ne DÉMARRE tant que l'app est en arrière-plan (minuteurs JS suspendus) | moyenne | A | Atténué : le passage part sans minuteur quand l'app n'est pas au premier plan. Un processus gelé ou tué par Android ne synchronise pas ; le retour au premier plan le fait | `850ed9a` |
| R-S6 | Météo historique d'une prise vieille de 16 à 17 jours : période demandée trop courte | faible | A | Corrigé (test) | `2584f83` |
| R-T1 | Voyages d'une installation utilisée avec deux comptes : une ligne de l'autre compte faisait refuser TOUT l'envoi | faible | I | Corrigé (test, refus du serveur modélisé) : envoi un par un ; un voyage n'est retiré de l'appareil que sur preuve (23505) | `f6f485a`, `73ae1f3` |
| R-T2 | Voyage laissé « en cours » sur le serveur par un ancien build : redevenait le voyage actif | faible | A | Corrigé (test) : les voyages se suivent, un seul peut rester en cours | `ce50b13` |
| R-T3 | Une lecture du serveur commencée avant un changement local de voyage pouvait l'écraser | faible | A | Corrigé (test) ; une seule réconciliation à la fois | `1b6278c`, `73ae1f3` |
| R-L1 | « Mes leurres » : « Sauvegarder » sans effet tant qu'un envoi précédent est en cours | faible | R | **NON corrigé ici** : la fusion réécrit ce formulaire (voir la note de portage) | — |
| R-C1 | GPS : la recherche abandonnait après ~17 s et une position arrivée ensuite était ignorée | moyenne | A | Corrigé (test) : le formulaire continue d'écouter | `e130c44` |
| R-C2 | Détail d'une prise : ses photos disparaissaient dès que la prise était synchronisée ; une photo refusée n'était jamais montrée | moyenne | A | Corrigé (test) : la vignette locale reste jusqu'à l'arrivée de la version du serveur | `007b236`, `09f7ca8` |
| R-C3 | Android : dialogues de date et d'heure remis à leur valeur de départ par tout nouveau rendu | faible | A | Corrigé (test du côté JS) : dialogues ouverts par un appel | `937068d`, `285c04b`, `8236358` |
| R-C4 | `router.back()` après une attente, sans vérifier que l'écran est toujours au premier plan | faible | A | Corrigé (test) | `7f5e219`, `d525878`, `09f7ca8` |
| R-C5 | Météo d'un autre moment ou d'un autre lieu conservée quand la nouvelle recherche échoue | faible | I | Corrigé (test) ; comparaison à la minute | `7019bcd`, `83803e5`, `09f7ca8` |
| R-C6 | Détail : profondeur saisie avec une virgule tronquée | faible | A | Corrigé (test) | `6bfddf4` |
| R-M1 | Android : pastilles de groupe dessinées à 52 pixels PHYSIQUES (un tiers de la taille voulue) | moyenne | A | Corrigé (test des options de capture ; rendu à constater sur téléphone) | `85061a3` |
| R-M2 | Android (nouvelle architecture) : épingles en vue personnalisée dessinées dans une image de 100 × 100 px → rognées et décalées | faible | A | Corrigé (test des tailles ; rendu à constater sur téléphone) : vue ajustée au carré de 100 px, par défaut | `a086dc5`, `8aedf39` |
| R-M3 | (incertain) Groupe impossible à ouvrir si la carte refuse de zoomer autant que demandé | faible | I | Durci (test) : au second appui, ses prises défilent dans la fiche | `ad3af04`, `8aedf39` |
| R-M4 | Android : calendrier du filtre de dates réinitialisé par tout nouveau rendu | faible | A | Corrigé (test) | `ab2b3c0` |
| R-M5 | « Ma position » dézoomait un peu plus à chaque appui | faible | R | Corrigé (test) | `c3ba769` |

Nouveaux modules : `lib/androidDateTimePicker.ts` (dialogues de date et d'heure d'Android
ouverts par un appel), `lib/deletedPending.ts` (suppressions à rejouer sur le serveur),
`lib/storedList.ts` (petite liste persistée). Nouveautés notables : `watchFirstPosition`
(`lib/locationSafe.ts`), `markerSettings` (`components/MarkerIconFactory.tsx`), champs
`weatherLeft` / `deletionsLeft` du résultat d'un passage et `tripsPending` du résultat du
moteur, faux serveur de test avec propriété des lignes (`ownerColumn`) et réponse retenue
(`onResponse`).

### Carte Android : ce qui a été décidé sans appareil

- **Pastilles de groupe** : capturées à la taille réelle de la vue (elles étaient réduites
  à 52 px). Elles seront donc environ trois fois plus grandes qu'avant : c'est la taille
  prévue à l'origine.
- **Épingle d'une prise** : par défaut, la vue personnalisée d'origine, dessinée dans un
  carré de 100 pixels (plus rien de coupé, pointe sur la position, taille d'origine
  jusqu'à une densité d'écran d'environ 3,2 ; un peu plus petite au-delà). Le dessin par
  une IMAGE (taille exacte partout) existe et est testé, mais reste désactivé :
  `markerSettings.androidPinsAsImages` dans `components/MarkerIconFactory.tsx`. À
  n'activer qu'après essai : la carte montre un instant son épingle par défaut la
  première fois qu'une couleur apparaît.

### Remarques des contre-vérifications laissées telles quelles (toutes mineures)

- Leurres créés hors-ligne et unités changées hors-ligne : pas renvoyés par le moteur
  (les leurres partent à l'ouverture d'un écran qui les liste ; les unités au lancement
  suivant). Volontairement non branché : la couche leurres change avec la fusion.
- Voyage, prise rapide : la fraîcheur d'une position est comparée à l'heure du GPS, pas à
  l'horloge du téléphone (sans effet si l'horloge est à l'heure).
- « Ma position » alors que la carte n'a encore rapporté aucune région : un léger zoom au
  second appui (ne s'accumule pas).
- Carte : chaque pastille de groupe distincte reste en mémoire pour la session (150 à
  265 Ko selon l'écran). À surveiller avec plusieurs centaines de prises.
- Android : la première fois qu'une image de pastille est décodée, la carte montre un
  instant son épingle par défaut (désormais à la teinte de l'espèce, plus en rouge).
- Voyages : les incréments « début de modification » du compteur de changements n'ont pas
  de test propre (ceux de fin en ont).
- App tuée entre les deux écritures qui suivent « Supprimer » sur une prise en attente :
  la prise est envoyée, puis supprimée du serveur au passage suivant.

### Note de portage : fusion avec la branche des nouvelles fonctionnalités

Une autre session fusionne cette branche avec la branche des nouvelles fonctionnalités
(catalogue de leurres, photos par adresses signées). Elle a pris l'état `7f5c212` ; les
29 commits suivants sont à fusionner une seconde fois. Ils sont rangés en deux groupes :

1. **`2584f83` à `8236358` (19 commits) — fichiers que `master` n'a pas modifiés** depuis
   l'ancêtre commun `7ca3130` : `lib/offlineSync.ts`, `lib/syncEngine.ts`,
   `lib/offlineQueue.ts`, `lib/catchStore.ts`, `lib/weatherHistory.ts`,
   `lib/tripStorage.ts`, `lib/androidDateTimePicker.ts`, `lib/deletedPending.ts`,
   `lib/storedList.ts`, `app/(tabs)/map.tsx`, `components/MarkerIconFactory.tsx`,
   `package.json` (délai des tests) et leurs tests. Fusion sans conflit attendue, sauf si
   la résolution de la première fusion a retouché ces fichiers.
2. **`e130c44` à `09f7ca8` (10 commits) — fichiers que la fusion réconcilie** :
   `app/log-catch.tsx`, `app/catch-detail.tsx`, `app/(tabs)/trip.tsx`, `lib/i18n.ts`
   (plus `lib/locationSafe.ts` et des tests, sans recouvrement). Points d'attention :
   - `app/catch-detail.tsx` : les vignettes locales (`pendingMedia`, `localMedia`)
     s'affichent à côté des médias du serveur ; la dé-duplication se fait par identifiant
     de média. La transformation « ligne du serveur → adresse affichable » n'a pas été
     touchée : c'est là que vont les adresses signées de l'autre branche.
   - Android : `<DateTimePicker>` n'est plus rendu dans le formulaire, le détail ni la
     carte ; les trois passent par `lib/androidDateTimePicker.ts`. iOS garde le composant.
   - `lib/i18n.ts` : clés ajoutées `log.gpsStillSearching`, `detail.mediaWaiting`,
     `detail.mediaRefused` ; `trip.gpsNotFound` reformulée. Garder les deux côtés.

À reprendre sur le code combiné, parce que la couche leurres y est réécrite :

- **R-L1** : quels que soient les garde-fous gardés, le formulaire de leurre doit toujours
  se fermer (ou se réarmer) quand il remet ses données, et les sauvegardes doivent
  s'enchaîner une à une (elles relisent et réécrivent le même cache local).
- **Leurres créés hors-ligne** : à faire pousser par le moteur à chaque passage, comme
  les voyages (`lib/syncEngine.ts`, étape « secondaire » ; un échec = travail restant).

Après la fusion : `npx tsc --noEmit`, `npm test` (450 tests sur cette branche), le
scénario navigateur (25 vérifications), `npx expo export -p android`. Un seul build EAS,
depuis la branche combinée, une fois tout intégré.

## État de la vérification

| Vérification | État |
|---|---|
| `npx tsc --noEmit` | OK (seule erreur : `components/ExternalLink.tsx`, antérieure au chantier — les types de routes ne sont pas générés hors d'un `expo start`) |
| `npm test` (Jest, 25 fichiers dans `__tests__/`) | **450 tests réussis** (au commit `09f7ca8`, cache de transformation vide puis rempli), dont l'écran de carte natif (`map.tsx`, carte Google simulée), le formulaire de prise, le détail d'une prise, la prise rapide et l'envoi natif des photos |
| Scénario navigateur `e2e/offline-scenario.mjs` | **25 vérifications sur 25** (relancé au commit `09f7ca8`) |
| Bundle Android (`npx expo export -p android`) | OK au commit `09f7ca8` : le code mobile se compile (ne prouve pas son comportement à l'exécution) |
| Appareil Android / iOS réel | **Jamais testé.** Aucun émulateur dans l'environnement de travail |

### Ce que le scénario navigateur prouve

L'app réelle (export web) tourne contre un faux serveur Supabase (`e2e/mock-supabase.mjs`)
qui applique les mêmes règles que le vrai (chacun ses lignes, clé primaire unique) et
permet d'injecter des pannes.

| Exigence | Vérifié |
|---|---|
| Se charge hors-ligne | Serveur injoignable **et** jeton expiré : données affichées en ~350 ms, pas de renvoi vers le login, aucun indicateur de chargement bloqué. Jeton révoqué : l'app reste utilisable et invite à se reconnecter |
| Carte et marqueurs | Un marqueur par prise ; les prises non envoyées y figurent ; la carte n'est plus recréée ni recadrée au changement d'onglet ; feuille de style embarquée (aucun CDN) |
| Enregistrer une prise | ~30 ms, serveur joignable ou non ; visible aussitôt à l'accueil (« En attente »), sur la carte et dans Réglages ; son détail s'ouvre |
| Synchronisation au retour | Serveur de retour sans aucun signal du navigateur : envoyée en 3 s. Mode avion levé : 0,5 s. Insertion rejouée après deux réponses perdues : une seule ligne. Aucun doublon |
| Divers | Un rafraîchissement du jeton ne ferme plus le formulaire en cours ; aucune requête de données n'est partie sans session |

Limite de cette preuve : c'est la version **web**. Elle partage toute la logique (file,
synchro, magasin, authentification, écrans) avec le mobile, mais pas la carte native
(`react-native-maps`), ni l'envoi natif des photos, ni la détection réseau d'Android.

### Relancer le scénario navigateur

```bash
node e2e/mock-supabase.mjs
```
```bash
EXPO_PUBLIC_SUPABASE_URL=http://localhost:54321 EXPO_PUBLIC_SUPABASE_ANON_KEY=test-anon-key npx expo export -p web --clear --output-dir /tmp/dist-e2e
```
```bash
node e2e/static-server.mjs /tmp/dist-e2e 8081
```
```bash
node e2e/offline-scenario.mjs
```
Playwright n'est pas une dépendance du projet (chargé par `require`, installation globale).
Les captures d'écran vont dans `e2e/shots/` (ignoré par git).

## Compiler l'APK Android (EAS)

L'utilisateur installe des APK du profil `preview` (distribution interne), tous signés
avec la clé EAS par défaut du projet `@nitram54/PecheLog` : un nouvel APK `preview`
s'installe **par-dessus** l'app existante, données locales conservées.

- Un jeton Expo (compte de service « Claude », admin du compte `nitram54`) est enregistré
  comme secret réseau de l'environnement cloud « Maison » pour `api.expo.dev`. Le proxy
  l'injecte ; le CLI a seulement besoin d'une valeur fictive :
  ```bash
  EXPO_TOKEN=proxy-injected npx eas-cli build -p android --profile preview --non-interactive --no-wait
  ```
- Les clés `EXPO_PUBLIC_GOOGLE_MAPS_KEY` et `EXPO_PUBLIC_OPENWEATHER_API_KEY` sont dans
  l'environnement EAS `preview` (aussi `production` et `development`).
- **Ne pas compiler sans jeton valide** (consigne de l'utilisateur) : pas de compilation
  locale signée avec une autre clé, qui obligerait à désinstaller l'app et perdrait les
  prises non synchronisées.
- Compilation du commit `e6bf32f` : build `5d159bed-c1de-460c-9c9e-3da1a89be052`
  (https://expo.dev/accounts/nitram54/projects/PecheLog/builds/5d159bed-c1de-460c-9c9e-3da1a89be052).
  **Cet APK ne contient pas les corrections de la deuxième revue** (voir plus haut).
- Compilation du commit `89fbeca` (22 décembre, accord de l'utilisateur) : build
  `662669be-716c-4494-95d1-9e3d0e82cf50`, réussi
  (https://expo.dev/accounts/nitram54/projects/PecheLog/builds/662669be-716c-4494-95d1-9e3d0e82cf50).
  Il contient les corrections de la deuxième revue, **pas celles de la troisième**.
  Le fichier APK expire le 5 janvier 2027.
- Compilation du commit `3eb15a6` (22 décembre, branche réunie `claude/youthful-lovelace-nv8sy5`, accord de
  l'utilisateur) : build `2ecc385e-e838-4cdf-b88a-bf280cb6d101`, réussi en 14 minutes
  (https://expo.dev/accounts/nitram54/projects/PecheLog/builds/2ecc385e-e838-4cdf-b88a-bf280cb6d101).
  Il contient la refonte hors-ligne jusqu'à `2584f83`, le catalogue commun de leurres (Phase 1) et les photos
  de prises par adresses signées. Il ne contient **ni** les corrections de la troisième revue **ni** le commit
  `873c072` (écritures du cache des leurres faites l'une après l'autre). Le fichier APK expire le 5 janvier 2027.
- Compilation du commit `5aa4162` (23 décembre, branche réunie après la seconde fusion, accord de l'utilisateur) :
  build `f4a2708a-b908-49b0-bc7b-e5eae82e6f12`, réussi en 13 minutes
  (https://expo.dev/accounts/nitram54/projects/PecheLog/builds/f4a2708a-b908-49b0-bc7b-e5eae82e6f12).
  Refonte hors-ligne complète (corrections de la troisième revue comprises), catalogue commun de leurres
  (Phase 1), photos de prises par adresses signées. Le fichier APK expire le 6 janvier 2027.
- Compilation du commit `4fddb37` (30 décembre 2026, 03 h 25 UTC, branche `claude/youthful-lovelace-nv8sy5`, accord
  de l'utilisateur) : build `c7c14fa3-471c-46c9-829d-12c74c7d90fe`, réussi en 13 minutes et demie
  (https://expo.dev/accounts/nitram54/projects/PecheLog/builds/c7c14fa3-471c-46c9-829d-12c74c7d90fe).
  **C'est l'APK de référence** : tout ce qui précède, plus les « Leurres par photo » (Phase 2) — import en lot,
  découpe d'une photo de plusieurs leurres, vérification des propositions. Premier APK avec le module natif
  `expo-image-manipulator`. Même clé de signature : il s'installe par-dessus l'app existante.
  Le fichier APK expire le 13 janvier 2027. Vérifié ici : l'état « terminé » rapporté par Expo ; le fichier
  lui-même n'a pas pu être téléchargé depuis cette session (hôte `expo.dev` non ouvert sur l'environnement).
- Le même jeton Expo est aussi enregistré sur l'environnement cloud « PecheLog » (celui de la branche réunie).
- Pas d'autre compilation depuis `claude/affectionate-curie-utsmwc` (branche figée à `3ae91be`) : le prochain
  build part de la branche réunie, qui contient maintenant les correctifs de la troisième revue.
- Ne pas lancer une nouvelle compilation sans l'accord de l'utilisateur (son quota EAS).

## Reste à faire

0. ~~Fusionner une seconde fois cette branche dans la branche combinée~~ — **fait** (commit `eeea47d`, voir
   le haut de ce fichier), et ~~compiler un APK depuis la branche combinée~~ — **fait** (build `f4a2708a`,
   commit `5aa4162`).
1. **Tester sur un téléphone** avec l'APK `f4a2708a` (l'ancien `662669be` suffisait pour les trois premiers points ;
   sur Android, lever le mode avion depuis le volet des réglages rapides, l'app restant
   affichée, ou revenir dans l'app : voir R-S5), en priorité :
   - démarrage en mode avion après plus d'une heure d'inactivité ;
   - saisie avec 1 barre de signal, puis retour du réseau ;
   - envoi d'une photo — le nouvel envoi natif (`expo-file-system`) n'a jamais tourné sur un appareil ;
   - carte native : marqueurs, prise en attente, bouton « tout voir », plus de recadrage automatique.
2. Décider du fond de carte hors-ligne (voir les limites ci-dessous).
3. Ce fichier peut être supprimé une fois ces points traités : `CLAUDE.md` décrit
   maintenant la nouvelle architecture (section « Mode hors-ligne »).

## Limites connues, non traitées

- **Fond de carte hors-ligne** : les marqueurs s'affichent toujours, mais les tuiles
  dépendent de ce que Google/Apple Maps a gardé en mémoire. Une vraie carte hors-ligne
  demande un fournisseur de tuiles (les conditions d'OpenStreetMap interdisent le
  téléchargement en masse) et des essais sur appareil.
- **Modifier / supprimer / dupliquer une prise déjà synchronisée** exige toujours le réseau
  (lecture seule hors-ligne). Une prise en attente peut être supprimée.
- **Web** : pas de service worker, donc la page ne se recharge pas sans réseau ; sur web
  les photos d'une prise en attente sont perdues si la page est rechargée avant l'envoi.

## À signaler à l'utilisateur

- `app/login.tsx` contient l'adresse et le mot de passe d'un compte de test en clair
  (bouton affiché en développement seulement, mais présents dans le dépôt).
- L'ajout de `jest` / `jest-expo` a fait monter de quelques versions correctives des
  paquets d'outillage `@expo/*` dans `package-lock.json` (aucune bibliothèque d'exécution).
- Aucune migration SQL n'est nécessaire (`catches.id`, `catch_media.id` et `user_lures.id`
  acceptaient déjà un UUID fourni). `DATABASE.md` a seulement été complété : la colonne
  `user_lures.photo_url`, utilisée par l'app et présente sur le serveur, n'y figurait pas.
