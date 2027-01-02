-- 043: Graphical auction player profiles (archetype, playing style DNA, favorite openings, provisional flags).
-- Safe to run twice. Mirrors 040_player_stats.sql RLS: public read for anon/authenticated, host-only writes via RPC.

create table if not exists player_profiles (
  person_id uuid primary key references people on delete cascade,
  profile jsonb not null,
  updated_at timestamptz not null default now()
);
alter table player_profiles enable row level security;
drop policy if exists public_read on player_profiles;
create policy public_read on player_profiles for select to anon, authenticated using (true);
grant select on player_profiles to anon, authenticated;
revoke insert, update, delete, truncate on player_profiles from anon, authenticated;

create or replace function save_player_profiles(p_season uuid, p_rows jsonb) returns int
language plpgsql volatile security definer set search_path = public as $$
declare
  r jsonb;
  pid uuid;
  n int := 0;
  bad constant text := 'The player profiles are not valid.';
begin
  if not coalesce(is_host(p_season), false) then raise exception 'Only a host of this season can do this.'; end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then raise exception '%', bad; end if;
  if jsonb_array_length(p_rows) > 100 then raise exception 'Save at most 100 players at a time.'; end if;
  for r in select value from jsonb_array_elements(p_rows) loop
    if jsonb_typeof(r) is distinct from 'object' then raise exception '%', bad; end if;
    if octet_length(r::text) > 32768 then raise exception 'The profile of one player is too large.'; end if;
    if jsonb_typeof(r -> 'person_id') is distinct from 'string'
       or (r ->> 'person_id') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
      raise exception '%', bad;
    end if;
    if jsonb_typeof(r -> 'profile') is distinct from 'object' then raise exception '%', bad; end if;
    pid := (r ->> 'person_id')::uuid;
    if not exists (select 1 from season_entries where season_id = p_season and person_id = pid and withdrawn_at is null)
       and not exists (select 1 from season_players where season_id = p_season and person_id = pid) then
      raise exception 'This player is not in this season.';
    end if;
    insert into player_profiles (person_id, profile, updated_at)
      values (pid, r -> 'profile', now())
      on conflict (person_id) do update set profile = excluded.profile, updated_at = excluded.updated_at;
    n := n + 1;
  end loop;
  return n;
end $$;

revoke execute on function save_player_profiles(uuid, jsonb) from public, anon;
grant execute on function save_player_profiles(uuid, jsonb) to authenticated;
