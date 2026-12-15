-- Migration 020: playoff board points screen (PO-4, 15 Dec 2026).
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
