-- 014: season entries (auction phase 1; user decisions 13 Dec 2026, part 17). Safe to run twice.
--   * A registered player joins a season while entries are open. He confirms the season rules and the auction
--     rules first; the app stores a hash of the rules text he saw (rules_hash) and the time.
--   * He may volunteer as captain or as host, not both. A host or organizer can never be captain or vice-captain.
--   * seasons.n_teams = teams approved by the hosts (planned at creation). The first n_teams x team_size entrants
--     are "in". Each further full block of team_size entrants is "pending" until a host approves one more team
--     (set_team_count) or declines (decline_team). Entrants after the last full block are "waiting".
--     No upper limit on the number of teams (user decision).
--   * An entrant may withdraw until the season has players on teams (the auction or a roster import).
--   * Waiting entrants are first in line for mid-season replacements, in entry order (the app lists them first).

alter table seasons add column if not exists entries_open boolean not null default false;
alter table seasons add column if not exists entries_closed_at timestamptz;
-- Possible team count when a host last declined an extra team. Blocks up to this count stay "waiting".
alter table seasons add column if not exists declined_teams int;

create table if not exists season_entries (
  season_id uuid not null references seasons on delete cascade,
  person_id uuid not null references people on delete cascade,
  entered_at timestamptz not null default now(),
  captain_volunteer boolean not null default false,
  host_volunteer boolean not null default false,
  rules_hash text not null check (rules_hash ~ '^[0-9a-f]{8,64}$'),
  rules_at timestamptz not null default now(),
  withdrawn_at timestamptz,
  primary key (season_id, person_id),
  constraint season_entries_one_role check (not (captain_volunteer and host_volunteer))
);
alter table season_entries enable row level security;
drop policy if exists host_all on season_entries;
create policy host_all on season_entries for all to authenticated using (is_host(season_id)) with check (is_host(season_id));
drop policy if exists self_read on season_entries;
create policy self_read on season_entries for select to authenticated using (person_id = my_person_id());

-- Host of this season (organizer or season host) by person id.
create or replace function person_hosts(p_season uuid, p_person uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from person_contacts c join hosts h on h.email = c.email
                 where c.person_id = p_person and (h.season_id is null or h.season_id = p_season));
$$;

-- Position and status of every active entry. Same rule as R.entryStatus in js/rules.js.
-- t = approved teams, k = team size, n = active entries, possible = t + floor((n - t*k) / k).
-- pos <= t*k: in. Entries open and pos inside a full block above max(t, declined_teams): pending. Else waiting.
create or replace function entry_positions(p_season uuid) returns table (person_id uuid, pos int, status text)
language sql stable security definer set search_path = public as $$
  with s as (select coalesce(n_teams, 0) as t, team_size as k, declined_teams as d, entries_closed_at as closed
             from seasons where id = p_season),
       e as (select se.person_id, row_number() over (order by se.entered_at, se.person_id)::int as pos
             from season_entries se where se.season_id = p_season and se.withdrawn_at is null),
       n as (select count(*)::int as n from e)
  select e.person_id, e.pos,
         case when e.pos <= s.t * s.k then 'in'
              when s.closed is null and e.pos <= (s.t + greatest((n.n - s.t * s.k) / s.k, 0)) * s.k
                   and e.pos > greatest(s.t, coalesce(s.d, 0)) * s.k then 'pending'
              else 'waiting' end
  from e, s, n;
$$;

-- Join, or update one's own volunteer ticks and rules confirmation (position kept).
-- After a withdrawal a new join goes to the back of the queue.
create or replace function join_season(p_season uuid, p_captain boolean, p_host boolean, p_rules_hash text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons;
  me uuid := my_person_id();
  e season_entries;
begin
  if me is null then raise exception 'Register as a player first.'; end if;
  select * into s from seasons where id = p_season;
  if not found then raise exception 'Season not found.'; end if;
  if s.status <> 'setup' or not s.entries_open or s.entries_closed_at is not null then
    raise exception 'Entries for % are not open.', s.name;
  end if;
  if coalesce(p_captain, false) and coalesce(p_host, false) then
    raise exception 'Volunteer as captain or as host, not both. A host cannot be a captain.';
  end if;
  if coalesce(p_captain, false) and person_hosts(p_season, me) then
    raise exception 'You are a host of this season. A host or organizer cannot be a captain.';
  end if;
  if p_rules_hash is null or p_rules_hash !~ '^[0-9a-f]{8,64}$' then
    raise exception 'Read and accept the rules first.';
  end if;
  select * into e from season_entries where season_id = p_season and person_id = me;
  if not found then
    insert into season_entries (season_id, person_id, captain_volunteer, host_volunteer, rules_hash)
      values (p_season, me, coalesce(p_captain, false), coalesce(p_host, false), p_rules_hash);
  elsif e.withdrawn_at is not null then
    update season_entries set entered_at = now(), withdrawn_at = null, captain_volunteer = coalesce(p_captain, false),
      host_volunteer = coalesce(p_host, false), rules_hash = p_rules_hash, rules_at = now()
      where season_id = p_season and person_id = me;
  else
    update season_entries set captain_volunteer = coalesce(p_captain, false), host_volunteer = coalesce(p_host, false),
      rules_hash = p_rules_hash, rules_at = case when rules_hash = p_rules_hash then rules_at else now() end
      where season_id = p_season and person_id = me;
  end if;
end $$;

-- Withdraw. Allowed until the season has players on teams (auction or roster import); after that a host replaces.
create or replace function leave_season(p_season uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  me uuid := my_person_id();
begin
  if me is null then raise exception 'Sign in first.'; end if;
  if not exists (select 1 from season_entries where season_id = p_season and person_id = me and withdrawn_at is null) then
    raise exception 'You have not entered this season.';
  end if;
  if exists (select 1 from seasons where id = p_season and status <> 'setup')
     or exists (select 1 from season_players where season_id = p_season) then
    raise exception 'The teams are set. Ask a host: a player who leaves now is replaced.';
  end if;
  update season_entries set withdrawn_at = now() where season_id = p_season and person_id = me;
end $$;

-- Entrant list for everyone: no contacts. Waiting entrants after the close stay listed (replacement order).
create or replace function entry_list(p_season uuid)
returns table (pos int, person_id uuid, name text, lichess text, entered_at timestamptz,
               captain_volunteer boolean, host_volunteer boolean, status text, is_me boolean)
language sql stable security definer set search_path = public as $$
  select ep.pos, p.id, p.name, p.lichess, se.entered_at, se.captain_volunteer, se.host_volunteer, ep.status,
         p.id is not distinct from my_person_id()
  from entry_positions(p_season) ep join season_entries se on se.season_id = p_season and se.person_id = ep.person_id
  join people p on p.id = ep.person_id
  order by ep.pos;
$$;

-- Own entry (also a withdrawn one), for the Join card.
create or replace function my_entry(p_season uuid)
returns table (pos int, status text, captain_volunteer boolean, host_volunteer boolean, rules_hash text, rules_at timestamptz, withdrawn boolean)
language sql stable security definer set search_path = public as $$
  select ep.pos, coalesce(ep.status, 'withdrawn'), se.captain_volunteer, se.host_volunteer, se.rules_hash, se.rules_at,
         se.withdrawn_at is not null
  from season_entries se left join entry_positions(p_season) ep on ep.person_id = se.person_id
  where se.season_id = p_season and se.person_id = my_person_id();
$$;

create or replace function require_entry_host(p_season uuid) returns seasons
language plpgsql stable security definer set search_path = public as $$
declare s seasons;
begin
  select * into s from seasons where id = p_season;
  if not found then raise exception 'Season not found.'; end if;
  if not is_host(p_season) then raise exception 'Only a host of this season can do this.'; end if;
  if s.status <> 'setup' then raise exception 'This season has started. Entries are fixed.'; end if;
  return s;
end $$;

-- Open or close entries. Closing fixes the statuses: pending entrants become waiting.
-- Reopening is refused once players are on teams.
create or replace function set_entries(p_season uuid, p_open boolean) returns void
language plpgsql volatile security definer set search_path = public as $$
declare s seasons := require_entry_host(p_season);
begin
  if p_open then
    if exists (select 1 from season_players where season_id = p_season) then
      raise exception 'The teams are set. Entries cannot open again.';
    end if;
    if s.n_teams is null then raise exception 'Set the planned number of teams first.'; end if;
    update seasons set entries_open = true, entries_closed_at = null where id = p_season;
  else
    update seasons set entries_open = false, entries_closed_at = coalesce(entries_closed_at, now()) where id = p_season;
  end if;
end $$;

-- Set the approved team count: approve one more team (n_teams + 1) or reduce it.
-- More teams need enough active entrants to fill them. Fixed once players are on teams.
create or replace function set_team_count(p_season uuid, p_n int) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_entry_host(p_season);
  n int;
begin
  if p_n is null or p_n < 4 then raise exception 'A season needs at least 4 teams.'; end if;
  if exists (select 1 from season_players where season_id = p_season) then
    raise exception 'The teams are set. The number of teams is fixed.';
  end if;
  select count(*) into n from season_entries where season_id = p_season and withdrawn_at is null;
  if p_n > coalesce(s.n_teams, 0) and p_n * s.team_size > n then
    raise exception '% teams need % players; % have entered.', p_n, p_n * s.team_size, n;
  end if;
  update seasons set n_teams = p_n where id = p_season;
end $$;

-- Decline the extra team(s) on offer now. Those entrants wait; the app asks again when another full block enters.
create or replace function decline_team(p_season uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_entry_host(p_season);
  n int;
begin
  select count(*) into n from season_entries where season_id = p_season and withdrawn_at is null;
  update seasons set declined_teams = coalesce(s.n_teams, 0) + greatest((n - coalesce(s.n_teams, 0) * s.team_size) / s.team_size, 0)
    where id = p_season;
end $$;

-- Host export with contacts (TSV in the app). First 7 columns match the roster import order.
create or replace function entry_export(p_season uuid)
returns table (pos int, status text, name text, lichess text, email text, telegram text, chesscom text,
               entered_at timestamptz, captain_volunteer boolean, host_volunteer boolean, rules_at timestamptz)
language plpgsql stable security definer set search_path = public as $$
begin
  if not is_host(p_season) then raise exception 'Only a host of this season can export the entries.'; end if;
  return query
    select ep.pos, ep.status, p.name, p.lichess, c.email, c.telegram, p.chesscom, se.entered_at,
           se.captain_volunteer, se.host_volunteer, se.rules_at
    from entry_positions(p_season) ep join season_entries se on se.season_id = p_season and se.person_id = ep.person_id
    join people p on p.id = ep.person_id left join person_contacts c on c.person_id = p.id
    order by ep.pos;
end $$;

-- ---- role split: a host or organizer can never be captain or vice-captain of a season he hosts.

create or replace function guard_host_not_captain() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.captain_id is not null and person_hosts(new.season_id, new.captain_id) then
    raise exception 'A host or organizer cannot be a captain.';
  end if;
  if new.vice_captain_id is not null and person_hosts(new.season_id, new.vice_captain_id) then
    raise exception 'A host or organizer cannot be a vice-captain.';
  end if;
  return new;
end $$;
drop trigger if exists guard_host_not_captain on teams;
create trigger guard_host_not_captain before insert or update of captain_id, vice_captain_id on teams
  for each row execute function guard_host_not_captain();

-- Adding a host who captains a team in that season (any setup or active season for an organizer) is refused.
create or replace function guard_captain_not_host() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from person_contacts c join teams t on c.person_id in (t.captain_id, t.vice_captain_id)
             join seasons s on s.id = t.season_id
             where c.email = new.email and s.status <> 'completed'
               and (new.season_id is null or t.season_id = new.season_id)) then
    raise exception '% is a captain or vice-captain. A captain cannot be a host.', new.email;
  end if;
  return new;
end $$;
drop trigger if exists guard_captain_not_host on hosts;
create trigger guard_captain_not_host before insert or update of email, season_id on hosts
  for each row execute function guard_captain_not_host();

revoke execute on function join_season(uuid, boolean, boolean, text), leave_season(uuid), set_entries(uuid, boolean),
  set_team_count(uuid, int), decline_team(uuid), entry_export(uuid), my_entry(uuid) from public, anon;
grant execute on function join_season(uuid, boolean, boolean, text), leave_season(uuid), set_entries(uuid, boolean),
  set_team_count(uuid, int), decline_team(uuid), entry_export(uuid), my_entry(uuid) to authenticated;
grant execute on function entry_list(uuid) to anon, authenticated;
