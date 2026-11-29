-- Connexion de chaque compte à Mon Bureau Numérique (Skolengo), synchronisé par le serveur de la classe
-- (server/skolengo-sync.mjs). À coller dans Supabase › SQL Editor, puis « Run ». Peut être relancé sans risque.
-- À lancer APRÈS tools/supabase-skolengo.sql.
--
-- Aucun mot de passe ENT ne passe par ici : l'élève se connecte sur le site de MBN, un favori rapporte le
-- code de connexion (chiffré dans le navigateur avec la clé publique du serveur) et seul le serveur
-- l'échange contre les jetons, qu'il range chiffrés (AES-256-GCM, clé uniquement dans son .env).
--
-- ent_accounts, ent_links, ent_purges : RLS activée, AUCUNE règle, aucun droit pour anon/authenticated :
-- illisibles et non modifiables depuis le site, même connecté. Le site passe seulement par les fonctions
-- ci-dessous, qui ne renvoient jamais un jeton ni un code.

-- ---------- Comptes ENT reliés (jetons chiffrés) ----------
create table if not exists public.ent_accounts (
  user_id uuid primary key references auth.users on delete cascade,
  ent_ref text not null unique,          -- empreinte (HMAC) de l'identifiant ENT : un compte ENT = un seul compte de l'appli
  token_enc text not null,               -- jetons OpenID Connect chiffrés par le serveur
  token_gen int not null default 1,      -- +1 à chaque nouvelle connexion (un vieux passage n'écrase pas le nouveau jeton)
  state_enc text,                        -- notes et devoirs déjà connus (notifications), chiffrés
  statut text not null default 'actif' check (statut in ('actif', 'expiré')),
  erreur text,
  consent_version int not null,
  consented_at timestamptz not null,
  connected_at timestamptz not null default now(),
  refreshed_at timestamptz,
  last_try_at timestamptz,
  last_ok_at timestamptz,
  busy_until timestamptz                 -- un seul passage à la fois par compte
);
alter table public.ent_accounts enable row level security;
revoke all on public.ent_accounts from anon, authenticated;

-- ---------- Connexions en cours (le code y reste quelques secondes, chiffré, puis est effacé) ----------
create table if not exists public.ent_links (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users on delete cascade,
  state uuid not null unique default gen_random_uuid(),   -- secret à usage unique : relie le retour de MBN au compte
  consent_version int not null,
  code_enc text,
  statut text not null default 'attente_code' check (statut in ('attente_code', 'en_attente', 'en_cours', 'terminé', 'erreur', 'annulé')),
  erreur text,
  essais int not null default 0,
  created_at timestamptz not null default now(),
  submitted_at timestamptz,
  finished_at timestamptz
);
create index if not exists ent_links_user on public.ent_links (user_id, created_at desc);
alter table public.ent_links enable row level security;
revoke all on public.ent_links from anon, authenticated;

-- ---------- Déconnexions : le serveur révoque le jeton chez MBN et efface fichiers et éléments ENT ----------
create table if not exists public.ent_purges (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  token_enc text,
  created_at timestamptz not null default now()
);
alter table public.ent_purges enable row level security;
revoke all on public.ent_purges from anon, authenticated;

-- ---------- Qui peut connecter son ENT : fonction « entConnect », ou tout le monde quand ent_open = true ----------
create or replace function public.ent_can_connect(uid uuid) returns boolean
language sql security definer stable set search_path = public as $$
  select coalesce((select value from public.app_config where key = 'ent_open'), 'false') = 'true'
      or coalesce((select (features->>'entConnect')::boolean from public.profiles where id = uid), false);
$$;
revoke all on function public.ent_can_connect(uuid) from public, anon, authenticated;

-- État de la connexion du compte (jamais de jeton).
create or replace function public.ent_status() returns jsonb
language plpgsql security definer stable set search_path = public as $$
declare
  uid uuid := auth.uid();
  a public.ent_accounts;
begin
  if uid is null then raise exception 'Connecte-toi d''abord.'; end if;
  select * into a from public.ent_accounts where user_id = uid;
  return jsonb_build_object(
    'peut_connecter', public.ent_can_connect(uid),
    'consentement', 1,
    'connecte', a.user_id is not null,
    'statut', a.statut,
    'erreur', a.erreur,
    'connecte_le', a.connected_at,
    'dernier_succes', a.last_ok_at,
    'dernier_essai', a.last_try_at,
    'suppression_en_cours', exists (select 1 from public.ent_purges where user_id = uid));
end $$;
revoke all on function public.ent_status() from public, anon;
grant execute on function public.ent_status() to authenticated;

-- Début de connexion (case de consentement cochée) : renvoie le secret « state » à mettre dans le lien MBN.
create or replace function public.ent_link_start(p_consent int) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  s uuid;
begin
  if uid is null then raise exception 'Connecte-toi d''abord.'; end if;
  if not public.ent_can_connect(uid) then raise exception 'La connexion à l''ENT n''est pas encore ouverte à ton compte.'; end if;
  if p_consent is distinct from 1 then raise exception 'Lis le texte et coche la case pour continuer.'; end if;
  perform pg_advisory_xact_lock(hashtext('ent_link:' || uid::text));
  if (select count(*) from public.ent_links where user_id = uid and created_at > now() - interval '1 hour') >= 10 then
    raise exception 'Trop d''essais de connexion : réessaie dans une heure.';
  end if;
  delete from public.ent_links where created_at < now() - interval '1 day';
  update public.ent_links set statut = 'annulé', finished_at = now() where user_id = uid and statut = 'attente_code';
  insert into public.ent_links (user_id, consent_version) values (uid, p_consent) returning state into s;
  return s;
end $$;
revoke all on function public.ent_link_start(int) from public, anon;
grant execute on function public.ent_link_start(int) to authenticated;

-- Retour du favori : code de connexion CHIFFRÉ par le navigateur. Le secret « state » suffit (la page
-- peut s'ouvrir dans un navigateur où l'on n'est pas connecté à l'appli, comme Safari depuis l'appli iPhone).
create or replace function public.ent_link_submit(p_state uuid, p_code text) returns void
language plpgsql security definer set search_path = public as $$
declare n bigint;
begin
  if p_code is null or length(p_code) not between 100 and 2000 or p_code !~ '^[A-Za-z0-9+/=]+$' then
    raise exception 'Code de connexion illisible.';
  end if;
  update public.ent_links
     set code_enc = p_code, statut = 'en_attente', submitted_at = now(), essais = essais + 1, erreur = null
   where state = p_state and statut in ('attente_code', 'erreur') and essais < 5 and created_at > now() - interval '30 minutes'
  returning id into n;
  if n is null then raise exception 'Lien de connexion expiré ou déjà utilisé : recommence depuis Réglages › Mon ENT.'; end if;
end $$;
revoke all on function public.ent_link_submit(uuid, text) from public;
grant execute on function public.ent_link_submit(uuid, text) to anon, authenticated;

create or replace function public.ent_link_status(p_state uuid) returns jsonb
language sql security definer stable set search_path = public as $$
  select jsonb_build_object('statut', statut, 'erreur', erreur)
    from public.ent_links where state = p_state and created_at > now() - interval '1 day';
$$;
revoke all on function public.ent_link_status(uuid) from public;
grant execute on function public.ent_link_status(uuid) to anon, authenticated;

-- « Déconnecter mon ENT et supprimer mes données » : jeton retiré tout de suite (le serveur le révoque chez
-- MBN), emploi du temps, notes et historique effacés ; le serveur retire ensuite du calendrier et du
-- classeur les devoirs et PDF venus de l'ENT (en gardant ce que l'élève a ajouté lui-même).
create or replace function public.ent_disconnect() returns void
language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid();
begin
  if uid is null then raise exception 'Connecte-toi d''abord.'; end if;
  insert into public.ent_purges (user_id, token_enc)
    select user_id, token_enc from public.ent_accounts where user_id = uid;
  if not found then insert into public.ent_purges (user_id) values (uid); end if;
  delete from public.ent_accounts where user_id = uid;
  delete from public.ent_links where user_id = uid;
  delete from public.sync_runs where user_id = uid;
  delete from public.docs where user_id = uid and path in ('edt/edt.json', 'edt/notes.json', 'edt/notes-history.json');
  update public.profiles set features = features - 'notes' - 'edt' - 'edtSync' where id = uid;
end $$;
revoke all on function public.ent_disconnect() from public, anon;
grant execute on function public.ent_disconnect() to authenticated;

-- ---------- Bouton « Actualiser » : ouvert à tout compte dont l'ENT est connecté ----------
alter table public.sync_runs drop constraint if exists sync_runs_source_check;
alter table public.sync_runs add constraint sync_runs_source_check check (source in ('manuel', 'auto', 'connexion'));

create or replace function public.request_sync() returns public.sync_runs
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  st text;
  cur public.sync_runs;
  last timestamptz;
  wait int;
begin
  if uid is null then raise exception 'Connecte-toi d''abord.'; end if;
  select statut into st from public.ent_accounts where user_id = uid;
  if st is null then raise exception 'Connecte d''abord ton ENT dans Réglages › Mon ENT.'; end if;
  if st <> 'actif' then raise exception 'Ta connexion à Mon Bureau Numérique a expiré : reconnecte-la dans Réglages › Mon ENT.'; end if;
  perform pg_advisory_xact_lock(hashtext('request_sync:' || uid::text));
  -- Déjà une synchronisation en attente ou en cours : on renvoie celle-là.
  select * into cur from public.sync_runs
    where user_id = uid and statut in ('en_attente', 'en_cours') and created_at > now() - interval '15 minutes'
    order by created_at desc limit 1;
  if found then return cur; end if;
  select max(created_at) into last from public.sync_runs where user_id = uid and source = 'manuel';
  if last is not null and last > now() - interval '5 minutes' then
    wait := ceil(extract(epoch from (last + interval '5 minutes' - now())) / 60.0);
    raise exception 'Dernière actualisation il y a moins de 5 minutes : réessaie dans % min.', wait;
  end if;
  delete from public.sync_runs where user_id = uid and created_at < now() - interval '60 days';
  insert into public.sync_runs (user_id, source) values (uid, 'manuel') returning * into cur;
  return cur;
end $$;
revoke all on function public.request_sync() from public, anon;
grant execute on function public.request_sync() to authenticated;

-- ---------- Realtime : le serveur reçoit tout de suite les codes de connexion et les déconnexions ----------
do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'ent_links') then
    alter publication supabase_realtime add table public.ent_links;
  end if;
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'ent_purges') then
    alter publication supabase_realtime add table public.ent_purges;
  end if;
end $$;

-- ---------- Ouverture progressive ----------
-- Phase de test : seuls les comptes avec la fonction « entConnect » voient la connexion.
update public.profiles set features = features || '{"entConnect": true}'::jsonb where username = 'louison-bleger';
-- Camarade volontaire (plus tard) :
--   update public.profiles set features = features || '{"entConnect": true}'::jsonb where username = 'IDENTIFIANT';
-- Ouverture à toute la classe (plus tard) :
--   insert into public.app_config (key, value) values ('ent_open', 'true') on conflict (key) do update set value = excluded.value;
