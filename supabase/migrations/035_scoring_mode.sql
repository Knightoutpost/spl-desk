-- 035: per-season scoring_mode ('board' vs 'match' 4/2/0), locked once the season starts (2026-12-26).
-- Safe to run twice.
--   * Existing seasons default to 'board' (board points + team-battle bonus - late penalties) so completed and
--     historical tables and playoff brackets are never rewritten.
--   * New seasons can choose 'match' (4 win, 2 draw, 0 loss + team-battle bonus 8/6/4/2 - late penalties;
--     tiebreaks: board points, head-to-head mini-table board points, matches won).
--   * Once status <> 'setup', changing scoring_mode is refused by trigger seasons_scoring_mode_lock.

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
