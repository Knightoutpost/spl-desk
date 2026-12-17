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
