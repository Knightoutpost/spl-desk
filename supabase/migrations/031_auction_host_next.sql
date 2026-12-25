-- 031: the host opens each lot (2026-12-25). Safe to run twice.
-- Before: the server drew the next lot 5 s after a lot closed, and auction_start drew lot 1.
-- Now: a closed lot stays on screen until a host selects Next player. auction_start draws no lot.
-- The draw itself does not change: it uses the seed and the close time of the last lot, not the time of the click,
-- so Check draw still recomputes every lot. The pick round still runs by itself.

-- A closed lot waits for the host: no next_at, so auction_tick never draws by itself.
create or replace function auction_close(p_season uuid, p_result text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare a auctions; t timestamptz := clock_timestamp(); nm text;
begin
  select * into a from auctions where season_id = p_season;
  select name into nm from people where id = a.lot_person;
  update auctions set lot_state = 'closed', lot_result = p_result, lot_closed_at = t, lot_ends_at = null,
    next_at = null where season_id = p_season;
  insert into auction_log (season_id, kind, lot_no, phase, pot, person_id, team_id, price, close_ms, detail)
    values (p_season, 'close', a.lot_no, a.phase, a.lot_pot, a.lot_person, case when p_result = 'sold' then a.lot_leader end,
            case when p_result = 'sold' then a.lot_price end, auction_ms(t),
            'Lot ' || a.lot_no || ' closed: ' || nm || case p_result when 'sold' then ' sold.' when 'auto' then ' auto-sold.'
              else case when a.phase = 'r1' then ' no bid; Round 2.' else ' no bid; pick round.' end end);
end $$;

-- Advance the clock: close a lot whose clock ended, or time out a pick. It never draws a lot: a host does (auction_next). Anyone may call it;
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

-- Start: the auction goes live with no lot. The host opens lot 1 with Next player.
create or replace function auction_start(p_season uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare a auctions := require_auction_host(p_season); t timestamptz := clock_timestamp();
begin
  if a.status <> 'ready' then raise exception 'The auction has already started.'; end if;
  perform set_config('spl.auction', '1', true);
  update auctions set status = 'live', started_at = t where season_id = p_season;
  insert into auction_log (season_id, kind, phase, close_ms, detail, by_name)
    values (p_season, 'start', 'r1', auction_ms(t), 'Auction started. Seed hash: ' || a.seed_hash || '.', seed_actor());
  perform auction_bump(p_season);
end $$;

-- Next player: a host opens the next lot (or Round 2, the pick round, or the end).
-- p_after_lot = the lot number on the host's screen. Two hosts who click at once open one lot, not two.
create or replace function auction_next(p_season uuid, p_after_lot int) returns void
language plpgsql volatile security definer set search_path = public as $$
declare a auctions := require_auction_host(p_season);
begin
  perform set_config('spl.auction', '1', true);
  perform auction_tick(p_season);   -- close a lot whose clock has ended
  select * into a from auctions where season_id = p_season;
  if a.status = 'paused' then raise exception 'The auction is paused. Resume it first.'; end if;
  if a.status <> 'live' then raise exception 'The auction is not running.'; end if;
  if a.phase = 'pick' then raise exception 'The pick round runs by itself.'; end if;
  if a.lot_no <> p_after_lot then raise exception 'Lot % is already open. The screen updates now.', a.lot_no; end if;
  if a.lot_state = 'bidding' then raise exception 'Lot % is still open.', a.lot_no; end if;
  insert into auction_log (season_id, kind, lot_no, phase, detail, by_name)
    values (p_season, 'next', a.lot_no, a.phase, case when a.lot_no = 0 then 'Host opens lot 1.' else 'Host opens the lot after lot ' || a.lot_no || '.' end, seed_actor());
  perform auction_draw(p_season);
  perform auction_bump(p_season);
end $$;

-- A live auction that waits on the old 5 s timer now waits for the host.
update auctions set next_at = null where status in ('live', 'paused') and next_at is not null;

revoke execute on function auction_next(uuid, int) from public, anon, authenticated;
grant execute on function auction_next(uuid, int) to authenticated;
