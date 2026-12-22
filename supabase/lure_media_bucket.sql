-- ═══════════════════════════════════════════════════════════════════════════════
-- PêcheLog — Photos de leurres : bucket public « lure-media »
-- ═══════════════════════════════════════════════════════════════════════════════
-- Ré-exécutable sans danger. Tout le script est dans UNE transaction : s'il échoue,
-- rien n'est modifié.
--
-- Pourquoi un bucket séparé
--   Les photos de leurres sont PARTAGÉES : la photo de référence d'une fiche du
--   catalogue commun est vue par tous les utilisateurs. Les photos de prises, elles,
--   sont PRIVÉES. On ne mélange donc pas les deux :
--     • catch-media  → reste privé (un dossier par utilisateur). Ce script n'y touche pas.
--     • lure-media   → public en lecture par adresse, créé ici.
--
-- Règles du bucket lure-media
--   • lecture  : par l'adresse publique du fichier (c'est ce que fait l'app). Personne
--                ne peut lister les fichiers des autres.
--   • envoi    : utilisateur connecté, uniquement dans SON dossier  lures/<son id>/
--   • contenu  : images seulement, 10 Mo au maximum
--   • remplacement / suppression : personne depuis l'app
--
-- Le chemin enregistré dans lure_catalog.photo_path garde la même forme
-- (lures/<userId>/<fichier>) : il désigne maintenant un fichier de CE bucket.
-- ═══════════════════════════════════════════════════════════════════════════════

begin;

-- ─── 1. Le bucket ─────────────────────────────────────────────────────────────
-- « on conflict do nothing » : si le bucket existe déjà, ses réglages ne sont pas modifiés.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'lure-media', 'lure-media', true, 10485760,
  array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'image/avif']
)
on conflict (id) do nothing;

-- ─── 2. Envoi : dans mon dossier seulement ────────────────────────────────────
drop policy if exists lure_media_insert_own on storage.objects;
create policy lure_media_insert_own on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'lure-media'
    and (storage.foldername(name))[1] = 'lures'
    and (storage.foldername(name))[2] = (select auth.uid())::text
  );

-- ─── 3. Lecture par l'API de stockage : mes fichiers seulement ────────────────
-- (L'affichage d'une photo passe par son adresse publique et ne dépend pas de cette
--  règle ; elle sert à l'API quand elle relit le fichier que je viens d'envoyer.)
drop policy if exists lure_media_select_own on storage.objects;
create policy lure_media_select_own on storage.objects
  for select to authenticated
  using (
    bucket_id = 'lure-media'
    and (storage.foldername(name))[1] = 'lures'
    and (storage.foldername(name))[2] = (select auth.uid())::text
  );

commit;

-- ═══════════════════════════════════════════════════════════════════════════════
-- Vérification (lecture seule)
-- ═══════════════════════════════════════════════════════════════════════════════
--
--   select id, public, file_size_limit, allowed_mime_types from storage.buckets order by id;
--     → catch-media : public = false   |   lure-media : public = true, 10485760
--
--   select policyname, cmd, roles from pg_policies
--   where schemaname = 'storage' and tablename = 'objects' order by policyname;
--     → lure_media_insert_own (INSERT), lure_media_select_own (SELECT), + les deux règles de catch-media
