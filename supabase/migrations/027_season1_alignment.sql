-- 027: Season 1 alignment (entries privacy, S-tier & base price / bulk overrides, league board defaults & colour balance, bot toggle). Safe to run twice.

-- ---- 1. Entrant list privacy (Point 5)
-- Anon cannot execute entry_list; non-hosts see only name, entered_at and is_me; hosts see all columns.
revoke execute on function entry_list(uuid) from public, anon;
grant execute on function entry_list(uuid) to authenticated;

create or replace function entry_list(p_season uuid)
returns table (pos int, person_id uuid, name text, lichess text, entered_at timestamptz,
               captain_volunteer boolean, host_volunteer boolean, status text, is_me boolean)
language plpgsql stable security definer set search_path = public as $$
declare
  v_host boolean;
begin
  if coalesce(auth.jwt() ->> 'email', '') = '' then return; end if;
  v_host := is_host(p_season);
  return query
    select case when v_host then ep.pos end,
           case when v_host then p.id end,
           p.name,
           case when v_host then p.lichess end,
           se.entered_at,
           case when v_host then se.captain_volunteer end,
           case when v_host then se.host_volunteer end,
           case when v_host then ep.status end,
           p.id is not distinct from my_person_id()
    from entry_positions(p_season) ep
    join season_entries se on se.season_id = p_season and se.person_id = ep.person_id
    join people p on p.id = ep.person_id
    order by ep.pos;
end $$;

-- ---- 2. S-tier tag in Pot A, per-player base price override (optional reason/log), bulk rating override (Points 11, 12)
alter table seasons add column if not exists s_tier_count int not null default 0;
alter table seasons drop constraint if exists seasons_s_tier_count_check;
alter table seasons add constraint seasons_s_tier_count_check check (s_tier_count >= 0);

alter table season_seeds add column if not exists base_price_override bigint;
alter table season_seeds drop constraint if exists season_seeds_base_price_override_check;
alter table season_seeds add constraint season_seeds_base_price_override_check check (base_price_override is null or base_price_override > 0);
alter table season_seeds add column if not exists base_price_override_reason text;
alter table season_seeds add column if not exists base_price_override_at timestamptz;

create or replace function seed_table(p_season uuid)
returns table (rank int, pos int, person_id uuid, name text, lichess text, chesscom text,
               li_rapid int, li_rapid_prov boolean, li_blitz int, li_blitz_prov boolean,
               cc_rapid int, cc_rapid_rd int, cc_blitz int, cc_blitz_rd int, fetched_at timestamptz,
               override int, override_reason text, rating int, source text, provisional boolean,
               pot text, base_price bigint, captain_volunteer boolean, captain_pick text, is_me boolean)
language sql stable security definer set search_path = public as $$
  with s as (select * from seasons where id = p_season),
  o as (select coalesce(s.seed_offsets, seed_offsets_live(p_season)) as j from s),
  e as (select ep.pos, ep.person_id, se.captain_volunteer, se.captain_pick
        from entry_positions(p_season) ep join season_entries se on se.season_id = p_season and se.person_id = ep.person_id
        where ep.status = 'in'),
  r as (select e.*, x.li_rapid, x.li_rapid_prov, x.li_blitz, x.li_blitz_prov, x.cc_rapid, x.cc_rapid_rd, x.cc_blitz, x.cc_blitz_rd,
               x.fetched_at, x.override, x.override_reason, x.base_price_override,
               coalesce(x.override, pk.v) as rating,
               case when x.override is not null then 'override' else pk.src end as source,
               x.override is null and coalesce(pk.prov, false) as provisional
        from e cross join o
        left join season_seeds x on x.season_id = p_season and x.person_id = e.person_id
        left join lateral (
          select t.v, t.src, t.prov from (values
            (1, x.li_rapid, 'li_rapid', x.li_rapid_prov),
            (2, x.cc_rapid + (o.j -> 'cc_rapid' ->> 'offset')::int, 'cc_rapid', coalesce(x.cc_rapid_rd >= 110, false)),
            (3, x.li_blitz + (o.j -> 'li_blitz' ->> 'offset')::int, 'li_blitz', x.li_blitz_prov),
            (4, x.cc_blitz + (o.j -> 'cc_blitz' ->> 'offset')::int, 'cc_blitz', coalesce(x.cc_blitz_rd >= 110, false))) t(i, v, src, prov)
          where t.v is not null order by t.prov, t.i limit 1) pk on true),
  k as (select r.*, row_number() over (order by r.rating desc nulls last, r.pos)::int as rk, count(*) over ()::int as n from r),
  z as (select k.*, coalesce(s.pot_sizes, array[(k.n / 2) / 2, (k.n / 2) - (k.n / 2) / 2,
                                                 (k.n - k.n / 2) / 2, (k.n - k.n / 2) - (k.n - k.n / 2) / 2]) as ps, s.price_bands
        from k cross join s)
  select z.rk, z.pos, z.person_id, p.name, p.lichess, p.chesscom,
         z.li_rapid, z.li_rapid_prov, z.li_blitz, z.li_blitz_prov, z.cc_rapid, z.cc_rapid_rd, z.cc_blitz, z.cc_blitz_rd, z.fetched_at,
         z.override, z.override_reason, z.rating, z.source, z.provisional,
         case when z.rk <= z.ps[1] then 'A' when z.rk <= z.ps[1] + z.ps[2] then 'B'
              when z.rk <= z.ps[1] + z.ps[2] + z.ps[3] then 'C' when z.rk <= z.ps[1] + z.ps[2] + z.ps[3] + z.ps[4] then 'D' end,
         coalesce(z.base_price_override,
                  (select (b ->> 1)::bigint from jsonb_array_elements(z.price_bands) with ordinality t(b, i)
                   where b ->> 0 is null or z.rk <= (b ->> 0)::int order by t.i limit 1)),
         z.captain_volunteer, z.captain_pick, p.id is not distinct from my_person_id()
  from z join people p on p.id = z.person_id
  order by z.rk;
$$;
grant execute on function seed_table(uuid) to anon, authenticated;

drop function if exists seed_settings(uuid, int[], jsonb, bigint, bigint, int);
create or replace function seed_set_s_tier(p_season uuid, p_count int) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
begin
  if p_count is null or p_count < 0 then raise exception 'S-tier count cannot be negative.'; end if;
  if s.s_tier_count is distinct from p_count then
    update seasons set s_tier_count = p_count where id = p_season;
    perform seed_note(p_season, null, 'settings', 'S-tier count ' || p_count || '.');
  end if;
end $$;
revoke execute on function seed_set_s_tier(uuid, int) from public, anon;
grant execute on function seed_set_s_tier(uuid, int) to authenticated;

create or replace function seed_base_price_override(p_season uuid, p_person uuid, p_price bigint, p_reason text default null, p_log boolean default true) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  old bigint; nm text; rsn text := nullif(trim(coalesce(p_reason, '')), '');
begin
  if p_price is not null and p_price <= 0 then raise exception 'Base price override must be above 0 in rupees.'; end if;
  if not exists (select 1 from season_entries where season_id = p_season and person_id = p_person and withdrawn_at is null) then
    raise exception 'This player has not entered the season.';
  end if;
  select base_price_override into old from season_seeds where season_id = p_season and person_id = p_person;
  insert into season_seeds (season_id, person_id, base_price_override, base_price_override_reason, base_price_override_at)
    values (p_season, p_person, p_price, case when p_price is null then null else rsn end, now())
  on conflict (season_id, person_id) do update
    set base_price_override = excluded.base_price_override,
        base_price_override_reason = excluded.base_price_override_reason,
        base_price_override_at = now();
  if coalesce(p_log, true) then
    select name into nm from people where id = p_person;
    perform seed_note(p_season, p_person, 'base_price',
      nm || ': ' || coalesce(old::text, 'band') || ' → ' || coalesce(p_price::text, 'band') || '.', rsn);
  end if;
end $$;
revoke execute on function seed_base_price_override(uuid, uuid, bigint, text, boolean) from public, anon;
grant execute on function seed_base_price_override(uuid, uuid, bigint, text, boolean) to authenticated;

create or replace function seed_override_bulk(p_season uuid, p_rows jsonb) returns int
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  r jsonb; pid uuid; rat int; rsn text; old int; nm text; n int := 0;
begin
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then
    raise exception 'Give at least one player override.';
  end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    pid := (r ->> 'person_id')::uuid;
    rat := case when (r ->> 'rating') is null or trim(r ->> 'rating') = '' then null else (r ->> 'rating')::int end;
    rsn := trim(coalesce(r ->> 'reason', ''));
    if length(rsn) < 5 then raise exception 'Give a reason (at least 5 characters). It is shown to everyone.'; end if;
    if rat is not null and rat not between 100 and 3500 then raise exception 'A rating must be between 100 and 3500.'; end if;
    if not exists (select 1 from season_entries where season_id = p_season and person_id = pid and withdrawn_at is null) then
      raise exception 'This player has not entered the season.';
    end if;
    select override into old from season_seeds where season_id = p_season and person_id = pid;
    insert into season_seeds (season_id, person_id, override, override_reason, override_at)
      values (p_season, pid, rat, case when rat is null then null else rsn end, now())
    on conflict (season_id, person_id) do update
      set override = excluded.override, override_reason = excluded.override_reason, override_at = now();
    select name into nm from people where id = pid;
    perform seed_note(p_season, pid, 'override',
      nm || ': ' || coalesce(old::text, 'formula') || ' → ' || coalesce(rat::text, 'formula') || '.', rsn);
    n := n + 1;
  end loop;
  return n;
end $$;
revoke execute on function seed_override_bulk(uuid, jsonb) from public, anon;
grant execute on function seed_override_bulk(uuid, jsonb) to authenticated;

-- ---- 3. League boards (4..team_size even, default team_size - 2 for 6+), equal W/B league board points, jokersOff (Points 2, 15)
create or replace function default_league_points(p_boards int) returns numeric[]
language sql immutable set search_path = public as $$
  select default_playoff_points(p_boards);
$$;

alter table seasons alter column league_boards drop default;
alter table seasons drop constraint if exists seasons_league_boards_check;
alter table seasons add constraint seasons_league_boards_check check (
  league_boards between 4 and team_size and league_boards % 2 = 0 and cardinality(board_points) = league_boards);
alter table substitutions drop constraint if exists substitutions_board_check;
alter table substitutions add constraint substitutions_board_check check (board between 0 and 11);

create or replace function seasons_0_league_defaults() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if new.league_boards is null then
      new.league_boards := greatest(4, new.team_size - 2);
    end if;
    if new.league_boards <> 4 and new.board_points = '{4,3.5,3,2.5}'::numeric[] then
      new.board_points := default_league_points(new.league_boards);
    end if;
  else
    if new.team_size is distinct from old.team_size then
      if new.league_boards is not distinct from old.league_boards
         and (new.league_boards > new.team_size or new.league_boards < 4 or new.league_boards % 2 <> 0) then
        new.league_boards := greatest(4, new.team_size - 2);
      end if;
    end if;
    if new.league_boards is distinct from old.league_boards and new.board_points is not distinct from old.board_points then
      new.board_points := default_league_points(new.league_boards);
    end if;
  end if;
  return new;
end $$;
drop trigger if exists seasons_0_league_defaults on seasons;
create trigger seasons_0_league_defaults before insert or update on seasons for each row execute function seasons_0_league_defaults();

create or replace function seasons_playoff_points() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if new.team_size <> 6 and new.playoff_board_points = '{6,5.5,5,4.5,4,4}'::numeric[] then
      new.playoff_board_points := default_playoff_points(new.team_size);
    end if;
    if new.league_boards is null then
      new.league_boards := greatest(4, new.team_size - 2);
    end if;
    if new.league_boards <> 4 and new.board_points = '{4,3.5,3,2.5}'::numeric[] then
      new.board_points := default_league_points(new.league_boards);
    end if;
  else
    if new.team_size is distinct from old.team_size then
      if new.league_boards is not distinct from old.league_boards
         and (new.league_boards > new.team_size or new.league_boards < 4 or new.league_boards % 2 <> 0) then
        new.league_boards := greatest(4, new.team_size - 2);
      end if;
      if new.playoff_board_points is not distinct from old.playoff_board_points then
        new.playoff_board_points := default_playoff_points(new.team_size);
      end if;
    end if;
    if new.league_boards is distinct from old.league_boards and new.board_points is not distinct from old.board_points then
      new.board_points := default_league_points(new.league_boards);
    end if;
  end if;
  return new;
end $$;
drop trigger if exists seasons_playoff_points on seasons;
create trigger seasons_playoff_points before insert or update on seasons for each row execute function seasons_playoff_points();

create or replace function seasons_playoff_points_lock() returns trigger
language plpgsql set search_path = public as $$
declare
  v_err text;
begin
  if exists (select 1 from unnest(new.playoff_board_points) x
             where x is null or x < 0 or x > 20 or x * 2 <> trunc(x * 2)) then
    raise exception 'Each playoff board point is from 0 to 20, in steps of 0.5.';
  end if;
  if exists (select 1 from unnest(new.board_points) x
             where x is null or x < 0 or x > 20 or x * 2 <> trunc(x * 2)) then
    raise exception 'Each league board point is from 0 to 20, in steps of 0.5.';
  end if;
  if tg_op = 'UPDATE' and new.playoff_board_points is distinct from old.playoff_board_points
     and exists (select 1 from fixtures where season_id = new.id and round >= 100) then
    raise exception 'The playoffs have started, so the playoff board points are fixed.';
  end if;
  if (tg_op = 'INSERT' or new.playoff_board_points is distinct from old.playoff_board_points)
     and new.team_size in (4, 6, 8, 10, 12)
     and cardinality(new.playoff_board_points) = new.team_size then
    v_err := playoff_points_split_error(new.playoff_board_points);
    if v_err is not null then
      raise exception '%', v_err;
    end if;
  end if;
  if (tg_op = 'INSERT' or new.board_points is distinct from old.board_points)
     and new.league_boards between 4 and new.team_size
     and new.league_boards % 2 = 0
     and cardinality(new.board_points) = new.league_boards then
    v_err := playoff_points_split_error(new.board_points);
    if v_err is not null then
      raise exception '%', v_err;
    end if;
  end if;
  return new;
end $$;
drop trigger if exists seasons_playoff_points_lock on seasons;
create trigger seasons_playoff_points_lock before insert or update on seasons for each row execute function seasons_playoff_points_lock();

create or replace function lineup_sequence_error(p_team uuid) returns text
language plpgsql stable security definer set search_path = public as $$
declare
  s seasons;
  n int;
  m int;
  h int;
  ord int;
  rec record;
  ab int;
  jk int := 0;
  cd int := 0;
  credit int := 0;
  forced boolean := false;
begin
  select se.* into s from seasons se join teams t on t.season_id = se.id where t.id = p_team;
  select count(*) into n from teams where season_id = s.id;
  m := s.legs * (n - 1);
  h := s.league_boards / 2;
  for rec in select f.round, l.boards from lineups l join fixtures f on f.id = l.fixture_id
             where l.team_id = p_team and f.round between 0 and 99 order by f.round loop
    select count(*) into ab from season_players
      where season_id = s.id and pot in ('A', 'B') and person_id = any (rec.boards);
    if s.league_boards >= s.team_size then
      if ab <> h then
        if s.team_size = 4 then
          return format('Round %s: a 4-player team fields all 4 players: 2 A/B + 2 C/D. This season has no Joker and no 3 C/D option.', rec.round + 1);
        end if;
        return format('Round %s: every player plays (%s A/B + %s C/D). This season has no Joker and no 3 C/D option.', rec.round + 1, h, h);
      end if;
      continue;
    end if;
    select count(*) into ord from fixtures x
      where x.season_id = s.id and x.round between 0 and rec.round - 1 and p_team in (x.home_team, x.away_team);
    if forced then
      if ab <> h - 1 then
        return format('Round %s: the Joker was used in the previous match, so this lineup must be %s A/B + %s C/D.', rec.round + 1, h - 1, h + 1);
      end if;
      forced := false;
    elsif ab = h then
      null;
    elsif ab = h - 1 then
      if cd >= s.cd_swaps then return format('Round %s: the 3 C/D option is used up, so field %s A/B players.', rec.round + 1, h); end if;
      cd := cd + 1;
      credit := credit + 1;
    elsif ab = h + 1 then
      if credit > 0 then
        credit := credit - 1;
      else
        if jk >= s.jokers then return format('Round %s: no Joker left, so at most %s A/B players.', rec.round + 1, h); end if;
        if ord > m - 2 then
          if n % 2 = 0 then
            return format('Round %s: the Joker must be used by round %s (second-last).', rec.round + 1, m - 1);
          end if;
          return format('Round %s: the Joker must be used by match %s of %s (the team''s second-last match).', rec.round + 1, m - 1, m);
        end if;
        jk := jk + 1;
        forced := true;
      end if;
    else
      return format('Round %s: a lineup needs %s A/B + %s C/D players, unless the Joker or the 3 C/D option applies.', rec.round + 1, h, h);
    end if;
  end loop;
  return null;
end $$;

create or replace function make_substitution(p_fixture uuid, p_team uuid, p_board int, p_in uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  f fixtures;
  s seasons;
  l lineups;
  mock boolean;
  admin boolean;
  v_out uuid;
  pot_out char(1);
  pot_in char(1);
  ab int;
  err text;
begin
  select * into f from fixtures where id = p_fixture;
  if not found then raise exception 'Match not found.'; end if;
  select * into s from seasons where id = f.season_id;
  if f.round >= 100 then raise exception 'All % players play in a playoff match. Use a Destiny Swap to change boards.', s.team_size; end if;
  if s.league_boards >= s.team_size then
    if s.team_size = 4 then
      raise exception 'Substitutions are not used in 4-player seasons: every lineup is 2 A/B + 2 C/D.';
    end if;
    raise exception 'Substitutions are not used when all % players play (% A/B + % C/D).', s.team_size, s.league_boards / 2, s.league_boards / 2;
  end if;
  mock := f.round < 0;
  admin := host_of_fixture(p_fixture);
  if not (admin or is_captain(p_team)) then raise exception 'Only the team captain or a host can substitute.'; end if;
  if not admin and not season_open_for(p_fixture) then raise exception 'The season is not being played.'; end if;
  if not admin and not lineup_revealed(p_fixture) then raise exception 'Before the deadline, change the lineup itself. Substitutions start at 23:30 on the deadline day.'; end if;
  if not exists (select 1 from lineups where fixture_id = p_fixture and team_id = p_team) then raise exception 'There is no lineup to change.'; end if;
  if p_board not between 0 and s.league_boards - 1 then raise exception 'Pick a board.'; end if;
  select * into l from lineups where fixture_id = p_fixture and team_id = p_team;
  if not mock and (select count(*) from substitutions x join fixtures fx on fx.id = x.fixture_id
                   where x.team_id = p_team and fx.round between 0 and 99) >= s.subs then
    raise exception 'No substitutions left in the league phase.';
  end if;
  select pot into pot_in from season_players where season_id = f.season_id and person_id = p_in and team_id = p_team;
  if pot_in is null then raise exception 'The replacement is not on the team.'; end if;
  if not plays_in(f.season_id, p_team, p_in, f.round) then raise exception 'That player does not play for the team in this round.'; end if;
  if p_in = any (l.boards) then raise exception 'That player is already in the lineup.'; end if;
  v_out := l.boards[p_board + 1];
  if not mock then
    select pot into pot_out from season_players where season_id = f.season_id and person_id = v_out;
    if (pot_out in ('A', 'B')) <> (pot_in in ('A', 'B')) then
      select count(*) into ab from season_players
        where season_id = f.season_id and pot in ('A', 'B')
          and person_id = any (array_replace(l.boards, v_out, p_in));
      if ab <> s.league_boards / 2 + 1 then
        raise exception 'A substitute must come from the same pool group (A/B or C/D) unless the Joker or an earned % A/B option is used.', s.league_boards / 2 + 1;
      end if;
    end if;
  end if;
  update lineups set boards[p_board + 1] = p_in where fixture_id = p_fixture and team_id = p_team;
  if not admin and not mock then
    err := lineup_sequence_error(p_team);
    if err is not null then raise exception '%', err; end if;
  end if;
  insert into substitutions (fixture_id, team_id, board, out_person, in_person, created_by)
  values (p_fixture, p_team, p_board, v_out, p_in, my_person_id());
  delete from slots where fixture_id = p_fixture and board = p_board
    and side = case when p_team = f.home_team then 'h' else 'a' end;
end $$;

update seasons s
   set board_points = default_league_points(s.league_boards)
 where s.status = 'setup'
   and not exists (select 1 from fixtures f where f.season_id = s.id and f.round between 0 and 99)
   and (
     (s.league_boards = 6 and s.board_points = '{6,5.5,5,4.5,4,3.5}'::numeric[])
     or (s.league_boards = 10 and s.board_points = '{10,9.5,9,8.5,8,7.5,7,6.5,6,5.5}'::numeric[])
   );

-- ---- 4. Telegram bot start/stop toggle (Point 22)
alter table seasons add column if not exists bot_enabled boolean not null default false;

create or replace function seasons_bot_stop_on_complete() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.status = 'completed' and old.status is distinct from 'completed' then
    new.bot_enabled := false;
  end if;
  return new;
end $$;
drop trigger if exists seasons_bot_stop_on_complete on seasons;
create trigger seasons_bot_stop_on_complete
  before update of status on seasons for each row execute function seasons_bot_stop_on_complete();
