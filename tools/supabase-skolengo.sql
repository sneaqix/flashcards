-- Synchronisation Skolengo faite par le serveur de la classe (server/skolengo-sync.mjs).
-- À coller dans Supabase › SQL Editor, puis « Run ». Peut être relancé sans risque.
--
-- sync_runs : une ligne par synchronisation (minuteur toutes les 4 heures ou bouton « Actualiser »).
-- Le site lit seulement ses propres lignes ; il ne peut en ajouter qu'avec request_sync(), réservée aux
-- comptes qui ont la fonction « edtSync » (le propriétaire du jeton ENT), et au plus une toutes les 5 minutes.
-- Seul le serveur (clé secrète) modifie les lignes.

create table if not exists public.sync_runs (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users on delete cascade,
  source text not null check (source in ('manuel', 'auto')),
  statut text not null default 'en_attente' check (statut in ('en_attente', 'en_cours', 'terminé', 'erreur')),
  erreur text,
  resume jsonb,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);
create index if not exists sync_runs_user_created on public.sync_runs (user_id, created_at desc);
create index if not exists sync_runs_attente on public.sync_runs (statut) where statut in ('en_attente', 'en_cours');

alter table public.sync_runs enable row level security;
drop policy if exists "sync : lecture par soi" on public.sync_runs;
create policy "sync : lecture par soi" on public.sync_runs for select using (auth.uid() = user_id);
revoke insert, update, delete on public.sync_runs from anon, authenticated;
grant select on public.sync_runs to authenticated;

-- Bouton « Actualiser » : renvoie la demande (nouvelle, ou celle déjà en cours).
create or replace function public.request_sync() returns public.sync_runs
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  feats jsonb;
  cur public.sync_runs;
  last timestamptz;
  wait int;
begin
  if uid is null then raise exception 'Connecte-toi d''abord.'; end if;
  select features into feats from public.profiles where id = uid;
  if not coalesce((feats->>'edtSync')::boolean, false) then raise exception 'Actualisation réservée au propriétaire du jeton ENT.'; end if;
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

do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'sync_runs') then
    alter publication supabase_realtime add table public.sync_runs;
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------
-- Partie 2 : à lancer SEULEMENT après la bascule (robot GitHub et script du PC arrêtés).
-- Retire l'ancien bouton (relance de GitHub), le jeton GitHub, et le jeton ENT rangé dans le compte.
-- ---------------------------------------------------------------------------------------------
-- drop function if exists public.request_refresh();
-- delete from public.app_config where key in ('github_token', 'last_refresh');
-- delete from public.docs where path = 'edt/auth.json';
