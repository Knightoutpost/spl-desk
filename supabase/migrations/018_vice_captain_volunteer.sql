-- 018: vice-captain volunteering (IH-4; user decisions 15 Dec 2026). Safe to run twice.
--   * Two ways to set a vice-captain. A player on the team volunteers and the captain or a host confirms one volunteer.
--     Or the captain names any eligible teammate, with no volunteer needed. The host's Setup control stays.
--   * Eligible: an active player on the team (left_round is null), not the captain, not a host or organizer of the season.
--     The existing triggers guard_captain and guard_host_not_captain enforce this. These functions do not repeat them.
--   * The captain or a host may replace or clear the vice-captain. The vice-captain may step down (clear himself).
--     The vice-captain may not name, confirm or replace a vice-captain. is_captain() gives the vice-captain captain
--     rights, so these functions check teams.captain_id, not is_captain().
--   * Window: from the end of the auction (or any time, for a season without an auction) until the season is completed.
--     While an auction is ready, live or paused, nobody volunteers and guard_auction refuses set_vice. A host keeps his rights in a completed season.
--   * A player may withdraw his own volunteer flag. A confirmed volunteer's row is deleted. The row of a player
--     who left the team stays, and vice_volunteer_list() ignores it.
--   * Who sees the volunteers: the captain, the vice-captain and the hosts see all of them. A player sees only himself.

create table if not exists vice_volunteers (
  team_id uuid not null references teams on delete cascade,
  person_id uuid not null references people on delete cascade,
  created_at timestamptz not null default now(),
  primary key (team_id, person_id)
);
alter table vice_volunteers enable row level security;
-- No policy: nobody reads or writes the table directly. Access is through the three functions below (volunteer_vice, set_vice, vice_volunteer_list).
revoke all on vice_volunteers from anon, authenticated;

-- A player volunteers (p_on true) or withdraws (p_on false).
create or replace function volunteer_vice(p_team uuid, p_on boolean) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  me uuid := my_person_id();
  t teams;
  s seasons;
begin
  if me is null then raise exception 'Register as a player first.'; end if;
  select * into t from teams where id = p_team;
  if not found then raise exception 'Team not found.'; end if;
  select * into s from seasons where id = t.season_id;
  if s.status = 'completed' then raise exception 'This season is completed.'; end if;
  if exists (select 1 from auctions where season_id = t.season_id and status in ('ready', 'live', 'paused')) then
    raise exception 'The auction is not finished. Volunteer after the auction.';
  end if;
  if not coalesce(p_on, false) then
    delete from vice_volunteers where team_id = p_team and person_id = me;
    return;
  end if;
  if not exists (select 1 from season_players where team_id = p_team and person_id = me and left_round is null) then
    raise exception 'You are not a player on this team.';
  end if;
  if me = t.captain_id then raise exception 'The captain cannot be the vice-captain.'; end if;
  if me = t.vice_captain_id then raise exception 'You are already the vice-captain.'; end if;
  if person_hosts(t.season_id, me) then raise exception 'A host or organizer cannot be a vice-captain.'; end if;
  insert into vice_volunteers (team_id, person_id) values (p_team, me) on conflict do nothing;
end $$;

-- Name, confirm, replace or clear the vice-captain. p_person null clears.
-- The captain or a host may do all of it. The vice-captain may only clear himself (step down).
create or replace function set_vice(p_team uuid, p_person uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  me uuid := my_person_id();
  t teams;
  host boolean;
begin
  select * into t from teams where id = p_team;
  if not found then raise exception 'Team not found.'; end if;
  host := is_host(t.season_id);
  if not host and me is null then raise exception 'Register as a player first.'; end if;
  if not host and exists (select 1 from seasons where id = t.season_id and status = 'completed') then
    raise exception 'This season is completed. Only a host can change it.';
  end if;
  if not host and me is distinct from t.captain_id then
    if p_person is null and me = t.vice_captain_id then
      null; -- the vice-captain steps down
    else
      raise exception 'Only the captain or a host can name the vice-captain. The vice-captain can only step down.';
    end if;
  end if;
  -- guard_captain and guard_host_not_captain check the player. guard_auction refuses the change while an auction is ready, live or paused.
  update teams set vice_captain_id = p_person where id = p_team;
  if p_person is not null then
    delete from vice_volunteers where team_id = p_team and person_id = p_person;
  end if;
end $$;

-- vice_volunteer_list: volunteers of one team who still play on it and are not the vice-captain.
-- Captain, vice-captain and hosts see all. Any other caller sees only his own row.
create or replace function vice_volunteer_list(p_team uuid) returns table (person_id uuid, name text, lichess text, is_me boolean)
language plpgsql stable security definer set search_path = public as $$
declare
  me uuid := my_person_id();
  t teams;
  see_all boolean;
begin
  select * into t from teams where id = p_team;
  if not found then return; end if;
  see_all := is_host(t.season_id) or (me is not null and me in (t.captain_id, t.vice_captain_id));
  return query
    select v.person_id, p.name, p.lichess, v.person_id = me
    from vice_volunteers v join people p on p.id = v.person_id
    join season_players sp on sp.team_id = v.team_id and sp.person_id = v.person_id and sp.left_round is null
    where v.team_id = p_team and v.person_id is distinct from t.vice_captain_id and (see_all or v.person_id = me)
    order by v.created_at, p.name;
end $$;

revoke execute on function volunteer_vice(uuid, boolean), set_vice(uuid, uuid), vice_volunteer_list(uuid) from public, anon;
grant execute on function volunteer_vice(uuid, boolean), set_vice(uuid, uuid), vice_volunteer_list(uuid) to authenticated;
