-- ═══════════════════════════════════════════════════════════════════════════════
-- PêcheLog — Leurres, Phase 2 : photos importées en lot + proposition de l'IA
-- ═══════════════════════════════════════════════════════════════════════════════
-- Prérequis : supabase/lure_catalog_migration.sql et supabase/lure_media_bucket.sql.
-- Ré-exécutable sans danger (« if not exists » / « create or replace »).
-- Tout le script est dans UNE transaction : s'il échoue, rien n'est modifié.
--
-- Ce que le script fait :
--   1. lure_images               → une ligne par photo de leurre : brouillon (photo importée,
--                                  à vérifier), référence (photo confirmée d'une fiche) ou rejetée
--   2. lure_ai_usage             → compteur quotidien des analyses par l'IA (garde-fou de coût)
--   3. create_lure_draft()       → enregistre comme brouillon une photo DÉJÀ envoyée au bucket
--   4. begin_lure_analysis()     → réserve une analyse : le brouillon est à moi, quota respecté
--   5. save_lure_analysis()      → range la proposition de l'IA sur le brouillon
--   6. reject_lure_draft()       → écarte une photo
--   7. publish_lure_from_draft() → publie le leurre d'un brouillon (par publish_lure) et fait de
--                                  sa photo une photo de référence, en une seule transaction
--   8. reprise des photos de référence des fiches créées en Phase 1
--
-- Ce que le script NE touche PAS : catches, trips, catch_media, lure_catalog, user_lures,
-- ni publish_lure() (inchangée : publish_lure_from_draft l'appelle).
--
-- Qui écrit dans lure_images : personne directement. L'app et la fonction serveur
-- « lure-vision » passent par les fonctions ci-dessous, chacune avec les droits de
-- l'utilisateur connecté (aucune n'a besoin de la clé « service_role »).
-- ═══════════════════════════════════════════════════════════════════════════════

begin;

-- ─── 1. lure_images — les photos de leurres ───────────────────────────────────
-- status :
--   'draft'     photo importée, pas encore associée à un leurre (visible de son auteur seulement)
--   'reference' photo confirmée d'une fiche du catalogue (lure_id) — partagée, comme la fiche
--   'rejected'  photo écartée par son auteur
-- ai_status :
--   'none'   pas encore analysée        'done'   une proposition est rangée dans ai_suggestion
--   'empty'  l'IA n'a rien pu proposer  'failed' la dernière tentative a échoué (réessayable)

create table if not exists public.lure_images (
  id                uuid        primary key default gen_random_uuid(),
  user_id           uuid        references public.profiles(id) on delete set null,
  lure_id           uuid        references public.lure_catalog(id) on delete set null,
  status            text        not null default 'draft',

  -- Chemin dans le bucket public lure-media (jamais une URL externe)
  storage_path      text        not null,

  -- Proposition de l'IA (une personne la confirme toujours avant publication)
  ai_status         text        not null default 'none',
  ai_suggestion     jsonb,
  ai_model          text,
  ai_attempts       smallint    not null default 0,
  ai_requested_at   timestamptz,
  -- Fiche active du catalogue qui porte déjà le nom proposé (« déjà au catalogue »)
  suggested_lure_id uuid        references public.lure_catalog(id) on delete set null,

  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),

  constraint lure_images_status    check (status in ('draft', 'reference', 'rejected')),
  constraint lure_images_ai_status check (ai_status in ('none', 'done', 'empty', 'failed')),
  constraint lure_images_path      check (
    storage_path ~ '^lures/[0-9a-f-]{36}/[A-Za-z0-9._-]{1,80}$'
  ),
  constraint lure_images_ai_size   check (
    ai_suggestion is null or octet_length(ai_suggestion::text) <= 6000
  ),
  constraint lure_images_ai_model  check (ai_model is null or char_length(ai_model) <= 80)
);

-- Une photo (un fichier) n'a qu'une ligne : rejouer un envoi ne crée pas de doublon.
create unique index if not exists lure_images_path_uniq
  on public.lure_images (storage_path);
create index if not exists lure_images_user_status_idx
  on public.lure_images (user_id, status, created_at);
create index if not exists lure_images_lure_idx
  on public.lure_images (lure_id);

-- Sécurité (RLS)
--   Lecture  : mes photos (tous états), les photos de référence (partagées), l'admin.
--   Écriture : aucune depuis l'app — uniquement par les fonctions de ce script.
alter table public.lure_images enable row level security;

drop policy if exists lure_images_select on public.lure_images;
create policy lure_images_select on public.lure_images
  for select to authenticated
  using (
    user_id = (select auth.uid())
    or status = 'reference'
    or (select public.is_admin())
  );

revoke all on table public.lure_images from anon, authenticated;
grant select on table public.lure_images to authenticated;
grant all on table public.lure_images to service_role;

-- ─── 2. lure_ai_usage — analyses par l'IA, par utilisateur et par jour ────────
-- Garde-fou de coût : le catalogue est ouvert à tout compte, et chaque analyse
-- coûte (très peu) au propriétaire de l'app. Table invisible pour l'app.

create table if not exists public.lure_ai_usage (
  user_id uuid    not null references public.profiles(id) on delete cascade,
  day     date    not null,
  calls   integer not null default 0,
  primary key (user_id, day)
);

-- Total du jour, tous utilisateurs confondus (plafond global de begin_lure_analysis).
create index if not exists lure_ai_usage_day_idx
  on public.lure_ai_usage (day);

alter table public.lure_ai_usage enable row level security;
revoke all on table public.lure_ai_usage from anon, authenticated;
grant all on table public.lure_ai_usage to service_role;

-- ─── 3. create_lure_draft — une photo envoyée devient un brouillon ────────────
-- L'app envoie d'abord le fichier dans lure-media/lures/<mon id>/, puis appelle
-- cette fonction. Rejouable : la même photo rend toujours la même ligne.
--
-- Retour  : la ligne de lure_images (jsonb)
-- Erreurs : not_authenticated, invalid_photo_path, photo_not_found, too_many_drafts

create or replace function public.create_lure_draft(p_storage_path text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_max_drafts constant int := 500;
  v_uid  uuid := auth.uid();
  v_path text := btrim(coalesce(p_storage_path, ''));
  v_row  public.lure_images%rowtype;
  v_open int;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;

  -- Seulement un fichier de MON dossier.
  if v_path !~ '^lures/[0-9a-f-]{36}/[A-Za-z0-9._-]{1,80}$'
     or v_path not like 'lures/' || v_uid::text || '/%' then
    raise exception 'invalid_photo_path';
  end if;

  -- Déjà enregistrée (envoi rejoué) : on rend la ligne telle qu'elle est — si elle est à moi.
  select * into v_row from public.lure_images i where i.storage_path = v_path;
  if found then
    if v_row.user_id is distinct from v_uid then
      raise exception 'invalid_photo_path';
    end if;
    return to_jsonb(v_row);
  end if;

  -- Le fichier doit réellement être dans le bucket.
  if not exists (
    select 1 from storage.objects o
    where o.bucket_id = 'lure-media' and o.name = v_path
  ) then
    raise exception 'photo_not_found';
  end if;

  select count(*) into v_open
  from public.lure_images i
  where i.user_id = v_uid and i.status = 'draft';
  if v_open >= c_max_drafts then
    raise exception 'too_many_drafts';
  end if;

  insert into public.lure_images (user_id, status, storage_path)
  values (v_uid, 'draft', v_path)
  on conflict (storage_path) do nothing
  returning * into v_row;
  if not found then
    -- Deux appels au même instant : on prend la ligne gagnante.
    select * into v_row from public.lure_images i where i.storage_path = v_path and i.user_id = v_uid;
    if not found then
      raise exception 'invalid_photo_path';
    end if;
  end if;

  return to_jsonb(v_row);
end;
$$;

revoke all on function public.create_lure_draft(text) from public, anon;
grant execute on function public.create_lure_draft(text) to authenticated, service_role;

-- ─── 4. begin_lure_analysis — réserver une analyse par l'IA ───────────────────
-- Appelée par la fonction serveur « lure-vision » AVANT d'interroger l'IA, avec
-- le jeton de l'utilisateur. Vérifie que le brouillon est à lui, compte l'analyse
-- et rend le chemin du fichier : la fonction serveur n'analyse donc jamais une
-- adresse fournie par l'app.
--
-- Une analyse n'est jamais payée deux fois pour rien :
--   • la photo a déjà sa proposition                      → already_analysed ;
--   • une analyse demandée il y a moins de 100 secondes n'a pas encore rendu son
--     résultat (réponse perdue en route, app relancée)     → analysis_in_progress.
-- Dans les deux cas rien n'est compté : l'app relit le brouillon.
--
-- Trois plafonds (les administrateurs sont dispensés des deux derniers) :
--   • 5 analyses par photo ;
--   • 150 analyses par utilisateur et par jour ;
--   • 2000 analyses par jour pour l'ensemble des utilisateurs — l'inscription est
--     ouverte : sans ce plafond, des comptes créés en nombre feraient monter la facture.
--
-- Retour  : { image_id, storage_path, attempts, remaining_today }
-- Erreurs : not_authenticated, draft_not_found, already_analysed, analysis_in_progress,
--           ai_attempts_exceeded, ai_quota_exceeded

create or replace function public.begin_lure_analysis(p_image_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_daily_limit  constant int := 150;   -- analyses par utilisateur et par jour (UTC)
  c_global_limit constant int := 2000;  -- analyses par jour, tous utilisateurs confondus
  c_max_attempts constant int := 5;     -- analyses d'une même photo
  c_running      constant interval := interval '100 seconds';  -- durée maximale d'une analyse côté serveur
  v_uid   uuid := auth.uid();
  v_today date := (now() at time zone 'utc')::date;
  v_row   public.lure_images%rowtype;
  v_admin boolean;
  v_calls int;
  v_total bigint;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;

  select * into v_row
  from public.lure_images i
  where i.id = p_image_id and i.user_id = v_uid and i.status = 'draft'
  for update;
  if not found then
    raise exception 'draft_not_found';
  end if;
  if v_row.ai_status = 'done' then
    raise exception 'already_analysed';
  end if;
  if v_row.ai_status = 'none' and v_row.ai_attempts > 0
     and v_row.ai_requested_at is not null and v_row.ai_requested_at > now() - c_running then
    raise exception 'analysis_in_progress';
  end if;
  if v_row.ai_attempts >= c_max_attempts then
    raise exception 'ai_attempts_exceeded';
  end if;

  v_admin := public.is_admin();

  -- Les réservations du jour passent une à une : le plafond global est exact, même
  -- quand plusieurs comptes réservent au même instant. (Verrou rendu en fin de transaction.)
  perform pg_advisory_xact_lock(hashtext('public.lure_ai_usage'), (v_today - date '2000-01-01'));

  insert into public.lure_ai_usage as u (user_id, day, calls)
  values (v_uid, v_today, 1)
  on conflict (user_id, day) do update set calls = u.calls + 1
  returning u.calls into v_calls;

  -- Refus = exception : le compteur revient à sa valeur d'avant l'appel.
  if not v_admin then
    if v_calls > c_daily_limit then
      raise exception 'ai_quota_exceeded';
    end if;
    select coalesce(sum(u.calls), 0) into v_total
    from public.lure_ai_usage u
    where u.day = v_today;
    if v_total > c_global_limit then
      raise exception 'ai_quota_exceeded';
    end if;
  end if;

  -- Pendant l'analyse, l'état est 'none' avec une demande récente : c'est ce qui permet de
  -- reconnaître une analyse en cours, y compris quand on réessaie après un échec.
  update public.lure_images i
     set ai_status       = 'none',
         ai_attempts     = i.ai_attempts + 1,
         ai_requested_at = now(),
         updated_at      = now()
   where i.id = v_row.id
   returning * into v_row;

  return jsonb_build_object(
    'image_id',        v_row.id,
    'storage_path',    v_row.storage_path,
    'attempts',        v_row.ai_attempts,
    'remaining_today', case when v_admin then null else greatest(c_daily_limit - v_calls, 0) end
  );
end;
$$;

revoke all on function public.begin_lure_analysis(uuid) from public, anon;
grant execute on function public.begin_lure_analysis(uuid) to authenticated, service_role;

-- ─── 5. save_lure_analysis — ranger la proposition de l'IA ────────────────────
-- p_status : 'done' (proposition dans p_suggestion), 'empty' (rien à proposer :
-- pas de leurre visible, plusieurs leurres, refus) ou 'failed' (échec technique).
-- La proposition n'est qu'un pré-remplissage que son auteur relit : elle n'ouvre
-- aucun droit. Elle est bornée en taille.
--
-- Retour  : la ligne de lure_images (jsonb)
-- Erreurs : not_authenticated, invalid_payload, draft_not_found

create or replace function public.save_lure_analysis(
  p_image_id   uuid,
  p_status     text,
  p_suggestion jsonb,
  p_model      text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid   uuid := auth.uid();
  v_row   public.lure_images%rowtype;
  v_key   text;
  v_match uuid;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;
  if p_status is null or p_status not in ('done', 'empty', 'failed') then
    raise exception 'invalid_payload';
  end if;
  if p_suggestion is not null and (
       jsonb_typeof(p_suggestion) <> 'object' or octet_length(p_suggestion::text) > 6000
     ) then
    raise exception 'invalid_payload';
  end if;
  if p_status = 'done' and p_suggestion is null then
    raise exception 'invalid_payload';
  end if;

  select * into v_row
  from public.lure_images i
  where i.id = p_image_id and i.user_id = v_uid and i.status = 'draft'
  for update;
  if not found then
    raise exception 'draft_not_found';
  end if;

  -- Un échec ne remplace pas une proposition déjà obtenue.
  if p_status = 'failed' and v_row.ai_status = 'done' then
    return to_jsonb(v_row);
  end if;

  -- Une fiche active du catalogue porte-t-elle déjà le nom proposé ?
  if p_status = 'done' then
    v_key := replace(
      public.lure_norm(public.lure_display_name(
        p_suggestion->>'brand', p_suggestion->>'model',
        p_suggestion->>'size_label', p_suggestion->>'color_name'
      )), ' ', ''
    );
    if v_key <> '' then
      select c.id into v_match
      from public.lure_catalog c
      where c.identity_key = v_key and c.status = 'active';
    end if;
  end if;

  update public.lure_images i
     set ai_status         = p_status,
         ai_suggestion     = case when p_status = 'failed' then i.ai_suggestion else p_suggestion end,
         ai_model          = left(nullif(btrim(p_model), ''), 80),
         suggested_lure_id = v_match,
         updated_at        = now()
   where i.id = v_row.id
   returning * into v_row;

  return to_jsonb(v_row);
end;
$$;

revoke all on function public.save_lure_analysis(uuid, text, jsonb, text) from public, anon;
grant execute on function public.save_lure_analysis(uuid, text, jsonb, text) to authenticated, service_role;

-- ─── 6. reject_lure_draft — écarter une photo ─────────────────────────────────
-- Le fichier reste dans le bucket (aucune suppression depuis l'app) ; la ligne
-- n'apparaît plus dans les brouillons. Rejouable.
--
-- Retour  : la ligne de lure_images (jsonb)
-- Erreurs : not_authenticated, draft_not_found

create or replace function public.reject_lure_draft(p_image_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_row public.lure_images%rowtype;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;

  select * into v_row
  from public.lure_images i
  where i.id = p_image_id and i.user_id = v_uid
  for update;
  if not found or v_row.status = 'reference' then
    raise exception 'draft_not_found';
  end if;

  if v_row.status = 'draft' then
    update public.lure_images i
       set status = 'rejected', updated_at = now()
     where i.id = v_row.id
     returning * into v_row;
  end if;

  return to_jsonb(v_row);
end;
$$;

revoke all on function public.reject_lure_draft(uuid) from public, anon;
grant execute on function public.reject_lure_draft(uuid) to authenticated, service_role;

-- ─── 7. publish_lure_from_draft — publier le leurre d'un brouillon ────────────
-- Même charge utile que publish_lure() (voir lure_catalog_migration.sql). La photo
-- de la fiche est TOUJOURS celle du brouillon ; « specs_source » vaut 'ai' quand
-- une proposition de l'IA avait été obtenue ; la fiche est marquée vérifiée, puisque
-- son auteur vient de la relire. La photo devient une photo de référence du leurre
-- (fiche créée, ou fiche identique déjà au catalogue).
--
-- Rejouable : un second appel pour un brouillon déjà publié rend le même leurre
-- (replayed = true) au lieu d'une erreur — la réponse du premier a pu se perdre.
--
-- Retour  : celui de publish_lure + { image: {...} }
-- Erreurs : not_authenticated, invalid_payload, draft_not_found, et celles de publish_lure

create or replace function public.publish_lure_from_draft(p_image_id uuid, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid    uuid := auth.uid();
  v_img    public.lure_images%rowtype;
  v_result jsonb;
  v_box    jsonb;
  v_card   jsonb;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'invalid_payload';
  end if;

  select * into v_img
  from public.lure_images i
  where i.id = p_image_id and i.user_id = v_uid
  for update;
  if not found then
    raise exception 'draft_not_found';
  end if;

  -- Déjà publié (appel rejoué) : on rend le leurre tel qu'il est.
  if v_img.status = 'reference' and v_img.lure_id is not null then
    select to_jsonb(ul) into v_box
    from public.user_lures ul
    where ul.user_id = v_uid and ul.catalog_lure_id = v_img.lure_id;
    select to_jsonb(c) into v_card
    from public.lure_catalog c
    where c.id = v_img.lure_id;
    if v_box is not null and v_card is not null then
      return jsonb_build_object(
        'was_existing', true, 'box_existing', true, 'replayed', true,
        'user_lure', v_box, 'catalog', v_card, 'image', to_jsonb(v_img)
      );
    end if;
  end if;
  if v_img.status <> 'draft' then
    raise exception 'draft_not_found';
  end if;

  v_result := public.publish_lure(
    p_payload || jsonb_build_object(
      'photo_path',     v_img.storage_path,
      'specs_source',   case when v_img.ai_status = 'done' then 'ai' else 'user' end,
      'specs_verified', true
    )
  );

  update public.lure_images i
     set status     = 'reference',
         lure_id    = (v_result->'catalog'->>'id')::uuid,
         updated_at = now()
   where i.id = v_img.id
   returning * into v_img;

  return v_result || jsonb_build_object('image', to_jsonb(v_img));
end;
$$;

revoke all on function public.publish_lure_from_draft(uuid, jsonb) from public, anon;
grant execute on function public.publish_lure_from_draft(uuid, jsonb) to authenticated, service_role;

-- ─── 8. Reprise des photos déjà présentes (Phase 1) ───────────────────────────
-- La photo de référence d'une fiche devient une ligne « reference ». Sans effet si
-- elle y est déjà. L'auteur est lu dans le chemin du fichier (lures/<auteur>/…).
--
-- La photo PERSONNELLE d'un leurre de ma boîte (user_lures.photo_url) n'est PAS
-- reprise : elle est privée (« ma photo ») tant que son auteur ne l'a pas publiée,
-- et ce champ est un texte libre que l'app peut écrire.

insert into public.lure_images (user_id, lure_id, status, storage_path)
select p.id, c.id, 'reference', c.photo_path
from public.lure_catalog c
left join public.profiles p
  on p.id::text = substring(c.photo_path from '^lures/([0-9a-f-]{36})/')
where c.photo_path ~ '^lures/[0-9a-f-]{36}/[A-Za-z0-9._-]{1,80}$'
  and c.status = 'active'
on conflict (storage_path) do nothing;

-- ─── 9. Fin ───────────────────────────────────────────────────────────────────
-- Demande à l'API Supabase (PostgREST) de relire le schéma tout de suite.
notify pgrst, 'reload schema';

commit;

-- ═══════════════════════════════════════════════════════════════════════════════
-- APRÈS le script
-- ═══════════════════════════════════════════════════════════════════════════════
--
-- Vérifier :
--      select status, ai_status, count(*) from public.lure_images group by 1, 2;
--
-- La proposition de l'IA demande en plus (rien de cela n'est dans ce script) :
--   • la fonction serveur « lure-vision » (supabase/functions/lure-vision) déployée ;
--   • le secret ANTHROPIC_API_KEY, saisi par le propriétaire dans Supabase
--     (Edge Functions › Secrets) — jamais dans le dépôt.
-- Sans elles, l'import de photos fonctionne : les brouillons se remplissent à la main.
--
-- Modération (au besoin, depuis le SQL Editor) :
--      update public.lure_images set status = 'rejected' where id = '<id>';
--      select user_id, day, calls from public.lure_ai_usage order by day desc, calls desc;
