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
