-- ═══════════════════════════════════════════════════════════════════════════════
-- PêcheLog — Catalogue commun de leurres (Phase 1)
-- ═══════════════════════════════════════════════════════════════════════════════
-- À exécuter UNE fois dans Supabase > SQL Editor > New query > Run.
-- Ré-exécutable sans danger (tout est en « if not exists » / « create or replace »).
-- Tout le script est dans UNE transaction : s'il échoue, rien n'est modifié.
--
-- Ce que le script fait :
--   1. app_admins + is_admin()      → qui peut modérer le catalogue
--   2. lure_catalog                 → le catalogue PARTAGÉ (un leurre = modèle + grosseur + couleur)
--   3. user_lures.catalog_lure_id   → lie un leurre de MA boîte à une fiche du catalogue
--   4. publish_lure()               → crée (ou retrouve) la fiche et l'ajoute à ma boîte, en une transaction
--   5. add_lure_to_box()            → ajoute une fiche existante à ma boîte
--   6. merge_lures()                → admin : fusionne deux fiches en double
--
-- Ce que le script NE touche PAS : catches, trips, catch_media. Les leurres déjà
-- présents dans user_lures restent tels quels (privés) jusqu'à ce qu'on les publie.
--
-- Unités de stockage : mètres et km/h (comme catches.depth_meters / speed_kmh).
-- ═══════════════════════════════════════════════════════════════════════════════

begin;

-- ─── 1. Administrateurs du catalogue ──────────────────────────────────────────
-- Table volontairement séparée de `profiles` : un utilisateur peut modifier son
-- propre profil, il ne doit pas pouvoir se nommer administrateur lui-même.
-- Aucune policy : la table est invisible pour l'app ; on la gère d'ici (SQL Editor).

create table if not exists public.app_admins (
  user_id    uuid primary key references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now()
);

alter table public.app_admins enable row level security;
revoke all on table public.app_admins from anon, authenticated;

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.app_admins a where a.user_id = (select auth.uid())
  );
$$;

revoke all on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated, service_role;

-- ─── 2. Fonctions de normalisation (pures) ────────────────────────────────────
-- lure_norm : minuscules, sans accents, tout ce qui n'est pas a-z/0-9 devient un
-- espace. Sert à la recherche (search_text) et à la détection des doublons
-- (identity_key). Ne dépend pas de la locale de la base : les majuscules
-- accentuées sont traitées explicitement.
-- Le client applique la même règle au texte saisi (normalizeLureText, lib/lureCatalog.ts).

create or replace function public.lure_norm(p_text text)
returns text
language sql
immutable
parallel safe
as $$
  select btrim(regexp_replace(
    translate(
      replace(replace(replace(replace(
        lower(coalesce(p_text, '')),
        'œ', 'oe'), 'Œ', 'oe'), 'æ', 'ae'), 'Æ', 'ae'),
      'àâäáãåçéèêëíìîïñóòôöõúùûüýÿÀÂÄÁÃÅÇÉÈÊËÍÌÎÏÑÓÒÔÖÕÚÙÛÜÝ',
      'aaaaaaceeeeiiiinooooouuuuyyaaaaaaceeeeiiiinooooouuuuy'
    ),
    '[^a-z0-9]+', ' ', 'g'
  ));
$$;

-- Nom affiché d'une fiche : marque + modèle + grosseur + couleur.
create or replace function public.lure_display_name(
  p_brand text, p_model text, p_size text, p_color text
)
returns text
language sql
immutable
parallel safe
as $$
  select btrim(regexp_replace(
    coalesce(p_brand, '') || ' ' || coalesce(p_model, '') || ' ' ||
    coalesce(p_size, '')  || ' ' || coalesce(p_color, ''),
    '\s+', ' ', 'g'
  ));
$$;

-- ─── 3. lure_catalog — le catalogue partagé ───────────────────────────────────

create table if not exists public.lure_catalog (
  id             uuid        primary key default gen_random_uuid(),

  -- Identité du produit
  brand          text,                            -- ex : Rapala
  model          text        not null,            -- ex : X-Rap
  size_label     text,                            -- ex : 10 cm, #3, 3/8 oz
  color_name     text,                            -- ex : Perch
  display_name   text        not null default '', -- calculé (trigger) : « Rapala X-Rap 10 cm Perch »
  category       text,

  -- Caractéristiques de référence (toutes facultatives)
  depth_min_m    real,
  depth_max_m    real,
  speed_min_kmh  real,
  speed_max_kmh  real,
  target_species text[]      not null default '{}',
  usage_notes    text,
  specs_source   text        not null default 'user',  -- 'user' = saisi, 'ai' = proposé par l'IA
  specs_verified boolean     not null default true,    -- false = « IA – à vérifier »

  -- Photo de référence : chemin dans le bucket catch-media (jamais une URL externe)
  photo_path     text,

  -- Gouvernance
  created_by     uuid        references public.profiles(id) on delete set null,
  status         text        not null default 'active',
  merged_into    uuid        references public.lure_catalog(id) on delete set null,

  -- Colonnes techniques (trigger)
  identity_key   text        not null default '',  -- nom normalisé sans espaces → anti-doublon
  search_text    text        not null default '',  -- nom + catégorie + espèces, normalisés → recherche

  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),

  constraint lure_catalog_model_len   check (char_length(model) between 1 and 80),
  constraint lure_catalog_brand_len   check (brand is null or char_length(brand) between 1 and 60),
  constraint lure_catalog_size_len    check (size_label is null or char_length(size_label) between 1 and 40),
  constraint lure_catalog_color_len   check (color_name is null or char_length(color_name) between 1 and 60),
  constraint lure_catalog_notes_len   check (usage_notes is null or char_length(usage_notes) between 1 and 600),
  constraint lure_catalog_identity    check (char_length(identity_key) >= 1),
  constraint lure_catalog_category    check (category is null or category in (
    'Cuillère tournante', 'Cuillère ondulante', 'Poisson nageur', 'Surface',
    'Jig', 'Leurre souple', 'Mouche', 'Naturel', 'Autre'
  )),
  constraint lure_catalog_depth       check (
    (depth_min_m is null or depth_min_m between 0 and 150) and
    (depth_max_m is null or depth_max_m between 0 and 150) and
    (depth_min_m is null or depth_max_m is null or depth_min_m <= depth_max_m)
  ),
  constraint lure_catalog_speed       check (
    (speed_min_kmh is null or speed_min_kmh between 0 and 40) and
    (speed_max_kmh is null or speed_max_kmh between 0 and 40) and
    (speed_min_kmh is null or speed_max_kmh is null or speed_min_kmh <= speed_max_kmh)
  ),
  constraint lure_catalog_species     check (cardinality(target_species) <= 12),
  constraint lure_catalog_source      check (specs_source in ('ai', 'user')),
  constraint lure_catalog_status      check (status in ('active', 'merged', 'hidden')),
  constraint lure_catalog_photo       check (
    photo_path is null or photo_path ~ '^lures/[0-9a-f-]{36}/[A-Za-z0-9._-]{1,80}$'
  ),
  constraint lure_catalog_merge       check (merged_into is null or merged_into <> id)
);

-- Deux fiches ACTIVES ne peuvent pas avoir le même nom normalisé.
create unique index if not exists lure_catalog_identity_active_uniq
  on public.lure_catalog (identity_key) where status = 'active';
create index if not exists lure_catalog_status_name_idx
  on public.lure_catalog (status, display_name);
create index if not exists lure_catalog_created_by_idx
  on public.lure_catalog (created_by);

-- Trigger : nettoie les textes et recalcule les colonnes dérivées à chaque écriture.
create or replace function public.lure_catalog_before_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.brand          := nullif(btrim(new.brand), '');
  new.model          := btrim(coalesce(new.model, ''));
  new.size_label     := nullif(btrim(new.size_label), '');
  new.color_name     := nullif(btrim(new.color_name), '');
  new.category       := nullif(btrim(new.category), '');
  new.usage_notes    := nullif(btrim(new.usage_notes), '');
  new.target_species := coalesce(new.target_species, '{}');

  new.display_name := public.lure_display_name(new.brand, new.model, new.size_label, new.color_name);
  new.identity_key := replace(public.lure_norm(new.display_name), ' ', '');
  new.search_text  := public.lure_norm(
    new.display_name || ' ' || coalesce(new.category, '') || ' ' ||
    array_to_string(new.target_species, ' ')
  );

  if tg_op = 'UPDATE' then
    new.updated_at := now();
  end if;
  return new;
end;
$$;

drop trigger if exists lure_catalog_before_write on public.lure_catalog;
create trigger lure_catalog_before_write
  before insert or update on public.lure_catalog
  for each row execute function public.lure_catalog_before_write();

-- Sécurité (RLS)
--   Lecture  : tout utilisateur connecté (les fiches masquées ne sont visibles que
--              par leur créateur et l'admin).
--   Création : uniquement via publish_lure() — pas d'INSERT direct.
--   Modif.   : le créateur de la fiche ou un admin, et seulement les colonnes
--              « métier » (voir le GRANT plus bas) — jamais created_by / status.
--   Suppr.   : personne depuis l'app. L'admin masque (status = 'hidden') ou fusionne.
alter table public.lure_catalog enable row level security;

drop policy if exists lure_catalog_select on public.lure_catalog;
create policy lure_catalog_select on public.lure_catalog
  for select to authenticated
  using (
    status <> 'hidden'
    or created_by = (select auth.uid())
    or (select public.is_admin())
  );

drop policy if exists lure_catalog_update on public.lure_catalog;
create policy lure_catalog_update on public.lure_catalog
  for update to authenticated
  using      (created_by = (select auth.uid()) or (select public.is_admin()))
  with check (created_by = (select auth.uid()) or (select public.is_admin()));

revoke all on table public.lure_catalog from anon, authenticated;
grant select on table public.lure_catalog to authenticated;
grant update (
  brand, model, size_label, color_name, category,
  depth_min_m, depth_max_m, speed_min_kmh, speed_max_kmh,
  target_species, usage_notes, specs_source, specs_verified, photo_path
) on table public.lure_catalog to authenticated;
grant all on table public.lure_catalog to service_role;

-- ─── 4. user_lures — lien « ma boîte » → catalogue ────────────────────────────
-- Les lignes existantes ne changent pas (catalog_lure_id reste NULL = leurre privé).

alter table public.user_lures add column if not exists photo_url  text;
alter table public.user_lures add column if not exists updated_at timestamptz default now();
alter table public.user_lures add column if not exists catalog_lure_id uuid
  references public.lure_catalog(id) on delete set null;

-- Une fiche du catalogue ne peut être qu'une fois dans une même boîte.
-- (Les leurres privés — catalog_lure_id NULL — ne sont pas concernés.)
create unique index if not exists user_lures_user_catalog_uniq
  on public.user_lures (user_id, catalog_lure_id);
create index if not exists user_lures_catalog_idx
  on public.user_lures (catalog_lure_id);

-- ─── 5. publish_lure — créer (ou retrouver) une fiche + l'ajouter à ma boîte ──
-- SECURITY DEFINER avec vérifications explicites (même approche que redeem_zone_code).
--
-- p_payload (jsonb) :
--   brand, model*, size_label, color_name, category,
--   depth_min_m, depth_max_m, speed_min_kmh, speed_max_kmh,
--   target_species (tableau de textes), usage_notes,
--   photo_path   : photo de la fiche — doit être dans MON dossier lures/<mon id>/
--   user_lure_id : (facultatif) leurre privé existant à publier — son nom est conservé
--   label        : (facultatif) nom dans ma boîte ; par défaut le nom de la fiche
--   photo_url, notes : champs privés de ma boîte
--
-- Si une fiche active porte déjà le même nom normalisé, elle est réutilisée
-- (was_existing = true) : pas de doublon, et la fiche existante n'est pas modifiée.
--
-- Retour : { was_existing, box_existing, user_lure: {...}, catalog: {...} }
-- Erreurs : not_authenticated, invalid_payload, model_required, invalid_photo_path,
--           lure_not_found, already_in_box

create or replace function public.publish_lure(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid        uuid := auth.uid();
  v_brand      text;
  v_model      text;
  v_size       text;
  v_color      text;
  v_photo_path text;
  v_photo_url  text;
  v_notes      text;
  v_label      text;
  v_user_lure  uuid;
  v_species    text[];
  v_key        text;
  v_lure       public.lure_catalog%rowtype;
  v_box        public.user_lures%rowtype;
  v_existing   boolean := false;
  v_box_exists boolean := false;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'invalid_payload';
  end if;

  v_brand      := nullif(btrim(p_payload->>'brand'), '');
  v_model      := btrim(coalesce(p_payload->>'model', ''));
  v_size       := nullif(btrim(p_payload->>'size_label'), '');
  v_color      := nullif(btrim(p_payload->>'color_name'), '');
  v_photo_path := nullif(btrim(p_payload->>'photo_path'), '');
  v_photo_url  := nullif(btrim(p_payload->>'photo_url'), '');
  v_notes      := nullif(btrim(p_payload->>'notes'), '');
  v_label      := nullif(btrim(p_payload->>'label'), '');
  v_user_lure  := nullif(btrim(p_payload->>'user_lure_id'), '')::uuid;

  v_key := replace(
    public.lure_norm(public.lure_display_name(v_brand, v_model, v_size, v_color)), ' ', ''
  );
  if v_model = '' or v_key = '' then
    raise exception 'model_required';
  end if;

  -- La photo d'une fiche doit venir du dossier de l'appelant.
  if v_photo_path is not null and v_photo_path not like 'lures/' || v_uid::text || '/%' then
    raise exception 'invalid_photo_path';
  end if;

  -- Espèces cibles : textes non vides, sans doublon, ordre conservé, 12 au maximum.
  select coalesce(array_agg(x.species order by x.first_pos), '{}')
    into v_species
  from (
    select btrim(e.value) as species, min(e.ordinality) as first_pos
    from jsonb_array_elements_text(
           case when jsonb_typeof(p_payload->'target_species') = 'array'
                then p_payload->'target_species' else '[]'::jsonb end
         ) with ordinality as e(value, ordinality)
    where btrim(e.value) <> ''
    group by btrim(e.value)
  ) x;
  v_species := v_species[1:12];

  -- 1) La fiche existe-t-elle déjà ?
  select * into v_lure
  from public.lure_catalog c
  where c.identity_key = v_key and c.status = 'active';

  if found then
    v_existing := true;
  else
    begin
      insert into public.lure_catalog (
        brand, model, size_label, color_name, category,
        depth_min_m, depth_max_m, speed_min_kmh, speed_max_kmh,
        target_species, usage_notes, specs_source, specs_verified,
        photo_path, created_by
      ) values (
        v_brand, v_model, v_size, v_color, nullif(btrim(p_payload->>'category'), ''),
        (p_payload->>'depth_min_m')::real, (p_payload->>'depth_max_m')::real,
        (p_payload->>'speed_min_kmh')::real, (p_payload->>'speed_max_kmh')::real,
        v_species, nullif(btrim(p_payload->>'usage_notes'), ''),
        coalesce(nullif(btrim(p_payload->>'specs_source'), ''), 'user'),
        coalesce((p_payload->>'specs_verified')::boolean, true),
        v_photo_path, v_uid
      )
      returning * into v_lure;
    exception when unique_violation then
      -- Deux personnes publient le même leurre au même instant : on prend la fiche gagnante.
      select * into v_lure
      from public.lure_catalog c
      where c.identity_key = v_key and c.status = 'active';
      if not found then
        raise;
      end if;
      v_existing := true;
    end;
  end if;

  -- 2) Ma boîte
  if v_user_lure is not null then
    -- Publication d'un leurre privé existant : on le lie, son nom ne change pas
    -- (les prises déjà enregistrées continuent de lui correspondre).
    select * into v_box
    from public.user_lures ul
    where ul.id = v_user_lure and ul.user_id = v_uid
    for update;
    if not found then
      raise exception 'lure_not_found';
    end if;

    if exists (
      select 1 from public.user_lures ul
      where ul.user_id = v_uid and ul.catalog_lure_id = v_lure.id and ul.id <> v_box.id
    ) then
      raise exception 'already_in_box';
    end if;

    update public.user_lures ul
       set catalog_lure_id = v_lure.id,
           size       = coalesce(v_lure.size_label, ul.size),
           color      = coalesce(v_lure.color_name, ul.color),
           photo_url  = coalesce(v_photo_url, ul.photo_url),
           notes      = case when p_payload ? 'notes' then v_notes else ul.notes end,
           updated_at = now()
     where ul.id = v_box.id
     returning * into v_box;
  else
    select exists (
      select 1 from public.user_lures ul
      where ul.user_id = v_uid and ul.catalog_lure_id = v_lure.id
    ) into v_box_exists;

    insert into public.user_lures (user_id, catalog_lure_id, name, size, color, notes, photo_url)
    values (
      v_uid, v_lure.id, coalesce(v_label, v_lure.display_name),
      v_lure.size_label, v_lure.color_name, v_notes, v_photo_url
    )
    on conflict (user_id, catalog_lure_id) do update set updated_at = now()
    returning * into v_box;
  end if;

  return jsonb_build_object(
    'was_existing', v_existing,
    'box_existing', v_box_exists,
    'user_lure',    to_jsonb(v_box),
    'catalog',      to_jsonb(v_lure)
  );
end;
$$;

revoke all on function public.publish_lure(jsonb) from public, anon;
grant execute on function public.publish_lure(jsonb) to authenticated, service_role;

-- ─── 6. add_lure_to_box — ajouter une fiche existante à ma boîte ──────────────
-- Suit les fusions (fiche fusionnée → fiche cible). Si j'ai déjà un leurre privé
-- portant le même nom, c'est lui qui est lié (pas de doublon dans ma boîte).
--
-- Retour : { box_existing, linked_existing, user_lure: {...}, catalog: {...} }
-- Erreurs : not_authenticated, lure_not_found

create or replace function public.add_lure_to_box(p_lure_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid  uuid := auth.uid();
  v_lure public.lure_catalog%rowtype;
  v_box  public.user_lures%rowtype;
  v_hops int := 0;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;

  select * into v_lure from public.lure_catalog c where c.id = p_lure_id;
  if not found then
    raise exception 'lure_not_found';
  end if;

  while v_lure.status = 'merged' and v_lure.merged_into is not null and v_hops < 5 loop
    select * into v_lure from public.lure_catalog c where c.id = v_lure.merged_into;
    if not found then
      raise exception 'lure_not_found';
    end if;
    v_hops := v_hops + 1;
  end loop;

  if v_lure.status <> 'active' then
    raise exception 'lure_not_found';
  end if;

  -- Déjà dans ma boîte ?
  select * into v_box
  from public.user_lures ul
  where ul.user_id = v_uid and ul.catalog_lure_id = v_lure.id;
  if found then
    return jsonb_build_object(
      'box_existing', true, 'linked_existing', false,
      'user_lure', to_jsonb(v_box), 'catalog', to_jsonb(v_lure)
    );
  end if;

  -- Un leurre privé du même nom ? On le lie plutôt que d'en créer un second.
  select * into v_box
  from public.user_lures ul
  where ul.user_id = v_uid
    and ul.catalog_lure_id is null
    and public.lure_norm(ul.name) = public.lure_norm(v_lure.display_name)
  order by ul.created_at
  limit 1
  for update;
  if found then
    update public.user_lures ul
       set catalog_lure_id = v_lure.id, updated_at = now()
     where ul.id = v_box.id
     returning * into v_box;
    return jsonb_build_object(
      'box_existing', false, 'linked_existing', true,
      'user_lure', to_jsonb(v_box), 'catalog', to_jsonb(v_lure)
    );
  end if;

  insert into public.user_lures (user_id, catalog_lure_id, name, size, color)
  values (v_uid, v_lure.id, v_lure.display_name, v_lure.size_label, v_lure.color_name)
  on conflict (user_id, catalog_lure_id) do update set updated_at = now()
  returning * into v_box;

  return jsonb_build_object(
    'box_existing', false, 'linked_existing', false,
    'user_lure', to_jsonb(v_box), 'catalog', to_jsonb(v_lure)
  );
end;
$$;

revoke all on function public.add_lure_to_box(uuid) from public, anon;
grant execute on function public.add_lure_to_box(uuid) to authenticated, service_role;

-- ─── 7. merge_lures — admin : fusionner un doublon ────────────────────────────
-- « p_from » disparaît du catalogue (status = 'merged') ; toutes les boîtes qui
-- le contenaient pointent maintenant vers « p_into ». Les noms dans les boîtes et
-- les prises déjà enregistrées ne changent pas.
-- Utilisable depuis le SQL Editor :  select merge_lures('<id doublon>', '<id à garder>');
--
-- Erreurs : not_authorized, lure_not_found, invalid_merge

create or replace function public.merge_lures(p_from uuid, p_into uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_from     public.lure_catalog%rowtype;
  v_into     public.lure_catalog%rowtype;
  v_moved    int;
  v_unlinked int;
begin
  -- Depuis l'app : réservé aux admins. Depuis le SQL Editor (pas de session
  -- utilisateur), seuls postgres / service_role ont le droit d'exécution.
  if auth.uid() is not null and not public.is_admin() then
    raise exception 'not_authorized';
  end if;
  if p_from is null or p_into is null or p_from = p_into then
    raise exception 'invalid_merge';
  end if;

  select * into v_from from public.lure_catalog c where c.id = p_from for update;
  if not found then raise exception 'lure_not_found'; end if;
  select * into v_into from public.lure_catalog c where c.id = p_into for update;
  if not found then raise exception 'lure_not_found'; end if;
  if v_into.status <> 'active' or v_from.status = 'merged' then
    raise exception 'invalid_merge';
  end if;

  -- Boîtes qui n'ont que le doublon → pointent vers la fiche gardée.
  update public.user_lures ul
     set catalog_lure_id = p_into, updated_at = now()
   where ul.catalog_lure_id = p_from
     and not exists (
       select 1 from public.user_lures x
       where x.user_id = ul.user_id and x.catalog_lure_id = p_into
     );
  get diagnostics v_moved = row_count;

  -- Boîtes qui avaient les deux → le doublon redevient un leurre privé (rien n'est perdu).
  update public.user_lures ul
     set catalog_lure_id = null, updated_at = now()
   where ul.catalog_lure_id = p_from;
  get diagnostics v_unlinked = row_count;

  update public.lure_catalog c
     set status = 'merged', merged_into = p_into
   where c.id = p_from;

  -- La fiche gardée hérite de la photo si elle n'en avait pas.
  if v_into.photo_path is null and v_from.photo_path is not null then
    update public.lure_catalog c set photo_path = v_from.photo_path where c.id = p_into;
  end if;

  return jsonb_build_object('moved', v_moved, 'unlinked', v_unlinked);
end;
$$;

revoke all on function public.merge_lures(uuid, uuid) from public, anon;
grant execute on function public.merge_lures(uuid, uuid) to authenticated, service_role;

-- ─── 8. Fin ───────────────────────────────────────────────────────────────────
-- Demande à l'API Supabase (PostgREST) de relire le schéma tout de suite.
notify pgrst, 'reload schema';

commit;

-- ═══════════════════════════════════════════════════════════════════════════════
-- APRÈS le script — à faire une fois, à la main
-- ═══════════════════════════════════════════════════════════════════════════════
--
-- 1) Te nommer administrateur du catalogue (remplace le courriel par celui de ton compte) :
--
--      insert into public.app_admins (user_id)
--      select id from auth.users where email = 'ton-courriel@exemple.com'
--      on conflict do nothing;
--
-- 2) Vérifier :
--
--      select count(*) as fiches from public.lure_catalog;        -- 0 au départ
--      select count(*) as admins from public.app_admins;          -- 1
--
-- Modération (plus tard, au besoin) :
--      update public.lure_catalog set status = 'hidden' where id = '<id>';   -- masquer une fiche
--      select public.merge_lures('<id du doublon>', '<id à garder>');        -- fusionner
