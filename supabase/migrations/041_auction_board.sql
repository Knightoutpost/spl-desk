-- 041: public auction board (2026-12-28). Safe to run twice.
-- Written by Aniket Bhoir on the dev server; rebuilt from the dev database on 2027-01-02.
-- Adds the function auction_board(season), read-only, for anon and authenticated: the page board.html calls it.
-- auction_board returns everything the big-screen page needs. It only reads: no clock tick, no lock, no write,
-- so any number of screens can poll it. The server still closes a lot only through auction_tick (auction_state).
-- Differences from auction_state: no reserves and no takers (both heavy), plus all sales and the total spend.
create or replace function auction_board(p_season uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare a auctions; cnt int[]; bidding boolean; r jsonb;
begin
  select * into a from auctions where season_id = p_season;
  if not found then return null; end if;
  cnt := auction_cnt(p_season);
  bidding := coalesce(a.lot_state = 'bidding' and a.phase <> 'pick', false);
  select jsonb_build_object(
    'auction', case when a.status = 'done' then to_jsonb(a) else to_jsonb(a) - 'seed' end,
    'now', clock_timestamp(),
    'season', (select jsonb_build_object('id', s.id, 'name', s.name, 'slug', s.slug, 'team_size', s.team_size, 's_tier_count', s.s_tier_count)
               from seasons s where s.id = p_season),
    'lot', case when a.lot_person is not null then (select jsonb_build_object('person_id', p.id, 'name', p.name, 'lichess', p.lichess,
             'rank', ap.rank, 'rating', ap.rating, 'pot', ap.pot, 'base', ap.base_price,
             'next_bid', case when a.lot_price is null then a.lot_base else a.lot_price + case when a.lot_pot in ('A', 'B') then 25000 else 20000 end end)
             from people p join auction_players ap on ap.person_id = p.id and ap.season_id = p_season where p.id = a.lot_person) end,
    'bids', coalesce((select jsonb_agg(jsonb_build_object('team_id', b.team_id, 'amount', b.amount, 'at', b.at, 'by', b.by_name) order by b.id desc)
             from auction_bids b where b.season_id = p_season and b.lot_no = a.lot_no and not b.void), '[]'),
    'teams', coalesce((select jsonb_agg(jsonb_build_object(
             'team_id', t.team_id, 'idx', t.idx, 'name', tm.name, 'captain_id', tm.captain_id,
             'captain', (select name from people where id = tm.captain_id),
             'wallet_ab', t.wallet_ab, 'wallet_cd', t.wallet_cd, 'start_ab', t.start_ab, 'start_cd', t.start_cd,
             'cnt', jsonb_build_array(cnt[(t.idx - 1) * 4 + 1], cnt[(t.idx - 1) * 4 + 2], cnt[(t.idx - 1) * 4 + 3], cnt[(t.idx - 1) * 4 + 4]),
             'max_bid', case when bidding then auction_max_bid(p_season, t.idx, a.lot_person) end,
             'avg_rating', (select round(avg(sp.rating)) from season_players sp where sp.team_id = t.team_id and sp.left_round is null),
             'players', (select jsonb_agg(jsonb_build_object('person_id', sp.person_id, 'name', p.name, 'pot', sp.pot, 'rating', sp.rating,
                          'price', x.price, 'how', coalesce(x.how, 'captain')) order by sp.pot, x.lot_no nulls first)
                        from season_players sp join people p on p.id = sp.person_id
                        left join auction_players x on x.season_id = p_season and x.person_id = sp.person_id
                        where sp.team_id = t.team_id and sp.left_round is null)) order by t.idx)
             from auction_teams t join teams tm on tm.id = t.team_id where t.season_id = p_season), '[]'),
    'pots', (select jsonb_agg(jsonb_build_object('pot', z.pot, 'left', z.lft, 'need', z.need, 'spare', z.lft - z.need) order by z.i)
             from (select p.i, substr('ABCD', p.i, 1) as pot,
                          (select count(*)::int from auction_players x where x.season_id = p_season and x.pot = substr('ABCD', p.i, 1) and x.team_id is null) as lft,
                          (select count(*)::int from auction_teams x where x.season_id = p_season and cnt[(x.idx - 1) * 4 + p.i] = 0) as need
                   from generate_series(1, 4) p(i)) z),
    'unsold', coalesce((select jsonb_agg(jsonb_build_object('person_id', x.person_id, 'name', p.name, 'pot', x.pot, 'rank', x.rank,
             'rating', x.rating, 'base', x.base_price, 'r1_drawn', x.r1_drawn, 'r2_eligible', x.r2_eligible, 'r2_drawn', x.r2_drawn) order by x.rank)
             from auction_players x join people p on p.id = x.person_id where x.season_id = p_season and x.team_id is null), '[]'),
    'sales', coalesce((select jsonb_agg(jsonb_build_object('person_id', x.person_id, 'name', p.name, 'pot', x.pot, 'rank', x.rank,
             'rating', x.rating, 'base', x.base_price, 'team_id', x.team_id, 'price', x.price, 'how', x.how, 'lot_no', x.lot_no, 'at', x.sold_at) order by x.sold_at, x.lot_no, x.rank)
             from auction_players x join people p on p.id = x.person_id where x.season_id = p_season and x.team_id is not null), '[]'),
    'total_spend', (select coalesce(sum(x.price), 0) from auction_players x where x.season_id = p_season and x.team_id is not null)
  ) into r;
  return r;
end $$;

revoke execute on function auction_board(uuid) from public;
grant execute on function auction_board(uuid) to anon, authenticated;
