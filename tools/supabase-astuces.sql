-- Onglet « Astuces » : paquets, astuces et historique des révisions, propres à chaque compte.
-- À coller dans Supabase › SQL Editor, puis « Run ». Peut être relancé sans risque. PostgreSQL 15 ou plus
-- (clé étrangère « on delete set null (paquet_id) »).
-- L'onglet n'apparaît que pour les comptes dont profiles.features contient {"astuces": true} (voir tout en bas).

-- ---------- Paquets d'astuces : matière > chapitre ----------
-- Indépendants des paquets de cartes. Une matière n'existe que par ses chapitres (colonne matiere).
create table if not exists public.astuce_paquets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  matiere text not null check (length(trim(matiere)) > 0),
  nom text not null check (length(trim(nom)) > 0),
  ordre int not null default 0,
  created_at timestamptz not null default now(),
  unique (id, user_id)                          -- cible des clés étrangères composites
);
create index if not exists astuce_paquets_user on public.astuce_paquets (user_id, matiere, ordre);

-- ---------- Astuces ----------
create table if not exists public.astuces (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  paquet_id uuid,
  declencheur text not null check (length(trim(declencheur)) > 0),  -- « Si je vois… » (LaTeX)
  reflexe text not null default '',                                 -- « Je pense à… » (LaTeX)
  exemple text,                                                     -- exemple ou piège (LaTeX)
  type_erreur text check (type_erreur in ('CO', 'ME', 'RA', 'RE', 'CA', 'TP')),  -- accents seulement à l'affichage
  photo text,                                   -- chemin Storage (V3)
  favori boolean not null default false,        -- interface en V2
  a_completer boolean not null default false,   -- réflexe encore vide (ajout rapide) : exclue de la révision
  srs jsonb,                                    -- état renvoyé par schedule() (js/scheduler.js), null = jamais vue
  due date,                                     -- jour de la prochaine révision (journée qui change à 4 h)
  due_at timestamptz,                           -- en apprentissage : heure précise du prochain passage
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id),
  -- Paquet supprimé : l'astuce passe en « sans paquet » (seul paquet_id est vidé).
  -- Composite : une astuce ne peut pointer que vers un paquet du même compte.
  foreign key (paquet_id, user_id) references public.astuce_paquets (id, user_id) on delete set null (paquet_id)
);
create index if not exists astuces_user_due on public.astuces (user_id, due);
create index if not exists astuces_user_paquet on public.astuces (user_id, paquet_id);

create or replace function public.astuces_touch() returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end $$;
drop trigger if exists astuces_touch on public.astuces;
create trigger astuces_touch before update on public.astuces for each row execute function public.astuces_touch();

-- ---------- Historique des révisions ----------
create table if not exists public.astuce_revisions (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  astuce_id uuid not null,
  at timestamptz not null default now(),
  jour date not null,                           -- journée de révision (change à 4 h, heure de l'appareil)
  mode text not null check (mode in ('srs', 'test', 'epreuve')),
  note smallint not null check (note between 1 and 3),  -- 1 raté, 2 hésité, 3 instantané
  ivl int,                                      -- intervalle obtenu, en jours (0 : revient dans la journée)
  temps_ms int,
  foreign key (astuce_id, user_id) references public.astuces (id, user_id) on delete cascade
);
create index if not exists astuce_revisions_user_at on public.astuce_revisions (user_id, at);
create index if not exists astuce_revisions_astuce on public.astuce_revisions (astuce_id);

-- ---------- Droits : chacun ses propres lignes ----------
alter table public.astuce_paquets enable row level security;
alter table public.astuces enable row level security;
alter table public.astuce_revisions enable row level security;
drop policy if exists "astuce_paquets : chacun les siens" on public.astuce_paquets;
create policy "astuce_paquets : chacun les siens" on public.astuce_paquets for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "astuces : chacun les siennes" on public.astuces;
create policy "astuces : chacun les siennes" on public.astuces for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "astuce_revisions : chacun les siennes" on public.astuce_revisions;
create policy "astuce_revisions : chacun les siennes" on public.astuce_revisions for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

revoke all on public.astuce_paquets, public.astuces, public.astuce_revisions from anon;
grant select, insert, update, delete on public.astuce_paquets, public.astuces, public.astuce_revisions to authenticated;
grant usage, select on sequence public.astuce_revisions_id_seq to authenticated;

-- ---------- Photos des astuces (V3) : bucket privé, chacun dans son dossier <uid>/ ----------
-- Compressées dans le navigateur (~200 Ko) ; 512 Ko au plus côté Supabase. Chemin gardé dans astuces.photo.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('astuces-photos', 'astuces-photos', false, 524288, array['image/jpeg', 'image/webp'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;
drop policy if exists "astuces-photos : lecture perso" on storage.objects;
drop policy if exists "astuces-photos : ajout perso" on storage.objects;
drop policy if exists "astuces-photos : modif perso" on storage.objects;
drop policy if exists "astuces-photos : suppression perso" on storage.objects;
create policy "astuces-photos : lecture perso" on storage.objects for select
  using (bucket_id = 'astuces-photos' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "astuces-photos : ajout perso" on storage.objects for insert
  with check (bucket_id = 'astuces-photos' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "astuces-photos : modif perso" on storage.objects for update
  using (bucket_id = 'astuces-photos' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "astuces-photos : suppression perso" on storage.objects for delete
  using (bucket_id = 'astuces-photos' and (storage.foldername(name))[1] = auth.uid()::text);

-- ---------- Activer l'onglet pour un compte (à lancer à part, compte par compte) ----------
-- update public.profiles set features = features || '{"astuces": true}'::jsonb
-- where username = lower('Louison-BLEGER') returning username, features;
