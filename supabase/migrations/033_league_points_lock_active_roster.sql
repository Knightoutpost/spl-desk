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
