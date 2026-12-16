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
