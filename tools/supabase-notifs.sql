-- Notifications envoyées par le serveur (server/notify.mjs, server/pdf-worker.py).
-- À coller dans Supabase › SQL Editor, puis « Run ». Peut être relancé sans risque.
--
-- Quand un compte modifie notifications/config.json (nouvel appareil, réglages), une ligne est ajoutée
-- à notif_events ; le serveur la reçoit en direct (Realtime) et envoie tout de suite la confirmation.
-- La table ne contient que l'identifiant du compte (pas le contenu des réglages) et se vide toute seule.

create table if not exists public.notif_events (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.notif_events enable row level security;
-- Aucune règle : illisible et non modifiable depuis le site ; seul le serveur (clé secrète) la lit.
revoke all on public.notif_events from anon, authenticated;

create or replace function public.docs_notif_event() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  delete from public.notif_events where created_at < now() - interval '1 day';
  insert into public.notif_events (user_id) values (new.user_id);
  return null;
end $$;
revoke all on function public.docs_notif_event() from public, anon, authenticated;

drop trigger if exists docs_notif_event on public.docs;
create trigger docs_notif_event
  after insert or update of content on public.docs
  for each row when (new.path = 'notifications/config.json')
  execute function public.docs_notif_event();

do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'notif_events') then
    alter publication supabase_realtime add table public.notif_events;
  end if;
end $$;
