-- Génération de cartes depuis un PDF par le serveur (server/pdf-worker.py).
-- À coller dans Supabase › SQL Editor, puis « Run ». Peut être relancé sans risque.
--
-- Fonctionnement :
--   1. le site envoie le PDF dans le bucket pdf-imports, dossier <uid>/ (20 Mo max, PDF seulement) ;
--   2. il appelle request_pdf_job(), seule façon de créer une demande (quota vérifié ici) ;
--   3. le serveur prend les demandes une par une (claim_next_pdf_job), écrit les cartes générées
--      dans pdf_jobs.resultat et passe le statut à « terminé » ou « erreur » ;
--   4. l'élève relit les cartes sur le site, les ajoute à son paquet, puis appelle close_pdf_job().

-- ---------- Demandes ----------
create table if not exists public.pdf_jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users on delete cascade,
  fichier text not null unique,                 -- chemin dans le bucket pdf-imports : <uid>/<nom>.pdf
  nom_fichier text not null,                    -- nom d'origine, pour l'affichage
  taille bigint not null,
  options jsonb not null default '{}'::jsonb,   -- nombre, types, points à travailler, consignes, matière
  destination jsonb not null default '{}'::jsonb, -- paquet choisi (utilisé par le site à la relecture)
  garder_pdf boolean not null default false,    -- ranger le PDF dans le classeur après la relecture
  statut text not null default 'en_attente' check (statut in ('en_attente', 'en_cours', 'terminé', 'erreur')),
  erreur text,
  nb_cartes int,
  resultat jsonb,                               -- { titre, cartes: [...] } en attente de relecture
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  relu_at timestamptz                           -- relecture terminée (cartes ajoutées ou abandonnées)
);
create index if not exists pdf_jobs_user_idx on public.pdf_jobs (user_id, created_at desc);
create index if not exists pdf_jobs_attente_idx on public.pdf_jobs (created_at) where statut = 'en_attente';
-- Un seul PDF traité à la fois, garanti par la base.
create unique index if not exists pdf_jobs_un_seul_en_cours on public.pdf_jobs ((true)) where statut = 'en_cours';

alter table public.pdf_jobs enable row level security;
drop policy if exists "pdf_jobs : lecture par soi" on public.pdf_jobs;
create policy "pdf_jobs : lecture par soi" on public.pdf_jobs for select using (auth.uid() = user_id);
-- Aucune règle d'écriture : le site passe par les fonctions ci-dessous, le serveur par la clé secrète.
revoke insert, update, delete on public.pdf_jobs from anon, authenticated;

-- ---------- Quota : 3 demandes par jour (heure de Paris), sauf comptes avec features.pdfIllimite ----------
create or replace function public.pdf_quota_restant() returns int
language plpgsql security definer set search_path = public stable as $$
declare
  uid uuid := auth.uid();
  feats jsonb;
  used int;
begin
  if uid is null then return 0; end if;
  select features into feats from public.profiles where id = uid;
  if not found then return 0; end if;
  if coalesce((feats->>'pdfIllimite')::boolean, false) then return 999; end if;
  select count(*) into used from public.pdf_jobs
  where user_id = uid and (created_at at time zone 'Europe/Paris')::date = (now() at time zone 'Europe/Paris')::date;
  return greatest(0, 3 - used);
end $$;
revoke all on function public.pdf_quota_restant() from public, anon;
grant execute on function public.pdf_quota_restant() to authenticated;

-- Envoi d'un PDF autorisé : quota non épuisé et au plus 3 PDF en attente dans son dossier.
create or replace function public.pdf_upload_ok() returns boolean
language sql security definer set search_path = public stable as $$
  select public.pdf_quota_restant() > 0
     and (select count(*) from storage.objects
          where bucket_id = 'pdf-imports' and (storage.foldername(name))[1] = auth.uid()::text) < 3;
$$;
revoke all on function public.pdf_upload_ok() from public, anon;
grant execute on function public.pdf_upload_ok() to authenticated;

-- ---------- Bucket : privé, 20 Mo, PDF seulement ----------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('pdf-imports', 'pdf-imports', false, 20971520, array['application/pdf'])
on conflict (id) do update set public = false, file_size_limit = 20971520, allowed_mime_types = array['application/pdf'];

drop policy if exists "pdf-imports : lecture perso" on storage.objects;
drop policy if exists "pdf-imports : ajout perso" on storage.objects;
drop policy if exists "pdf-imports : suppression perso" on storage.objects;
create policy "pdf-imports : lecture perso" on storage.objects for select
  using (bucket_id = 'pdf-imports' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "pdf-imports : ajout perso" on storage.objects for insert
  with check (bucket_id = 'pdf-imports' and (storage.foldername(name))[1] = auth.uid()::text
              and lower(name) like '%.pdf' and public.pdf_upload_ok());
create policy "pdf-imports : suppression perso" on storage.objects for delete
  using (bucket_id = 'pdf-imports' and (storage.foldername(name))[1] = auth.uid()::text);
-- Pas de règle de modification : un PDF envoyé ne peut pas être remplacé.

-- ---------- Création d'une demande ----------
create or replace function public.request_pdf_job(p_fichier text, p_nom text, p_options jsonb, p_destination jsonb, p_garder_pdf boolean)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  obj record;
  sz bigint;
  n int;
  new_id uuid;
begin
  if uid is null then raise exception 'non connecté'; end if;
  -- Verrou par compte : deux demandes simultanées ne peuvent pas dépasser le quota.
  perform pg_advisory_xact_lock(hashtext('pdf_jobs:' || uid::text));
  if public.pdf_quota_restant() <= 0 then
    raise exception 'quota : 3 PDF par jour au maximum, réessaie demain';
  end if;
  if p_fichier is null or split_part(p_fichier, '/', 1) <> uid::text or p_fichier !~ '^[0-9a-f-]{36}/[A-Za-z0-9._-]{1,120}\.pdf$' then
    raise exception 'fichier invalide';
  end if;
  select metadata into obj from storage.objects where bucket_id = 'pdf-imports' and name = p_fichier;
  if not found then raise exception 'PDF introuvable : envoie-le d''abord'; end if;
  sz := coalesce((obj.metadata->>'size')::bigint, 0);
  if sz <= 0 or sz > 20971520 then raise exception 'PDF trop volumineux (20 Mo maximum)'; end if;
  if exists (select 1 from public.pdf_jobs where fichier = p_fichier) then raise exception 'demande déjà créée pour ce fichier'; end if;
  -- Options : bornées pour que personne ne puisse envoyer n'importe quoi au serveur.
  if p_options is null or jsonb_typeof(p_options) <> 'object' or length(p_options::text) > 3000 then raise exception 'options invalides'; end if;
  if p_destination is null or jsonb_typeof(p_destination) <> 'object' or length(p_destination::text) > 1000 then raise exception 'destination invalide'; end if;
  n := coalesce((p_options->>'count')::int, 0);
  if n < 0 or n > 80 then raise exception 'nombre de cartes : 80 au maximum'; end if;
  if length(coalesce(p_options->>'consignes', '')) > 1500 then raise exception 'consignes trop longues (1 500 caractères au maximum)'; end if;
  insert into public.pdf_jobs (user_id, fichier, nom_fichier, taille, options, destination, garder_pdf)
  values (uid, p_fichier, left(coalesce(nullif(trim(p_nom), ''), 'cours.pdf'), 200), sz, p_options, p_destination, coalesce(p_garder_pdf, false))
  returning id into new_id;
  return new_id;
end $$;
revoke all on function public.request_pdf_job(text, text, jsonb, jsonb, boolean) from public, anon;
grant execute on function public.request_pdf_job(text, text, jsonb, jsonb, boolean) to authenticated;

-- Fin de la relecture (cartes ajoutées ou abandonnées) : les cartes générées sont effacées.
create or replace function public.close_pdf_job(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  update public.pdf_jobs set relu_at = now(), resultat = null
  where id = p_id and user_id = auth.uid() and statut in ('terminé', 'erreur') and relu_at is null;
end $$;
revoke all on function public.close_pdf_job(uuid) from public, anon;
grant execute on function public.close_pdf_job(uuid) to authenticated;

-- Place dans la file d'attente : nombre de demandes (de toute la classe) à traiter avant celle-ci.
create or replace function public.pdf_queue_position(p_id uuid) returns int
language sql security definer set search_path = public stable as $$
  select (select count(*)::int from public.pdf_jobs o
          where o.statut = 'en_cours' or (o.statut = 'en_attente' and o.created_at < j.created_at))
  from public.pdf_jobs j
  where j.id = p_id and j.user_id = auth.uid() and j.statut = 'en_attente';
$$;
revoke all on function public.pdf_queue_position(uuid) from public, anon;
grant execute on function public.pdf_queue_position(uuid) to authenticated;

-- Annulation d'une demande pas encore commencée (elle compte quand même dans le quota du jour).
create or replace function public.cancel_pdf_job(p_id uuid) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update public.pdf_jobs set statut = 'erreur', erreur = 'Demande annulée.', finished_at = now(), relu_at = now()
  where id = p_id and user_id = auth.uid() and statut = 'en_attente';
  return found;
end $$;
revoke all on function public.cancel_pdf_job(uuid) from public, anon;
grant execute on function public.cancel_pdf_job(uuid) to authenticated;

-- ---------- Serveur (clé secrète seulement) ----------
-- Prend la plus ancienne demande en attente ; null si aucune, ou si une autre est déjà en cours.
create or replace function public.claim_next_pdf_job() returns setof public.pdf_jobs
language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from public.pdf_jobs where statut = 'en_cours') then return; end if;
  return query
  with pris as (
    update public.pdf_jobs set statut = 'en_cours', started_at = now(), erreur = null
    where id = (select id from public.pdf_jobs where statut = 'en_attente' order by created_at limit 1 for update skip locked)
    returning *
  )
  select * from pris;
exception when unique_violation then
  return; -- une autre demande vient de passer en cours
end $$;
revoke all on function public.claim_next_pdf_job() from public, anon, authenticated;
grant execute on function public.claim_next_pdf_job() to service_role;

-- ---------- Statut en direct (Realtime) ----------
do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'pdf_jobs') then
    alter publication supabase_realtime add table public.pdf_jobs;
  end if;
end $$;

-- ---------- Ton compte : pas de limite ----------
update public.profiles set features = features || '{"pdfIllimite": true}'::jsonb where username = 'louison-bleger';
