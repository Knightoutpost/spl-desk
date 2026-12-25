-- 030: optional Chess.com ID at registration and host entry (2026-12-25). Safe to run twice.
-- An empty Chess.com ID is stored as null, never ''. An empty value keeps a saved ID.
-- Players without a Chess.com ID are seeded from Lichess ratings only.

create or replace function registration_conflicts(p_email text, p_lichess text, p_chesscom text) returns text[]
language plpgsql stable security definer set search_path = public as $$
declare
  em text := lower(trim(coalesce(p_email, '')));
  li text := lower(trim(coalesce(p_lichess, '')));
  cc text := nullif(lower(trim(coalesce(p_chesscom, ''))), '');
  pl uuid; pc uuid; owner_l text; owner_c text;
  msgs text[] := '{}';
begin
  select p.id, c.email into pl, owner_l from people p left join person_contacts c on c.person_id = p.id where p.lichess = li;
  select p.id, c.email into pc, owner_c from people p left join person_contacts c on c.person_id = p.id where p.chesscom = cc;
  if owner_l is not null and owner_l <> em then
    msgs := msgs || format('The Lichess ID "%s" is already registered with another email address.', li);
  end if;
  if owner_c is not null and owner_c <> em then
    msgs := msgs || format('The Chess.com ID "%s" is already registered with another email address.', cc);
  end if;
  if cardinality(msgs) = 0 and pl is not null and pc is not null and pl <> pc then
    msgs := msgs || format('The Chess.com ID "%s" is already registered to a different player than the Lichess ID "%s".', cc, li);
  end if;
  if exists (select 1 from person_contacts c join people p on p.id = c.person_id
             where c.email = em and (p.lichess <> li or (cc is not null and p.chesscom is not null and p.chesscom <> cc))) then
    msgs := msgs || 'This email address is already registered with a different Lichess or Chess.com ID.'::text;
  end if;
  return msgs;
end $$;

create or replace function register_me(p_name text, p_lichess text, p_chesscom text, p_telegram text default null) returns uuid
language plpgsql volatile security definer set search_path = public as $$
declare
  em text := lower(auth.jwt() ->> 'email');
  li text := lower(trim(coalesce(p_lichess, '')));
  cc text := nullif(lower(trim(coalesce(p_chesscom, ''))), '');
  tg text := nullif(ltrim(trim(coalesce(p_telegram, '')), '@'), '');
  msgs text[];
  pid uuid;
begin
  if em is null then raise exception 'Sign in first.'; end if;
  if trim(coalesce(p_name, '')) = '' then raise exception 'Enter your name.'; end if;
  if li !~ '^[a-z0-9_-]{2,30}$' then raise exception 'Enter a valid Lichess ID.'; end if;
  if cc is not null and cc !~ '^[a-z0-9_-]{3,25}$' then raise exception 'Enter a valid Chess.com ID, or leave it empty.'; end if;
  if tg is not null and tg !~ '^[A-Za-z0-9_]{3,32}$' then raise exception 'Enter a valid Telegram username, or leave it empty.'; end if;
  msgs := registration_conflicts(em, li, cc);
  if cardinality(msgs) > 0 then raise exception '%', array_to_string(msgs, ' '); end if;
  select person_id into pid from person_contacts where email = em;
  if pid is null then select id into pid from people where lichess = li; end if;
  if pid is null and cc is not null then select id into pid from people where chesscom = cc; end if;
  if pid is null then
    insert into people (name, lichess, chesscom) values (trim(p_name), li, cc) returning id into pid;
  else
    update people set name = trim(p_name), lichess = li, chesscom = coalesce(cc, chesscom) where id = pid;
  end if;
  insert into person_contacts (person_id, email, telegram) values (pid, em, tg)
  on conflict (person_id) do update set email = excluded.email, telegram = coalesce(excluded.telegram, person_contacts.telegram);
  return pid;
end $$;

create or replace function host_add_entry(
  p_season uuid,
  p_name text default null,
  p_email text default null,
  p_lichess text default null,
  p_chesscom text default null,
  p_telegram text default null,
  p_captain boolean default false,
  p_host boolean default false,
  p_rules_hash text default null,
  p_person_id uuid default null
) returns uuid
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  pid uuid;
  nm text; em text; li text; cc text; tg text;
  msgs text[];
  e season_entries;
  h text := case when p_rules_hash ~ '^[0-9a-f]{8,64}$' then p_rules_hash else '00000000' end;
begin
  if s.seed_frozen_at is not null then raise exception 'The ratings are frozen. Unfreeze them first (with a reason).'; end if;
  if p_person_id is not null then
    select p.id, p.name into pid, nm from people p where p.id = p_person_id;
    if not found then raise exception 'Player not found.'; end if;
  else
    nm := trim(coalesce(p_name, ''));
    em := lower(trim(coalesce(p_email, '')));
    li := lower(trim(coalesce(p_lichess, '')));
    cc := nullif(lower(trim(coalesce(p_chesscom, ''))), '');
    tg := nullif(ltrim(trim(coalesce(p_telegram, '')), '@'), '');
    if nm = '' then raise exception 'Enter the player''s name.'; end if;
    if em !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'Enter a valid email address.'; end if;
    if li !~ '^[a-z0-9_-]{2,30}$' then raise exception 'Enter a valid Lichess ID.'; end if;
    if cc is not null and cc !~ '^[a-z0-9_-]{3,25}$' then raise exception 'Enter a valid Chess.com ID, or leave it empty.'; end if;
    if tg is not null and tg !~ '^[A-Za-z0-9_]{3,32}$' then raise exception 'Enter a valid Telegram username, or leave it empty.'; end if;
    msgs := registration_conflicts(em, li, cc);
    if cardinality(msgs) > 0 then raise exception '%', array_to_string(msgs, ' '); end if;
    select person_id into pid from person_contacts where email = em;
    if pid is null then select id into pid from people where lichess = li; end if;
    if pid is null and cc is not null then select id into pid from people where chesscom = cc; end if;
    if pid is null then
      insert into people (name, lichess, chesscom) values (nm, li, cc) returning id into pid;
    else
      update people set name = nm, lichess = li, chesscom = coalesce(cc, chesscom) where id = pid;
    end if;
    insert into person_contacts (person_id, email, telegram) values (pid, em, tg)
    on conflict (person_id) do update set email = excluded.email, telegram = coalesce(excluded.telegram, person_contacts.telegram);
  end if;
  if coalesce(p_captain, false) and coalesce(p_host, false) then
    raise exception 'Volunteer as captain or as host, not both. A host cannot be a captain.';
  end if;
  if coalesce(p_captain, false) and person_hosts(p_season, pid) then
    raise exception 'A host or organizer cannot be a captain.';
  end if;
  select * into e from season_entries where season_id = p_season and person_id = pid;
  if not found then
    insert into season_entries (season_id, person_id, captain_volunteer, host_volunteer, rules_hash)
      values (p_season, pid, coalesce(p_captain, false), coalesce(p_host, false), h);
  elsif e.withdrawn_at is not null then
    update season_entries set entered_at = now(), withdrawn_at = null, selected = null, captain_pick = null, captain_pick_at = null,
      captain_volunteer = coalesce(p_captain, false), host_volunteer = coalesce(p_host, false), rules_hash = h, rules_at = now()
      where season_id = p_season and person_id = pid;
  else
    raise exception 'This player has already entered this season.';
  end if;
  perform seed_note(p_season, pid, 'add_entry', nm || ' added by host.');
  return pid;
end $$;
