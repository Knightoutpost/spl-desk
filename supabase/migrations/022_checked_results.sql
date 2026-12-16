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
