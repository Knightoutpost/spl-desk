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
