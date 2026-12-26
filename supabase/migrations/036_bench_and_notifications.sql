-- 036: Bench / replacement player registration when main season entries are closed,
-- and notification deduplication support when a new season opens registration. Safe to run twice.

alter table season_entries add column if not exists is_bench boolean not null default false;
update season_entries set selected = null where is_bench and selected is false;

-- Keep bench rows ordered after all main-pool entrants, always 'waiting', and excluded from main-pool capacity counts.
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

-- Join main season entries: if the player was previously on the bench, promote them into the main pool (clear is_bench & selected).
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

-- When a host checks a player into the main pool, clear is_bench as well.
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

-- Join the replacement bench for an ongoing or closed-entry season.
-- Refused if the season is completed, if registration has not opened yet, if main registration is open,
-- or if the player is already playing on a team / already 'in' the main pool.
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

-- Withdraw from the replacement bench (only when not on a team and not 'in' the main pool).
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

-- Separate helper so my_entry(uuid) keeps its original 7-column return type (014 rerun stays compatible).
create or replace function my_bench(p_season uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from season_entries
    where season_id = p_season and person_id = my_person_id() and withdrawn_at is null and is_bench
  );
$$;

-- R1: Exclude bench rows from team-count capacity and decline calculations.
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

-- R2: Clear is_bench on leave_season and promote bench/withdrawn rows cleanly in host_add_entry.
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
