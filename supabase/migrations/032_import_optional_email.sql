-- 032: the email is optional when a host adds a player (2026-12-26). Safe to run twice.
-- Before: host_add_entry refused a player without an email, so a sheet import with no Email column failed on every row.
-- Now: a host adds a player with a name and a Lichess ID. The email stays empty until the player registers:
-- register_me finds the player by Lichess ID and saves the email of the account then.
-- Without an email, an existing player with the same Lichess ID is reused and keeps their email.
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
  pid uuid; pl uuid; pc uuid;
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
    em := nullif(lower(trim(coalesce(p_email, ''))), '');
    li := lower(trim(coalesce(p_lichess, '')));
    cc := nullif(lower(trim(coalesce(p_chesscom, ''))), '');
    tg := nullif(ltrim(trim(coalesce(p_telegram, '')), '@'), '');
    if nm = '' then raise exception 'Enter the player''s name.'; end if;
    if em is not null and em !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'Enter a valid email address, or leave it empty.'; end if;
    if li !~ '^[a-z0-9_-]{2,30}$' then raise exception 'Enter a valid Lichess ID.'; end if;
    if cc is not null and cc !~ '^[a-z0-9_-]{3,25}$' then raise exception 'Enter a valid Chess.com ID, or leave it empty.'; end if;
    if tg is not null and tg !~ '^[A-Za-z0-9_]{3,32}$' then raise exception 'Enter a valid Telegram username, or leave it empty.'; end if;
    select id into pl from people where lichess = li;
    if cc is not null then select id into pc from people where chesscom = cc; end if;
    if em is not null then
      msgs := registration_conflicts(em, li, cc);
      if cardinality(msgs) > 0 then raise exception '%', array_to_string(msgs, ' '); end if;
      select person_id into pid from person_contacts where email = em;
    elsif pl is not null and pc is not null and pl <> pc then
      raise exception 'The Chess.com ID "%" is already registered to a different player than the Lichess ID "%".', cc, li;
    end if;
    pid := coalesce(pid, pl, pc);
    if pid is null then
      insert into people (name, lichess, chesscom) values (nm, li, cc) returning id into pid;
    else
      update people set name = nm, lichess = li, chesscom = coalesce(cc, chesscom) where id = pid;
    end if;
    if em is not null then
      insert into person_contacts (person_id, email, telegram) values (pid, em, tg)
      on conflict (person_id) do update set email = excluded.email, telegram = coalesce(excluded.telegram, person_contacts.telegram);
    elsif tg is not null then
      insert into person_contacts (person_id, telegram) values (pid, tg)
      on conflict (person_id) do update set telegram = excluded.telegram;
    end if;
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
