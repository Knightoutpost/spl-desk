-- 024: playoff colour balance by board points (PO-6; user decision 17 Dec 2026). Safe to run twice.
-- In a playoff match, the board points of a team's White boards must equal the board points of its Black boards.
-- League colours and league board points stay unchanged.
--   * default_playoff_points(p_size): board k = n - 0.5 (k - 1), with +0.5 on the last board for n = 6 and n = 10
--     (6 players: 6, 5.5, 5, 4.5, 4, 4, sum 29; 10 players: 10..6, 6, sum 78; 4, 8 and 12 unchanged).
--   * seasons.playoff_board_points default updated to '{6,5.5,5,4.5,4,4}'; seasons_playoff_points() trigger updated.
--   * Existing setup seasons without playoff matches still holding the old 6/10 default are updated to the new default.
--   * playoff_points_split_error(p_points): exact subset-sum check over doubled integer values; returns null when an
--     equal White/Black split exists, or an error naming the closest split (e.g. "No equal White/Black split: closest is 14 vs 14.5.").
--   * seasons_playoff_points_lock() refuses any insert or playoff-points change that has no exact White/Black split.

create or replace function default_playoff_points(p_size int) returns numeric[]
language sql immutable set search_path = public as $$
  select array_agg(
    ((p_size - 0.5 * (k - 1)) + case when p_size in (6, 10) and k = p_size then 0.5 else 0 end)::numeric
    order by k
  )
  from generate_series(1, p_size) k;
$$;

alter table seasons alter column playoff_board_points set default '{6,5.5,5,4.5,4,4}';

create or replace function seasons_playoff_points() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    if new.team_size <> 6 and new.playoff_board_points = '{6,5.5,5,4.5,4,4}'::numeric[] then
      new.playoff_board_points := default_playoff_points(new.team_size);
    end if;
    if new.league_boards <> 4 and new.board_points = '{4,3.5,3,2.5}'::numeric[] then
      new.board_points := default_league_points(new.league_boards);
    end if;
  else
    if new.team_size is distinct from old.team_size then
      if new.league_boards is not distinct from old.league_boards and new.league_boards <> 4
         and not (new.team_size >= 8 and new.league_boards = new.team_size - 2) then
        new.league_boards := 4;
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

create or replace function playoff_points_split_error(p_points numeric[]) returns text
language plpgsql immutable set search_path = public as $$
declare
  n int := coalesce(cardinality(p_points), 0);
  w int[];
  v_total int := 0;
  v_bits varbit;
  v_half int;
  v_best int := 0;
  v_low text;
  v_high text;
  i int;
begin
  if n < 2 then
    return 'No equal White/Black split.';
  end if;
  for i in 1..n loop
    if p_points[i] is null or p_points[i] < 0 or p_points[i] > 20 or p_points[i] * 2 <> trunc(p_points[i] * 2) then
      return 'Each playoff board point is from 0 to 20, in steps of 0.5.';
    end if;
    w[i] := round(p_points[i] * 2)::int;
    v_total := v_total + w[i];
  end loop;
  if v_total = 0 then
    return null;
  end if;
  v_bits := set_bit(repeat('0', v_total + 1)::varbit, 0, 1);
  for i in 1..n loop
    if w[i] > 0 then
      v_bits := v_bits | (v_bits >> w[i]);
    end if;
  end loop;
  v_half := v_total / 2;
  if v_total % 2 = 0 and get_bit(v_bits, v_half) = 1 then
    return null;
  end if;
  for i in reverse v_half..0 loop
    if get_bit(v_bits, i) = 1 then
      v_best := i;
      exit;
    end if;
  end loop;
  v_low := case when v_best % 2 = 0 then (v_best / 2)::text else (v_best / 2)::text || '.5' end;
  v_high := case when (v_total - v_best) % 2 = 0 then ((v_total - v_best) / 2)::text else ((v_total - v_best) / 2)::text || '.5' end;
  return 'No equal White/Black split: closest is ' || v_low || ' vs ' || v_high || '.';
end $$;

create or replace function seasons_playoff_points_lock() returns trigger
language plpgsql set search_path = public as $$
declare
  v_err text;
begin
  if exists (select 1 from unnest(new.playoff_board_points) x
             where x is null or x < 0 or x > 20 or x * 2 <> trunc(x * 2)) then
    raise exception 'Each playoff board point is from 0 to 20, in steps of 0.5.';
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
  return new;
end $$;

drop trigger if exists seasons_playoff_points_lock on seasons;
create trigger seasons_playoff_points_lock before insert or update on seasons for each row execute function seasons_playoff_points_lock();

update seasons s
   set playoff_board_points = default_playoff_points(s.team_size)
 where s.status = 'setup'
   and not exists (select 1 from fixtures f where f.season_id = s.id and f.round >= 100)
   and (
     (s.team_size = 6 and s.playoff_board_points = '{6,5.5,5,4.5,4,3.5}'::numeric[])
     or (s.team_size = 10 and s.playoff_board_points = '{10,9.5,9,8.5,8,7.5,7,6.5,6,5.5}'::numeric[])
   );
