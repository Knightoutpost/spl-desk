-- 037: captain charge = base price × market multiplier (decided 2026-12-29). Safe to run twice.
-- Multiplier of a group = teams × group wallet ÷ base-price total of every player in the group (captains included).
-- The charge is rounded half up to the group's bid step (A/B 25,000, C/D 20,000). No wallet or no base total: the base price.
-- Cap (option 1, decided 2026-12-29): given the team's start reserve, the charge is at most group wallet − reserve,
-- rounded down to the bid step, and never below the base price. The start check then holds.
-- Teams that already exist keep their stored wallets. A season in auction must be reset and its teams created again.
-- Mirrors captainCharge and seedTeams in js/rules.js. The return type of seed_teams is unchanged:
-- charge = season wallet − team wallet of the captain's group.

create or replace function seed_captain_charge(p_season uuid, p_pot text, p_base bigint, p_reserve bigint default null) returns bigint
language plpgsql stable security definer set search_path = public as $$
declare
  s seasons; ab boolean := p_pot in ('A', 'B'); w bigint; tot numeric; n int; step numeric; market bigint;
begin
  select * into s from seasons where id = p_season;
  if not found then return coalesce(p_base, 0); end if;
  w := case when ab then s.wallet_ab else s.wallet_cd end;
  select coalesce(sum(x.base_price), 0) into tot from seed_table(p_season) x where x.pot is not null and (x.pot in ('A', 'B')) = ab;
  n := coalesce(nullif(s.n_teams, 0), (select count(*)::int from seed_table(p_season) x where x.captain_pick = 'yes'));
  if w is null or tot = 0 or n = 0 then return coalesce(p_base, 0); end if;
  step := case when ab then 25000 else 20000 end;
  market := (floor((2 * coalesce(p_base, 0)::numeric * n * w + tot * step) / (2 * tot * step)) * step)::bigint;
  if p_reserve is null then return market; end if;
  return greatest(coalesce(p_base, 0), least(market, (floor((w - p_reserve)::numeric / step) * step)::bigint));
end $$;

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
  charge bigint;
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
    reserve_ab := safe_reserve(cnt, cardinality(cnt) / 4, t, 1, half, ba, bb, bc, bd);
    reserve_cd := safe_reserve(cnt, cardinality(cnt) / 4, t, 2, half, ba, bb, bc, bd);
    charge := seed_captain_charge(p_season, caps.pot, caps.base_price, case when caps.pot in ('A', 'B') then reserve_ab else reserve_cd end);
    wallet_ab := s.wallet_ab - case when caps.pot in ('A', 'B') then charge else 0 end;
    wallet_cd := s.wallet_cd - case when caps.pot in ('C', 'D') then charge else 0 end;
    return next;
  end loop;
end $$;

revoke execute on function seed_captain_charge(uuid, text, bigint, bigint), seed_teams(uuid) from public;
grant execute on function seed_captain_charge(uuid, text, bigint, bigint), seed_teams(uuid) to anon, authenticated;
