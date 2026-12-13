-- 013: hot form and "last saved by" (user decision 13 Dec 2026). Safe to run twice.
--   * Each season player can hold one Lichess rapid rating, stored by a host at the season start.
--     The app uses it for the "Hot form" list: players who score more board points than their rating predicts.
--     Players below their rating get no marker (user decision).
--   * submitted_lineups() also returns who last saved each lineup, to readers who may see that lineup.

alter table season_players add column if not exists rating int check (rating is null or rating between 400 and 3500);
alter table season_players add column if not exists rating_at timestamptz;

-- p_ratings: {"lichess id": rating, ...}. Keys are matched case-insensitively.
-- Upcoming season: every rating given is stored (it may be refreshed until the start).
-- Season in progress: only players without a rating get one (replacements), so the start ratings stay.
-- Completed season: refused. Returns the number of players changed.
create or replace function set_ratings(p_season uuid, p_ratings jsonb) returns int
language plpgsql security definer set search_path = public as $$
declare
  s seasons;
  k text;
  v jsonb;
  n int;
begin
  select * into s from seasons where id = p_season;
  if not found then raise exception 'Season not found.'; end if;
  if not is_host(p_season) then raise exception 'Only a host can store ratings.'; end if;
  if s.status = 'completed' then raise exception 'This season is completed. Its ratings stay as stored.'; end if;
  if p_ratings is null or jsonb_typeof(p_ratings) <> 'object' then raise exception 'Give the ratings as Lichess ID to rating.'; end if;
  for k, v in select * from jsonb_each(p_ratings) loop
    if jsonb_typeof(v) <> 'number' or (v::text)::numeric <> floor((v::text)::numeric) or (v::text)::int not between 400 and 3500 then
      raise exception 'Rating of % must be a whole number from 400 to 3500.', k;
    end if;
  end loop;
  update season_players sp set rating = (r.value::text)::int, rating_at = now()
    from people p, jsonb_each(p_ratings) r
    where p.id = sp.person_id and sp.season_id = p_season and p.lichess = lower(r.key)
      and (s.status = 'setup' or sp.rating is null);
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function set_ratings(uuid, jsonb) from public, anon;
grant execute on function set_ratings(uuid, jsonb) to authenticated;

-- Who last saved each lineup (submit_lineup sets submitted_by; host corrections too).
-- The name shows only to readers who may see that lineup; saved_role: C, VC, host, or null when unknown.
drop function if exists submitted_lineups(uuid);
create function submitted_lineups(p_season uuid)
returns table (fixture_id uuid, team_id uuid, late boolean, submitted_at timestamptz, saved_by text, saved_role text)
language sql stable security definer set search_path = public as $$
  select l.fixture_id, l.team_id, l.late, l.submitted_at,
         case when lineup_visible(l.fixture_id, l.team_id) then p.name end,
         case when not lineup_visible(l.fixture_id, l.team_id) or l.submitted_by is null then null
              when l.submitted_by = t.captain_id then 'C'
              when l.submitted_by = t.vice_captain_id then 'VC'
              when exists (select 1 from person_contacts c join hosts h on h.email = c.email
                           where c.person_id = l.submitted_by and (h.season_id is null or h.season_id = f.season_id)) then 'host'
         end
  from lineups l join fixtures f on f.id = l.fixture_id join teams t on t.id = l.team_id
  left join people p on p.id = l.submitted_by
  where f.season_id = p_season;
$$;
grant execute on function submitted_lineups(uuid) to anon, authenticated;
