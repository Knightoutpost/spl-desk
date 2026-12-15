-- 019: team rename (auction phase 5, AU-2; rule from part 17 §61.11 and part 19 §79.2). Safe to run twice.
--   * The captain renames his team once. A host or organizer renames it any number of times. The vice-captain cannot.
--     is_captain() gives the vice-captain captain rights, so rename_team checks teams.captain_id, not is_captain().
--   * Window: from the end of the auction (or any time, for a season without an auction) until the season is completed.
--     While an auction is ready, live or paused, guard_auction refuses the change. A host keeps his rights in a completed season.
--   * Name (user decision 15 Dec 2026): spaces trimmed and collapsed, 3 to 25 characters, unique in the season
--     (case is ignored). Allowed: letters A-Z and a-z, digits, space, and - ' . & (no emoji; safe in bot messages).
--   * Every name change is logged in team_renames, which everyone can read. The trigger logs a host's direct
--     update of teams.name too, so no rename skips the log. A captain's own rename is marked by_captain;
--     a host's rename does not use the captain's one rename.

create table if not exists team_renames (
  id bigint generated always as identity primary key,
  team_id uuid not null references teams on delete cascade,
  season_id uuid not null references seasons on delete cascade,
  at timestamptz not null default clock_timestamp(),
  old_name text not null,
  new_name text not null,
  by_person uuid references people on delete set null,
  by_name text not null,
  by_captain boolean not null default false
);
create index if not exists team_renames_team on team_renames (team_id, id);
create index if not exists team_renames_season on team_renames (season_id, id);
alter table team_renames enable row level security;
drop policy if exists public_read on team_renames;
create policy public_read on team_renames for select to anon, authenticated using (true);
revoke insert, update, delete on team_renames from anon, authenticated;

-- Logs every name change of a team. rename_team sets spl.rename_captain = '1' for the captain's own rename.
create or replace function log_team_rename() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.name is distinct from old.name then
    insert into team_renames (team_id, season_id, old_name, new_name, by_person, by_name, by_captain)
    values (new.id, new.season_id, old.name, new.name, my_person_id(),
            case when current_setting('spl.auction', true) = '1' then 'Server' else seed_actor() end,
            coalesce(current_setting('spl.rename_captain', true), '') = '1');
  end if;
  return new;
end $$;
drop trigger if exists log_team_rename on teams;
create trigger log_team_rename after update of name on teams for each row execute function log_team_rename();

-- Rename a team. Returns the saved name.
create or replace function rename_team(p_team uuid, p_name text) returns text
language plpgsql volatile security definer set search_path = public as $$
declare
  me uuid := my_person_id();
  t teams;
  host boolean;
  nm text := regexp_replace(trim(coalesce(p_name, '')), '\s+', ' ', 'g');
begin
  select * into t from teams where id = p_team;
  if not found then raise exception 'Team not found.'; end if;
  host := is_host(t.season_id);
  if not host then
    if me is null then raise exception 'Register as a player first.'; end if;
    if me is distinct from t.captain_id then
      raise exception 'Only the captain or a host can rename the team.';
    end if;
    if exists (select 1 from seasons where id = t.season_id and status = 'completed') then
      raise exception 'This season is completed. Only a host can change it.';
    end if;
    if exists (select 1 from team_renames where team_id = p_team and by_captain) then
      raise exception 'The captain has already renamed this team once. Ask a host for another change.';
    end if;
  end if;
  if exists (select 1 from auctions where season_id = t.season_id and status in ('ready', 'live', 'paused')) then
    raise exception 'The auction is not finished. Rename the team after the auction.';
  end if;
  if char_length(nm) < 3 or char_length(nm) > 25 then
    raise exception 'A team name has 3 to 25 characters.';
  end if;
  if nm !~ '^[A-Za-z0-9 .&''-]+$' then
    raise exception 'A team name has only letters, digits, spaces and - '' . &';
  end if;
  if nm = t.name then raise exception 'The team already has this name.'; end if;
  if exists (select 1 from teams where season_id = t.season_id and id <> p_team and lower(name) = lower(nm)) then
    raise exception 'Another team in this season has this name.';
  end if;
  perform set_config('spl.rename_captain', case when host then '0' else '1' end, true);
  update teams set name = nm where id = p_team;
  perform set_config('spl.rename_captain', '0', true);
  return nm;
end $$;

revoke execute on function rename_team(uuid, text) from public, anon;
grant execute on function rename_team(uuid, text) to authenticated;
