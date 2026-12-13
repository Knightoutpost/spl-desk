-- 017: auction phases 3 and 4 (part 19; rules part 16 §60, part 18 §72). Safe to run twice.
-- Phase 3, teams from captains:
--   * A host creates the teams after the start check passes: one team per accepted captain, "Team A" ... in captain
--     rank order. The captain is on his team in his pot; his Hot form rating is the frozen true rating.
--   * Each team gets its two wallets (after the captain's base price). Seeding is then fixed.
--   * The server creates a secret seed and publishes its SHA-256 hash before lot 1. A host can undo the teams
--     (with a public reason) until the auction starts.
-- Phase 4, live auction (§60):
--   * One lot = one player. Batches of 5 lots: A/B, then C/D. Inside a group: the pot with the larger share left;
--     tie: more players left; tie: the pot not drawn last; first lot of the group: the higher pot.
--   * Lot n = h(seed:n:close time in ms of lot n-1) mod unsold players of the pot in rank order (lot 1: start time).
--     h = the first 48 bits of SHA-256. The seed is revealed when the auction ends (Check draw).
--   * Open bidding from the base price, +25,000 (A/B) or +20,000 (C/D). 15 s clock on the server, reset by each bid.
--     The server sells when the clock ends. "Sold" shows for 5 s, then the next lot.
--   * A bid must keep a legal team (team guard and league pot guard) and stay within the max bid:
--     wallet - safe reserve after this purchase. Only one team can take the player: auto-sale at base price.
--   * Spill-over: when a group is full, the rest of that wallet moves to the other wallet.
--   * Round 2: lots without a bid, same rules. Pick round: teams pick in a seeded order, 60 s each, at base price;
--     time out = the cheapest legal player (tie: seeded draw).
--   * A host can pause, and undo the last sale (not an auto-sale) before the next lot, with a public reason:
--     the same player comes up again at his base price.
--   * Nobody writes the auction tables directly. Every step is in auction_log, which everyone can read.

-- ---- tables

create table if not exists auctions (
  season_id uuid primary key references seasons on delete cascade,
  status text not null default 'ready' check (status in ('ready', 'live', 'paused', 'done')),
  seed_hash text not null,
  seed text,                                   -- revealed when the auction is done
  created_at timestamptz not null default now(),
  started_at timestamptz, ended_at timestamptz, paused_at timestamptz,
  phase text not null default 'r1' check (phase in ('r1', 'r2', 'pick')),
  grp int not null default 1, batch_n int not null default 0, last_ab char(1), last_cd char(1),
  lot_no int not null default 0,
  lot_person uuid references people,
  lot_pot char(1), lot_base bigint,
  lot_price bigint,                            -- leading bid; null = no bid yet
  lot_leader uuid references teams on delete set null,
  lot_state text check (lot_state in ('bidding', 'closed')),
  lot_result text check (lot_result in ('sold', 'auto', 'nobid')),
  lot_ends_at timestamptz, lot_closed_at timestamptz, next_at timestamptz,
  pick_no int not null default 0, pick_order uuid[], pick_turn int, pick_ends_at timestamptz,
  version bigint not null default 0
);
create table if not exists auction_secrets (
  season_id uuid primary key references seasons on delete cascade,
  seed text not null
);
create table if not exists auction_teams (
  team_id uuid primary key references teams on delete cascade,
  season_id uuid not null references seasons on delete cascade,
  idx int not null,
  start_ab bigint not null, start_cd bigint not null,
  wallet_ab bigint not null, wallet_cd bigint not null,
  unique (season_id, idx)
);
create table if not exists auction_players (
  season_id uuid not null references seasons on delete cascade,
  person_id uuid not null references people,
  rank int not null, pot char(1) not null check (pot in ('A', 'B', 'C', 'D')),
  base_price bigint not null, rating int,
  r1_drawn boolean not null default false,
  r2_eligible boolean not null default false, r2_drawn boolean not null default false,
  team_id uuid references teams on delete set null,
  price bigint, how text check (how in ('bid', 'auto', 'pick', 'timeout')), lot_no int, sold_at timestamptz,
  spill_ab bigint not null default 0, spill_cd bigint not null default 0,
  primary key (season_id, person_id)
);
create table if not exists auction_bids (
  id bigint generated always as identity primary key,
  season_id uuid not null references seasons on delete cascade,
  lot_no int not null,
  person_id uuid not null references people,
  team_id uuid not null references teams on delete cascade,
  amount bigint not null,
  at timestamptz not null default clock_timestamp(),
  by_name text not null,
  void boolean not null default false
);
create index if not exists auction_bids_lot on auction_bids (season_id, lot_no);
create table if not exists auction_log (
  id bigint generated always as identity primary key,
  season_id uuid not null references seasons on delete cascade,
  at timestamptz not null default clock_timestamp(),
  kind text not null,      -- teams, start, draw, close, sale, spill, round2, pickorder, pick, pause, resume, undo, stuck, done
  lot_no int, phase text, pot char(1),
  person_id uuid references people on delete set null,
  team_id uuid references teams on delete set null,
  price bigint,
  n int, idx int,          -- draw: candidates and the index drawn
  prev_ms bigint,          -- draw: close time (ms) of the lot before, or the start time
  close_ms bigint,         -- close: close time of this lot (ms)
  detail text not null,
  reason text,
  by_name text not null default 'Server'
);
create index if not exists auction_log_season on auction_log (season_id, id);

do $$
declare t text;
begin
  foreach t in array array['auctions', 'auction_teams', 'auction_players', 'auction_bids', 'auction_log'] loop
    execute format('alter table %I enable row level security', t);
    execute format('drop policy if exists public_read on %I', t);
    execute format('create policy public_read on %I for select to anon, authenticated using (true)', t);
    execute format('revoke insert, update, delete on %I from anon, authenticated', t);
  end loop;
end $$;
alter table auction_secrets enable row level security;
revoke all on auction_secrets from anon, authenticated;

-- Realtime: screens listen to changes of the auctions row (version goes up on every step).
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    begin
      alter publication supabase_realtime add table auctions;
    exception when duplicate_object then null;
    end;
  end if;
end $$;

-- ---- guards

-- While an auction owns the teams (ready, live, paused), only the auction functions change teams and players.
-- After the auction no team or player row is deleted (import_roster would wipe the result). Deleting the season is allowed.
create or replace function guard_auction() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  sid uuid := case when tg_op = 'DELETE' then old.season_id else new.season_id end;
  st text;
begin
  if current_setting('spl.auction', true) = '1' then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  select a.status into st from auctions a join seasons s on s.id = a.season_id where a.season_id = sid;
  if st in ('ready', 'live', 'paused') then
    raise exception 'The auction sets the teams of this season. Change them in the auction, or undo the teams first.';
  end if;
  if st = 'done' and tg_op = 'DELETE' then
    raise exception 'The teams of this season come from the auction. They cannot be deleted. Use a replacement.';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;
drop trigger if exists guard_auction on teams;
create trigger guard_auction before insert or update or delete on teams for each row execute function guard_auction();
drop trigger if exists guard_auction on season_players;
create trigger guard_auction before insert or update or delete on season_players for each row execute function guard_auction();

-- A season with an auction starts only after the auction is done.
create or replace function guard_auction_start() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'active' and old.status = 'setup'
     and exists (select 1 from auctions where season_id = new.id and status <> 'done') then
    raise exception 'Finish the auction first.';
  end if;
  return new;
end $$;
drop trigger if exists guard_auction_start on seasons;
create trigger guard_auction_start before update of status on seasons for each row execute function guard_auction_start();

-- ---- helpers

-- First 48 bits of SHA-256 of a text, as a number. Mirror: R.auctionHash in js/rules.js.
create or replace function auction_h(p text) returns bigint
language sql immutable set search_path = public as $$
  select ('x' || substr(encode(sha256(convert_to(p, 'UTF8')), 'hex'), 1, 12))::bit(48)::bigint;
$$;

create or replace function auction_ms(t timestamptz) returns bigint
language sql immutable as $$ select floor(extract(epoch from t) * 1000)::bigint $$;

create or replace function auction_team_name(i int) returns text
language sql immutable as $$
  select 'Team ' || case when i <= 26 then chr(64 + i) else i::text end;
$$;

-- Players per team (in idx order) and pot, flattened: team i, pot p at (i-1)*4 + p. Same layout as safe_reserve.
create or replace function auction_cnt(p_season uuid) returns int[]
language sql stable security definer set search_path = public as $$
  select coalesce(array_agg(x.c order by t.idx, p.i), '{}')
  from auction_teams t cross join generate_series(1, 4) p(i)
  cross join lateral (select count(*)::int as c from season_players sp
                      where sp.team_id = t.team_id and sp.pot = substr('ABCD', p.i, 1) and sp.left_round is null) x
  where t.season_id = p_season;
$$;

-- Unsold base prices of a pot, low to high, without one player (the lot being bought).
create or replace function auction_bases(p_season uuid, p_pot char, p_skip uuid) returns bigint[]
language sql stable security definer set search_path = public as $$
  select coalesce(array_agg(base_price order by base_price), '{}') from auction_players
  where season_id = p_season and pot = p_pot and team_id is null and person_id is distinct from p_skip;
$$;

-- Max bid of team p_idx on player p_person: wallet - safe reserve after this purchase.
-- Null = the team cannot legally take the player (team guard, league pot guard) or cannot fill its slots after it.
create or replace function auction_max_bid(p_season uuid, p_idx int, p_person uuid) returns bigint
language plpgsql stable security definer set search_path = public as $$
declare
  ap auction_players; atm auction_teams;
  cnt int[] := auction_cnt(p_season);
  nt int := cardinality(cnt) / 4;
  half int := (select team_size / 2 from seasons where id = p_season);
  pi int; g int; lft int; res bigint;
begin
  select * into ap from auction_players where season_id = p_season and person_id = p_person;
  select * into atm from auction_teams where season_id = p_season and idx = p_idx;
  if ap.person_id is null or atm.team_id is null or ap.team_id is not null then return null; end if;
  pi := position(ap.pot in 'ABCD'); g := case when pi <= 2 then 1 else 2 end;
  select count(*) into lft from auction_players where season_id = p_season and pot = ap.pot and team_id is null;
  if not seed_can_take(cnt, nt, p_idx, pi, half, lft) then return null; end if;
  cnt[(p_idx - 1) * 4 + pi] := cnt[(p_idx - 1) * 4 + pi] + 1;
  res := safe_reserve(cnt, nt, p_idx, g, half,
    auction_bases(p_season, 'A', p_person), auction_bases(p_season, 'B', p_person),
    auction_bases(p_season, 'C', p_person), auction_bases(p_season, 'D', p_person));
  if res is null then return null; end if;
  return case when g = 1 then atm.wallet_ab else atm.wallet_cd end - res;
end $$;

-- Can team p_idx buy the player at his base price?
create or replace function auction_can_take(p_season uuid, p_idx int, p_person uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(auction_max_bid(p_season, p_idx, p_person) >= (select base_price from auction_players where season_id = p_season and person_id = p_person), false);
$$;

create or replace function auction_takers(p_season uuid, p_person uuid) returns int[]
language sql stable security definer set search_path = public as $$
  select coalesce(array_agg(idx order by idx), '{}') from auction_teams
  where season_id = p_season and auction_can_take(p_season, idx, p_person);
$$;

create or replace function auction_note(p_season uuid, p_kind text, p_detail text, p_lot int default null, p_person uuid default null,
                                        p_team uuid default null, p_price bigint default null, p_reason text default null) returns void
language sql volatile security definer set search_path = public as $$
  insert into auction_log (season_id, kind, lot_no, phase, person_id, team_id, price, detail, reason, by_name)
  select p_season, p_kind, p_lot, a.phase, p_person, p_team, p_price, p_detail, p_reason,
         case when p_kind in ('teams', 'start', 'pause', 'resume', 'undo', 'teamsundo') or (p_kind = 'pick' and p_reason = 'host') then seed_actor() else 'Server' end
  from (select (select phase from auctions where season_id = p_season) as phase) a;
$$;

create or replace function auction_bump(p_season uuid) returns void
language sql volatile security definer set search_path = public as $$
  update auctions set version = version + 1 where season_id = p_season;
$$;

-- Sell a player: season_players row, wallet, spill-over, log. Price is checked by the caller.
create or replace function auction_sell(p_season uuid, p_idx int, p_person uuid, p_price bigint, p_how text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  ap auction_players; atm auction_teams; a auctions;
  g int; half int; full_n int; sp_ab bigint := 0; sp_cd bigint := 0; nm text;
begin
  perform set_config('spl.auction', '1', true);
  select * into ap from auction_players where season_id = p_season and person_id = p_person;
  select * into atm from auction_teams where season_id = p_season and idx = p_idx;
  select * into a from auctions where season_id = p_season;
  half := (select team_size / 2 from seasons where id = p_season);
  g := case when ap.pot in ('A', 'B') then 1 else 2 end;
  insert into season_players (season_id, person_id, team_id, pot, rating, rating_at)
    values (p_season, p_person, atm.team_id, ap.pot, case when ap.rating between 400 and 3500 then ap.rating end, now());
  if g = 1 then update auction_teams set wallet_ab = wallet_ab - p_price where team_id = atm.team_id;
  else update auction_teams set wallet_cd = wallet_cd - p_price where team_id = atm.team_id; end if;
  select * into atm from auction_teams where team_id = atm.team_id;
  select count(*) into full_n from season_players where team_id = atm.team_id and left_round is null
    and pot in (case when g = 1 then 'A' else 'C' end, case when g = 1 then 'B' else 'D' end);
  select name into nm from people where id = p_person;
  if full_n >= half then
    if g = 1 and atm.wallet_ab > 0 then
      sp_ab := atm.wallet_ab; update auction_teams set wallet_cd = wallet_cd + wallet_ab, wallet_ab = 0 where team_id = atm.team_id;
    elsif g = 2 and atm.wallet_cd > 0 then
      sp_cd := atm.wallet_cd; update auction_teams set wallet_ab = wallet_ab + wallet_cd, wallet_cd = 0 where team_id = atm.team_id;
    end if;
  end if;
  update auction_players set team_id = atm.team_id, price = p_price, how = p_how, lot_no = a.lot_no, sold_at = clock_timestamp(),
    spill_ab = sp_ab, spill_cd = sp_cd where season_id = p_season and person_id = p_person;
  perform auction_note(p_season, 'sale', nm || ' (' || ap.pot || ') to ' || auction_team_name(p_idx) || ' for ' || p_price
    || case p_how when 'auto' then ' (auto-sale: only this team can take him).' when 'pick' then ' (pick).' when 'timeout' then ' (pick time ran out: cheapest legal player).' else '.' end,
    case when p_how in ('bid', 'auto') then a.lot_no end, p_person, atm.team_id, p_price);
  if sp_ab + sp_cd > 0 then
    perform auction_note(p_season, 'spill', auction_team_name(p_idx) || ': ' || case when g = 1 then 'A/B' else 'C/D' end || ' group full; '
      || (sp_ab + sp_cd) || ' moves to the ' || case when g = 1 then 'C/D' else 'A/B' end || ' wallet.', null, null, atm.team_id, sp_ab + sp_cd);
  end if;
end $$;

-- Next pot of the round (draw order rule). Mirror: R.auctionNextPot. Returns the pot and the new group and batch count.
create or replace function auction_next_pot(p_grp int, p_batch int, p_last_ab char, p_last_cd char, p_left int[], p_start int[],
                                            out pot char, out grp int, out batch_n int)
language plpgsql immutable as $$
declare
  g int := p_grp; n int := p_batch; x int; lx int; ly int; sx int; sy int; lst char;
  av int[] := array[p_left[1] + p_left[2], p_left[3] + p_left[4]];
begin
  if av[1] + av[2] = 0 then pot := null; grp := g; batch_n := n; return; end if;
  if n >= 5 or av[g] = 0 then
    if av[3 - g] > 0 then g := 3 - g; end if;
    n := 0;
  end if;
  x := case when g = 1 then 1 else 3 end;
  lx := p_left[x]; ly := p_left[x + 1]; sx := p_start[x]; sy := p_start[x + 1];
  lst := case when g = 1 then p_last_ab else p_last_cd end;
  if ly = 0 then pot := substr('ABCD', x, 1);
  elsif lx = 0 then pot := substr('ABCD', x + 1, 1);
  elsif lx::bigint * sy > ly::bigint * sx then pot := substr('ABCD', x, 1);
  elsif lx::bigint * sy < ly::bigint * sx then pot := substr('ABCD', x + 1, 1);
  elsif lx > ly then pot := substr('ABCD', x, 1);
  elsif lx < ly then pot := substr('ABCD', x + 1, 1);
  elsif lst = substr('ABCD', x, 1) then pot := substr('ABCD', x + 1, 1);
  else pot := substr('ABCD', x, 1);
  end if;
  grp := g; batch_n := n + 1;
end $$;

-- Finish: reveal the seed.
create or replace function auction_finish(p_season uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare sd text := (select seed from auction_secrets where season_id = p_season);
begin
  update auctions set status = 'done', seed = sd, ended_at = clock_timestamp(), lot_state = null, lot_person = null, lot_pot = null,
    lot_base = null, lot_price = null, lot_leader = null, lot_ends_at = null, next_at = null, pick_turn = null, pick_ends_at = null
    where season_id = p_season;
  perform auction_note(p_season, 'done', 'Auction complete. Seed revealed: ' || sd || '. Anyone can check the draw.');
end $$;

-- Pick round: auto-sales first, then the next team in the order with an open slot and a legal pick (60 s).
create or replace function auction_pick_next(p_season uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  a auctions; p record; tk int[]; moved boolean; k int; tid uuid; ti int; nord int;
begin
  loop
    moved := false;
    for p in select * from auction_players where season_id = p_season and team_id is null order by rank loop
      tk := auction_takers(p_season, p.person_id);
      if cardinality(tk) = 1 then
        perform auction_sell(p_season, tk[1], p.person_id, p.base_price, 'auto'); moved := true;
      end if;
    end loop;
    exit when not moved;
  end loop;
  if not exists (select 1 from auction_players where season_id = p_season and team_id is null) then
    perform auction_finish(p_season); return;
  end if;
  select * into a from auctions where season_id = p_season;
  nord := cardinality(a.pick_order);
  for k in 1..nord loop
    ti := ((coalesce(a.pick_turn, 0) + k - 1) % nord) + 1;
    tid := a.pick_order[ti];
    if exists (select 1 from auction_players ap join auction_teams t on t.team_id = tid
               where ap.season_id = p_season and ap.team_id is null and auction_can_take(p_season, t.idx, ap.person_id)) then
      update auctions set pick_turn = ti, pick_no = pick_no + 1, pick_ends_at = clock_timestamp() + interval '60 seconds'
        where season_id = p_season;
      return;
    end if;
  end loop;
  update auctions set status = 'paused', paused_at = clock_timestamp(), pick_turn = null, pick_ends_at = null where season_id = p_season;
  perform auction_note(p_season, 'stuck', 'No team has a legal pick, but players are left. The auction is paused. Hosts: check the pots and the wallets.');
end $$;

-- Draw the next lot (or move to round 2, the pick round, or the end).
create or replace function auction_draw(p_season uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  a auctions; sd text; lft int[]; st int[]; np record; cand uuid[]; nc int; ix int; prev bigint; pid uuid; ap auction_players;
  tk int[]; nm text; ord uuid[];
begin
  select * into a from auctions where season_id = p_season for update;
  sd := (select seed from auction_secrets where season_id = p_season);
  loop
    if a.phase = 'pick' then perform auction_pick_next(p_season); return; end if;
    select array_agg(c order by i) into lft from (select p.i, (select count(*)::int from auction_players x where x.season_id = p_season
      and x.pot = substr('ABCD', p.i, 1) and case when a.phase = 'r1' then not x.r1_drawn else x.r2_eligible and not x.r2_drawn end) c
      from generate_series(1, 4) p(i)) z;
    select array_agg(c order by i) into st from (select p.i, (select count(*)::int from auction_players x where x.season_id = p_season
      and x.pot = substr('ABCD', p.i, 1) and (a.phase = 'r1' or x.r2_eligible)) c from generate_series(1, 4) p(i)) z;
    select * into np from auction_next_pot(a.grp, a.batch_n, a.last_ab, a.last_cd, lft, st);
    exit when np.pot is not null;
    -- round over
    if a.phase = 'r1' and exists (select 1 from auction_players where season_id = p_season and team_id is null) then
      update auction_players set r2_eligible = true where season_id = p_season and team_id is null;
      update auctions set phase = 'r2', grp = 1, batch_n = 0, last_ab = null, last_cd = null where season_id = p_season;
      perform auction_note(p_season, 'round2', 'Round 2: ' || (select count(*) from auction_players where season_id = p_season and r2_eligible)
        || ' players without a bid come up again at their base price.');
    elsif exists (select 1 from auction_players where season_id = p_season and team_id is null) then
      select array_agg(team_id order by auction_h(sd || ':order:' || idx), idx) into ord from auction_teams where season_id = p_season;
      update auctions set phase = 'pick', pick_order = ord, pick_turn = 0, lot_state = null, lot_person = null, lot_pot = null,
        lot_base = null, lot_price = null, lot_leader = null, lot_ends_at = null, next_at = null where season_id = p_season;
      perform auction_note(p_season, 'pickorder', 'Pick round. Order: ' || (select string_agg(auction_team_name(t.idx), ', ' order by o.i)
        from unnest(ord) with ordinality o(tid, i) join auction_teams t on t.team_id = o.tid) || '. 60 seconds per pick, base price.');
    else
      perform auction_finish(p_season); return;
    end if;
    select * into a from auctions where season_id = p_season;
  end loop;

  select array_agg(person_id order by rank) into cand from auction_players where season_id = p_season and pot = np.pot
    and case when a.phase = 'r1' then not r1_drawn else r2_eligible and not r2_drawn end;
  nc := cardinality(cand);
  prev := auction_ms(case when a.lot_no = 0 then a.started_at else a.lot_closed_at end);
  ix := (auction_h(sd || ':' || (a.lot_no + 1) || ':' || prev) % nc)::int;
  pid := cand[ix + 1];
  select * into ap from auction_players where season_id = p_season and person_id = pid;
  select name into nm from people where id = pid;
  if a.phase = 'r1' then update auction_players set r1_drawn = true where season_id = p_season and person_id = pid;
  else update auction_players set r2_drawn = true where season_id = p_season and person_id = pid; end if;
  update auctions set lot_no = lot_no + 1, grp = np.grp, batch_n = np.batch_n,
    last_ab = case when np.pot in ('A', 'B') then np.pot else last_ab end, last_cd = case when np.pot in ('C', 'D') then np.pot else last_cd end,
    lot_person = pid, lot_pot = np.pot, lot_base = ap.base_price, lot_price = null, lot_leader = null, lot_result = null,
    lot_state = 'bidding', lot_ends_at = clock_timestamp() + interval '15 seconds', lot_closed_at = null, next_at = null
    where season_id = p_season;
  insert into auction_log (season_id, kind, lot_no, phase, pot, person_id, price, n, idx, prev_ms, detail)
    values (p_season, 'draw', a.lot_no + 1, a.phase, np.pot, pid, ap.base_price, nc, ix, prev,
            'Lot ' || (a.lot_no + 1) || ': ' || nm || ' (pot ' || np.pot || ', base ' || ap.base_price || '). Drawn ' || (ix + 1) || ' of ' || nc || '.');
  tk := auction_takers(p_season, pid);
  if cardinality(tk) = 1 then
    perform auction_sell(p_season, tk[1], pid, ap.base_price, 'auto');
    perform auction_close(p_season, 'auto');
  elsif cardinality(tk) = 0 then
    perform auction_close(p_season, 'nobid');
  end if;
end $$;

-- Close the lot: result, close time (used by the next draw), 5 s to show it.
create or replace function auction_close(p_season uuid, p_result text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare a auctions; t timestamptz := clock_timestamp(); nm text;
begin
  select * into a from auctions where season_id = p_season;
  select name into nm from people where id = a.lot_person;
  update auctions set lot_state = 'closed', lot_result = p_result, lot_closed_at = t, lot_ends_at = null,
    next_at = t + interval '5 seconds' where season_id = p_season;
  insert into auction_log (season_id, kind, lot_no, phase, pot, person_id, team_id, price, close_ms, detail)
    values (p_season, 'close', a.lot_no, a.phase, a.lot_pot, a.lot_person, case when p_result = 'sold' then a.lot_leader end,
            case when p_result = 'sold' then a.lot_price end, auction_ms(t),
            'Lot ' || a.lot_no || ' closed: ' || nm || case p_result when 'sold' then ' sold.' when 'auto' then ' auto-sold.'
              else case when a.phase = 'r1' then ' no bid; Round 2.' else ' no bid; pick round.' end end);
end $$;

-- Advance the clock: close a lot whose clock ended, draw the next lot, or time out a pick. Anyone may call it;
-- it acts only when the server clock says so.
create or replace function auction_tick(p_season uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare a auctions; i int := 0; c record; tid uuid; ti int; tie int; ix int; pid uuid;
begin
  perform set_config('spl.auction', '1', true);
  select * into a from auctions where season_id = p_season for update;
  if not found then return; end if;
  while a.status = 'live' and i < 20 loop
    i := i + 1;
    if a.phase <> 'pick' and a.lot_state = 'bidding' and clock_timestamp() >= a.lot_ends_at then
      if a.lot_leader is not null then
        perform auction_sell(p_season, (select idx from auction_teams where team_id = a.lot_leader), a.lot_person, a.lot_price, 'bid');
        perform auction_close(p_season, 'sold');
      else
        perform auction_close(p_season, 'nobid');
      end if;
    elsif a.phase <> 'pick' and a.lot_state = 'closed' and clock_timestamp() >= a.next_at then
      perform auction_draw(p_season);
    elsif a.phase = 'pick' and a.pick_turn is not null and clock_timestamp() >= a.pick_ends_at then
      tid := a.pick_order[a.pick_turn];
      select idx into ti from auction_teams where team_id = tid;
      -- cheapest legal player; tie: seeded draw over the tied players in rank order
      select count(*) into tie from auction_players ap where ap.season_id = p_season and ap.team_id is null
        and auction_can_take(p_season, ti, ap.person_id)
        and ap.base_price = (select min(base_price) from auction_players x where x.season_id = p_season and x.team_id is null and auction_can_take(p_season, ti, x.person_id));
      ix := (auction_h((select seed from auction_secrets where season_id = p_season) || ':pick:' || a.pick_no) % greatest(tie, 1))::int;
      select ap.person_id into pid from auction_players ap where ap.season_id = p_season and ap.team_id is null
        and auction_can_take(p_season, ti, ap.person_id)
        and ap.base_price = (select min(base_price) from auction_players x where x.season_id = p_season and x.team_id is null and auction_can_take(p_season, ti, x.person_id))
        order by ap.rank offset ix limit 1;
      insert into auction_log (season_id, kind, phase, team_id, person_id, n, idx, detail)
        values (p_season, 'timeout', 'pick', tid, pid, tie, ix, 'Pick ' || a.pick_no || ': ' || auction_team_name(ti) || ' ran out of time. Cheapest legal player: '
          || (select name from people where id = pid) || case when tie > 1 then ' (drawn ' || (ix + 1) || ' of ' || tie || ' at the same price).' else '.' end);
      perform auction_sell(p_season, ti, pid, (select base_price from auction_players where season_id = p_season and person_id = pid), 'timeout');
      perform auction_pick_next(p_season);
    else
      exit;
    end if;
    select * into a from auctions where season_id = p_season;
  end loop;
  if i > 1 or (i = 1 and a.status <> 'live') then perform auction_bump(p_season); end if;
end $$;

-- ---- phase 3: teams from captains

create or replace function auction_create_teams(p_season uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  c record; tid uuid; sd text; n int := 0; bad text;
begin
  select string_agg(label, '; ' order by item) into bad from seed_start_check(p_season) where not ok;
  if bad is not null then raise exception 'The start check fails: %.', bad; end if;
  perform set_config('spl.auction', '1', true);
  for c in select x.team, x.person_id, x.pot, x.wallet_ab, x.wallet_cd, st.rating from seed_teams(p_season) x join seed_table(p_season) st on st.person_id = x.person_id order by x.team loop
    insert into teams (season_id, name) values (p_season, auction_team_name(c.team)) returning id into tid;
    insert into season_players (season_id, person_id, team_id, pot, rating, rating_at)
      values (p_season, c.person_id, tid, c.pot, case when c.rating between 400 and 3500 then c.rating end, now());
    update teams set captain_id = c.person_id where id = tid;
    insert into auction_teams (team_id, season_id, idx, start_ab, start_cd, wallet_ab, wallet_cd)
      values (tid, p_season, c.team, c.wallet_ab, c.wallet_cd, c.wallet_ab, c.wallet_cd);
    n := n + 1;
  end loop;
  insert into auction_players (season_id, person_id, rank, pot, base_price, rating)
    select p_season, st.person_id, st.rank, st.pot, st.base_price, st.rating from seed_table(p_season) st where st.captain_pick is distinct from 'yes';
  sd := encode(sha256(convert_to(gen_random_uuid()::text || gen_random_uuid()::text || clock_timestamp()::text, 'UTF8')), 'hex');
  insert into auction_secrets (season_id, seed) values (p_season, sd)
    on conflict (season_id) do update set seed = excluded.seed;
  insert into auctions (season_id, seed_hash) values (p_season, encode(sha256(convert_to(sd, 'UTF8')), 'hex'));
  perform seed_note(p_season, null, 'teams', n || ' teams created from the captains. Seeding is fixed.');
  perform auction_note(p_season, 'teams', n || ' teams created. Seed hash: ' || (select seed_hash from auctions where season_id = p_season) || '.');
end $$;

-- Undo the teams before the auction starts (public reason). Seeding opens again.
create or replace function auction_undo_teams(p_season uuid, p_reason text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare s seasons := require_entry_host(p_season); a auctions;
begin
  select * into a from auctions where season_id = p_season;
  if not found then raise exception 'There are no auction teams to undo.'; end if;
  if a.status <> 'ready' then raise exception 'The auction has started. The teams cannot be undone.'; end if;
  if length(trim(coalesce(p_reason, ''))) < 5 then raise exception 'Give a reason (at least 5 characters). It is shown to everyone.'; end if;
  perform set_config('spl.auction', '1', true);
  delete from auction_log where season_id = p_season;
  delete from auctions where season_id = p_season;
  delete from auction_secrets where season_id = p_season;
  delete from auction_players where season_id = p_season;
  delete from teams where season_id = p_season;   -- auction_teams and season_players go with them
  perform seed_note(p_season, null, 'teams', 'Teams undone. Seeding is open again.', trim(p_reason));
end $$;

-- ---- phase 4: live auction

create or replace function require_auction_host(p_season uuid) returns auctions
language plpgsql volatile security definer set search_path = public as $$
declare a auctions;
begin
  if not is_host(p_season) then raise exception 'Only a host of this season can do this.'; end if;
  select * into a from auctions where season_id = p_season for update;
  if not found then raise exception 'Create the teams first.'; end if;
  return a;
end $$;

create or replace function auction_start(p_season uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare a auctions := require_auction_host(p_season); t timestamptz := clock_timestamp();
begin
  if a.status <> 'ready' then raise exception 'The auction has already started.'; end if;
  perform set_config('spl.auction', '1', true);
  update auctions set status = 'live', started_at = t where season_id = p_season;
  insert into auction_log (season_id, kind, phase, close_ms, detail, by_name)
    values (p_season, 'start', 'r1', auction_ms(t), 'Auction started. Seed hash: ' || a.seed_hash || '.', seed_actor());
  perform auction_draw(p_season);
  perform auction_bump(p_season);
end $$;

create or replace function auction_pause(p_season uuid, p_on boolean) returns void
language plpgsql volatile security definer set search_path = public as $$
declare a auctions := require_auction_host(p_season); d interval;
begin
  if p_on then
    if a.status <> 'live' then raise exception 'The auction is not running.'; end if;
    update auctions set status = 'paused', paused_at = clock_timestamp() where season_id = p_season;
    perform auction_note(p_season, 'pause', 'Auction paused.', a.lot_no);
  else
    if a.status <> 'paused' then raise exception 'The auction is not paused.'; end if;
    d := clock_timestamp() - a.paused_at;
    update auctions set status = 'live', paused_at = null, lot_ends_at = lot_ends_at + d, next_at = next_at + d, pick_ends_at = pick_ends_at + d
      where season_id = p_season;
    perform auction_note(p_season, 'resume', 'Auction resumed.', a.lot_no);
    if a.phase = 'pick' and a.pick_turn is null then perform auction_pick_next(p_season); end if;
  end if;
  perform auction_bump(p_season);
end $$;

-- Undo the last sale before the next lot: money and spill-over back, the same player comes up again at base price.
create or replace function auction_undo(p_season uuid, p_reason text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare a auctions := require_auction_host(p_season); ap auction_players; nm text;
begin
  if length(trim(coalesce(p_reason, ''))) < 5 then raise exception 'Give a reason (at least 5 characters). It is shown to everyone.'; end if;
  if a.status not in ('live', 'paused') or a.phase = 'pick' or a.lot_state is distinct from 'closed' or a.lot_result is distinct from 'sold' then
    raise exception 'Only the last sale can be undone, before the next lot.';
  end if;
  perform set_config('spl.auction', '1', true);
  select * into ap from auction_players where season_id = p_season and person_id = a.lot_person;
  update auction_teams set wallet_ab = wallet_ab + ap.spill_ab - ap.spill_cd, wallet_cd = wallet_cd + ap.spill_cd - ap.spill_ab where team_id = ap.team_id;
  if ap.pot in ('A', 'B') then update auction_teams set wallet_ab = wallet_ab + ap.price where team_id = ap.team_id;
  else update auction_teams set wallet_cd = wallet_cd + ap.price where team_id = ap.team_id; end if;
  delete from season_players where season_id = p_season and person_id = ap.person_id;
  update auction_players set team_id = null, price = null, how = null, lot_no = null, sold_at = null, spill_ab = 0, spill_cd = 0
    where season_id = p_season and person_id = ap.person_id;
  update auction_bids set void = true where season_id = p_season and lot_no = a.lot_no;
  update auctions set lot_state = 'bidding', lot_result = null, lot_price = null, lot_leader = null, lot_closed_at = null, next_at = null,
    lot_ends_at = coalesce(paused_at, clock_timestamp()) + interval '15 seconds' where season_id = p_season;
  select name into nm from people where id = ap.person_id;
  perform auction_note(p_season, 'undo', 'Sale undone: ' || nm || ' (' || ap.price || '). He comes up again at ' || ap.base_price || '.',
    a.lot_no, ap.person_id, ap.team_id, ap.price, trim(p_reason));
  perform auction_bump(p_season);
end $$;

-- A bid. The captain (or vice-captain) of the team, or a host for any team (logged with his name).
-- p_amount must be the next price: the base price for the first bid, then + one step.
create or replace function auction_bid(p_season uuid, p_team uuid, p_amount bigint) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  a auctions; t teams; atm auction_teams; me uuid := my_person_id(); need bigint; mx bigint; nm text;
begin
  perform auction_tick(p_season);
  select * into a from auctions where season_id = p_season for update;
  if not found or a.status <> 'live' then raise exception 'The auction is not running.'; end if;
  select * into t from teams where id = p_team and season_id = p_season;
  if not found then raise exception 'Team not found.'; end if;
  if not coalesce(me = t.captain_id or me = t.vice_captain_id, false) and not is_host(p_season) then
    raise exception 'Only the captain of % can bid for it.', t.name;
  end if;
  if a.phase = 'pick' or a.lot_state is distinct from 'bidding' or clock_timestamp() >= a.lot_ends_at then
    raise exception 'Too late: this lot is closed.';
  end if;
  if a.lot_leader = p_team then raise exception '% already leads.', t.name; end if;
  need := case when a.lot_price is null then a.lot_base else a.lot_price + case when a.lot_pot in ('A', 'B') then 25000 else 20000 end end;
  if p_amount is distinct from need then raise exception 'The price is now %. Bid again.', need; end if;
  select * into atm from auction_teams where team_id = p_team;
  mx := auction_max_bid(p_season, atm.idx, a.lot_person);
  if mx is null then
    raise exception '%', coalesce((select 'Pot ' || a.lot_pot || ': ' || l || ' left, ' || w || ' teams still need one. ' || t.name || ' cannot take another.'
      from (select (select count(*) from auction_players where season_id = p_season and pot = a.lot_pot and team_id is null) l,
                   (select count(*) from auction_teams x where x.season_id = p_season and not exists (
                      select 1 from season_players sp where sp.team_id = x.team_id and sp.pot = a.lot_pot and sp.left_round is null)) w) z),
      t.name || ' cannot take this player.');
  end if;
  if p_amount > mx then raise exception 'Above the max bid of % (%).', t.name, mx; end if;
  select coalesce((select name from people where id = me), seed_actor()) into nm;
  insert into auction_bids (season_id, lot_no, person_id, team_id, amount, by_name) values (p_season, a.lot_no, a.lot_person, p_team, p_amount, nm);
  update auctions set lot_price = p_amount, lot_leader = p_team, lot_ends_at = clock_timestamp() + interval '15 seconds', version = version + 1
    where season_id = p_season;
end $$;

-- Pick round: the team whose turn it is picks a player at his base price.
create or replace function auction_pick(p_season uuid, p_team uuid, p_person uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare a auctions; t teams; atm auction_teams; me uuid := my_person_id(); ap auction_players; host boolean := is_host(p_season);
begin
  perform auction_tick(p_season);
  select * into a from auctions where season_id = p_season for update;
  if not found or a.status <> 'live' or a.phase <> 'pick' or a.pick_turn is null then raise exception 'No pick is open.'; end if;
  select * into t from teams where id = p_team and season_id = p_season;
  if not found then raise exception 'Team not found.'; end if;
  if not coalesce(me = t.captain_id or me = t.vice_captain_id, false) and not host then raise exception 'Only the captain of % can pick for it.', t.name; end if;
  if a.pick_order[a.pick_turn] <> p_team then raise exception 'It is not the turn of %.', t.name; end if;
  select * into atm from auction_teams where team_id = p_team;
  select * into ap from auction_players where season_id = p_season and person_id = p_person and team_id is null;
  if not found then raise exception 'This player is not available.'; end if;
  if not auction_can_take(p_season, atm.idx, p_person) then raise exception '% cannot take this player (team shape, pot guard or wallet).', t.name; end if;
  perform auction_sell(p_season, atm.idx, p_person, ap.base_price, 'pick');
  perform auction_pick_next(p_season);
  perform auction_bump(p_season);
end $$;

-- Everything a screen needs, in one call. It advances the clock first.
create or replace function auction_state(p_season uuid) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare a auctions; cnt int[]; nt int; half int; r jsonb;
begin
  perform auction_tick(p_season);
  select * into a from auctions where season_id = p_season;
  if not found then return null; end if;
  cnt := auction_cnt(p_season); nt := cardinality(cnt) / 4;
  half := (select team_size / 2 from seasons where id = p_season);
  select jsonb_build_object(
    'auction', to_jsonb(a),
    'now', clock_timestamp(),
    'lot', case when a.lot_person is not null then (select jsonb_build_object('person_id', p.id, 'name', p.name, 'lichess', p.lichess,
             'rank', ap.rank, 'rating', ap.rating, 'pot', ap.pot, 'base', ap.base_price,
             'next_bid', case when a.lot_price is null then a.lot_base else a.lot_price + case when a.lot_pot in ('A', 'B') then 25000 else 20000 end end)
             from people p join auction_players ap on ap.person_id = p.id and ap.season_id = p_season where p.id = a.lot_person) end,
    'bids', coalesce((select jsonb_agg(jsonb_build_object('team_id', b.team_id, 'amount', b.amount, 'at', b.at, 'by', b.by_name) order by b.id desc)
             from auction_bids b where b.season_id = p_season and b.lot_no = a.lot_no and not b.void), '[]'),
    'teams', (select jsonb_agg(jsonb_build_object(
             'team_id', t.team_id, 'idx', t.idx, 'name', tm.name, 'captain_id', tm.captain_id,
             'captain', (select name from people where id = tm.captain_id),
             'wallet_ab', t.wallet_ab, 'wallet_cd', t.wallet_cd, 'start_ab', t.start_ab, 'start_cd', t.start_cd,
             'cnt', jsonb_build_array(cnt[(t.idx - 1) * 4 + 1], cnt[(t.idx - 1) * 4 + 2], cnt[(t.idx - 1) * 4 + 3], cnt[(t.idx - 1) * 4 + 4]),
             'reserve_ab', safe_reserve(cnt, nt, t.idx, 1, half, auction_bases(p_season, 'A', null), auction_bases(p_season, 'B', null), auction_bases(p_season, 'C', null), auction_bases(p_season, 'D', null)),
             'reserve_cd', safe_reserve(cnt, nt, t.idx, 2, half, auction_bases(p_season, 'A', null), auction_bases(p_season, 'B', null), auction_bases(p_season, 'C', null), auction_bases(p_season, 'D', null)),
             'max_bid', case when a.lot_state = 'bidding' and a.phase <> 'pick' then auction_max_bid(p_season, t.idx, a.lot_person) end,
             'avg_rating', (select round(avg(sp.rating)) from season_players sp where sp.team_id = t.team_id and sp.left_round is null),
             'players', (select jsonb_agg(jsonb_build_object('person_id', sp.person_id, 'name', p.name, 'pot', sp.pot, 'rating', sp.rating,
                          'price', x.price, 'how', coalesce(x.how, 'captain')) order by sp.pot, x.lot_no nulls first)
                        from season_players sp join people p on p.id = sp.person_id
                        left join auction_players x on x.season_id = p_season and x.person_id = sp.person_id
                        where sp.team_id = t.team_id and sp.left_round is null)) order by t.idx)
             from auction_teams t join teams tm on tm.id = t.team_id where t.season_id = p_season),
    'pots', (select jsonb_agg(jsonb_build_object('pot', z.pot, 'left', z.lft,
             'need', (select count(*) from auction_teams x where x.season_id = p_season and cnt[(x.idx - 1) * 4 + z.i] = 0),
             'spare', z.lft - (select count(*) from auction_teams x where x.season_id = p_season and cnt[(x.idx - 1) * 4 + z.i] = 0),
             'bases', auction_bases(p_season, z.pot, null)) order by z.i)
             from (select p.i, substr('ABCD', p.i, 1) as pot,
                          (select count(*)::int from auction_players x where x.season_id = p_season and x.pot = substr('ABCD', p.i, 1) and x.team_id is null) as lft
                   from generate_series(1, 4) p(i)) z),
    'unsold', coalesce((select jsonb_agg(jsonb_build_object('person_id', x.person_id, 'name', p.name, 'pot', x.pot, 'rank', x.rank,
             'rating', x.rating, 'base', x.base_price, 'r1_drawn', x.r1_drawn, 'r2_eligible', x.r2_eligible, 'r2_drawn', x.r2_drawn,
             'takers', case when a.phase = 'pick' then auction_takers(p_season, x.person_id) end) order by x.rank)
             from auction_players x join people p on p.id = x.person_id where x.season_id = p_season and x.team_id is null), '[]')
  ) into r;
  return r;
end $$;

revoke execute on function auction_create_teams(uuid), auction_undo_teams(uuid, text), auction_start(uuid), auction_pause(uuid, boolean),
  auction_undo(uuid, text), auction_bid(uuid, uuid, bigint), auction_pick(uuid, uuid, uuid), require_auction_host(uuid),
  auction_sell(uuid, int, uuid, bigint, text), auction_draw(uuid), auction_close(uuid, text), auction_finish(uuid), auction_pick_next(uuid),
  auction_note(uuid, text, text, int, uuid, uuid, bigint, text), auction_bump(uuid) from public, anon, authenticated;
grant execute on function auction_create_teams(uuid), auction_undo_teams(uuid, text), auction_start(uuid), auction_pause(uuid, boolean),
  auction_undo(uuid, text), auction_bid(uuid, uuid, bigint), auction_pick(uuid, uuid, uuid) to authenticated;
grant execute on function auction_state(uuid), auction_tick(uuid), auction_h(text), auction_max_bid(uuid, int, uuid),
  auction_next_pot(int, int, char, char, int[], int[]) to anon, authenticated;
