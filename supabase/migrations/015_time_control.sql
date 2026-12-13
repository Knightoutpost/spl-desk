-- 015: time control per season (user decision 13 Dec 2026). Safe to run twice.
--   * Hosts pick 10+5 or 15+10 when they create the season. The standard rules, the Guide and the game card show it.
--   * Fixed once the season starts (players arrange their games by it).

alter table seasons add column if not exists time_control text not null default '10+5';
alter table seasons drop constraint if exists seasons_time_control_check;
alter table seasons add constraint seasons_time_control_check check (time_control in ('10+5', '15+10'));

create or replace function guard_time_control() returns trigger
language plpgsql set search_path = public as $$
begin
  if old.status <> 'setup' and new.time_control is distinct from old.time_control then
    raise exception 'The time control is fixed once the season starts.';
  end if;
  return new;
end $$;
drop trigger if exists guard_time_control on seasons;
create trigger guard_time_control before update of time_control on seasons for each row execute function guard_time_control();
