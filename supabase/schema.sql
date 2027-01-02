-- SPL Desk: database schema for Supabase (Postgres 15+).
-- Run once in Supabase > SQL Editor on an empty project.
-- Then add the first host:
--   insert into hosts (email) values ('hosts-email@example.com');
--
-- Design:
--   * people      = one row per human, kept across all seasons (name, Lichess username).
--   * seasons     = one row per tournament season, with its own rule settings.
--                   Status: 'setup' (being prepared) -> 'active' (being played) -> 'completed'.
--                   At most one season is active. start_season() completes the previous one.
--   * rounds      = the two playing days of each round, and whether the host has closed it.
--   * Everything else (teams, roster, fixtures, lineups, slots, results, bonus) belongs to one season.
--   * Only hosts can change a completed season or a closed round. Triggers enforce this.
--   * Lineups: due by 23:30 IST on the day before the round's first playing day. Until then a lineup
--     is visible only to its own team and the hosts. At 23:30 every lineup of the round is revealed
--     to every team that has sent its own lineup for the round, for matches where both lineups are in.
--     A team without a lineup at 23:30 sees no other lineup of the round until it sends one, and its
--     opponent's lineup stays hidden from all other teams until then. Once every lineup of the round is in,
--     or the round is closed, everyone sees them. Changes after 23:30 go through substitutions.
--   * A lineup sent after 23:30 is late. Each late lineup costs the team seasons.late_penalty team points.
--     A host can clear the late flag (lineups.late) for a genuine reason.
--   * Lineup sequence (Joker and 3 C/D option) is checked for captains: lineup_sequence_error().
--   * Results close at 23:00 IST on playing day 2. After that only a host records a result.
--     A board without a result when the host closes the round counts as discarded (0 for both).
--   * Only the team's own captain (who must be on that team) or a host can change a team's lineup.
--   * Captains and players write only through the functions at the bottom (submit_lineup,
--     make_substitution, set_slots, report_result). Hosts can also write tables directly.
--   * The Telegram bot uses the service role key. It is not a host, so the same locks apply to it.
--   * Mock rounds (practice, before the league starts) have negative round numbers. See the last section.
--   * Permanent hosts (hosts.permanent) cannot be removed in the app. See the last section.

-- ---------------------------------------------------------------- tables

create table hosts (
  email text primary key check (email = lower(email))
);

create table people (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  lichess text not null unique check (lichess = lower(lichess)),
  created_at timestamptz not null default now()
);

-- Private contact data. Only hosts and the person can read it.
create table person_contacts (
  person_id uuid primary key references people on delete cascade,
  email text unique check (email = lower(email)),
  telegram text check (telegram is null or telegram ~ '^[A-Za-z0-9_]{3,32}$')
);

create table seasons (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null unique check (slug ~ '^[a-z0-9-]+$'),
  status text not null default 'setup' check (status in ('setup', 'active', 'completed')),
  jokers int not null default 1 check (jokers between 0 and 5),
  cd_swaps int not null default 1 check (cd_swaps between 0 and 5),
  subs int not null default 2 check (subs between 0 and 10),
  board_points numeric[] not null default '{4,3.5,3,2.5}' check (cardinality(board_points) = 4),
  bonus_places int[] not null default '{4,4,2,2,1,1,0,0}',
  late_penalty numeric not null default 1 check (late_penalty >= 0),   -- team points lost per late lineup
  rules text,                                  -- rules written by the hosts (HTML, cleaned by js/sanitize.js; older rows: plain text); null = the app's standard rules
  notes text,
  created_at timestamptz not null default now()
);
-- Only one season is played at a time.
create unique index one_active_season on seasons ((true)) where status = 'active';

create table teams (
  id uuid primary key default gen_random_uuid(),
  season_id uuid not null references seasons on delete cascade,
  name text not null,
  captain_id uuid references people,
  unique (season_id, name)
);

create table season_players (
  season_id uuid not null references seasons on delete cascade,
  person_id uuid not null references people,
  team_id uuid not null references teams on delete cascade,
  pot char(1) not null check (pot in ('A', 'B', 'C', 'D')),
  primary key (season_id, person_id)
);
create index on season_players (team_id);

create table rounds (
  season_id uuid not null references seasons on delete cascade,
  round int not null check (round >= 0),       -- 0-based
  day1 date,                                   -- first playing day
  day2 date,                                   -- second playing day
  closed boolean not null default false,       -- set by the host when the round is over
  primary key (season_id, round),
  check (day2 is null or day1 is null or day2 >= day1)
);

create table fixtures (
  id uuid primary key default gen_random_uuid(),
  season_id uuid not null references seasons on delete cascade,
  round int not null check (round >= 0),       -- 0-based
  slot int not null check (slot >= 0),         -- match number inside the round, 0-based
  home_team uuid not null references teams on delete cascade,
  away_team uuid not null references teams on delete cascade,
  colour smallint not null default 1 check (colour in (1, 2)),
  unique (season_id, round, slot)
);

create table lineups (
  fixture_id uuid not null references fixtures on delete cascade,
  team_id uuid not null references teams on delete cascade,
  boards uuid[] not null check (cardinality(boards) = 4),   -- person ids, board 1..4
  submitted_at timestamptz not null default now(),
  submitted_by uuid references people,
  late boolean not null default false,   -- first sent after the deadline; a host can clear it
  primary key (fixture_id, team_id)
);

create table substitutions (
  id bigint generated always as identity primary key,
  fixture_id uuid not null references fixtures on delete cascade,
  team_id uuid not null references teams on delete cascade,
  board int not null check (board between 0 and 3),
  out_person uuid not null references people,
  in_person uuid not null references people,
  created_at timestamptz not null default now(),
  created_by uuid references people
);

-- times: up to 3 entries "D HH:MM", D = playing day 1 or 2.
create table slots (
  fixture_id uuid not null references fixtures on delete cascade,
  board int not null check (board between 0 and 3),
  side char(1) not null check (side in ('h', 'a')),
  times text[] not null default '{}' check (cardinality(times) <= 3),
  updated_at timestamptz not null default now(),
  primary key (fixture_id, board, side)
);

create table results (
  fixture_id uuid not null references fixtures on delete cascade,
  board int not null check (board between 0 and 3),
  outcome char(1) not null check (outcome in ('H', 'D', 'A', 'X')),   -- home win, draw, away win, both absent
  game_url text check (game_url is null or game_url ~ '^https://lichess\.org/'),
  reported_by uuid references people,
  reported_at timestamptz not null default now(),
  source text not null default 'app' check (source in ('app', 'telegram')),
  note text,                                    -- Telegram message text, for checking
  primary key (fixture_id, board)
);

create table bonus (
  season_id uuid not null references seasons on delete cascade,
  team_id uuid not null references teams on delete cascade,
  battle int not null check (battle in (1, 2)),
  place int not null check (place >= 1),
  primary key (team_id, battle)
);

-- Telegram bot memory: last update read, reminders already sent.
create table bot_state (key text primary key, value jsonb not null);
create table bot_log (key text primary key, at timestamptz not null default now());

-- ---------------------------------------------------------------- helpers

create function is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from hosts where email = lower(auth.jwt() ->> 'email'));
$$;

create function my_person_id() returns uuid
language sql stable security definer set search_path = public as $$
  select person_id from person_contacts where email = lower(auth.jwt() ->> 'email');
$$;

-- Captain of this team AND a player on it.
create function is_captain(p_team uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from teams t join season_players sp on sp.team_id = t.id and sp.person_id = t.captain_id
                 where t.id = p_team and t.captain_id = my_person_id());
$$;

create function is_member(p_team uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from season_players where team_id = p_team and person_id = my_person_id());
$$;

-- Lineup deadline and reveal time of a match's round: 23:30 IST on the day before playing day 1.
-- 23:30 IST = 18:00 UTC. Null while the host has not set playing day 1.
create function lineup_reveal_at(p_fixture uuid) returns timestamptz
language sql stable security definer set search_path = public as $$
  select ((r.day1 - 1) + time '18:00') at time zone 'UTC'
  from fixtures f join rounds r on r.season_id = f.season_id and r.round = f.round
  where f.id = p_fixture;
$$;

create function lineup_revealed(p_fixture uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(now() >= lineup_reveal_at(p_fixture), false);
$$;

-- True when the reader is on a team of this season whose lineup for this match's round is in.
create function my_team_submitted(p_fixture uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from fixtures f
    join season_players sp on sp.season_id = f.season_id and sp.person_id = my_person_id()
    join fixtures f2 on f2.season_id = f.season_id and f2.round = f.round and sp.team_id in (f2.home_team, f2.away_team)
    join lineups l on l.fixture_id = f2.id and l.team_id = sp.team_id
    where f.id = p_fixture);
$$;

-- True when every lineup of this match's round is in, or the host has closed the round.
create function round_lineups_complete(p_fixture uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(r.closed, false) or s.status = 'completed'
         or (select count(*) from lineups l join fixtures f2 on f2.id = l.fixture_id
             where f2.season_id = f.season_id and f2.round = f.round)
            = 2 * (select count(*) from fixtures f2 where f2.season_id = f.season_id and f2.round = f.round)
  from fixtures f join seasons s on s.id = f.season_id
  left join rounds r on r.season_id = f.season_id and r.round = f.round
  where f.id = p_fixture;
$$;

-- Before the deadline a lineup is visible only to its own team and the hosts.
-- After the deadline: to teams that have sent their own lineup for the round, and only when both
-- lineups of this match are in. So a team with a late opponent stays hidden from every other team
-- until the opponent sends its lineup: nobody can pass it on to the late team.
-- Once all lineups of the round are in (or the round is closed): to everyone.
create function lineup_visible(p_fixture uuid, p_team uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select is_admin() or is_member(p_team) or is_captain(p_team)
      or (lineup_revealed(p_fixture)
          and (round_lineups_complete(p_fixture)
               or (my_team_submitted(p_fixture)
                   and (select count(*) from lineups where fixture_id = p_fixture) = 2)));
$$;

-- Results close at 23:00 IST on playing day 2 (= day 2, 17:30 UTC). Null while day 2 is not set.
create function results_close_at(p_fixture uuid) returns timestamptz
language sql stable security definer set search_path = public as $$
  select (r.day2 + time '17:30') at time zone 'UTC'
  from fixtures f join rounds r on r.season_id = f.season_id and r.round = f.round
  where f.id = p_fixture;
$$;

-- Walks a team's lineups in round order (Joker and 3 C/D option rules) and returns the first error, or null.
--   2 A/B: normal.  1 A/B: 3 C/D option, earns one 3 A/B lineup in any later match.
--   3 A/B: uses an earned option if there is one, else the Joker. After a Joker the next lineup must be 1 A/B.
-- Same walk as walk() in js/rules.js.
create function lineup_sequence_error(p_team uuid) returns text
language plpgsql stable security definer set search_path = public as $$
declare
  s seasons;
  n int;
  rec record;
  ab int;
  jk int := 0;
  cd int := 0;
  credit int := 0;
  forced boolean := false;
begin
  select se.* into s from seasons se join teams t on t.season_id = se.id where t.id = p_team;
  select count(*) into n from teams where season_id = s.id;
  for rec in select f.round, l.boards from lineups l join fixtures f on f.id = l.fixture_id
             where l.team_id = p_team order by f.round loop
    select count(*) into ab from season_players
      where season_id = s.id and pot in ('A', 'B') and person_id = any (rec.boards);
    if forced then
      if ab <> 1 then
        return format('Round %s: the Joker was used in the previous match, so this lineup must be 1 A/B + 3 C/D.', rec.round + 1);
      end if;
      forced := false;
    elsif ab = 2 then
      null;
    elsif ab = 1 then
      if cd >= s.cd_swaps then return format('Round %s: the 3 C/D option is used up, so field 2 A/B players.', rec.round + 1); end if;
      cd := cd + 1;
      credit := credit + 1;
    elsif ab = 3 then
      if credit > 0 then
        credit := credit - 1;
      else
        if jk >= s.jokers then return format('Round %s: no Joker left, so at most 2 A/B players.', rec.round + 1); end if;
        if rec.round > n - 3 then
          return format('Round %s: the Joker must be used by round %s (second-last).', rec.round + 1, n - 2);
        end if;
        jk := jk + 1;
        forced := true;
      end if;
    else
      return format('Round %s: a lineup needs 2 A/B + 2 C/D players, unless the Joker or the 3 C/D option applies.', rec.round + 1);
    end if;
  end loop;
  return null;
end $$;

create function whoami() returns json
language sql stable security definer set search_path = public as $$
  select json_build_object(
    'email', lower(auth.jwt() ->> 'email'),
    'person_id', my_person_id(),
    'name', (select name from people where id = my_person_id()),
    'is_admin', is_admin(),
    'captain_of', coalesce((select json_agg(id) from teams where captain_id = my_person_id()), '[]'::json)
  );
$$;

-- Which lineups are in, and which were late, without showing who is on them.
create function submitted_lineups(p_season uuid) returns table (fixture_id uuid, team_id uuid, late boolean)
language sql stable security definer set search_path = public as $$
  select l.fixture_id, l.team_id, l.late from lineups l join fixtures f on f.id = l.fixture_id where f.season_id = p_season;
$$;

-- ---------------------------------------------------------------- locks

-- Non-hosts cannot change a completed season, or a closed round of the active season.
create function guard_locked() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  r record;
  sid uuid;
  rnd int;
begin
  if is_admin() then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  if tg_op = 'DELETE' then r := old; else r := new; end if;
  if tg_table_name in ('teams', 'season_players', 'fixtures', 'bonus', 'rounds') then
    sid := r.season_id;
  else
    select season_id, round into sid, rnd from fixtures where id = r.fixture_id;
  end if;
  if exists (select 1 from seasons where id = sid and status = 'completed') then
    raise exception 'This season is completed. Only a host can change it.';
  end if;
  if rnd is not null and exists (select 1 from rounds where season_id = sid and round = rnd and closed) then
    raise exception 'Round % is completed. Only a host can change it.', rnd + 1;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;

do $$
declare t text;
begin
  foreach t in array array['teams', 'season_players', 'fixtures', 'bonus', 'rounds', 'lineups', 'substitutions', 'slots', 'results'] loop
    execute format('create trigger %I before insert or update or delete on %I for each row execute function guard_locked()', 'lock_' || t, t);
  end loop;
end $$;

-- A captain must be a player on the team.
create function guard_captain() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.captain_id is not null and not exists (
       select 1 from season_players where team_id = new.id and person_id = new.captain_id) then
    raise exception 'The captain must be a player on the team.';
  end if;
  return new;
end $$;
create trigger guard_captain before insert or update of captain_id on teams for each row execute function guard_captain();

-- Season status changes only through the host; a completed season is never deleted.
create function guard_season() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    if old.status = 'completed' then raise exception 'A completed season cannot be deleted. Its record is kept.'; end if;
    return old;
  end if;
  if new.status is distinct from old.status and not is_admin() then
    raise exception 'Only a host can change the season status.';
  end if;
  return new;
end $$;
create trigger guard_season before update or delete on seasons for each row execute function guard_season();

-- ---------------------------------------------------------------- row level security

do $$
declare t text;
begin
  foreach t in array array['hosts', 'people', 'person_contacts', 'seasons', 'teams', 'season_players', 'rounds',
                           'fixtures', 'lineups', 'substitutions', 'slots', 'results', 'bonus', 'bot_state', 'bot_log'] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy admin_all on %I for all to authenticated using (is_admin()) with check (is_admin())', t);
  end loop;
  foreach t in array array['people', 'seasons', 'teams', 'season_players', 'rounds', 'fixtures', 'results', 'bonus'] loop
    execute format('create policy public_read on %I for select using (true)', t);
  end loop;
end $$;

create policy self_read on person_contacts for select to authenticated using (person_id = my_person_id());
create policy visible_read on lineups for select using (lineup_visible(fixture_id, team_id));
create policy visible_read on substitutions for select using (lineup_visible(fixture_id, team_id));
create policy member_read on slots for select to authenticated using (true);

-- ---------------------------------------------------------------- host functions

-- Starts a season. Any other active season is completed first, so one season is played at a time.
create function start_season(p_season uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_admin() then raise exception 'Only a host can start a season.'; end if;
  if (select status from seasons where id = p_season) <> 'setup' then raise exception 'Only a season in setup can be started.'; end if;
  if not exists (select 1 from fixtures where season_id = p_season) then raise exception 'Generate the fixtures first.'; end if;
  if exists (select 1 from rounds where season_id = p_season and (day1 is null or day2 is null)) then
    raise exception 'Set both playing days of every round first.';
  end if;
  update seasons set status = 'completed' where status = 'active' and id <> p_season;
  update seasons set status = 'active' where id = p_season;
end $$;

-- Replaces the roster of a season that is still in 'setup'. Runs as one transaction:
-- any error leaves the old roster in place.
-- p_rows: [{"team","name","lichess","pot","email","captain","telegram"}]
create function import_roster(p_season uuid, p_rows jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare
  r record;
  pid uuid;
  tid uuid;
  n_teams int;
begin
  if not is_admin() then raise exception 'Only hosts can import a roster.'; end if;
  if (select status from seasons where id = p_season) <> 'setup' then
    raise exception 'The roster can only be replaced while the season is in setup.';
  end if;
  delete from rounds where season_id = p_season;
  delete from fixtures where season_id = p_season;
  delete from teams where season_id = p_season;
  for r in select * from jsonb_to_recordset(p_rows)
           as x(team text, name text, lichess text, pot text, email text, captain boolean, telegram text) loop
    insert into people (name, lichess) values (trim(r.name), lower(trim(r.lichess)))
      on conflict (lichess) do update set name = excluded.name
      returning id into pid;
    if coalesce(trim(r.email), '') <> '' or coalesce(trim(r.telegram), '') <> '' then
      insert into person_contacts (person_id, email, telegram)
        values (pid, nullif(lower(trim(r.email)), ''), nullif(ltrim(trim(r.telegram), '@'), ''))
        on conflict (person_id) do update
          set email = coalesce(excluded.email, person_contacts.email),
              telegram = coalesce(excluded.telegram, person_contacts.telegram);
    end if;
    insert into teams (season_id, name) values (p_season, trim(r.team)) on conflict (season_id, name) do nothing;
    select id into tid from teams where season_id = p_season and name = trim(r.team);
    insert into season_players (season_id, person_id, team_id, pot) values (p_season, pid, tid, upper(r.pot));
    if coalesce(r.captain, false) then update teams set captain_id = pid where id = tid; end if;
  end loop;
  select count(*) into n_teams from teams where season_id = p_season;
  if n_teams < 4 or n_teams % 2 = 1 then raise exception 'You need an even number of teams (4 or more).'; end if;
  if exists (select 1 from teams t where t.season_id = p_season and (
      (select count(*) from season_players sp where sp.team_id = t.id) <> 6 or
      (select count(*) from season_players sp where sp.team_id = t.id and sp.pot in ('A', 'B')) <> 3)) then
    raise exception 'Each team needs exactly 6 players: 3 A/B and 3 C/D.';
  end if;
end $$;

-- ---------------------------------------------------------------- captain and player functions
-- Season and round locks for non-hosts come from the guard_locked trigger.

create function submit_lineup(p_fixture uuid, p_team uuid, p_boards uuid[]) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  admin boolean := is_admin();
  err text;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  if p_team not in (f.home_team, f.away_team) then raise exception 'That team does not play this match.'; end if;
  if not (admin or is_captain(p_team)) then raise exception 'Only the team captain or a host can submit this lineup.'; end if;
  if not admin and (select status from seasons where id = f.season_id) <> 'active' then raise exception 'The season is not being played.'; end if;
  if cardinality(p_boards) <> 4 or array_position(p_boards, null) is not null then raise exception 'Pick a player for all 4 boards.'; end if;
  if (select count(distinct x) from unnest(p_boards) x) <> 4 then raise exception 'The same player is on two boards.'; end if;
  if exists (select 1 from unnest(p_boards) x
             where not exists (select 1 from season_players sp
                               where sp.season_id = f.season_id and sp.person_id = x and sp.team_id = p_team)) then
    raise exception 'A player on this lineup is not on the team.';
  end if;
  -- After the deadline a captain may still send a missing lineup, but not change one: that is a substitution.
  if not admin and lineup_revealed(p_fixture)
     and exists (select 1 from lineups where fixture_id = p_fixture and team_id = p_team) then
    raise exception 'The lineup deadline has passed. Use a substitution instead.';
  end if;
  -- The first send after the deadline marks the lineup late. A later host correction keeps the flag.
  insert into lineups (fixture_id, team_id, boards, submitted_by, late)
  values (p_fixture, p_team, p_boards, my_person_id(), lineup_revealed(p_fixture))
  on conflict (fixture_id, team_id) do update
    set boards = excluded.boards, submitted_at = now(), submitted_by = excluded.submitted_by;
  -- Joker and 3 C/D sequence over the whole season. Hosts may override it to correct mistakes.
  if not admin then
    err := lineup_sequence_error(p_team);
    if err is not null then raise exception '%', err; end if;
  end if;
end $$;

create function make_substitution(p_fixture uuid, p_team uuid, p_board int, p_in uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  s seasons;
  l lineups;
  v_out uuid;
  pot_out char(1);
  pot_in char(1);
  ab int;
  err text;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  select * into s from seasons where id = f.season_id;
  if not (is_admin() or is_captain(p_team)) then raise exception 'Only the team captain or a host can substitute.'; end if;
  if not is_admin() and s.status <> 'active' then raise exception 'The season is not being played.'; end if;
  if not is_admin() and not lineup_revealed(p_fixture) then raise exception 'Before the deadline, change the lineup itself. Substitutions start at 23:30 on the deadline day.'; end if;
  if not exists (select 1 from lineups where fixture_id = p_fixture and team_id = p_team) then raise exception 'There is no lineup to change.'; end if;
  if p_board not between 0 and 3 then raise exception 'Pick a board.'; end if;
  select * into l from lineups where fixture_id = p_fixture and team_id = p_team;
  if (select count(*) from substitutions where team_id = p_team) >= s.subs then raise exception 'No substitutions left in the league phase.'; end if;
  select pot into pot_in from season_players where season_id = f.season_id and person_id = p_in and team_id = p_team;
  if pot_in is null then raise exception 'The replacement is not on the team.'; end if;
  if p_in = any (l.boards) then raise exception 'That player is already in the lineup.'; end if;
  v_out := l.boards[p_board + 1];
  select pot into pot_out from season_players where season_id = f.season_id and person_id = v_out;
  if (pot_out in ('A', 'B')) <> (pot_in in ('A', 'B')) then
    -- Cross-group substitution is allowed only when the lineup becomes a Joker (3 A/B + 1 C/D).
    select count(*) into ab from season_players
      where season_id = f.season_id and pot in ('A', 'B')
        and person_id = any (array_replace(l.boards, v_out, p_in));
    if ab <> 3 then raise exception 'A substitute must come from the same pool group (A/B or C/D) unless the Joker is used.'; end if;
  end if;
  update lineups set boards[p_board + 1] = p_in where fixture_id = p_fixture and team_id = p_team;
  if not is_admin() then
    err := lineup_sequence_error(p_team);
    if err is not null then raise exception '%', err; end if;
  end if;
  insert into substitutions (fixture_id, team_id, board, out_person, in_person, created_by)
  values (p_fixture, p_team, p_board, v_out, p_in, my_person_id());
  delete from slots where fixture_id = p_fixture and board = p_board
    and side = case when p_team = f.home_team then 'h' else 'a' end;
end $$;

create function set_slots(p_fixture uuid, p_team uuid, p_board int, p_times text[]) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  l lineups;
  t text;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  if p_team not in (f.home_team, f.away_team) then raise exception 'That team does not play this match.'; end if;
  if (select status from seasons where id = f.season_id) <> 'active' then raise exception 'The season is not being played.'; end if;
  select * into l from lineups where fixture_id = p_fixture and team_id = p_team;
  if not found then raise exception 'The lineup is not in yet.'; end if;
  if not (is_admin() or is_captain(p_team) or l.boards[p_board + 1] = my_person_id()) then
    raise exception 'Only the player on this board, the captain or a host can set these slots.';
  end if;
  if cardinality(p_times) > 3 then raise exception 'At most 3 slots.'; end if;
  foreach t in array p_times loop
    if t !~ '^[12] ([01][0-9]|2[0-2]):[0-5][0-9]$' then raise exception 'Each slot needs a playing day (1 or 2) and a time before 23:00.'; end if;
  end loop;
  insert into slots (fixture_id, board, side, times)
  values (p_fixture, p_board, case when p_team = f.home_team then 'h' else 'a' end, p_times)
  on conflict (fixture_id, board, side) do update set times = excluded.times, updated_at = now();
end $$;

create function report_result(p_fixture uuid, p_board int, p_outcome text, p_url text default null) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  me uuid := my_person_id();
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  if not is_admin() and (select status from seasons where id = f.season_id) <> 'active' then raise exception 'The season is not being played.'; end if;
  if (select count(*) from lineups where fixture_id = p_fixture) <> 2 then raise exception 'Both lineups must be in first.'; end if;
  if not is_admin() and now() >= coalesce(results_close_at(p_fixture), 'infinity') then
    raise exception 'Results closed at 23:00 on the second playing day. Ask a host to record this result.';
  end if;
  if not (is_admin() or is_captain(f.home_team) or is_captain(f.away_team)
          or exists (select 1 from lineups where fixture_id = p_fixture and boards[p_board + 1] = me)) then
    raise exception 'Only the two players, their captains or a host can record this result.';
  end if;
  if coalesce(p_outcome, '') = '' then
    delete from results where fixture_id = p_fixture and board = p_board;
  else
    insert into results (fixture_id, board, outcome, game_url, reported_by, source)
    values (p_fixture, p_board, p_outcome, nullif(p_url, ''), me, 'app')
    on conflict (fixture_id, board) do update
      set outcome = excluded.outcome, game_url = coalesce(excluded.game_url, results.game_url),
          reported_by = excluded.reported_by, reported_at = now(), source = 'app', note = null;
  end if;
end $$;

revoke execute on function submit_lineup, make_substitution, set_slots, report_result, import_roster, start_season from public, anon;
grant execute on function submit_lineup, make_substitution, set_slots, report_result, import_roster, start_season to authenticated;
grant execute on function is_admin, my_person_id, whoami, submitted_lineups to anon, authenticated;
revoke execute on function lineup_sequence_error from public, anon;
grant execute on function lineup_sequence_error to authenticated;

-- ---------------------------------------------------------------- registration and hosts (added 11 Dec 2026)
-- Safe to run more than once. Already part of schema.sql for new projects.
--   * A player registers with name, email, Lichess ID and Chess.com ID (Telegram username optional).
--   * One Lichess ID and one Chess.com ID map to at most one email address.
--     registration_conflicts() names precisely which ID is already registered.
--   * Hosts add and remove hosts. At least one host always remains.

alter table people add column if not exists chesscom text check (chesscom is null or chesscom = lower(chesscom));
create unique index if not exists people_chesscom_key on people (chesscom) where chesscom is not null;

-- Messages for each ID that is already registered with another email address. Empty = free to register.
-- Shows no email addresses. A roster entry without an email can be claimed by its player.
create or replace function registration_conflicts(p_email text, p_lichess text, p_chesscom text) returns text[]
language plpgsql stable security definer set search_path = public as $$
declare
  em text := lower(trim(coalesce(p_email, '')));
  li text := lower(trim(coalesce(p_lichess, '')));
  cc text := lower(trim(coalesce(p_chesscom, '')));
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
             where c.email = em and (p.lichess <> li or (p.chesscom is not null and p.chesscom <> cc))) then
    msgs := msgs || 'This email address is already registered with a different Lichess or Chess.com ID.'::text;
  end if;
  return msgs;
end $$;

-- Registers the signed-in email as a player, or completes a roster entry that has no email yet.
create or replace function register_me(p_name text, p_lichess text, p_chesscom text, p_telegram text default null) returns uuid
language plpgsql volatile security definer set search_path = public as $$
declare
  em text := lower(auth.jwt() ->> 'email');
  li text := lower(trim(coalesce(p_lichess, '')));
  cc text := lower(trim(coalesce(p_chesscom, '')));
  tg text := nullif(ltrim(trim(coalesce(p_telegram, '')), '@'), '');
  msgs text[];
  pid uuid;
begin
  if em is null then raise exception 'Sign in first.'; end if;
  if trim(coalesce(p_name, '')) = '' then raise exception 'Enter your name.'; end if;
  if li !~ '^[a-z0-9_-]{2,30}$' then raise exception 'Enter a valid Lichess ID.'; end if;
  if cc !~ '^[a-z0-9_-]{3,25}$' then raise exception 'Enter a valid Chess.com ID.'; end if;
  if tg is not null and tg !~ '^[A-Za-z0-9_]{3,32}$' then raise exception 'Enter a valid Telegram username, or leave it empty.'; end if;
  msgs := registration_conflicts(em, li, cc);
  if cardinality(msgs) > 0 then raise exception '%', array_to_string(msgs, ' '); end if;
  select person_id into pid from person_contacts where email = em;
  if pid is null then select id into pid from people where lichess = li; end if;
  if pid is null then select id into pid from people where chesscom = cc; end if;
  if pid is null then
    insert into people (name, lichess, chesscom) values (trim(p_name), li, cc) returning id into pid;
  else
    update people set name = trim(p_name), lichess = li, chesscom = cc where id = pid;
  end if;
  insert into person_contacts (person_id, email, telegram) values (pid, em, tg)
  on conflict (person_id) do update set email = excluded.email, telegram = coalesce(excluded.telegram, person_contacts.telegram);
  return pid;
end $$;

-- At least one host must remain.
create or replace function guard_hosts() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if (select count(*) from hosts) <= 1 then raise exception 'Keep at least one host.'; end if;
  return old;
end $$;
drop trigger if exists guard_hosts on hosts;
create trigger guard_hosts before delete on hosts for each row execute function guard_hosts();

revoke execute on function register_me from public, anon;
grant execute on function register_me to authenticated;
grant execute on function registration_conflicts to anon, authenticated;

-- ---------------------------------------------------------------- mock rounds and permanent hosts (added 11 Dec 2026)
-- Safe to run more than once. Already part of schema.sql for new projects.
--
-- Mock rounds: practice rounds that the hosts organize before the league starts (normally 2).
--   * Stored as rounds with a negative number: mock round m (1-based) = round m - 101,
--     so Mock round 1 = -100 and Mock round 2 = -99. They sort before league round 0.
--   * Taking part is optional for teams and players. A mock lineup has 1 to 4 players, any pots.
--     An empty board (null) means no game on that board.
--   * Captains and players can use mock rounds while the season is upcoming ('setup') or in progress.
--   * Mock rounds do not count: no standings, board coverage, Joker or 3 C/D sequence,
--     late penalty, or substitution limit. Substitutions in a mock round may cross pool groups.
--   * The same deadline, reveal, results cutoff and round close apply, so the process can be rehearsed.
--   * start_season() closes all mock rounds of the season.
--
-- Permanent hosts: hosts.permanent = true. Nobody can remove them in the app.
--   Only the database owner (Supabase SQL Editor) can add, change or remove a permanent host.
--   Add one in the SQL Editor:
--     insert into hosts (email, permanent) values ('name@example.com', true)
--       on conflict (email) do update set permanent = true;
--   Remove one: update hosts set permanent = false where email = '...'; then delete it.

-- ---- mock rounds

alter table rounds drop constraint if exists rounds_round_check;
alter table rounds add constraint rounds_round_check check (round >= -100);
alter table fixtures drop constraint if exists fixtures_round_check;
alter table fixtures add constraint fixtures_round_check check (round >= -100);
alter table substitutions alter column out_person drop not null;   -- null = a mock substitution that fills an empty board

create or replace function is_mock(p_fixture uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select round < 0 from fixtures where id = p_fixture), false);
$$;

-- Captains and players may write while the season is in progress, and in mock rounds also while it is upcoming.
create or replace function season_open_for(p_fixture uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select s.status = 'active' or (f.round < 0 and s.status = 'setup')
  from fixtures f join seasons s on s.id = f.season_id where f.id = p_fixture;
$$;

-- League rounds only: mock rounds are not part of the Joker and 3 C/D sequence.
create or replace function lineup_sequence_error(p_team uuid) returns text
language plpgsql stable security definer set search_path = public as $$
declare
  s seasons;
  n int;
  rec record;
  ab int;
  jk int := 0;
  cd int := 0;
  credit int := 0;
  forced boolean := false;
begin
  select se.* into s from seasons se join teams t on t.season_id = se.id where t.id = p_team;
  select count(*) into n from teams where season_id = s.id;
  for rec in select f.round, l.boards from lineups l join fixtures f on f.id = l.fixture_id
             where l.team_id = p_team and f.round >= 0 order by f.round loop
    select count(*) into ab from season_players
      where season_id = s.id and pot in ('A', 'B') and person_id = any (rec.boards);
    if forced then
      if ab <> 1 then
        return format('Round %s: the Joker was used in the previous match, so this lineup must be 1 A/B + 3 C/D.', rec.round + 1);
      end if;
      forced := false;
    elsif ab = 2 then
      null;
    elsif ab = 1 then
      if cd >= s.cd_swaps then return format('Round %s: the 3 C/D option is used up, so field 2 A/B players.', rec.round + 1); end if;
      cd := cd + 1;
      credit := credit + 1;
    elsif ab = 3 then
      if credit > 0 then
        credit := credit - 1;
      else
        if jk >= s.jokers then return format('Round %s: no Joker left, so at most 2 A/B players.', rec.round + 1); end if;
        if rec.round > n - 3 then
          return format('Round %s: the Joker must be used by round %s (second-last).', rec.round + 1, n - 2);
        end if;
        jk := jk + 1;
        forced := true;
      end if;
    else
      return format('Round %s: a lineup needs 2 A/B + 2 C/D players, unless the Joker or the 3 C/D option applies.', rec.round + 1);
    end if;
  end loop;
  return null;
end $$;

create or replace function start_season(p_season uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_admin() then raise exception 'Only a host can start a season.'; end if;
  if (select status from seasons where id = p_season) <> 'setup' then raise exception 'Only a season in setup can be started.'; end if;
  if not exists (select 1 from fixtures where season_id = p_season and round >= 0) then raise exception 'Generate the fixtures first.'; end if;
  if exists (select 1 from rounds where season_id = p_season and round >= 0 and (day1 is null or day2 is null)) then
    raise exception 'Set both playing days of every round first.';
  end if;
  update seasons set status = 'completed' where status = 'active' and id <> p_season;
  update seasons set status = 'active' where id = p_season;
  update rounds set closed = true where season_id = p_season and round < 0;   -- mock rounds end when the league starts
end $$;

create or replace function submit_lineup(p_fixture uuid, p_team uuid, p_boards uuid[]) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  admin boolean := is_admin();
  mock boolean;
  err text;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  mock := f.round < 0;
  if p_team not in (f.home_team, f.away_team) then raise exception 'That team does not play this match.'; end if;
  if not (admin or is_captain(p_team)) then raise exception 'Only the team captain or a host can submit this lineup.'; end if;
  if not admin and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if cardinality(p_boards) <> 4 then raise exception 'Pick a player for all 4 boards.'; end if;
  if mock then
    if (select count(x) from unnest(p_boards) x) = 0 then raise exception 'Pick at least one player.'; end if;
  elsif array_position(p_boards, null) is not null then
    raise exception 'Pick a player for all 4 boards.';
  end if;
  if (select count(distinct x) from unnest(p_boards) x) <> (select count(x) from unnest(p_boards) x) then
    raise exception 'The same player is on two boards.';
  end if;
  if exists (select 1 from unnest(p_boards) x
             where x is not null and not exists (select 1 from season_players sp
                               where sp.season_id = f.season_id and sp.person_id = x and sp.team_id = p_team)) then
    raise exception 'A player on this lineup is not on the team.';
  end if;
  -- After the deadline a captain may still send a missing lineup, but not change one: that is a substitution.
  if not admin and lineup_revealed(p_fixture)
     and exists (select 1 from lineups where fixture_id = p_fixture and team_id = p_team) then
    raise exception 'The lineup deadline has passed. Use a substitution instead.';
  end if;
  -- The first send after the deadline marks the lineup late. A later host correction keeps the flag.
  -- Mock lineups are never late.
  insert into lineups (fixture_id, team_id, boards, submitted_by, late)
  values (p_fixture, p_team, p_boards, my_person_id(), lineup_revealed(p_fixture) and not mock)
  on conflict (fixture_id, team_id) do update
    set boards = excluded.boards, submitted_at = now(), submitted_by = excluded.submitted_by;
  -- Joker and 3 C/D sequence over the whole season. Hosts may override it to correct mistakes.
  if not admin and not mock then
    err := lineup_sequence_error(p_team);
    if err is not null then raise exception '%', err; end if;
  end if;
end $$;

create or replace function make_substitution(p_fixture uuid, p_team uuid, p_board int, p_in uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  s seasons;
  l lineups;
  mock boolean;
  v_out uuid;
  pot_out char(1);
  pot_in char(1);
  ab int;
  err text;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  mock := f.round < 0;
  select * into s from seasons where id = f.season_id;
  if not (is_admin() or is_captain(p_team)) then raise exception 'Only the team captain or a host can substitute.'; end if;
  if not is_admin() and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if not is_admin() and not lineup_revealed(p_fixture) then raise exception 'Before the deadline, change the lineup itself. Substitutions start at 23:30 on the deadline day.'; end if;
  if not exists (select 1 from lineups where fixture_id = p_fixture and team_id = p_team) then raise exception 'There is no lineup to change.'; end if;
  if p_board not between 0 and 3 then raise exception 'Pick a board.'; end if;
  select * into l from lineups where fixture_id = p_fixture and team_id = p_team;
  -- Only league substitutions count against the limit.
  if not mock and (select count(*) from substitutions x join fixtures fx on fx.id = x.fixture_id
                   where x.team_id = p_team and fx.round >= 0) >= s.subs then
    raise exception 'No substitutions left in the league phase.';
  end if;
  select pot into pot_in from season_players where season_id = f.season_id and person_id = p_in and team_id = p_team;
  if pot_in is null then raise exception 'The replacement is not on the team.'; end if;
  if p_in = any (l.boards) then raise exception 'That player is already in the lineup.'; end if;
  v_out := l.boards[p_board + 1];
  if not mock then
    select pot into pot_out from season_players where season_id = f.season_id and person_id = v_out;
    if (pot_out in ('A', 'B')) <> (pot_in in ('A', 'B')) then
      -- Cross-group substitution is allowed only when the lineup becomes a Joker (3 A/B + 1 C/D).
      select count(*) into ab from season_players
        where season_id = f.season_id and pot in ('A', 'B')
          and person_id = any (array_replace(l.boards, v_out, p_in));
      if ab <> 3 then raise exception 'A substitute must come from the same pool group (A/B or C/D) unless the Joker is used.'; end if;
    end if;
  end if;
  update lineups set boards[p_board + 1] = p_in where fixture_id = p_fixture and team_id = p_team;
  if not is_admin() and not mock then
    err := lineup_sequence_error(p_team);
    if err is not null then raise exception '%', err; end if;
  end if;
  insert into substitutions (fixture_id, team_id, board, out_person, in_person, created_by)
  values (p_fixture, p_team, p_board, v_out, p_in, my_person_id());
  delete from slots where fixture_id = p_fixture and board = p_board
    and side = case when p_team = f.home_team then 'h' else 'a' end;
end $$;

create or replace function set_slots(p_fixture uuid, p_team uuid, p_board int, p_times text[]) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  l lineups;
  t text;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  if p_team not in (f.home_team, f.away_team) then raise exception 'That team does not play this match.'; end if;
  if not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  select * into l from lineups where fixture_id = p_fixture and team_id = p_team;
  if not found then raise exception 'The lineup is not in yet.'; end if;
  if l.boards[p_board + 1] is null then raise exception 'Nobody plays on this board.'; end if;
  if not (is_admin() or is_captain(p_team) or l.boards[p_board + 1] = my_person_id()) then
    raise exception 'Only the player on this board, the captain or a host can set these slots.';
  end if;
  if cardinality(p_times) > 3 then raise exception 'At most 3 slots.'; end if;
  foreach t in array p_times loop
    if t !~ '^[12] ([01][0-9]|2[0-2]):[0-5][0-9]$' then raise exception 'Each slot needs a playing day (1 or 2) and a time before 23:00.'; end if;
  end loop;
  insert into slots (fixture_id, board, side, times)
  values (p_fixture, p_board, case when p_team = f.home_team then 'h' else 'a' end, p_times)
  on conflict (fixture_id, board, side) do update set times = excluded.times, updated_at = now();
end $$;

create or replace function report_result(p_fixture uuid, p_board int, p_outcome text, p_url text default null) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  me uuid := my_person_id();
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  if not is_admin() and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if (select count(*) from lineups where fixture_id = p_fixture) <> 2 then raise exception 'Both lineups must be in first.'; end if;
  if exists (select 1 from lineups where fixture_id = p_fixture and boards[p_board + 1] is null) then
    raise exception 'There is no game on this board.';
  end if;
  if not is_admin() and now() >= coalesce(results_close_at(p_fixture), 'infinity') then
    raise exception 'Results closed at 23:00 on the second playing day. Ask a host to record this result.';
  end if;
  if not (is_admin() or is_captain(f.home_team) or is_captain(f.away_team)
          or exists (select 1 from lineups where fixture_id = p_fixture and boards[p_board + 1] = me)) then
    raise exception 'Only the two players, their captains or a host can record this result.';
  end if;
  if coalesce(p_outcome, '') = '' then
    delete from results where fixture_id = p_fixture and board = p_board;
  else
    insert into results (fixture_id, board, outcome, game_url, reported_by, source)
    values (p_fixture, p_board, p_outcome, nullif(p_url, ''), me, 'app')
    on conflict (fixture_id, board) do update
      set outcome = excluded.outcome, game_url = coalesce(excluded.game_url, results.game_url),
          reported_by = excluded.reported_by, reported_at = now(), source = 'app', note = null;
  end if;
end $$;

grant execute on function is_mock, season_open_for to anon, authenticated;

-- ---- permanent hosts

alter table hosts add column if not exists permanent boolean not null default false;

-- Runs as the caller (not security definer), so current_user is the API role for app users.
-- anon and authenticated are the roles of app requests; the SQL Editor runs as the database owner.
create or replace function guard_hosts() returns trigger
language plpgsql set search_path = public as $$
declare
  app boolean := current_user in ('anon', 'authenticated');
begin
  if tg_op = 'INSERT' then
    if new.permanent and app then raise exception 'Only the database owner can add a permanent host.'; end if;
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if (old.permanent or new.permanent) and app then raise exception '% is a permanent host. Only the database owner can change it.', old.email; end if;
    return new;
  end if;
  if old.permanent then raise exception '% is a permanent host and cannot be removed.', old.email; end if;
  if (select count(*) from hosts) <= 1 then raise exception 'Keep at least one host.'; end if;
  return old;
end $$;
drop trigger if exists guard_hosts on hosts;
create trigger guard_hosts before insert or update or delete on hosts for each row execute function guard_hosts();

-- ---------------------------------------------------------------- playoffs and forfeit (added 11 Dec 2026)
-- Safe to run more than once. Already part of schema.sql for new projects.
--
-- Forfeit: a team that never sends its lineup forfeits the match once a host confirms it.
--   fixtures.forfeit = the side that forfeits: 'h', 'a' or 'both'. Only hosts write fixtures.
--   The app scores it (js/rules.js forfeit()): the opponent wins every board; 'both' = a loss for both.
-- Cross-group substitution with an earned 3 A/B option: make_substitution() already allows it
--   (the lineup becomes 3 A/B + 1 C/D). The app now agrees.
--
-- Playoffs:
--   * Played after every league round is closed and both team battles have a place for every team.
--   * Format and number of teams per season: seasons.playoff_format, seasons.playoff_teams (set by the host).
--   * Playoff stage k = round 100 + k. League rounds are 0 to 99, mock rounds below 0.
--   * All 6 players of a team play: lineups of 6 boards, board points seasons.playoff_board_points.
--   * No substitutions. A Destiny Swap swaps the boards of two own players within 2 hours after the
--     lineups are shown; seasons.destiny_swaps per team per season.
--   * A level match goes to tiebreak games (table tiebreaks): the player with the fewest league games plays;
--     after a drawn tiebreak game the next fewest. When players share the fewest, the captain picks one.

-- ---- forfeit confirmed by a host

alter table fixtures add column if not exists forfeit text check (forfeit in ('h', 'a', 'both'));

-- ---- seasons: playoff settings

alter table seasons add column if not exists playoff_format text not null default 'page';
alter table seasons add column if not exists playoff_teams int not null default 4;
alter table seasons add column if not exists destiny_swaps int not null default 2;
alter table seasons add column if not exists playoff_board_points numeric[] not null default '{4,3.5,3,2.5,2,2}';
alter table seasons drop constraint if exists seasons_playoff_check;
alter table seasons add constraint seasons_playoff_check check (
  playoff_format in ('none', 'knockout', 'stepladder', 'page')
  and destiny_swaps between 0 and 5
  and cardinality(playoff_board_points) = 6
  and case playoff_format when 'none' then true when 'knockout' then playoff_teams in (2, 4, 8)
       when 'stepladder' then playoff_teams between 2 and 8 else playoff_teams = 4 end);

-- ---- 6 boards in playoff matches

alter table lineups drop constraint if exists lineups_boards_check;
alter table lineups add constraint lineups_boards_check check (cardinality(boards) in (4, 6));
alter table substitutions drop constraint if exists substitutions_board_check;
alter table substitutions add constraint substitutions_board_check check (board between 0 and 3);
alter table slots drop constraint if exists slots_board_check;
alter table slots add constraint slots_board_check check (board between 0 and 5);
alter table results drop constraint if exists results_board_check;
alter table results add constraint results_board_check check (board between 0 and 5);

create or replace function is_playoff(p_fixture uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select round >= 100 from fixtures where id = p_fixture), false);
$$;

-- ---- tiebreak games and Destiny Swaps

create table if not exists tiebreaks (
  fixture_id uuid not null references fixtures on delete cascade,
  game int not null check (game between 0 and 5),     -- 0 = first tiebreak game
  home_person uuid references people,
  away_person uuid references people,
  outcome char(1) check (outcome in ('H', 'D', 'A')),
  reported_at timestamptz,
  primary key (fixture_id, game)
);

create table if not exists destiny_swaps (
  id bigint generated always as identity primary key,
  fixture_id uuid not null references fixtures on delete cascade,
  team_id uuid not null references teams on delete cascade,
  board_a int not null check (board_a between 0 and 5),
  board_b int not null check (board_b between 0 and 5),
  created_at timestamptz not null default now(),
  created_by uuid references people
);

alter table tiebreaks enable row level security;
alter table destiny_swaps enable row level security;
drop policy if exists admin_all on tiebreaks;
create policy admin_all on tiebreaks for all to authenticated using (is_admin()) with check (is_admin());
drop policy if exists public_read on tiebreaks;
create policy public_read on tiebreaks for select using (true);
drop policy if exists admin_all on destiny_swaps;
create policy admin_all on destiny_swaps for all to authenticated using (is_admin()) with check (is_admin());
drop policy if exists visible_read on destiny_swaps;
create policy visible_read on destiny_swaps for select using (lineup_visible(fixture_id, team_id));
drop trigger if exists lock_tiebreaks on tiebreaks;
create trigger lock_tiebreaks before insert or update or delete on tiebreaks for each row execute function guard_locked();
drop trigger if exists lock_destiny_swaps on destiny_swaps;
create trigger lock_destiny_swaps before insert or update or delete on destiny_swaps for each row execute function guard_locked();

-- The time each lineup was sent: the Destiny Swap window starts when both lineups are shown.
drop function if exists submitted_lineups(uuid);
create function submitted_lineups(p_season uuid)
returns table (fixture_id uuid, team_id uuid, late boolean, submitted_at timestamptz)
language sql stable security definer set search_path = public as $$
  select l.fixture_id, l.team_id, l.late, l.submitted_at from lineups l join fixtures f on f.id = l.fixture_id where f.season_id = p_season;
$$;
grant execute on function submitted_lineups(uuid) to anon, authenticated;

-- ---- league functions: league rounds are 0 to 99

create or replace function lineup_sequence_error(p_team uuid) returns text
language plpgsql stable security definer set search_path = public as $$
declare
  s seasons;
  n int;
  rec record;
  ab int;
  jk int := 0;
  cd int := 0;
  credit int := 0;
  forced boolean := false;
begin
  select se.* into s from seasons se join teams t on t.season_id = se.id where t.id = p_team;
  select count(*) into n from teams where season_id = s.id;
  for rec in select f.round, l.boards from lineups l join fixtures f on f.id = l.fixture_id
             where l.team_id = p_team and f.round between 0 and 99 order by f.round loop
    select count(*) into ab from season_players
      where season_id = s.id and pot in ('A', 'B') and person_id = any (rec.boards);
    if forced then
      if ab <> 1 then
        return format('Round %s: the Joker was used in the previous match, so this lineup must be 1 A/B + 3 C/D.', rec.round + 1);
      end if;
      forced := false;
    elsif ab = 2 then
      null;
    elsif ab = 1 then
      if cd >= s.cd_swaps then return format('Round %s: the 3 C/D option is used up, so field 2 A/B players.', rec.round + 1); end if;
      cd := cd + 1;
      credit := credit + 1;
    elsif ab = 3 then
      if credit > 0 then
        credit := credit - 1;
      else
        if jk >= s.jokers then return format('Round %s: no Joker left, so at most 2 A/B players.', rec.round + 1); end if;
        if rec.round > n - 3 then
          return format('Round %s: the Joker must be used by round %s (second-last).', rec.round + 1, n - 2);
        end if;
        jk := jk + 1;
        forced := true;
      end if;
    else
      return format('Round %s: a lineup needs 2 A/B + 2 C/D players, unless the Joker or the 3 C/D option applies.', rec.round + 1);
    end if;
  end loop;
  return null;
end $$;

create or replace function start_season(p_season uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_admin() then raise exception 'Only a host can start a season.'; end if;
  if (select status from seasons where id = p_season) <> 'setup' then raise exception 'Only a season in setup can be started.'; end if;
  if not exists (select 1 from fixtures where season_id = p_season and round between 0 and 99) then raise exception 'Generate the fixtures first.'; end if;
  if exists (select 1 from rounds where season_id = p_season and round between 0 and 99 and (day1 is null or day2 is null)) then
    raise exception 'Set both playing days of every round first.';
  end if;
  update seasons set status = 'completed' where status = 'active' and id <> p_season;
  update seasons set status = 'active' where id = p_season;
  update rounds set closed = true where season_id = p_season and round < 0;   -- mock rounds end when the league starts
end $$;

create or replace function submit_lineup(p_fixture uuid, p_team uuid, p_boards uuid[]) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  admin boolean := is_admin();
  mock boolean;
  po boolean;
  nb int;
  err text;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  mock := f.round < 0;
  po := f.round >= 100;
  nb := case when po then 6 else 4 end;
  if p_team not in (f.home_team, f.away_team) then raise exception 'That team does not play this match.'; end if;
  if not (admin or is_captain(p_team)) then raise exception 'Only the team captain or a host can submit this lineup.'; end if;
  if not admin and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if cardinality(p_boards) <> nb then raise exception 'Pick a player for all % boards.', nb; end if;
  if mock then
    if (select count(x) from unnest(p_boards) x) = 0 then raise exception 'Pick at least one player.'; end if;
  elsif array_position(p_boards, null) is not null then
    raise exception 'Pick a player for all % boards.', nb;
  end if;
  if (select count(distinct x) from unnest(p_boards) x) <> (select count(x) from unnest(p_boards) x) then
    raise exception 'The same player is on two boards.';
  end if;
  if exists (select 1 from unnest(p_boards) x
             where x is not null and not exists (select 1 from season_players sp
                               where sp.season_id = f.season_id and sp.person_id = x and sp.team_id = p_team)) then
    raise exception 'A player on this lineup is not on the team.';
  end if;
  -- After the deadline a captain may still send a missing lineup, but not change one: that is a substitution
  -- (league) or a Destiny Swap (playoffs).
  if not admin and lineup_revealed(p_fixture)
     and exists (select 1 from lineups where fixture_id = p_fixture and team_id = p_team) then
    raise exception 'The lineup deadline has passed. Use a % instead.', case when po then 'Destiny Swap' else 'substitution' end;
  end if;
  -- The first send after the deadline marks a league lineup late. Mock and playoff lineups are never late
  -- (late penalties are league team points).
  insert into lineups (fixture_id, team_id, boards, submitted_by, late)
  values (p_fixture, p_team, p_boards, my_person_id(), lineup_revealed(p_fixture) and not mock and not po)
  on conflict (fixture_id, team_id) do update
    set boards = excluded.boards, submitted_at = now(), submitted_by = excluded.submitted_by;
  -- Joker and 3 C/D sequence over the league. Hosts may override it to correct mistakes.
  if not admin and not mock and not po then
    err := lineup_sequence_error(p_team);
    if err is not null then raise exception '%', err; end if;
  end if;
end $$;

-- Same as migration 003, plus: no substitutions in the playoffs; the limit counts league rounds only.
-- Cross-group is allowed when the lineup becomes 3 A/B + 1 C/D (a Joker or an earned 3 A/B option).
create or replace function make_substitution(p_fixture uuid, p_team uuid, p_board int, p_in uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  s seasons;
  l lineups;
  mock boolean;
  v_out uuid;
  pot_out char(1);
  pot_in char(1);
  ab int;
  err text;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  if f.round >= 100 then raise exception 'All 6 players play in a playoff match. Use a Destiny Swap to change boards.'; end if;
  mock := f.round < 0;
  select * into s from seasons where id = f.season_id;
  if not (is_admin() or is_captain(p_team)) then raise exception 'Only the team captain or a host can substitute.'; end if;
  if not is_admin() and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if not is_admin() and not lineup_revealed(p_fixture) then raise exception 'Before the deadline, change the lineup itself. Substitutions start at 23:30 on the deadline day.'; end if;
  if not exists (select 1 from lineups where fixture_id = p_fixture and team_id = p_team) then raise exception 'There is no lineup to change.'; end if;
  if p_board not between 0 and 3 then raise exception 'Pick a board.'; end if;
  select * into l from lineups where fixture_id = p_fixture and team_id = p_team;
  if not mock and (select count(*) from substitutions x join fixtures fx on fx.id = x.fixture_id
                   where x.team_id = p_team and fx.round between 0 and 99) >= s.subs then
    raise exception 'No substitutions left in the league phase.';
  end if;
  select pot into pot_in from season_players where season_id = f.season_id and person_id = p_in and team_id = p_team;
  if pot_in is null then raise exception 'The replacement is not on the team.'; end if;
  if p_in = any (l.boards) then raise exception 'That player is already in the lineup.'; end if;
  v_out := l.boards[p_board + 1];
  if not mock then
    select pot into pot_out from season_players where season_id = f.season_id and person_id = v_out;
    if (pot_out in ('A', 'B')) <> (pot_in in ('A', 'B')) then
      select count(*) into ab from season_players
        where season_id = f.season_id and pot in ('A', 'B')
          and person_id = any (array_replace(l.boards, v_out, p_in));
      if ab <> 3 then raise exception 'A substitute must come from the same pool group (A/B or C/D) unless the Joker or an earned 3 A/B option is used.'; end if;
    end if;
  end if;
  update lineups set boards[p_board + 1] = p_in where fixture_id = p_fixture and team_id = p_team;
  if not is_admin() and not mock then
    err := lineup_sequence_error(p_team);
    if err is not null then raise exception '%', err; end if;
  end if;
  insert into substitutions (fixture_id, team_id, board, out_person, in_person, created_by)
  values (p_fixture, p_team, p_board, v_out, p_in, my_person_id());
  delete from slots where fixture_id = p_fixture and board = p_board
    and side = case when p_team = f.home_team then 'h' else 'a' end;
end $$;

-- Boards 0 to 5 in playoff matches.
create or replace function report_result(p_fixture uuid, p_board int, p_outcome text, p_url text default null) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  me uuid := my_person_id();
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  if p_board < 0 or p_board > (case when f.round >= 100 then 5 else 3 end) then raise exception 'Pick a board.'; end if;
  if not is_admin() and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if (select count(*) from lineups where fixture_id = p_fixture) <> 2 then raise exception 'Both lineups must be in first.'; end if;
  if exists (select 1 from lineups where fixture_id = p_fixture and boards[p_board + 1] is null) then
    raise exception 'There is no game on this board.';
  end if;
  if not is_admin() and now() >= coalesce(results_close_at(p_fixture), 'infinity') then
    raise exception 'Results closed at 23:00 on the second playing day. Ask a host to record this result.';
  end if;
  if not (is_admin() or is_captain(f.home_team) or is_captain(f.away_team)
          or exists (select 1 from lineups where fixture_id = p_fixture and boards[p_board + 1] = me)) then
    raise exception 'Only the two players, their captains or a host can record this result.';
  end if;
  if coalesce(p_outcome, '') = '' then
    delete from results where fixture_id = p_fixture and board = p_board;
  else
    insert into results (fixture_id, board, outcome, game_url, reported_by, source)
    values (p_fixture, p_board, p_outcome, nullif(p_url, ''), me, 'app')
    on conflict (fixture_id, board) do update
      set outcome = excluded.outcome, game_url = coalesce(excluded.game_url, results.game_url),
          reported_by = excluded.reported_by, reported_at = now(), source = 'app', note = null;
  end if;
end $$;

-- ---- playoff functions

-- True when every league round is closed and both team battles have a place for every team.
create or replace function league_finished(p_season uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from rounds where season_id = p_season and round between 0 and 99)
     and not exists (select 1 from rounds where season_id = p_season and round between 0 and 99 and not closed)
     and (select count(*) from bonus where season_id = p_season and battle in (1, 2))
         = 2 * (select count(*) from teams where season_id = p_season);
$$;

-- Host adds one playoff match. Its stage round is created when it is new.
create or replace function add_playoff_match(p_season uuid, p_stage int, p_slot int, p_home uuid, p_away uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_admin() then raise exception 'Only a host can add playoff matches.'; end if;
  if (select status from seasons where id = p_season) <> 'active' then raise exception 'Playoffs are played while the season is in progress.'; end if;
  if not league_finished(p_season) then
    raise exception 'Playoffs start after every league round is closed and both team-battle places are in for every team.';
  end if;
  if p_stage not between 0 and 50 or p_slot < 0 or p_home = p_away then raise exception 'Bad playoff match.'; end if;
  if exists (select 1 from fixtures where season_id = p_season and round = 100 + p_stage and slot = p_slot) then
    raise exception 'That playoff match already exists.';
  end if;
  insert into rounds (season_id, round) values (p_season, 100 + p_stage) on conflict do nothing;
  insert into fixtures (season_id, round, slot, home_team, away_team) values (p_season, 100 + p_stage, p_slot, p_home, p_away);
end $$;

-- Destiny Swap: swaps the boards of two players of the team, within 2 hours after the lineups are shown
-- (the later of the deadline and the second lineup). Hosts may use it at any time to correct mistakes.
create or replace function destiny_swap(p_fixture uuid, p_team uuid, p_a int, p_b int) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  s seasons;
  start_at timestamptz;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  if f.round < 100 then raise exception 'A Destiny Swap is for playoff matches only.'; end if;
  select * into s from seasons where id = f.season_id;
  if not (is_admin() or is_captain(p_team)) then raise exception 'Only the team captain or a host can use a Destiny Swap.'; end if;
  if p_team not in (f.home_team, f.away_team) then raise exception 'That team does not play this match.'; end if;
  if not is_admin() and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if p_a = p_b or p_a not between 0 and 5 or p_b not between 0 and 5 then raise exception 'Pick two different boards.'; end if;
  if (select count(*) from destiny_swaps d join fixtures x on x.id = d.fixture_id
      where d.team_id = p_team and x.season_id = s.id) >= s.destiny_swaps then
    raise exception 'No Destiny Swaps left this season.';
  end if;
  if (select count(*) from lineups where fixture_id = p_fixture) <> 2 then raise exception 'Both lineups must be in and shown first.'; end if;
  select greatest(lineup_reveal_at(p_fixture), max(submitted_at)) into start_at from lineups where fixture_id = p_fixture;
  if not is_admin() then
    if start_at is null or now() < start_at then raise exception 'The lineups are not shown yet.'; end if;
    if now() >= start_at + interval '2 hours' then raise exception 'The 2 hours for a Destiny Swap have passed.'; end if;
  end if;
  update lineups set boards[p_a + 1] = boards[p_b + 1], boards[p_b + 1] = boards[p_a + 1]
    where fixture_id = p_fixture and team_id = p_team;
  insert into destiny_swaps (fixture_id, team_id, board_a, board_b, created_by) values (p_fixture, p_team, p_a, p_b, my_person_id());
  delete from slots where fixture_id = p_fixture and board in (p_a, p_b)
    and side = case when p_team = f.home_team then 'h' else 'a' end;
end $$;

-- League games of a player: league lineups (after substitutions) of the season that include the player.
create or replace function league_games(p_season uuid, p_person uuid) returns int
language sql stable security definer set search_path = public as $$
  select count(*)::int from lineups l join fixtures f on f.id = l.fixture_id
  where f.season_id = p_season and f.round between 0 and 99 and p_person = any (l.boards);
$$;

-- Board points of a playoff match: {home, away, number of boards with a result}.
create or replace function playoff_score(p_fixture uuid) returns numeric[]
language sql stable security definer set search_path = public as $$
  select array[coalesce(sum(case r.outcome when 'H' then s.playoff_board_points[r.board + 1]
                                          when 'D' then s.playoff_board_points[r.board + 1] / 2 else 0 end), 0),
               coalesce(sum(case r.outcome when 'A' then s.playoff_board_points[r.board + 1]
                                          when 'D' then s.playoff_board_points[r.board + 1] / 2 else 0 end), 0),
               count(r.board)]
  from fixtures f join seasons s on s.id = f.season_id left join results r on r.fixture_id = f.id
  where f.id = p_fixture;
$$;

-- Players of the team who may play tiebreak game p_game: not used in an earlier tiebreak game of the match,
-- with the fewest league games.
create or replace function tiebreak_candidates(p_fixture uuid, p_team uuid, p_game int) returns uuid[]
language sql stable security definer set search_path = public as $$
  with f as (select * from fixtures where id = p_fixture),
  used as (select case when p_team = f.home_team then t.home_person else t.away_person end as pid
           from tiebreaks t, f where t.fixture_id = p_fixture and t.game < p_game),
  c as (select sp.person_id, league_games(f.season_id, sp.person_id) as g from season_players sp, f
        where sp.team_id = p_team and sp.person_id not in (select pid from used where pid is not null))
  select coalesce(array_agg(person_id order by person_id), '{}') from c where g = (select min(g) from c);
$$;

-- A tiebreak game may be played: all 6 results in, board points level, all earlier tiebreak games drawn.
create or replace function tiebreak_open(p_fixture uuid, p_game int) returns boolean
language sql stable security definer set search_path = public as $$
  select (select round >= 100 from fixtures where id = p_fixture)
     and (playoff_score(p_fixture))[3] = 6 and (playoff_score(p_fixture))[1] = (playoff_score(p_fixture))[2]
     and (select count(*) from tiebreaks where fixture_id = p_fixture and game < p_game and outcome = 'D') = p_game;
$$;

create or replace function set_tiebreak_player(p_fixture uuid, p_team uuid, p_game int, p_person uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  if not (is_admin() or is_captain(p_team)) then raise exception 'Only the team captain or a host can pick the tiebreak player.'; end if;
  if p_team not in (f.home_team, f.away_team) then raise exception 'That team does not play this match.'; end if;
  if not is_admin() and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if not tiebreak_open(p_fixture, p_game) then raise exception 'A tiebreak game is played only when a playoff match ends level and every earlier tiebreak game is drawn.'; end if;
  if p_person is null or not p_person = any (tiebreak_candidates(p_fixture, p_team, p_game)) then
    raise exception 'That player is not one of the players with the fewest league games left.';
  end if;
  if exists (select 1 from tiebreaks where fixture_id = p_fixture and game = p_game and outcome is not null) then
    raise exception 'This tiebreak game has a result already.';
  end if;
  insert into tiebreaks (fixture_id, game) values (p_fixture, p_game) on conflict do nothing;
  if p_team = f.home_team then update tiebreaks set home_person = p_person where fixture_id = p_fixture and game = p_game;
  else update tiebreaks set away_person = p_person where fixture_id = p_fixture and game = p_game; end if;
end $$;

-- Records a tiebreak game. A side with only one candidate gets that player without a pick.
create or replace function report_tiebreak(p_fixture uuid, p_game int, p_outcome text) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  t tiebreaks;
  c uuid[];
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  if not is_admin() and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if not tiebreak_open(p_fixture, p_game) then raise exception 'A tiebreak game is played only when a playoff match ends level and every earlier tiebreak game is drawn.'; end if;
  if coalesce(p_outcome, '') not in ('', 'H', 'D', 'A') then raise exception 'Unknown result.'; end if;
  insert into tiebreaks (fixture_id, game) values (p_fixture, p_game) on conflict do nothing;
  select * into t from tiebreaks where fixture_id = p_fixture and game = p_game;
  if t.home_person is null then
    c := tiebreak_candidates(p_fixture, f.home_team, p_game);
    if cardinality(c) = 1 then t.home_person := c[1]; end if;
  end if;
  if t.away_person is null then
    c := tiebreak_candidates(p_fixture, f.away_team, p_game);
    if cardinality(c) = 1 then t.away_person := c[1]; end if;
  end if;
  update tiebreaks set home_person = t.home_person, away_person = t.away_person where fixture_id = p_fixture and game = p_game;
  if t.home_person is null or t.away_person is null then
    raise exception 'A captain must pick the tiebreak player first: two or more players share the fewest league games.';
  end if;
  if not (is_admin() or is_captain(f.home_team) or is_captain(f.away_team) or my_person_id() in (t.home_person, t.away_person)) then
    raise exception 'Only the two players, their captains or a host can record this result.';
  end if;
  update tiebreaks set outcome = nullif(p_outcome, ''), reported_at = now() where fixture_id = p_fixture and game = p_game;
end $$;

grant execute on function is_playoff, league_finished, add_playoff_match, destiny_swap, league_games, playoff_score,
  tiebreak_candidates, tiebreak_open, set_tiebreak_player, report_tiebreak to anon, authenticated;

-- ---------------------------------------------------------------- player replacement and season hosts (added 11 Dec 2026)
-- Safe to run more than once. Already part of schema.sql for new projects.
--
-- Player replacement (user request, 11 Dec 2026):
--   * A player who is disqualified (for example for cheating) or withdraws (an emergency) leaves the team
--     from a given round. season_players.left_round, season_players.left_reason.
--   * A host adds a replacement player for the team. The replacement takes the pot of the player who left
--     and plays from season_players.joined_round. Each replacement is recorded in the table replacements.
--   * Past lineups and results stay. Open lineups of that round and later get the replacement on the same board.
--   * Neither player is a free choice outside his rounds: lineups, substitutions and tiebreaks check plays_in().
--   * A replacement does not use a substitution.
--
-- Season hosts (user rule, 11 Dec 2026):
--   * Permanent hosts (hosts.permanent, season_id null) are hosts of every season. They create seasons
--     and add or remove season hosts.
--   * Every other host is the host of one season (hosts.season_id) and has host rights only in that season.
--   * is_admin() = a permanent (all-season) host. is_host(season) = a host of that season.

-- ---- hosts: one row per email and season

alter table hosts add column if not exists season_id uuid references seasons on delete cascade;
alter table hosts drop constraint if exists hosts_pkey;
alter table hosts drop constraint if exists hosts_email_season_key;
alter table hosts add constraint hosts_email_season_key unique nulls not distinct (email, season_id);
alter table hosts drop constraint if exists hosts_scope_check;
alter table hosts add constraint hosts_scope_check check (not permanent or season_id is null);   -- permanent hosts work in every season

create or replace function is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from hosts where email = lower(auth.jwt() ->> 'email') and season_id is null);
$$;

create or replace function is_host(p_season uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from hosts where email = lower(auth.jwt() ->> 'email')
                 and (season_id is null or season_id = p_season));
$$;

create or replace function fixture_season(p_fixture uuid) returns uuid
language sql stable security definer set search_path = public as $$
  select season_id from fixtures where id = p_fixture;
$$;

-- Runs as the caller (not security definer), so current_user is the API role for app users.
create or replace function guard_hosts() returns trigger
language plpgsql set search_path = public as $$
declare
  app boolean := current_user in ('anon', 'authenticated');
begin
  if tg_op = 'INSERT' then
    if new.permanent and app then raise exception 'Only the database owner can add a permanent host.'; end if;
    if new.season_id is null and app then raise exception 'Pick the season for this host. Only permanent hosts work in every season.'; end if;
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if (old.permanent or new.permanent) and app then raise exception '% is a permanent host. Only the database owner can change it.', old.email; end if;
    if new.season_id is null and app then raise exception 'Pick the season for this host. Only permanent hosts work in every season.'; end if;
    return new;
  end if;
  if old.permanent then raise exception '% is a permanent host and cannot be removed.', old.email; end if;
  if old.season_id is null and (select count(*) from hosts where season_id is null) <= 1 then
    raise exception 'Keep at least one host.';
  end if;
  return old;
end $$;
drop trigger if exists guard_hosts on hosts;
create trigger guard_hosts before insert or update or delete on hosts for each row execute function guard_hosts();

-- ---- players who leave, and their replacements

alter table season_players add column if not exists left_round int;
alter table season_players add column if not exists left_reason text;
alter table season_players add column if not exists joined_round int;
alter table season_players drop constraint if exists season_players_left_reason_check;
alter table season_players add constraint season_players_left_reason_check
  check (left_reason is null or left_reason in ('disqualified', 'withdrew'));

create table if not exists replacements (
  id bigint generated always as identity primary key,
  season_id uuid not null references seasons on delete cascade,
  team_id uuid not null references teams on delete cascade,
  out_person uuid not null references people,
  in_person uuid references people,          -- null until the host adds the replacement
  reason text not null check (reason in ('disqualified', 'withdrew')),
  from_round int not null,
  created_at timestamptz not null default now(),
  created_by text,
  unique (season_id, out_person)
);

-- True when the person is on the team and may play in that round (round number as stored: mock < 0, league 0-99, playoffs 100+).
create or replace function plays_in(p_season uuid, p_team uuid, p_person uuid, p_round int) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from season_players
                 where season_id = p_season and team_id = p_team and person_id = p_person
                   and (left_round is null or p_round < left_round)
                   and (joined_round is null or p_round >= joined_round));
$$;

-- ---- row level security: season hosts

alter table replacements enable row level security;

do $$
declare t text;
begin
  foreach t in array array['teams', 'season_players', 'rounds', 'fixtures', 'bonus', 'replacements'] loop
    execute format('drop policy if exists admin_all on %I', t);
    execute format('drop policy if exists host_all on %I', t);
    execute format('create policy host_all on %I for all to authenticated using (is_host(season_id)) with check (is_host(season_id))', t);
  end loop;
  foreach t in array array['lineups', 'substitutions', 'slots', 'results', 'tiebreaks', 'destiny_swaps'] loop
    execute format('drop policy if exists admin_all on %I', t);
    execute format('drop policy if exists host_all on %I', t);
    execute format('create policy host_all on %I for all to authenticated using (is_host(fixture_season(fixture_id))) with check (is_host(fixture_season(fixture_id)))', t);
  end loop;
end $$;

drop policy if exists public_read on replacements;
create policy public_read on replacements for select using (true);

-- seasons: permanent hosts create and delete (admin_all stays); a season host changes his own season.
drop policy if exists host_update on seasons;
create policy host_update on seasons for update to authenticated using (is_host(id)) with check (is_host(id));

-- A season host sees the contacts of the season's players and the hosts of the season.
drop policy if exists host_read on person_contacts;
create policy host_read on person_contacts for select to authenticated
  using (exists (select 1 from season_players sp where sp.person_id = person_contacts.person_id and is_host(sp.season_id)));
drop policy if exists host_read on hosts;
create policy host_read on hosts for select to authenticated using (season_id is not null and is_host(season_id));

drop trigger if exists lock_replacements on replacements;

-- ---- helpers that know the season

create or replace function lineup_visible(p_fixture uuid, p_team uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select is_host(fixture_season(p_fixture)) or is_member(p_team) or is_captain(p_team)
      or (lineup_revealed(p_fixture)
          and (round_lineups_complete(p_fixture)
               or (my_team_submitted(p_fixture)
                   and (select count(*) from lineups where fixture_id = p_fixture) = 2)));
$$;

create or replace function whoami() returns json
language sql stable security definer set search_path = public as $$
  select json_build_object(
    'email', lower(auth.jwt() ->> 'email'),
    'person_id', my_person_id(),
    'name', (select name from people where id = my_person_id()),
    'is_admin', is_admin(),
    'host_seasons', coalesce((select json_agg(season_id) from hosts
                              where email = lower(auth.jwt() ->> 'email') and season_id is not null), '[]'::json),
    'captain_of', coalesce((select json_agg(id) from teams where captain_id = my_person_id()), '[]'::json)
  );
$$;

-- Non-hosts of the season cannot change a completed season, or a closed round.
create or replace function guard_locked() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  r record;
  sid uuid;
  rnd int;
begin
  if tg_op = 'DELETE' then r := old; else r := new; end if;
  if tg_table_name in ('teams', 'season_players', 'fixtures', 'bonus', 'rounds') then
    sid := r.season_id;
  else
    select season_id, round into sid, rnd from fixtures where id = r.fixture_id;
  end if;
  if is_host(sid) then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  if exists (select 1 from seasons where id = sid and status = 'completed') then
    raise exception 'This season is completed. Only a host can change it.';
  end if;
  if rnd is not null and exists (select 1 from rounds where season_id = sid and round = rnd and closed) then
    raise exception 'Round % is completed. Only a host can change it.', rnd + 1;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;

-- start_season() completes the season in progress; spl.starting lets it do so for a season host.
create or replace function guard_season() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    if old.status = 'completed' then raise exception 'A completed season cannot be deleted. Its record is kept.'; end if;
    return old;
  end if;
  if new.status is distinct from old.status and not is_host(old.id)
     and coalesce(current_setting('spl.starting', true), '') <> 'on' then
    raise exception 'Only a host can change the season status.';
  end if;
  return new;
end $$;

create or replace function start_season(p_season uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_host(p_season) then raise exception 'Only a host of this season can start it.'; end if;
  if (select status from seasons where id = p_season) <> 'setup' then raise exception 'Only a season in setup can be started.'; end if;
  if not exists (select 1 from fixtures where season_id = p_season and round between 0 and 99) then raise exception 'Generate the fixtures first.'; end if;
  if exists (select 1 from rounds where season_id = p_season and round between 0 and 99 and (day1 is null or day2 is null)) then
    raise exception 'Set both playing days of every round first.';
  end if;
  perform set_config('spl.starting', 'on', true);
  update seasons set status = 'completed' where status = 'active' and id <> p_season;
  update seasons set status = 'active' where id = p_season;
  perform set_config('spl.starting', '', true);
  update rounds set closed = true where season_id = p_season and round < 0;   -- mock rounds end when the league starts
end $$;

-- Same as before; the check is now "a host of this season".
create or replace function import_roster(p_season uuid, p_rows jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare
  r record;
  pid uuid;
  tid uuid;
  n_teams int;
begin
  if not is_host(p_season) then raise exception 'Only hosts can import a roster.'; end if;
  if (select status from seasons where id = p_season) <> 'setup' then
    raise exception 'The roster can only be replaced while the season is in setup.';
  end if;
  delete from replacements where season_id = p_season;
  delete from rounds where season_id = p_season;
  delete from fixtures where season_id = p_season;
  delete from teams where season_id = p_season;
  for r in select * from jsonb_to_recordset(p_rows)
           as x(team text, name text, lichess text, pot text, email text, captain boolean, telegram text) loop
    insert into people (name, lichess) values (trim(r.name), lower(trim(r.lichess)))
      on conflict (lichess) do update set name = excluded.name
      returning id into pid;
    if coalesce(trim(r.email), '') <> '' or coalesce(trim(r.telegram), '') <> '' then
      insert into person_contacts (person_id, email, telegram)
        values (pid, nullif(lower(trim(r.email)), ''), nullif(ltrim(trim(r.telegram), '@'), ''))
        on conflict (person_id) do update
          set email = coalesce(excluded.email, person_contacts.email),
              telegram = coalesce(excluded.telegram, person_contacts.telegram);
    end if;
    insert into teams (season_id, name) values (p_season, trim(r.team)) on conflict (season_id, name) do nothing;
    select id into tid from teams where season_id = p_season and name = trim(r.team);
    insert into season_players (season_id, person_id, team_id, pot) values (p_season, pid, tid, upper(r.pot));
    if coalesce(r.captain, false) then update teams set captain_id = pid where id = tid; end if;
  end loop;
  select count(*) into n_teams from teams where season_id = p_season;
  if n_teams < 4 or n_teams % 2 = 1 then raise exception 'You need an even number of teams (4 or more).'; end if;
  if exists (select 1 from teams t where t.season_id = p_season and (
      (select count(*) from season_players sp where sp.team_id = t.id) <> 6 or
      (select count(*) from season_players sp where sp.team_id = t.id and sp.pot in ('A', 'B')) <> 3)) then
    raise exception 'Each team needs exactly 6 players: 3 A/B and 3 C/D.';
  end if;
end $$;

create or replace function submit_lineup(p_fixture uuid, p_team uuid, p_boards uuid[]) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  admin boolean;
  mock boolean;
  po boolean;
  nb int;
  err text;
  pl uuid;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  admin := is_host(f.season_id);
  mock := f.round < 0;
  po := f.round >= 100;
  nb := case when po then 6 else 4 end;
  if p_team not in (f.home_team, f.away_team) then raise exception 'That team does not play this match.'; end if;
  if not (admin or is_captain(p_team)) then raise exception 'Only the team captain or a host can submit this lineup.'; end if;
  if not admin and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if cardinality(p_boards) <> nb then raise exception 'Pick a player for all % boards.', nb; end if;
  if mock then
    if (select count(y) from unnest(p_boards) y) = 0 then raise exception 'Pick at least one player.'; end if;
  elsif array_position(p_boards, null) is not null then
    raise exception 'Pick a player for all % boards.', nb;
  end if;
  if (select count(distinct y) from unnest(p_boards) y) <> (select count(y) from unnest(p_boards) y) then
    raise exception 'The same player is on two boards.';
  end if;
  foreach pl in array p_boards loop
    continue when pl is null;
    if not exists (select 1 from season_players sp where sp.season_id = f.season_id and sp.person_id = pl and sp.team_id = p_team) then
      raise exception 'A player on this lineup is not on the team.';
    end if;
    if not plays_in(f.season_id, p_team, pl, f.round) then
      raise exception '% does not play for the team in this round (left the team, or a replacement from a later round).',
        (select name from people where id = pl);
    end if;
  end loop;
  -- After the deadline a captain may still send a missing lineup, but not change one: that is a substitution
  -- (league) or a Destiny Swap (playoffs).
  if not admin and lineup_revealed(p_fixture)
     and exists (select 1 from lineups where fixture_id = p_fixture and team_id = p_team) then
    raise exception 'The lineup deadline has passed. Use a % instead.', case when po then 'Destiny Swap' else 'substitution' end;
  end if;
  insert into lineups (fixture_id, team_id, boards, submitted_by, late)
  values (p_fixture, p_team, p_boards, my_person_id(), lineup_revealed(p_fixture) and not mock and not po)
  on conflict (fixture_id, team_id) do update
    set boards = excluded.boards, submitted_at = now(), submitted_by = excluded.submitted_by;
  if not admin and not mock and not po then
    err := lineup_sequence_error(p_team);
    if err is not null then raise exception '%', err; end if;
  end if;
end $$;

create or replace function make_substitution(p_fixture uuid, p_team uuid, p_board int, p_in uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  s seasons;
  l lineups;
  mock boolean;
  admin boolean;
  v_out uuid;
  pot_out char(1);
  pot_in char(1);
  ab int;
  err text;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  if f.round >= 100 then raise exception 'All 6 players play in a playoff match. Use a Destiny Swap to change boards.'; end if;
  mock := f.round < 0;
  admin := is_host(f.season_id);
  select * into s from seasons where id = f.season_id;
  if not (admin or is_captain(p_team)) then raise exception 'Only the team captain or a host can substitute.'; end if;
  if not admin and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if not admin and not lineup_revealed(p_fixture) then raise exception 'Before the deadline, change the lineup itself. Substitutions start at 23:30 on the deadline day.'; end if;
  if not exists (select 1 from lineups where fixture_id = p_fixture and team_id = p_team) then raise exception 'There is no lineup to change.'; end if;
  if p_board not between 0 and 3 then raise exception 'Pick a board.'; end if;
  select * into l from lineups where fixture_id = p_fixture and team_id = p_team;
  if not mock and (select count(*) from substitutions x join fixtures fx on fx.id = x.fixture_id
                   where x.team_id = p_team and fx.round between 0 and 99) >= s.subs then
    raise exception 'No substitutions left in the league phase.';
  end if;
  select pot into pot_in from season_players where season_id = f.season_id and person_id = p_in and team_id = p_team;
  if pot_in is null then raise exception 'The replacement is not on the team.'; end if;
  if not plays_in(f.season_id, p_team, p_in, f.round) then raise exception 'That player does not play for the team in this round.'; end if;
  if p_in = any (l.boards) then raise exception 'That player is already in the lineup.'; end if;
  v_out := l.boards[p_board + 1];
  if not mock then
    select pot into pot_out from season_players where season_id = f.season_id and person_id = v_out;
    if (pot_out in ('A', 'B')) <> (pot_in in ('A', 'B')) then
      select count(*) into ab from season_players
        where season_id = f.season_id and pot in ('A', 'B')
          and person_id = any (array_replace(l.boards, v_out, p_in));
      if ab <> 3 then raise exception 'A substitute must come from the same pool group (A/B or C/D) unless the Joker or an earned 3 A/B option is used.'; end if;
    end if;
  end if;
  update lineups set boards[p_board + 1] = p_in where fixture_id = p_fixture and team_id = p_team;
  if not admin and not mock then
    err := lineup_sequence_error(p_team);
    if err is not null then raise exception '%', err; end if;
  end if;
  insert into substitutions (fixture_id, team_id, board, out_person, in_person, created_by)
  values (p_fixture, p_team, p_board, v_out, p_in, my_person_id());
  delete from slots where fixture_id = p_fixture and board = p_board
    and side = case when p_team = f.home_team then 'h' else 'a' end;
end $$;

create or replace function set_slots(p_fixture uuid, p_team uuid, p_board int, p_times text[]) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  l lineups;
  t text;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  if p_team not in (f.home_team, f.away_team) then raise exception 'That team does not play this match.'; end if;
  if not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  select * into l from lineups where fixture_id = p_fixture and team_id = p_team;
  if not found then raise exception 'The lineup is not in yet.'; end if;
  if l.boards[p_board + 1] is null then raise exception 'Nobody plays on this board.'; end if;
  if not (is_host(f.season_id) or is_captain(p_team) or l.boards[p_board + 1] = my_person_id()) then
    raise exception 'Only the player on this board, the captain or a host can set these slots.';
  end if;
  if cardinality(p_times) > 3 then raise exception 'At most 3 slots.'; end if;
  foreach t in array p_times loop
    if t !~ '^[12] ([01][0-9]|2[0-2]):[0-5][0-9]$' then raise exception 'Each slot needs a playing day (1 or 2) and a time before 23:00.'; end if;
  end loop;
  insert into slots (fixture_id, board, side, times)
  values (p_fixture, p_board, case when p_team = f.home_team then 'h' else 'a' end, p_times)
  on conflict (fixture_id, board, side) do update set times = excluded.times, updated_at = now();
end $$;

create or replace function report_result(p_fixture uuid, p_board int, p_outcome text, p_url text default null) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  me uuid := my_person_id();
  admin boolean;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  admin := is_host(f.season_id);
  if p_board < 0 or p_board > (case when f.round >= 100 then 5 else 3 end) then raise exception 'Pick a board.'; end if;
  if not admin and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if (select count(*) from lineups where fixture_id = p_fixture) <> 2 then raise exception 'Both lineups must be in first.'; end if;
  if exists (select 1 from lineups where fixture_id = p_fixture and boards[p_board + 1] is null) then
    raise exception 'There is no game on this board.';
  end if;
  if not admin and now() >= coalesce(results_close_at(p_fixture), 'infinity') then
    raise exception 'Results closed at 23:00 on the second playing day. Ask a host to record this result.';
  end if;
  if not (admin or is_captain(f.home_team) or is_captain(f.away_team)
          or exists (select 1 from lineups where fixture_id = p_fixture and boards[p_board + 1] = me)) then
    raise exception 'Only the two players, their captains or a host can record this result.';
  end if;
  if coalesce(p_outcome, '') = '' then
    delete from results where fixture_id = p_fixture and board = p_board;
  else
    insert into results (fixture_id, board, outcome, game_url, reported_by, source)
    values (p_fixture, p_board, p_outcome, nullif(p_url, ''), me, 'app')
    on conflict (fixture_id, board) do update
      set outcome = excluded.outcome, game_url = coalesce(excluded.game_url, results.game_url),
          reported_by = excluded.reported_by, reported_at = now(), source = 'app', note = null;
  end if;
end $$;

create or replace function add_playoff_match(p_season uuid, p_stage int, p_slot int, p_home uuid, p_away uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_host(p_season) then raise exception 'Only a host can add playoff matches.'; end if;
  if (select status from seasons where id = p_season) <> 'active' then raise exception 'Playoffs are played while the season is in progress.'; end if;
  if not league_finished(p_season) then
    raise exception 'Playoffs start after every league round is closed and both team-battle places are in for every team.';
  end if;
  if p_stage not between 0 and 50 or p_slot < 0 or p_home = p_away then raise exception 'Bad playoff match.'; end if;
  if exists (select 1 from fixtures where season_id = p_season and round = 100 + p_stage and slot = p_slot) then
    raise exception 'That playoff match already exists.';
  end if;
  insert into rounds (season_id, round) values (p_season, 100 + p_stage) on conflict do nothing;
  insert into fixtures (season_id, round, slot, home_team, away_team) values (p_season, 100 + p_stage, p_slot, p_home, p_away);
end $$;

create or replace function destiny_swap(p_fixture uuid, p_team uuid, p_a int, p_b int) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  s seasons;
  start_at timestamptz;
  admin boolean;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  if f.round < 100 then raise exception 'A Destiny Swap is for playoff matches only.'; end if;
  admin := is_host(f.season_id);
  select * into s from seasons where id = f.season_id;
  if not (admin or is_captain(p_team)) then raise exception 'Only the team captain or a host can use a Destiny Swap.'; end if;
  if p_team not in (f.home_team, f.away_team) then raise exception 'That team does not play this match.'; end if;
  if not admin and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if p_a = p_b or p_a not between 0 and 5 or p_b not between 0 and 5 then raise exception 'Pick two different boards.'; end if;
  if (select count(*) from destiny_swaps d join fixtures x on x.id = d.fixture_id
      where d.team_id = p_team and x.season_id = s.id) >= s.destiny_swaps then
    raise exception 'No Destiny Swaps left this season.';
  end if;
  if (select count(*) from lineups where fixture_id = p_fixture) <> 2 then raise exception 'Both lineups must be in and shown first.'; end if;
  select greatest(lineup_reveal_at(p_fixture), max(submitted_at)) into start_at from lineups where fixture_id = p_fixture;
  if not admin then
    if start_at is null or now() < start_at then raise exception 'The lineups are not shown yet.'; end if;
    if now() >= start_at + interval '2 hours' then raise exception 'The 2 hours for a Destiny Swap have passed.'; end if;
  end if;
  update lineups set boards[p_a + 1] = boards[p_b + 1], boards[p_b + 1] = boards[p_a + 1]
    where fixture_id = p_fixture and team_id = p_team;
  insert into destiny_swaps (fixture_id, team_id, board_a, board_b, created_by) values (p_fixture, p_team, p_a, p_b, my_person_id());
  delete from slots where fixture_id = p_fixture and board in (p_a, p_b)
    and side = case when p_team = f.home_team then 'h' else 'a' end;
end $$;

-- Players who left the team never play a tiebreak game.
create or replace function tiebreak_candidates(p_fixture uuid, p_team uuid, p_game int) returns uuid[]
language sql stable security definer set search_path = public as $$
  with f as (select * from fixtures where id = p_fixture),
  used as (select case when p_team = f.home_team then t.home_person else t.away_person end as pid
           from tiebreaks t, f where t.fixture_id = p_fixture and t.game < p_game),
  c as (select sp.person_id, league_games(f.season_id, sp.person_id) as g from season_players sp, f
        where sp.team_id = p_team and plays_in(f.season_id, p_team, sp.person_id, f.round)
          and sp.person_id not in (select pid from used where pid is not null))
  select coalesce(array_agg(person_id order by person_id), '{}') from c where g = (select min(g) from c);
$$;

create or replace function set_tiebreak_player(p_fixture uuid, p_team uuid, p_game int, p_person uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  admin boolean;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  admin := is_host(f.season_id);
  if not (admin or is_captain(p_team)) then raise exception 'Only the team captain or a host can pick the tiebreak player.'; end if;
  if p_team not in (f.home_team, f.away_team) then raise exception 'That team does not play this match.'; end if;
  if not admin and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if not tiebreak_open(p_fixture, p_game) then raise exception 'A tiebreak game is played only when a playoff match ends level and every earlier tiebreak game is drawn.'; end if;
  if p_person is null or not p_person = any (tiebreak_candidates(p_fixture, p_team, p_game)) then
    raise exception 'That player is not one of the players with the fewest league games left.';
  end if;
  if exists (select 1 from tiebreaks where fixture_id = p_fixture and game = p_game and outcome is not null) then
    raise exception 'This tiebreak game has a result already.';
  end if;
  insert into tiebreaks (fixture_id, game) values (p_fixture, p_game) on conflict do nothing;
  if p_team = f.home_team then update tiebreaks set home_person = p_person where fixture_id = p_fixture and game = p_game;
  else update tiebreaks set away_person = p_person where fixture_id = p_fixture and game = p_game; end if;
end $$;

create or replace function report_tiebreak(p_fixture uuid, p_game int, p_outcome text) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  t tiebreaks;
  c uuid[];
  admin boolean;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  admin := is_host(f.season_id);
  if not admin and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if not tiebreak_open(p_fixture, p_game) then raise exception 'A tiebreak game is played only when a playoff match ends level and every earlier tiebreak game is drawn.'; end if;
  if coalesce(p_outcome, '') not in ('', 'H', 'D', 'A') then raise exception 'Unknown result.'; end if;
  insert into tiebreaks (fixture_id, game) values (p_fixture, p_game) on conflict do nothing;
  select * into t from tiebreaks where fixture_id = p_fixture and game = p_game;
  if t.home_person is null then
    c := tiebreak_candidates(p_fixture, f.home_team, p_game);
    if cardinality(c) = 1 then t.home_person := c[1]; end if;
  end if;
  if t.away_person is null then
    c := tiebreak_candidates(p_fixture, f.away_team, p_game);
    if cardinality(c) = 1 then t.away_person := c[1]; end if;
  end if;
  update tiebreaks set home_person = t.home_person, away_person = t.away_person where fixture_id = p_fixture and game = p_game;
  if t.home_person is null or t.away_person is null then
    raise exception 'A captain must pick the tiebreak player first: two or more players share the fewest league games.';
  end if;
  if not (admin or is_captain(f.home_team) or is_captain(f.away_team) or my_person_id() in (t.home_person, t.away_person)) then
    raise exception 'Only the two players, their captains or a host can record this result.';
  end if;
  update tiebreaks set outcome = nullif(p_outcome, ''), reported_at = now() where fixture_id = p_fixture and game = p_game;
end $$;

-- ---- replace a player

-- A host of the season takes a player off the team from round p_from (as stored: mock < 0, league 0-99,
-- playoffs 100+) and, when p_lichess is given, adds the replacement with the same pot.
-- With no replacement yet, the player only leaves; call again later with the replacement.
-- Open lineups of round p_from and later get the replacement on the leaver's board.
-- Returns the replacement's person id, or null.
create or replace function replace_player(p_season uuid, p_out uuid, p_reason text, p_from int,
  p_name text default null, p_lichess text default null, p_email text default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  s seasons;
  sp season_players;
  rp replacements;
  li text := lower(trim(coalesce(p_lichess, '')));
  em text := nullif(lower(trim(coalesce(p_email, ''))), '');
  v_from int;
  pid uuid;
  bad record;
  l record;
  b int;
begin
  if not is_host(p_season) then raise exception 'Only a host of this season can replace a player.'; end if;
  select * into s from seasons where id = p_season;
  if not found then raise exception 'Season not found.'; end if;
  if s.status = 'completed' then raise exception 'This season is completed.'; end if;
  select * into sp from season_players where season_id = p_season and person_id = p_out;
  if not found then raise exception 'That player is not in this season.'; end if;
  if coalesce(p_reason, '') not in ('disqualified', 'withdrew') then raise exception 'Pick a reason: disqualified or withdrew.'; end if;
  select * into rp from replacements where season_id = p_season and out_person = p_out;
  if rp.in_person is not null then raise exception 'This player already has a replacement.'; end if;
  v_from := coalesce(sp.left_round, p_from);
  if v_from is null or v_from < -100 then raise exception 'Pick the first round the player misses.'; end if;
  if sp.left_round is null and exists (select 1 from rounds where season_id = p_season and round >= v_from and closed) then
    raise exception 'A round from that round on is closed. Pick the first round that is not closed.';
  end if;
  -- The leaver's games from that round on must not have results yet.
  select f.round, l2.boards into bad from lineups l2 join fixtures f on f.id = l2.fixture_id
    join results r on r.fixture_id = f.id and l2.boards[r.board + 1] = p_out
    where f.season_id = p_season and l2.team_id = sp.team_id and f.round >= v_from limit 1;
  if found then raise exception 'The player has a result in a round from that round on. Clear it first, or pick a later round.'; end if;

  if li <> '' then
    if li !~ '^[a-z0-9_-]{2,30}$' then raise exception 'Enter a valid Lichess ID for the replacement.'; end if;
    if trim(coalesce(p_name, '')) = '' then raise exception 'Enter the replacement''s name.'; end if;
    select id into pid from people where lichess = li;
    if pid is null then
      insert into people (name, lichess) values (trim(p_name), li) returning id into pid;
    end if;
    if exists (select 1 from season_players where season_id = p_season and person_id = pid) then
      raise exception 'The replacement already plays in this season.';
    end if;
    if em is not null then
      if exists (select 1 from person_contacts where email = em and person_id <> pid) then
        raise exception 'That email address belongs to another player.';
      end if;
      insert into person_contacts (person_id, email) values (pid, em)
        on conflict (person_id) do update set email = coalesce(person_contacts.email, excluded.email);
    end if;
  end if;

  update season_players set left_round = v_from, left_reason = p_reason where season_id = p_season and person_id = p_out;
  update teams set captain_id = null where id = sp.team_id and captain_id = p_out;

  if pid is not null then
    insert into season_players (season_id, person_id, team_id, pot, joined_round) values (p_season, pid, sp.team_id, sp.pot, v_from);
    for l in select l2.fixture_id, l2.boards, f.home_team from lineups l2 join fixtures f on f.id = l2.fixture_id
             where f.season_id = p_season and l2.team_id = sp.team_id and f.round >= v_from and p_out = any (l2.boards) loop
      b := array_position(l.boards, p_out) - 1;
      update lineups set boards[b + 1] = pid where fixture_id = l.fixture_id and team_id = sp.team_id;
      delete from slots where fixture_id = l.fixture_id and board = b
        and side = case when sp.team_id = l.home_team then 'h' else 'a' end;
    end loop;
  end if;

  insert into replacements (season_id, team_id, out_person, in_person, reason, from_round, created_by)
  values (p_season, sp.team_id, p_out, pid, p_reason, v_from, lower(auth.jwt() ->> 'email'))
  on conflict (season_id, out_person) do update set in_person = excluded.in_person, created_at = now(), created_by = excluded.created_by;
  return pid;
end $$;

revoke execute on function replace_player from public, anon;
grant execute on function replace_player to authenticated;
grant execute on function is_host, fixture_season, plays_in to anon, authenticated;

-- 006: the 3 permanent hosts are now called "organizers" (user decision, 11 Dec 2026).
-- Only the messages change. The column stays hosts.permanent; is_admin() is still "organizer".
create or replace function guard_hosts() returns trigger
language plpgsql set search_path = public as $$
declare
  app boolean := current_user in ('anon', 'authenticated');
begin
  if tg_op = 'INSERT' then
    if new.permanent and app then raise exception 'Only the database owner can add an organizer.'; end if;
    if new.season_id is null and app then raise exception 'Pick the season for this host. Only organizers work in every season.'; end if;
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if (old.permanent or new.permanent) and app then raise exception '% is an organizer. Only the database owner can change it.', old.email; end if;
    if new.season_id is null and app then raise exception 'Pick the season for this host. Only organizers work in every season.'; end if;
    return new;
  end if;
  if old.permanent then raise exception '% is an organizer and cannot be removed.', old.email; end if;
  if old.season_id is null and (select count(*) from hosts where season_id is null) <= 1 then
    raise exception 'Keep at least one organizer.';
  end if;
  return old;
end $$;

-- A player who left the team cannot be its captain (Test Season 3 finding, 11 Dec 2026).
create or replace function guard_captain() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.captain_id is not null and not exists (
       select 1 from season_players where team_id = new.id and person_id = new.captain_id and left_round is null) then
    raise exception 'The captain must be a player on the team. A player who left cannot be captain.';
  end if;
  return new;
end $$;

-- A replacement added after the leaver left plays from the first round that is not closed; closed rounds stay as played.
create or replace function replace_player(p_season uuid, p_out uuid, p_reason text, p_from int,
  p_name text default null, p_lichess text default null, p_email text default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  s seasons;
  sp season_players;
  rp replacements;
  li text := lower(trim(coalesce(p_lichess, '')));
  em text := nullif(lower(trim(coalesce(p_email, ''))), '');
  v_from int;
  v_join int;
  pid uuid;
  bad record;
  l record;
  b int;
begin
  if not is_host(p_season) then raise exception 'Only a host of this season can replace a player.'; end if;
  select * into s from seasons where id = p_season;
  if not found then raise exception 'Season not found.'; end if;
  if s.status = 'completed' then raise exception 'This season is completed.'; end if;
  select * into sp from season_players where season_id = p_season and person_id = p_out;
  if not found then raise exception 'That player is not in this season.'; end if;
  if coalesce(p_reason, '') not in ('disqualified', 'withdrew') then raise exception 'Pick a reason: disqualified or withdrew.'; end if;
  select * into rp from replacements where season_id = p_season and out_person = p_out;
  if rp.in_person is not null then raise exception 'This player already has a replacement.'; end if;
  v_from := coalesce(sp.left_round, p_from);
  if v_from is null or v_from < -100 then raise exception 'Pick the first round the player misses.'; end if;
  if sp.left_round is null and exists (select 1 from rounds where season_id = p_season and round >= v_from and closed) then
    raise exception 'A round from that round on is closed. Pick the first round that is not closed.';
  end if;
  -- A replacement added after the leaver left plays from the first round that is not closed.
  v_join := coalesce((select min(round) from rounds where season_id = p_season and round >= v_from and not closed),
                     (select max(round) + 1 from rounds where season_id = p_season and round >= v_from), v_from);
  -- The leaver's games from that round on must not have results yet.
  select f.round, l2.boards into bad from lineups l2 join fixtures f on f.id = l2.fixture_id
    join results r on r.fixture_id = f.id and l2.boards[r.board + 1] = p_out
    where f.season_id = p_season and l2.team_id = sp.team_id and f.round >= v_from limit 1;
  if found then raise exception 'The player has a result in a round from that round on. Clear it first, or pick a later round.'; end if;

  if li <> '' then
    if li !~ '^[a-z0-9_-]{2,30}$' then raise exception 'Enter a valid Lichess ID for the replacement.'; end if;
    if trim(coalesce(p_name, '')) = '' then raise exception 'Enter the replacement''s name.'; end if;
    select id into pid from people where lichess = li;
    if pid is null then
      insert into people (name, lichess) values (trim(p_name), li) returning id into pid;
    end if;
    if exists (select 1 from season_players where season_id = p_season and person_id = pid) then
      raise exception 'The replacement already plays in this season.';
    end if;
    if em is not null then
      if exists (select 1 from person_contacts where email = em and person_id <> pid) then
        raise exception 'That email address belongs to another player.';
      end if;
      insert into person_contacts (person_id, email) values (pid, em)
        on conflict (person_id) do update set email = coalesce(person_contacts.email, excluded.email);
    end if;
  end if;

  update season_players set left_round = v_from, left_reason = p_reason where season_id = p_season and person_id = p_out;
  update teams set captain_id = null where id = sp.team_id and captain_id = p_out;

  if pid is not null then
    insert into season_players (season_id, person_id, team_id, pot, joined_round) values (p_season, pid, sp.team_id, sp.pot, v_join);
    for l in select l2.fixture_id, l2.boards, f.home_team from lineups l2 join fixtures f on f.id = l2.fixture_id
             where f.season_id = p_season and l2.team_id = sp.team_id and f.round >= v_join and p_out = any (l2.boards) loop
      b := array_position(l.boards, p_out) - 1;
      update lineups set boards[b + 1] = pid where fixture_id = l.fixture_id and team_id = sp.team_id;
      delete from slots where fixture_id = l.fixture_id and board = b
        and side = case when sp.team_id = l.home_team then 'h' else 'a' end;
    end loop;
  end if;

  insert into replacements (season_id, team_id, out_person, in_person, reason, from_round, created_by)
  values (p_season, sp.team_id, p_out, pid, p_reason, v_from, lower(auth.jwt() ->> 'email'))
  on conflict (season_id, out_person) do update set in_person = excluded.in_person, created_at = now(), created_by = excluded.created_by;
  return pid;
end $$;

-- 007: minimum games per board for every player in the league phase (user rule, 11 Dec 2026).
-- Set when the season is created; fixed once the season starts. 0 = no minimum.
-- A replacement takes over the boards that the player he replaced already played (js/rules.js coverage);
-- lineups and results stay recorded against each player separately.
alter table seasons add column if not exists board_min int not null default 1 check (board_min between 0 and 9);

create or replace function guard_board_min() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.board_min is distinct from old.board_min and old.status <> 'setup' then
    raise exception 'The minimum games per board is fixed once the season starts.';
  end if;
  return new;
end $$;
drop trigger if exists guard_board_min on seasons;
create trigger guard_board_min before update of board_min on seasons for each row execute function guard_board_min();

-- 008: number of teams, players per team and league legs are season settings (user decisions, 12 Dec 2026).
--   * seasons.n_teams    number of teams, even, 4 to 30. null = count the roster (older seasons).
--   * seasons.team_size  players per team, even, 6 to 12. Half come from pots A/B, half from C/D. Default 6.
--   * seasons.legs       1 = single round robin, 2 = double round robin (leg 2 repeats leg 1 with home and away swapped).
--   All three change only while the season is in setup (trigger guard_season_shape, like guard_board_min).
--   * League matches stay on 4 boards. Playoff matches have one board per player (team_size boards);
--     seasons.playoff_board_points has exactly team_size values.
--   * League matches per team: M = legs x (teams - 1). start_season() refuses a board minimum above floor(M / team_size).
-- Safe to run more than once.

-- ---- season settings

alter table seasons add column if not exists n_teams int;
alter table seasons add column if not exists team_size int not null default 6;
alter table seasons add column if not exists legs int not null default 1;
alter table seasons drop constraint if exists seasons_n_teams_check;
alter table seasons add constraint seasons_n_teams_check check (n_teams is null or (n_teams between 4 and 30 and n_teams % 2 = 0));
alter table seasons drop constraint if exists seasons_team_size_check;
alter table seasons add constraint seasons_team_size_check check (team_size between 6 and 12 and team_size % 2 = 0);
alter table seasons drop constraint if exists seasons_legs_check;
alter table seasons add constraint seasons_legs_check check (legs in (1, 2));

-- Playoff board points: 4,3.5,3,2.5,2,2 for 6 players, then 1.5,1.5,1,1,0.5,0.5 for larger teams.
create or replace function default_playoff_points(p_size int) returns numeric[]
language sql immutable set search_path = public as $$
  select (array[4, 3.5, 3, 2.5, 2, 2, 1.5, 1.5, 1, 1, 0.5, 0.5]::numeric[])[1:p_size];
$$;

alter table seasons drop constraint if exists seasons_playoff_check;
alter table seasons add constraint seasons_playoff_check check (
  playoff_format in ('none', 'knockout', 'stepladder', 'page')
  and destiny_swaps between 0 and 5
  and cardinality(playoff_board_points) = team_size
  and case playoff_format when 'none' then true when 'knockout' then playoff_teams in (2, 4, 8)
       when 'stepladder' then playoff_teams between 2 and 8 else playoff_teams = 4 end);

-- A new season with a larger team and no board points of its own gets the default points for that size.
-- Changing team_size without changing the points does the same. Explicit points of the wrong length fail the check.
create or replace function seasons_playoff_points() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if new.team_size <> 6 and new.playoff_board_points = '{4,3.5,3,2.5,2,2}'::numeric[] then
      new.playoff_board_points := default_playoff_points(new.team_size);
    end if;
  elsif new.team_size is distinct from old.team_size and new.playoff_board_points is not distinct from old.playoff_board_points then
    new.playoff_board_points := default_playoff_points(new.team_size);
  end if;
  return new;
end $$;
drop trigger if exists seasons_playoff_points on seasons;
create trigger seasons_playoff_points before insert or update on seasons for each row execute function seasons_playoff_points();

create or replace function guard_season_shape() returns trigger
language plpgsql set search_path = public as $$
begin
  if old.status <> 'setup' and (new.n_teams is distinct from old.n_teams
      or new.team_size is distinct from old.team_size or new.legs is distinct from old.legs) then
    raise exception 'The number of teams, the players per team and the league legs are fixed once the season starts.';
  end if;
  return new;
end $$;
drop trigger if exists guard_season_shape on seasons;
create trigger guard_season_shape before update of n_teams, team_size, legs on seasons for each row execute function guard_season_shape();

-- ---- boards: league lineups have 4 boards, playoff lineups team_size boards (6 to 12)

alter table lineups drop constraint if exists lineups_boards_check;
alter table lineups add constraint lineups_boards_check check (cardinality(boards) between 4 and 12);
alter table slots drop constraint if exists slots_board_check;
alter table slots add constraint slots_board_check check (board between 0 and 11);
alter table results drop constraint if exists results_board_check;
alter table results add constraint results_board_check check (board between 0 and 11);
alter table destiny_swaps drop constraint if exists destiny_swaps_board_a_check;
alter table destiny_swaps add constraint destiny_swaps_board_a_check check (board_a between 0 and 11);
alter table destiny_swaps drop constraint if exists destiny_swaps_board_b_check;
alter table destiny_swaps add constraint destiny_swaps_board_b_check check (board_b between 0 and 11);

-- ---- roster check, shared by import_roster() and start_season()

-- Returns the first problem of the season's roster, or null. Number of teams must equal n_teams when it is set;
-- each team has exactly team_size players, half from pots A/B.
create or replace function roster_error(p_season uuid) returns text
language plpgsql stable security definer set search_path = public as $$
declare
  s seasons;
  n int;
begin
  select * into s from seasons where id = p_season;
  select count(*) into n from teams where season_id = p_season;
  if n < 4 or n % 2 = 1 then return 'You need an even number of teams (4 or more).'; end if;
  if s.n_teams is not null and n <> s.n_teams then
    return format('This season has %s teams, but the roster has %s.', s.n_teams, n);
  end if;
  if exists (select 1 from teams t where t.season_id = p_season and (
      (select count(*) from season_players sp where sp.team_id = t.id) <> s.team_size or
      (select count(*) from season_players sp where sp.team_id = t.id and sp.pot in ('A', 'B')) <> s.team_size / 2)) then
    return format('Each team needs exactly %s players: %s A/B and %s C/D.', s.team_size, s.team_size / 2, s.team_size / 2);
  end if;
  return null;
end $$;

create or replace function import_roster(p_season uuid, p_rows jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare
  r record;
  pid uuid;
  tid uuid;
  e text;
begin
  if not is_host(p_season) then raise exception 'Only hosts can import a roster.'; end if;
  if (select status from seasons where id = p_season) <> 'setup' then
    raise exception 'The roster can only be replaced while the season is in setup.';
  end if;
  delete from replacements where season_id = p_season;
  delete from rounds where season_id = p_season;
  delete from fixtures where season_id = p_season;
  delete from teams where season_id = p_season;
  for r in select * from jsonb_to_recordset(p_rows)
           as x(team text, name text, lichess text, pot text, email text, captain boolean, telegram text) loop
    insert into people (name, lichess) values (trim(r.name), lower(trim(r.lichess)))
      on conflict (lichess) do update set name = excluded.name
      returning id into pid;
    if coalesce(trim(r.email), '') <> '' or coalesce(trim(r.telegram), '') <> '' then
      insert into person_contacts (person_id, email, telegram)
        values (pid, nullif(lower(trim(r.email)), ''), nullif(ltrim(trim(r.telegram), '@'), ''))
        on conflict (person_id) do update
          set email = coalesce(excluded.email, person_contacts.email),
              telegram = coalesce(excluded.telegram, person_contacts.telegram);
    end if;
    insert into teams (season_id, name) values (p_season, trim(r.team)) on conflict (season_id, name) do nothing;
    select id into tid from teams where season_id = p_season and name = trim(r.team);
    insert into season_players (season_id, person_id, team_id, pot) values (p_season, pid, tid, upper(r.pot));
    if coalesce(r.captain, false) then update teams set captain_id = pid where id = tid; end if;
  end loop;
  e := roster_error(p_season);
  if e is not null then raise exception '%', e; end if;
end $$;

-- ---- start_season: the roster fits the season, and the board minimum is possible

create or replace function start_season(p_season uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  s seasons;
  n int;
  m int;
  e text;
begin
  if not is_host(p_season) then raise exception 'Only a host of this season can start it.'; end if;
  select * into s from seasons where id = p_season;
  if s.status <> 'setup' then raise exception 'Only a season in setup can be started.'; end if;
  if not exists (select 1 from fixtures where season_id = p_season and round between 0 and 99) then raise exception 'Generate the fixtures first.'; end if;
  if exists (select 1 from rounds where season_id = p_season and round between 0 and 99 and (day1 is null or day2 is null)) then
    raise exception 'Set both playing days of every round first.';
  end if;
  e := roster_error(p_season);
  if e is not null then raise exception '%', e; end if;
  select count(*) into n from teams where season_id = p_season;
  m := s.legs * (n - 1);   -- league matches per team
  if s.board_min * s.team_size > m then
    raise exception 'A minimum of % games per board is not possible: each team plays % league matches with % players. The highest possible minimum is %.',
      s.board_min, m, s.team_size, m / s.team_size;
  end if;
  perform set_config('spl.starting', 'on', true);
  update seasons set status = 'completed' where status = 'active' and id <> p_season;
  update seasons set status = 'active' where id = p_season;
  perform set_config('spl.starting', '', true);
  update rounds set closed = true where season_id = p_season and round < 0;   -- mock rounds end when the league starts
end $$;

-- ---- Joker deadline: second-last league round, M = legs x (teams - 1) rounds

create or replace function lineup_sequence_error(p_team uuid) returns text
language plpgsql stable security definer set search_path = public as $$
declare
  s seasons;
  m int;
  rec record;
  ab int;
  jk int := 0;
  cd int := 0;
  credit int := 0;
  forced boolean := false;
begin
  select se.* into s from seasons se join teams t on t.season_id = se.id where t.id = p_team;
  select s.legs * (count(*) - 1) into m from teams where season_id = s.id;
  for rec in select f.round, l.boards from lineups l join fixtures f on f.id = l.fixture_id
             where l.team_id = p_team and f.round between 0 and 99 order by f.round loop
    select count(*) into ab from season_players
      where season_id = s.id and pot in ('A', 'B') and person_id = any (rec.boards);
    if forced then
      if ab <> 1 then
        return format('Round %s: the Joker was used in the previous match, so this lineup must be 1 A/B + 3 C/D.', rec.round + 1);
      end if;
      forced := false;
    elsif ab = 2 then
      null;
    elsif ab = 1 then
      if cd >= s.cd_swaps then return format('Round %s: the 3 C/D option is used up, so field 2 A/B players.', rec.round + 1); end if;
      cd := cd + 1;
      credit := credit + 1;
    elsif ab = 3 then
      if credit > 0 then
        credit := credit - 1;
      else
        if jk >= s.jokers then return format('Round %s: no Joker left, so at most 2 A/B players.', rec.round + 1); end if;
        if rec.round > m - 2 then
          return format('Round %s: the Joker must be used by round %s (second-last).', rec.round + 1, m - 1);
        end if;
        jk := jk + 1;
        forced := true;
      end if;
    else
      return format('Round %s: a lineup needs 2 A/B + 2 C/D players, unless the Joker or the 3 C/D option applies.', rec.round + 1);
    end if;
  end loop;
  return null;
end $$;

-- ---- playoff matches: one board per player (team_size)

create or replace function submit_lineup(p_fixture uuid, p_team uuid, p_boards uuid[]) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  admin boolean;
  mock boolean;
  po boolean;
  nb int;
  err text;
  pl uuid;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  admin := is_host(f.season_id);
  mock := f.round < 0;
  po := f.round >= 100;
  nb := case when po then (select team_size from seasons where id = f.season_id) else 4 end;
  if p_team not in (f.home_team, f.away_team) then raise exception 'That team does not play this match.'; end if;
  if not (admin or is_captain(p_team)) then raise exception 'Only the team captain or a host can submit this lineup.'; end if;
  if not admin and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if cardinality(p_boards) <> nb then raise exception 'Pick a player for all % boards.', nb; end if;
  if mock then
    if (select count(y) from unnest(p_boards) y) = 0 then raise exception 'Pick at least one player.'; end if;
  elsif array_position(p_boards, null) is not null then
    raise exception 'Pick a player for all % boards.', nb;
  end if;
  if (select count(distinct y) from unnest(p_boards) y) <> (select count(y) from unnest(p_boards) y) then
    raise exception 'The same player is on two boards.';
  end if;
  foreach pl in array p_boards loop
    continue when pl is null;
    if not exists (select 1 from season_players sp where sp.season_id = f.season_id and sp.person_id = pl and sp.team_id = p_team) then
      raise exception 'A player on this lineup is not on the team.';
    end if;
    if not plays_in(f.season_id, p_team, pl, f.round) then
      raise exception '% does not play for the team in this round (left the team, or a replacement from a later round).',
        (select name from people where id = pl);
    end if;
  end loop;
  -- After the deadline a captain may still send a missing lineup, but not change one: that is a substitution
  -- (league) or a Destiny Swap (playoffs).
  if not admin and lineup_revealed(p_fixture)
     and exists (select 1 from lineups where fixture_id = p_fixture and team_id = p_team) then
    raise exception 'The lineup deadline has passed. Use a % instead.', case when po then 'Destiny Swap' else 'substitution' end;
  end if;
  insert into lineups (fixture_id, team_id, boards, submitted_by, late)
  values (p_fixture, p_team, p_boards, my_person_id(), lineup_revealed(p_fixture) and not mock and not po)
  on conflict (fixture_id, team_id) do update
    set boards = excluded.boards, submitted_at = now(), submitted_by = excluded.submitted_by;
  if not admin and not mock and not po then
    err := lineup_sequence_error(p_team);
    if err is not null then raise exception '%', err; end if;
  end if;
end $$;

create or replace function make_substitution(p_fixture uuid, p_team uuid, p_board int, p_in uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  s seasons;
  l lineups;
  mock boolean;
  admin boolean;
  v_out uuid;
  pot_out char(1);
  pot_in char(1);
  ab int;
  err text;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  select * into s from seasons where id = f.season_id;
  if f.round >= 100 then raise exception 'All % players play in a playoff match. Use a Destiny Swap to change boards.', s.team_size; end if;
  mock := f.round < 0;
  admin := is_host(f.season_id);
  if not (admin or is_captain(p_team)) then raise exception 'Only the team captain or a host can substitute.'; end if;
  if not admin and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if not admin and not lineup_revealed(p_fixture) then raise exception 'Before the deadline, change the lineup itself. Substitutions start at 23:30 on the deadline day.'; end if;
  if not exists (select 1 from lineups where fixture_id = p_fixture and team_id = p_team) then raise exception 'There is no lineup to change.'; end if;
  if p_board not between 0 and 3 then raise exception 'Pick a board.'; end if;
  select * into l from lineups where fixture_id = p_fixture and team_id = p_team;
  if not mock and (select count(*) from substitutions x join fixtures fx on fx.id = x.fixture_id
                   where x.team_id = p_team and fx.round between 0 and 99) >= s.subs then
    raise exception 'No substitutions left in the league phase.';
  end if;
  select pot into pot_in from season_players where season_id = f.season_id and person_id = p_in and team_id = p_team;
  if pot_in is null then raise exception 'The replacement is not on the team.'; end if;
  if not plays_in(f.season_id, p_team, p_in, f.round) then raise exception 'That player does not play for the team in this round.'; end if;
  if p_in = any (l.boards) then raise exception 'That player is already in the lineup.'; end if;
  v_out := l.boards[p_board + 1];
  if not mock then
    select pot into pot_out from season_players where season_id = f.season_id and person_id = v_out;
    if (pot_out in ('A', 'B')) <> (pot_in in ('A', 'B')) then
      select count(*) into ab from season_players
        where season_id = f.season_id and pot in ('A', 'B')
          and person_id = any (array_replace(l.boards, v_out, p_in));
      if ab <> 3 then raise exception 'A substitute must come from the same pool group (A/B or C/D) unless the Joker or an earned 3 A/B option is used.'; end if;
    end if;
  end if;
  update lineups set boards[p_board + 1] = p_in where fixture_id = p_fixture and team_id = p_team;
  if not admin and not mock then
    err := lineup_sequence_error(p_team);
    if err is not null then raise exception '%', err; end if;
  end if;
  insert into substitutions (fixture_id, team_id, board, out_person, in_person, created_by)
  values (p_fixture, p_team, p_board, v_out, p_in, my_person_id());
  delete from slots where fixture_id = p_fixture and board = p_board
    and side = case when p_team = f.home_team then 'h' else 'a' end;
end $$;

create or replace function report_result(p_fixture uuid, p_board int, p_outcome text, p_url text default null) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  me uuid := my_person_id();
  admin boolean;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  admin := is_host(f.season_id);
  if p_board < 0 or p_board > (case when f.round >= 100 then (select team_size from seasons where id = f.season_id) - 1 else 3 end) then
    raise exception 'Pick a board.';
  end if;
  if not admin and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if (select count(*) from lineups where fixture_id = p_fixture) <> 2 then raise exception 'Both lineups must be in first.'; end if;
  if exists (select 1 from lineups where fixture_id = p_fixture and boards[p_board + 1] is null) then
    raise exception 'There is no game on this board.';
  end if;
  if not admin and now() >= coalesce(results_close_at(p_fixture), 'infinity') then
    raise exception 'Results closed at 23:00 on the second playing day. Ask a host to record this result.';
  end if;
  if not (admin or is_captain(f.home_team) or is_captain(f.away_team)
          or exists (select 1 from lineups where fixture_id = p_fixture and boards[p_board + 1] = me)) then
    raise exception 'Only the two players, their captains or a host can record this result.';
  end if;
  if coalesce(p_outcome, '') = '' then
    delete from results where fixture_id = p_fixture and board = p_board;
  else
    insert into results (fixture_id, board, outcome, game_url, reported_by, source)
    values (p_fixture, p_board, p_outcome, nullif(p_url, ''), me, 'app')
    on conflict (fixture_id, board) do update
      set outcome = excluded.outcome, game_url = coalesce(excluded.game_url, results.game_url),
          reported_by = excluded.reported_by, reported_at = now(), source = 'app', note = null;
  end if;
end $$;

create or replace function destiny_swap(p_fixture uuid, p_team uuid, p_a int, p_b int) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  s seasons;
  start_at timestamptz;
  admin boolean;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  if f.round < 100 then raise exception 'A Destiny Swap is for playoff matches only.'; end if;
  admin := is_host(f.season_id);
  select * into s from seasons where id = f.season_id;
  if not (admin or is_captain(p_team)) then raise exception 'Only the team captain or a host can use a Destiny Swap.'; end if;
  if p_team not in (f.home_team, f.away_team) then raise exception 'That team does not play this match.'; end if;
  if not admin and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if p_a = p_b or p_a not between 0 and s.team_size - 1 or p_b not between 0 and s.team_size - 1 then raise exception 'Pick two different boards.'; end if;
  if (select count(*) from destiny_swaps d join fixtures x on x.id = d.fixture_id
      where d.team_id = p_team and x.season_id = s.id) >= s.destiny_swaps then
    raise exception 'No Destiny Swaps left this season.';
  end if;
  if (select count(*) from lineups where fixture_id = p_fixture) <> 2 then raise exception 'Both lineups must be in and shown first.'; end if;
  select greatest(lineup_reveal_at(p_fixture), max(submitted_at)) into start_at from lineups where fixture_id = p_fixture;
  if not admin then
    if start_at is null or now() < start_at then raise exception 'The lineups are not shown yet.'; end if;
    if now() >= start_at + interval '2 hours' then raise exception 'The 2 hours for a Destiny Swap have passed.'; end if;
  end if;
  update lineups set boards[p_a + 1] = boards[p_b + 1], boards[p_b + 1] = boards[p_a + 1]
    where fixture_id = p_fixture and team_id = p_team;
  insert into destiny_swaps (fixture_id, team_id, board_a, board_b, created_by) values (p_fixture, p_team, p_a, p_b, my_person_id());
  delete from slots where fixture_id = p_fixture and board in (p_a, p_b)
    and side = case when p_team = f.home_team then 'h' else 'a' end;
end $$;

-- A tiebreak game may be played: all team_size results in, board points level, all earlier tiebreak games drawn.
create or replace function tiebreak_open(p_fixture uuid, p_game int) returns boolean
language sql stable security definer set search_path = public as $$
  select (select round >= 100 from fixtures where id = p_fixture)
     and (playoff_score(p_fixture))[3] = (select s.team_size from fixtures f join seasons s on s.id = f.season_id where f.id = p_fixture)
     and (playoff_score(p_fixture))[1] = (playoff_score(p_fixture))[2]
     and (select count(*) from tiebreaks where fixture_id = p_fixture and game < p_game and outcome = 'D') = p_game;
$$;

-- Tiebreak games: a team can field up to team_size players in a tiebreak, so allow up to 12 games.
alter table tiebreaks drop constraint if exists tiebreaks_game_check;
alter table tiebreaks add constraint tiebreaks_game_check check (game between 0 and 11);

-- 009: odd number of teams, 4-player teams and league boards are season settings (user decisions, 12 Dec 2026).
--   * seasons.n_teams     any whole number 4 to 30 (008: even only). With an odd number of teams one team rests (a bye)
--                         in each round: it has no fixture row, scores nothing and sends no lineup. Rounds per leg: n for
--                         odd n, n - 1 for even n. League matches per team stay legs x (n - 1).
--   * seasons.team_size   even, 4 to 12 (008: 6 to 12). With 4 players the Joker, the 3 C/D option and substitutions are off:
--                         every league lineup is 2 A/B + 2 C/D. Replacements still work. Playoffs use 4 boards.
--   * seasons.league_boards  boards in a league match: 4 (default), or team_size - 2 when team_size is 8 or more (6, 8, 10).
--                         seasons.board_points has exactly league_boards values. Fixed once the season starts, like team_size.
--   * Lineup split with B = league_boards and h = B / 2: normal h A/B + h C/D; Joker (h+1) + (h-1), forcing (h-1) + (h+1) in the
--     next match; 3 C/D option (h-1) + (h+1) by choice, earning one (h+1) + (h-1) lineup later. Substitutions may cross the
--     pool groups when the lineup becomes h+1 A/B (Joker or earned lineup). For B = 4 this is the rule of 008.
--   * Default points. League: board k = B - 0.5 (k - 1). Playoffs: board k = team size - 0.5 (k - 1) for every size (6 players 6..3.5);
--     8 or more players n - 0.5 (k - 1). Changing team_size or league_boards in setup resets the points that were not changed.
-- Safe to run more than once.

-- ---- season settings

alter table seasons add column if not exists league_boards int not null default 4;
alter table seasons drop constraint if exists seasons_n_teams_check;
alter table seasons add constraint seasons_n_teams_check check (n_teams is null or n_teams between 4 and 30);
alter table seasons drop constraint if exists seasons_team_size_check;
alter table seasons add constraint seasons_team_size_check check (team_size between 4 and 12 and team_size % 2 = 0);
alter table seasons drop constraint if exists seasons_board_points_check;
alter table seasons drop constraint if exists seasons_league_boards_check;
alter table seasons add constraint seasons_league_boards_check check (
  (league_boards = 4 or (team_size >= 8 and league_boards = team_size - 2))
  and cardinality(board_points) = league_boards);

create or replace function default_league_points(p_boards int) returns numeric[]
language sql immutable set search_path = public as $$
  select array_agg((p_boards - 0.5 * (k - 1))::numeric order by k) from generate_series(1, p_boards) k;
$$;

create or replace function default_playoff_points(p_size int) returns numeric[]
language sql immutable set search_path = public as $$
  select default_league_points(p_size);
$$;

-- Rule of 12 Dec 2026: every team size uses board k = size - 0.5 (k - 1); 6 players = 6, 5.5, 5, 4.5, 4, 3.5.
alter table seasons alter column playoff_board_points set default '{6,5.5,5,4.5,4,3.5}';

-- New season: a team size or league boards other than the defaults, with the default points of the old size, gets the
-- default points of the new one. Setup change: the same for points that the update did not change. A team size that no longer
-- fits the league boards sets the league boards back to 4. Explicit points of the wrong length fail the checks.
create or replace function seasons_playoff_points() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if new.team_size <> 6 and new.playoff_board_points = '{6,5.5,5,4.5,4,3.5}'::numeric[] then
      new.playoff_board_points := default_playoff_points(new.team_size);
    end if;
    if new.league_boards <> 4 and new.board_points = '{4,3.5,3,2.5}'::numeric[] then
      new.board_points := default_league_points(new.league_boards);
    end if;
  else
    if new.team_size is distinct from old.team_size then
      if new.league_boards is not distinct from old.league_boards and new.league_boards <> 4
         and not (new.team_size >= 8 and new.league_boards = new.team_size - 2) then
        new.league_boards := 4;
      end if;
      if new.playoff_board_points is not distinct from old.playoff_board_points then
        new.playoff_board_points := default_playoff_points(new.team_size);
      end if;
    end if;
    if new.league_boards is distinct from old.league_boards and new.board_points is not distinct from old.board_points then
      new.board_points := default_league_points(new.league_boards);
    end if;
  end if;
  return new;
end $$;
drop trigger if exists seasons_playoff_points on seasons;
create trigger seasons_playoff_points before insert or update on seasons for each row execute function seasons_playoff_points();

create or replace function guard_season_shape() returns trigger
language plpgsql set search_path = public as $$
begin
  if old.status <> 'setup' and (new.n_teams is distinct from old.n_teams
      or new.team_size is distinct from old.team_size or new.legs is distinct from old.legs
      or new.league_boards is distinct from old.league_boards) then
    raise exception 'The number of teams, the players per team, the league boards and the league legs are fixed once the season starts.';
  end if;
  return new;
end $$;
drop trigger if exists guard_season_shape on seasons;
create trigger guard_season_shape before update of n_teams, team_size, legs, league_boards on seasons for each row execute function guard_season_shape();

-- ---- boards: league lineups have league_boards boards (4 to 10), playoff lineups team_size boards (4 to 12)

alter table lineups drop constraint if exists lineups_boards_check;
alter table lineups add constraint lineups_boards_check check (cardinality(boards) between 4 and 12);
alter table substitutions drop constraint if exists substitutions_board_check;
alter table substitutions add constraint substitutions_board_check check (board between 0 and 9);

-- ---- roster check: any number of teams from 4

create or replace function roster_error(p_season uuid) returns text
language plpgsql stable security definer set search_path = public as $$
declare
  s seasons;
  n int;
begin
  select * into s from seasons where id = p_season;
  select count(*) into n from teams where season_id = p_season;
  if n < 4 then return 'You need at least 4 teams.'; end if;
  if s.n_teams is not null and n <> s.n_teams then
    return format('This season has %s teams, but the roster has %s.', s.n_teams, n);
  end if;
  if exists (select 1 from teams t where t.season_id = p_season and (
      (select count(*) from season_players sp where sp.team_id = t.id) <> s.team_size or
      (select count(*) from season_players sp where sp.team_id = t.id and sp.pot in ('A', 'B')) <> s.team_size / 2)) then
    return format('Each team needs exactly %s players: %s A/B and %s C/D.', s.team_size, s.team_size / 2, s.team_size / 2);
  end if;
  return null;
end $$;

-- ---- lineup sequence: h = league_boards / 2; byes carry what is owed; no Joker or 3 C/D option with 4 players

create or replace function lineup_sequence_error(p_team uuid) returns text
language plpgsql stable security definer set search_path = public as $$
declare
  s seasons;
  n int;
  m int;
  h int;
  ord int;
  rec record;
  ab int;
  jk int := 0;
  cd int := 0;
  credit int := 0;
  forced boolean := false;
begin
  select se.* into s from seasons se join teams t on t.season_id = se.id where t.id = p_team;
  select count(*) into n from teams where season_id = s.id;
  m := s.legs * (n - 1);           -- league matches per team
  h := s.league_boards / 2;
  for rec in select f.round, l.boards from lineups l join fixtures f on f.id = l.fixture_id
             where l.team_id = p_team and f.round between 0 and 99 order by f.round loop
    select count(*) into ab from season_players
      where season_id = s.id and pot in ('A', 'B') and person_id = any (rec.boards);
    if s.team_size = 4 then
      if ab <> h then
        return format('Round %s: a 4-player team fields all 4 players: 2 A/B + 2 C/D. This season has no Joker and no 3 C/D option.', rec.round + 1);
      end if;
      continue;
    end if;
    -- 0-based number of this match among the team's league matches (a round with a bye is not a match)
    select count(*) into ord from fixtures x
      where x.season_id = s.id and x.round between 0 and rec.round - 1 and p_team in (x.home_team, x.away_team);
    if forced then
      if ab <> h - 1 then
        return format('Round %s: the Joker was used in the previous match, so this lineup must be %s A/B + %s C/D.', rec.round + 1, h - 1, h + 1);
      end if;
      forced := false;
    elsif ab = h then
      null;
    elsif ab = h - 1 then
      if cd >= s.cd_swaps then return format('Round %s: the 3 C/D option is used up, so field %s A/B players.', rec.round + 1, h); end if;
      cd := cd + 1;
      credit := credit + 1;
    elsif ab = h + 1 then
      if credit > 0 then
        credit := credit - 1;
      else
        if jk >= s.jokers then return format('Round %s: no Joker left, so at most %s A/B players.', rec.round + 1, h); end if;
        if ord > m - 2 then
          if n % 2 = 0 then
            return format('Round %s: the Joker must be used by round %s (second-last).', rec.round + 1, m - 1);
          end if;
          return format('Round %s: the Joker must be used by match %s of %s (the team''s second-last match).', rec.round + 1, m - 1, m);
        end if;
        jk := jk + 1;
        forced := true;
      end if;
    else
      return format('Round %s: a lineup needs %s A/B + %s C/D players, unless the Joker or the 3 C/D option applies.', rec.round + 1, h, h);
    end if;
  end loop;
  return null;
end $$;

-- ---- league lineups: league_boards boards. Playoff lineups: team_size boards.

create or replace function submit_lineup(p_fixture uuid, p_team uuid, p_boards uuid[]) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  admin boolean;
  mock boolean;
  po boolean;
  nb int;
  err text;
  pl uuid;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  admin := is_host(f.season_id);
  mock := f.round < 0;
  po := f.round >= 100;
  nb := case when po then (select team_size from seasons where id = f.season_id)
             else (select league_boards from seasons where id = f.season_id) end;
  if p_team not in (f.home_team, f.away_team) then raise exception 'That team does not play this match.'; end if;
  if not (admin or is_captain(p_team)) then raise exception 'Only the team captain or a host can submit this lineup.'; end if;
  if not admin and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if cardinality(p_boards) <> nb then raise exception 'Pick a player for all % boards.', nb; end if;
  if mock then
    if (select count(y) from unnest(p_boards) y) = 0 then raise exception 'Pick at least one player.'; end if;
  elsif array_position(p_boards, null) is not null then
    raise exception 'Pick a player for all % boards.', nb;
  end if;
  if (select count(distinct y) from unnest(p_boards) y) <> (select count(y) from unnest(p_boards) y) then
    raise exception 'The same player is on two boards.';
  end if;
  foreach pl in array p_boards loop
    continue when pl is null;
    if not exists (select 1 from season_players sp where sp.season_id = f.season_id and sp.person_id = pl and sp.team_id = p_team) then
      raise exception 'A player on this lineup is not on the team.';
    end if;
    if not plays_in(f.season_id, p_team, pl, f.round) then
      raise exception '% does not play for the team in this round (left the team, or a replacement from a later round).',
        (select name from people where id = pl);
    end if;
  end loop;
  -- After the deadline a captain may still send a missing lineup, but not change one: that is a substitution
  -- (league) or a Destiny Swap (playoffs).
  if not admin and lineup_revealed(p_fixture)
     and exists (select 1 from lineups where fixture_id = p_fixture and team_id = p_team) then
    raise exception 'The lineup deadline has passed. Use a % instead.', case when po then 'Destiny Swap' else 'substitution' end;
  end if;
  insert into lineups (fixture_id, team_id, boards, submitted_by, late)
  values (p_fixture, p_team, p_boards, my_person_id(), lineup_revealed(p_fixture) and not mock and not po)
  on conflict (fixture_id, team_id) do update
    set boards = excluded.boards, submitted_at = now(), submitted_by = excluded.submitted_by;
  if not admin and not mock and not po then
    err := lineup_sequence_error(p_team);
    if err is not null then raise exception '%', err; end if;
  end if;
end $$;

create or replace function make_substitution(p_fixture uuid, p_team uuid, p_board int, p_in uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  s seasons;
  l lineups;
  mock boolean;
  admin boolean;
  v_out uuid;
  pot_out char(1);
  pot_in char(1);
  ab int;
  err text;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  select * into s from seasons where id = f.season_id;
  if f.round >= 100 then raise exception 'All % players play in a playoff match. Use a Destiny Swap to change boards.', s.team_size; end if;
  if s.team_size = 4 then raise exception 'Substitutions are not used in 4-player seasons: every lineup is 2 A/B + 2 C/D.'; end if;
  mock := f.round < 0;
  admin := is_host(f.season_id);
  if not (admin or is_captain(p_team)) then raise exception 'Only the team captain or a host can substitute.'; end if;
  if not admin and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if not admin and not lineup_revealed(p_fixture) then raise exception 'Before the deadline, change the lineup itself. Substitutions start at 23:30 on the deadline day.'; end if;
  if not exists (select 1 from lineups where fixture_id = p_fixture and team_id = p_team) then raise exception 'There is no lineup to change.'; end if;
  if p_board not between 0 and s.league_boards - 1 then raise exception 'Pick a board.'; end if;
  select * into l from lineups where fixture_id = p_fixture and team_id = p_team;
  if not mock and (select count(*) from substitutions x join fixtures fx on fx.id = x.fixture_id
                   where x.team_id = p_team and fx.round between 0 and 99) >= s.subs then
    raise exception 'No substitutions left in the league phase.';
  end if;
  select pot into pot_in from season_players where season_id = f.season_id and person_id = p_in and team_id = p_team;
  if pot_in is null then raise exception 'The replacement is not on the team.'; end if;
  if not plays_in(f.season_id, p_team, p_in, f.round) then raise exception 'That player does not play for the team in this round.'; end if;
  if p_in = any (l.boards) then raise exception 'That player is already in the lineup.'; end if;
  v_out := l.boards[p_board + 1];
  if not mock then
    select pot into pot_out from season_players where season_id = f.season_id and person_id = v_out;
    if (pot_out in ('A', 'B')) <> (pot_in in ('A', 'B')) then
      select count(*) into ab from season_players
        where season_id = f.season_id and pot in ('A', 'B')
          and person_id = any (array_replace(l.boards, v_out, p_in));
      if ab <> s.league_boards / 2 + 1 then
        raise exception 'A substitute must come from the same pool group (A/B or C/D) unless the Joker or an earned % A/B option is used.', s.league_boards / 2 + 1;
      end if;
    end if;
  end if;
  update lineups set boards[p_board + 1] = p_in where fixture_id = p_fixture and team_id = p_team;
  if not admin and not mock then
    err := lineup_sequence_error(p_team);
    if err is not null then raise exception '%', err; end if;
  end if;
  insert into substitutions (fixture_id, team_id, board, out_person, in_person, created_by)
  values (p_fixture, p_team, p_board, v_out, p_in, my_person_id());
  delete from slots where fixture_id = p_fixture and board = p_board
    and side = case when p_team = f.home_team then 'h' else 'a' end;
end $$;

create or replace function report_result(p_fixture uuid, p_board int, p_outcome text, p_url text default null) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  me uuid := my_person_id();
  admin boolean;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  admin := is_host(f.season_id);
  if p_board < 0 or p_board > (case when f.round >= 100 then (select team_size from seasons where id = f.season_id)
                                    else (select league_boards from seasons where id = f.season_id) end) - 1 then
    raise exception 'Pick a board.';
  end if;
  if not admin and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if (select count(*) from lineups where fixture_id = p_fixture) <> 2 then raise exception 'Both lineups must be in first.'; end if;
  if exists (select 1 from lineups where fixture_id = p_fixture and boards[p_board + 1] is null) then
    raise exception 'There is no game on this board.';
  end if;
  if not admin and now() >= coalesce(results_close_at(p_fixture), 'infinity') then
    raise exception 'Results closed at 23:00 on the second playing day. Ask a host to record this result.';
  end if;
  if not (admin or is_captain(f.home_team) or is_captain(f.away_team)
          or exists (select 1 from lineups where fixture_id = p_fixture and boards[p_board + 1] = me)) then
    raise exception 'Only the two players, their captains or a host can record this result.';
  end if;
  if coalesce(p_outcome, '') = '' then
    delete from results where fixture_id = p_fixture and board = p_board;
  else
    insert into results (fixture_id, board, outcome, game_url, reported_by, source)
    values (p_fixture, p_board, p_outcome, nullif(p_url, ''), me, 'app')
    on conflict (fixture_id, board) do update
      set outcome = excluded.outcome, game_url = coalesce(excluded.game_url, results.game_url),
          reported_by = excluded.reported_by, reported_at = now(), source = 'app', note = null;
  end if;
end $$;

-- Upcoming 6-player seasons that still hold the old playoff default get the new one. Started seasons keep their points.
update seasons set playoff_board_points = default_playoff_points(6)
  where status = 'setup' and team_size = 6 and playoff_board_points = '{4,3.5,3,2.5,2,2}'::numeric[];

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

-- ---------------------------------------------------------------- team points = board points, automatic forfeit (added 13 Dec 2026)
-- User rules, 13 Dec 2026:
--   * Team points = board points of the match + team-battle bonus − late penalties. Win/draw/loss no longer score.
--   * A late lineup costs 2 team points (seasons.late_penalty default 2).
--   * A league team with no lineup at 13:00 IST on playing day 1 forfeits the match automatically: the opponent
--     gets every board point (13 with 4 boards; minus 2 if its own lineup was late); the forfeiting team gets 0.
--     Both missing: 0 for both. The app computes this (js/rules.js forfeit()); a host undoes it with
--     fixtures.forfeit = 'none'. Playoffs keep the host-confirmed forfeit.
--   * Table tiebreaks: head-to-head board points, then matches won (js/rules.js standings()).

alter table seasons alter column late_penalty set default 2;

alter table fixtures drop constraint if exists fixtures_forfeit_check;
alter table fixtures add constraint fixtures_forfeit_check check (forfeit in ('h', 'a', 'both', 'none'));

-- 13:00 IST (07:30 UTC) on playing day 1. Null while day 1 is not set.
create or replace function lineup_forfeit_at(p_fixture uuid) returns timestamptz
language sql stable security definer set search_path = public as $$
  select (r.day1 + time '07:30') at time zone 'UTC'
  from fixtures f join rounds r on r.season_id = f.season_id and r.round = f.round
  where f.id = p_fixture;
$$;

create or replace function submit_lineup(p_fixture uuid, p_team uuid, p_boards uuid[]) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  admin boolean;
  mock boolean;
  po boolean;
  nb int;
  err text;
  pl uuid;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  admin := is_host(f.season_id);
  mock := f.round < 0;
  po := f.round >= 100;
  nb := case when po then (select team_size from seasons where id = f.season_id)
             else (select league_boards from seasons where id = f.season_id) end;
  if p_team not in (f.home_team, f.away_team) then raise exception 'That team does not play this match.'; end if;
  if not (admin or is_captain(p_team)) then raise exception 'Only the team captain or a host can submit this lineup.'; end if;
  if not admin and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if cardinality(p_boards) <> nb then raise exception 'Pick a player for all % boards.', nb; end if;
  if mock then
    if (select count(y) from unnest(p_boards) y) = 0 then raise exception 'Pick at least one player.'; end if;
  elsif array_position(p_boards, null) is not null then
    raise exception 'Pick a player for all % boards.', nb;
  end if;
  if (select count(distinct y) from unnest(p_boards) y) <> (select count(y) from unnest(p_boards) y) then
    raise exception 'The same player is on two boards.';
  end if;
  foreach pl in array p_boards loop
    continue when pl is null;
    if not exists (select 1 from season_players sp where sp.season_id = f.season_id and sp.person_id = pl and sp.team_id = p_team) then
      raise exception 'A player on this lineup is not on the team.';
    end if;
    if not plays_in(f.season_id, p_team, pl, f.round) then
      raise exception '% does not play for the team in this round (left the team, or a replacement from a later round).',
        (select name from people where id = pl);
    end if;
  end loop;
  -- 13:00 IST on playing day 1: a league lineup still missing is a forfeit (user rule, 13 Dec 2026).
  -- Only a host can send it after that time.
  if not admin and not mock and not po and lineup_forfeit_at(p_fixture) is not null and now() >= lineup_forfeit_at(p_fixture)
     and not exists (select 1 from lineups where fixture_id = p_fixture and team_id = p_team) then
    raise exception 'It is past 13:00 IST on playing day 1, so the missing lineup is a forfeit. Only a host can change that.';
  end if;
  -- After the deadline a captain may still send a missing lineup, but not change one: that is a substitution
  -- (league) or a Destiny Swap (playoffs).
  if not admin and lineup_revealed(p_fixture)
     and exists (select 1 from lineups where fixture_id = p_fixture and team_id = p_team) then
    raise exception 'The lineup deadline has passed. Use a % instead.', case when po then 'Destiny Swap' else 'substitution' end;
  end if;
  insert into lineups (fixture_id, team_id, boards, submitted_by, late)
  values (p_fixture, p_team, p_boards, my_person_id(), lineup_revealed(p_fixture) and not mock and not po)
  on conflict (fixture_id, team_id) do update
    set boards = excluded.boards, submitted_at = now(), submitted_by = excluded.submitted_by;
  if not admin and not mock and not po then
    err := lineup_sequence_error(p_team);
    if err is not null then raise exception '%', err; end if;
  end if;
end $$;

-- ---------------------------------------------------------------- playing hosts (added 13 Dec 2026, migration 012)
-- An organizer or season host who is on a team of the season has two roles:
--   * In a match of his own team he is a player (or captain): he sees the opponent's lineup only by the player rule
--     (after 23:30 IST on the deadline day, once his own team's lineup is in), and he makes no host corrections there.
--   * In every other match he keeps the full host view and host rights.
-- A host who plays on no team keeps the full view everywhere. Season-level host work (roster, fixtures, rounds,
-- bonus, replacements) is unchanged.

-- True when the signed-in person is on the home or the away team of the fixture (any time in the season).
create or replace function plays_fixture(p_fixture uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from fixtures f join season_players sp on sp.team_id in (f.home_team, f.away_team)
                 where f.id = p_fixture and sp.person_id = my_person_id());
$$;

-- Host rights for one match: a host of the season who does not play in it.
create or replace function host_of_fixture(p_fixture uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select is_host(fixture_season(p_fixture)) and not plays_fixture(p_fixture);
$$;

create or replace function lineup_visible(p_fixture uuid, p_team uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select host_of_fixture(p_fixture) or is_member(p_team) or is_captain(p_team)
      or (lineup_revealed(p_fixture)
          and (round_lineups_complete(p_fixture)
               or (my_team_submitted(p_fixture)
                   and (select count(*) from lineups where fixture_id = p_fixture) = 2)));
$$;

-- Tables of one match: host read and write only in matches the host does not play in.
do $$
declare t text;
begin
  foreach t in array array['lineups', 'substitutions', 'slots', 'results', 'tiebreaks', 'destiny_swaps'] loop
    execute format('drop policy if exists host_all on %I', t);
    execute format('create policy host_all on %I for all to authenticated using (host_of_fixture(fixture_id)) with check (host_of_fixture(fixture_id))', t);
  end loop;
end $$;

-- Match functions: the host override (variable admin, or the slot check) becomes host_of_fixture(p_fixture).
-- Rewrites the live definition of each function, so the latest version of its other rules stays as it is.
do $$
declare fn text; def text; n int;
begin
  foreach fn in array array['submit_lineup', 'make_substitution', 'set_slots', 'report_result', 'destiny_swap', 'set_tiebreak_player', 'report_tiebreak'] loop
    select pg_get_functiondef(p.oid) into def from pg_proc p join pg_namespace s on s.oid = p.pronamespace
     where s.nspname = 'public' and p.proname = fn;
    if def is null then raise exception 'Function % not found.', fn; end if;
    if (select count(*) from pg_proc p join pg_namespace s on s.oid = p.pronamespace where s.nspname = 'public' and p.proname = fn) > 1 then
      raise exception 'Function % has more than one version; rewrite it by hand.', fn; end if;
    n := (length(def) - length(replace(def, 'is_host(f.season_id)', ''))) / length('is_host(f.season_id)');
    continue when n = 0 and position('host_of_fixture(p_fixture)' in def) > 0;   -- already rewritten (migration run again)
    if n <> 1 then raise exception 'Function % has % host checks; expected 1.', fn, n; end if;
    execute replace(def, 'is_host(f.season_id)', 'host_of_fixture(p_fixture)');
  end loop;
end $$;

-- Forfeit of a match: no change by a host who plays in it (another host decides).
create or replace function guard_own_forfeit() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.forfeit is distinct from old.forfeit and plays_fixture(old.id) then
    raise exception 'You play in this match, so another host must change its forfeit.';
  end if;
  return new;
end $$;
drop trigger if exists guard_own_forfeit on fixtures;
create trigger guard_own_forfeit before update on fixtures for each row execute function guard_own_forfeit();

-- ---------------------------------------------------------------- hot form and last saved by (added 13 Dec 2026, migration 013)
-- 013: hot form and "last saved by" (user decision 13 Dec 2026). Safe to run twice.
--   * Each season player can hold one Lichess rapid rating, stored by a host at the season start.
--     The app uses it for the "Hot form" list: players who score more board points than their rating predicts.
--     Players below their rating get no marker (user decision).
--   * submitted_lineups() also returns who last saved each lineup, to readers who may see that lineup.

alter table season_players add column if not exists rating int check (rating is null or rating between 400 and 3500);
alter table season_players add column if not exists rating_at timestamptz;

-- p_ratings: {"lichess id": rating, ...}. Keys are matched case-insensitively.
-- Upcoming season: every rating given is stored (it may be refreshed until the start).
-- Season in progress: only players without a rating get one (replacements), so the start ratings stay.
-- Completed season: refused. Returns the number of players changed.
create or replace function set_ratings(p_season uuid, p_ratings jsonb) returns int
language plpgsql security definer set search_path = public as $$
declare
  s seasons;
  k text;
  v jsonb;
  n int;
begin
  select * into s from seasons where id = p_season;
  if not found then raise exception 'Season not found.'; end if;
  if not is_host(p_season) then raise exception 'Only a host can store ratings.'; end if;
  if s.status = 'completed' then raise exception 'This season is completed. Its ratings stay as stored.'; end if;
  if p_ratings is null or jsonb_typeof(p_ratings) <> 'object' then raise exception 'Give the ratings as Lichess ID to rating.'; end if;
  for k, v in select * from jsonb_each(p_ratings) loop
    if jsonb_typeof(v) <> 'number' or (v::text)::numeric <> floor((v::text)::numeric) or (v::text)::int not between 400 and 3500 then
      raise exception 'Rating of % must be a whole number from 400 to 3500.', k;
    end if;
  end loop;
  update season_players sp set rating = (r.value::text)::int, rating_at = now()
    from people p, jsonb_each(p_ratings) r
    where p.id = sp.person_id and sp.season_id = p_season and p.lichess = lower(r.key)
      and (s.status = 'setup' or sp.rating is null);
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function set_ratings(uuid, jsonb) from public, anon;
grant execute on function set_ratings(uuid, jsonb) to authenticated;

-- Who last saved each lineup (submit_lineup sets submitted_by; host corrections too).
-- The name shows only to readers who may see that lineup; saved_role: C, VC, host, or null when unknown.
drop function if exists submitted_lineups(uuid);
create function submitted_lineups(p_season uuid)
returns table (fixture_id uuid, team_id uuid, late boolean, submitted_at timestamptz, saved_by text, saved_role text)
language sql stable security definer set search_path = public as $$
  select l.fixture_id, l.team_id, l.late, l.submitted_at,
         case when lineup_visible(l.fixture_id, l.team_id) then p.name end,
         case when not lineup_visible(l.fixture_id, l.team_id) or l.submitted_by is null then null
              when l.submitted_by = t.captain_id then 'C'
              when l.submitted_by = t.vice_captain_id then 'VC'
              when exists (select 1 from person_contacts c join hosts h on h.email = c.email
                           where c.person_id = l.submitted_by and (h.season_id is null or h.season_id = f.season_id)) then 'host'
         end
  from lineups l join fixtures f on f.id = l.fixture_id join teams t on t.id = l.team_id
  left join people p on p.id = l.submitted_by
  where f.season_id = p_season;
$$;
grant execute on function submitted_lineups(uuid) to anon, authenticated;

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

-- 015: time control per season (user decision 13 Dec 2026). Safe to run twice.
--   * Hosts pick 10+5 or 15+10 when they create the season. The standard rules, the Guide and the game card show it.
--   * Fixed once the season starts (players arrange their games by it).

alter table seasons add column if not exists time_control text not null default '10+5';
alter table seasons drop constraint if exists seasons_time_control_check;
alter table seasons add constraint seasons_time_control_check check (time_control in ('10+5', '15+10'));

create or replace function guard_time_control() returns trigger
language plpgsql set search_path = public as $$
begin
  if old.status <> 'setup' and new.time_control is distinct from old.time_control then
    raise exception 'The time control is fixed once the season starts.';
  end if;
  return new;
end $$;
drop trigger if exists guard_time_control on seasons;
create trigger guard_time_control before update of time_control on seasons for each row execute function guard_time_control();

-- 016: seeding (auction phase 2; rules part 16 §60, user decisions 13 Dec 2026, part 18). Safe to run twice.
--   * Ratings: a host fetches Lichess (rapid, blitz, provisional flags) and Chess.com (rapid, blitz, rating
--     deviation) for every entrant who is "in" and saves them (season_seeds). Everyone can read the raw numbers.
--   * True rating (Lichess rapid scale): the first rating that is not provisional, in this order:
--     Lichess rapid; Chess.com rapid + offset; Lichess blitz + offset; Chess.com blitz + offset. No bullet.
--     None of them is firm: the first provisional one in the same order, marked provisional.
--     Chess.com provisional = rating deviation >= 110 (the Lichess test). A host override with a reason wins.
--   * Offset = median of (Lichess rapid - other rating) over this season's "in" entrants who have both ratings
--     firm, rounded to 10. Fewer than 8 pairs: fixed default (Chess.com rapid +250, Lichess blitz +200,
--     Chess.com blitz +400). The offsets are stored at the freeze and published with the pair count.
--   * Rank: true rating, high to low; equal rating -> earlier entry. Pots A-D by rank; default sizes: the top
--     half of the players is A/B, the rest C/D; an odd group gives the extra player to the lower pot.
--   * Base price by rank band (season setting; default = the 2026 bands). Wallets A/B and C/D per team.
--   * Captains: hosts pick from the "in" entrants. A volunteer is captain at once; anyone else is asked and
--     accepts or declines in the app. A host or organizer can never be captain.
--   * Every host action is written to seed_log, which everyone can read.
--   * Start check (§60): entries closed, ratings frozen, players = teams x team size, A+B = C+D, each pot >= teams,
--     one accepted captain per team, every team's wallet >= its start reserve (safe_reserve, the max bid rule).

alter table seasons add column if not exists seed_frozen_at timestamptz;
alter table seasons add column if not exists seed_offsets jsonb;
alter table seasons add column if not exists pot_sizes int[];
alter table seasons add column if not exists price_bands jsonb not null
  default '[[1,800000],[6,700000],[14,500000],[29,300000],[44,200000],[null,100000]]';
alter table seasons add column if not exists wallet_ab bigint;
alter table seasons add column if not exists wallet_cd bigint;
alter table seasons drop constraint if exists seasons_pot_sizes_check;
alter table seasons add constraint seasons_pot_sizes_check
  check (pot_sizes is null or (cardinality(pot_sizes) = 4 and 0 <= all (pot_sizes)));
alter table seasons drop constraint if exists seasons_wallets_check;
alter table seasons add constraint seasons_wallets_check check (coalesce(wallet_ab, 0) >= 0 and coalesce(wallet_cd, 0) >= 0);

-- Captain pick: null = not picked; asked = picked, waits for the player; yes = captain; no = declined.
alter table season_entries add column if not exists captain_pick text;
alter table season_entries add column if not exists captain_pick_at timestamptz;
alter table season_entries drop constraint if exists season_entries_captain_pick_check;
alter table season_entries add constraint season_entries_captain_pick_check check (captain_pick in ('asked', 'yes', 'no'));

create table if not exists season_seeds (
  season_id uuid not null,
  person_id uuid not null,
  li_rapid int, li_rapid_prov boolean not null default false,
  li_blitz int, li_blitz_prov boolean not null default false,
  cc_rapid int, cc_rapid_rd int,
  cc_blitz int, cc_blitz_rd int,
  fetched_at timestamptz not null default now(),
  override int check (override between 100 and 3500),
  override_reason text,
  override_at timestamptz,
  primary key (season_id, person_id),
  foreign key (season_id, person_id) references season_entries on delete cascade
);
alter table season_seeds enable row level security;
drop policy if exists public_read on season_seeds;
create policy public_read on season_seeds for select to anon, authenticated using (true);

create table if not exists seed_log (
  id bigint generated always as identity primary key,
  season_id uuid not null references seasons on delete cascade,
  at timestamptz not null default now(),
  by_name text not null,
  person_id uuid references people on delete set null,
  action text not null,
  detail text not null,
  reason text
);
alter table seed_log enable row level security;
drop policy if exists public_read on seed_log;
create policy public_read on seed_log for select to anon, authenticated using (true);

-- Name of the signed-in host for the public log (never the email).
create or replace function seed_actor() returns text
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select p.name from person_contacts c join people p on p.id = c.person_id where c.email = lower(auth.jwt() ->> 'email') limit 1),
    case when exists (select 1 from hosts where email = lower(auth.jwt() ->> 'email') and season_id is null) then 'Organizer' else 'Host' end);
$$;

create or replace function seed_note(p_season uuid, p_person uuid, p_action text, p_detail text, p_reason text default null) returns void
language sql volatile security definer set search_path = public as $$
  insert into seed_log (season_id, by_name, person_id, action, detail, reason) values (p_season, seed_actor(), p_person, p_action, p_detail, p_reason);
$$;

-- Host of a season in setup whose teams are not set yet.
create or replace function require_seed_host(p_season uuid) returns seasons
language plpgsql stable security definer set search_path = public as $$
declare s seasons := require_entry_host(p_season);
begin
  if exists (select 1 from season_players where season_id = p_season) then
    raise exception 'The teams are set. Seeding is fixed.';
  end if;
  return s;
end $$;

-- Offsets measured now from the "in" entrants. Same rule as R.seedOffsets in js/rules.js.
create or replace function seed_offsets_live(p_season uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  with s as (select x.* from season_seeds x join entry_positions(p_season) ep on ep.person_id = x.person_id and ep.status = 'in'
             where x.season_id = p_season and x.li_rapid is not null and not x.li_rapid_prov),
  d as (select 'cc_rapid' as k, 250 as def, (select array_agg(li_rapid - cc_rapid) from s where cc_rapid is not null and not coalesce(cc_rapid_rd >= 110, false)) as v
        union all select 'li_blitz', 200, (select array_agg(li_rapid - li_blitz) from s where li_blitz is not null and not li_blitz_prov)
        union all select 'cc_blitz', 400, (select array_agg(li_rapid - cc_blitz) from s where cc_blitz is not null and not coalesce(cc_blitz_rd >= 110, false)))
  select jsonb_object_agg(k, jsonb_build_object(
    'pairs', coalesce(cardinality(v), 0),
    'measured', coalesce(cardinality(v), 0) >= 8,
    'offset', case when coalesce(cardinality(v), 0) >= 8
                   then (round((select percentile_cont(0.5) within group (order by x) from unnest(v) x)::numeric / 10) * 10)::int
                   else def end))
  from d;
$$;

-- Seeding table for everyone: "in" entrants with raw ratings, true rating, rank, pot, base price, captain pick.
-- Offsets: frozen ones after the freeze, else measured now.
create or replace function seed_table(p_season uuid)
returns table (rank int, pos int, person_id uuid, name text, lichess text, chesscom text,
               li_rapid int, li_rapid_prov boolean, li_blitz int, li_blitz_prov boolean,
               cc_rapid int, cc_rapid_rd int, cc_blitz int, cc_blitz_rd int, fetched_at timestamptz,
               override int, override_reason text, rating int, source text, provisional boolean,
               pot text, base_price bigint, captain_volunteer boolean, captain_pick text, is_me boolean)
language sql stable security definer set search_path = public as $$
  with s as (select * from seasons where id = p_season),
  o as (select coalesce(s.seed_offsets, seed_offsets_live(p_season)) as j from s),
  e as (select ep.pos, ep.person_id, se.captain_volunteer, se.captain_pick
        from entry_positions(p_season) ep join season_entries se on se.season_id = p_season and se.person_id = ep.person_id
        where ep.status = 'in'),
  r as (select e.*, x.li_rapid, x.li_rapid_prov, x.li_blitz, x.li_blitz_prov, x.cc_rapid, x.cc_rapid_rd, x.cc_blitz, x.cc_blitz_rd,
               x.fetched_at, x.override, x.override_reason,
               coalesce(x.override, pk.v) as rating,
               case when x.override is not null then 'override' else pk.src end as source,
               x.override is null and coalesce(pk.prov, false) as provisional
        from e cross join o
        left join season_seeds x on x.season_id = p_season and x.person_id = e.person_id
        left join lateral (
          select t.v, t.src, t.prov from (values
            (1, x.li_rapid, 'li_rapid', x.li_rapid_prov),
            (2, x.cc_rapid + (o.j -> 'cc_rapid' ->> 'offset')::int, 'cc_rapid', coalesce(x.cc_rapid_rd >= 110, false)),
            (3, x.li_blitz + (o.j -> 'li_blitz' ->> 'offset')::int, 'li_blitz', x.li_blitz_prov),
            (4, x.cc_blitz + (o.j -> 'cc_blitz' ->> 'offset')::int, 'cc_blitz', coalesce(x.cc_blitz_rd >= 110, false))) t(i, v, src, prov)
          where t.v is not null order by t.prov, t.i limit 1) pk on true),
  k as (select r.*, row_number() over (order by r.rating desc nulls last, r.pos)::int as rk, count(*) over ()::int as n from r),
  z as (select k.*, coalesce(s.pot_sizes, array[(k.n / 2) / 2, (k.n / 2) - (k.n / 2) / 2,
                                                 (k.n - k.n / 2) / 2, (k.n - k.n / 2) - (k.n - k.n / 2) / 2]) as ps, s.price_bands
        from k cross join s)
  select z.rk, z.pos, z.person_id, p.name, p.lichess, p.chesscom,
         z.li_rapid, z.li_rapid_prov, z.li_blitz, z.li_blitz_prov, z.cc_rapid, z.cc_rapid_rd, z.cc_blitz, z.cc_blitz_rd, z.fetched_at,
         z.override, z.override_reason, z.rating, z.source, z.provisional,
         case when z.rk <= z.ps[1] then 'A' when z.rk <= z.ps[1] + z.ps[2] then 'B'
              when z.rk <= z.ps[1] + z.ps[2] + z.ps[3] then 'C' when z.rk <= z.ps[1] + z.ps[2] + z.ps[3] + z.ps[4] then 'D' end,
         (select (b ->> 1)::bigint from jsonb_array_elements(z.price_bands) with ordinality t(b, i)
          where b ->> 0 is null or z.rk <= (b ->> 0)::int order by t.i limit 1),
         z.captain_volunteer, z.captain_pick, p.id is not distinct from my_person_id()
  from z join people p on p.id = z.person_id
  order by z.rk;
$$;

-- ---- safe reserve (part 16 §60 max bid rule; mock auction mode "final"). Mirror: R.safeReserve in js/rules.js.
-- p_cnt: players per team and pot, flattened (team i, pot p at (i-1)*4 + p; pots 1-4 = A-D).
-- p_len: unsold players per pot (captains are not lots). Group 1 = A/B, group 2 = C/D. Null = cannot be filled.

create or replace function seed_can_take(p_cnt int[], p_teams int, p_u int, p_pot int, p_half int, p_left int) returns boolean
language plpgsql immutable set search_path = public as $$
declare
  x int := case when p_pot <= 2 then 1 else 3 end;
  oth int := case when p_pot = x then x + 1 else x end;
  op int := p_half - p_cnt[(p_u - 1) * 4 + x] - p_cnt[(p_u - 1) * 4 + x + 1];
  tw int := 0;
begin
  if op < 1 then return false; end if;
  if op - 1 < (case when p_cnt[(p_u - 1) * 4 + oth] = 0 then 1 else 0 end) then return false; end if;  -- team guard
  if p_cnt[(p_u - 1) * 4 + p_pot] >= 1 then                                                            -- league guard
    for i in 1..p_teams loop
      if p_cnt[(i - 1) * 4 + p_pot] = 0 then tw := tw + 1; end if;
    end loop;
    if p_left - 1 < tw then return false; end if;
  end if;
  return true;
end $$;

-- k slots in pot p: the j-th reserves the (n+j)-th cheapest unsold base price + one bid step; n = other teams that can take p.
create or replace function seed_pot_reserve(p_cnt int[], p_teams int, p_team int, p_pot int, p_k int, p_half int, p_bases bigint[]) returns bigint
language plpgsql immutable set search_path = public as $$
declare
  len int := coalesce(cardinality(p_bases), 0);
  n int := 0;
  tot bigint := 0;
  step bigint := case when p_pot <= 2 then 25000 else 20000 end;
begin
  if p_k <= 0 then return 0; end if;
  if len = 0 then return null; end if;
  for u in 1..p_teams loop
    if u <> p_team and seed_can_take(p_cnt, p_teams, u, p_pot, p_half, len) then n := n + 1; end if;
  end loop;
  for j in 1..p_k loop
    tot := tot + p_bases[least(n + j, len)] + step;
  end loop;
  return tot;
end $$;

-- Reserve of one team's wallet in a group. A slot that must take pot P reserves that pot; a free slot the dearer pot.
create or replace function safe_reserve(p_cnt int[], p_teams int, p_team int, p_grp int, p_half int,
                                        p_a bigint[], p_b bigint[], p_c bigint[], p_d bigint[]) returns bigint
language plpgsql immutable set search_path = public as $$
declare
  x int := case when p_grp = 1 then 1 else 3 end;
  bx bigint[] := case when p_grp = 1 then p_a else p_c end;
  by_ bigint[] := case when p_grp = 1 then p_b else p_d end;
  cx int := p_cnt[(p_team - 1) * 4 + x];
  cy int := p_cnt[(p_team - 1) * 4 + x + 1];
  op int := p_half - cx - cy;
  nx int := case when cx = 0 then 1 else 0 end;
  ny int := case when cy = 0 then 1 else 0 end;
  fr int;
  fx bigint; fy bigint;
begin
  if op <= 0 then return 0; end if;
  fr := op - nx - ny;
  fx := seed_pot_reserve(p_cnt, p_teams, p_team, x, nx + fr, p_half, bx) + seed_pot_reserve(p_cnt, p_teams, p_team, x + 1, ny, p_half, by_);
  if fr = 0 then return fx; end if;
  fy := seed_pot_reserve(p_cnt, p_teams, p_team, x, nx, p_half, bx) + seed_pot_reserve(p_cnt, p_teams, p_team, x + 1, ny + fr, p_half, by_);
  return greatest(fx, fy);   -- greatest skips null (= cannot be filled), as max over the possible options
end $$;

-- Teams at the start of the auction: one per accepted captain, in captain rank order. Wallets after the captain's
-- base price, and the start reserve of each wallet. Null reserve = the slots cannot be filled.
create or replace function seed_teams(p_season uuid)
returns table (team int, person_id uuid, name text, pot text, base_price bigint,
               wallet_ab bigint, reserve_ab bigint, wallet_cd bigint, reserve_cd bigint)
language plpgsql stable security definer set search_path = public as $$
declare
  s seasons;
  caps record;
  cnt int[] := '{}';
  t int := 0;
  half int;
  ba bigint[]; bb bigint[]; bc bigint[]; bd bigint[];
begin
  select * into s from seasons where id = p_season;
  if not found then return; end if;
  half := s.team_size / 2;
  select coalesce(array_agg(x.base_price order by x.base_price) filter (where x.pot = 'A'), '{}'),
         coalesce(array_agg(x.base_price order by x.base_price) filter (where x.pot = 'B'), '{}'),
         coalesce(array_agg(x.base_price order by x.base_price) filter (where x.pot = 'C'), '{}'),
         coalesce(array_agg(x.base_price order by x.base_price) filter (where x.pot = 'D'), '{}')
    into ba, bb, bc, bd from seed_table(p_season) x where x.captain_pick is distinct from 'yes';
  for caps in select * from seed_table(p_season) x where x.captain_pick = 'yes' order by x.rank loop
    cnt := cnt || array[(caps.pot = 'A')::int, (caps.pot = 'B')::int, (caps.pot = 'C')::int, (caps.pot = 'D')::int];
  end loop;
  for caps in select * from seed_table(p_season) x where x.captain_pick = 'yes' order by x.rank loop
    t := t + 1;
    team := t; person_id := caps.person_id; name := caps.name; pot := caps.pot; base_price := caps.base_price;
    wallet_ab := s.wallet_ab - case when caps.pot in ('A', 'B') then coalesce(caps.base_price, 0) else 0 end;
    wallet_cd := s.wallet_cd - case when caps.pot in ('C', 'D') then coalesce(caps.base_price, 0) else 0 end;
    reserve_ab := safe_reserve(cnt, cardinality(cnt) / 4, t, 1, half, ba, bb, bc, bd);
    reserve_cd := safe_reserve(cnt, cardinality(cnt) / 4, t, 2, half, ba, bb, bc, bd);
    return next;
  end loop;
end $$;

-- Start check (§60). Every row must pass before the auction can start (phase 4 refuses "Start auction" otherwise).
create or replace function seed_start_check(p_season uuid)
returns table (item int, label text, ok boolean, detail text)
language plpgsql stable security definer set search_path = public as $$
declare
  s seasons;
  n int; nr int; t int; k int; ps int[]; ca int; bad text; x record;
begin
  select * into s from seasons where id = p_season;
  if not found then return; end if;
  t := coalesce(s.n_teams, 0); k := s.team_size;
  select count(*), count(*) filter (where rating is null) into n, nr from seed_table(p_season);
  select array[count(*) filter (where pot = 'A'), count(*) filter (where pot = 'B'), count(*) filter (where pot = 'C'),
               count(*) filter (where pot = 'D')]::int[] into ps from seed_table(p_season);

  item := 1; label := 'Entries closed'; ok := s.entries_closed_at is not null;
  detail := case when ok then 'Closed.' else 'Close the entries first.' end; return next;

  item := 2; label := 'Ratings frozen'; ok := s.seed_frozen_at is not null and nr = 0;
  detail := case when nr > 0 then nr || ' player(s) have no rating.' when s.seed_frozen_at is null then 'Freeze the ratings.' else 'Frozen.' end;
  return next;

  item := 3; label := 'Players = teams × team size'; ok := t > 0 and n = t * k;
  detail := n || ' players; ' || t || ' teams × ' || k || ' = ' || t * k || '.'; return next;

  item := 4; label := 'A + B = C + D = teams × half the team size';
  ok := ps[1] + ps[2] = t * k / 2 and ps[3] + ps[4] = t * k / 2 and n = ps[1] + ps[2] + ps[3] + ps[4];
  detail := 'A ' || ps[1] || ', B ' || ps[2] || ', C ' || ps[3] || ', D ' || ps[4] || '; each group needs ' || t * k / 2 || '.'
            || case when n <> ps[1] + ps[2] + ps[3] + ps[4] then ' Pot sizes do not add up to ' || n || ' players.' else '' end;
  return next;

  item := 5; label := 'Each pot has at least one player per team';
  ok := t > 0 and least(ps[1], ps[2], ps[3], ps[4]) >= t;
  detail := 'Smallest pot ' || least(ps[1], ps[2], ps[3], ps[4]) || '; teams ' || t || '.'; return next;

  select count(*) filter (where captain_pick = 'yes') into ca from seed_table(p_season);
  select string_agg(st.name, ', ' order by st.rank) into bad from seed_table(p_season) st where st.captain_pick = 'yes' and person_hosts(p_season, st.person_id);
  item := 6; label := 'One captain per team'; ok := ca = t and bad is null;
  detail := ca || ' of ' || t || ' captains accepted.'
            || coalesce(' Hosts cannot be captains: ' || bad || '.', '')
            || coalesce(' Waiting for: ' || (select string_agg(st.name, ', ' order by st.rank) from seed_table(p_season) st where st.captain_pick = 'asked') || '.', '');
  return next;

  item := 7; label := 'Every wallet covers its start reserve';
  if s.wallet_ab is null or s.wallet_cd is null then
    ok := false; detail := 'Set the A/B and C/D wallets.';
  elsif ca = 0 then
    ok := false; detail := 'Pick the captains first.';
  else
    bad := null;
    for x in select * from seed_teams(p_season) loop
      if x.reserve_ab is null or x.wallet_ab < x.reserve_ab then
        bad := coalesce(bad || '; ', '') || 'Team ' || x.team || ' (' || x.name || ') A/B ' || x.wallet_ab || ' < ' || coalesce(x.reserve_ab::text, 'no players left');
      end if;
      if x.reserve_cd is null or x.wallet_cd < x.reserve_cd then
        bad := coalesce(bad || '; ', '') || 'Team ' || x.team || ' (' || x.name || ') C/D ' || x.wallet_cd || ' < ' || coalesce(x.reserve_cd::text, 'no players left');
      end if;
    end loop;
    ok := bad is null; detail := coalesce(bad, 'All wallets pass.');
  end if;
  return next;
end $$;

-- ---- host actions (each one is logged in seed_log)

-- Save fetched ratings. p_rows: [{person_id, li_rapid, li_rapid_prov, li_blitz, li_blitz_prov, cc_rapid, cc_rapid_rd, cc_blitz, cc_blitz_rd}].
-- Allowed until the freeze. An override stays.
create or replace function seed_save_ratings(p_season uuid, p_rows jsonb) returns int
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  r jsonb; n int := 0;
begin
  if s.seed_frozen_at is not null then raise exception 'The ratings are frozen. Unfreeze them first (with a reason).'; end if;
  for r in select * from jsonb_array_elements(coalesce(p_rows, '[]')) loop
    if not exists (select 1 from season_entries where season_id = p_season and person_id = (r ->> 'person_id')::uuid and withdrawn_at is null) then
      continue;
    end if;
    insert into season_seeds (season_id, person_id, li_rapid, li_rapid_prov, li_blitz, li_blitz_prov, cc_rapid, cc_rapid_rd, cc_blitz, cc_blitz_rd, fetched_at)
    values (p_season, (r ->> 'person_id')::uuid, (r ->> 'li_rapid')::int, coalesce((r ->> 'li_rapid_prov')::boolean, false),
            (r ->> 'li_blitz')::int, coalesce((r ->> 'li_blitz_prov')::boolean, false),
            (r ->> 'cc_rapid')::int, (r ->> 'cc_rapid_rd')::int, (r ->> 'cc_blitz')::int, (r ->> 'cc_blitz_rd')::int, now())
    on conflict (season_id, person_id) do update set li_rapid = excluded.li_rapid, li_rapid_prov = excluded.li_rapid_prov,
      li_blitz = excluded.li_blitz, li_blitz_prov = excluded.li_blitz_prov, cc_rapid = excluded.cc_rapid, cc_rapid_rd = excluded.cc_rapid_rd,
      cc_blitz = excluded.cc_blitz, cc_blitz_rd = excluded.cc_blitz_rd, fetched_at = now();
    n := n + 1;
  end loop;
  perform seed_note(p_season, null, 'fetch', n || ' players: ratings fetched from Lichess and Chess.com.');
  return n;
end $$;

-- Set or clear a host override. A reason is required both ways; it is public.
create or replace function seed_override(p_season uuid, p_person uuid, p_rating int, p_reason text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  old int; nm text;
begin
  if length(trim(coalesce(p_reason, ''))) < 5 then raise exception 'Give a reason (at least 5 characters). It is shown to everyone.'; end if;
  if p_rating is not null and p_rating not between 100 and 3500 then raise exception 'A rating must be between 100 and 3500.'; end if;
  if not exists (select 1 from season_entries where season_id = p_season and person_id = p_person and withdrawn_at is null) then
    raise exception 'This player has not entered the season.';
  end if;
  select override into old from season_seeds where season_id = p_season and person_id = p_person;
  insert into season_seeds (season_id, person_id, override, override_reason, override_at)
    values (p_season, p_person, p_rating, case when p_rating is null then null else trim(p_reason) end, now())
  on conflict (season_id, person_id) do update set override = excluded.override, override_reason = excluded.override_reason, override_at = now();
  select name into nm from people where id = p_person;
  perform seed_note(p_season, p_person, 'override',
    nm || ': ' || coalesce(old::text, 'formula') || ' → ' || coalesce(p_rating::text, 'formula') || '.', trim(p_reason));
end $$;

-- Freeze (store the offsets) or unfreeze (reason required). Freeze needs closed entries and a rating for every player.
create or replace function seed_freeze(p_season uuid, p_on boolean, p_reason text default null) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  miss text; o jsonb;
begin
  if p_on then
    if s.seed_frozen_at is not null then raise exception 'The ratings are already frozen.'; end if;
    if s.entries_closed_at is null then raise exception 'Close the entries first.'; end if;
    select string_agg(name, ', ' order by pos) into miss from seed_table(p_season) where rating is null;
    if miss is not null then raise exception 'No rating for: %. Fetch again or enter an override with a reason.', miss; end if;
    o := seed_offsets_live(p_season);
    update seasons set seed_frozen_at = now(), seed_offsets = o where id = p_season;
    perform seed_note(p_season, null, 'freeze', format('Ratings frozen. Offsets: Chess.com rapid %s (%s pairs), Lichess blitz %s (%s pairs), Chess.com blitz %s (%s pairs).',
      o -> 'cc_rapid' ->> 'offset', o -> 'cc_rapid' ->> 'pairs', o -> 'li_blitz' ->> 'offset', o -> 'li_blitz' ->> 'pairs',
      o -> 'cc_blitz' ->> 'offset', o -> 'cc_blitz' ->> 'pairs'));
  else
    if s.seed_frozen_at is null then raise exception 'The ratings are not frozen.'; end if;
    if length(trim(coalesce(p_reason, ''))) < 5 then raise exception 'Give a reason (at least 5 characters). It is shown to everyone.'; end if;
    update seasons set seed_frozen_at = null, seed_offsets = null where id = p_season;
    perform seed_note(p_season, null, 'unfreeze', 'Ratings unfrozen.', trim(p_reason));
  end if;
end $$;

-- Pot sizes (null = default), base price bands, wallets. Bands: [[to_rank, price], ..., [null, price]],
-- to_rank strictly rising, the last band open (null). Prices and wallets in rupees.
create or replace function seed_settings(p_season uuid, p_pots int[], p_bands jsonb, p_wallet_ab bigint, p_wallet_cd bigint) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  b jsonb; prev int := 0; i int := 0; nb int; d text := '';
begin
  if p_pots is not null and (cardinality(p_pots) <> 4 or not (0 <= all (p_pots))) then raise exception 'Give 4 pot sizes, none below 0.'; end if;
  if p_wallet_ab is not null and p_wallet_ab < 0 or p_wallet_cd is not null and p_wallet_cd < 0 then raise exception 'A wallet cannot be negative.'; end if;
  if jsonb_typeof(p_bands) <> 'array' or jsonb_array_length(p_bands) = 0 then raise exception 'Give at least one price band.'; end if;
  nb := jsonb_array_length(p_bands);
  for b in select * from jsonb_array_elements(p_bands) loop
    i := i + 1;
    if jsonb_typeof(b) <> 'array' or jsonb_array_length(b) <> 2 or jsonb_typeof(b -> 1) <> 'number' or (b ->> 1)::numeric <= 0
       or (b ->> 1)::numeric <> trunc((b ->> 1)::numeric) then
      raise exception 'Band %: give a rank and a price above 0 in rupees.', i;
    end if;
    if i < nb then
      if jsonb_typeof(b -> 0) <> 'number' or (b ->> 0)::int <= prev then raise exception 'Band %: the last rank must be higher than in the band before.', i; end if;
      prev := (b ->> 0)::int;
    elsif jsonb_typeof(b -> 0) <> 'null' then
      raise exception 'The last band must cover every rank that is left (no last rank).';
    end if;
  end loop;
  if s.pot_sizes is distinct from p_pots then d := d || ' Pot sizes ' || coalesce(array_to_string(p_pots, '/'), 'default') || '.'; end if;
  if s.price_bands is distinct from p_bands then d := d || ' Price bands ' || p_bands::text || '.'; end if;
  if s.wallet_ab is distinct from p_wallet_ab or s.wallet_cd is distinct from p_wallet_cd then
    d := d || ' Wallets A/B ' || coalesce(p_wallet_ab::text, '-') || ', C/D ' || coalesce(p_wallet_cd::text, '-') || '.';
  end if;
  update seasons set pot_sizes = p_pots, price_bands = p_bands, wallet_ab = p_wallet_ab, wallet_cd = p_wallet_cd where id = p_season;
  if d <> '' then perform seed_note(p_season, null, 'settings', trim(d)); end if;
end $$;

-- Pick (or remove) a captain. A volunteer is captain at once; anyone else is asked first.
create or replace function seed_pick_captain(p_season uuid, p_person uuid, p_pick boolean) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  e season_entries; nm text; st text;
begin
  select * into e from season_entries where season_id = p_season and person_id = p_person and withdrawn_at is null;
  select status into st from entry_positions(p_season) where person_id = p_person;
  if not found or st is distinct from 'in' then raise exception 'Only a player who is in the season can be a captain.'; end if;
  select name into nm from people where id = p_person;
  if p_pick then
    if person_hosts(p_season, p_person) then raise exception 'A host or organizer cannot be a captain.'; end if;
    if e.captain_pick in ('asked', 'yes') then return; end if;
    if (select count(*) from season_entries x join entry_positions(p_season) ep on ep.person_id = x.person_id and ep.status = 'in'
        where x.season_id = p_season and x.captain_pick in ('asked', 'yes')) >= coalesce(s.n_teams, 0) then
      raise exception 'Every team has a captain or an open request. Remove one first.';
    end if;
    update season_entries set captain_pick = case when captain_volunteer then 'yes' else 'asked' end, captain_pick_at = now()
      where season_id = p_season and person_id = p_person;
    perform seed_note(p_season, p_person, 'captain', nm || case when e.captain_volunteer then ' (volunteer) is a captain.' else ' is asked to captain.' end);
  else
    if e.captain_pick is null then return; end if;
    update season_entries set captain_pick = null, captain_pick_at = now() where season_id = p_season and person_id = p_person;
    perform seed_note(p_season, p_person, 'captain', nm || ' is no longer picked as captain.');
  end if;
end $$;

-- The picked player accepts or declines (also after a first answer, until the teams are set).
create or replace function seed_answer_captain(p_season uuid, p_accept boolean) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  me uuid := my_person_id(); e season_entries; nm text;
begin
  if me is null then raise exception 'Sign in first.'; end if;
  select * into e from season_entries where season_id = p_season and person_id = me and withdrawn_at is null;
  if not found or e.captain_pick is null then raise exception 'You are not picked as a captain.'; end if;
  if exists (select 1 from season_players where season_id = p_season) then raise exception 'The teams are set.'; end if;
  if p_accept and person_hosts(p_season, me) then raise exception 'You are a host of this season. A host or organizer cannot be a captain.'; end if;
  update season_entries set captain_pick = case when p_accept then 'yes' else 'no' end, captain_pick_at = now()
    where season_id = p_season and person_id = me;
  select name into nm from people where id = me;
  insert into seed_log (season_id, by_name, person_id, action, detail)
    values (p_season, nm, me, 'captain', nm || case when p_accept then ' accepts the captaincy.' else ' declines the captaincy.' end);
end $$;

revoke execute on function seed_save_ratings(uuid, jsonb), seed_override(uuid, uuid, int, text), seed_freeze(uuid, boolean, text),
  seed_settings(uuid, int[], jsonb, bigint, bigint), seed_pick_captain(uuid, uuid, boolean), seed_answer_captain(uuid, boolean),
  seed_note(uuid, uuid, text, text, text), require_seed_host(uuid) from public, anon;
grant execute on function seed_save_ratings(uuid, jsonb), seed_override(uuid, uuid, int, text), seed_freeze(uuid, boolean, text),
  seed_settings(uuid, int[], jsonb, bigint, bigint), seed_pick_captain(uuid, uuid, boolean), seed_answer_captain(uuid, boolean) to authenticated;
revoke execute on function seed_note(uuid, uuid, text, text, text) from authenticated;
grant execute on function seed_table(uuid), seed_teams(uuid), seed_start_check(uuid), seed_offsets_live(uuid),
  safe_reserve(int[], int, int, int, int, bigint[], bigint[], bigint[], bigint[]) to anon, authenticated;

-- 017: auction phases 3 and 4 (part 19; rules part 16 §60, part 18 §72). Safe to run twice.
-- Phase 3, teams from captains:
--   * A host creates the teams after the start check passes: one team per accepted captain, "Team A" ... in captain
--     rank order. The captain is on his team in his pot; his Hot form rating is the frozen true rating.
--   * Each team gets its two wallets (after the captain's base price). Seeding is then fixed.
--   * The server creates a secret seed and publishes its SHA-256 hash before lot 1. A host can undo the teams
--     (with a public reason) until the auction starts.
-- Phase 4, live auction (§60):
--   * One lot = one player. Batches of 5 lots: A/B, then C/D. Inside a group: the pot with the larger share left;
--     tie: more players left; tie: the pot not drawn last; first lot of the group: the higher pot.
--   * Lot n = h(seed:n:close time in ms of lot n-1) mod unsold players of the pot in rank order (lot 1: start time).
--     h = the first 48 bits of SHA-256. The seed is revealed when the auction ends (Check draw).
--   * Open bidding from the base price, +25,000 (A/B) or +20,000 (C/D). 15 s clock on the server, reset by each bid.
--     The server sells when the clock ends. "Sold" shows for 5 s, then the next lot.
--   * A bid must keep a legal team (team guard and league pot guard) and stay within the max bid:
--     wallet - safe reserve after this purchase. Only one team can take the player: auto-sale at base price.
--   * Spill-over: when a group is full, the rest of that wallet moves to the other wallet.
--   * Round 2: lots without a bid, same rules. Pick round: teams pick in a seeded order, 60 s each, at base price;
--     time out = the cheapest legal player (tie: seeded draw).
--   * A host can pause, and undo the last sale (not an auto-sale) before the next lot, with a public reason:
--     the same player comes up again at his base price.
--   * Nobody writes the auction tables directly. Every step is in auction_log, which everyone can read.

-- ---- tables

create table if not exists auctions (
  season_id uuid primary key references seasons on delete cascade,
  status text not null default 'ready' check (status in ('ready', 'live', 'paused', 'done')),
  seed_hash text not null,
  seed text,                                   -- revealed when the auction is done
  created_at timestamptz not null default now(),
  started_at timestamptz, ended_at timestamptz, paused_at timestamptz,
  phase text not null default 'r1' check (phase in ('r1', 'r2', 'pick')),
  grp int not null default 1, batch_n int not null default 0, last_ab char(1), last_cd char(1),
  lot_no int not null default 0,
  lot_person uuid references people,
  lot_pot char(1), lot_base bigint,
  lot_price bigint,                            -- leading bid; null = no bid yet
  lot_leader uuid references teams on delete set null,
  lot_state text check (lot_state in ('bidding', 'closed')),
  lot_result text check (lot_result in ('sold', 'auto', 'nobid')),
  lot_ends_at timestamptz, lot_closed_at timestamptz, next_at timestamptz,
  pick_no int not null default 0, pick_order uuid[], pick_turn int, pick_ends_at timestamptz,
  version bigint not null default 0
);
create table if not exists auction_secrets (
  season_id uuid primary key references seasons on delete cascade,
  seed text not null
);
create table if not exists auction_teams (
  team_id uuid primary key references teams on delete cascade,
  season_id uuid not null references seasons on delete cascade,
  idx int not null,
  start_ab bigint not null, start_cd bigint not null,
  wallet_ab bigint not null, wallet_cd bigint not null,
  unique (season_id, idx)
);
create table if not exists auction_players (
  season_id uuid not null references seasons on delete cascade,
  person_id uuid not null references people,
  rank int not null, pot char(1) not null check (pot in ('A', 'B', 'C', 'D')),
  base_price bigint not null, rating int,
  r1_drawn boolean not null default false,
  r2_eligible boolean not null default false, r2_drawn boolean not null default false,
  team_id uuid references teams on delete set null,
  price bigint, how text check (how in ('bid', 'auto', 'pick', 'timeout')), lot_no int, sold_at timestamptz,
  spill_ab bigint not null default 0, spill_cd bigint not null default 0,
  primary key (season_id, person_id)
);
create table if not exists auction_bids (
  id bigint generated always as identity primary key,
  season_id uuid not null references seasons on delete cascade,
  lot_no int not null,
  person_id uuid not null references people,
  team_id uuid not null references teams on delete cascade,
  amount bigint not null,
  at timestamptz not null default clock_timestamp(),
  by_name text not null,
  void boolean not null default false
);
create index if not exists auction_bids_lot on auction_bids (season_id, lot_no);
create table if not exists auction_log (
  id bigint generated always as identity primary key,
  season_id uuid not null references seasons on delete cascade,
  at timestamptz not null default clock_timestamp(),
  kind text not null,      -- teams, start, draw, close, sale, spill, round2, pickorder, pick, pause, resume, undo, stuck, done
  lot_no int, phase text, pot char(1),
  person_id uuid references people on delete set null,
  team_id uuid references teams on delete set null,
  price bigint,
  n int, idx int,          -- draw: candidates and the index drawn
  prev_ms bigint,          -- draw: close time (ms) of the lot before, or the start time
  close_ms bigint,         -- close: close time of this lot (ms)
  detail text not null,
  reason text,
  by_name text not null default 'Server'
);
create index if not exists auction_log_season on auction_log (season_id, id);

do $$
declare t text;
begin
  foreach t in array array['auctions', 'auction_teams', 'auction_players', 'auction_bids', 'auction_log'] loop
    execute format('alter table %I enable row level security', t);
    execute format('drop policy if exists public_read on %I', t);
    execute format('create policy public_read on %I for select to anon, authenticated using (true)', t);
    execute format('revoke insert, update, delete on %I from anon, authenticated', t);
  end loop;
end $$;
alter table auction_secrets enable row level security;
revoke all on auction_secrets from anon, authenticated;

-- Realtime: screens listen to changes of the auctions row (version goes up on every step).
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    begin
      alter publication supabase_realtime add table auctions;
    exception when duplicate_object then null;
    end;
  end if;
end $$;

-- ---- guards

-- While an auction owns the teams (ready, live, paused), only the auction functions change teams and players.
-- After the auction no team or player row is deleted (import_roster would wipe the result). Deleting the season is allowed.
create or replace function guard_auction() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  sid uuid := case when tg_op = 'DELETE' then old.season_id else new.season_id end;
  st text;
begin
  if current_setting('spl.auction', true) = '1' then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  select a.status into st from auctions a join seasons s on s.id = a.season_id where a.season_id = sid;
  if st in ('ready', 'live', 'paused') then
    raise exception 'The auction sets the teams of this season. Change them in the auction, or undo the teams first.';
  end if;
  if st = 'done' and tg_op = 'DELETE' then
    raise exception 'The teams of this season come from the auction. They cannot be deleted. Use a replacement.';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;
drop trigger if exists guard_auction on teams;
create trigger guard_auction before insert or update or delete on teams for each row execute function guard_auction();
drop trigger if exists guard_auction on season_players;
create trigger guard_auction before insert or update or delete on season_players for each row execute function guard_auction();

-- A season with an auction starts only after the auction is done.
create or replace function guard_auction_start() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'active' and old.status = 'setup'
     and exists (select 1 from auctions where season_id = new.id and status <> 'done') then
    raise exception 'Finish the auction first.';
  end if;
  return new;
end $$;
drop trigger if exists guard_auction_start on seasons;
create trigger guard_auction_start before update of status on seasons for each row execute function guard_auction_start();

-- ---- helpers

-- First 48 bits of SHA-256 of a text, as a number. Mirror: R.auctionHash in js/rules.js.
create or replace function auction_h(p text) returns bigint
language sql immutable set search_path = public as $$
  select ('x' || substr(encode(sha256(convert_to(p, 'UTF8')), 'hex'), 1, 12))::bit(48)::bigint;
$$;

create or replace function auction_ms(t timestamptz) returns bigint
language sql immutable as $$ select floor(extract(epoch from t) * 1000)::bigint $$;

create or replace function auction_team_name(i int) returns text
language sql immutable as $$
  select 'Team ' || case when i <= 26 then chr(64 + i) else i::text end;
$$;

-- Players per team (in idx order) and pot, flattened: team i, pot p at (i-1)*4 + p. Same layout as safe_reserve.
create or replace function auction_cnt(p_season uuid) returns int[]
language sql stable security definer set search_path = public as $$
  select coalesce(array_agg(x.c order by t.idx, p.i), '{}')
  from auction_teams t cross join generate_series(1, 4) p(i)
  cross join lateral (select count(*)::int as c from season_players sp
                      where sp.team_id = t.team_id and sp.pot = substr('ABCD', p.i, 1) and sp.left_round is null) x
  where t.season_id = p_season;
$$;

-- Unsold base prices of a pot, low to high, without one player (the lot being bought).
create or replace function auction_bases(p_season uuid, p_pot char, p_skip uuid) returns bigint[]
language sql stable security definer set search_path = public as $$
  select coalesce(array_agg(base_price order by base_price), '{}') from auction_players
  where season_id = p_season and pot = p_pot and team_id is null and person_id is distinct from p_skip;
$$;

-- Max bid of team p_idx on player p_person: wallet - safe reserve after this purchase.
-- Null = the team cannot legally take the player (team guard, league pot guard) or cannot fill its slots after it.
create or replace function auction_max_bid(p_season uuid, p_idx int, p_person uuid) returns bigint
language plpgsql stable security definer set search_path = public as $$
declare
  ap auction_players; atm auction_teams;
  cnt int[] := auction_cnt(p_season);
  nt int := cardinality(cnt) / 4;
  half int := (select team_size / 2 from seasons where id = p_season);
  pi int; g int; lft int; res bigint;
begin
  select * into ap from auction_players where season_id = p_season and person_id = p_person;
  select * into atm from auction_teams where season_id = p_season and idx = p_idx;
  if ap.person_id is null or atm.team_id is null or ap.team_id is not null then return null; end if;
  pi := position(ap.pot in 'ABCD'); g := case when pi <= 2 then 1 else 2 end;
  select count(*) into lft from auction_players where season_id = p_season and pot = ap.pot and team_id is null;
  if not seed_can_take(cnt, nt, p_idx, pi, half, lft) then return null; end if;
  cnt[(p_idx - 1) * 4 + pi] := cnt[(p_idx - 1) * 4 + pi] + 1;
  res := safe_reserve(cnt, nt, p_idx, g, half,
    auction_bases(p_season, 'A', p_person), auction_bases(p_season, 'B', p_person),
    auction_bases(p_season, 'C', p_person), auction_bases(p_season, 'D', p_person));
  if res is null then return null; end if;
  return case when g = 1 then atm.wallet_ab else atm.wallet_cd end - res;
end $$;

-- Can team p_idx buy the player at his base price?
create or replace function auction_can_take(p_season uuid, p_idx int, p_person uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(auction_max_bid(p_season, p_idx, p_person) >= (select base_price from auction_players where season_id = p_season and person_id = p_person), false);
$$;

create or replace function auction_takers(p_season uuid, p_person uuid) returns int[]
language sql stable security definer set search_path = public as $$
  select coalesce(array_agg(idx order by idx), '{}') from auction_teams
  where season_id = p_season and auction_can_take(p_season, idx, p_person);
$$;

create or replace function auction_note(p_season uuid, p_kind text, p_detail text, p_lot int default null, p_person uuid default null,
                                        p_team uuid default null, p_price bigint default null, p_reason text default null) returns void
language sql volatile security definer set search_path = public as $$
  insert into auction_log (season_id, kind, lot_no, phase, person_id, team_id, price, detail, reason, by_name)
  select p_season, p_kind, p_lot, a.phase, p_person, p_team, p_price, p_detail, p_reason,
         case when p_kind in ('teams', 'start', 'pause', 'resume', 'undo', 'teamsundo') or (p_kind = 'pick' and p_reason = 'host') then seed_actor() else 'Server' end
  from (select (select phase from auctions where season_id = p_season) as phase) a;
$$;

create or replace function auction_bump(p_season uuid) returns void
language sql volatile security definer set search_path = public as $$
  update auctions set version = version + 1 where season_id = p_season;
$$;

-- Sell a player: season_players row, wallet, spill-over, log. Price is checked by the caller.
create or replace function auction_sell(p_season uuid, p_idx int, p_person uuid, p_price bigint, p_how text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  ap auction_players; atm auction_teams; a auctions;
  g int; half int; full_n int; sp_ab bigint := 0; sp_cd bigint := 0; nm text;
begin
  perform set_config('spl.auction', '1', true);
  select * into ap from auction_players where season_id = p_season and person_id = p_person;
  select * into atm from auction_teams where season_id = p_season and idx = p_idx;
  select * into a from auctions where season_id = p_season;
  half := (select team_size / 2 from seasons where id = p_season);
  g := case when ap.pot in ('A', 'B') then 1 else 2 end;
  insert into season_players (season_id, person_id, team_id, pot, rating, rating_at)
    values (p_season, p_person, atm.team_id, ap.pot, case when ap.rating between 400 and 3500 then ap.rating end, now());
  if g = 1 then update auction_teams set wallet_ab = wallet_ab - p_price where team_id = atm.team_id;
  else update auction_teams set wallet_cd = wallet_cd - p_price where team_id = atm.team_id; end if;
  select * into atm from auction_teams where team_id = atm.team_id;
  select count(*) into full_n from season_players where team_id = atm.team_id and left_round is null
    and pot in (case when g = 1 then 'A' else 'C' end, case when g = 1 then 'B' else 'D' end);
  select name into nm from people where id = p_person;
  if full_n >= half then
    if g = 1 and atm.wallet_ab > 0 then
      sp_ab := atm.wallet_ab; update auction_teams set wallet_cd = wallet_cd + wallet_ab, wallet_ab = 0 where team_id = atm.team_id;
    elsif g = 2 and atm.wallet_cd > 0 then
      sp_cd := atm.wallet_cd; update auction_teams set wallet_ab = wallet_ab + wallet_cd, wallet_cd = 0 where team_id = atm.team_id;
    end if;
  end if;
  update auction_players set team_id = atm.team_id, price = p_price, how = p_how, lot_no = a.lot_no, sold_at = clock_timestamp(),
    spill_ab = sp_ab, spill_cd = sp_cd where season_id = p_season and person_id = p_person;
  perform auction_note(p_season, 'sale', nm || ' (' || ap.pot || ') to ' || auction_team_name(p_idx) || ' for ' || p_price
    || case p_how when 'auto' then ' (auto-sale: only this team can take him).' when 'pick' then ' (pick).' when 'timeout' then ' (pick time ran out: cheapest legal player).' else '.' end,
    case when p_how in ('bid', 'auto') then a.lot_no end, p_person, atm.team_id, p_price);
  if sp_ab + sp_cd > 0 then
    perform auction_note(p_season, 'spill', auction_team_name(p_idx) || ': ' || case when g = 1 then 'A/B' else 'C/D' end || ' group full; '
      || (sp_ab + sp_cd) || ' moves to the ' || case when g = 1 then 'C/D' else 'A/B' end || ' wallet.', null, null, atm.team_id, sp_ab + sp_cd);
  end if;
end $$;

-- Next pot of the round (draw order rule). Mirror: R.auctionNextPot. Returns the pot and the new group and batch count.
create or replace function auction_next_pot(p_grp int, p_batch int, p_last_ab char, p_last_cd char, p_left int[], p_start int[],
                                            out pot char, out grp int, out batch_n int)
language plpgsql immutable as $$
declare
  g int := p_grp; n int := p_batch; x int; lx int; ly int; sx int; sy int; lst char;
  av int[] := array[p_left[1] + p_left[2], p_left[3] + p_left[4]];
begin
  if av[1] + av[2] = 0 then pot := null; grp := g; batch_n := n; return; end if;
  if n >= 5 or av[g] = 0 then
    if av[3 - g] > 0 then g := 3 - g; end if;
    n := 0;
  end if;
  x := case when g = 1 then 1 else 3 end;
  lx := p_left[x]; ly := p_left[x + 1]; sx := p_start[x]; sy := p_start[x + 1];
  lst := case when g = 1 then p_last_ab else p_last_cd end;
  if ly = 0 then pot := substr('ABCD', x, 1);
  elsif lx = 0 then pot := substr('ABCD', x + 1, 1);
  elsif lx::bigint * sy > ly::bigint * sx then pot := substr('ABCD', x, 1);
  elsif lx::bigint * sy < ly::bigint * sx then pot := substr('ABCD', x + 1, 1);
  elsif lx > ly then pot := substr('ABCD', x, 1);
  elsif lx < ly then pot := substr('ABCD', x + 1, 1);
  elsif lst = substr('ABCD', x, 1) then pot := substr('ABCD', x + 1, 1);
  else pot := substr('ABCD', x, 1);
  end if;
  grp := g; batch_n := n + 1;
end $$;

-- Finish: reveal the seed.
create or replace function auction_finish(p_season uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare sd text := (select seed from auction_secrets where season_id = p_season);
begin
  update auctions set status = 'done', seed = sd, ended_at = clock_timestamp(), lot_state = null, lot_person = null, lot_pot = null,
    lot_base = null, lot_price = null, lot_leader = null, lot_ends_at = null, next_at = null, pick_turn = null, pick_ends_at = null
    where season_id = p_season;
  perform auction_note(p_season, 'done', 'Auction complete. Seed revealed: ' || sd || '. Anyone can check the draw.');
end $$;

-- Pick round: auto-sales first, then the next team in the order with an open slot and a legal pick (60 s).
create or replace function auction_pick_next(p_season uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  a auctions; p record; tk int[]; moved boolean; k int; tid uuid; ti int; nord int;
begin
  loop
    moved := false;
    for p in select * from auction_players where season_id = p_season and team_id is null order by rank loop
      tk := auction_takers(p_season, p.person_id);
      if cardinality(tk) = 1 then
        perform auction_sell(p_season, tk[1], p.person_id, p.base_price, 'auto'); moved := true;
      end if;
    end loop;
    exit when not moved;
  end loop;
  if not exists (select 1 from auction_players where season_id = p_season and team_id is null) then
    perform auction_finish(p_season); return;
  end if;
  select * into a from auctions where season_id = p_season;
  nord := cardinality(a.pick_order);
  for k in 1..nord loop
    ti := ((coalesce(a.pick_turn, 0) + k - 1) % nord) + 1;
    tid := a.pick_order[ti];
    if exists (select 1 from auction_players ap join auction_teams t on t.team_id = tid
               where ap.season_id = p_season and ap.team_id is null and auction_can_take(p_season, t.idx, ap.person_id)) then
      update auctions set pick_turn = ti, pick_no = pick_no + 1, pick_ends_at = clock_timestamp() + interval '60 seconds'
        where season_id = p_season;
      return;
    end if;
  end loop;
  update auctions set status = 'paused', paused_at = clock_timestamp(), pick_turn = null, pick_ends_at = null where season_id = p_season;
  perform auction_note(p_season, 'stuck', 'No team has a legal pick, but players are left. The auction is paused. Hosts: check the pots and the wallets.');
end $$;

-- Draw the next lot (or move to round 2, the pick round, or the end).
create or replace function auction_draw(p_season uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  a auctions; sd text; lft int[]; st int[]; np record; cand uuid[]; nc int; ix int; prev bigint; pid uuid; ap auction_players;
  tk int[]; nm text; ord uuid[];
begin
  select * into a from auctions where season_id = p_season for update;
  sd := (select seed from auction_secrets where season_id = p_season);
  loop
    if a.phase = 'pick' then perform auction_pick_next(p_season); return; end if;
    select array_agg(c order by i) into lft from (select p.i, (select count(*)::int from auction_players x where x.season_id = p_season
      and x.pot = substr('ABCD', p.i, 1) and case when a.phase = 'r1' then not x.r1_drawn else x.r2_eligible and not x.r2_drawn end) c
      from generate_series(1, 4) p(i)) z;
    select array_agg(c order by i) into st from (select p.i, (select count(*)::int from auction_players x where x.season_id = p_season
      and x.pot = substr('ABCD', p.i, 1) and (a.phase = 'r1' or x.r2_eligible)) c from generate_series(1, 4) p(i)) z;
    select * into np from auction_next_pot(a.grp, a.batch_n, a.last_ab, a.last_cd, lft, st);
    exit when np.pot is not null;
    -- round over
    if a.phase = 'r1' and exists (select 1 from auction_players where season_id = p_season and team_id is null) then
      update auction_players set r2_eligible = true where season_id = p_season and team_id is null;
      update auctions set phase = 'r2', grp = 1, batch_n = 0, last_ab = null, last_cd = null where season_id = p_season;
      perform auction_note(p_season, 'round2', 'Round 2: ' || (select count(*) from auction_players where season_id = p_season and r2_eligible)
        || ' players without a bid come up again at their base price.');
    elsif exists (select 1 from auction_players where season_id = p_season and team_id is null) then
      select array_agg(team_id order by auction_h(sd || ':order:' || idx), idx) into ord from auction_teams where season_id = p_season;
      update auctions set phase = 'pick', pick_order = ord, pick_turn = 0, lot_state = null, lot_person = null, lot_pot = null,
        lot_base = null, lot_price = null, lot_leader = null, lot_ends_at = null, next_at = null where season_id = p_season;
      perform auction_note(p_season, 'pickorder', 'Pick round. Order: ' || (select string_agg(auction_team_name(t.idx), ', ' order by o.i)
        from unnest(ord) with ordinality o(tid, i) join auction_teams t on t.team_id = o.tid) || '. 60 seconds per pick, base price.');
    else
      perform auction_finish(p_season); return;
    end if;
    select * into a from auctions where season_id = p_season;
  end loop;

  select array_agg(person_id order by rank) into cand from auction_players where season_id = p_season and pot = np.pot
    and case when a.phase = 'r1' then not r1_drawn else r2_eligible and not r2_drawn end;
  nc := cardinality(cand);
  prev := auction_ms(case when a.lot_no = 0 then a.started_at else a.lot_closed_at end);
  ix := (auction_h(sd || ':' || (a.lot_no + 1) || ':' || prev) % nc)::int;
  pid := cand[ix + 1];
  select * into ap from auction_players where season_id = p_season and person_id = pid;
  select name into nm from people where id = pid;
  if a.phase = 'r1' then update auction_players set r1_drawn = true where season_id = p_season and person_id = pid;
  else update auction_players set r2_drawn = true where season_id = p_season and person_id = pid; end if;
  update auctions set lot_no = lot_no + 1, grp = np.grp, batch_n = np.batch_n,
    last_ab = case when np.pot in ('A', 'B') then np.pot else last_ab end, last_cd = case when np.pot in ('C', 'D') then np.pot else last_cd end,
    lot_person = pid, lot_pot = np.pot, lot_base = ap.base_price, lot_price = null, lot_leader = null, lot_result = null,
    lot_state = 'bidding', lot_ends_at = clock_timestamp() + interval '15 seconds', lot_closed_at = null, next_at = null
    where season_id = p_season;
  insert into auction_log (season_id, kind, lot_no, phase, pot, person_id, price, n, idx, prev_ms, detail)
    values (p_season, 'draw', a.lot_no + 1, a.phase, np.pot, pid, ap.base_price, nc, ix, prev,
            'Lot ' || (a.lot_no + 1) || ': ' || nm || ' (pot ' || np.pot || ', base ' || ap.base_price || '). Drawn ' || (ix + 1) || ' of ' || nc || '.');
  tk := auction_takers(p_season, pid);
  if cardinality(tk) = 1 then
    perform auction_sell(p_season, tk[1], pid, ap.base_price, 'auto');
    perform auction_close(p_season, 'auto');
  elsif cardinality(tk) = 0 then
    perform auction_close(p_season, 'nobid');
  end if;
end $$;

-- Close the lot: result, close time (used by the next draw), 5 s to show it.
create or replace function auction_close(p_season uuid, p_result text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare a auctions; t timestamptz := clock_timestamp(); nm text;
begin
  select * into a from auctions where season_id = p_season;
  select name into nm from people where id = a.lot_person;
  update auctions set lot_state = 'closed', lot_result = p_result, lot_closed_at = t, lot_ends_at = null,
    next_at = t + interval '5 seconds' where season_id = p_season;
  insert into auction_log (season_id, kind, lot_no, phase, pot, person_id, team_id, price, close_ms, detail)
    values (p_season, 'close', a.lot_no, a.phase, a.lot_pot, a.lot_person, case when p_result = 'sold' then a.lot_leader end,
            case when p_result = 'sold' then a.lot_price end, auction_ms(t),
            'Lot ' || a.lot_no || ' closed: ' || nm || case p_result when 'sold' then ' sold.' when 'auto' then ' auto-sold.'
              else case when a.phase = 'r1' then ' no bid; Round 2.' else ' no bid; pick round.' end end);
end $$;

-- Advance the clock: close a lot whose clock ended, draw the next lot, or time out a pick. Anyone may call it;
-- it acts only when the server clock says so.
create or replace function auction_tick(p_season uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare a auctions; i int := 0; c record; tid uuid; ti int; tie int; ix int; pid uuid;
begin
  perform set_config('spl.auction', '1', true);
  select * into a from auctions where season_id = p_season for update;
  if not found then return; end if;
  while a.status = 'live' and i < 20 loop
    i := i + 1;
    if a.phase <> 'pick' and a.lot_state = 'bidding' and clock_timestamp() >= a.lot_ends_at then
      if a.lot_leader is not null then
        perform auction_sell(p_season, (select idx from auction_teams where team_id = a.lot_leader), a.lot_person, a.lot_price, 'bid');
        perform auction_close(p_season, 'sold');
      else
        perform auction_close(p_season, 'nobid');
      end if;
    elsif a.phase <> 'pick' and a.lot_state = 'closed' and clock_timestamp() >= a.next_at then
      perform auction_draw(p_season);
    elsif a.phase = 'pick' and a.pick_turn is not null and clock_timestamp() >= a.pick_ends_at then
      tid := a.pick_order[a.pick_turn];
      select idx into ti from auction_teams where team_id = tid;
      -- cheapest legal player; tie: seeded draw over the tied players in rank order
      select count(*) into tie from auction_players ap where ap.season_id = p_season and ap.team_id is null
        and auction_can_take(p_season, ti, ap.person_id)
        and ap.base_price = (select min(base_price) from auction_players x where x.season_id = p_season and x.team_id is null and auction_can_take(p_season, ti, x.person_id));
      ix := (auction_h((select seed from auction_secrets where season_id = p_season) || ':pick:' || a.pick_no) % greatest(tie, 1))::int;
      select ap.person_id into pid from auction_players ap where ap.season_id = p_season and ap.team_id is null
        and auction_can_take(p_season, ti, ap.person_id)
        and ap.base_price = (select min(base_price) from auction_players x where x.season_id = p_season and x.team_id is null and auction_can_take(p_season, ti, x.person_id))
        order by ap.rank offset ix limit 1;
      insert into auction_log (season_id, kind, phase, team_id, person_id, n, idx, detail)
        values (p_season, 'timeout', 'pick', tid, pid, tie, ix, 'Pick ' || a.pick_no || ': ' || auction_team_name(ti) || ' ran out of time. Cheapest legal player: '
          || (select name from people where id = pid) || case when tie > 1 then ' (drawn ' || (ix + 1) || ' of ' || tie || ' at the same price).' else '.' end);
      perform auction_sell(p_season, ti, pid, (select base_price from auction_players where season_id = p_season and person_id = pid), 'timeout');
      perform auction_pick_next(p_season);
    else
      exit;
    end if;
    select * into a from auctions where season_id = p_season;
  end loop;
  if i > 1 or (i = 1 and a.status <> 'live') then perform auction_bump(p_season); end if;
end $$;

-- ---- phase 3: teams from captains

create or replace function auction_create_teams(p_season uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  c record; tid uuid; sd text; n int := 0; bad text;
begin
  select string_agg(label, '; ' order by item) into bad from seed_start_check(p_season) where not ok;
  if bad is not null then raise exception 'The start check fails: %.', bad; end if;
  perform set_config('spl.auction', '1', true);
  for c in select x.team, x.person_id, x.pot, x.wallet_ab, x.wallet_cd, st.rating from seed_teams(p_season) x join seed_table(p_season) st on st.person_id = x.person_id order by x.team loop
    insert into teams (season_id, name) values (p_season, auction_team_name(c.team)) returning id into tid;
    insert into season_players (season_id, person_id, team_id, pot, rating, rating_at)
      values (p_season, c.person_id, tid, c.pot, case when c.rating between 400 and 3500 then c.rating end, now());
    update teams set captain_id = c.person_id where id = tid;
    insert into auction_teams (team_id, season_id, idx, start_ab, start_cd, wallet_ab, wallet_cd)
      values (tid, p_season, c.team, c.wallet_ab, c.wallet_cd, c.wallet_ab, c.wallet_cd);
    n := n + 1;
  end loop;
  insert into auction_players (season_id, person_id, rank, pot, base_price, rating)
    select p_season, st.person_id, st.rank, st.pot, st.base_price, st.rating from seed_table(p_season) st where st.captain_pick is distinct from 'yes';
  sd := encode(sha256(convert_to(gen_random_uuid()::text || gen_random_uuid()::text || clock_timestamp()::text, 'UTF8')), 'hex');
  insert into auction_secrets (season_id, seed) values (p_season, sd)
    on conflict (season_id) do update set seed = excluded.seed;
  insert into auctions (season_id, seed_hash) values (p_season, encode(sha256(convert_to(sd, 'UTF8')), 'hex'));
  perform seed_note(p_season, null, 'teams', n || ' teams created from the captains. Seeding is fixed.');
  perform auction_note(p_season, 'teams', n || ' teams created. Seed hash: ' || (select seed_hash from auctions where season_id = p_season) || '.');
end $$;

-- Undo the teams before the auction starts (public reason). Seeding opens again.
create or replace function auction_undo_teams(p_season uuid, p_reason text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare s seasons := require_entry_host(p_season); a auctions;
begin
  select * into a from auctions where season_id = p_season;
  if not found then raise exception 'There are no auction teams to undo.'; end if;
  if a.status <> 'ready' then raise exception 'The auction has started. The teams cannot be undone.'; end if;
  if length(trim(coalesce(p_reason, ''))) < 5 then raise exception 'Give a reason (at least 5 characters). It is shown to everyone.'; end if;
  perform set_config('spl.auction', '1', true);
  delete from auction_log where season_id = p_season;
  delete from auctions where season_id = p_season;
  delete from auction_secrets where season_id = p_season;
  delete from auction_players where season_id = p_season;
  delete from teams where season_id = p_season;   -- auction_teams and season_players go with them
  perform seed_note(p_season, null, 'teams', 'Teams undone. Seeding is open again.', trim(p_reason));
end $$;

-- ---- phase 4: live auction

create or replace function require_auction_host(p_season uuid) returns auctions
language plpgsql volatile security definer set search_path = public as $$
declare a auctions;
begin
  if not is_host(p_season) then raise exception 'Only a host of this season can do this.'; end if;
  select * into a from auctions where season_id = p_season for update;
  if not found then raise exception 'Create the teams first.'; end if;
  return a;
end $$;

create or replace function auction_start(p_season uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare a auctions := require_auction_host(p_season); t timestamptz := clock_timestamp();
begin
  if a.status <> 'ready' then raise exception 'The auction has already started.'; end if;
  perform set_config('spl.auction', '1', true);
  update auctions set status = 'live', started_at = t where season_id = p_season;
  insert into auction_log (season_id, kind, phase, close_ms, detail, by_name)
    values (p_season, 'start', 'r1', auction_ms(t), 'Auction started. Seed hash: ' || a.seed_hash || '.', seed_actor());
  perform auction_draw(p_season);
  perform auction_bump(p_season);
end $$;

create or replace function auction_pause(p_season uuid, p_on boolean) returns void
language plpgsql volatile security definer set search_path = public as $$
declare a auctions := require_auction_host(p_season); d interval;
begin
  if p_on then
    if a.status <> 'live' then raise exception 'The auction is not running.'; end if;
    update auctions set status = 'paused', paused_at = clock_timestamp() where season_id = p_season;
    perform auction_note(p_season, 'pause', 'Auction paused.', a.lot_no);
  else
    if a.status <> 'paused' then raise exception 'The auction is not paused.'; end if;
    d := clock_timestamp() - a.paused_at;
    update auctions set status = 'live', paused_at = null, lot_ends_at = lot_ends_at + d, next_at = next_at + d, pick_ends_at = pick_ends_at + d
      where season_id = p_season;
    perform auction_note(p_season, 'resume', 'Auction resumed.', a.lot_no);
    if a.phase = 'pick' and a.pick_turn is null then perform auction_pick_next(p_season); end if;
  end if;
  perform auction_bump(p_season);
end $$;

-- Undo the last sale before the next lot: money and spill-over back, the same player comes up again at base price.
create or replace function auction_undo(p_season uuid, p_reason text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare a auctions := require_auction_host(p_season); ap auction_players; nm text;
begin
  if length(trim(coalesce(p_reason, ''))) < 5 then raise exception 'Give a reason (at least 5 characters). It is shown to everyone.'; end if;
  if a.status not in ('live', 'paused') or a.phase = 'pick' or a.lot_state is distinct from 'closed' or a.lot_result is distinct from 'sold' then
    raise exception 'Only the last sale can be undone, before the next lot.';
  end if;
  perform set_config('spl.auction', '1', true);
  select * into ap from auction_players where season_id = p_season and person_id = a.lot_person;
  update auction_teams set wallet_ab = wallet_ab + ap.spill_ab - ap.spill_cd, wallet_cd = wallet_cd + ap.spill_cd - ap.spill_ab where team_id = ap.team_id;
  if ap.pot in ('A', 'B') then update auction_teams set wallet_ab = wallet_ab + ap.price where team_id = ap.team_id;
  else update auction_teams set wallet_cd = wallet_cd + ap.price where team_id = ap.team_id; end if;
  delete from season_players where season_id = p_season and person_id = ap.person_id;
  update auction_players set team_id = null, price = null, how = null, lot_no = null, sold_at = null, spill_ab = 0, spill_cd = 0
    where season_id = p_season and person_id = ap.person_id;
  update auction_bids set void = true where season_id = p_season and lot_no = a.lot_no;
  update auctions set lot_state = 'bidding', lot_result = null, lot_price = null, lot_leader = null, lot_closed_at = null, next_at = null,
    lot_ends_at = coalesce(paused_at, clock_timestamp()) + interval '15 seconds' where season_id = p_season;
  select name into nm from people where id = ap.person_id;
  perform auction_note(p_season, 'undo', 'Sale undone: ' || nm || ' (' || ap.price || '). He comes up again at ' || ap.base_price || '.',
    a.lot_no, ap.person_id, ap.team_id, ap.price, trim(p_reason));
  perform auction_bump(p_season);
end $$;

-- A bid. The captain (or vice-captain) of the team, or a host for any team (logged with his name).
-- p_amount must be the next price: the base price for the first bid, then + one step.
create or replace function auction_bid(p_season uuid, p_team uuid, p_amount bigint) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  a auctions; t teams; atm auction_teams; me uuid := my_person_id(); need bigint; mx bigint; nm text;
begin
  perform auction_tick(p_season);
  select * into a from auctions where season_id = p_season for update;
  if not found or a.status <> 'live' then raise exception 'The auction is not running.'; end if;
  select * into t from teams where id = p_team and season_id = p_season;
  if not found then raise exception 'Team not found.'; end if;
  if not coalesce(me = t.captain_id or me = t.vice_captain_id, false) and not is_host(p_season) then
    raise exception 'Only the captain of % can bid for it.', t.name;
  end if;
  if a.phase = 'pick' or a.lot_state is distinct from 'bidding' or clock_timestamp() >= a.lot_ends_at then
    raise exception 'Too late: this lot is closed.';
  end if;
  if a.lot_leader = p_team then raise exception '% already leads.', t.name; end if;
  need := case when a.lot_price is null then a.lot_base else a.lot_price + case when a.lot_pot in ('A', 'B') then 25000 else 20000 end end;
  if p_amount is distinct from need then raise exception 'The price is now %. Bid again.', need; end if;
  select * into atm from auction_teams where team_id = p_team;
  mx := auction_max_bid(p_season, atm.idx, a.lot_person);
  if mx is null then
    raise exception '%', coalesce((select 'Pot ' || a.lot_pot || ': ' || l || ' left, ' || w || ' teams still need one. ' || t.name || ' cannot take another.'
      from (select (select count(*) from auction_players where season_id = p_season and pot = a.lot_pot and team_id is null) l,
                   (select count(*) from auction_teams x where x.season_id = p_season and not exists (
                      select 1 from season_players sp where sp.team_id = x.team_id and sp.pot = a.lot_pot and sp.left_round is null)) w) z),
      t.name || ' cannot take this player.');
  end if;
  if p_amount > mx then raise exception 'Above the max bid of % (%).', t.name, mx; end if;
  select coalesce((select name from people where id = me), seed_actor()) into nm;
  insert into auction_bids (season_id, lot_no, person_id, team_id, amount, by_name) values (p_season, a.lot_no, a.lot_person, p_team, p_amount, nm);
  update auctions set lot_price = p_amount, lot_leader = p_team, lot_ends_at = clock_timestamp() + interval '15 seconds', version = version + 1
    where season_id = p_season;
end $$;

-- Pick round: the team whose turn it is picks a player at his base price.
create or replace function auction_pick(p_season uuid, p_team uuid, p_person uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare a auctions; t teams; atm auction_teams; me uuid := my_person_id(); ap auction_players; host boolean := is_host(p_season);
begin
  perform auction_tick(p_season);
  select * into a from auctions where season_id = p_season for update;
  if not found or a.status <> 'live' or a.phase <> 'pick' or a.pick_turn is null then raise exception 'No pick is open.'; end if;
  select * into t from teams where id = p_team and season_id = p_season;
  if not found then raise exception 'Team not found.'; end if;
  if not coalesce(me = t.captain_id or me = t.vice_captain_id, false) and not host then raise exception 'Only the captain of % can pick for it.', t.name; end if;
  if a.pick_order[a.pick_turn] <> p_team then raise exception 'It is not the turn of %.', t.name; end if;
  select * into atm from auction_teams where team_id = p_team;
  select * into ap from auction_players where season_id = p_season and person_id = p_person and team_id is null;
  if not found then raise exception 'This player is not available.'; end if;
  if not auction_can_take(p_season, atm.idx, p_person) then raise exception '% cannot take this player (team shape, pot guard or wallet).', t.name; end if;
  perform auction_sell(p_season, atm.idx, p_person, ap.base_price, 'pick');
  perform auction_pick_next(p_season);
  perform auction_bump(p_season);
end $$;

-- Everything a screen needs, in one call. It advances the clock first.
create or replace function auction_state(p_season uuid) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare a auctions; cnt int[]; nt int; half int; r jsonb;
begin
  perform auction_tick(p_season);
  select * into a from auctions where season_id = p_season;
  if not found then return null; end if;
  cnt := auction_cnt(p_season); nt := cardinality(cnt) / 4;
  half := (select team_size / 2 from seasons where id = p_season);
  select jsonb_build_object(
    'auction', to_jsonb(a),
    'now', clock_timestamp(),
    'lot', case when a.lot_person is not null then (select jsonb_build_object('person_id', p.id, 'name', p.name, 'lichess', p.lichess,
             'rank', ap.rank, 'rating', ap.rating, 'pot', ap.pot, 'base', ap.base_price,
             'next_bid', case when a.lot_price is null then a.lot_base else a.lot_price + case when a.lot_pot in ('A', 'B') then 25000 else 20000 end end)
             from people p join auction_players ap on ap.person_id = p.id and ap.season_id = p_season where p.id = a.lot_person) end,
    'bids', coalesce((select jsonb_agg(jsonb_build_object('team_id', b.team_id, 'amount', b.amount, 'at', b.at, 'by', b.by_name) order by b.id desc)
             from auction_bids b where b.season_id = p_season and b.lot_no = a.lot_no and not b.void), '[]'),
    'teams', (select jsonb_agg(jsonb_build_object(
             'team_id', t.team_id, 'idx', t.idx, 'name', tm.name, 'captain_id', tm.captain_id,
             'captain', (select name from people where id = tm.captain_id),
             'wallet_ab', t.wallet_ab, 'wallet_cd', t.wallet_cd, 'start_ab', t.start_ab, 'start_cd', t.start_cd,
             'cnt', jsonb_build_array(cnt[(t.idx - 1) * 4 + 1], cnt[(t.idx - 1) * 4 + 2], cnt[(t.idx - 1) * 4 + 3], cnt[(t.idx - 1) * 4 + 4]),
             'reserve_ab', safe_reserve(cnt, nt, t.idx, 1, half, auction_bases(p_season, 'A', null), auction_bases(p_season, 'B', null), auction_bases(p_season, 'C', null), auction_bases(p_season, 'D', null)),
             'reserve_cd', safe_reserve(cnt, nt, t.idx, 2, half, auction_bases(p_season, 'A', null), auction_bases(p_season, 'B', null), auction_bases(p_season, 'C', null), auction_bases(p_season, 'D', null)),
             'max_bid', case when a.lot_state = 'bidding' and a.phase <> 'pick' then auction_max_bid(p_season, t.idx, a.lot_person) end,
             'avg_rating', (select round(avg(sp.rating)) from season_players sp where sp.team_id = t.team_id and sp.left_round is null),
             'players', (select jsonb_agg(jsonb_build_object('person_id', sp.person_id, 'name', p.name, 'pot', sp.pot, 'rating', sp.rating,
                          'price', x.price, 'how', coalesce(x.how, 'captain')) order by sp.pot, x.lot_no nulls first)
                        from season_players sp join people p on p.id = sp.person_id
                        left join auction_players x on x.season_id = p_season and x.person_id = sp.person_id
                        where sp.team_id = t.team_id and sp.left_round is null)) order by t.idx)
             from auction_teams t join teams tm on tm.id = t.team_id where t.season_id = p_season),
    'pots', (select jsonb_agg(jsonb_build_object('pot', z.pot, 'left', z.lft,
             'need', (select count(*) from auction_teams x where x.season_id = p_season and cnt[(x.idx - 1) * 4 + z.i] = 0),
             'spare', z.lft - (select count(*) from auction_teams x where x.season_id = p_season and cnt[(x.idx - 1) * 4 + z.i] = 0),
             'bases', auction_bases(p_season, z.pot, null)) order by z.i)
             from (select p.i, substr('ABCD', p.i, 1) as pot,
                          (select count(*)::int from auction_players x where x.season_id = p_season and x.pot = substr('ABCD', p.i, 1) and x.team_id is null) as lft
                   from generate_series(1, 4) p(i)) z),
    'unsold', coalesce((select jsonb_agg(jsonb_build_object('person_id', x.person_id, 'name', p.name, 'pot', x.pot, 'rank', x.rank,
             'rating', x.rating, 'base', x.base_price, 'r1_drawn', x.r1_drawn, 'r2_eligible', x.r2_eligible, 'r2_drawn', x.r2_drawn,
             'takers', case when a.phase = 'pick' then auction_takers(p_season, x.person_id) end) order by x.rank)
             from auction_players x join people p on p.id = x.person_id where x.season_id = p_season and x.team_id is null), '[]')
  ) into r;
  return r;
end $$;

revoke execute on function auction_create_teams(uuid), auction_undo_teams(uuid, text), auction_start(uuid), auction_pause(uuid, boolean),
  auction_undo(uuid, text), auction_bid(uuid, uuid, bigint), auction_pick(uuid, uuid, uuid), require_auction_host(uuid),
  auction_sell(uuid, int, uuid, bigint, text), auction_draw(uuid), auction_close(uuid, text), auction_finish(uuid), auction_pick_next(uuid),
  auction_note(uuid, text, text, int, uuid, uuid, bigint, text), auction_bump(uuid) from public, anon, authenticated;
grant execute on function auction_create_teams(uuid), auction_undo_teams(uuid, text), auction_start(uuid), auction_pause(uuid, boolean),
  auction_undo(uuid, text), auction_bid(uuid, uuid, bigint), auction_pick(uuid, uuid, uuid) to authenticated;
grant execute on function auction_state(uuid), auction_tick(uuid), auction_h(text), auction_max_bid(uuid, int, uuid),
  auction_next_pot(int, int, char, char, int[], int[]) to anon, authenticated;

-- 018: vice-captain volunteering (IH-4; user decisions 15 Dec 2026). Safe to run twice.
--   * Two ways to set a vice-captain. A player on the team volunteers and the captain or a host confirms one volunteer.
--     Or the captain names any eligible teammate, with no volunteer needed. The host's Setup control stays.
--   * Eligible: an active player on the team (left_round is null), not the captain, not a host or organizer of the season.
--     The existing triggers guard_captain and guard_host_not_captain enforce this. These functions do not repeat them.
--   * The captain or a host may replace or clear the vice-captain. The vice-captain may step down (clear himself).
--     The vice-captain may not name, confirm or replace a vice-captain. is_captain() gives the vice-captain captain
--     rights, so these functions check teams.captain_id, not is_captain().
--   * Window: from the end of the auction (or any time, for a season without an auction) until the season is completed.
--     While an auction is ready, live or paused, nobody volunteers and guard_auction refuses set_vice. A host keeps his rights in a completed season.
--   * A player may withdraw his own volunteer flag. A confirmed volunteer's row is deleted. The row of a player
--     who left the team stays, and vice_volunteer_list() ignores it.
--   * Who sees the volunteers: the captain, the vice-captain and the hosts see all of them. A player sees only himself.

create table if not exists vice_volunteers (
  team_id uuid not null references teams on delete cascade,
  person_id uuid not null references people on delete cascade,
  created_at timestamptz not null default now(),
  primary key (team_id, person_id)
);
alter table vice_volunteers enable row level security;
-- No policy: nobody reads or writes the table directly. Access is through the three functions below (volunteer_vice, set_vice, vice_volunteer_list).
revoke all on vice_volunteers from anon, authenticated;

-- A player volunteers (p_on true) or withdraws (p_on false).
create or replace function volunteer_vice(p_team uuid, p_on boolean) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  me uuid := my_person_id();
  t teams;
  s seasons;
begin
  if me is null then raise exception 'Register as a player first.'; end if;
  select * into t from teams where id = p_team;
  if not found then raise exception 'Team not found.'; end if;
  select * into s from seasons where id = t.season_id;
  if s.status = 'completed' then raise exception 'This season is completed.'; end if;
  if exists (select 1 from auctions where season_id = t.season_id and status in ('ready', 'live', 'paused')) then
    raise exception 'The auction is not finished. Volunteer after the auction.';
  end if;
  if not coalesce(p_on, false) then
    delete from vice_volunteers where team_id = p_team and person_id = me;
    return;
  end if;
  if not exists (select 1 from season_players where team_id = p_team and person_id = me and left_round is null) then
    raise exception 'You are not a player on this team.';
  end if;
  if me = t.captain_id then raise exception 'The captain cannot be the vice-captain.'; end if;
  if me = t.vice_captain_id then raise exception 'You are already the vice-captain.'; end if;
  if person_hosts(t.season_id, me) then raise exception 'A host or organizer cannot be a vice-captain.'; end if;
  insert into vice_volunteers (team_id, person_id) values (p_team, me) on conflict do nothing;
end $$;

-- Name, confirm, replace or clear the vice-captain. p_person null clears.
-- The captain or a host may do all of it. The vice-captain may only clear himself (step down).
create or replace function set_vice(p_team uuid, p_person uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  me uuid := my_person_id();
  t teams;
  host boolean;
begin
  select * into t from teams where id = p_team;
  if not found then raise exception 'Team not found.'; end if;
  host := is_host(t.season_id);
  if not host and me is null then raise exception 'Register as a player first.'; end if;
  if not host and exists (select 1 from seasons where id = t.season_id and status = 'completed') then
    raise exception 'This season is completed. Only a host can change it.';
  end if;
  if not host and me is distinct from t.captain_id then
    if p_person is null and me = t.vice_captain_id then
      null; -- the vice-captain steps down
    else
      raise exception 'Only the captain or a host can name the vice-captain. The vice-captain can only step down.';
    end if;
  end if;
  -- guard_captain and guard_host_not_captain check the player. guard_auction refuses the change while an auction is ready, live or paused.
  update teams set vice_captain_id = p_person where id = p_team;
  if p_person is not null then
    delete from vice_volunteers where team_id = p_team and person_id = p_person;
  end if;
end $$;

-- vice_volunteer_list: volunteers of one team who still play on it and are not the vice-captain.
-- Captain, vice-captain and hosts see all. Any other caller sees only his own row.
create or replace function vice_volunteer_list(p_team uuid) returns table (person_id uuid, name text, lichess text, is_me boolean)
language plpgsql stable security definer set search_path = public as $$
declare
  me uuid := my_person_id();
  t teams;
  see_all boolean;
begin
  select * into t from teams where id = p_team;
  if not found then return; end if;
  see_all := is_host(t.season_id) or (me is not null and me in (t.captain_id, t.vice_captain_id));
  return query
    select v.person_id, p.name, p.lichess, v.person_id = me
    from vice_volunteers v join people p on p.id = v.person_id
    join season_players sp on sp.team_id = v.team_id and sp.person_id = v.person_id and sp.left_round is null
    where v.team_id = p_team and v.person_id is distinct from t.vice_captain_id and (see_all or v.person_id = me)
    order by v.created_at, p.name;
end $$;

revoke execute on function volunteer_vice(uuid, boolean), set_vice(uuid, uuid), vice_volunteer_list(uuid) from public, anon;
grant execute on function volunteer_vice(uuid, boolean), set_vice(uuid, uuid), vice_volunteer_list(uuid) to authenticated;

-- 019: team rename (auction phase 5, AU-2; rule from part 17 §61.11 and part 19 §79.2). Safe to run twice.
--   * The captain renames his team once. A host or organizer renames it any number of times. The vice-captain cannot.
--     is_captain() gives the vice-captain captain rights, so rename_team checks teams.captain_id, not is_captain().
--   * Window: from the end of the auction (or any time, for a season without an auction) until the season is completed.
--     While an auction is ready, live or paused, guard_auction refuses the change. A host keeps his rights in a completed season.
--   * Name (user decision 15 Dec 2026): spaces trimmed and collapsed, 3 to 25 characters, unique in the season
--     (case is ignored). Allowed: letters A-Z and a-z, digits, space, and - ' . & (no emoji; safe in bot messages).
--   * Every name change is logged in team_renames, which everyone can read. The trigger logs a host's direct
--     update of teams.name too, so no rename skips the log. A captain's own rename is marked by_captain;
--     a host's rename does not use the captain's one rename.

create table if not exists team_renames (
  id bigint generated always as identity primary key,
  team_id uuid not null references teams on delete cascade,
  season_id uuid not null references seasons on delete cascade,
  at timestamptz not null default clock_timestamp(),
  old_name text not null,
  new_name text not null,
  by_person uuid references people on delete set null,
  by_name text not null,
  by_captain boolean not null default false
);
create index if not exists team_renames_team on team_renames (team_id, id);
create index if not exists team_renames_season on team_renames (season_id, id);
alter table team_renames enable row level security;
drop policy if exists public_read on team_renames;
create policy public_read on team_renames for select to anon, authenticated using (true);
revoke insert, update, delete on team_renames from anon, authenticated;

-- Logs every name change of a team. rename_team sets spl.rename_captain = '1' for the captain's own rename.
create or replace function log_team_rename() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.name is distinct from old.name then
    insert into team_renames (team_id, season_id, old_name, new_name, by_person, by_name, by_captain)
    values (new.id, new.season_id, old.name, new.name, my_person_id(),
            case when current_setting('spl.auction', true) = '1' then 'Server' else seed_actor() end,
            coalesce(current_setting('spl.rename_captain', true), '') = '1');
  end if;
  return new;
end $$;
drop trigger if exists log_team_rename on teams;
create trigger log_team_rename after update of name on teams for each row execute function log_team_rename();

-- Rename a team. Returns the saved name.
create or replace function rename_team(p_team uuid, p_name text) returns text
language plpgsql volatile security definer set search_path = public as $$
declare
  me uuid := my_person_id();
  t teams;
  host boolean;
  nm text := regexp_replace(trim(coalesce(p_name, '')), '\s+', ' ', 'g');
begin
  select * into t from teams where id = p_team;
  if not found then raise exception 'Team not found.'; end if;
  host := is_host(t.season_id);
  if not host then
    if me is null then raise exception 'Register as a player first.'; end if;
    if me is distinct from t.captain_id then
      raise exception 'Only the captain or a host can rename the team.';
    end if;
    if exists (select 1 from seasons where id = t.season_id and status = 'completed') then
      raise exception 'This season is completed. Only a host can change it.';
    end if;
    if exists (select 1 from team_renames where team_id = p_team and by_captain) then
      raise exception 'The captain has already renamed this team once. Ask a host for another change.';
    end if;
  end if;
  if exists (select 1 from auctions where season_id = t.season_id and status in ('ready', 'live', 'paused')) then
    raise exception 'The auction is not finished. Rename the team after the auction.';
  end if;
  if char_length(nm) < 3 or char_length(nm) > 25 then
    raise exception 'A team name has 3 to 25 characters.';
  end if;
  if nm !~ '^[A-Za-z0-9 .&''-]+$' then
    raise exception 'A team name has only letters, digits, spaces and - '' . &';
  end if;
  if nm = t.name then raise exception 'The team already has this name.'; end if;
  if exists (select 1 from teams where season_id = t.season_id and id <> p_team and lower(name) = lower(nm)) then
    raise exception 'Another team in this season has this name.';
  end if;
  perform set_config('spl.rename_captain', case when host then '0' else '1' end, true);
  update teams set name = nm where id = p_team;
  perform set_config('spl.rename_captain', '0', true);
  return nm;
end $$;

revoke execute on function rename_team(uuid, text) from public, anon;
grant execute on function rename_team(uuid, text) to authenticated;

-- 020: playoff board points lock (PO-4; user decision 15 Dec 2026). Safe to run twice.
-- A host edits the playoff board points on Setup. The points lock when the first playoff match of the season
-- exists, so captains know the points before any playoff game (user decision 2026-12-15).
--   * Each point is from 0 to 20, in steps of 0.5.
--   * A change after the first playoff match (fixtures.round >= 100) is refused.
-- The team size trigger (seasons_playoff_points, migration 009) runs first and keeps one point per player.

create or replace function seasons_playoff_points_lock() returns trigger
language plpgsql set search_path = public as $$
begin
  if exists (select 1 from unnest(new.playoff_board_points) x
             where x is null or x < 0 or x > 20 or x * 2 <> trunc(x * 2)) then
    raise exception 'Each playoff board point is from 0 to 20, in steps of 0.5.';
  end if;
  if tg_op = 'UPDATE' and new.playoff_board_points is distinct from old.playoff_board_points
     and exists (select 1 from fixtures where season_id = new.id and round >= 100) then
    raise exception 'The playoffs have started, so the playoff board points are fixed.';
  end if;
  return new;
end $$;

drop trigger if exists seasons_playoff_points_lock on seasons;
create trigger seasons_playoff_points_lock before insert or update on seasons for each row execute function seasons_playoff_points_lock();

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

-- 022: checked results (BT-2; user decision 15 Dec 2026). Safe to run twice.
-- A member who is not a host posts a board result with the Lichess game link. The Edge Function report-result
-- reads the game on Lichess and calls record_checked_result() only if the game matches the board.
--   * report_result(): hosts keep it as before (link optional). Anyone else is refused, so a direct call cannot skip the check.
--   * record_checked_result(): service role only. Same board, lineup, window and season checks as report_result().
--   * results.game_id: one Lichess game gives one result (unique). results.checked_at: set when the server checked the game.
--   * A later change of the outcome that does not come from a check clears game_id and checked_at.

alter table results add column if not exists game_id text;
alter table results add column if not exists checked_at timestamptz;
alter table results drop constraint if exists results_game_id_check;
alter table results add constraint results_game_id_check check (game_id is null or game_id ~ '^[A-Za-z0-9]{8}$');
create unique index if not exists results_game_id_key on results (game_id) where game_id is not null;

create or replace function results_unverify() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.outcome is distinct from old.outcome and new.checked_at is not distinct from old.checked_at then
    new.game_id := null;
    new.checked_at := null;
  end if;
  return new;
end $$;
drop trigger if exists results_unverify on results;
create trigger results_unverify before update on results for each row execute function results_unverify();

create or replace function report_result(p_fixture uuid, p_board int, p_outcome text, p_url text default null) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  me uuid := my_person_id();
  admin boolean;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  admin := host_of_fixture(p_fixture);
  if not admin then
    raise exception 'Paste the Lichess game link. The app checks the game and saves the result.';
  end if;
  if p_board < 0 or p_board > (case when f.round >= 100 then (select team_size from seasons where id = f.season_id)
                                    else (select league_boards from seasons where id = f.season_id) end) - 1 then
    raise exception 'Pick a board.';
  end if;
  if (select count(*) from lineups where fixture_id = p_fixture) <> 2 then raise exception 'Both lineups must be in first.'; end if;
  if exists (select 1 from lineups where fixture_id = p_fixture and boards[p_board + 1] is null) then
    raise exception 'There is no game on this board.';
  end if;
  if coalesce(p_outcome, '') = '' then
    delete from results where fixture_id = p_fixture and board = p_board;
  else
    insert into results (fixture_id, board, outcome, game_url, reported_by, source)
    values (p_fixture, p_board, p_outcome, nullif(p_url, ''), me, 'app')
    on conflict (fixture_id, board) do update
      -- No new link: keep the old one, unless it was the link of a checked game with another outcome (review 2026-12-16).
      set outcome = excluded.outcome, game_url = coalesce(excluded.game_url, case when results.game_id is null then results.game_url end),
          reported_by = excluded.reported_by, reported_at = now(), source = 'app', note = null,
          game_id = null, checked_at = null;
  end if;
end $$;

-- Called by the Edge Function only (service role). The function has checked the game on Lichess.
create or replace function record_checked_result(p_fixture uuid, p_board int, p_outcome text, p_url text, p_game_id text, p_person uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  v_old text;
  v_n int;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  if not exists (select 1 from people where id = p_person) then raise exception 'Player not found.'; end if;
  if p_outcome is null or p_outcome not in ('H', 'A', 'D') then raise exception 'A checked result is a win or a draw.'; end if;
  if p_game_id is null or p_game_id !~ '^[A-Za-z0-9]{8}$' then raise exception 'The Lichess game link is not valid.'; end if;
  if p_url is null or p_url !~ '^https://lichess\.org/' then raise exception 'The Lichess game link is not valid.'; end if;
  if p_board < 0 or p_board > (case when f.round >= 100 then (select team_size from seasons where id = f.season_id)
                                    else (select league_boards from seasons where id = f.season_id) end) - 1 then
    raise exception 'Pick a board.';
  end if;
  if not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if (select count(*) from lineups where fixture_id = p_fixture) <> 2 then raise exception 'Both lineups must be in first.'; end if;
  if exists (select 1 from lineups where fixture_id = p_fixture and boards[p_board + 1] is null) then
    raise exception 'There is no game on this board.';
  end if;
  if results_close_at(p_fixture) is null then
    raise exception 'This round has no playing days yet. Ask a host to record this result.';
  end if;
  if now() >= results_close_at(p_fixture) then
    raise exception 'Results closed at 23:00 on the second playing day. Ask a host to record this result.';
  end if;
  if exists (select 1 from results where game_id = p_game_id and not (fixture_id = p_fixture and board = p_board)) then
    raise exception 'This Lichess game is already saved as another result.';
  end if;
  -- A checked result never replaces a result a host recorded, or one checked from another game (review 15 Dec 2026).
  select game_id into v_old from results where fixture_id = p_fixture and board = p_board;
  if found and v_old is null then
    raise exception 'This board already has a result that was not checked on Lichess. Ask a host to change it.';
  end if;
  if found and v_old <> p_game_id then
    raise exception 'This board already has a result from another Lichess game. Ask a host to change it.';
  end if;
  insert into results (fixture_id, board, outcome, game_url, reported_by, source, game_id, checked_at)
  values (p_fixture, p_board, p_outcome, p_url, p_person, 'app', p_game_id, clock_timestamp())
  on conflict (fixture_id, board) do update
    set outcome = excluded.outcome, game_url = excluded.game_url, reported_by = excluded.reported_by,
        reported_at = now(), source = 'app', note = null, game_id = excluded.game_id, checked_at = excluded.checked_at
    -- Atomic guard (review 2026-12-16): a host result saved after the check above is never replaced.
    -- ON CONFLICT locks the row and tests this against its latest version.
    where results.game_id = excluded.game_id;
  get diagnostics v_n = row_count;
  if v_n = 0 then
    raise exception 'This board got another result a moment ago. Ask a host to change it.';
  end if;
end $$;

revoke execute on function record_checked_result(uuid, int, text, text, text, uuid) from public, anon, authenticated;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function record_checked_result(uuid, int, text, text, text, uuid) to service_role;
  end if;
end $$;

-- 023: checked tiebreak results (BT-4; user decision 17 Dec 2026). Safe to run twice.
-- A member who is not a host posts a tiebreak game with the Lichess game link. The Edge Function report-result
-- (body field "tiebreak") reads the game on Lichess and calls record_checked_tiebreak() only if the game matches.
--   * report_tiebreak(): hosts keep it as before (no link). Anyone else is refused, so a direct call cannot skip the check.
--   * record_checked_tiebreak(): service role only. Same match, season and game-order checks as report_tiebreak().
--   * tiebreak_pair(): the two players of a tiebreak game (stored pick, else the single candidate). No writes.
--   * tiebreaks.game_id / checked_at / game_url / game_at: the checked Lichess game. One game gives one result.
--   * A later change of the outcome that does not come from a check clears the mark.
-- No time-window end: tiebreaks follow the last board, often after results close.

alter table tiebreaks add column if not exists game_id text;
alter table tiebreaks add column if not exists checked_at timestamptz;
alter table tiebreaks add column if not exists game_url text;
alter table tiebreaks add column if not exists game_at timestamptz;
alter table tiebreaks add column if not exists reported_by uuid references people;
alter table tiebreaks drop constraint if exists tiebreaks_game_id_check;
alter table tiebreaks add constraint tiebreaks_game_id_check check (game_id is null or game_id ~ '^[A-Za-z0-9]{8}$');
create unique index if not exists tiebreaks_game_id_key on tiebreaks (game_id) where game_id is not null;

create or replace function tiebreaks_unverify() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.outcome is distinct from old.outcome and new.checked_at is not distinct from old.checked_at then
    new.game_id := null;
    new.checked_at := null;
    new.game_url := null;
    new.game_at := null;
  end if;
  return new;
end $$;
drop trigger if exists tiebreaks_unverify on tiebreaks;
create trigger tiebreaks_unverify before update on tiebreaks for each row execute function tiebreaks_unverify();

-- The two players of tiebreak game p_game: the stored pick, else the only candidate of the team, else null.
create or replace function tiebreak_pair(p_fixture uuid, p_game int) returns table (home_person uuid, away_person uuid)
language plpgsql stable security definer set search_path = public as $$
declare
  f fixtures;
  t tiebreaks;
  h uuid;
  a uuid;
  c uuid[];
begin
  select * into f from fixtures where id = p_fixture;
  if not found then return; end if;
  select * into t from tiebreaks where fixture_id = p_fixture and game = p_game;
  h := t.home_person;
  a := t.away_person;
  if h is null then
    c := tiebreak_candidates(p_fixture, f.home_team, p_game);
    if cardinality(c) = 1 then h := c[1]; end if;
  end if;
  if a is null then
    c := tiebreak_candidates(p_fixture, f.away_team, p_game);
    if cardinality(c) = 1 then a := c[1]; end if;
  end if;
  return query select h, a;
end $$;

-- Hosts only (no link: forfeits and disputes). Rewritten from the live definition, so host_of_fixture() stays.
create or replace function report_tiebreak(p_fixture uuid, p_game int, p_outcome text) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  t tiebreaks;
  c uuid[];
  admin boolean;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  admin := host_of_fixture(p_fixture);
  if not admin then
    raise exception 'Paste the Lichess game link. The app checks the game and saves the result.';
  end if;
  if not tiebreak_open(p_fixture, p_game) then raise exception 'A tiebreak game is played only when a playoff match ends level and every earlier tiebreak game is drawn.'; end if;
  if coalesce(p_outcome, '') not in ('', 'H', 'D', 'A') then raise exception 'Unknown result.'; end if;
  insert into tiebreaks (fixture_id, game) values (p_fixture, p_game) on conflict do nothing;
  select * into t from tiebreaks where fixture_id = p_fixture and game = p_game;
  if t.home_person is null then
    c := tiebreak_candidates(p_fixture, f.home_team, p_game);
    if cardinality(c) = 1 then t.home_person := c[1]; end if;
  end if;
  if t.away_person is null then
    c := tiebreak_candidates(p_fixture, f.away_team, p_game);
    if cardinality(c) = 1 then t.away_person := c[1]; end if;
  end if;
  update tiebreaks set home_person = t.home_person, away_person = t.away_person where fixture_id = p_fixture and game = p_game;
  if t.home_person is null or t.away_person is null then
    raise exception 'A captain must pick the tiebreak player first: two or more players share the fewest league games.';
  end if;
  update tiebreaks set outcome = nullif(p_outcome, ''), reported_at = now(), reported_by = my_person_id(),
         game_id = null, checked_at = null, game_url = null, game_at = null
   where fixture_id = p_fixture and game = p_game;
end $$;

-- Called by the Edge Function (and the bot) only, with the service role. The game is checked on Lichess already.
-- p_game_at: Lichess createdAt of the game. The game must start after the previous tiebreak game of the match.
create or replace function record_checked_tiebreak(p_fixture uuid, p_game int, p_outcome text, p_url text, p_game_id text, p_game_at timestamptz, p_person uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  t tiebreaks;
  pr record;
  v_prev timestamptz;
  v_n int;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  if f.round < 100 then raise exception 'A tiebreak game is played only in a playoff match.'; end if;
  if not exists (select 1 from people where id = p_person) then raise exception 'Player not found.'; end if;
  if p_outcome is null or p_outcome not in ('H', 'A', 'D') then raise exception 'A checked result is a win or a draw.'; end if;
  if p_game_id is null or p_game_id !~ '^[A-Za-z0-9]{8}$' then raise exception 'The Lichess game link is not valid.'; end if;
  if p_url is null or p_url !~ '^https://lichess\.org/' then raise exception 'The Lichess game link is not valid.'; end if;
  if p_game_at is null then raise exception 'The Lichess game link is not valid.'; end if;
  if p_game is null or p_game < 0 then raise exception 'Pick a tiebreak game.'; end if;
  if not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if not exists (select 1 from rounds r where r.season_id = f.season_id and r.round = f.round and r.day1 is not null and r.day2 is not null) then
    raise exception 'This round has no playing days yet. Ask a host to record this result.';
  end if;
  if not tiebreak_open(p_fixture, p_game) then raise exception 'A tiebreak game is played only when a playoff match ends level and every earlier tiebreak game is drawn.'; end if;
  select * into pr from tiebreak_pair(p_fixture, p_game);
  if pr.home_person is null or pr.away_person is null then
    raise exception 'A captain must pick the tiebreak player first: two or more players share the fewest league games.';
  end if;
  if exists (select 1 from results where game_id = p_game_id)
     or exists (select 1 from tiebreaks where game_id = p_game_id and not (fixture_id = p_fixture and game = p_game)) then
    raise exception 'This Lichess game is already saved as another result.';
  end if;
  if p_game > 0 then
    select game_at into v_prev from tiebreaks where fixture_id = p_fixture and game = p_game - 1;
    if v_prev is not null and p_game_at <= v_prev then
      raise exception 'This game was played before the previous tiebreak game. Post the game that follows it.';
    end if;
  end if;
  -- A checked result never replaces a result a host recorded, or one checked from another game.
  select * into t from tiebreaks where fixture_id = p_fixture and game = p_game;
  if found and t.outcome is not null and t.game_id is null then
    raise exception 'This tiebreak game already has a result that was not checked on Lichess. Ask a host to change it.';
  end if;
  if found and t.outcome is not null and t.game_id <> p_game_id then
    raise exception 'This tiebreak game already has a result from another Lichess game. Ask a host to change it.';
  end if;
  insert into tiebreaks (fixture_id, game, home_person, away_person, outcome, reported_at, reported_by, game_id, checked_at, game_url, game_at)
  values (p_fixture, p_game, pr.home_person, pr.away_person, p_outcome, now(), p_person, p_game_id, clock_timestamp(), p_url, p_game_at)
  on conflict (fixture_id, game) do update
    set home_person = excluded.home_person, away_person = excluded.away_person, outcome = excluded.outcome,
        reported_at = now(), reported_by = excluded.reported_by, game_id = excluded.game_id,
        checked_at = excluded.checked_at, game_url = excluded.game_url, game_at = excluded.game_at
    -- Atomic guard: a host result saved after the check above is never replaced.
    -- ON CONFLICT locks the row and tests this against its latest version.
    where tiebreaks.outcome is null or tiebreaks.game_id = excluded.game_id;
  get diagnostics v_n = row_count;
  if v_n = 0 then
    raise exception 'This tiebreak game got another result a moment ago. Ask a host to change it.';
  end if;
end $$;

revoke execute on function record_checked_tiebreak(uuid, int, text, text, text, timestamptz, uuid) from public, anon, authenticated;
grant execute on function tiebreak_pair(uuid, int) to anon, authenticated;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function record_checked_tiebreak(uuid, int, text, text, text, timestamptz, uuid) to service_role;
    grant execute on function tiebreak_pair(uuid, int) to service_role;
  end if;
end $$;


-- 024: playoff colour balance by board points (PO-6; user decision 17 Dec 2026). Safe to run twice.
-- In a playoff match, the board points of a team's White boards must equal the board points of its Black boards.
-- League colours and league board points stay unchanged.
--   * default_playoff_points(p_size): board k = n - 0.5 (k - 1), with +0.5 on the last board for n = 6 and n = 10
--     (6 players: 6, 5.5, 5, 4.5, 4, 4, sum 29; 10 players: 10..6, 6, sum 78; 4, 8 and 12 unchanged).
--   * seasons.playoff_board_points default updated to '{6,5.5,5,4.5,4,4}'; seasons_playoff_points() trigger updated.
--   * Existing setup seasons without playoff matches still holding the old 6/10 default are updated to the new default.
--   * playoff_points_split_error(p_points): exact subset-sum check over doubled integer values; returns null when an
--     equal White/Black split exists, or an error naming the closest split (e.g. "No equal White/Black split: closest is 14 vs 14.5.").
--   * seasons_playoff_points_lock() refuses any insert or playoff-points change that has no exact White/Black split.

create or replace function default_playoff_points(p_size int) returns numeric[]
language sql immutable set search_path = public as $$
  select array_agg(
    ((p_size - 0.5 * (k - 1)) + case when p_size in (6, 10) and k = p_size then 0.5 else 0 end)::numeric
    order by k
  )
  from generate_series(1, p_size) k;
$$;

alter table seasons alter column playoff_board_points set default '{6,5.5,5,4.5,4,4}';

create or replace function seasons_playoff_points() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if new.team_size <> 6 and new.playoff_board_points = '{6,5.5,5,4.5,4,4}'::numeric[] then
      new.playoff_board_points := default_playoff_points(new.team_size);
    end if;
    if new.league_boards <> 4 and new.board_points = '{4,3.5,3,2.5}'::numeric[] then
      new.board_points := default_league_points(new.league_boards);
    end if;
  else
    if new.team_size is distinct from old.team_size then
      if new.league_boards is not distinct from old.league_boards and new.league_boards <> 4
         and not (new.team_size >= 8 and new.league_boards = new.team_size - 2) then
        new.league_boards := 4;
      end if;
      if new.playoff_board_points is not distinct from old.playoff_board_points then
        new.playoff_board_points := default_playoff_points(new.team_size);
      end if;
    end if;
    if new.league_boards is distinct from old.league_boards and new.board_points is not distinct from old.board_points then
      new.board_points := default_league_points(new.league_boards);
    end if;
  end if;
  return new;
end $$;

drop trigger if exists seasons_playoff_points on seasons;
create trigger seasons_playoff_points before insert or update on seasons for each row execute function seasons_playoff_points();

create or replace function playoff_points_split_error(p_points numeric[]) returns text
language plpgsql immutable set search_path = public as $$
declare
  n int := coalesce(cardinality(p_points), 0);
  w int[];
  v_total int := 0;
  v_bits varbit;
  v_half int;
  v_best int := 0;
  v_low text;
  v_high text;
  i int;
begin
  if n < 2 then
    return 'No equal White/Black split.';
  end if;
  for i in 1..n loop
    if p_points[i] is null or p_points[i] < 0 or p_points[i] > 20 or p_points[i] * 2 <> trunc(p_points[i] * 2) then
      return 'Each playoff board point is from 0 to 20, in steps of 0.5.';
    end if;
    w[i] := round(p_points[i] * 2)::int;
    v_total := v_total + w[i];
  end loop;
  if v_total = 0 then
    return null;
  end if;
  v_bits := set_bit(repeat('0', v_total + 1)::varbit, 0, 1);
  for i in 1..n loop
    if w[i] > 0 then
      v_bits := v_bits | (v_bits >> w[i]);
    end if;
  end loop;
  v_half := v_total / 2;
  if v_total % 2 = 0 and get_bit(v_bits, v_half) = 1 then
    return null;
  end if;
  for i in reverse v_half..0 loop
    if get_bit(v_bits, i) = 1 then
      v_best := i;
      exit;
    end if;
  end loop;
  v_low := case when v_best % 2 = 0 then (v_best / 2)::text else (v_best / 2)::text || '.5' end;
  v_high := case when (v_total - v_best) % 2 = 0 then ((v_total - v_best) / 2)::text else ((v_total - v_best) / 2)::text || '.5' end;
  return 'No equal White/Black split: closest is ' || v_low || ' vs ' || v_high || '.';
end $$;

create or replace function seasons_playoff_points_lock() returns trigger
language plpgsql set search_path = public as $$
declare
  v_err text;
begin
  if exists (select 1 from unnest(new.playoff_board_points) x
             where x is null or x < 0 or x > 20 or x * 2 <> trunc(x * 2)) then
    raise exception 'Each playoff board point is from 0 to 20, in steps of 0.5.';
  end if;
  if tg_op = 'UPDATE' and new.playoff_board_points is distinct from old.playoff_board_points
     and exists (select 1 from fixtures where season_id = new.id and round >= 100) then
    raise exception 'The playoffs have started, so the playoff board points are fixed.';
  end if;
  if (tg_op = 'INSERT' or new.playoff_board_points is distinct from old.playoff_board_points)
     and new.team_size in (4, 6, 8, 10, 12)
     and cardinality(new.playoff_board_points) = new.team_size then
    v_err := playoff_points_split_error(new.playoff_board_points);
    if v_err is not null then
      raise exception '%', v_err;
    end if;
  end if;
  return new;
end $$;

drop trigger if exists seasons_playoff_points_lock on seasons;
create trigger seasons_playoff_points_lock before insert or update on seasons for each row execute function seasons_playoff_points_lock();

update seasons s
   set playoff_board_points = default_playoff_points(s.team_size)
 where s.status = 'setup'
   and not exists (select 1 from fixtures f where f.season_id = s.id and f.round >= 100)
   and (
     (s.team_size = 6 and s.playoff_board_points = '{6,5.5,5,4.5,4,3.5}'::numeric[])
     or (s.team_size = 10 and s.playoff_board_points = '{10,9.5,9,8.5,8,7.5,7,6.5,6,5.5}'::numeric[])
   );

-- 025: disruption claims (RS-1/RS-2; user decision 17 Dec 2026). Safe to run twice.
-- Hosts settle disruption claims manually in the league Telegram group (10 full moves minimum; ±3.0 evaluation rule).
-- report_result() and report_tiebreak() keep their original signatures so earlier migration tests remain unambiguous.
--   * results.disrupted_by / tiebreaks.disrupted_by: nullable FK to teams(id) (on delete set null).
--   * tiebreaks_clear_disruption: clearing a tiebreak outcome also clears disrupted_by.
--   * report_result_with_disruption() / report_tiebreak_with_disruption(): save outcome and disrupted_by atomically.
--   * set_result_disruption() / set_tiebreak_disruption(): mark or clear disrupted_by on an existing result or tiebreak
--     without touching outcome or Lichess verification marks (so replayed games keep their Lichess check).

alter table results add column if not exists disrupted_by uuid references teams(id) on delete set null;
alter table tiebreaks add column if not exists disrupted_by uuid references teams(id) on delete set null;

create or replace function tiebreaks_clear_disruption() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.outcome is null then
    new.disrupted_by := null;
  end if;
  return new;
end $$;
drop trigger if exists tiebreaks_clear_disruption on tiebreaks;
create trigger tiebreaks_clear_disruption before update on tiebreaks for each row execute function tiebreaks_clear_disruption();

create or replace function report_result_with_disruption(
  p_fixture uuid, p_board int, p_outcome text, p_url text default null, p_disrupted_by uuid default null
) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  if not host_of_fixture(p_fixture) then
    raise exception 'Paste the Lichess game link. The app checks the game and saves the result.';
  end if;
  if p_disrupted_by is not null then
    if f.round < 0 then raise exception 'Mock rounds do not count disruption claims.'; end if;
    if p_disrupted_by not in (f.home_team, f.away_team) then raise exception 'Pick one of the two teams in this match.'; end if;
  end if;
  perform report_result(p_fixture, p_board, p_outcome, p_url);
  if coalesce(p_outcome, '') <> '' then
    update results set disrupted_by = p_disrupted_by where fixture_id = p_fixture and board = p_board;
  end if;
end $$;

-- Mark or clear disrupted_by on a saved board result without touching outcome or Lichess verification marks.
create or replace function set_result_disruption(p_fixture uuid, p_board int, p_disrupted_by uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  if not host_of_fixture(p_fixture) then
    raise exception 'Only a host can mark a disrupted game.';
  end if;
  if p_board < 0 or p_board > (case when f.round >= 100 then (select team_size from seasons where id = f.season_id)
                                    else (select league_boards from seasons where id = f.season_id) end) - 1 then
    raise exception 'Pick a board.';
  end if;
  if p_disrupted_by is not null then
    if f.round < 0 then raise exception 'Mock rounds do not count disruption claims.'; end if;
    if p_disrupted_by not in (f.home_team, f.away_team) then raise exception 'Pick one of the two teams in this match.'; end if;
  end if;
  update results set disrupted_by = p_disrupted_by where fixture_id = p_fixture and board = p_board;
  if not found then
    raise exception 'Save a result first before marking it as disrupted.';
  end if;
end $$;

create or replace function report_tiebreak_with_disruption(
  p_fixture uuid, p_game int, p_outcome text, p_disrupted_by uuid default null
) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  if not host_of_fixture(p_fixture) then
    raise exception 'Paste the Lichess game link. The app checks the game and saves the result.';
  end if;
  if p_disrupted_by is not null and p_disrupted_by not in (f.home_team, f.away_team) then
    raise exception 'Pick one of the two teams in this match.';
  end if;
  perform report_tiebreak(p_fixture, p_game, p_outcome);
  if coalesce(p_outcome, '') <> '' then
    update tiebreaks set disrupted_by = p_disrupted_by where fixture_id = p_fixture and game = p_game;
  end if;
end $$;

-- Mark or clear disrupted_by on a saved tiebreak result without touching outcome or Lichess verification marks.
create or replace function set_tiebreak_disruption(p_fixture uuid, p_game int, p_disrupted_by uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  if not host_of_fixture(p_fixture) then
    raise exception 'Only a host can mark a disrupted game.';
  end if;
  if f.round < 100 then raise exception 'A tiebreak game is played only in a playoff match.'; end if;
  if p_game is null or p_game < 0 then raise exception 'Pick a tiebreak game.'; end if;
  if p_disrupted_by is not null and p_disrupted_by not in (f.home_team, f.away_team) then
    raise exception 'Pick one of the two teams in this match.';
  end if;
  update tiebreaks set disrupted_by = p_disrupted_by where fixture_id = p_fixture and game = p_game and outcome is not null;
  if not found then
    raise exception 'Save a tiebreak result first before marking it as disrupted.';
  end if;
end $$;

revoke execute on function report_result_with_disruption(uuid, int, text, text, uuid),
  set_result_disruption(uuid, int, uuid),
  report_tiebreak_with_disruption(uuid, int, text, uuid),
  set_tiebreak_disruption(uuid, int, uuid) from public, anon;
grant execute on function report_result_with_disruption(uuid, int, text, text, uuid),
  set_result_disruption(uuid, int, uuid),
  report_tiebreak_with_disruption(uuid, int, text, uuid),
  set_tiebreak_disruption(uuid, int, uuid) to authenticated;

-- 026: lock playoff_format, playoff_teams and destiny_swaps once the first playoff match exists. Safe to run twice.
-- Separate trigger from seasons_playoff_points_lock (020/024) so re-running 024 never overwrites it.

create or replace function seasons_playoff_format_lock() returns trigger
language plpgsql set search_path = public as $$
begin
  if (new.playoff_format is distinct from old.playoff_format
      or new.playoff_teams is distinct from old.playoff_teams
      or new.destiny_swaps is distinct from old.destiny_swaps)
     and exists (select 1 from fixtures where season_id = new.id and round >= 100) then
    raise exception 'The playoffs have started, so the playoff format is fixed.';
  end if;
  return new;
end $$;

drop trigger if exists seasons_playoff_format_lock on seasons;
create trigger seasons_playoff_format_lock
  before update on seasons for each row execute function seasons_playoff_format_lock();

-- -- 027_season1_alignment.sql --
-- 027: Season 1 alignment (entries privacy, S-tier & base price / bulk overrides, league board defaults & colour balance, bot toggle). Safe to run twice.

-- ---- 1. Entrant list privacy (Point 5)
-- Anon cannot execute entry_list; non-hosts see only name, entered_at and is_me; hosts see all columns.
revoke execute on function entry_list(uuid) from public, anon;
grant execute on function entry_list(uuid) to authenticated;

create or replace function entry_list(p_season uuid)
returns table (pos int, person_id uuid, name text, lichess text, entered_at timestamptz,
               captain_volunteer boolean, host_volunteer boolean, status text, is_me boolean)
language plpgsql stable security definer set search_path = public as $$
declare
  v_host boolean;
begin
  if coalesce(auth.jwt() ->> 'email', '') = '' then return; end if;
  v_host := is_host(p_season);
  return query
    select case when v_host then ep.pos end,
           case when v_host then p.id end,
           p.name,
           case when v_host then p.lichess end,
           se.entered_at,
           case when v_host then se.captain_volunteer end,
           case when v_host then se.host_volunteer end,
           case when v_host then ep.status end,
           p.id is not distinct from my_person_id()
    from entry_positions(p_season) ep
    join season_entries se on se.season_id = p_season and se.person_id = ep.person_id
    join people p on p.id = ep.person_id
    order by ep.pos;
end $$;

-- ---- 2. S-tier tag in Pot A, per-player base price override (optional reason/log), bulk rating override (Points 11, 12)
alter table seasons add column if not exists s_tier_count int not null default 0;
alter table seasons drop constraint if exists seasons_s_tier_count_check;
alter table seasons add constraint seasons_s_tier_count_check check (s_tier_count >= 0);

alter table season_seeds add column if not exists base_price_override bigint;
alter table season_seeds drop constraint if exists season_seeds_base_price_override_check;
alter table season_seeds add constraint season_seeds_base_price_override_check check (base_price_override is null or base_price_override > 0);
alter table season_seeds add column if not exists base_price_override_reason text;
alter table season_seeds add column if not exists base_price_override_at timestamptz;

create or replace function seed_table(p_season uuid)
returns table (rank int, pos int, person_id uuid, name text, lichess text, chesscom text,
               li_rapid int, li_rapid_prov boolean, li_blitz int, li_blitz_prov boolean,
               cc_rapid int, cc_rapid_rd int, cc_blitz int, cc_blitz_rd int, fetched_at timestamptz,
               override int, override_reason text, rating int, source text, provisional boolean,
               pot text, base_price bigint, captain_volunteer boolean, captain_pick text, is_me boolean)
language sql stable security definer set search_path = public as $$
  with s as (select * from seasons where id = p_season),
  o as (select coalesce(s.seed_offsets, seed_offsets_live(p_season)) as j from s),
  e as (select ep.pos, ep.person_id, se.captain_volunteer, se.captain_pick
        from entry_positions(p_season) ep join season_entries se on se.season_id = p_season and se.person_id = ep.person_id
        where ep.status = 'in'),
  r as (select e.*, x.li_rapid, x.li_rapid_prov, x.li_blitz, x.li_blitz_prov, x.cc_rapid, x.cc_rapid_rd, x.cc_blitz, x.cc_blitz_rd,
               x.fetched_at, x.override, x.override_reason, x.base_price_override,
               coalesce(x.override, pk.v) as rating,
               case when x.override is not null then 'override' else pk.src end as source,
               x.override is null and coalesce(pk.prov, false) as provisional
        from e cross join o
        left join season_seeds x on x.season_id = p_season and x.person_id = e.person_id
        left join lateral (
          select t.v, t.src, t.prov from (values
            (1, x.li_rapid, 'li_rapid', x.li_rapid_prov),
            (2, x.cc_rapid + (o.j -> 'cc_rapid' ->> 'offset')::int, 'cc_rapid', coalesce(x.cc_rapid_rd >= 110, false)),
            (3, x.li_blitz + (o.j -> 'li_blitz' ->> 'offset')::int, 'li_blitz', x.li_blitz_prov),
            (4, x.cc_blitz + (o.j -> 'cc_blitz' ->> 'offset')::int, 'cc_blitz', coalesce(x.cc_blitz_rd >= 110, false))) t(i, v, src, prov)
          where t.v is not null order by t.prov, t.i limit 1) pk on true),
  k as (select r.*, row_number() over (order by r.rating desc nulls last, r.pos)::int as rk, count(*) over ()::int as n from r),
  z as (select k.*, coalesce(s.pot_sizes, array[(k.n / 2) / 2, (k.n / 2) - (k.n / 2) / 2,
                                                 (k.n - k.n / 2) / 2, (k.n - k.n / 2) - (k.n - k.n / 2) / 2]) as ps, s.price_bands
        from k cross join s)
  select z.rk, z.pos, z.person_id, p.name, p.lichess, p.chesscom,
         z.li_rapid, z.li_rapid_prov, z.li_blitz, z.li_blitz_prov, z.cc_rapid, z.cc_rapid_rd, z.cc_blitz, z.cc_blitz_rd, z.fetched_at,
         z.override, z.override_reason, z.rating, z.source, z.provisional,
         case when z.rk <= z.ps[1] then 'A' when z.rk <= z.ps[1] + z.ps[2] then 'B'
              when z.rk <= z.ps[1] + z.ps[2] + z.ps[3] then 'C' when z.rk <= z.ps[1] + z.ps[2] + z.ps[3] + z.ps[4] then 'D' end,
         coalesce(z.base_price_override,
                  (select (b ->> 1)::bigint from jsonb_array_elements(z.price_bands) with ordinality t(b, i)
                   where b ->> 0 is null or z.rk <= (b ->> 0)::int order by t.i limit 1)),
         z.captain_volunteer, z.captain_pick, p.id is not distinct from my_person_id()
  from z join people p on p.id = z.person_id
  order by z.rk;
$$;
grant execute on function seed_table(uuid) to anon, authenticated;

drop function if exists seed_settings(uuid, int[], jsonb, bigint, bigint, int);
create or replace function seed_set_s_tier(p_season uuid, p_count int) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
begin
  if p_count is null or p_count < 0 then raise exception 'S-tier count cannot be negative.'; end if;
  if s.s_tier_count is distinct from p_count then
    update seasons set s_tier_count = p_count where id = p_season;
    perform seed_note(p_season, null, 'settings', 'S-tier count ' || p_count || '.');
  end if;
end $$;
revoke execute on function seed_set_s_tier(uuid, int) from public, anon;
grant execute on function seed_set_s_tier(uuid, int) to authenticated;

create or replace function seed_base_price_override(p_season uuid, p_person uuid, p_price bigint, p_reason text default null, p_log boolean default true) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  old bigint; nm text; rsn text := nullif(trim(coalesce(p_reason, '')), '');
begin
  if p_price is not null and p_price <= 0 then raise exception 'Base price override must be above 0 in rupees.'; end if;
  if not exists (select 1 from season_entries where season_id = p_season and person_id = p_person and withdrawn_at is null) then
    raise exception 'This player has not entered the season.';
  end if;
  select base_price_override into old from season_seeds where season_id = p_season and person_id = p_person;
  insert into season_seeds (season_id, person_id, base_price_override, base_price_override_reason, base_price_override_at)
    values (p_season, p_person, p_price, case when p_price is null then null else rsn end, now())
  on conflict (season_id, person_id) do update
    set base_price_override = excluded.base_price_override,
        base_price_override_reason = excluded.base_price_override_reason,
        base_price_override_at = now();
  if coalesce(p_log, true) then
    select name into nm from people where id = p_person;
    perform seed_note(p_season, p_person, 'base_price',
      nm || ': ' || coalesce(old::text, 'band') || ' → ' || coalesce(p_price::text, 'band') || '.', rsn);
  end if;
end $$;
revoke execute on function seed_base_price_override(uuid, uuid, bigint, text, boolean) from public, anon;
grant execute on function seed_base_price_override(uuid, uuid, bigint, text, boolean) to authenticated;

create or replace function seed_override_bulk(p_season uuid, p_rows jsonb) returns int
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  r jsonb; pid uuid; rat int; rsn text; old int; nm text; n int := 0;
begin
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then
    raise exception 'Give at least one player override.';
  end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    pid := (r ->> 'person_id')::uuid;
    rat := case when (r ->> 'rating') is null or trim(r ->> 'rating') = '' then null else (r ->> 'rating')::int end;
    rsn := trim(coalesce(r ->> 'reason', ''));
    if length(rsn) < 5 then raise exception 'Give a reason (at least 5 characters). It is shown to everyone.'; end if;
    if rat is not null and rat not between 100 and 3500 then raise exception 'A rating must be between 100 and 3500.'; end if;
    if not exists (select 1 from season_entries where season_id = p_season and person_id = pid and withdrawn_at is null) then
      raise exception 'This player has not entered the season.';
    end if;
    select override into old from season_seeds where season_id = p_season and person_id = pid;
    insert into season_seeds (season_id, person_id, override, override_reason, override_at)
      values (p_season, pid, rat, case when rat is null then null else rsn end, now())
    on conflict (season_id, person_id) do update
      set override = excluded.override, override_reason = excluded.override_reason, override_at = now();
    select name into nm from people where id = pid;
    perform seed_note(p_season, pid, 'override',
      nm || ': ' || coalesce(old::text, 'formula') || ' → ' || coalesce(rat::text, 'formula') || '.', rsn);
    n := n + 1;
  end loop;
  return n;
end $$;
revoke execute on function seed_override_bulk(uuid, jsonb) from public, anon;
grant execute on function seed_override_bulk(uuid, jsonb) to authenticated;

-- ---- 3. League boards (4..team_size even, default team_size - 2 for 6+), equal W/B league board points, jokersOff (Points 2, 15)
create or replace function default_league_points(p_boards int) returns numeric[]
language sql immutable set search_path = public as $$
  select default_playoff_points(p_boards);
$$;

alter table seasons alter column league_boards drop default;
alter table seasons drop constraint if exists seasons_league_boards_check;
alter table seasons add constraint seasons_league_boards_check check (
  league_boards between 4 and team_size and league_boards % 2 = 0 and cardinality(board_points) = league_boards);
alter table substitutions drop constraint if exists substitutions_board_check;
alter table substitutions add constraint substitutions_board_check check (board between 0 and 11);

create or replace function seasons_0_league_defaults() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if new.league_boards is null then
      new.league_boards := greatest(4, new.team_size - 2);
    end if;
    if new.league_boards <> 4 and new.board_points = '{4,3.5,3,2.5}'::numeric[] then
      new.board_points := default_league_points(new.league_boards);
    end if;
  else
    if new.team_size is distinct from old.team_size then
      if new.league_boards is not distinct from old.league_boards
         and (new.league_boards > new.team_size or new.league_boards < 4 or new.league_boards % 2 <> 0) then
        new.league_boards := greatest(4, new.team_size - 2);
      end if;
    end if;
    if new.league_boards is distinct from old.league_boards and new.board_points is not distinct from old.board_points then
      new.board_points := default_league_points(new.league_boards);
    end if;
  end if;
  return new;
end $$;
drop trigger if exists seasons_0_league_defaults on seasons;
create trigger seasons_0_league_defaults before insert or update on seasons for each row execute function seasons_0_league_defaults();

create or replace function seasons_playoff_points() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if new.team_size <> 6 and new.playoff_board_points = '{6,5.5,5,4.5,4,4}'::numeric[] then
      new.playoff_board_points := default_playoff_points(new.team_size);
    end if;
    if new.league_boards is null then
      new.league_boards := greatest(4, new.team_size - 2);
    end if;
    if new.league_boards <> 4 and new.board_points = '{4,3.5,3,2.5}'::numeric[] then
      new.board_points := default_league_points(new.league_boards);
    end if;
  else
    if new.team_size is distinct from old.team_size then
      if new.league_boards is not distinct from old.league_boards
         and (new.league_boards > new.team_size or new.league_boards < 4 or new.league_boards % 2 <> 0) then
        new.league_boards := greatest(4, new.team_size - 2);
      end if;
      if new.playoff_board_points is not distinct from old.playoff_board_points then
        new.playoff_board_points := default_playoff_points(new.team_size);
      end if;
    end if;
    if new.league_boards is distinct from old.league_boards and new.board_points is not distinct from old.board_points then
      new.board_points := default_league_points(new.league_boards);
    end if;
  end if;
  return new;
end $$;
drop trigger if exists seasons_playoff_points on seasons;
create trigger seasons_playoff_points before insert or update on seasons for each row execute function seasons_playoff_points();

create or replace function seasons_playoff_points_lock() returns trigger
language plpgsql set search_path = public as $$
declare
  v_err text;
begin
  if exists (select 1 from unnest(new.playoff_board_points) x
             where x is null or x < 0 or x > 20 or x * 2 <> trunc(x * 2)) then
    raise exception 'Each playoff board point is from 0 to 20, in steps of 0.5.';
  end if;
  if exists (select 1 from unnest(new.board_points) x
             where x is null or x < 0 or x > 20 or x * 2 <> trunc(x * 2)) then
    raise exception 'Each league board point is from 0 to 20, in steps of 0.5.';
  end if;
  if tg_op = 'UPDATE' and new.playoff_board_points is distinct from old.playoff_board_points
     and exists (select 1 from fixtures where season_id = new.id and round >= 100) then
    raise exception 'The playoffs have started, so the playoff board points are fixed.';
  end if;
  if (tg_op = 'INSERT' or new.playoff_board_points is distinct from old.playoff_board_points)
     and new.team_size in (4, 6, 8, 10, 12)
     and cardinality(new.playoff_board_points) = new.team_size then
    v_err := playoff_points_split_error(new.playoff_board_points);
    if v_err is not null then
      raise exception '%', v_err;
    end if;
  end if;
  if (tg_op = 'INSERT' or new.board_points is distinct from old.board_points)
     and new.league_boards between 4 and new.team_size
     and new.league_boards % 2 = 0
     and cardinality(new.board_points) = new.league_boards then
    v_err := playoff_points_split_error(new.board_points);
    if v_err is not null then
      raise exception '%', v_err;
    end if;
  end if;
  return new;
end $$;
drop trigger if exists seasons_playoff_points_lock on seasons;
create trigger seasons_playoff_points_lock before insert or update on seasons for each row execute function seasons_playoff_points_lock();

create or replace function lineup_sequence_error(p_team uuid) returns text
language plpgsql stable security definer set search_path = public as $$
declare
  s seasons;
  n int;
  m int;
  h int;
  ord int;
  rec record;
  ab int;
  jk int := 0;
  cd int := 0;
  credit int := 0;
  forced boolean := false;
begin
  select se.* into s from seasons se join teams t on t.season_id = se.id where t.id = p_team;
  select count(*) into n from teams where season_id = s.id;
  m := s.legs * (n - 1);
  h := s.league_boards / 2;
  for rec in select f.round, l.boards from lineups l join fixtures f on f.id = l.fixture_id
             where l.team_id = p_team and f.round between 0 and 99 order by f.round loop
    select count(*) into ab from season_players
      where season_id = s.id and pot in ('A', 'B') and person_id = any (rec.boards);
    if s.league_boards >= s.team_size then
      if ab <> h then
        if s.team_size = 4 then
          return format('Round %s: a 4-player team fields all 4 players: 2 A/B + 2 C/D. This season has no Joker and no 3 C/D option.', rec.round + 1);
        end if;
        return format('Round %s: every player plays (%s A/B + %s C/D). This season has no Joker and no 3 C/D option.', rec.round + 1, h, h);
      end if;
      continue;
    end if;
    select count(*) into ord from fixtures x
      where x.season_id = s.id and x.round between 0 and rec.round - 1 and p_team in (x.home_team, x.away_team);
    if forced then
      if ab <> h - 1 then
        return format('Round %s: the Joker was used in the previous match, so this lineup must be %s A/B + %s C/D.', rec.round + 1, h - 1, h + 1);
      end if;
      forced := false;
    elsif ab = h then
      null;
    elsif ab = h - 1 then
      if cd >= s.cd_swaps then return format('Round %s: the 3 C/D option is used up, so field %s A/B players.', rec.round + 1, h); end if;
      cd := cd + 1;
      credit := credit + 1;
    elsif ab = h + 1 then
      if credit > 0 then
        credit := credit - 1;
      else
        if jk >= s.jokers then return format('Round %s: no Joker left, so at most %s A/B players.', rec.round + 1, h); end if;
        if ord > m - 2 then
          if n % 2 = 0 then
            return format('Round %s: the Joker must be used by round %s (second-last).', rec.round + 1, m - 1);
          end if;
          return format('Round %s: the Joker must be used by match %s of %s (the team''s second-last match).', rec.round + 1, m - 1, m);
        end if;
        jk := jk + 1;
        forced := true;
      end if;
    else
      return format('Round %s: a lineup needs %s A/B + %s C/D players, unless the Joker or the 3 C/D option applies.', rec.round + 1, h, h);
    end if;
  end loop;
  return null;
end $$;

create or replace function make_substitution(p_fixture uuid, p_team uuid, p_board int, p_in uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  s seasons;
  l lineups;
  mock boolean;
  admin boolean;
  v_out uuid;
  pot_out char(1);
  pot_in char(1);
  ab int;
  err text;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  select * into s from seasons where id = f.season_id;
  if f.round >= 100 then raise exception 'All % players play in a playoff match. Use a Destiny Swap to change boards.', s.team_size; end if;
  if s.league_boards >= s.team_size then
    if s.team_size = 4 then
      raise exception 'Substitutions are not used in 4-player seasons: every lineup is 2 A/B + 2 C/D.';
    end if;
    raise exception 'Substitutions are not used when all % players play (% A/B + % C/D).', s.team_size, s.league_boards / 2, s.league_boards / 2;
  end if;
  mock := f.round < 0;
  admin := host_of_fixture(p_fixture);
  if not (admin or is_captain(p_team)) then raise exception 'Only the team captain or a host can substitute.'; end if;
  if not admin and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if not admin and not lineup_revealed(p_fixture) then raise exception 'Before the deadline, change the lineup itself. Substitutions start at 23:30 on the deadline day.'; end if;
  if not exists (select 1 from lineups where fixture_id = p_fixture and team_id = p_team) then raise exception 'There is no lineup to change.'; end if;
  if p_board not between 0 and s.league_boards - 1 then raise exception 'Pick a board.'; end if;
  select * into l from lineups where fixture_id = p_fixture and team_id = p_team;
  if not mock and (select count(*) from substitutions x join fixtures fx on fx.id = x.fixture_id
                   where x.team_id = p_team and fx.round between 0 and 99) >= s.subs then
    raise exception 'No substitutions left in the league phase.';
  end if;
  select pot into pot_in from season_players where season_id = f.season_id and person_id = p_in and team_id = p_team;
  if pot_in is null then raise exception 'The replacement is not on the team.'; end if;
  if not plays_in(f.season_id, p_team, p_in, f.round) then raise exception 'That player does not play for the team in this round.'; end if;
  if p_in = any (l.boards) then raise exception 'That player is already in the lineup.'; end if;
  v_out := l.boards[p_board + 1];
  if not mock then
    select pot into pot_out from season_players where season_id = f.season_id and person_id = v_out;
    if (pot_out in ('A', 'B')) <> (pot_in in ('A', 'B')) then
      select count(*) into ab from season_players
        where season_id = f.season_id and pot in ('A', 'B')
          and person_id = any (array_replace(l.boards, v_out, p_in));
      if ab <> s.league_boards / 2 + 1 then
        raise exception 'A substitute must come from the same pool group (A/B or C/D) unless the Joker or an earned % A/B option is used.', s.league_boards / 2 + 1;
      end if;
    end if;
  end if;
  update lineups set boards[p_board + 1] = p_in where fixture_id = p_fixture and team_id = p_team;
  if not admin and not mock then
    err := lineup_sequence_error(p_team);
    if err is not null then raise exception '%', err; end if;
  end if;
  insert into substitutions (fixture_id, team_id, board, out_person, in_person, created_by)
  values (p_fixture, p_team, p_board, v_out, p_in, my_person_id());
  delete from slots where fixture_id = p_fixture and board = p_board
    and side = case when p_team = f.home_team then 'h' else 'a' end;
end $$;

update seasons s
   set board_points = default_league_points(s.league_boards)
 where s.status = 'setup'
   and not exists (select 1 from fixtures f where f.season_id = s.id and f.round between 0 and 99)
   and (
     (s.league_boards = 6 and s.board_points = '{6,5.5,5,4.5,4,3.5}'::numeric[])
     or (s.league_boards = 10 and s.board_points = '{10,9.5,9,8.5,8,7.5,7,6.5,6,5.5}'::numeric[])
   );

-- ---- 4. Telegram bot start/stop toggle (Point 22)
alter table seasons add column if not exists bot_enabled boolean not null default false;

create or replace function seasons_bot_stop_on_complete() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.status = 'completed' and old.status is distinct from 'completed' then
    new.bot_enabled := false;
  end if;
  return new;
end $$;
drop trigger if exists seasons_bot_stop_on_complete on seasons;
create trigger seasons_bot_stop_on_complete
  before update of status on seasons for each row execute function seasons_bot_stop_on_complete();

-- 028: pre-auction registered-players pool, per-player selection checkboxes, registration closing date & host late registration. Safe to run twice.

alter table seasons add column if not exists entries_close_at timestamptz;
alter table season_entries add column if not exists selected boolean;

create or replace function entries_effectively_closed(p_season seasons) returns boolean
language sql stable set search_path = public as $$
  select p_season.entries_closed_at is not null
      or (p_season.entries_close_at is not null and now() >= p_season.entries_close_at);
$$;

-- Position and status of every active entry. Explicit host selection overrides default 1..t*k cutoff.
create or replace function entry_positions(p_season uuid) returns table (person_id uuid, pos int, status text)
language sql stable security definer set search_path = public as $$
  with s as (select coalesce(x.n_teams, 0) as t, x.team_size as k, x.declined_teams as d,
                    entries_effectively_closed(x) as closed
             from seasons x where x.id = p_season),
       e as (select se.person_id, se.selected,
                    row_number() over (order by se.entered_at, se.person_id)::int as pos
             from season_entries se where se.season_id = p_season and se.withdrawn_at is null),
       n as (select count(*)::int as n from e)
  select e.person_id, e.pos,
         case when e.selected is true then 'in'
              when e.selected is false then 'waiting'
              when e.pos <= s.t * s.k then 'in'
              when not s.closed and e.pos <= (s.t + greatest((n.n - s.t * s.k) / s.k, 0)) * s.k
                   and e.pos > greatest(s.t, coalesce(s.d, 0)) * s.k then 'pending'
              else 'waiting' end
  from e, s, n;
$$;

-- Join, or update one's own volunteer ticks and rules confirmation (position kept). Refused once closed or past closing date.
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
  if s.status <> 'setup' or not s.entries_open or entries_effectively_closed(s) then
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
    update season_entries set entered_at = now(), withdrawn_at = null, selected = null, captain_pick = null, captain_pick_at = null,
      captain_volunteer = coalesce(p_captain, false), host_volunteer = coalesce(p_host, false), rules_hash = p_rules_hash, rules_at = now()
      where season_id = p_season and person_id = me;
  else
    update season_entries set captain_volunteer = coalesce(p_captain, false), host_volunteer = coalesce(p_host, false),
      rules_hash = p_rules_hash, rules_at = case when rules_hash = p_rules_hash then rules_at else now() end
      where season_id = p_season and person_id = me;
  end if;
end $$;

-- Open or close entries. Reopening clears an expired closing date so self-registration works again.
create or replace function set_entries(p_season uuid, p_open boolean) returns void
language plpgsql volatile security definer set search_path = public as $$
declare s seasons := require_entry_host(p_season);
begin
  if p_open then
    if exists (select 1 from season_players where season_id = p_season) then
      raise exception 'The teams are set. Entries cannot open again.';
    end if;
    if s.n_teams is null then raise exception 'Set the planned number of teams first.'; end if;
    update seasons
       set entries_open = true,
           entries_closed_at = null,
           entries_close_at = case when entries_close_at is not null and entries_close_at <= now() then null else entries_close_at end
     where id = p_season;
  else
    update seasons set entries_open = false, entries_closed_at = coalesce(entries_closed_at, now()) where id = p_season;
  end if;
end $$;

-- Set the approved team count. Refused once ratings are frozen or teams are set.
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
  if s.seed_frozen_at is not null then
    raise exception 'The ratings are frozen. Unfreeze them first (with a reason).';
  end if;
  select count(*) into n from season_entries where season_id = p_season and withdrawn_at is null;
  if p_n > coalesce(s.n_teams, 0) and p_n * s.team_size > n then
    raise exception '% teams need % players; % have entered.', p_n, p_n * s.team_size, n;
  end if;
  update seasons set n_teams = p_n where id = p_season;
end $$;

-- Freeze (store the offsets) or unfreeze (reason required). Accepts deadline-closed seasons too.
create or replace function seed_freeze(p_season uuid, p_on boolean, p_reason text default null) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  miss text; o jsonb;
begin
  if p_on then
    if s.seed_frozen_at is not null then raise exception 'The ratings are already frozen.'; end if;
    if not entries_effectively_closed(s) then raise exception 'Close the entries first.'; end if;
    select string_agg(name, ', ' order by pos) into miss from seed_table(p_season) where rating is null;
    if miss is not null then raise exception 'No rating for: %. Fetch again or enter an override with a reason.', miss; end if;
    o := seed_offsets_live(p_season);
    update seasons set seed_frozen_at = now(), seed_offsets = o where id = p_season;
    perform seed_note(p_season, null, 'freeze', format('Ratings frozen. Offsets: Chess.com rapid %s (%s pairs), Lichess blitz %s (%s pairs), Chess.com blitz %s (%s pairs).',
      o -> 'cc_rapid' ->> 'offset', o -> 'cc_rapid' ->> 'pairs', o -> 'li_blitz' ->> 'offset', o -> 'li_blitz' ->> 'pairs',
      o -> 'cc_blitz' ->> 'offset', o -> 'cc_blitz' ->> 'pairs'));
  else
    if s.seed_frozen_at is null then raise exception 'The ratings are not frozen.'; end if;
    if length(trim(coalesce(p_reason, ''))) < 5 then raise exception 'Give a reason (at least 5 characters). It is shown to everyone.'; end if;
    update seasons set seed_frozen_at = null, seed_offsets = null where id = p_season;
    perform seed_note(p_season, null, 'unfreeze', 'Ratings unfrozen.', trim(p_reason));
  end if;
end $$;

-- Start check (§60). Item 1 reflects manual close or closing date passed.
create or replace function seed_start_check(p_season uuid)
returns table (item int, label text, ok boolean, detail text)
language plpgsql stable security definer set search_path = public as $$
declare
  s seasons;
  n int; nr int; t int; k int; ps int[]; ca int; bad text; x record;
begin
  select * into s from seasons where id = p_season;
  if not found then return; end if;
  t := coalesce(s.n_teams, 0); k := s.team_size;
  select count(*), count(*) filter (where rating is null) into n, nr from seed_table(p_season);
  select array[count(*) filter (where pot = 'A'), count(*) filter (where pot = 'B'), count(*) filter (where pot = 'C'),
               count(*) filter (where pot = 'D')]::int[] into ps from seed_table(p_season);

  item := 1; label := 'Entries closed'; ok := entries_effectively_closed(s);
  detail := case when ok then 'Closed.' else 'Close the entries first.' end; return next;

  item := 2; label := 'Ratings frozen'; ok := s.seed_frozen_at is not null and nr = 0;
  detail := case when nr > 0 then nr || ' player(s) have no rating.' when s.seed_frozen_at is null then 'Freeze the ratings.' else 'Frozen.' end;
  return next;

  item := 3; label := 'Players = teams × team size'; ok := t > 0 and n = t * k;
  detail := n || ' players; ' || t || ' teams × ' || k || ' = ' || t * k || '.'; return next;

  item := 4; label := 'A + B = C + D = teams × half the team size';
  ok := ps[1] + ps[2] = t * k / 2 and ps[3] + ps[4] = t * k / 2 and n = ps[1] + ps[2] + ps[3] + ps[4];
  detail := 'A ' || ps[1] || ', B ' || ps[2] || ', C ' || ps[3] || ', D ' || ps[4] || '; each group needs ' || t * k / 2 || '.'
            || case when n <> ps[1] + ps[2] + ps[3] + ps[4] then ' Pot sizes do not add up to ' || n || ' players.' else '' end;
  return next;

  item := 5; label := 'Each pot has at least one player per team';
  ok := t > 0 and least(ps[1], ps[2], ps[3], ps[4]) >= t;
  detail := 'Smallest pot ' || least(ps[1], ps[2], ps[3], ps[4]) || '; teams ' || t || '.'; return next;

  select count(*) filter (where captain_pick = 'yes') into ca from seed_table(p_season);
  select string_agg(st.name, ', ' order by st.rank) into bad from seed_table(p_season) st where st.captain_pick = 'yes' and person_hosts(p_season, st.person_id);
  item := 6; label := 'One captain per team'; ok := ca = t and bad is null;
  detail := ca || ' of ' || t || ' captains accepted.'
            || coalesce(' Hosts cannot be captains: ' || bad || '.', '')
            || coalesce(' Waiting for: ' || (select string_agg(st.name, ', ' order by st.rank) from seed_table(p_season) st where st.captain_pick = 'asked') || '.', '');
  return next;

  item := 7; label := 'Every wallet covers its start reserve';
  if s.wallet_ab is null or s.wallet_cd is null then
    ok := false; detail := 'Set the A/B and C/D wallets.';
  elsif ca = 0 then
    ok := false; detail := 'Pick the captains first.';
  else
    bad := null;
    for x in select * from seed_teams(p_season) loop
      if x.reserve_ab is null or x.wallet_ab < x.reserve_ab then
        bad := coalesce(bad || '; ', '') || 'Team ' || x.team || ' (' || x.name || ') A/B ' || x.wallet_ab || ' < ' || coalesce(x.reserve_ab::text, 'no players left');
      end if;
      if x.reserve_cd is null or x.wallet_cd < x.reserve_cd then
        bad := coalesce(bad || '; ', '') || 'Team ' || x.team || ' (' || x.name || ') C/D ' || x.wallet_cd || ' < ' || coalesce(x.reserve_cd::text, 'no players left');
      end if;
    end loop;
    ok := bad is null; detail := coalesce(bad, 'All wallets pass.');
  end if;
  return next;
end $$;

-- ---- new host RPCs

create or replace function set_entries_deadline(p_season uuid, p_close_at timestamptz, p_open boolean default false) returns void
language plpgsql volatile security definer set search_path = public as $$
declare s seasons := require_seed_host(p_season);
begin
  if p_close_at is not null and p_close_at > now() and (coalesce(p_open, false) or s.entries_closed_at is not null) then
    if s.n_teams is null then raise exception 'Set the planned number of teams first.'; end if;
    update seasons set entries_close_at = p_close_at, entries_open = true, entries_closed_at = null where id = p_season;
  else
    update seasons set entries_close_at = p_close_at where id = p_season;
  end if;
  perform seed_note(p_season, null, 'deadline',
    case when p_close_at is null then 'Registration closing date cleared.'
         else 'Registration closing date set to ' || to_char(p_close_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') || ' IST.' end);
end $$;

create or replace function set_entry_selected(p_season uuid, p_person uuid, p_selected boolean) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  nm text; st text;
begin
  if s.seed_frozen_at is not null then raise exception 'The ratings are frozen. Unfreeze them first (with a reason).'; end if;
  if not exists (select 1 from season_entries where season_id = p_season and person_id = p_person and withdrawn_at is null) then
    raise exception 'This player has not entered the season.';
  end if;
  update season_entries set selected = p_selected where season_id = p_season and person_id = p_person;
  select ep.status into st from entry_positions(p_season) ep where ep.person_id = p_person;
  if st is distinct from 'in' then
    update season_entries set captain_pick = null, captain_pick_at = null
    where season_id = p_season and person_id = p_person and captain_pick is not null;
  end if;
  select name into nm from people where id = p_person;
  perform seed_note(p_season, p_person, 'select',
    nm || ': ' || case when p_selected is true then 'checked in pool.' when p_selected is false then 'unchecked (waitlist).' else 'reset to default order.' end);
end $$;

create or replace function reset_entry_selection(p_season uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare s seasons := require_seed_host(p_season);
begin
  if s.seed_frozen_at is not null then raise exception 'The ratings are frozen. Unfreeze them first (with a reason).'; end if;
  update season_entries set selected = null where season_id = p_season and withdrawn_at is null;
  update season_entries se set captain_pick = null, captain_pick_at = null
  where se.season_id = p_season and se.withdrawn_at is null and se.captain_pick is not null
    and exists (select 1 from entry_positions(p_season) ep where ep.person_id = se.person_id and ep.status <> 'in');
  perform seed_note(p_season, null, 'select', 'Reset player selection to default registration order.');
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
    cc := lower(trim(coalesce(p_chesscom, '')));
    tg := nullif(ltrim(trim(coalesce(p_telegram, '')), '@'), '');
    if nm = '' then raise exception 'Enter the player''s name.'; end if;
    if em !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'Enter a valid email address.'; end if;
    if li !~ '^[a-z0-9_-]{2,30}$' then raise exception 'Enter a valid Lichess ID.'; end if;
    if cc !~ '^[a-z0-9_-]{3,25}$' then raise exception 'Enter a valid Chess.com ID.'; end if;
    if tg is not null and tg !~ '^[A-Za-z0-9_]{3,32}$' then raise exception 'Enter a valid Telegram username, or leave it empty.'; end if;
    msgs := registration_conflicts(em, li, cc);
    if cardinality(msgs) > 0 then raise exception '%', array_to_string(msgs, ' '); end if;
    select person_id into pid from person_contacts where email = em;
    if pid is null then select id into pid from people where lichess = li; end if;
    if pid is null then select id into pid from people where chesscom = cc; end if;
    if pid is null then
      insert into people (name, lichess, chesscom) values (nm, li, cc) returning id into pid;
    else
      update people set name = nm, lichess = li, chesscom = cc where id = pid;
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

create or replace function host_entry_pool(p_season uuid)
returns table (
  pos int, person_id uuid, selected boolean, selected_override boolean, status text,
  name text, email text, telegram text, lichess text, chesscom text, entered_at timestamptz,
  captain_volunteer boolean, host_volunteer boolean, captain_pick text,
  li_rapid int, li_rapid_prov boolean, li_blitz int, li_blitz_prov boolean,
  cc_rapid int, cc_rapid_rd int, cc_blitz int, cc_blitz_rd int, fetched_at timestamptz,
  override int, override_reason text, base_price_override bigint, base_price_override_reason text,
  rating int, source text, provisional boolean, rank int, pot text, s_tier boolean, base_price bigint, is_me boolean
)
language plpgsql stable security definer set search_path = public as $$
begin
  if not is_host(p_season) then
    raise exception 'Only a host of this season can view the full entrant list.';
  end if;
  return query
    with s as (select * from seasons where id = p_season),
    o as (select coalesce(s.seed_offsets, seed_offsets_live(p_season)) as j from s),
    e as (select ep.pos, ep.person_id, (ep.status = 'in') as selected, se.selected as selected_override,
                 ep.status, se.entered_at, se.captain_volunteer, se.host_volunteer, se.captain_pick
          from entry_positions(p_season) ep
          join season_entries se on se.season_id = p_season and se.person_id = ep.person_id),
    r as (select e.*, x.li_rapid, x.li_rapid_prov, x.li_blitz, x.li_blitz_prov,
                 x.cc_rapid, x.cc_rapid_rd, x.cc_blitz, x.cc_blitz_rd, x.fetched_at,
                 x.override, x.override_reason, x.base_price_override, x.base_price_override_reason,
                 coalesce(x.override, pk.v) as rating,
                 case when x.override is not null then 'override' else pk.src end as source,
                 x.override is null and coalesce(pk.prov, false) as provisional
          from e cross join o
          left join season_seeds x on x.season_id = p_season and x.person_id = e.person_id
          left join lateral (
            select t.v, t.src, t.prov from (values
              (1, x.li_rapid, 'li_rapid', x.li_rapid_prov),
              (2, x.cc_rapid + (o.j -> 'cc_rapid' ->> 'offset')::int, 'cc_rapid', coalesce(x.cc_rapid_rd >= 110, false)),
              (3, x.li_blitz + (o.j -> 'li_blitz' ->> 'offset')::int, 'li_blitz', x.li_blitz_prov),
              (4, x.cc_blitz + (o.j -> 'cc_blitz' ->> 'offset')::int, 'cc_blitz', coalesce(x.cc_blitz_rd >= 110, false))) t(i, v, src, prov)
            where t.v is not null order by t.prov, t.i limit 1) pk on true),
    st as (select * from seed_table(p_season))
    select r.pos, r.person_id, r.selected, r.selected_override, r.status,
           p.name, c.email, c.telegram, p.lichess, p.chesscom, r.entered_at,
           r.captain_volunteer, r.host_volunteer, r.captain_pick,
           r.li_rapid, r.li_rapid_prov, r.li_blitz, r.li_blitz_prov,
           r.cc_rapid, r.cc_rapid_rd, r.cc_blitz, r.cc_blitz_rd, r.fetched_at,
           r.override, r.override_reason, r.base_price_override, r.base_price_override_reason,
           r.rating, r.source, r.provisional,
           st.rank, st.pot,
           coalesce(st.pot = 'A' and s.s_tier_count > 0 and st.rank <= s.s_tier_count, false) as s_tier,
           st.base_price,
           (p.id is not distinct from my_person_id()) as is_me
    from r
    cross join s
    join people p on p.id = r.person_id
    left join person_contacts c on c.person_id = r.person_id
    left join st on st.person_id = r.person_id
    order by r.pos;
end $$;

create or replace function host_unentered_people(p_season uuid)
returns table (person_id uuid, name text, lichess text, chesscom text, email text, telegram text)
language plpgsql stable security definer set search_path = public as $$
begin
  if not is_host(p_season) then
    raise exception 'Only a host of this season can view registered players.';
  end if;
  return query
    select p.id, p.name, p.lichess, p.chesscom, c.email, c.telegram
    from people p
    left join person_contacts c on c.person_id = p.id
    where not exists (
      select 1 from season_entries se
      where se.season_id = p_season and se.person_id = p.id and se.withdrawn_at is null
    )
    order by p.name, p.lichess;
end $$;

revoke execute on function set_entries_deadline(uuid, timestamptz, boolean),
  set_entry_selected(uuid, uuid, boolean),
  reset_entry_selection(uuid),
  host_add_entry(uuid, text, text, text, text, text, boolean, boolean, text, uuid),
  host_entry_pool(uuid),
  host_unentered_people(uuid) from public, anon;
grant execute on function set_entries_deadline(uuid, timestamptz, boolean),
  set_entry_selected(uuid, uuid, boolean),
  reset_entry_selection(uuid),
  host_add_entry(uuid, text, text, text, text, text, boolean, boolean, text, uuid),
  host_entry_pool(uuid),
  host_unentered_people(uuid) to authenticated;

-- 029: playing-host person IDs for a season. Safe to run twice.
-- Lets signed-in captains and hosts hide ineligible playing hosts/organizers from
-- captain and vice-captain pickers without exposing private host emails.

create or replace function season_host_ids(p_season uuid) returns table (person_id uuid)
language sql stable security definer set search_path = public as $$
  select distinct sp.person_id
  from season_players sp
  where sp.season_id = p_season
    and person_hosts(p_season, sp.person_id);
$$;

revoke execute on function season_host_ids(uuid) from public, anon;
grant execute on function season_host_ids(uuid) to authenticated;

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

-- 031: the host opens each lot (2026-12-25). Safe to run twice.
-- Before: the server drew the next lot 5 s after a lot closed, and auction_start drew lot 1.
-- Now: a closed lot stays on screen until a host selects Next player. auction_start draws no lot.
-- The draw itself does not change: it uses the seed and the close time of the last lot, not the time of the click,
-- so Check draw still recomputes every lot. The pick round still runs by itself.

-- A closed lot waits for the host: no next_at, so auction_tick never draws by itself.
create or replace function auction_close(p_season uuid, p_result text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare a auctions; t timestamptz := clock_timestamp(); nm text;
begin
  select * into a from auctions where season_id = p_season;
  select name into nm from people where id = a.lot_person;
  update auctions set lot_state = 'closed', lot_result = p_result, lot_closed_at = t, lot_ends_at = null,
    next_at = null where season_id = p_season;
  insert into auction_log (season_id, kind, lot_no, phase, pot, person_id, team_id, price, close_ms, detail)
    values (p_season, 'close', a.lot_no, a.phase, a.lot_pot, a.lot_person, case when p_result = 'sold' then a.lot_leader end,
            case when p_result = 'sold' then a.lot_price end, auction_ms(t),
            'Lot ' || a.lot_no || ' closed: ' || nm || case p_result when 'sold' then ' sold.' when 'auto' then ' auto-sold.'
              else case when a.phase = 'r1' then ' no bid; Round 2.' else ' no bid; pick round.' end end);
end $$;

-- Advance the clock: close a lot whose clock ended, or time out a pick. It never draws a lot: a host does (auction_next). Anyone may call it;
-- it acts only when the server clock says so.
create or replace function auction_tick(p_season uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare a auctions; i int := 0; c record; tid uuid; ti int; tie int; ix int; pid uuid;
begin
  perform set_config('spl.auction', '1', true);
  select * into a from auctions where season_id = p_season for update;
  if not found then return; end if;
  while a.status = 'live' and i < 20 loop
    i := i + 1;
    if a.phase <> 'pick' and a.lot_state = 'bidding' and clock_timestamp() >= a.lot_ends_at then
      if a.lot_leader is not null then
        perform auction_sell(p_season, (select idx from auction_teams where team_id = a.lot_leader), a.lot_person, a.lot_price, 'bid');
        perform auction_close(p_season, 'sold');
      else
        perform auction_close(p_season, 'nobid');
      end if;
    elsif a.phase = 'pick' and a.pick_turn is not null and clock_timestamp() >= a.pick_ends_at then
      tid := a.pick_order[a.pick_turn];
      select idx into ti from auction_teams where team_id = tid;
      -- cheapest legal player; tie: seeded draw over the tied players in rank order
      select count(*) into tie from auction_players ap where ap.season_id = p_season and ap.team_id is null
        and auction_can_take(p_season, ti, ap.person_id)
        and ap.base_price = (select min(base_price) from auction_players x where x.season_id = p_season and x.team_id is null and auction_can_take(p_season, ti, x.person_id));
      ix := (auction_h((select seed from auction_secrets where season_id = p_season) || ':pick:' || a.pick_no) % greatest(tie, 1))::int;
      select ap.person_id into pid from auction_players ap where ap.season_id = p_season and ap.team_id is null
        and auction_can_take(p_season, ti, ap.person_id)
        and ap.base_price = (select min(base_price) from auction_players x where x.season_id = p_season and x.team_id is null and auction_can_take(p_season, ti, x.person_id))
        order by ap.rank offset ix limit 1;
      insert into auction_log (season_id, kind, phase, team_id, person_id, n, idx, detail)
        values (p_season, 'timeout', 'pick', tid, pid, tie, ix, 'Pick ' || a.pick_no || ': ' || auction_team_name(ti) || ' ran out of time. Cheapest legal player: '
          || (select name from people where id = pid) || case when tie > 1 then ' (drawn ' || (ix + 1) || ' of ' || tie || ' at the same price).' else '.' end);
      perform auction_sell(p_season, ti, pid, (select base_price from auction_players where season_id = p_season and person_id = pid), 'timeout');
      perform auction_pick_next(p_season);
    else
      exit;
    end if;
    select * into a from auctions where season_id = p_season;
  end loop;
  if i > 1 or (i = 1 and a.status <> 'live') then perform auction_bump(p_season); end if;
end $$;

-- Start: the auction goes live with no lot. The host opens lot 1 with Next player.
create or replace function auction_start(p_season uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare a auctions := require_auction_host(p_season); t timestamptz := clock_timestamp();
begin
  if a.status <> 'ready' then raise exception 'The auction has already started.'; end if;
  perform set_config('spl.auction', '1', true);
  update auctions set status = 'live', started_at = t where season_id = p_season;
  insert into auction_log (season_id, kind, phase, close_ms, detail, by_name)
    values (p_season, 'start', 'r1', auction_ms(t), 'Auction started. Seed hash: ' || a.seed_hash || '.', seed_actor());
  perform auction_bump(p_season);
end $$;

-- Next player: a host opens the next lot (or Round 2, the pick round, or the end).
-- p_after_lot = the lot number on the host's screen. Two hosts who click at once open one lot, not two.
create or replace function auction_next(p_season uuid, p_after_lot int) returns void
language plpgsql volatile security definer set search_path = public as $$
declare a auctions := require_auction_host(p_season);
begin
  perform set_config('spl.auction', '1', true);
  perform auction_tick(p_season);   -- close a lot whose clock has ended
  select * into a from auctions where season_id = p_season;
  if a.status = 'paused' then raise exception 'The auction is paused. Resume it first.'; end if;
  if a.status <> 'live' then raise exception 'The auction is not running.'; end if;
  if a.phase = 'pick' then raise exception 'The pick round runs by itself.'; end if;
  if a.lot_no <> p_after_lot then raise exception 'Lot % is already open. The screen updates now.', a.lot_no; end if;
  if a.lot_state = 'bidding' then raise exception 'Lot % is still open.', a.lot_no; end if;
  insert into auction_log (season_id, kind, lot_no, phase, detail, by_name)
    values (p_season, 'next', a.lot_no, a.phase, case when a.lot_no = 0 then 'Host opens lot 1.' else 'Host opens the lot after lot ' || a.lot_no || '.' end, seed_actor());
  perform auction_draw(p_season);
  perform auction_bump(p_season);
end $$;

-- A live auction that waits on the old 5 s timer now waits for the host.
update auctions set next_at = null where status in ('live', 'paused') and next_at is not null;

revoke execute on function auction_next(uuid, int) from public, anon, authenticated;
grant execute on function auction_next(uuid, int) to authenticated;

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

-- ==================================================================
-- Migration 034: auction reserve fix, stuck recovery, reset auction
-- ==================================================================
create or replace function seed_pot_reserve_step(p_pot int, p_k int, p_bases bigint[], p_add_step boolean) returns bigint
language plpgsql immutable set search_path = public as $$
declare
  len int := coalesce(cardinality(p_bases), 0);
  tot bigint := 0;
  step bigint := case when not coalesce(p_add_step, true) then 0 when p_pot <= 2 then 25000 else 20000 end;
begin
  if p_k <= 0 then return 0; end if;
  if len < p_k then return null; end if;
  for j in 1..p_k loop
    tot := tot + p_bases[len - j + 1] + step;
  end loop;
  return tot;
end $$;

create or replace function seed_pot_reserve(p_cnt int[], p_teams int, p_team int, p_pot int, p_k int, p_half int, p_bases bigint[]) returns bigint
language sql immutable set search_path = public as $$
  select seed_pot_reserve_step(p_pot, p_k, p_bases, true);
$$;

create or replace function safe_reserve_step(p_cnt int[], p_teams int, p_team int, p_grp int, p_half int,
                                             p_a bigint[], p_b bigint[], p_c bigint[], p_d bigint[], p_add_step boolean) returns bigint
language plpgsql immutable set search_path = public as $$
declare
  x int := case when p_grp = 1 then 1 else 3 end;
  bx bigint[] := case when p_grp = 1 then p_a else p_c end;
  by_ bigint[] := case when p_grp = 1 then p_b else p_d end;
  cx int := p_cnt[(p_team - 1) * 4 + x];
  cy int := p_cnt[(p_team - 1) * 4 + x + 1];
  op int := p_half - cx - cy;
  nx int := case when cx = 0 then 1 else 0 end;
  ny int := case when cy = 0 then 1 else 0 end;
  fr int;
  best bigint := null;
  rx bigint; ry bigint; cur bigint;
begin
  if op <= 0 then return 0; end if;
  fr := op - nx - ny;
  if fr < 0 then return null; end if;
  for a_extra in 0..fr loop
    rx := seed_pot_reserve_step(x, nx + a_extra, bx, p_add_step);
    ry := seed_pot_reserve_step(x + 1, ny + (fr - a_extra), by_, p_add_step);
    if rx is not null and ry is not null then
      cur := rx + ry;
      if best is null or cur > best then best := cur; end if;
    end if;
  end loop;
  return best;
end $$;

create or replace function safe_reserve(p_cnt int[], p_teams int, p_team int, p_grp int, p_half int,
                                        p_a bigint[], p_b bigint[], p_c bigint[], p_d bigint[]) returns bigint
language sql immutable set search_path = public as $$
  select safe_reserve_step(p_cnt, p_teams, p_team, p_grp, p_half, p_a, p_b, p_c, p_d, true);
$$;

create or replace function auction_max_bid(p_season uuid, p_idx int, p_person uuid) returns bigint
language plpgsql stable security definer set search_path = public as $$
declare
  ap auction_players; atm auction_teams; ph text;
  cnt int[] := auction_cnt(p_season);
  nt int := cardinality(cnt) / 4;
  half int := (select team_size / 2 from seasons where id = p_season);
  pi int; g int; lft int; res bigint; add_step boolean;
begin
  select * into ap from auction_players where season_id = p_season and person_id = p_person;
  select * into atm from auction_teams where season_id = p_season and idx = p_idx;
  if ap.person_id is null or atm.team_id is null or ap.team_id is not null then return null; end if;
  select phase into ph from auctions where season_id = p_season;
  add_step := coalesce(ph <> 'pick', true);
  pi := position(ap.pot in 'ABCD'); g := case when pi <= 2 then 1 else 2 end;
  select count(*) into lft from auction_players where season_id = p_season and pot = ap.pot and team_id is null;
  if not seed_can_take(cnt, nt, p_idx, pi, half, lft) then return null; end if;
  cnt[(p_idx - 1) * 4 + pi] := cnt[(p_idx - 1) * 4 + pi] + 1;
  res := safe_reserve_step(cnt, nt, p_idx, g, half,
    auction_bases(p_season, 'A', p_person), auction_bases(p_season, 'B', p_person),
    auction_bases(p_season, 'C', p_person), auction_bases(p_season, 'D', p_person), add_step);
  if res is null then return null; end if;
  return case when g = 1 then atm.wallet_ab else atm.wallet_cd end - res;
end $$;

create or replace function auction_note(p_season uuid, p_kind text, p_detail text, p_lot int default null, p_person uuid default null,
                                        p_team uuid default null, p_price bigint default null, p_reason text default null) returns void
language sql volatile security definer set search_path = public as $$
  insert into auction_log (season_id, kind, lot_no, phase, person_id, team_id, price, detail, reason, by_name)
  select p_season, p_kind, p_lot, a.phase, p_person, p_team, p_price, p_detail, p_reason,
         case when p_kind in ('teams', 'start', 'next', 'pause', 'resume', 'undo', 'teamsundo', 'recover') or (p_kind = 'pick' and p_reason = 'host') then seed_actor() else 'Server' end
  from (select (select phase from auctions where season_id = p_season) as phase) a;
$$;

create or replace function auction_state(p_season uuid) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare a auctions; cnt int[]; nt int; half int; add_step boolean; r jsonb;
begin
  perform auction_tick(p_season);
  select * into a from auctions where season_id = p_season;
  if not found then return null; end if;
  cnt := auction_cnt(p_season); nt := cardinality(cnt) / 4;
  half := (select team_size / 2 from seasons where id = p_season);
  add_step := a.phase <> 'pick';
  select jsonb_build_object(
    'auction', to_jsonb(a),
    'now', clock_timestamp(),
    'lot', case when a.lot_person is not null then (select jsonb_build_object('person_id', p.id, 'name', p.name, 'lichess', p.lichess,
             'rank', ap.rank, 'rating', ap.rating, 'pot', ap.pot, 'base', ap.base_price,
             'next_bid', case when a.lot_price is null then a.lot_base else a.lot_price + case when a.lot_pot in ('A', 'B') then 25000 else 20000 end end)
             from people p join auction_players ap on ap.person_id = p.id and ap.season_id = p_season where p.id = a.lot_person) end,
    'bids', coalesce((select jsonb_agg(jsonb_build_object('team_id', b.team_id, 'amount', b.amount, 'at', b.at, 'by', b.by_name) order by b.id desc)
             from auction_bids b where b.season_id = p_season and b.lot_no = a.lot_no and not b.void), '[]'),
    'teams', (select jsonb_agg(jsonb_build_object(
             'team_id', t.team_id, 'idx', t.idx, 'name', tm.name, 'captain_id', tm.captain_id,
             'captain', (select name from people where id = tm.captain_id),
             'wallet_ab', t.wallet_ab, 'wallet_cd', t.wallet_cd, 'start_ab', t.start_ab, 'start_cd', t.start_cd,
             'cnt', jsonb_build_array(cnt[(t.idx - 1) * 4 + 1], cnt[(t.idx - 1) * 4 + 2], cnt[(t.idx - 1) * 4 + 3], cnt[(t.idx - 1) * 4 + 4]),
             'reserve_ab', safe_reserve_step(cnt, nt, t.idx, 1, half, auction_bases(p_season, 'A', null), auction_bases(p_season, 'B', null), auction_bases(p_season, 'C', null), auction_bases(p_season, 'D', null), add_step),
             'reserve_cd', safe_reserve_step(cnt, nt, t.idx, 2, half, auction_bases(p_season, 'A', null), auction_bases(p_season, 'B', null), auction_bases(p_season, 'C', null), auction_bases(p_season, 'D', null), add_step),
             'max_bid', case when a.lot_state = 'bidding' and a.phase <> 'pick' then auction_max_bid(p_season, t.idx, a.lot_person) end,
             'avg_rating', (select round(avg(sp.rating)) from season_players sp where sp.team_id = t.team_id and sp.left_round is null),
             'players', (select jsonb_agg(jsonb_build_object('person_id', sp.person_id, 'name', p.name, 'pot', sp.pot, 'rating', sp.rating,
                          'price', x.price, 'how', coalesce(x.how, 'captain')) order by sp.pot, x.lot_no nulls first)
                        from season_players sp join people p on p.id = sp.person_id
                        left join auction_players x on x.season_id = p_season and x.person_id = sp.person_id
                        where sp.team_id = t.team_id and sp.left_round is null)) order by t.idx)
             from auction_teams t join teams tm on tm.id = t.team_id where t.season_id = p_season),
    'pots', (select jsonb_agg(jsonb_build_object('pot', z.pot, 'left', z.lft,
             'need', (select count(*) from auction_teams x where x.season_id = p_season and cnt[(x.idx - 1) * 4 + z.i] = 0),
             'spare', z.lft - (select count(*) from auction_teams x where x.season_id = p_season and cnt[(x.idx - 1) * 4 + z.i] = 0),
             'bases', auction_bases(p_season, z.pot, null)) order by z.i)
             from (select p.i, substr('ABCD', p.i, 1) as pot,
                          (select count(*)::int from auction_players x where x.season_id = p_season and x.pot = substr('ABCD', p.i, 1) and x.team_id is null) as lft
                   from generate_series(1, 4) p(i)) z),
    'unsold', coalesce((select jsonb_agg(jsonb_build_object('person_id', x.person_id, 'name', p.name, 'pot', x.pot, 'rank', x.rank,
             'rating', x.rating, 'base', x.base_price, 'r1_drawn', x.r1_drawn, 'r2_eligible', x.r2_eligible, 'r2_drawn', x.r2_drawn,
             'takers', case when a.phase = 'pick' then auction_takers(p_season, x.person_id) end) order by x.rank)
             from auction_players x join people p on p.id = x.person_id where x.season_id = p_season and x.team_id is null), '[]')
  ) into r;
  return r;
end $$;

create or replace function auction_resolve_stuck(p_season uuid, p_team uuid, p_person uuid, p_reason text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  a auctions := require_auction_host(p_season);
  ap auction_players; atm auction_teams; t teams;
  cnt int[]; nt int; half int; pi int; g int; lft int; pay bigint; nm text;
begin
  if length(trim(coalesce(p_reason, ''))) < 5 then
    raise exception 'Give a reason (at least 5 characters). It is shown to everyone.';
  end if;
  if a.status <> 'paused' or a.phase <> 'pick' or a.pick_turn is not null then
    raise exception 'Recovery is only available when the auction is paused and stuck in the pick round.';
  end if;
  select * into t from teams where id = p_team and season_id = p_season;
  if not found then raise exception 'Team not found.'; end if;
  select * into atm from auction_teams where team_id = p_team and season_id = p_season;
  if not found then raise exception 'Team not found in this auction.'; end if;
  select * into ap from auction_players where season_id = p_season and person_id = p_person and team_id is null;
  if not found then raise exception 'This player is not available.'; end if;
  cnt := auction_cnt(p_season); nt := cardinality(cnt) / 4;
  half := (select team_size / 2 from seasons where id = p_season);
  pi := position(ap.pot in 'ABCD'); g := case when pi <= 2 then 1 else 2 end;
  select count(*) into lft from auction_players where season_id = p_season and pot = ap.pot and team_id is null;
  if not seed_can_take(cnt, nt, atm.idx, pi, half, lft) then
    raise exception '% cannot legally take this player (team shape or pot guard).', t.name;
  end if;
  pay := least(ap.base_price, case when g = 1 then atm.wallet_ab else atm.wallet_cd end);
  select name into nm from people where id = p_person;
  perform set_config('spl.auction', '1', true);
  perform auction_note(p_season, 'recover', 'Host recovery: ' || nm || ' (' || ap.pot || ') assigned to ' || auction_team_name(atm.idx) || ' for ' || pay || ' (base ' || ap.base_price || ').',
    null, p_person, atm.team_id, pay, trim(p_reason));
  perform auction_sell(p_season, atm.idx, p_person, pay, 'pick');
  update auctions set status = 'live', paused_at = null where season_id = p_season;
  perform auction_pick_next(p_season);
  perform auction_bump(p_season);
end $$;

create or replace function auction_reset(p_season uuid, p_reason text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_entry_host(p_season);
  a auctions;
begin
  select * into a from auctions where season_id = p_season for update;
  if not found then raise exception 'There is no auction to reset.'; end if;
  if exists (select 1 from fixtures where season_id = p_season) then
    raise exception 'Delete the fixtures and mock rounds first before resetting the auction.';
  end if;
  if length(trim(coalesce(p_reason, ''))) < 5 then
    raise exception 'Give a reason (at least 5 characters). It is shown to everyone.';
  end if;
  perform set_config('spl.auction', '1', true);
  delete from auction_bids where season_id = p_season;
  delete from auction_log where season_id = p_season;
  delete from auctions where season_id = p_season;
  delete from auction_secrets where season_id = p_season;
  delete from auction_players where season_id = p_season;
  delete from teams where season_id = p_season;
  perform seed_note(p_season, null, 'auction_reset',
    'Auction (' || a.status || ', ' || a.lot_no || ' lots, seed hash ' || left(a.seed_hash, 12) || '…) deleted and reset. Teams cleared; seeding is open again.', trim(p_reason));
end $$;

revoke execute on function auction_resolve_stuck(uuid, uuid, uuid, text), auction_reset(uuid, text) from public, anon, authenticated;
grant execute on function auction_resolve_stuck(uuid, uuid, uuid, text), auction_reset(uuid, text) to authenticated;
grant execute on function seed_pot_reserve_step(int, int, bigint[], boolean),
  safe_reserve_step(int[], int, int, int, int, bigint[], bigint[], bigint[], bigint[], boolean) to anon, authenticated;

-- ==================================================================
-- Migration 035: per-season scoring_mode ('board' vs 'match'), locked after start
-- ==================================================================
alter table seasons add column if not exists scoring_mode text not null default 'board';
alter table seasons drop constraint if exists seasons_scoring_mode_check;
alter table seasons add constraint seasons_scoring_mode_check check (scoring_mode in ('board', 'match'));

create or replace function seasons_scoring_mode_lock() returns trigger
language plpgsql set search_path = public as $$
begin
  if old.status <> 'setup' and new.scoring_mode is distinct from old.scoring_mode then
    raise exception 'The season has started, so the scoring mode is fixed.';
  end if;
  return new;
end $$;

drop trigger if exists seasons_scoring_mode_lock on seasons;
create trigger seasons_scoring_mode_lock
  before update of scoring_mode on seasons for each row execute function seasons_scoring_mode_lock();

-- ==================================================================
-- Migration 036: Bench / replacement player registration
-- ==================================================================
alter table season_entries add column if not exists is_bench boolean not null default false;

create or replace function entry_positions(p_season uuid) returns table (person_id uuid, pos int, status text)
language sql stable security definer set search_path = public as $$
  with s as (select coalesce(x.n_teams, 0) as t, x.team_size as k, x.declined_teams as d,
                    entries_effectively_closed(x) as closed
             from seasons x where x.id = p_season),
       e as (select se.person_id, se.selected, se.is_bench,
                    row_number() over (order by se.is_bench asc, se.entered_at, se.person_id)::int as pos
             from season_entries se where se.season_id = p_season and se.withdrawn_at is null),
       n as (select count(*) filter (where not is_bench)::int as n from e)
  select e.person_id, e.pos,
         case when e.is_bench then 'waiting'
              when e.selected is true then 'in'
              when e.selected is false then 'waiting'
              when e.pos <= s.t * s.k then 'in'
              when not s.closed and e.pos <= (s.t + greatest((n.n - s.t * s.k) / s.k, 0)) * s.k
                   and e.pos > greatest(s.t, coalesce(s.d, 0)) * s.k then 'pending'
              else 'waiting' end
  from e, s, n;
$$;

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
  if s.status <> 'setup' or not s.entries_open or entries_effectively_closed(s) then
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
    insert into season_entries (season_id, person_id, captain_volunteer, host_volunteer, rules_hash, selected, is_bench)
      values (p_season, me, coalesce(p_captain, false), coalesce(p_host, false), p_rules_hash, null, false);
  elsif e.withdrawn_at is not null or e.is_bench then
    update season_entries
       set entered_at = now(), withdrawn_at = null, selected = null, is_bench = false,
           captain_pick = null, captain_pick_at = null,
           captain_volunteer = coalesce(p_captain, false), host_volunteer = coalesce(p_host, false),
           rules_hash = p_rules_hash, rules_at = now()
     where season_id = p_season and person_id = me;
  else
    update season_entries
       set captain_volunteer = coalesce(p_captain, false), host_volunteer = coalesce(p_host, false),
           rules_hash = p_rules_hash,
           rules_at = case when rules_hash = p_rules_hash then rules_at else now() end
     where season_id = p_season and person_id = me;
  end if;
end $$;

create or replace function set_entry_selected(p_season uuid, p_person uuid, p_selected boolean) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  nm text; st text;
begin
  if s.seed_frozen_at is not null then raise exception 'The ratings are frozen. Unfreeze them first (with a reason).'; end if;
  if not exists (select 1 from season_entries where season_id = p_season and person_id = p_person and withdrawn_at is null) then
    raise exception 'This player has not entered the season.';
  end if;
  update season_entries
     set selected = p_selected,
         is_bench = case when p_selected is true then false else is_bench end
   where season_id = p_season and person_id = p_person;
  select ep.status into st from entry_positions(p_season) ep where ep.person_id = p_person;
  if st is distinct from 'in' then
    update season_entries set captain_pick = null, captain_pick_at = null
    where season_id = p_season and person_id = p_person and captain_pick is not null;
  end if;
  select name into nm from people where id = p_person;
  perform seed_note(p_season, p_person, 'select',
    nm || ': ' || case when p_selected is true then 'checked in pool.' when p_selected is false then 'unchecked (waitlist).' else 'reset to default order.' end);
end $$;

create or replace function join_bench(p_season uuid, p_rules_hash text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons;
  me uuid := my_person_id();
  e season_entries;
  cur_status text;
  teams_exist boolean;
begin
  if me is null then raise exception 'Register as a player first.'; end if;
  select * into s from seasons where id = p_season;
  if not found then raise exception 'Season not found.'; end if;
  if s.status = 'completed' then
    raise exception '% is already completed.', s.name;
  end if;
  if s.status = 'setup' and s.entries_open and not entries_effectively_closed(s) then
    raise exception 'Main registration for % is open. Join the season directly.', s.name;
  end if;
  select exists (select 1 from season_players where season_id = p_season) into teams_exist;
  if s.status = 'setup' and not entries_effectively_closed(s) and not teams_exist then
    raise exception 'Registration for % has not opened yet.', s.name;
  end if;
  if exists (select 1 from season_players where season_id = p_season and person_id = me) then
    raise exception 'You are already playing in %.', s.name;
  end if;
  select ep.status into cur_status from entry_positions(p_season) ep where ep.person_id = me;
  if cur_status = 'in' then
    raise exception 'You are already entered in %.', s.name;
  end if;
  if p_rules_hash is null or p_rules_hash !~ '^[0-9a-f]{8,64}$' then
    raise exception 'Read and accept the rules first.';
  end if;
  select * into e from season_entries where season_id = p_season and person_id = me;
  if not found then
    insert into season_entries (season_id, person_id, captain_volunteer, host_volunteer, rules_hash, selected, is_bench)
      values (p_season, me, false, false, p_rules_hash, null, true);
  elsif e.withdrawn_at is not null then
    update season_entries
       set entered_at = now(), withdrawn_at = null, captain_volunteer = false, host_volunteer = false,
           captain_pick = null, captain_pick_at = null,
           selected = null, is_bench = true, rules_hash = p_rules_hash, rules_at = now()
     where season_id = p_season and person_id = me;
  else
    update season_entries
       set is_bench = true, selected = null,
           captain_volunteer = false, host_volunteer = false,
           captain_pick = null, captain_pick_at = null,
           rules_hash = p_rules_hash,
           rules_at = case when rules_hash = p_rules_hash then rules_at else now() end
     where season_id = p_season and person_id = me;
  end if;
end $$;

create or replace function withdraw_bench(p_season uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  me uuid := my_person_id();
  e season_entries;
  cur_status text;
begin
  if me is null then raise exception 'Sign in first.'; end if;
  if exists (select 1 from season_players where season_id = p_season and person_id = me) then
    raise exception 'You are already on a team in this season. Ask a host if you need to withdraw.';
  end if;
  select ep.status into cur_status from entry_positions(p_season) ep where ep.person_id = me;
  if cur_status = 'in' then
    raise exception 'You are already in the main pool for this season.';
  end if;
  select * into e from season_entries where season_id = p_season and person_id = me and withdrawn_at is null;
  if not found or not e.is_bench then
    raise exception 'You are not on the replacement bench for this season.';
  end if;
  update season_entries set withdrawn_at = now(), is_bench = false where season_id = p_season and person_id = me;
end $$;

create or replace function my_bench(p_season uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from season_entries
    where season_id = p_season and person_id = my_person_id() and withdrawn_at is null and is_bench
  );
$$;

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
  if s.seed_frozen_at is not null then
    raise exception 'The ratings are frozen. Unfreeze them first (with a reason).';
  end if;
  select count(*) into n from season_entries where season_id = p_season and withdrawn_at is null and not is_bench;
  if p_n > coalesce(s.n_teams, 0) and p_n * s.team_size > n then
    raise exception '% teams need % players; % have entered.', p_n, p_n * s.team_size, n;
  end if;
  update seasons set n_teams = p_n where id = p_season;
end $$;

create or replace function decline_team(p_season uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_entry_host(p_season);
  n int;
begin
  select count(*) into n from season_entries where season_id = p_season and withdrawn_at is null and not is_bench;
  update seasons set declined_teams = coalesce(s.n_teams, 0) + greatest((n - coalesce(s.n_teams, 0) * s.team_size) / s.team_size, 0)
    where id = p_season;
end $$;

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
  update season_entries set withdrawn_at = now(), is_bench = false where season_id = p_season and person_id = me;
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
    em := nullif(lower(trim(coalesce(p_email, ''))), '');
    li := lower(trim(coalesce(p_lichess, '')));
    cc := nullif(lower(trim(coalesce(p_chesscom, ''))), '');
    tg := nullif(ltrim(trim(coalesce(p_telegram, '')), '@'), '');
    if nm = '' then raise exception 'Enter the player''s name.'; end if;
    if em is not null and em !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'Enter a valid email address, or leave it empty.'; end if;
    if li !~ '^[a-z0-9_-]{2,30}$' then raise exception 'Enter a valid Lichess ID.'; end if;
    if cc is not null and cc !~ '^[a-z0-9_-]{3,25}$' then raise exception 'Enter a valid Chess.com ID, or leave it empty.'; end if;
    if tg is not null and tg !~ '^[A-Za-z0-9_]{3,32}$' then raise exception 'Enter a valid Telegram username, or leave it empty.'; end if;
    msgs := registration_conflicts(em, li, cc);
    if cardinality(msgs) > 0 then raise exception '%', array_to_string(msgs, ' '); end if;
    if em is not null then select person_id into pid from person_contacts where email = em; end if;
    if pid is null then select id into pid from people where lichess = li; end if;
    if pid is null and cc is not null then select id into pid from people where chesscom = cc; end if;
    if pid is null then
      insert into people (name, lichess, chesscom) values (nm, li, cc) returning id into pid;
    else
      update people set name = nm, lichess = li, chesscom = coalesce(cc, chesscom) where id = pid;
    end if;
    if em is not null or tg is not null then
      insert into person_contacts (person_id, email, telegram) values (pid, em, tg)
      on conflict (person_id) do update set email = coalesce(excluded.email, person_contacts.email),
                                            telegram = coalesce(excluded.telegram, person_contacts.telegram);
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
    insert into season_entries (season_id, person_id, captain_volunteer, host_volunteer, rules_hash, is_bench)
      values (p_season, pid, coalesce(p_captain, false), coalesce(p_host, false), h, false);
  elsif e.withdrawn_at is not null or e.is_bench then
    update season_entries set entered_at = now(), withdrawn_at = null, selected = null, is_bench = false,
      captain_pick = null, captain_pick_at = null,
      captain_volunteer = coalesce(p_captain, false), host_volunteer = coalesce(p_host, false), rules_hash = h, rules_at = now()
      where season_id = p_season and person_id = pid;
  else
    raise exception 'This player has already entered this season.';
  end if;
  perform seed_note(p_season, pid, 'add_entry', nm || ' added by host.');
  return pid;
end $$;

revoke execute on function join_bench(uuid, text), withdraw_bench(uuid), my_bench(uuid) from public, anon;
grant execute on function join_bench(uuid, text), withdraw_bench(uuid), my_bench(uuid) to authenticated;

-- ==================================================================
-- Migration 037: captain charge = base price x market multiplier
-- ==================================================================
-- 037: captain charge = base price × market multiplier (decided 2026-12-29). Safe to run twice.
-- Multiplier of a group = teams × group wallet ÷ base-price total of every player in the group (captains included).
-- The charge is rounded half up to the group's bid step (A/B 25,000, C/D 20,000). No wallet or no base total: the base price.
-- Cap (option 1, decided 2026-12-29): given the team's start reserve, the charge is at most group wallet − reserve,
-- rounded down to the bid step, and never below the base price. The start check then holds.
-- Teams that already exist keep their stored wallets. A season in auction must be reset and its teams created again.
-- Mirrors captainCharge and seedTeams in js/rules.js. The return type of seed_teams is unchanged:
-- charge = season wallet − team wallet of the captain's group.

create or replace function seed_captain_charge(p_season uuid, p_pot text, p_base bigint, p_reserve bigint default null) returns bigint
language plpgsql stable security definer set search_path = public as $$
declare
  s seasons; ab boolean := p_pot in ('A', 'B'); w bigint; tot numeric; n int; step numeric; market bigint;
begin
  select * into s from seasons where id = p_season;
  if not found then return coalesce(p_base, 0); end if;
  w := case when ab then s.wallet_ab else s.wallet_cd end;
  select coalesce(sum(x.base_price), 0) into tot from seed_table(p_season) x where x.pot is not null and (x.pot in ('A', 'B')) = ab;
  n := coalesce(nullif(s.n_teams, 0), (select count(*)::int from seed_table(p_season) x where x.captain_pick = 'yes'));
  if w is null or tot = 0 or n = 0 then return coalesce(p_base, 0); end if;
  step := case when ab then 25000 else 20000 end;
  market := (floor((2 * coalesce(p_base, 0)::numeric * n * w + tot * step) / (2 * tot * step)) * step)::bigint;
  if p_reserve is null then return market; end if;
  return greatest(coalesce(p_base, 0), least(market, (floor((w - p_reserve)::numeric / step) * step)::bigint));
end $$;

create or replace function seed_teams(p_season uuid)
returns table (team int, person_id uuid, name text, pot text, base_price bigint,
               wallet_ab bigint, reserve_ab bigint, wallet_cd bigint, reserve_cd bigint)
language plpgsql stable security definer set search_path = public as $$
declare
  s seasons;
  caps record;
  cnt int[] := '{}';
  t int := 0;
  half int;
  charge bigint;
  ba bigint[]; bb bigint[]; bc bigint[]; bd bigint[];
begin
  select * into s from seasons where id = p_season;
  if not found then return; end if;
  half := s.team_size / 2;
  select coalesce(array_agg(x.base_price order by x.base_price) filter (where x.pot = 'A'), '{}'),
         coalesce(array_agg(x.base_price order by x.base_price) filter (where x.pot = 'B'), '{}'),
         coalesce(array_agg(x.base_price order by x.base_price) filter (where x.pot = 'C'), '{}'),
         coalesce(array_agg(x.base_price order by x.base_price) filter (where x.pot = 'D'), '{}')
    into ba, bb, bc, bd from seed_table(p_season) x where x.captain_pick is distinct from 'yes';
  for caps in select * from seed_table(p_season) x where x.captain_pick = 'yes' order by x.rank loop
    cnt := cnt || array[(caps.pot = 'A')::int, (caps.pot = 'B')::int, (caps.pot = 'C')::int, (caps.pot = 'D')::int];
  end loop;
  for caps in select * from seed_table(p_season) x where x.captain_pick = 'yes' order by x.rank loop
    t := t + 1;
    team := t; person_id := caps.person_id; name := caps.name; pot := caps.pot; base_price := caps.base_price;
    reserve_ab := safe_reserve(cnt, cardinality(cnt) / 4, t, 1, half, ba, bb, bc, bd);
    reserve_cd := safe_reserve(cnt, cardinality(cnt) / 4, t, 2, half, ba, bb, bc, bd);
    charge := seed_captain_charge(p_season, caps.pot, caps.base_price, case when caps.pot in ('A', 'B') then reserve_ab else reserve_cd end);
    wallet_ab := s.wallet_ab - case when caps.pot in ('A', 'B') then charge else 0 end;
    wallet_cd := s.wallet_cd - case when caps.pot in ('C', 'D') then charge else 0 end;
    return next;
  end loop;
end $$;

revoke execute on function seed_captain_charge(uuid, text, bigint, bigint), seed_teams(uuid) from public;
grant execute on function seed_captain_charge(uuid, text, bigint, bigint), seed_teams(uuid) to anon, authenticated;

-- Migration 033: league board points lock and active-player roster check
-- Migration 033: league board points lock and active-player roster check (26 Dec 2026).
-- Safe to run twice.
--   (1) A host edits the league board points on Setup. They lock when the season starts: after status 'setup'
--       a change of seasons.board_points is refused. Never on INSERT. The range and the equal White/Black split
--       stay in seasons_playoff_points_lock (020/024). Separate trigger, like 026.
--   (2) roster_error counts only active players (season_players.left_round is null). A player who left after a
--       replacement no longer counts as a member of the team, so start_season accepts a replaced roster.

create or replace function seasons_league_points_lock() returns trigger
language plpgsql set search_path = public as $$
begin
  if old.status <> 'setup' and new.board_points is distinct from old.board_points then
    raise exception 'The season has started, so the league board points are fixed.';
  end if;
  return new;
end $$;

drop trigger if exists seasons_league_points_lock on seasons;
create trigger seasons_league_points_lock
  before update of board_points on seasons for each row execute function seasons_league_points_lock();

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
      (select count(*) from season_players sp where sp.team_id = t.id and sp.left_round is null) <> s.team_size or
      (select count(*) from season_players sp where sp.team_id = t.id and sp.left_round is null and sp.pot in ('A', 'B')) <> s.team_size / 2)) then
    return format('Each team needs exactly %s players: %s A/B and %s C/D.', s.team_size, s.team_size / 2, s.team_size / 2);
  end if;
  return null;
end $$;

-- Migration 038: state guards
-- 038: state guards. Safe to run twice.
--   (1) The number of teams and the players per team are fixed while an auction row exists (any status).
--   (2) Clearing an expired closing date keeps the entries closed. Entries cannot reopen while the ratings are frozen.
--   (3) auction_undo_teams locks the auctions row, as auction_reset does.

create or replace function guard_season_shape() returns trigger
language plpgsql set search_path = public as $$
begin
  if old.status <> 'setup' and (new.n_teams is distinct from old.n_teams
      or new.team_size is distinct from old.team_size or new.legs is distinct from old.legs
      or new.league_boards is distinct from old.league_boards) then
    raise exception 'The number of teams, the players per team, the league boards and the league legs are fixed once the season starts.';
  end if;
  if (new.n_teams is distinct from old.n_teams or new.team_size is distinct from old.team_size)
      and exists (select 1 from auctions where season_id = new.id) then
    raise exception 'The number of teams and the players per team are fixed while the auction teams exist. Undo the teams or reset the auction first.';
  end if;
  return new;
end $$;

drop trigger if exists guard_season_shape on seasons;
create trigger guard_season_shape before update of n_teams, team_size, legs, league_boards on seasons for each row execute function guard_season_shape();

create or replace function set_entries(p_season uuid, p_open boolean) returns void
language plpgsql volatile security definer set search_path = public as $$
declare s seasons := require_entry_host(p_season);
begin
  if p_open then
    if s.seed_frozen_at is not null then raise exception 'The ratings are frozen. Unfreeze them first (with a reason).'; end if;
    if exists (select 1 from season_players where season_id = p_season) then
      raise exception 'The teams are set. Entries cannot open again.';
    end if;
    if s.n_teams is null then raise exception 'Set the planned number of teams first.'; end if;
    update seasons
       set entries_open = true,
           entries_closed_at = null,
           entries_close_at = case when entries_close_at is not null and entries_close_at <= now() then null else entries_close_at end
     where id = p_season;
  else
    update seasons set entries_open = false, entries_closed_at = coalesce(entries_closed_at, now()) where id = p_season;
  end if;
end $$;


create or replace function set_entries_deadline(p_season uuid, p_close_at timestamptz, p_open boolean default false) returns void
language plpgsql volatile security definer set search_path = public as $$
declare s seasons := require_seed_host(p_season);
begin
  -- A future closing date on closed entries reopens them: refused while the ratings are frozen.
  if p_close_at is not null and p_close_at > now() and s.seed_frozen_at is not null
      and (coalesce(p_open, false) or entries_effectively_closed(s)) then
    raise exception 'The ratings are frozen. Unfreeze them first (with a reason).';
  end if;
  if p_close_at is not null and p_close_at > now() and (coalesce(p_open, false) or s.entries_closed_at is not null) then
    if s.n_teams is null then raise exception 'Set the planned number of teams first.'; end if;
    update seasons set entries_close_at = p_close_at, entries_open = true, entries_closed_at = null where id = p_season;
  elsif p_close_at is null and s.entries_close_at <= now() then
    -- Clearing an expired closing date keeps the entries closed.
    update seasons set entries_close_at = null, entries_open = false, entries_closed_at = coalesce(entries_closed_at, s.entries_close_at) where id = p_season;
  else
    update seasons set entries_close_at = p_close_at where id = p_season;
  end if;
  perform seed_note(p_season, null, 'deadline',
    case when p_close_at is null then 'Registration closing date cleared.'
         else 'Registration closing date set to ' || to_char(p_close_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') || ' IST.' end);
end $$;


-- Undo the teams before the auction starts (public reason). Seeding opens again.
create or replace function auction_undo_teams(p_season uuid, p_reason text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare s seasons := require_entry_host(p_season); a auctions;
begin
  select * into a from auctions where season_id = p_season for update;
  if not found then raise exception 'There are no auction teams to undo.'; end if;
  if a.status <> 'ready' then raise exception 'The auction has started. The teams cannot be undone.'; end if;
  if length(trim(coalesce(p_reason, ''))) < 5 then raise exception 'Give a reason (at least 5 characters). It is shown to everyone.'; end if;
  perform set_config('spl.auction', '1', true);
  delete from auction_log where season_id = p_season;
  delete from auctions where season_id = p_season;
  delete from auction_secrets where season_id = p_season;
  delete from auction_players where season_id = p_season;
  delete from teams where season_id = p_season;   -- auction_teams and season_players go with them
  perform seed_note(p_season, null, 'teams', 'Teams undone. Seeding is open again.', trim(p_reason));
end $$;


revoke execute on function set_entries(uuid, boolean), set_entries_deadline(uuid, timestamptz, boolean), auction_undo_teams(uuid, text) from public, anon, authenticated;
grant execute on function set_entries(uuid, boolean), set_entries_deadline(uuid, timestamptz, boolean), auction_undo_teams(uuid, text) to authenticated;

-- Migration 039: result lock
-- 039: result lock (decided 2027-01-02). Safe to run twice.
-- A substitution, a Destiny Swap or a lineup correction is refused when a board involved already has a result.
-- This holds for everyone, hosts and organizers included. To change the board, a host first
-- deletes its result (report_result with an empty outcome), then the change is allowed.
-- The same holds for a lineup correction: submit_lineup refuses to give a board that has a result
-- to another player (a host correction, league or playoff). Re-saving the same player is allowed.
-- Why: a result belongs to the player who played the game. Changing that player afterwards
-- would leave a result that does not match the lineup.

create or replace function make_substitution(p_fixture uuid, p_team uuid, p_board int, p_in uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  s seasons;
  l lineups;
  mock boolean;
  admin boolean;
  v_out uuid;
  pot_out char(1);
  pot_in char(1);
  ab int;
  err text;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  select * into s from seasons where id = f.season_id;
  if f.round >= 100 then raise exception 'All % players play in a playoff match. Use a Destiny Swap to change boards.', s.team_size; end if;
  if s.league_boards >= s.team_size then
    if s.team_size = 4 then
      raise exception 'Substitutions are not used in 4-player seasons: every lineup is 2 A/B + 2 C/D.';
    end if;
    raise exception 'Substitutions are not used when all % players play (% A/B + % C/D).', s.team_size, s.league_boards / 2, s.league_boards / 2;
  end if;
  mock := f.round < 0;
  admin := host_of_fixture(p_fixture);
  if not (admin or is_captain(p_team)) then raise exception 'Only the team captain or a host can substitute.'; end if;
  if not admin and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if not admin and not lineup_revealed(p_fixture) then raise exception 'Before the deadline, change the lineup itself. Substitutions start at 23:30 on the deadline day.'; end if;
  if not exists (select 1 from lineups where fixture_id = p_fixture and team_id = p_team) then raise exception 'There is no lineup to change.'; end if;
  if p_board not between 0 and s.league_boards - 1 then raise exception 'Pick a board.'; end if;
  if exists (select 1 from results where fixture_id = p_fixture and board = p_board) then
    raise exception 'Board % already has a result. A host must delete the result first.', p_board + 1;
  end if;
  select * into l from lineups where fixture_id = p_fixture and team_id = p_team;
  if not mock and (select count(*) from substitutions x join fixtures fx on fx.id = x.fixture_id
                   where x.team_id = p_team and fx.round between 0 and 99) >= s.subs then
    raise exception 'No substitutions left in the league phase.';
  end if;
  select pot into pot_in from season_players where season_id = f.season_id and person_id = p_in and team_id = p_team;
  if pot_in is null then raise exception 'The replacement is not on the team.'; end if;
  if not plays_in(f.season_id, p_team, p_in, f.round) then raise exception 'That player does not play for the team in this round.'; end if;
  if p_in = any (l.boards) then raise exception 'That player is already in the lineup.'; end if;
  v_out := l.boards[p_board + 1];
  if not mock then
    select pot into pot_out from season_players where season_id = f.season_id and person_id = v_out;
    if (pot_out in ('A', 'B')) <> (pot_in in ('A', 'B')) then
      select count(*) into ab from season_players
        where season_id = f.season_id and pot in ('A', 'B')
          and person_id = any (array_replace(l.boards, v_out, p_in));
      if ab <> s.league_boards / 2 + 1 then
        raise exception 'A substitute must come from the same pool group (A/B or C/D) unless the Joker or an earned % A/B option is used.', s.league_boards / 2 + 1;
      end if;
    end if;
  end if;
  update lineups set boards[p_board + 1] = p_in where fixture_id = p_fixture and team_id = p_team;
  if not admin and not mock then
    err := lineup_sequence_error(p_team);
    if err is not null then raise exception '%', err; end if;
  end if;
  insert into substitutions (fixture_id, team_id, board, out_person, in_person, created_by)
  values (p_fixture, p_team, p_board, v_out, p_in, my_person_id());
  delete from slots where fixture_id = p_fixture and board = p_board
    and side = case when p_team = f.home_team then 'h' else 'a' end;
end $$;

create or replace function destiny_swap(p_fixture uuid, p_team uuid, p_a int, p_b int) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  s seasons;
  start_at timestamptz;
  admin boolean;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  if f.round < 100 then raise exception 'A Destiny Swap is for playoff matches only.'; end if;
  admin := host_of_fixture(p_fixture);
  select * into s from seasons where id = f.season_id;
  if not (admin or is_captain(p_team)) then raise exception 'Only the team captain or a host can use a Destiny Swap.'; end if;
  if p_team not in (f.home_team, f.away_team) then raise exception 'That team does not play this match.'; end if;
  if not admin and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if p_a = p_b or p_a not between 0 and s.team_size - 1 or p_b not between 0 and s.team_size - 1 then raise exception 'Pick two different boards.'; end if;
  if exists (select 1 from results where fixture_id = p_fixture and board in (p_a, p_b)) then
    raise exception 'Board % already has a result. A host must delete the result first.',
      (select min(board) + 1 from results where fixture_id = p_fixture and board in (p_a, p_b));
  end if;
  if (select count(*) from destiny_swaps d join fixtures x on x.id = d.fixture_id
      where d.team_id = p_team and x.season_id = s.id) >= s.destiny_swaps then
    raise exception 'No Destiny Swaps left this season.';
  end if;
  if (select count(*) from lineups where fixture_id = p_fixture) <> 2 then raise exception 'Both lineups must be in and shown first.'; end if;
  select greatest(lineup_reveal_at(p_fixture), max(submitted_at)) into start_at from lineups where fixture_id = p_fixture;
  if not admin then
    if start_at is null or now() < start_at then raise exception 'The lineups are not shown yet.'; end if;
    if now() >= start_at + interval '2 hours' then raise exception 'The 2 hours for a Destiny Swap have passed.'; end if;
  end if;
  update lineups set boards[p_a + 1] = boards[p_b + 1], boards[p_b + 1] = boards[p_a + 1]
    where fixture_id = p_fixture and team_id = p_team;
  insert into destiny_swaps (fixture_id, team_id, board_a, board_b, created_by) values (p_fixture, p_team, p_a, p_b, my_person_id());
  delete from slots where fixture_id = p_fixture and board in (p_a, p_b)
    and side = case when p_team = f.home_team then 'h' else 'a' end;
end $$;


create or replace function submit_lineup(p_fixture uuid, p_team uuid, p_boards uuid[]) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  admin boolean;
  mock boolean;
  po boolean;
  nb int;
  err text;
  pl uuid;
  locked int;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  admin := host_of_fixture(p_fixture);
  mock := f.round < 0;
  po := f.round >= 100;
  nb := case when po then (select team_size from seasons where id = f.season_id)
             else (select league_boards from seasons where id = f.season_id) end;
  if p_team not in (f.home_team, f.away_team) then raise exception 'That team does not play this match.'; end if;
  if not (admin or is_captain(p_team)) then raise exception 'Only the team captain or a host can submit this lineup.'; end if;
  if not admin and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if cardinality(p_boards) <> nb then raise exception 'Pick a player for all % boards.', nb; end if;
  if mock then
    if (select count(y) from unnest(p_boards) y) = 0 then raise exception 'Pick at least one player.'; end if;
  elsif array_position(p_boards, null) is not null then
    raise exception 'Pick a player for all % boards.', nb;
  end if;
  if (select count(distinct y) from unnest(p_boards) y) <> (select count(y) from unnest(p_boards) y) then
    raise exception 'The same player is on two boards.';
  end if;
  foreach pl in array p_boards loop
    continue when pl is null;
    if not exists (select 1 from season_players sp where sp.season_id = f.season_id and sp.person_id = pl and sp.team_id = p_team) then
      raise exception 'A player on this lineup is not on the team.';
    end if;
    if not plays_in(f.season_id, p_team, pl, f.round) then
      raise exception '% does not play for the team in this round (left the team, or a replacement from a later round).',
        (select name from people where id = pl);
    end if;
  end loop;
  -- 13:00 IST on playing day 1: a league lineup still missing is a forfeit (user rule, 13 Dec 2026).
  -- Only a host can send it after that time.
  if not admin and not mock and not po and lineup_forfeit_at(p_fixture) is not null and now() >= lineup_forfeit_at(p_fixture)
     and not exists (select 1 from lineups where fixture_id = p_fixture and team_id = p_team) then
    raise exception 'It is past 13:00 IST on playing day 1, so the missing lineup is a forfeit. Only a host can change that.';
  end if;
  -- After the deadline a captain may still send a missing lineup, but not change one: that is a substitution
  -- (league) or a Destiny Swap (playoffs).
  if not admin and lineup_revealed(p_fixture)
     and exists (select 1 from lineups where fixture_id = p_fixture and team_id = p_team) then
    raise exception 'The lineup deadline has passed. Use a % instead.', case when po then 'Destiny Swap' else 'substitution' end;
  end if;
  -- Result lock: a board with a result keeps its player. Applies to hosts too; a host deletes the result first.
  select min(r.board) into locked from results r join lineups l on l.fixture_id = r.fixture_id and l.team_id = p_team
   where r.fixture_id = p_fixture and r.board < cardinality(p_boards) and r.board < cardinality(l.boards)
     and l.boards[r.board + 1] is distinct from p_boards[r.board + 1];
  if locked is not null then
    raise exception 'Board % already has a result. A host must delete the result first.', locked + 1;
  end if;
  insert into lineups (fixture_id, team_id, boards, submitted_by, late)
  values (p_fixture, p_team, p_boards, my_person_id(), lineup_revealed(p_fixture) and not mock and not po)
  on conflict (fixture_id, team_id) do update
    set boards = excluded.boards, submitted_at = now(), submitted_by = excluded.submitted_by;
  if not admin and not mock and not po then
    err := lineup_sequence_error(p_team);
    if err is not null then raise exception '%', err; end if;
  end if;
end $$;

-- Migration 040: player stats
-- 040: Player stats from public Lichess and Chess.com games, shown to captains in the auction. Safe to run twice.
-- Written by Aniket Bhoir on the dev server; rebuilt from the dev database on 2027-01-02.
-- Adds the table player_stats (read by everyone) and the function save_player_stats(season, rows) (hosts of the season only).
-- The host's browser reads the public APIs and saves the result through save_player_stats(). Everyone can read it.
-- No auction table or function is touched.

create table if not exists player_stats (
  person_id uuid primary key references people on delete cascade,
  sources jsonb not null,
  ratings jsonb not null,
  summary jsonb not null,
  recent jsonb not null,
  tags jsonb not null,
  fetched_at timestamptz not null default now()
);
alter table player_stats enable row level security;
drop policy if exists public_read on player_stats;
create policy public_read on player_stats for select to anon, authenticated using (true);
grant select on player_stats to anon, authenticated;
revoke insert, update, delete, truncate on player_stats from anon, authenticated;

create or replace function save_player_stats(p_season uuid, p_rows jsonb) returns int
language plpgsql volatile security definer set search_path = public as $$
declare
  r jsonb;
  x jsonb;
  pid uuid;
  n int := 0;
  bad constant text := 'The player stats are not valid.';
begin
  if not coalesce(is_host(p_season), false) then raise exception 'Only a host of this season can do this.'; end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then raise exception '%', bad; end if;
  if jsonb_array_length(p_rows) > 100 then raise exception 'Save at most 100 players at a time.'; end if;
  for r in select value from jsonb_array_elements(p_rows) loop
    if jsonb_typeof(r) is distinct from 'object' then raise exception '%', bad; end if;
    if octet_length(r::text) > 32768 then raise exception 'The stats of one player are too large.'; end if;
    if jsonb_typeof(r -> 'person_id') is distinct from 'string'
       or (r ->> 'person_id') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then raise exception '%', bad; end if;
    pid := (r ->> 'person_id')::uuid;
    if not exists (select 1 from season_entries where season_id = p_season and person_id = pid and withdrawn_at is null)
       and not exists (select 1 from season_players where season_id = p_season and person_id = pid) then
      raise exception 'This player is not in this season.';
    end if;
    if jsonb_typeof(r -> 'sources') is distinct from 'array' or jsonb_typeof(r -> 'ratings') is distinct from 'object'
       or jsonb_typeof(r -> 'summary') is distinct from 'object' or jsonb_typeof(r -> 'recent') is distinct from 'array'
       or jsonb_typeof(r -> 'tags') is distinct from 'array' then raise exception '%', bad; end if;
    if jsonb_array_length(r -> 'sources') > 2 or jsonb_array_length(r -> 'recent') > 10 or jsonb_array_length(r -> 'tags') > 4 then raise exception '%', bad; end if;
    for x in select value from jsonb_array_elements(r -> 'sources') loop
      if jsonb_typeof(x) is distinct from 'object' or coalesce(x ->> 'site', '') not in ('lichess', 'chesscom')
         or coalesce(x ->> 'username', '') !~ '^[A-Za-z0-9_-]{2,30}$' or jsonb_typeof(x -> 'games') is distinct from 'number' then raise exception '%', bad; end if;
    end loop;
    for x in select value from jsonb_array_elements(r -> 'recent') loop
      if jsonb_typeof(x) is distinct from 'object' then raise exception '%', bad; end if;
      if jsonb_typeof(x -> 'url') is distinct from 'null'
         and (jsonb_typeof(x -> 'url') is distinct from 'string' or (x ->> 'url') !~ '^https://(lichess\.org|www\.chess\.com)/') then
        raise exception 'A game link must start with https://lichess.org/ or https://www.chess.com/.';
      end if;
      if coalesce(x ->> 'result', '') not in ('w', 'd', 'l') then raise exception '%', bad; end if;
    end loop;
    for x in select value from jsonb_array_elements(r -> 'tags') loop
      if jsonb_typeof(x) is distinct from 'object' or jsonb_typeof(x -> 'text') is distinct from 'string' or jsonb_typeof(x -> 'good') is distinct from 'boolean' then raise exception '%', bad; end if;
    end loop;
    insert into player_stats (person_id, sources, ratings, summary, recent, tags, fetched_at)
      values (pid, r -> 'sources', r -> 'ratings', r -> 'summary', r -> 'recent', r -> 'tags', now())
      on conflict (person_id) do update set sources = excluded.sources, ratings = excluded.ratings, summary = excluded.summary,
        recent = excluded.recent, tags = excluded.tags, fetched_at = excluded.fetched_at;
    n := n + 1;
  end loop;
  return n;
end $$;

revoke execute on function save_player_stats(uuid, jsonb) from public, anon;
grant execute on function save_player_stats(uuid, jsonb) to authenticated;

-- Migration 041: auction board
-- 041: public auction board (2026-12-28). Safe to run twice.
-- Written by Aniket Bhoir on the dev server; rebuilt from the dev database on 2027-01-02.
-- Adds the function auction_board(season), read-only, for anon and authenticated: the page board.html calls it.
-- auction_board returns everything the big-screen page needs. It only reads: no clock tick, no lock, no write,
-- so any number of screens can poll it. The server still closes a lot only through auction_tick (auction_state).
-- Differences from auction_state: no reserves and no takers (both heavy), plus all sales and the total spend.
create or replace function auction_board(p_season uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare a auctions; cnt int[]; bidding boolean; r jsonb;
begin
  select * into a from auctions where season_id = p_season;
  if not found then return null; end if;
  cnt := auction_cnt(p_season);
  bidding := coalesce(a.lot_state = 'bidding' and a.phase <> 'pick', false);
  select jsonb_build_object(
    'auction', case when a.status = 'done' then to_jsonb(a) else to_jsonb(a) - 'seed' end,
    'now', clock_timestamp(),
    'season', (select jsonb_build_object('id', s.id, 'name', s.name, 'slug', s.slug, 'team_size', s.team_size, 's_tier_count', s.s_tier_count)
               from seasons s where s.id = p_season),
    'lot', case when a.lot_person is not null then (select jsonb_build_object('person_id', p.id, 'name', p.name, 'lichess', p.lichess,
             'rank', ap.rank, 'rating', ap.rating, 'pot', ap.pot, 'base', ap.base_price,
             'next_bid', case when a.lot_price is null then a.lot_base else a.lot_price + case when a.lot_pot in ('A', 'B') then 25000 else 20000 end end)
             from people p join auction_players ap on ap.person_id = p.id and ap.season_id = p_season where p.id = a.lot_person) end,
    'bids', coalesce((select jsonb_agg(jsonb_build_object('team_id', b.team_id, 'amount', b.amount, 'at', b.at, 'by', b.by_name) order by b.id desc)
             from auction_bids b where b.season_id = p_season and b.lot_no = a.lot_no and not b.void), '[]'),
    'teams', coalesce((select jsonb_agg(jsonb_build_object(
             'team_id', t.team_id, 'idx', t.idx, 'name', tm.name, 'captain_id', tm.captain_id,
             'captain', (select name from people where id = tm.captain_id),
             'wallet_ab', t.wallet_ab, 'wallet_cd', t.wallet_cd, 'start_ab', t.start_ab, 'start_cd', t.start_cd,
             'cnt', jsonb_build_array(cnt[(t.idx - 1) * 4 + 1], cnt[(t.idx - 1) * 4 + 2], cnt[(t.idx - 1) * 4 + 3], cnt[(t.idx - 1) * 4 + 4]),
             'max_bid', case when bidding then auction_max_bid(p_season, t.idx, a.lot_person) end,
             'avg_rating', (select round(avg(sp.rating)) from season_players sp where sp.team_id = t.team_id and sp.left_round is null),
             'players', (select jsonb_agg(jsonb_build_object('person_id', sp.person_id, 'name', p.name, 'pot', sp.pot, 'rating', sp.rating,
                          'price', x.price, 'how', coalesce(x.how, 'captain')) order by sp.pot, x.lot_no nulls first)
                        from season_players sp join people p on p.id = sp.person_id
                        left join auction_players x on x.season_id = p_season and x.person_id = sp.person_id
                        where sp.team_id = t.team_id and sp.left_round is null)) order by t.idx)
             from auction_teams t join teams tm on tm.id = t.team_id where t.season_id = p_season), '[]'),
    'pots', (select jsonb_agg(jsonb_build_object('pot', z.pot, 'left', z.lft, 'need', z.need, 'spare', z.lft - z.need) order by z.i)
             from (select p.i, substr('ABCD', p.i, 1) as pot,
                          (select count(*)::int from auction_players x where x.season_id = p_season and x.pot = substr('ABCD', p.i, 1) and x.team_id is null) as lft,
                          (select count(*)::int from auction_teams x where x.season_id = p_season and cnt[(x.idx - 1) * 4 + p.i] = 0) as need
                   from generate_series(1, 4) p(i)) z),
    'unsold', coalesce((select jsonb_agg(jsonb_build_object('person_id', x.person_id, 'name', p.name, 'pot', x.pot, 'rank', x.rank,
             'rating', x.rating, 'base', x.base_price, 'r1_drawn', x.r1_drawn, 'r2_eligible', x.r2_eligible, 'r2_drawn', x.r2_drawn) order by x.rank)
             from auction_players x join people p on p.id = x.person_id where x.season_id = p_season and x.team_id is null), '[]'),
    'sales', coalesce((select jsonb_agg(jsonb_build_object('person_id', x.person_id, 'name', p.name, 'pot', x.pot, 'rank', x.rank,
             'rating', x.rating, 'base', x.base_price, 'team_id', x.team_id, 'price', x.price, 'how', x.how, 'lot_no', x.lot_no, 'at', x.sold_at) order by x.sold_at, x.lot_no, x.rank)
             from auction_players x join people p on p.id = x.person_id where x.season_id = p_season and x.team_id is not null), '[]'),
    'total_spend', (select coalesce(sum(x.price), 0) from auction_players x where x.season_id = p_season and x.team_id is not null)
  ) into r;
  return r;
end $$;

revoke execute on function auction_board(uuid) from public;
grant execute on function auction_board(uuid) to anon, authenticated;
