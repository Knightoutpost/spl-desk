-- 040: Player stats from public Lichess and Chess.com games, shown to captains in the auction. Safe to run twice.
-- Written by Aniket Bhoir on the dev server; rebuilt from the dev database on 2027-01-02.
-- Adds the table player_stats (read by everyone) and the function save_player_stats(season, rows) (hosts of the season only).
-- The host's browser reads the public APIs and saves the result through save_player_stats(). Everyone can read it.
-- No auction table or function is touched.

create table if not exists player_stats (
  person_id uuid primary key references people on delete cascade,
  sources jsonb not null,
  ratings jsonb not null,
  summary jsonb not null,
  recent jsonb not null,
  tags jsonb not null,
  fetched_at timestamptz not null default now()
);
alter table player_stats enable row level security;
drop policy if exists public_read on player_stats;
create policy public_read on player_stats for select to anon, authenticated using (true);
grant select on player_stats to anon, authenticated;
revoke insert, update, delete, truncate on player_stats from anon, authenticated;

create or replace function save_player_stats(p_season uuid, p_rows jsonb) returns int
language plpgsql volatile security definer set search_path = public as $$
declare
  r jsonb;
  x jsonb;
  pid uuid;
  n int := 0;
  bad constant text := 'The player stats are not valid.';
begin
  if not coalesce(is_host(p_season), false) then raise exception 'Only a host of this season can do this.'; end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then raise exception '%', bad; end if;
  if jsonb_array_length(p_rows) > 100 then raise exception 'Save at most 100 players at a time.'; end if;
  for r in select value from jsonb_array_elements(p_rows) loop
    if jsonb_typeof(r) is distinct from 'object' then raise exception '%', bad; end if;
    if octet_length(r::text) > 32768 then raise exception 'The stats of one player are too large.'; end if;
    if jsonb_typeof(r -> 'person_id') is distinct from 'string'
       or (r ->> 'person_id') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then raise exception '%', bad; end if;
    pid := (r ->> 'person_id')::uuid;
    if not exists (select 1 from season_entries where season_id = p_season and person_id = pid and withdrawn_at is null)
       and not exists (select 1 from season_players where season_id = p_season and person_id = pid) then
      raise exception 'This player is not in this season.';
    end if;
    if jsonb_typeof(r -> 'sources') is distinct from 'array' or jsonb_typeof(r -> 'ratings') is distinct from 'object'
       or jsonb_typeof(r -> 'summary') is distinct from 'object' or jsonb_typeof(r -> 'recent') is distinct from 'array'
       or jsonb_typeof(r -> 'tags') is distinct from 'array' then raise exception '%', bad; end if;
    if jsonb_array_length(r -> 'sources') > 2 or jsonb_array_length(r -> 'recent') > 10 or jsonb_array_length(r -> 'tags') > 4 then raise exception '%', bad; end if;
    for x in select value from jsonb_array_elements(r -> 'sources') loop
      if jsonb_typeof(x) is distinct from 'object' or coalesce(x ->> 'site', '') not in ('lichess', 'chesscom')
         or coalesce(x ->> 'username', '') !~ '^[A-Za-z0-9_-]{2,30}$' or jsonb_typeof(x -> 'games') is distinct from 'number' then raise exception '%', bad; end if;
    end loop;
    for x in select value from jsonb_array_elements(r -> 'recent') loop
      if jsonb_typeof(x) is distinct from 'object' then raise exception '%', bad; end if;
      if jsonb_typeof(x -> 'url') is distinct from 'null'
         and (jsonb_typeof(x -> 'url') is distinct from 'string' or (x ->> 'url') !~ '^https://(lichess\.org|www\.chess\.com)/') then
        raise exception 'A game link must start with https://lichess.org/ or https://www.chess.com/.';
      end if;
      if coalesce(x ->> 'result', '') not in ('w', 'd', 'l') then raise exception '%', bad; end if;
    end loop;
    for x in select value from jsonb_array_elements(r -> 'tags') loop
      if jsonb_typeof(x) is distinct from 'object' or jsonb_typeof(x -> 'text') is distinct from 'string' or jsonb_typeof(x -> 'good') is distinct from 'boolean' then raise exception '%', bad; end if;
    end loop;
    insert into player_stats (person_id, sources, ratings, summary, recent, tags, fetched_at)
      values (pid, r -> 'sources', r -> 'ratings', r -> 'summary', r -> 'recent', r -> 'tags', now())
      on conflict (person_id) do update set sources = excluded.sources, ratings = excluded.ratings, summary = excluded.summary,
        recent = excluded.recent, tags = excluded.tags, fetched_at = excluded.fetched_at;
    n := n + 1;
  end loop;
  return n;
end $$;

revoke execute on function save_player_stats(uuid, jsonb) from public, anon;
grant execute on function save_player_stats(uuid, jsonb) to authenticated;
