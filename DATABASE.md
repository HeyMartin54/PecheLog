# DATABASE.md — PêcheLog : Schéma de base de données

> Schéma SQL pour Supabase (PostgreSQL).
> Copier dans Supabase > SQL Editor > New Query > Run
>
> **Ordre d'exécution obligatoire :**
> 1. Tables (`profiles`, `maps`, `catches`, `catch_media`, `map_shares`)
> 2. Triggers (`on_auth_user_created` sur `auth.users`, `on_profile_created` sur `profiles`)
> 3. Row Level Security (RLS)
> 4. Fonctions utilitaires
>
> Les triggers utilisent `DROP TRIGGER IF EXISTS` pour être sûrs à ré-exécuter.

---

## Tables

### profiles — Profils utilisateurs
```sql
CREATE TABLE profiles (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  display_name TEXT,
  avatar_url TEXT,
  preferred_species TEXT[] DEFAULT '{}',
  preferred_lures TEXT[] DEFAULT '{}',
  preferred_lakes TEXT[] DEFAULT '{}',
  units_temp TEXT DEFAULT 'C' CHECK (units_temp IN ('C', 'F')),
  units_weight TEXT DEFAULT 'lb' CHECK (units_weight IN ('lb', 'kg')),
  units_length TEXT DEFAULT 'in' CHECK (units_length IN ('in', 'cm')),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Créer automatiquement un profil à l'inscription
CREATE OR REPLACE FUNCTION handle_new_user()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO profiles (id, display_name, avatar_url)
  VALUES (
    NEW.id,
    COALESCE(NEW.raw_user_meta_data->>'full_name', NEW.raw_user_meta_data->>'name', 'Pêcheur'),
    COALESCE(NEW.raw_user_meta_data->>'avatar_url', NEW.raw_user_meta_data->>'picture')
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION handle_new_user();
```

### user_lures — Ma boîte à leurres (privée, par utilisateur)
```sql
CREATE TABLE user_lures (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,          -- « mon nom pour ce leurre » : c'est ce texte que catches.lure enregistre
  size        TEXT,
  color       TEXT,
  notes       TEXT,
  photo_url   TEXT,                       -- adresse publique de la photo (bucket catch-media)
  created_at  TIMESTAMPTZ DEFAULT now(),
  updated_at  TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE user_lures ENABLE ROW LEVEL SECURITY;
CREATE POLICY "user_lures_own" ON user_lures
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);
```

Colonnes ajoutées par les migrations (dossier `supabase/`) :

| Colonne | Ajoutée par | Rôle |
|---------|-------------|------|
| `photo_url TEXT` | `add_lure_photo_migration.sql` | ma photo du leurre (URL publique du bucket `lure-media`) |
| `catalog_lure_id UUID` → `lure_catalog(id)` | `lure_catalog_migration.sql` | fiche du catalogue commun liée (NULL = leurre privé) |

`UNIQUE (user_id, catalog_lure_id)` : une même fiche n'est qu'une fois dans une boîte.

### Catalogue commun de leurres ✅ (utilisé par le client) — `supabase/lure_catalog_migration.sql`

> **Le script fait foi** — il n'est pas recopié ici (≈ 600 lignes). L'exécuter une fois dans
> Supabase > SQL Editor > New query > Run. Il est ré-exécutable et tient dans une seule transaction :
> s'il échoue, rien n'est modifié. Il ne touche ni `catches`, ni `trips`, ni `catch_media`.

**`lure_catalog`** — une fiche = un produit (marque + modèle + grosseur + couleur), commune à tous.

| Colonnes | Détail |
|----------|--------|
| `brand`, `model` (obligatoire), `size_label`, `color_name` | identité saisie |
| `display_name`, `identity_key`, `search_text` | **calculées par un trigger** à chaque écriture. `identity_key` = nom sans accents, casse, espaces ni ponctuation → index **unique parmi les fiches actives** (garde anti-doublon) |
| `category` | une des 9 catégories (valeurs françaises, `LURE_CATEGORIES` côté client) |
| `depth_min_m`, `depth_max_m` | profondeur visée, **mètres**, 0–150 |
| `speed_min_kmh`, `speed_max_kmh` | vitesse de traîne, **km/h**, 0–40 |
| `target_species TEXT[]` | espèces ciblées (12 max) |
| `usage_notes` | conseil d'utilisation (600 caractères max) |
| `specs_source` (`user`/`ai`), `specs_verified` | origine des caractéristiques. `ai` = proposées par l'IA puis relues par l'auteur de la fiche (Phase 2 : `publish_lure_from_draft`) |
| `photo_path` | chemin dans le bucket public `lure-media` (`lures/<userId>/<fichier>`), **jamais une URL** |
| `created_by`, `status` (`active`/`merged`/`hidden`), `merged_into`, dates | propriété et modération |

Droits (RLS + privilèges par colonne) :
- **Lecture** : utilisateurs connectés ; une fiche `hidden` n'est visible que de son créateur et de l'admin.
- **Création** : aucun `INSERT` direct — uniquement par `publish_lure`.
- **Modification** : le créateur ou un administrateur, et seulement les colonnes métier
  (jamais `created_by`, `status`, `merged_into`).
- **Suppression** : aucune. L'administrateur masque ou fusionne.

**`app_admins(user_id)`** — administrateurs du catalogue. Aucune policy : invisible pour l'app, gérée
depuis le SQL Editor. Séparée de `profiles` exprès (un utilisateur peut modifier son propre profil).

**Fonctions** (SECURITY DEFINER, `search_path` vide, vérifications explicites — même style que `redeem_zone_code`) :

| Fonction | Rôle |
|----------|------|
| `is_admin()` | vrai si l'appelant est dans `app_admins` |
| `publish_lure(p_payload jsonb)` | retrouve la fiche par `identity_key` ou la crée, puis l'ajoute à ma boîte (ou relie un de mes leurres privés, dont le nom est conservé) — une seule transaction. Retourne `{ was_existing, box_existing, user_lure, catalog }` |
| `add_lure_to_box(p_lure_id uuid)` | ajoute une fiche existante à ma boîte ; suit les fusions ; relie un leurre privé du même nom au lieu de le dupliquer |
| `merge_lures(p_from uuid, p_into uuid)` | **admin** : fusionne un doublon dans la fiche à garder et re-pointe les boîtes |
| `lure_norm(text)`, `lure_display_name(...)` | normalisation et nom affiché (reproduites à l'identique dans `lib/lureSpecs.ts`) |

**Après le script — une fois, à la main** (remplacer le courriel par celui de son compte) :
```sql
-- Se nommer administrateur du catalogue
insert into public.app_admins (user_id)
select id from auth.users where email = 'ton-courriel@exemple.com'
on conflict do nothing;

-- Vérifier
select count(*) as fiches from public.lure_catalog;   -- 0 au départ
select count(*) as admins from public.app_admins;     -- 1
```

**Modération** (au besoin, depuis le SQL Editor) :
```sql
update public.lure_catalog set status = 'hidden' where id = '<id>';   -- masquer une fiche
select public.merge_lures('<id du doublon>', '<id à garder>');        -- fusionner deux fiches
```

> L'ancienne table `lures` (`supabase/lures_migration.sql`, 80 leurres pré-remplis) n'est lue par aucun
> écran : elle est **dépréciée** et peut rester en place.

### Photos de leurres importées + proposition de l'IA (Phase 2) — `supabase/lure_images_migration.sql`

> **Le script fait foi** — il n'est pas recopié ici. Ré-exécutable, une seule transaction : s'il échoue, rien
> n'est modifié. Prérequis : les deux scripts de la Phase 1 (catalogue et bucket `lure-media`).
> Il ne touche ni `catches`, ni `trips`, ni `catch_media`, ni `lure_catalog`, ni `user_lures`, ni `publish_lure()`.

**`lure_images`** — une ligne par photo de leurre envoyée dans le bucket `lure-media`.

| Colonnes | Détail |
|----------|--------|
| `user_id`, `storage_path` | auteur ; chemin du fichier (`lures/<userId>/<uuid>.jpg`). Le chemin est **unique** : rejouer un envoi ne crée pas de doublon |
| `status` | `draft` photo importée, à vérifier (visible de son auteur seulement) · `reference` photo confirmée d'une fiche (`lure_id`), partagée comme la fiche · `rejected` écartée par son auteur |
| `ai_status` | `none` pas encore analysée · `done` proposition dans `ai_suggestion` · `empty` rien à proposer (`ai_suggestion.reason` : `no_lure`, `several_lures`, `nothing_recognised`, `photo_unreadable`, `declined`) · `failed` échec, réessayable |
| `ai_suggestion JSONB` | proposition de l'IA (6 000 octets au plus) : `brand`, `model`, `size_label`, `color_name`, `category`, `depth_min_m`, `depth_max_m`, `speed_min_kmh`, `speed_max_kmh`, `target_species[]`, `usage_notes`, `identified_by`, `confidence`, `lure_count`. Unités de stockage (mètres, km/h) |
| `ai_model`, `ai_attempts`, `ai_requested_at` | modèle interrogé, nombre d'analyses de cette photo, dernière demande |
| `suggested_lure_id` | fiche active du catalogue qui porte déjà le nom proposé (« Déjà au catalogue ») |

Droits : **lecture** = mes photos (tous états), les photos `reference`, l'administrateur. **Aucune écriture
directe** (ni `INSERT`, ni `UPDATE`, ni `DELETE`) : tout passe par les fonctions ci-dessous.

**`lure_ai_usage(user_id, day, calls)`** — analyses par l'IA, par utilisateur et par jour (UTC). Garde-fou de
coût. Invisible pour l'app (RLS sans policy, aucun privilège).

**Fonctions** (SECURITY DEFINER, `search_path` vide, réservées aux utilisateurs connectés ; toutes lèvent
`not_authenticated` sans utilisateur) :

| Fonction | Rôle | Erreurs propres |
|----------|------|-----------------|
| `create_lure_draft(p_storage_path)` | enregistre comme brouillon une photo **déjà envoyée** dans MON dossier du bucket (le fichier doit y être) ; rejouable (la même photo rend la même ligne, si elle est à moi) ; 500 brouillons au plus par compte | `invalid_photo_path`, `photo_not_found`, `too_many_drafts` |
| `begin_lure_analysis(p_image_id)` | **réserve** une analyse avant tout appel à l'IA : le brouillon est à moi, il n'a pas déjà sa proposition, aucune analyse de cette photo ne court peut-être encore (demande de moins de 100 s restée sans résultat), les plafonds sont respectés. Pendant l'analyse, `ai_status` vaut `none`. Rend le chemin du fichier — la fonction serveur n'analyse donc jamais une adresse fournie par l'app | `draft_not_found`, `already_analysed`, `analysis_in_progress`, `ai_attempts_exceeded`, `ai_quota_exceeded` |
| `save_lure_analysis(p_image_id, p_status, p_suggestion, p_model)` | range la proposition (`done`), l'absence de proposition (`empty`) ou l'échec (`failed` — n'efface jamais une proposition déjà obtenue) ; calcule `suggested_lure_id` | `invalid_payload`, `draft_not_found` |
| `reject_lure_draft(p_image_id)` | écarte une photo (le fichier reste dans le bucket) ; rejouable | `draft_not_found` |
| `publish_lure_from_draft(p_image_id, p_payload)` | même charge utile que `publish_lure`, qu'elle appelle. La photo de la fiche est **toujours** celle du brouillon ; `specs_source` = `ai` si une proposition avait été obtenue ; la fiche est marquée vérifiée (son auteur vient de la relire) ; la photo devient `reference`. Rejouable (`replayed: true`) | `draft_not_found`, `invalid_payload`, celles de `publish_lure` |

Plafonds de `begin_lure_analysis` (constantes en tête de la fonction) : **5** analyses par photo ; **150** par
utilisateur et par jour ; **2 000** par jour pour l'ensemble des utilisateurs (l'inscription est ouverte : sans ce
plafond, des comptes créés en nombre feraient monter la facture). Les administrateurs (`app_admins`) sont
dispensés des deux derniers. Un appel refusé n'est pas compté. Les réservations passent une à une (verrou
consultatif le temps de la transaction) : le plafond global est exact même quand plusieurs comptes réservent au
même instant. Limite assumée : `begin_lure_analysis` étant appelable directement, des comptes créés en nombre
peuvent épuiser le plafond global du jour sans rien coûter — les propositions de l'IA sont alors indisponibles
jusqu'au lendemain pour les autres comptes (pas pour l'administrateur), et les fiches se remplissent à la main.

**Fonction serveur `lure-vision`** — `supabase/functions/lure-vision/` (Deno). L'app envoie
`POST { "action": "analyze", "image_id": "<uuid>" }` avec le jeton de l'utilisateur.

1. `begin_lure_analysis` (avec le jeton reçu) → chemin du fichier, analyse réservée ;
2. lecture de la photo dans le bucket public ;
3. modèle `claude-haiku-5-5` (constante `LURE_VISION_MODEL`), réponse contrainte par un schéma JSON : catégories
   et espèces limitées aux listes de l'app, profondeur demandée en pieds puis convertie en mètres ;
4. `save_lure_analysis` — toujours, y compris en cas d'échec (`failed`).

- Déployée **sans** vérification du jeton par la passerelle (`--no-verify-jwt` : les jetons du projet sont signés
  ES256). C'est la base qui authentifie : chaque appel SQL porte le jeton de l'appelant. La fonction n'utilise
  **pas** la clé `service_role`.
- Secret **`ANTHROPIC_API_KEY`** : saisi par le propriétaire dans Supabase › Edge Functions › Secrets — jamais
  dans le dépôt ni dans l'app. Sans lui : `503 ai_not_configured`, et **rien n'est réservé ni compté**.
  Clé présente mais refusée par le service (invalide, crédit épuisé) : `503 ai_key_rejected` — l'analyse a déjà
  été comptée, l'app cesse donc d'envoyer des photos jusqu'à « Réessayer ».
- Réponses : `200 { status: 'done' | 'empty', reason?, image, remaining_today }` · `400 invalid_request` ·
  `401 not_authenticated` · `404 draft_not_found` ·
  `409 ai_attempts_exceeded | already_analysed | analysis_in_progress` (les deux derniers : rien n'est compté,
  l'app relit le brouillon) · `429 ai_quota_exceeded` ·
  `503 ai_not_configured | ai_key_rejected | ai_busy | not_installed` ·
  `502 ai_unavailable | ai_bad_answer | ai_request_refused | photo_unavailable | database_unavailable`.

Sans la fonction, ou sans la clé, l'import de photos fonctionne quand même : les fiches se remplissent à la main.

**Reprise de la Phase 1** (fin du script) : la photo de référence de chaque fiche (`lure_catalog.photo_path`)
devient une ligne `reference`, son auteur étant lu dans le chemin du fichier. La photo **personnelle** d'un leurre
de ma boîte (`user_lures.photo_url`) n'est **pas** reprise : elle est privée tant que son auteur ne l'a pas publiée.

**Vérifier / modérer** (SQL Editor) :
```sql
select status, ai_status, count(*) from public.lure_images group by 1, 2;            -- état des photos
select user_id, day, calls from public.lure_ai_usage order by day desc, calls desc;  -- analyses par jour
update public.lure_images set status = 'rejected' where id = '<id>';                 -- écarter une photo
```

### trips — Voyages de pêche
```sql
CREATE TABLE trips (
  id            TEXT PRIMARY KEY,
  user_id       UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  started_at    TIMESTAMPTZ NOT NULL,
  ended_at      TIMESTAMPTZ,
  lakes         JSONB NOT NULL DEFAULT '[]',
  companions    TEXT[] DEFAULT '{}',
  lures_selected TEXT[] DEFAULT '{}',
  notes         TEXT,
  created_at    TIMESTAMPTZ DEFAULT NOW(),
  updated_at    TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_trips_user_id  ON trips(user_id);
CREATE INDEX idx_trips_ended_at ON trips(ended_at);

ALTER TABLE trips ENABLE ROW LEVEL SECURITY;
CREATE POLICY "trips_own" ON trips
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);
```

### shared_zones — Zones de partage dessinées sur la carte ✅ (utilisé par le client)
```sql
CREATE TABLE shared_zones (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id    UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  -- Polygone dessiné par l'utilisateur : [{ "latitude": .., "longitude": .. }, ...]
  polygon     JSONB NOT NULL,
  invite_code TEXT UNIQUE NOT NULL DEFAULT encode(gen_random_bytes(4), 'hex'),
  created_at  TIMESTAMPTZ DEFAULT NOW(),
  updated_at  TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_shared_zones_owner ON shared_zones(owner_id);
CREATE INDEX idx_shared_zones_code  ON shared_zones(invite_code);

ALTER TABLE shared_zones ENABLE ROW LEVEL SECURITY;

-- Le propriétaire gère ses zones
CREATE POLICY "zones_owner_all" ON shared_zones
  FOR ALL
  USING (owner_id = auth.uid())
  WITH CHECK (owner_id = auth.uid());

-- Les destinataires voient les zones qu'on leur a partagées
CREATE POLICY "zones_member_select" ON shared_zones
  FOR SELECT
  USING (id IN (SELECT zone_id FROM zone_shares WHERE shared_with = auth.uid()));
```

### zone_shares — Adhésions aux zones partagées ✅ (utilisé par le client)
```sql
CREATE TABLE zone_shares (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  zone_id     UUID NOT NULL REFERENCES shared_zones(id) ON DELETE CASCADE,
  shared_with UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (zone_id, shared_with)
);

CREATE INDEX idx_zone_shares_shared_with ON zone_shares(shared_with);
CREATE INDEX idx_zone_shares_zone        ON zone_shares(zone_id);

ALTER TABLE zone_shares ENABLE ROW LEVEL SECURITY;

-- Visible par le destinataire et le propriétaire de la zone
CREATE POLICY "zone_shares_select" ON zone_shares
  FOR SELECT
  USING (
    shared_with = auth.uid()
    OR zone_id IN (SELECT id FROM shared_zones WHERE owner_id = auth.uid())
  );

-- Le destinataire peut quitter ; le propriétaire peut révoquer
CREATE POLICY "zone_shares_delete" ON zone_shares
  FOR DELETE
  USING (
    shared_with = auth.uid()
    OR zone_id IN (SELECT id FROM shared_zones WHERE owner_id = auth.uid())
  );

-- Pas de policy INSERT : l'adhésion passe uniquement par redeem_zone_code()
```

### Fonctions de partage de zones ✅
```sql
-- Rejoindre une zone avec un code d'invitation.
-- SECURITY DEFINER : permet de trouver la zone par code sans la voir au préalable.
CREATE OR REPLACE FUNCTION redeem_zone_code(p_code TEXT)
RETURNS TABLE (zone_id UUID, zone_name TEXT) AS $$
DECLARE
  v_zone shared_zones%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'not_authenticated';
  END IF;

  SELECT * INTO v_zone FROM shared_zones WHERE invite_code = lower(trim(p_code));
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid_code';
  END IF;
  IF v_zone.owner_id = auth.uid() THEN
    RAISE EXCEPTION 'own_zone';
  END IF;

  INSERT INTO zone_shares (zone_id, shared_with)
  VALUES (v_zone.id, auth.uid())
  ON CONFLICT (zone_id, shared_with) DO NOTHING;

  RETURN QUERY SELECT v_zone.id, v_zone.name;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Test point-dans-polygone (ray casting) sur le JSONB du polygone
CREATE OR REPLACE FUNCTION point_in_polygon(
  p_lat DOUBLE PRECISION,
  p_lng DOUBLE PRECISION,
  p_polygon JSONB
) RETURNS BOOLEAN AS $$
DECLARE
  n INT;
  i INT;
  j INT;
  xi DOUBLE PRECISION; yi DOUBLE PRECISION;
  xj DOUBLE PRECISION; yj DOUBLE PRECISION;
  inside BOOLEAN := FALSE;
BEGIN
  n := jsonb_array_length(p_polygon);
  IF n IS NULL OR n < 3 THEN RETURN FALSE; END IF;
  j := n - 1;
  FOR i IN 0..n-1 LOOP
    xi := (p_polygon->i->>'longitude')::DOUBLE PRECISION;
    yi := (p_polygon->i->>'latitude')::DOUBLE PRECISION;
    xj := (p_polygon->j->>'longitude')::DOUBLE PRECISION;
    yj := (p_polygon->j->>'latitude')::DOUBLE PRECISION;
    IF ((yi > p_lat) <> (yj > p_lat))
       AND (p_lng < (xj - xi) * (p_lat - yi) / (yj - yi) + xi) THEN
      inside := NOT inside;
    END IF;
  END LOOP;
  RETURN inside;
END;
$$ LANGUAGE plpgsql IMMUTABLE;

-- Prises du propriétaire à l'intérieur d'une zone.
-- SECURITY DEFINER : contourne le RLS de catches, MAIS vérifie d'abord
-- que l'appelant est le propriétaire ou un destinataire de la zone,
-- et ne retourne QUE les prises strictement dans le polygone.
CREATE OR REPLACE FUNCTION get_zone_catches(p_zone_id UUID)
RETURNS SETOF catches AS $$
DECLARE
  v_zone shared_zones%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'not_authenticated';
  END IF;

  SELECT * INTO v_zone FROM shared_zones WHERE id = p_zone_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'zone_not_found';
  END IF;

  IF v_zone.owner_id <> auth.uid()
     AND NOT EXISTS (
       SELECT 1 FROM zone_shares
       WHERE zone_id = p_zone_id AND shared_with = auth.uid()
     ) THEN
    RAISE EXCEPTION 'not_authorized';
  END IF;

  RETURN QUERY
    SELECT c.*
    FROM catches c
    WHERE c.user_id = v_zone.owner_id
      AND c.latitude IS NOT NULL
      AND c.longitude IS NOT NULL
      AND point_in_polygon(c.latitude, c.longitude, v_zone.polygon);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;
```

### maps — Cartes (personnelles et partagées)
```sql
CREATE TABLE maps (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id UUID REFERENCES profiles(id) ON DELETE CASCADE NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('personal', 'shared', 'public')),
  scope TEXT CHECK (scope IN ('lake', 'region', 'all')),
  scope_value TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Chaque utilisateur a une carte personnelle par défaut
CREATE OR REPLACE FUNCTION create_default_map()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO maps (owner_id, name, type)
  VALUES (NEW.id, 'Ma carte personnelle', 'personal');
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP TRIGGER IF EXISTS on_profile_created ON profiles;
CREATE TRIGGER on_profile_created
  AFTER INSERT ON profiles
  FOR EACH ROW EXECUTE FUNCTION create_default_map();
```

### catches — Prises de pêche (table principale)
```sql
CREATE TABLE catches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES profiles(id) ON DELETE CASCADE NOT NULL,
  map_id UUID REFERENCES maps(id) ON DELETE SET NULL,
  
  -- Espèce et leurre
  species TEXT NOT NULL,
  lure TEXT,
  
  -- Localisation
  latitude DOUBLE PRECISION NOT NULL,
  longitude DOUBLE PRECISION NOT NULL,
  lake_name TEXT,
  
  -- Conditions
  depth_meters REAL,
  depth_source TEXT CHECK (depth_source IN ('manual', 'sonar', 'bathymetric')),
  temperature_c REAL,
  wind_speed_kmh REAL,
  wind_direction_deg INTEGER,
  speed_kmh REAL,
  weather_conditions TEXT,
  
  -- Taille du poisson
  size_category TEXT CHECK (size_category IN ('small', 'medium', 'large', 'trophy')),
  weight_lbs REAL,
  length_inches REAL,
  
  -- Métadonnées
  notes TEXT,
  caught_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  
  -- Synchronisation hors-ligne
  local_id TEXT,
  synced_at TIMESTAMPTZ,
  
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Index pour les requêtes fréquentes
CREATE INDEX idx_catches_user_id ON catches(user_id);
CREATE INDEX idx_catches_lake_name ON catches(lake_name);
CREATE INDEX idx_catches_species ON catches(species);
CREATE INDEX idx_catches_caught_at ON catches(caught_at DESC);
CREATE INDEX idx_catches_map_id ON catches(map_id);
CREATE INDEX idx_catches_location ON catches USING GIST (
  ST_SetSRID(ST_MakePoint(longitude, latitude), 4326)
);
```

### catch_media — Photos et vidéos
```sql
CREATE TABLE catch_media (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  catch_id UUID REFERENCES catches(id) ON DELETE CASCADE NOT NULL,
  media_type TEXT NOT NULL CHECK (media_type IN ('photo', 'video')),
  storage_path TEXT NOT NULL,
  thumbnail_path TEXT,
  local_uri TEXT,
  uploaded BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_catch_media_catch_id ON catch_media(catch_id);
```

### map_shares — Partages de cartes entre utilisateurs
```sql
CREATE TABLE map_shares (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  map_id UUID REFERENCES maps(id) ON DELETE CASCADE NOT NULL,
  shared_by UUID REFERENCES profiles(id) ON DELETE CASCADE NOT NULL,
  shared_with UUID REFERENCES profiles(id) ON DELETE CASCADE,
  permission TEXT DEFAULT 'read' CHECK (permission IN ('read', 'write')),
  invite_code TEXT UNIQUE DEFAULT encode(gen_random_bytes(6), 'hex'),
  accepted BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_map_shares_shared_with ON map_shares(shared_with);
CREATE INDEX idx_map_shares_invite_code ON map_shares(invite_code);
```

---

## Row Level Security (RLS)

```sql
-- Activer RLS sur toutes les tables
ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE catches ENABLE ROW LEVEL SECURITY;
ALTER TABLE catch_media ENABLE ROW LEVEL SECURITY;
ALTER TABLE maps ENABLE ROW LEVEL SECURITY;
ALTER TABLE map_shares ENABLE ROW LEVEL SECURITY;

-- PROFILES : l'utilisateur voit/modifie uniquement son profil
CREATE POLICY "Users can view own profile"
  ON profiles FOR SELECT
  USING (auth.uid() = id);

CREATE POLICY "Users can update own profile"
  ON profiles FOR UPDATE
  USING (auth.uid() = id);

-- CATCHES : l'utilisateur voit ses prises + celles des cartes partagées
CREATE POLICY "Users can view own catches"
  ON catches FOR SELECT
  USING (user_id = auth.uid());

CREATE POLICY "Users can view shared catches"
  ON catches FOR SELECT
  USING (
    map_id IN (
      SELECT map_id FROM map_shares
      WHERE shared_with = auth.uid() AND accepted = TRUE
    )
  );

CREATE POLICY "Users can insert own catches"
  ON catches FOR INSERT
  WITH CHECK (user_id = auth.uid());

CREATE POLICY "Users can update own catches"
  ON catches FOR UPDATE
  USING (user_id = auth.uid());

CREATE POLICY "Users can delete own catches"
  ON catches FOR DELETE
  USING (user_id = auth.uid());

-- CATCH_MEDIA : suit les mêmes règles que catches
CREATE POLICY "Users can manage own catch media"
  ON catch_media FOR ALL
  USING (
    catch_id IN (SELECT id FROM catches WHERE user_id = auth.uid())
  );

-- MAPS : propriétaire ou partagé
CREATE POLICY "Users can view own maps"
  ON maps FOR SELECT
  USING (owner_id = auth.uid());

CREATE POLICY "Users can view shared maps"
  ON maps FOR SELECT
  USING (
    id IN (
      SELECT map_id FROM map_shares
      WHERE shared_with = auth.uid() AND accepted = TRUE
    )
  );

CREATE POLICY "Users can view public maps"
  ON maps FOR SELECT
  USING (type = 'public');

CREATE POLICY "Users can manage own maps"
  ON maps FOR ALL
  USING (owner_id = auth.uid());

-- MAP_SHARES : visible par le partageur et le destinataire
CREATE POLICY "Users can view own shares"
  ON map_shares FOR SELECT
  USING (shared_by = auth.uid() OR shared_with = auth.uid());

CREATE POLICY "Users can create shares for own maps"
  ON map_shares FOR INSERT
  WITH CHECK (
    shared_by = auth.uid()
    AND map_id IN (SELECT id FROM maps WHERE owner_id = auth.uid())
  );
```

---

## Migrations

```sql
-- Ajout des colonnes météo détaillées (v2)
ALTER TABLE catches ADD COLUMN IF NOT EXISTS wind_direction_deg INTEGER;
ALTER TABLE catches ADD COLUMN IF NOT EXISTS weather_conditions TEXT;

-- Lien vers le voyage local (v3)
ALTER TABLE catches ADD COLUMN IF NOT EXISTS trip_id TEXT;
```

---

## Storage Buckets

Deux buckets, parce que les deux contenus n'ont pas le même public :

| Bucket | Visibilité | Contenu | Dossier | Créé par |
|--------|-----------|---------|---------|----------|
| `catch-media` | **privé** | photos / vidéos des prises | `<userId>/<catchId>/<fichier>` | Dashboard > Storage (Public : false, 50 Mo) |
| `lure-media` | **public en lecture par adresse** | photos de leurres : ma photo (`user_lures.photo_url`), la photo de référence d'une fiche (`lure_catalog.photo_path`, vue par tous) et les photos importées (`lure_images`, brouillons compris) | `lures/<userId>/<fichier>` | `supabase/lure_media_bucket.sql` |

Règles sur `storage.objects` (état du projet réel, relevé le 22 décembre 2026) :

- `catch-media` — « Users can upload own media » (INSERT) et « Users can read own media » (SELECT),
  limitées au dossier `<auth.uid()>/…`.
- `lure-media` — `lure_media_insert_own` (INSERT) et `lure_media_select_own` (SELECT), limitées au dossier
  `lures/<auth.uid()>/…` ; images seulement, 10 Mo au maximum. Aucune règle UPDATE / DELETE : un fichier envoyé
  ne se remplace ni ne se supprime depuis l'app.

> **Public « par adresse »** : une photo de leurre est lisible par quiconque en possède l'adresse (longue et non
> devinable, mais ce n'est pas un contrôle d'accès). Personne ne peut lister les fichiers d'un autre.
> C'est voulu pour les leurres (catalogue partagé) et c'est pourquoi les photos de prises n'y sont **pas**.
> Conséquences prises en compte par l'app : toute photo de leurre est **réenregistrée avant l'envoi**
> (`lib/lurePhoto.ts` : 1024 px, JPEG) — elle ne porte donc plus les données de l'appareil, dont la position GPS
> de la prise de vue ; et une photo **écartée** reste dans le bucket (aucune suppression depuis l'app) : elle
> n'est plus listée nulle part, mais son adresse reste valable. La retirer se fait dans Supabase › Storage.

> **Affichage des photos de prises — adresses signées.** `catch-media` étant privé, une adresse publique
> (`getPublicUrl`) n'y fonctionne jamais : le serveur répond « Bucket not found ». L'app demande donc des
> **adresses signées** (`createSignedUrls`, valables 1 h, une seule demande pour tous les fichiers d'une prise)
> avec la session de l'utilisateur. Le serveur n'en délivre que pour les fichiers que la règle « Users can read
> own media » lui laisse lire, c'est-à-dire son propre dossier : un autre compte n'obtient rien.
> Code : `lib/catchMedia.ts` et `lib/hooks/useCatchMediaUrls.ts`, utilisés par `app/catch-detail.tsx`
> (vignettes et carte de partage). Une adresse signée est lisible par quiconque la détient jusqu'à son
> expiration : l'app la garde en mémoire seulement, sans la journaliser, l'écrire sur disque ni la partager.
>
> Corrigé le 22 décembre 2026, côté client seulement — aucune règle ni aucun réglage Supabase n'a changé
> (auparavant l'écran utilisait `getPublicUrl` et une photo envoyée ne pouvait pas s'afficher).
> ⚠️ **À confirmer sur un appareil** : aucun fichier n'étant stocké à ce jour, un vrai envoi suivi d'un
> affichage n'a pas pu être essayé. **Ne pas** rendre `catch-media` public sans décision explicite du propriétaire.

---

## Fonctions utilitaires

```sql
-- Statistiques rapides d'un utilisateur
CREATE OR REPLACE FUNCTION get_user_stats(p_user_id UUID)
RETURNS JSON AS $$
  SELECT json_build_object(
    'total_catches', COUNT(*),
    'total_lakes', COUNT(DISTINCT lake_name),
    'max_weight_lbs', MAX(weight_lbs),
    'favorite_species', (
      SELECT species FROM catches
      WHERE user_id = p_user_id
      GROUP BY species ORDER BY COUNT(*) DESC LIMIT 1
    ),
    'favorite_lure', (
      SELECT lure FROM catches
      WHERE user_id = p_user_id AND lure IS NOT NULL
      GROUP BY lure ORDER BY COUNT(*) DESC LIMIT 1
    )
  )
  FROM catches
  WHERE user_id = p_user_id;
$$ LANGUAGE sql SECURITY DEFINER;

-- Prises par mois (pour le graphique)
CREATE OR REPLACE FUNCTION get_catches_by_month(p_user_id UUID, p_months INT DEFAULT 12)
RETURNS TABLE(month TEXT, count BIGINT) AS $$
  SELECT
    TO_CHAR(caught_at, 'YYYY-MM') as month,
    COUNT(*) as count
  FROM catches
  WHERE user_id = p_user_id
    AND caught_at >= NOW() - (p_months || ' months')::INTERVAL
  GROUP BY TO_CHAR(caught_at, 'YYYY-MM')
  ORDER BY month;
$$ LANGUAGE sql SECURITY DEFINER;
```
