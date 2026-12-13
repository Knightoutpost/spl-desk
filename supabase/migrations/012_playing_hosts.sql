-- 012: playing hosts (build step 4, user decision 13 Dec 2026).
-- An organizer or season host who is on a team of the season has two roles:
--   * In a match of his own team he is a player (or captain): he sees the opponent's lineup only by the player rule
--     (after 23:30 IST on the deadline day, once his own team's lineup is in), and he makes no host corrections there.
--   * In every other match he keeps the full host view and host rights.
-- A host who plays on no team keeps the full view everywhere. Season-level host work (roster, fixtures, rounds,
-- bonus, replacements) is unchanged.

-- True when the signed-in person is on the home or the away team of the fixture (any time in the season).
create or replace function plays_fixture(p_fixture uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from fixtures f join season_players sp on sp.team_id in (f.home_team, f.away_team)
                 where f.id = p_fixture and sp.person_id = my_person_id());
$$;

-- Host rights for one match: a host of the season who does not play in it.
create or replace function host_of_fixture(p_fixture uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select is_host(fixture_season(p_fixture)) and not plays_fixture(p_fixture);
$$;

create or replace function lineup_visible(p_fixture uuid, p_team uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select host_of_fixture(p_fixture) or is_member(p_team) or is_captain(p_team)
      or (lineup_revealed(p_fixture)
          and (round_lineups_complete(p_fixture)
               or (my_team_submitted(p_fixture)
                   and (select count(*) from lineups where fixture_id = p_fixture) = 2)));
$$;

-- Tables of one match: host read and write only in matches the host does not play in.
do $$
declare t text;
begin
  foreach t in array array['lineups', 'substitutions', 'slots', 'results', 'tiebreaks', 'destiny_swaps'] loop
    execute format('drop policy if exists host_all on %I', t);
    execute format('create policy host_all on %I for all to authenticated using (host_of_fixture(fixture_id)) with check (host_of_fixture(fixture_id))', t);
  end loop;
end $$;

-- Match functions: the host override (variable admin, or the slot check) becomes host_of_fixture(p_fixture).
-- Rewrites the live definition of each function, so the latest version of its other rules stays as it is.
do $$
declare fn text; def text; n int;
begin
  foreach fn in array array['submit_lineup', 'make_substitution', 'set_slots', 'report_result', 'destiny_swap', 'set_tiebreak_player', 'report_tiebreak'] loop
    select pg_get_functiondef(p.oid) into def from pg_proc p join pg_namespace s on s.oid = p.pronamespace
     where s.nspname = 'public' and p.proname = fn;
    if def is null then raise exception 'Function % not found.', fn; end if;
    if (select count(*) from pg_proc p join pg_namespace s on s.oid = p.pronamespace where s.nspname = 'public' and p.proname = fn) > 1 then
      raise exception 'Function % has more than one version; rewrite it by hand.', fn; end if;
    n := (length(def) - length(replace(def, 'is_host(f.season_id)', ''))) / length('is_host(f.season_id)');
    continue when n = 0 and position('host_of_fixture(p_fixture)' in def) > 0;   -- already rewritten (migration run again)
    if n <> 1 then raise exception 'Function % has % host checks; expected 1.', fn, n; end if;
    execute replace(def, 'is_host(f.season_id)', 'host_of_fixture(p_fixture)');
  end loop;
end $$;

-- Forfeit of a match: no change by a host who plays in it (another host decides).
create or replace function guard_own_forfeit() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.forfeit is distinct from old.forfeit and plays_fixture(old.id) then
    raise exception 'You play in this match, so another host must change its forfeit.';
  end if;
  return new;
end $$;
drop trigger if exists guard_own_forfeit on fixtures;
create trigger guard_own_forfeit before update on fixtures for each row execute function guard_own_forfeit();
