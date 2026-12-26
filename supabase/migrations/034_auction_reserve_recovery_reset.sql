-- 034: auction reserve fix (dearest unsold prices, no bid step in pick round), stuck-auction host recovery,
-- and reset/delete auction for setup seasons (2026-12-26). Safe to run twice.
--
-- 1. Reserve fix:
--    * Before: seed_pot_reserve counted rival teams (not slots) and reserved the (n+j)-th cheapest base price.
--      One rival could buy two cheap players, leaving another team short of the dearest remaining player and
--      permanently deadlocking the auction.
--    * Now: reserve the k dearest unsold base prices in the pot (+ one bid step during bidding; +0 in pick round).
--      safe_reserve_step checks every feasible (nx + a_extra, ny + fr - a_extra) split so 8/10/12-player teams
--      never falsely fail when a pot has fewer than (nx + fr) players left.
--    * Existing 7-arg seed_pot_reserve and 9-arg safe_reserve signatures stay intact (add_step = true).
-- 2. Stuck-auction host recovery:
--    * auction_resolve_stuck(season, team, person, reason): when paused in pick round with no legal pick,
--      a host assigns an unsold player to a shape/pot-legal team at min(base_price, group_wallet), logged publicly,
--      then resumes pick progression or finishes the auction.
-- 3. Reset/delete auction:
--    * auction_reset(season, reason): while season.status = 'setup' and no fixtures/mock rounds exist, a host can
--      delete a ready, live, paused or done auction and its teams/season_players with a public reason (logged in
--      seed_log), returning the season to frozen seeding for a fresh auction.

-- Internal helper: k dearest unsold base prices in pot p_pot (p_bases is sorted ascending), with optional bid step.
-- Returns null when fewer than p_k players remain in the pot.
create or replace function seed_pot_reserve_step(p_pot int, p_k int, p_bases bigint[], p_add_step boolean) returns bigint
language plpgsql immutable set search_path = public as $$
declare
  len int := coalesce(cardinality(p_bases), 0);
  tot bigint := 0;
  step bigint := case when not coalesce(p_add_step, true) then 0 when p_pot <= 2 then 25000 else 20000 end;
begin
  if p_k <= 0 then return 0; end if;
  if len < p_k then return null; end if;
  for j in 1..p_k loop
    tot := tot + p_bases[len - j + 1] + step;
  end loop;
  return tot;
end $$;

-- Keep the original 7-argument signature for callers and tests (adds one bid step).
create or replace function seed_pot_reserve(p_cnt int[], p_teams int, p_team int, p_pot int, p_k int, p_half int, p_bases bigint[]) returns bigint
language sql immutable set search_path = public as $$
  select seed_pot_reserve_step(p_pot, p_k, p_bases, true);
$$;

-- Reserve of one team's wallet in a group across all feasible (ka, kb) slot splits, with optional bid step.
create or replace function safe_reserve_step(p_cnt int[], p_teams int, p_team int, p_grp int, p_half int,
                                             p_a bigint[], p_b bigint[], p_c bigint[], p_d bigint[], p_add_step boolean) returns bigint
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
  best bigint := null;
  rx bigint; ry bigint; cur bigint;
begin
  if op <= 0 then return 0; end if;
  fr := op - nx - ny;
  if fr < 0 then return null; end if;
  for a_extra in 0..fr loop
    rx := seed_pot_reserve_step(x, nx + a_extra, bx, p_add_step);
    ry := seed_pot_reserve_step(x + 1, ny + (fr - a_extra), by_, p_add_step);
    if rx is not null and ry is not null then
      cur := rx + ry;
      if best is null or cur > best then best := cur; end if;
    end if;
  end loop;
  return best;
end $$;

-- Keep the original 9-argument signature (adds one bid step).
create or replace function safe_reserve(p_cnt int[], p_teams int, p_team int, p_grp int, p_half int,
                                        p_a bigint[], p_b bigint[], p_c bigint[], p_d bigint[]) returns bigint
language sql immutable set search_path = public as $$
  select safe_reserve_step(p_cnt, p_teams, p_team, p_grp, p_half, p_a, p_b, p_c, p_d, true);
$$;

-- Max bid: drops the bid step during the pick round (where players sell at base_price with no bidding).
create or replace function auction_max_bid(p_season uuid, p_idx int, p_person uuid) returns bigint
language plpgsql stable security definer set search_path = public as $$
declare
  ap auction_players; atm auction_teams; ph text;
  cnt int[] := auction_cnt(p_season);
  nt int := cardinality(cnt) / 4;
  half int := (select team_size / 2 from seasons where id = p_season);
  pi int; g int; lft int; res bigint; add_step boolean;
begin
  select * into ap from auction_players where season_id = p_season and person_id = p_person;
  select * into atm from auction_teams where season_id = p_season and idx = p_idx;
  if ap.person_id is null or atm.team_id is null or ap.team_id is not null then return null; end if;
  select phase into ph from auctions where season_id = p_season;
  add_step := coalesce(ph <> 'pick', true);
  pi := position(ap.pot in 'ABCD'); g := case when pi <= 2 then 1 else 2 end;
  select count(*) into lft from auction_players where season_id = p_season and pot = ap.pot and team_id is null;
  if not seed_can_take(cnt, nt, p_idx, pi, half, lft) then return null; end if;
  cnt[(p_idx - 1) * 4 + pi] := cnt[(p_idx - 1) * 4 + pi] + 1;
  res := safe_reserve_step(cnt, nt, p_idx, g, half,
    auction_bases(p_season, 'A', p_person), auction_bases(p_season, 'B', p_person),
    auction_bases(p_season, 'C', p_person), auction_bases(p_season, 'D', p_person), add_step);
  if res is null then return null; end if;
  return case when g = 1 then atm.wallet_ab else atm.wallet_cd end - res;
end $$;

-- Attribute 'recover' log entries to the host who performed them.
create or replace function auction_note(p_season uuid, p_kind text, p_detail text, p_lot int default null, p_person uuid default null,
                                        p_team uuid default null, p_price bigint default null, p_reason text default null) returns void
language sql volatile security definer set search_path = public as $$
  insert into auction_log (season_id, kind, lot_no, phase, person_id, team_id, price, detail, reason, by_name)
  select p_season, p_kind, p_lot, a.phase, p_person, p_team, p_price, p_detail, p_reason,
         case when p_kind in ('teams', 'start', 'next', 'pause', 'resume', 'undo', 'teamsundo', 'recover') or (p_kind = 'pick' and p_reason = 'host') then seed_actor() else 'Server' end
  from (select (select phase from auctions where season_id = p_season) as phase) a;
$$;

-- auction_state: show pick-round reserves without bid step so the UI matches pick-round legality.
create or replace function auction_state(p_season uuid) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare a auctions; cnt int[]; nt int; half int; add_step boolean; r jsonb;
begin
  perform auction_tick(p_season);
  select * into a from auctions where season_id = p_season;
  if not found then return null; end if;
  cnt := auction_cnt(p_season); nt := cardinality(cnt) / 4;
  half := (select team_size / 2 from seasons where id = p_season);
  add_step := a.phase <> 'pick';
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
             'reserve_ab', safe_reserve_step(cnt, nt, t.idx, 1, half, auction_bases(p_season, 'A', null), auction_bases(p_season, 'B', null), auction_bases(p_season, 'C', null), auction_bases(p_season, 'D', null), add_step),
             'reserve_cd', safe_reserve_step(cnt, nt, t.idx, 2, half, auction_bases(p_season, 'A', null), auction_bases(p_season, 'B', null), auction_bases(p_season, 'C', null), auction_bases(p_season, 'D', null), add_step),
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

-- Host recovery when an auction is stuck (paused in pick round with no legal pick, unsold players left).
-- Enforces team shape and league pot guard, charges min(base_price, group_wallet), logs publicly, then resumes pick_next.
create or replace function auction_resolve_stuck(p_season uuid, p_team uuid, p_person uuid, p_reason text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  a auctions := require_auction_host(p_season);
  ap auction_players; atm auction_teams; t teams;
  cnt int[]; nt int; half int; pi int; g int; lft int; pay bigint; nm text;
begin
  if length(trim(coalesce(p_reason, ''))) < 5 then
    raise exception 'Give a reason (at least 5 characters). It is shown to everyone.';
  end if;
  if a.status <> 'paused' or a.phase <> 'pick' or a.pick_turn is not null then
    raise exception 'Recovery is only available when the auction is paused and stuck in the pick round.';
  end if;
  select * into t from teams where id = p_team and season_id = p_season;
  if not found then raise exception 'Team not found.'; end if;
  select * into atm from auction_teams where team_id = p_team and season_id = p_season;
  if not found then raise exception 'Team not found in this auction.'; end if;
  select * into ap from auction_players where season_id = p_season and person_id = p_person and team_id is null;
  if not found then raise exception 'This player is not available.'; end if;
  cnt := auction_cnt(p_season); nt := cardinality(cnt) / 4;
  half := (select team_size / 2 from seasons where id = p_season);
  pi := position(ap.pot in 'ABCD'); g := case when pi <= 2 then 1 else 2 end;
  select count(*) into lft from auction_players where season_id = p_season and pot = ap.pot and team_id is null;
  if not seed_can_take(cnt, nt, atm.idx, pi, half, lft) then
    raise exception '% cannot legally take this player (team shape or pot guard).', t.name;
  end if;
  pay := least(ap.base_price, case when g = 1 then atm.wallet_ab else atm.wallet_cd end);
  select name into nm from people where id = p_person;
  perform set_config('spl.auction', '1', true);
  perform auction_note(p_season, 'recover', 'Host recovery: ' || nm || ' (' || ap.pot || ') assigned to ' || auction_team_name(atm.idx) || ' for ' || pay || ' (base ' || ap.base_price || ').',
    null, p_person, atm.team_id, pay, trim(p_reason));
  perform auction_sell(p_season, atm.idx, p_person, pay, 'pick');
  update auctions set status = 'live', paused_at = null where season_id = p_season;
  perform auction_pick_next(p_season);
  perform auction_bump(p_season);
end $$;

-- Delete / reset an auction (ready, live, paused, or done) while the season is in setup and has no fixtures.
-- Clears auction tables, teams, and season_players; logs publicly in seed_log; returns the season to frozen seeding.
create or replace function auction_reset(p_season uuid, p_reason text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_entry_host(p_season);
  a auctions;
begin
  select * into a from auctions where season_id = p_season for update;
  if not found then raise exception 'There is no auction to reset.'; end if;
  if exists (select 1 from fixtures where season_id = p_season) then
    raise exception 'Delete the fixtures and mock rounds first before resetting the auction.';
  end if;
  if length(trim(coalesce(p_reason, ''))) < 5 then
    raise exception 'Give a reason (at least 5 characters). It is shown to everyone.';
  end if;
  perform set_config('spl.auction', '1', true);
  delete from auction_bids where season_id = p_season;
  delete from auction_log where season_id = p_season;
  delete from auctions where season_id = p_season;
  delete from auction_secrets where season_id = p_season;
  delete from auction_players where season_id = p_season;
  delete from teams where season_id = p_season;   -- cascades auction_teams, season_players, team_renames, vice_volunteers
  perform seed_note(p_season, null, 'auction_reset',
    'Auction (' || a.status || ', ' || a.lot_no || ' lots, seed hash ' || left(a.seed_hash, 12) || '…) deleted and reset. Teams cleared; seeding is open again.', trim(p_reason));
end $$;

revoke execute on function auction_resolve_stuck(uuid, uuid, uuid, text), auction_reset(uuid, text) from public, anon, authenticated;
grant execute on function auction_resolve_stuck(uuid, uuid, uuid, text), auction_reset(uuid, text) to authenticated;
grant execute on function seed_pot_reserve_step(int, int, bigint[], boolean),
  safe_reserve_step(int[], int, int, int, int, bigint[], bigint[], bigint[], bigint[], boolean) to anon, authenticated;
