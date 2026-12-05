-- Assistant de l'onglet Astuces : conversation (une par compte), pièces jointes, brouillons proposés par Claude.
-- À coller dans Supabase › SQL Editor, puis « Run ». Peut être relancé sans risque. À lancer APRÈS tools/supabase-astuces.sql.
--
-- Le site ne lit que ses messages (RLS) et n'écrit que par les fonctions asc_* ci-dessous.
-- Le serveur (server/assistant-worker.py, clé secrète dédiée) prend les messages en attente et écrit les réponses
-- par asc_prendre_suivant / asc_terminer / asc_echouer ; il n'écrit jamais dans astuces ni astuce_paquets :
-- c'est le site qui enregistre un brouillon quand l'élève le valide.

-- ---------- Messages ----------
create table if not exists public.astuce_chat_messages (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  contenu text not null default '' check (length(contenu) <= 8000),
  pieces_jointes jsonb not null default '[]'::jsonb,   -- [{chemin, nom, type: image|pdf, taille}]
  brouillons jsonb not null default '[]'::jsonb,       -- réponses : [{id, type, …, etat: en_attente|valide|ignore, resultat?}]
  reponse_a uuid references public.astuce_chat_messages on delete cascade, -- réponse : message de l'élève
  statut text not null default 'termine' check (statut in ('en_attente', 'en_cours', 'termine', 'erreur')),
  erreur text,
  lu_at timestamptz,                                   -- réponse vue dans l'appli (sinon : notification)
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);
create index if not exists asc_messages_user on public.astuce_chat_messages (user_id, created_at);
create index if not exists asc_messages_attente on public.astuce_chat_messages (created_at) where statut = 'en_attente';
-- Un seul message traité à la fois sur le serveur, garanti par la base.
create unique index if not exists asc_messages_un_seul_en_cours on public.astuce_chat_messages ((true)) where statut = 'en_cours';

alter table public.astuce_chat_messages enable row level security;
drop policy if exists "asc : lecture par soi" on public.astuce_chat_messages;
create policy "asc : lecture par soi" on public.astuce_chat_messages for select using (auth.uid() = user_id);
-- Aucune règle d'écriture : le site passe par les fonctions ci-dessous.
revoke insert, update, delete on public.astuce_chat_messages from anon, authenticated;
grant select on public.astuce_chat_messages to authenticated;

-- ---------- Bucket des pièces jointes : privé, 20 Mo, photos (JPEG, WebP) et PDF ----------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('astuces-chat', 'astuces-chat', false, 20971520, array['image/jpeg', 'image/webp', 'application/pdf'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;
drop policy if exists "astuces-chat : lecture perso" on storage.objects;
drop policy if exists "astuces-chat : ajout perso" on storage.objects;
drop policy if exists "astuces-chat : suppression perso" on storage.objects;
create policy "astuces-chat : lecture perso" on storage.objects for select
  using (bucket_id = 'astuces-chat' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "astuces-chat : ajout perso" on storage.objects for insert
  with check (bucket_id = 'astuces-chat' and (storage.foldername(name))[1] = auth.uid()::text
              and name ~ '^[0-9a-f-]{36}/[A-Za-z0-9_-]{1,80}\.(jpg|webp|pdf)$');
create policy "astuces-chat : suppression perso" on storage.objects for delete
  using (bucket_id = 'astuces-chat' and (storage.foldername(name))[1] = auth.uid()::text);
-- Pas de règle de modification : une pièce jointe envoyée ne peut pas être remplacée.

-- ---------- Site : envoi d'un message ----------
-- p_pieces : [{chemin, nom}] ; type et taille sont relus dans le stockage. Limites : 4 000 caractères, 4 pièces jointes,
-- photos de 1 Mo au plus (compressées par le site), PDF de 20 Mo au plus, 40 messages par jour (heure de Paris),
-- un seul message en attente ou en cours.
create or replace function public.asc_envoyer(p_contenu text, p_pieces jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  feats jsonb;
  txt text := btrim(coalesce(p_contenu, ''));
  pj jsonb;
  pieces jsonb := '[]'::jsonb;
  chemin text;
  sz bigint;
  kind text;
  new_id uuid;
begin
  if uid is null then raise exception 'non connecté'; end if;
  select features into feats from public.profiles where id = uid;
  if not coalesce((feats->>'astuces')::boolean, false) then raise exception 'assistant non activé pour ce compte'; end if;
  perform pg_advisory_xact_lock(hashtext('asc:' || uid::text));
  if exists (select 1 from public.astuce_chat_messages where user_id = uid and statut in ('en_attente', 'en_cours')) then
    raise exception 'un message est déjà en cours de traitement';
  end if;
  if (select count(*) from public.astuce_chat_messages
      where user_id = uid and role = 'user'
        and (created_at at time zone 'Europe/Paris')::date = (now() at time zone 'Europe/Paris')::date) >= 40 then
    raise exception 'limite atteinte : 40 messages par jour, réessaie demain';
  end if;
  if length(txt) > 4000 then raise exception 'message trop long (4 000 caractères au maximum)'; end if;
  if p_pieces is null then p_pieces := '[]'::jsonb; end if;
  if jsonb_typeof(p_pieces) <> 'array' or jsonb_array_length(p_pieces) > 4 then raise exception 'pièces jointes : 4 au maximum'; end if;
  for pj in select * from jsonb_array_elements(p_pieces) loop
    chemin := pj->>'chemin';
    if chemin is null or split_part(chemin, '/', 1) <> uid::text or chemin !~ '^[0-9a-f-]{36}/[A-Za-z0-9_-]{1,80}\.(jpg|webp|pdf)$' then
      raise exception 'pièce jointe invalide';
    end if;
    select coalesce((metadata->>'size')::bigint, 0) into sz from storage.objects where bucket_id = 'astuces-chat' and name = chemin;
    if not found then raise exception 'pièce jointe introuvable : renvoie-la'; end if;
    kind := case when chemin ~ '\.pdf$' then 'pdf' else 'image' end;
    if sz <= 0 or (kind = 'pdf' and sz > 20971520) or (kind = 'image' and sz > 1048576) then
      raise exception 'pièce jointe trop volumineuse';
    end if;
    pieces := pieces || jsonb_build_object('chemin', chemin, 'type', kind, 'taille', sz,
      'nom', left(coalesce(nullif(btrim(pj->>'nom'), ''), case when kind = 'pdf' then 'document.pdf' else 'photo.jpg' end), 120));
  end loop;
  if txt = '' and jsonb_array_length(pieces) = 0 then raise exception 'message vide'; end if;
  insert into public.astuce_chat_messages (user_id, role, contenu, pieces_jointes, statut)
  values (uid, 'user', txt, pieces, 'en_attente') returning id into new_id;
  return new_id;
end $$;

-- Nouvel essai d'un message en erreur.
create or replace function public.asc_reessayer(p_id uuid) returns boolean
language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid();
begin
  perform pg_advisory_xact_lock(hashtext('asc:' || uid::text));
  if exists (select 1 from public.astuce_chat_messages where user_id = uid and statut in ('en_attente', 'en_cours')) then
    raise exception 'un message est déjà en cours de traitement';
  end if;
  update public.astuce_chat_messages set statut = 'en_attente', erreur = null, started_at = null, finished_at = null
  where id = p_id and user_id = uid and role = 'user' and statut = 'erreur';
  return found;
end $$;

-- Abandon d'un message pas encore pris par le serveur (serveur arrêté).
create or replace function public.asc_annuler(p_id uuid) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update public.astuce_chat_messages set statut = 'erreur', erreur = 'Message annulé.', finished_at = now()
  where id = p_id and user_id = auth.uid() and role = 'user' and statut = 'en_attente';
  return found;
end $$;

-- État d'un brouillon (en_attente, valide, ignore) et identifiant de ce que le site a créé ; le texte de
-- la réponse et le contenu des brouillons ne peuvent pas être modifiés.
create or replace function public.asc_brouillon(p_message uuid, p_brouillon text, p_etat text, p_resultat uuid) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if p_etat not in ('en_attente', 'valide', 'ignore') then raise exception 'état invalide'; end if;
  update public.astuce_chat_messages m
  set brouillons = (
    select coalesce(jsonb_agg(
      case when b->>'id' = p_brouillon
        then (b - 'resultat') || jsonb_build_object('etat', p_etat)
             || case when p_resultat is not null then jsonb_build_object('resultat', p_resultat) else '{}'::jsonb end
        else b end order by ord), '[]'::jsonb)
    from jsonb_array_elements(m.brouillons) with ordinality as e(b, ord))
  where m.id = p_message and m.user_id = auth.uid() and m.role = 'assistant'
    and exists (select 1 from jsonb_array_elements(m.brouillons) b where b->>'id' = p_brouillon);
  return found;
end $$;

-- Réponse vue dans l'appli : pas de notification.
create or replace function public.asc_marquer_lu(p_id uuid) returns void
language sql security definer set search_path = public as $$
  update public.astuce_chat_messages set lu_at = now()
  where id = p_id and user_id = auth.uid() and role = 'assistant' and lu_at is null;
$$;

-- « Nouvelle conversation » : supprime tous les messages ; renvoie les chemins des pièces jointes,
-- que le site supprime ensuite du bucket (les fichiers ne s'effacent pas en SQL).
create or replace function public.asc_reinitialiser() returns setof text
language plpgsql security definer set search_path = public as $$
declare uid uuid := auth.uid();
begin
  if uid is null then raise exception 'non connecté'; end if;
  return query
    select distinct pj->>'chemin' from public.astuce_chat_messages m, jsonb_array_elements(m.pieces_jointes) pj
    where m.user_id = uid and pj->>'chemin' is not null;
  delete from public.astuce_chat_messages where user_id = uid;
end $$;

revoke all on function public.asc_envoyer(text, jsonb) from public, anon;
revoke all on function public.asc_reessayer(uuid) from public, anon;
revoke all on function public.asc_annuler(uuid) from public, anon;
revoke all on function public.asc_brouillon(uuid, text, text, uuid) from public, anon;
revoke all on function public.asc_marquer_lu(uuid) from public, anon;
revoke all on function public.asc_reinitialiser() from public, anon;
grant execute on function public.asc_envoyer(text, jsonb) to authenticated;
grant execute on function public.asc_reessayer(uuid) to authenticated;
grant execute on function public.asc_annuler(uuid) to authenticated;
grant execute on function public.asc_brouillon(uuid, text, text, uuid) to authenticated;
grant execute on function public.asc_marquer_lu(uuid) to authenticated;
grant execute on function public.asc_reinitialiser() to authenticated;

-- ---------- Serveur (clé secrète seulement) ----------
-- Prend le plus ancien message en attente ; rien si aucun, ou si un autre est déjà en cours.
create or replace function public.asc_prendre_suivant() returns setof public.astuce_chat_messages
language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from public.astuce_chat_messages where statut = 'en_cours') then return; end if;
  return query
  with pris as (
    update public.astuce_chat_messages set statut = 'en_cours', started_at = now(), erreur = null
    where id = (select id from public.astuce_chat_messages where statut = 'en_attente' order by created_at limit 1 for update skip locked)
    returning *
  )
  select * from pris;
exception when unique_violation then
  return;
end $$;

-- Réponse de l'assistant ; null si le message a disparu entre-temps (« Nouvelle conversation »).
create or replace function public.asc_terminer(p_id uuid, p_texte text, p_brouillons jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  msg public.astuce_chat_messages;
  new_id uuid;
begin
  select * into msg from public.astuce_chat_messages where id = p_id and role = 'user' and statut = 'en_cours' for update;
  if not found then return null; end if;
  insert into public.astuce_chat_messages (user_id, role, contenu, brouillons, reponse_a, statut, finished_at)
  values (msg.user_id, 'assistant', left(coalesce(p_texte, ''), 8000), coalesce(p_brouillons, '[]'::jsonb), p_id, 'termine', now())
  returning id into new_id;
  update public.astuce_chat_messages set statut = 'termine', finished_at = now(), erreur = null where id = p_id;
  return new_id;
end $$;

create or replace function public.asc_echouer(p_id uuid, p_erreur text) returns void
language sql security definer set search_path = public as $$
  update public.astuce_chat_messages set statut = 'erreur', erreur = left(coalesce(p_erreur, 'Erreur.'), 500), finished_at = now()
  where id = p_id and role = 'user' and statut = 'en_cours';
$$;

-- Fichiers du bucket qui ne sont plus cités par aucun message, envoyés il y a plus de 24 h (nettoyage quotidien).
create or replace function public.asc_orphelins(p_limit int) returns setof text
language sql security definer set search_path = public, storage stable as $$
  select o.name from storage.objects o
  where o.bucket_id = 'astuces-chat' and o.created_at < now() - interval '24 hours'
    and not exists (select 1 from public.astuce_chat_messages m, jsonb_array_elements(m.pieces_jointes) pj
                    where pj->>'chemin' = o.name)
  order by o.created_at limit greatest(1, least(coalesce(p_limit, 200), 1000));
$$;

revoke all on function public.asc_prendre_suivant() from public, anon, authenticated;
revoke all on function public.asc_terminer(uuid, text, jsonb) from public, anon, authenticated;
revoke all on function public.asc_echouer(uuid, text) from public, anon, authenticated;
revoke all on function public.asc_orphelins(int) from public, anon, authenticated;
grant execute on function public.asc_prendre_suivant() to service_role;
grant execute on function public.asc_terminer(uuid, text, jsonb) to service_role;
grant execute on function public.asc_echouer(uuid, text) to service_role;
grant execute on function public.asc_orphelins(int) to service_role;

-- ---------- Suivi en direct (Realtime) : le site suit ses messages, le serveur les nouveaux messages ----------
do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'astuce_chat_messages') then
    alter publication supabase_realtime add table public.astuce_chat_messages;
  end if;
end $$;
