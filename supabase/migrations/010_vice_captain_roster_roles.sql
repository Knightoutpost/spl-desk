-- ---------------------------------------------------------------- vice-captain and roster roles (added 13 Dec 2026)
-- User rules, 13 Dec 2026:
--   * Each team has one captain and one optional vice-captain. The vice-captain has the same rights as the captain.
--   * The roster import sets roles per player: c (captain), vc (vice-captain), host (host of this season).
--     Only an organizer can make a host through the roster, because only organizers add season hosts.
--   * An email address belongs to one player. The import names the clash instead of a database error.

alter table teams add column if not exists vice_captain_id uuid references people;
alter table teams drop constraint if exists teams_vice_not_captain;
alter table teams add constraint teams_vice_not_captain check (vice_captain_id is null or vice_captain_id is distinct from captain_id);

-- Captain or vice-captain of this team AND a player on it. Every write function and policy that calls
-- is_captain() now gives the vice-captain the captain's rights.
create or replace function is_captain(p_team uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from teams t join season_players sp on sp.team_id = t.id and sp.person_id = my_person_id()
                 where t.id = p_team and my_person_id() in (t.captain_id, t.vice_captain_id));
$$;

-- A player who left cannot be captain or vice-captain.
create or replace function guard_captain() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.captain_id is not null and not exists (
       select 1 from season_players where team_id = new.id and person_id = new.captain_id and left_round is null) then
    raise exception 'The captain must be a player on the team. A player who left cannot be captain.';
  end if;
  if new.vice_captain_id is not null and not exists (
       select 1 from season_players where team_id = new.id and person_id = new.vice_captain_id and left_round is null) then
    raise exception 'The vice-captain must be a player on the team. A player who left cannot be vice-captain.';
  end if;
  if new.vice_captain_id is not null and new.vice_captain_id = new.captain_id then
    raise exception 'The captain and the vice-captain must be two different players.';
  end if;
  return new;
end $$;
drop trigger if exists guard_captain on teams;
create trigger guard_captain before insert or update of captain_id, vice_captain_id on teams
  for each row execute function guard_captain();

-- A player who leaves (replace_player) stops being vice-captain, as he stops being captain.
create or replace function clear_vice_on_leave() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.left_round is not null and old.left_round is null then
    update teams set vice_captain_id = null where id = new.team_id and vice_captain_id = new.person_id;
  end if;
  return new;
end $$;
drop trigger if exists clear_vice_on_leave on season_players;
create trigger clear_vice_on_leave after update of left_round on season_players
  for each row execute function clear_vice_on_leave();

create or replace function whoami() returns json
language sql stable security definer set search_path = public as $$
  select json_build_object(
    'email', lower(auth.jwt() ->> 'email'),
    'person_id', my_person_id(),
    'name', (select name from people where id = my_person_id()),
    'is_admin', is_admin(),
    'host_seasons', coalesce((select json_agg(season_id) from hosts
                              where email = lower(auth.jwt() ->> 'email') and season_id is not null), '[]'::json),
    'captain_of', coalesce((select json_agg(id) from teams
                            where my_person_id() is not null and my_person_id() in (captain_id, vice_captain_id)), '[]'::json)
  );
$$;

-- Roster rows: team, name, lichess, pot, email, captain, vice, host, telegram.
create or replace function import_roster(p_season uuid, p_rows jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare
  r record;
  pid uuid;
  tid uuid;
  e text;
  em text;
  other text;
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
           as x(team text, name text, lichess text, pot text, email text, captain boolean, vice boolean, host boolean, telegram text) loop
    if coalesce(r.captain, false) and coalesce(r.vice, false) then
      raise exception '% is marked as captain and vice-captain. Pick one.', trim(r.name);
    end if;
    insert into people (name, lichess) values (trim(r.name), lower(trim(r.lichess)))
      on conflict (lichess) do update set name = excluded.name
      returning id into pid;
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

-- Roster check with the arithmetic, so the host sees what does not fit (user report, 13 Dec 2026).
create or replace function roster_error(p_season uuid) returns text
language plpgsql stable security definer set search_path = public as $$
declare
  s seasons;
  n int;
  np int;
begin
  select * into s from seasons where id = p_season;
  select count(*) into n from teams where season_id = p_season;
  select count(*) into np from season_players where season_id = p_season;
  if n < 4 then return 'You need at least 4 teams.'; end if;
  if s.n_teams is not null and n <> s.n_teams then
    return format('This season has %s teams, but the roster has %s. The season expects %s teams × %s players = %s players; the roster has %s players in %s teams.',
                  s.n_teams, n, s.n_teams, s.team_size, s.n_teams * s.team_size, np, n);
  end if;
  if exists (select 1 from teams t where t.season_id = p_season and (
      (select count(*) from season_players sp where sp.team_id = t.id) <> s.team_size or
      (select count(*) from season_players sp where sp.team_id = t.id and sp.pot in ('A', 'B')) <> s.team_size / 2)) then
    return format('Each team needs exactly %s players: %s A/B and %s C/D.', s.team_size, s.team_size / 2, s.team_size / 2);
  end if;
  return null;
end $$;
