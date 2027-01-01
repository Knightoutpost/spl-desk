-- 038: state guards. Safe to run twice.
--   (1) The number of teams and the players per team are fixed while an auction row exists (any status).
--   (2) Clearing an expired closing date keeps the entries closed. Entries cannot reopen while the ratings are frozen.
--   (3) auction_undo_teams locks the auctions row, as auction_reset does.

create or replace function guard_season_shape() returns trigger
language plpgsql set search_path = public as $$
begin
  if old.status <> 'setup' and (new.n_teams is distinct from old.n_teams
      or new.team_size is distinct from old.team_size or new.legs is distinct from old.legs
      or new.league_boards is distinct from old.league_boards) then
    raise exception 'The number of teams, the players per team, the league boards and the league legs are fixed once the season starts.';
  end if;
  if (new.n_teams is distinct from old.n_teams or new.team_size is distinct from old.team_size)
      and exists (select 1 from auctions where season_id = new.id) then
    raise exception 'The number of teams and the players per team are fixed while the auction teams exist. Undo the teams or reset the auction first.';
  end if;
  return new;
end $$;

drop trigger if exists guard_season_shape on seasons;
create trigger guard_season_shape before update of n_teams, team_size, legs, league_boards on seasons for each row execute function guard_season_shape();

create or replace function set_entries(p_season uuid, p_open boolean) returns void
language plpgsql volatile security definer set search_path = public as $$
declare s seasons := require_entry_host(p_season);
begin
  if p_open then
    if s.seed_frozen_at is not null then raise exception 'The ratings are frozen. Unfreeze them first (with a reason).'; end if;
    if exists (select 1 from season_players where season_id = p_season) then
      raise exception 'The teams are set. Entries cannot open again.';
    end if;
    if s.n_teams is null then raise exception 'Set the planned number of teams first.'; end if;
    update seasons
       set entries_open = true,
           entries_closed_at = null,
           entries_close_at = case when entries_close_at is not null and entries_close_at <= now() then null else entries_close_at end
     where id = p_season;
  else
    update seasons set entries_open = false, entries_closed_at = coalesce(entries_closed_at, now()) where id = p_season;
  end if;
end $$;


create or replace function set_entries_deadline(p_season uuid, p_close_at timestamptz, p_open boolean default false) returns void
language plpgsql volatile security definer set search_path = public as $$
declare s seasons := require_seed_host(p_season);
begin
  -- A future closing date on closed entries reopens them: refused while the ratings are frozen.
  if p_close_at is not null and p_close_at > now() and s.seed_frozen_at is not null
      and (coalesce(p_open, false) or entries_effectively_closed(s)) then
    raise exception 'The ratings are frozen. Unfreeze them first (with a reason).';
  end if;
  if p_close_at is not null and p_close_at > now() and (coalesce(p_open, false) or s.entries_closed_at is not null) then
    if s.n_teams is null then raise exception 'Set the planned number of teams first.'; end if;
    update seasons set entries_close_at = p_close_at, entries_open = true, entries_closed_at = null where id = p_season;
  elsif p_close_at is null and s.entries_close_at <= now() then
    -- Clearing an expired closing date keeps the entries closed.
    update seasons set entries_close_at = null, entries_open = false, entries_closed_at = coalesce(entries_closed_at, s.entries_close_at) where id = p_season;
  else
    update seasons set entries_close_at = p_close_at where id = p_season;
  end if;
  perform seed_note(p_season, null, 'deadline',
    case when p_close_at is null then 'Registration closing date cleared.'
         else 'Registration closing date set to ' || to_char(p_close_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') || ' IST.' end);
end $$;


-- Undo the teams before the auction starts (public reason). Seeding opens again.
create or replace function auction_undo_teams(p_season uuid, p_reason text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare s seasons := require_entry_host(p_season); a auctions;
begin
  select * into a from auctions where season_id = p_season for update;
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


revoke execute on function set_entries(uuid, boolean), set_entries_deadline(uuid, timestamptz, boolean), auction_undo_teams(uuid, text) from public, anon, authenticated;
grant execute on function set_entries(uuid, boolean), set_entries_deadline(uuid, timestamptz, boolean), auction_undo_teams(uuid, text) to authenticated;
