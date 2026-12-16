-- Migration 021: optional Chess.com ID in the roster import (SS-6, 15 Dec 2026; user decision SS-1 "Build it").
-- Roster rows: team, name, lichess, pot, email, captain, vice, host, telegram, chesscom.
--   * chesscom is optional. It is trimmed and made lower case. An empty value keeps the ID already saved.
--   * An ID that belongs to a different person is refused with a message that names the ID. The import is one
--     transaction, so the old roster stays.
-- Safe to run more than once. Same body as migration 010 plus the chesscom lines.

create or replace function import_roster(p_season uuid, p_rows jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare
  r record;
  pid uuid;
  tid uuid;
  e text;
  em text;
  other text;
  cc text;
begin
  if not is_host(p_season) then raise exception 'Only hosts can import a roster.'; end if;
  if (select status from seasons where id = p_season) <> 'setup' then
    raise exception 'The roster can only be replaced while the season is in setup.';
  end if;
  if not is_admin() and exists (select 1 from jsonb_to_recordset(p_rows) as x(host boolean) where coalesce(x.host, false)) then
    raise exception 'Only an organizer can make a player a host in the roster. Remove "host" from the Role column.';
  end if;
  delete from replacements where season_id = p_season;
  delete from rounds where season_id = p_season;
  delete from fixtures where season_id = p_season;
  delete from teams where season_id = p_season;
  for r in select * from jsonb_to_recordset(p_rows)
           as x(team text, name text, lichess text, pot text, email text, captain boolean, vice boolean, host boolean, telegram text, chesscom text) loop
    if coalesce(r.captain, false) and coalesce(r.vice, false) then
      raise exception '% is marked as captain and vice-captain. Pick one.', trim(r.name);
    end if;
    insert into people (name, lichess) values (trim(r.name), lower(trim(r.lichess)))
      on conflict (lichess) do update set name = excluded.name
      returning id into pid;
    -- Optional Chess.com ID (migration 021): trimmed, lower case. An empty value keeps the saved ID.
    cc := nullif(lower(trim(coalesce(r.chesscom, ''))), '');
    if cc is not null then
      if cc !~ '^[a-z0-9_-]{3,25}$' then
        raise exception 'The Chess.com ID "%" of % is not valid. Use 3 to 25 letters, digits, "_" or "-".', cc, trim(r.name);
      end if;
      select p.lichess into other from people p where p.chesscom = cc and p.id <> pid;
      if other is not null then
        raise exception 'The Chess.com ID % already belongs to Lichess ID %. One Chess.com ID per player.', cc, other;
      end if;
      update people set chesscom = cc where id = pid;
    end if;
    em := nullif(lower(trim(coalesce(r.email, ''))), '');
    if em is not null then
      select p.lichess into other from person_contacts c join people p on p.id = c.person_id
        where c.email = em and c.person_id <> pid;
      if other is not null then
        raise exception 'The email % already belongs to Lichess ID %. One email per player.', em, other;
      end if;
    end if;
    if em is not null or coalesce(trim(r.telegram), '') <> '' then
      insert into person_contacts (person_id, email, telegram)
        values (pid, em, nullif(ltrim(trim(r.telegram), '@'), ''))
        on conflict (person_id) do update
          set email = coalesce(excluded.email, person_contacts.email),
              telegram = coalesce(excluded.telegram, person_contacts.telegram);
    end if;
    insert into teams (season_id, name) values (p_season, trim(r.team)) on conflict (season_id, name) do nothing;
    select id into tid from teams where season_id = p_season and name = trim(r.team);
    insert into season_players (season_id, person_id, team_id, pot) values (p_season, pid, tid, upper(r.pot));
    if coalesce(r.captain, false) then update teams set captain_id = pid where id = tid; end if;
    if coalesce(r.vice, false) then update teams set vice_captain_id = pid where id = tid; end if;
    if coalesce(r.host, false) then
      if em is null then raise exception '% is marked as host but has no email. A host signs in with an email.', trim(r.name); end if;
      if not exists (select 1 from hosts where email = em and (season_id = p_season or season_id is null)) then
        insert into hosts (email, season_id) values (em, p_season);
      end if;
    end if;
  end loop;
  e := roster_error(p_season);
  if e is not null then raise exception '%', e; end if;
end $$;
