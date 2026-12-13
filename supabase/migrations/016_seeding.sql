-- 016: seeding (auction phase 2; rules part 16 §60, user decisions 13 Dec 2026, part 18). Safe to run twice.
--   * Ratings: a host fetches Lichess (rapid, blitz, provisional flags) and Chess.com (rapid, blitz, rating
--     deviation) for every entrant who is "in" and saves them (season_seeds). Everyone can read the raw numbers.
--   * True rating (Lichess rapid scale): the first rating that is not provisional, in this order:
--     Lichess rapid; Chess.com rapid + offset; Lichess blitz + offset; Chess.com blitz + offset. No bullet.
--     None of them is firm: the first provisional one in the same order, marked provisional.
--     Chess.com provisional = rating deviation >= 110 (the Lichess test). A host override with a reason wins.
--   * Offset = median of (Lichess rapid - other rating) over this season's "in" entrants who have both ratings
--     firm, rounded to 10. Fewer than 8 pairs: fixed default (Chess.com rapid +250, Lichess blitz +200,
--     Chess.com blitz +400). The offsets are stored at the freeze and published with the pair count.
--   * Rank: true rating, high to low; equal rating -> earlier entry. Pots A-D by rank; default sizes: the top
--     half of the players is A/B, the rest C/D; an odd group gives the extra player to the lower pot.
--   * Base price by rank band (season setting; default = the 2026 bands). Wallets A/B and C/D per team.
--   * Captains: hosts pick from the "in" entrants. A volunteer is captain at once; anyone else is asked and
--     accepts or declines in the app. A host or organizer can never be captain.
--   * Every host action is written to seed_log, which everyone can read.
--   * Start check (§60): entries closed, ratings frozen, players = teams x team size, A+B = C+D, each pot >= teams,
--     one accepted captain per team, every team's wallet >= its start reserve (safe_reserve, the max bid rule).

alter table seasons add column if not exists seed_frozen_at timestamptz;
alter table seasons add column if not exists seed_offsets jsonb;
alter table seasons add column if not exists pot_sizes int[];
alter table seasons add column if not exists price_bands jsonb not null
  default '[[1,800000],[6,700000],[14,500000],[29,300000],[44,200000],[null,100000]]';
alter table seasons add column if not exists wallet_ab bigint;
alter table seasons add column if not exists wallet_cd bigint;
alter table seasons drop constraint if exists seasons_pot_sizes_check;
alter table seasons add constraint seasons_pot_sizes_check
  check (pot_sizes is null or (cardinality(pot_sizes) = 4 and 0 <= all (pot_sizes)));
alter table seasons drop constraint if exists seasons_wallets_check;
alter table seasons add constraint seasons_wallets_check check (coalesce(wallet_ab, 0) >= 0 and coalesce(wallet_cd, 0) >= 0);

-- Captain pick: null = not picked; asked = picked, waits for the player; yes = captain; no = declined.
alter table season_entries add column if not exists captain_pick text;
alter table season_entries add column if not exists captain_pick_at timestamptz;
alter table season_entries drop constraint if exists season_entries_captain_pick_check;
alter table season_entries add constraint season_entries_captain_pick_check check (captain_pick in ('asked', 'yes', 'no'));

create table if not exists season_seeds (
  season_id uuid not null,
  person_id uuid not null,
  li_rapid int, li_rapid_prov boolean not null default false,
  li_blitz int, li_blitz_prov boolean not null default false,
  cc_rapid int, cc_rapid_rd int,
  cc_blitz int, cc_blitz_rd int,
  fetched_at timestamptz not null default now(),
  override int check (override between 100 and 3500),
  override_reason text,
  override_at timestamptz,
  primary key (season_id, person_id),
  foreign key (season_id, person_id) references season_entries on delete cascade
);
alter table season_seeds enable row level security;
drop policy if exists public_read on season_seeds;
create policy public_read on season_seeds for select to anon, authenticated using (true);

create table if not exists seed_log (
  id bigint generated always as identity primary key,
  season_id uuid not null references seasons on delete cascade,
  at timestamptz not null default now(),
  by_name text not null,
  person_id uuid references people on delete set null,
  action text not null,
  detail text not null,
  reason text
);
alter table seed_log enable row level security;
drop policy if exists public_read on seed_log;
create policy public_read on seed_log for select to anon, authenticated using (true);

-- Name of the signed-in host for the public log (never the email).
create or replace function seed_actor() returns text
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select p.name from person_contacts c join people p on p.id = c.person_id where c.email = lower(auth.jwt() ->> 'email') limit 1),
    case when exists (select 1 from hosts where email = lower(auth.jwt() ->> 'email') and season_id is null) then 'Organizer' else 'Host' end);
$$;

create or replace function seed_note(p_season uuid, p_person uuid, p_action text, p_detail text, p_reason text default null) returns void
language sql volatile security definer set search_path = public as $$
  insert into seed_log (season_id, by_name, person_id, action, detail, reason) values (p_season, seed_actor(), p_person, p_action, p_detail, p_reason);
$$;

-- Host of a season in setup whose teams are not set yet.
create or replace function require_seed_host(p_season uuid) returns seasons
language plpgsql stable security definer set search_path = public as $$
declare s seasons := require_entry_host(p_season);
begin
  if exists (select 1 from season_players where season_id = p_season) then
    raise exception 'The teams are set. Seeding is fixed.';
  end if;
  return s;
end $$;

-- Offsets measured now from the "in" entrants. Same rule as R.seedOffsets in js/rules.js.
create or replace function seed_offsets_live(p_season uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  with s as (select x.* from season_seeds x join entry_positions(p_season) ep on ep.person_id = x.person_id and ep.status = 'in'
             where x.season_id = p_season and x.li_rapid is not null and not x.li_rapid_prov),
  d as (select 'cc_rapid' as k, 250 as def, (select array_agg(li_rapid - cc_rapid) from s where cc_rapid is not null and not coalesce(cc_rapid_rd >= 110, false)) as v
        union all select 'li_blitz', 200, (select array_agg(li_rapid - li_blitz) from s where li_blitz is not null and not li_blitz_prov)
        union all select 'cc_blitz', 400, (select array_agg(li_rapid - cc_blitz) from s where cc_blitz is not null and not coalesce(cc_blitz_rd >= 110, false)))
  select jsonb_object_agg(k, jsonb_build_object(
    'pairs', coalesce(cardinality(v), 0),
    'measured', coalesce(cardinality(v), 0) >= 8,
    'offset', case when coalesce(cardinality(v), 0) >= 8
                   then (round((select percentile_cont(0.5) within group (order by x) from unnest(v) x)::numeric / 10) * 10)::int
                   else def end))
  from d;
$$;

-- Seeding table for everyone: "in" entrants with raw ratings, true rating, rank, pot, base price, captain pick.
-- Offsets: frozen ones after the freeze, else measured now.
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
               x.fetched_at, x.override, x.override_reason,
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
         (select (b ->> 1)::bigint from jsonb_array_elements(z.price_bands) with ordinality t(b, i)
          where b ->> 0 is null or z.rk <= (b ->> 0)::int order by t.i limit 1),
         z.captain_volunteer, z.captain_pick, p.id is not distinct from my_person_id()
  from z join people p on p.id = z.person_id
  order by z.rk;
$$;

-- ---- safe reserve (part 16 §60 max bid rule; mock auction mode "final"). Mirror: R.safeReserve in js/rules.js.
-- p_cnt: players per team and pot, flattened (team i, pot p at (i-1)*4 + p; pots 1-4 = A-D).
-- p_len: unsold players per pot (captains are not lots). Group 1 = A/B, group 2 = C/D. Null = cannot be filled.

create or replace function seed_can_take(p_cnt int[], p_teams int, p_u int, p_pot int, p_half int, p_left int) returns boolean
language plpgsql immutable set search_path = public as $$
declare
  x int := case when p_pot <= 2 then 1 else 3 end;
  oth int := case when p_pot = x then x + 1 else x end;
  op int := p_half - p_cnt[(p_u - 1) * 4 + x] - p_cnt[(p_u - 1) * 4 + x + 1];
  tw int := 0;
begin
  if op < 1 then return false; end if;
  if op - 1 < (case when p_cnt[(p_u - 1) * 4 + oth] = 0 then 1 else 0 end) then return false; end if;  -- team guard
  if p_cnt[(p_u - 1) * 4 + p_pot] >= 1 then                                                            -- league guard
    for i in 1..p_teams loop
      if p_cnt[(i - 1) * 4 + p_pot] = 0 then tw := tw + 1; end if;
    end loop;
    if p_left - 1 < tw then return false; end if;
  end if;
  return true;
end $$;

-- k slots in pot p: the j-th reserves the (n+j)-th cheapest unsold base price + one bid step; n = other teams that can take p.
create or replace function seed_pot_reserve(p_cnt int[], p_teams int, p_team int, p_pot int, p_k int, p_half int, p_bases bigint[]) returns bigint
language plpgsql immutable set search_path = public as $$
declare
  len int := coalesce(cardinality(p_bases), 0);
  n int := 0;
  tot bigint := 0;
  step bigint := case when p_pot <= 2 then 25000 else 20000 end;
begin
  if p_k <= 0 then return 0; end if;
  if len = 0 then return null; end if;
  for u in 1..p_teams loop
    if u <> p_team and seed_can_take(p_cnt, p_teams, u, p_pot, p_half, len) then n := n + 1; end if;
  end loop;
  for j in 1..p_k loop
    tot := tot + p_bases[least(n + j, len)] + step;
  end loop;
  return tot;
end $$;

-- Reserve of one team's wallet in a group. A slot that must take pot P reserves that pot; a free slot the dearer pot.
create or replace function safe_reserve(p_cnt int[], p_teams int, p_team int, p_grp int, p_half int,
                                        p_a bigint[], p_b bigint[], p_c bigint[], p_d bigint[]) returns bigint
language plpgsql immutable set search_path = public as $$
declare
  x int := case when p_grp = 1 then 1 else 3 end;
  bx bigint[] := case when p_grp = 1 then p_a else p_c end;
  by_ bigint[] := case when p_grp = 1 then p_b else p_d end;
  cx int := p_cnt[(p_team - 1) * 4 + x];
  cy int := p_cnt[(p_team - 1) * 4 + x + 1];
  op int := p_half - cx - cy;
  nx int := case when cx = 0 then 1 else 0 end;
  ny int := case when cy = 0 then 1 else 0 end;
  fr int;
  fx bigint; fy bigint;
begin
  if op <= 0 then return 0; end if;
  fr := op - nx - ny;
  fx := seed_pot_reserve(p_cnt, p_teams, p_team, x, nx + fr, p_half, bx) + seed_pot_reserve(p_cnt, p_teams, p_team, x + 1, ny, p_half, by_);
  if fr = 0 then return fx; end if;
  fy := seed_pot_reserve(p_cnt, p_teams, p_team, x, nx, p_half, bx) + seed_pot_reserve(p_cnt, p_teams, p_team, x + 1, ny + fr, p_half, by_);
  return greatest(fx, fy);   -- greatest skips null (= cannot be filled), as max over the possible options
end $$;

-- Teams at the start of the auction: one per accepted captain, in captain rank order. Wallets after the captain's
-- base price, and the start reserve of each wallet. Null reserve = the slots cannot be filled.
create or replace function seed_teams(p_season uuid)
returns table (team int, person_id uuid, name text, pot text, base_price bigint,
               wallet_ab bigint, reserve_ab bigint, wallet_cd bigint, reserve_cd bigint)
language plpgsql stable security definer set search_path = public as $$
declare
  s seasons;
  caps record;
  cnt int[] := '{}';
  t int := 0;
  half int;
  ba bigint[]; bb bigint[]; bc bigint[]; bd bigint[];
begin
  select * into s from seasons where id = p_season;
  if not found then return; end if;
  half := s.team_size / 2;
  select coalesce(array_agg(x.base_price order by x.base_price) filter (where x.pot = 'A'), '{}'),
         coalesce(array_agg(x.base_price order by x.base_price) filter (where x.pot = 'B'), '{}'),
         coalesce(array_agg(x.base_price order by x.base_price) filter (where x.pot = 'C'), '{}'),
         coalesce(array_agg(x.base_price order by x.base_price) filter (where x.pot = 'D'), '{}')
    into ba, bb, bc, bd from seed_table(p_season) x where x.captain_pick is distinct from 'yes';
  for caps in select * from seed_table(p_season) x where x.captain_pick = 'yes' order by x.rank loop
    cnt := cnt || array[(caps.pot = 'A')::int, (caps.pot = 'B')::int, (caps.pot = 'C')::int, (caps.pot = 'D')::int];
  end loop;
  for caps in select * from seed_table(p_season) x where x.captain_pick = 'yes' order by x.rank loop
    t := t + 1;
    team := t; person_id := caps.person_id; name := caps.name; pot := caps.pot; base_price := caps.base_price;
    wallet_ab := s.wallet_ab - case when caps.pot in ('A', 'B') then coalesce(caps.base_price, 0) else 0 end;
    wallet_cd := s.wallet_cd - case when caps.pot in ('C', 'D') then coalesce(caps.base_price, 0) else 0 end;
    reserve_ab := safe_reserve(cnt, cardinality(cnt) / 4, t, 1, half, ba, bb, bc, bd);
    reserve_cd := safe_reserve(cnt, cardinality(cnt) / 4, t, 2, half, ba, bb, bc, bd);
    return next;
  end loop;
end $$;

-- Start check (§60). Every row must pass before the auction can start (phase 4 refuses "Start auction" otherwise).
create or replace function seed_start_check(p_season uuid)
returns table (item int, label text, ok boolean, detail text)
language plpgsql stable security definer set search_path = public as $$
declare
  s seasons;
  n int; nr int; t int; k int; ps int[]; ca int; bad text; x record;
begin
  select * into s from seasons where id = p_season;
  if not found then return; end if;
  t := coalesce(s.n_teams, 0); k := s.team_size;
  select count(*), count(*) filter (where rating is null) into n, nr from seed_table(p_season);
  select array[count(*) filter (where pot = 'A'), count(*) filter (where pot = 'B'), count(*) filter (where pot = 'C'),
               count(*) filter (where pot = 'D')]::int[] into ps from seed_table(p_season);

  item := 1; label := 'Entries closed'; ok := s.entries_closed_at is not null;
  detail := case when ok then 'Closed.' else 'Close the entries first.' end; return next;

  item := 2; label := 'Ratings frozen'; ok := s.seed_frozen_at is not null and nr = 0;
  detail := case when nr > 0 then nr || ' player(s) have no rating.' when s.seed_frozen_at is null then 'Freeze the ratings.' else 'Frozen.' end;
  return next;

  item := 3; label := 'Players = teams × team size'; ok := t > 0 and n = t * k;
  detail := n || ' players; ' || t || ' teams × ' || k || ' = ' || t * k || '.'; return next;

  item := 4; label := 'A + B = C + D = teams × half the team size';
  ok := ps[1] + ps[2] = t * k / 2 and ps[3] + ps[4] = t * k / 2 and n = ps[1] + ps[2] + ps[3] + ps[4];
  detail := 'A ' || ps[1] || ', B ' || ps[2] || ', C ' || ps[3] || ', D ' || ps[4] || '; each group needs ' || t * k / 2 || '.'
            || case when n <> ps[1] + ps[2] + ps[3] + ps[4] then ' Pot sizes do not add up to ' || n || ' players.' else '' end;
  return next;

  item := 5; label := 'Each pot has at least one player per team';
  ok := t > 0 and least(ps[1], ps[2], ps[3], ps[4]) >= t;
  detail := 'Smallest pot ' || least(ps[1], ps[2], ps[3], ps[4]) || '; teams ' || t || '.'; return next;

  select count(*) filter (where captain_pick = 'yes') into ca from seed_table(p_season);
  select string_agg(st.name, ', ' order by st.rank) into bad from seed_table(p_season) st where st.captain_pick = 'yes' and person_hosts(p_season, st.person_id);
  item := 6; label := 'One captain per team'; ok := ca = t and bad is null;
  detail := ca || ' of ' || t || ' captains accepted.'
            || coalesce(' Hosts cannot be captains: ' || bad || '.', '')
            || coalesce(' Waiting for: ' || (select string_agg(st.name, ', ' order by st.rank) from seed_table(p_season) st where st.captain_pick = 'asked') || '.', '');
  return next;

  item := 7; label := 'Every wallet covers its start reserve';
  if s.wallet_ab is null or s.wallet_cd is null then
    ok := false; detail := 'Set the A/B and C/D wallets.';
  elsif ca = 0 then
    ok := false; detail := 'Pick the captains first.';
  else
    bad := null;
    for x in select * from seed_teams(p_season) loop
      if x.reserve_ab is null or x.wallet_ab < x.reserve_ab then
        bad := coalesce(bad || '; ', '') || 'Team ' || x.team || ' (' || x.name || ') A/B ' || x.wallet_ab || ' < ' || coalesce(x.reserve_ab::text, 'no players left');
      end if;
      if x.reserve_cd is null or x.wallet_cd < x.reserve_cd then
        bad := coalesce(bad || '; ', '') || 'Team ' || x.team || ' (' || x.name || ') C/D ' || x.wallet_cd || ' < ' || coalesce(x.reserve_cd::text, 'no players left');
      end if;
    end loop;
    ok := bad is null; detail := coalesce(bad, 'All wallets pass.');
  end if;
  return next;
end $$;

-- ---- host actions (each one is logged in seed_log)

-- Save fetched ratings. p_rows: [{person_id, li_rapid, li_rapid_prov, li_blitz, li_blitz_prov, cc_rapid, cc_rapid_rd, cc_blitz, cc_blitz_rd}].
-- Allowed until the freeze. An override stays.
create or replace function seed_save_ratings(p_season uuid, p_rows jsonb) returns int
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  r jsonb; n int := 0;
begin
  if s.seed_frozen_at is not null then raise exception 'The ratings are frozen. Unfreeze them first (with a reason).'; end if;
  for r in select * from jsonb_array_elements(coalesce(p_rows, '[]')) loop
    if not exists (select 1 from season_entries where season_id = p_season and person_id = (r ->> 'person_id')::uuid and withdrawn_at is null) then
      continue;
    end if;
    insert into season_seeds (season_id, person_id, li_rapid, li_rapid_prov, li_blitz, li_blitz_prov, cc_rapid, cc_rapid_rd, cc_blitz, cc_blitz_rd, fetched_at)
    values (p_season, (r ->> 'person_id')::uuid, (r ->> 'li_rapid')::int, coalesce((r ->> 'li_rapid_prov')::boolean, false),
            (r ->> 'li_blitz')::int, coalesce((r ->> 'li_blitz_prov')::boolean, false),
            (r ->> 'cc_rapid')::int, (r ->> 'cc_rapid_rd')::int, (r ->> 'cc_blitz')::int, (r ->> 'cc_blitz_rd')::int, now())
    on conflict (season_id, person_id) do update set li_rapid = excluded.li_rapid, li_rapid_prov = excluded.li_rapid_prov,
      li_blitz = excluded.li_blitz, li_blitz_prov = excluded.li_blitz_prov, cc_rapid = excluded.cc_rapid, cc_rapid_rd = excluded.cc_rapid_rd,
      cc_blitz = excluded.cc_blitz, cc_blitz_rd = excluded.cc_blitz_rd, fetched_at = now();
    n := n + 1;
  end loop;
  perform seed_note(p_season, null, 'fetch', n || ' players: ratings fetched from Lichess and Chess.com.');
  return n;
end $$;

-- Set or clear a host override. A reason is required both ways; it is public.
create or replace function seed_override(p_season uuid, p_person uuid, p_rating int, p_reason text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  old int; nm text;
begin
  if length(trim(coalesce(p_reason, ''))) < 5 then raise exception 'Give a reason (at least 5 characters). It is shown to everyone.'; end if;
  if p_rating is not null and p_rating not between 100 and 3500 then raise exception 'A rating must be between 100 and 3500.'; end if;
  if not exists (select 1 from season_entries where season_id = p_season and person_id = p_person and withdrawn_at is null) then
    raise exception 'This player has not entered the season.';
  end if;
  select override into old from season_seeds where season_id = p_season and person_id = p_person;
  insert into season_seeds (season_id, person_id, override, override_reason, override_at)
    values (p_season, p_person, p_rating, case when p_rating is null then null else trim(p_reason) end, now())
  on conflict (season_id, person_id) do update set override = excluded.override, override_reason = excluded.override_reason, override_at = now();
  select name into nm from people where id = p_person;
  perform seed_note(p_season, p_person, 'override',
    nm || ': ' || coalesce(old::text, 'formula') || ' → ' || coalesce(p_rating::text, 'formula') || '.', trim(p_reason));
end $$;

-- Freeze (store the offsets) or unfreeze (reason required). Freeze needs closed entries and a rating for every player.
create or replace function seed_freeze(p_season uuid, p_on boolean, p_reason text default null) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  miss text; o jsonb;
begin
  if p_on then
    if s.seed_frozen_at is not null then raise exception 'The ratings are already frozen.'; end if;
    if s.entries_closed_at is null then raise exception 'Close the entries first.'; end if;
    select string_agg(name, ', ' order by pos) into miss from seed_table(p_season) where rating is null;
    if miss is not null then raise exception 'No rating for: %. Fetch again or enter an override with a reason.', miss; end if;
    o := seed_offsets_live(p_season);
    update seasons set seed_frozen_at = now(), seed_offsets = o where id = p_season;
    perform seed_note(p_season, null, 'freeze', format('Ratings frozen. Offsets: Chess.com rapid %s (%s pairs), Lichess blitz %s (%s pairs), Chess.com blitz %s (%s pairs).',
      o -> 'cc_rapid' ->> 'offset', o -> 'cc_rapid' ->> 'pairs', o -> 'li_blitz' ->> 'offset', o -> 'li_blitz' ->> 'pairs',
      o -> 'cc_blitz' ->> 'offset', o -> 'cc_blitz' ->> 'pairs'));
  else
    if s.seed_frozen_at is null then raise exception 'The ratings are not frozen.'; end if;
    if length(trim(coalesce(p_reason, ''))) < 5 then raise exception 'Give a reason (at least 5 characters). It is shown to everyone.'; end if;
    update seasons set seed_frozen_at = null, seed_offsets = null where id = p_season;
    perform seed_note(p_season, null, 'unfreeze', 'Ratings unfrozen.', trim(p_reason));
  end if;
end $$;

-- Pot sizes (null = default), base price bands, wallets. Bands: [[to_rank, price], ..., [null, price]],
-- to_rank strictly rising, the last band open (null). Prices and wallets in rupees.
create or replace function seed_settings(p_season uuid, p_pots int[], p_bands jsonb, p_wallet_ab bigint, p_wallet_cd bigint) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  b jsonb; prev int := 0; i int := 0; nb int; d text := '';
begin
  if p_pots is not null and (cardinality(p_pots) <> 4 or not (0 <= all (p_pots))) then raise exception 'Give 4 pot sizes, none below 0.'; end if;
  if p_wallet_ab is not null and p_wallet_ab < 0 or p_wallet_cd is not null and p_wallet_cd < 0 then raise exception 'A wallet cannot be negative.'; end if;
  if jsonb_typeof(p_bands) <> 'array' or jsonb_array_length(p_bands) = 0 then raise exception 'Give at least one price band.'; end if;
  nb := jsonb_array_length(p_bands);
  for b in select * from jsonb_array_elements(p_bands) loop
    i := i + 1;
    if jsonb_typeof(b) <> 'array' or jsonb_array_length(b) <> 2 or jsonb_typeof(b -> 1) <> 'number' or (b ->> 1)::numeric <= 0
       or (b ->> 1)::numeric <> trunc((b ->> 1)::numeric) then
      raise exception 'Band %: give a rank and a price above 0 in rupees.', i;
    end if;
    if i < nb then
      if jsonb_typeof(b -> 0) <> 'number' or (b ->> 0)::int <= prev then raise exception 'Band %: the last rank must be higher than in the band before.', i; end if;
      prev := (b ->> 0)::int;
    elsif jsonb_typeof(b -> 0) <> 'null' then
      raise exception 'The last band must cover every rank that is left (no last rank).';
    end if;
  end loop;
  if s.pot_sizes is distinct from p_pots then d := d || ' Pot sizes ' || coalesce(array_to_string(p_pots, '/'), 'default') || '.'; end if;
  if s.price_bands is distinct from p_bands then d := d || ' Price bands ' || p_bands::text || '.'; end if;
  if s.wallet_ab is distinct from p_wallet_ab or s.wallet_cd is distinct from p_wallet_cd then
    d := d || ' Wallets A/B ' || coalesce(p_wallet_ab::text, '-') || ', C/D ' || coalesce(p_wallet_cd::text, '-') || '.';
  end if;
  update seasons set pot_sizes = p_pots, price_bands = p_bands, wallet_ab = p_wallet_ab, wallet_cd = p_wallet_cd where id = p_season;
  if d <> '' then perform seed_note(p_season, null, 'settings', trim(d)); end if;
end $$;

-- Pick (or remove) a captain. A volunteer is captain at once; anyone else is asked first.
create or replace function seed_pick_captain(p_season uuid, p_person uuid, p_pick boolean) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  e season_entries; nm text; st text;
begin
  select * into e from season_entries where season_id = p_season and person_id = p_person and withdrawn_at is null;
  select status into st from entry_positions(p_season) where person_id = p_person;
  if not found or st is distinct from 'in' then raise exception 'Only a player who is in the season can be a captain.'; end if;
  select name into nm from people where id = p_person;
  if p_pick then
    if person_hosts(p_season, p_person) then raise exception 'A host or organizer cannot be a captain.'; end if;
    if e.captain_pick in ('asked', 'yes') then return; end if;
    if (select count(*) from season_entries x join entry_positions(p_season) ep on ep.person_id = x.person_id and ep.status = 'in'
        where x.season_id = p_season and x.captain_pick in ('asked', 'yes')) >= coalesce(s.n_teams, 0) then
      raise exception 'Every team has a captain or an open request. Remove one first.';
    end if;
    update season_entries set captain_pick = case when captain_volunteer then 'yes' else 'asked' end, captain_pick_at = now()
      where season_id = p_season and person_id = p_person;
    perform seed_note(p_season, p_person, 'captain', nm || case when e.captain_volunteer then ' (volunteer) is a captain.' else ' is asked to captain.' end);
  else
    if e.captain_pick is null then return; end if;
    update season_entries set captain_pick = null, captain_pick_at = now() where season_id = p_season and person_id = p_person;
    perform seed_note(p_season, p_person, 'captain', nm || ' is no longer picked as captain.');
  end if;
end $$;

-- The picked player accepts or declines (also after a first answer, until the teams are set).
create or replace function seed_answer_captain(p_season uuid, p_accept boolean) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  me uuid := my_person_id(); e season_entries; nm text;
begin
  if me is null then raise exception 'Sign in first.'; end if;
  select * into e from season_entries where season_id = p_season and person_id = me and withdrawn_at is null;
  if not found or e.captain_pick is null then raise exception 'You are not picked as a captain.'; end if;
  if exists (select 1 from season_players where season_id = p_season) then raise exception 'The teams are set.'; end if;
  if p_accept and person_hosts(p_season, me) then raise exception 'You are a host of this season. A host or organizer cannot be a captain.'; end if;
  update season_entries set captain_pick = case when p_accept then 'yes' else 'no' end, captain_pick_at = now()
    where season_id = p_season and person_id = me;
  select name into nm from people where id = me;
  insert into seed_log (season_id, by_name, person_id, action, detail)
    values (p_season, nm, me, 'captain', nm || case when p_accept then ' accepts the captaincy.' else ' declines the captaincy.' end);
end $$;

revoke execute on function seed_save_ratings(uuid, jsonb), seed_override(uuid, uuid, int, text), seed_freeze(uuid, boolean, text),
  seed_settings(uuid, int[], jsonb, bigint, bigint), seed_pick_captain(uuid, uuid, boolean), seed_answer_captain(uuid, boolean),
  seed_note(uuid, uuid, text, text, text), require_seed_host(uuid) from public, anon;
grant execute on function seed_save_ratings(uuid, jsonb), seed_override(uuid, uuid, int, text), seed_freeze(uuid, boolean, text),
  seed_settings(uuid, int[], jsonb, bigint, bigint), seed_pick_captain(uuid, uuid, boolean), seed_answer_captain(uuid, boolean) to authenticated;
revoke execute on function seed_note(uuid, uuid, text, text, text) from authenticated;
grant execute on function seed_table(uuid), seed_teams(uuid), seed_start_check(uuid), seed_offsets_live(uuid),
  safe_reserve(int[], int, int, int, int, bigint[], bigint[], bigint[], bigint[]) to anon, authenticated;
