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
