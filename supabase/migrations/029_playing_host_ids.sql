-- 029: playing-host person IDs for a season. Safe to run twice.
-- Lets signed-in captains and hosts hide ineligible playing hosts/organizers from
-- captain and vice-captain pickers without exposing private host emails.

create or replace function season_host_ids(p_season uuid) returns table (person_id uuid)
language sql stable security definer set search_path = public as $$
  select distinct sp.person_id
  from season_players sp
  where sp.season_id = p_season
    and person_hosts(p_season, sp.person_id);
$$;

revoke execute on function season_host_ids(uuid) from public, anon;
grant execute on function season_host_ids(uuid) to authenticated;
