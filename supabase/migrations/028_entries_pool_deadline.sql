-- 028: pre-auction registered-players pool, per-player selection checkboxes, registration closing date & host late registration. Safe to run twice.

alter table seasons add column if not exists entries_close_at timestamptz;
alter table season_entries add column if not exists selected boolean;

create or replace function entries_effectively_closed(p_season seasons) returns boolean
language sql stable set search_path = public as $$
  select p_season.entries_closed_at is not null
      or (p_season.entries_close_at is not null and now() >= p_season.entries_close_at);
$$;

-- Position and status of every active entry. Explicit host selection overrides default 1..t*k cutoff.
create or replace function entry_positions(p_season uuid) returns table (person_id uuid, pos int, status text)
language sql stable security definer set search_path = public as $$
  with s as (select coalesce(x.n_teams, 0) as t, x.team_size as k, x.declined_teams as d,
                    entries_effectively_closed(x) as closed
             from seasons x where x.id = p_season),
       e as (select se.person_id, se.selected,
                    row_number() over (order by se.entered_at, se.person_id)::int as pos
             from season_entries se where se.season_id = p_season and se.withdrawn_at is null),
       n as (select count(*)::int as n from e)
  select e.person_id, e.pos,
         case when e.selected is true then 'in'
              when e.selected is false then 'waiting'
              when e.pos <= s.t * s.k then 'in'
              when not s.closed and e.pos <= (s.t + greatest((n.n - s.t * s.k) / s.k, 0)) * s.k
                   and e.pos > greatest(s.t, coalesce(s.d, 0)) * s.k then 'pending'
              else 'waiting' end
  from e, s, n;
$$;

-- Join, or update one's own volunteer ticks and rules confirmation (position kept). Refused once closed or past closing date.
create or replace function join_season(p_season uuid, p_captain boolean, p_host boolean, p_rules_hash text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons;
  me uuid := my_person_id();
  e season_entries;
begin
  if me is null then raise exception 'Register as a player first.'; end if;
  select * into s from seasons where id = p_season;
  if not found then raise exception 'Season not found.'; end if;
  if s.status <> 'setup' or not s.entries_open or entries_effectively_closed(s) then
    raise exception 'Entries for % are not open.', s.name;
  end if;
  if coalesce(p_captain, false) and coalesce(p_host, false) then
    raise exception 'Volunteer as captain or as host, not both. A host cannot be a captain.';
  end if;
  if coalesce(p_captain, false) and person_hosts(p_season, me) then
    raise exception 'You are a host of this season. A host or organizer cannot be a captain.';
  end if;
  if p_rules_hash is null or p_rules_hash !~ '^[0-9a-f]{8,64}$' then
    raise exception 'Read and accept the rules first.';
  end if;
  select * into e from season_entries where season_id = p_season and person_id = me;
  if not found then
    insert into season_entries (season_id, person_id, captain_volunteer, host_volunteer, rules_hash)
      values (p_season, me, coalesce(p_captain, false), coalesce(p_host, false), p_rules_hash);
  elsif e.withdrawn_at is not null then
    update season_entries set entered_at = now(), withdrawn_at = null, selected = null, captain_pick = null, captain_pick_at = null,
      captain_volunteer = coalesce(p_captain, false), host_volunteer = coalesce(p_host, false), rules_hash = p_rules_hash, rules_at = now()
      where season_id = p_season and person_id = me;
  else
    update season_entries set captain_volunteer = coalesce(p_captain, false), host_volunteer = coalesce(p_host, false),
      rules_hash = p_rules_hash, rules_at = case when rules_hash = p_rules_hash then rules_at else now() end
      where season_id = p_season and person_id = me;
  end if;
end $$;

-- Open or close entries. Reopening clears an expired closing date so self-registration works again.
create or replace function set_entries(p_season uuid, p_open boolean) returns void
language plpgsql volatile security definer set search_path = public as $$
declare s seasons := require_entry_host(p_season);
begin
  if p_open then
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

-- Set the approved team count. Refused once ratings are frozen or teams are set.
create or replace function set_team_count(p_season uuid, p_n int) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_entry_host(p_season);
  n int;
begin
  if p_n is null or p_n < 4 then raise exception 'A season needs at least 4 teams.'; end if;
  if exists (select 1 from season_players where season_id = p_season) then
    raise exception 'The teams are set. The number of teams is fixed.';
  end if;
  if s.seed_frozen_at is not null then
    raise exception 'The ratings are frozen. Unfreeze them first (with a reason).';
  end if;
  select count(*) into n from season_entries where season_id = p_season and withdrawn_at is null;
  if p_n > coalesce(s.n_teams, 0) and p_n * s.team_size > n then
    raise exception '% teams need % players; % have entered.', p_n, p_n * s.team_size, n;
  end if;
  update seasons set n_teams = p_n where id = p_season;
end $$;

-- Freeze (store the offsets) or unfreeze (reason required). Accepts deadline-closed seasons too.
create or replace function seed_freeze(p_season uuid, p_on boolean, p_reason text default null) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  miss text; o jsonb;
begin
  if p_on then
    if s.seed_frozen_at is not null then raise exception 'The ratings are already frozen.'; end if;
    if not entries_effectively_closed(s) then raise exception 'Close the entries first.'; end if;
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

-- Start check (§60). Item 1 reflects manual close or closing date passed.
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

  item := 1; label := 'Entries closed'; ok := entries_effectively_closed(s);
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

-- ---- new host RPCs

create or replace function set_entries_deadline(p_season uuid, p_close_at timestamptz, p_open boolean default false) returns void
language plpgsql volatile security definer set search_path = public as $$
declare s seasons := require_seed_host(p_season);
begin
  if p_close_at is not null and p_close_at > now() and (coalesce(p_open, false) or s.entries_closed_at is not null) then
    if s.n_teams is null then raise exception 'Set the planned number of teams first.'; end if;
    update seasons set entries_close_at = p_close_at, entries_open = true, entries_closed_at = null where id = p_season;
  else
    update seasons set entries_close_at = p_close_at where id = p_season;
  end if;
  perform seed_note(p_season, null, 'deadline',
    case when p_close_at is null then 'Registration closing date cleared.'
         else 'Registration closing date set to ' || to_char(p_close_at at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI') || ' IST.' end);
end $$;

create or replace function set_entry_selected(p_season uuid, p_person uuid, p_selected boolean) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  nm text; st text;
begin
  if s.seed_frozen_at is not null then raise exception 'The ratings are frozen. Unfreeze them first (with a reason).'; end if;
  if not exists (select 1 from season_entries where season_id = p_season and person_id = p_person and withdrawn_at is null) then
    raise exception 'This player has not entered the season.';
  end if;
  update season_entries set selected = p_selected where season_id = p_season and person_id = p_person;
  select ep.status into st from entry_positions(p_season) ep where ep.person_id = p_person;
  if st is distinct from 'in' then
    update season_entries set captain_pick = null, captain_pick_at = null
    where season_id = p_season and person_id = p_person and captain_pick is not null;
  end if;
  select name into nm from people where id = p_person;
  perform seed_note(p_season, p_person, 'select',
    nm || ': ' || case when p_selected is true then 'checked in pool.' when p_selected is false then 'unchecked (waitlist).' else 'reset to default order.' end);
end $$;

create or replace function reset_entry_selection(p_season uuid) returns void
language plpgsql volatile security definer set search_path = public as $$
declare s seasons := require_seed_host(p_season);
begin
  if s.seed_frozen_at is not null then raise exception 'The ratings are frozen. Unfreeze them first (with a reason).'; end if;
  update season_entries set selected = null where season_id = p_season and withdrawn_at is null;
  update season_entries se set captain_pick = null, captain_pick_at = null
  where se.season_id = p_season and se.withdrawn_at is null and se.captain_pick is not null
    and exists (select 1 from entry_positions(p_season) ep where ep.person_id = se.person_id and ep.status <> 'in');
  perform seed_note(p_season, null, 'select', 'Reset player selection to default registration order.');
end $$;

create or replace function host_add_entry(
  p_season uuid,
  p_name text default null,
  p_email text default null,
  p_lichess text default null,
  p_chesscom text default null,
  p_telegram text default null,
  p_captain boolean default false,
  p_host boolean default false,
  p_rules_hash text default null,
  p_person_id uuid default null
) returns uuid
language plpgsql volatile security definer set search_path = public as $$
declare
  s seasons := require_seed_host(p_season);
  pid uuid;
  nm text; em text; li text; cc text; tg text;
  msgs text[];
  e season_entries;
  h text := case when p_rules_hash ~ '^[0-9a-f]{8,64}$' then p_rules_hash else '00000000' end;
begin
  if s.seed_frozen_at is not null then raise exception 'The ratings are frozen. Unfreeze them first (with a reason).'; end if;
  if p_person_id is not null then
    select p.id, p.name into pid, nm from people p where p.id = p_person_id;
    if not found then raise exception 'Player not found.'; end if;
  else
    nm := trim(coalesce(p_name, ''));
    em := lower(trim(coalesce(p_email, '')));
    li := lower(trim(coalesce(p_lichess, '')));
    cc := lower(trim(coalesce(p_chesscom, '')));
    tg := nullif(ltrim(trim(coalesce(p_telegram, '')), '@'), '');
    if nm = '' then raise exception 'Enter the player''s name.'; end if;
    if em !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'Enter a valid email address.'; end if;
    if li !~ '^[a-z0-9_-]{2,30}$' then raise exception 'Enter a valid Lichess ID.'; end if;
    if cc !~ '^[a-z0-9_-]{3,25}$' then raise exception 'Enter a valid Chess.com ID.'; end if;
    if tg is not null and tg !~ '^[A-Za-z0-9_]{3,32}$' then raise exception 'Enter a valid Telegram username, or leave it empty.'; end if;
    msgs := registration_conflicts(em, li, cc);
    if cardinality(msgs) > 0 then raise exception '%', array_to_string(msgs, ' '); end if;
    select person_id into pid from person_contacts where email = em;
    if pid is null then select id into pid from people where lichess = li; end if;
    if pid is null then select id into pid from people where chesscom = cc; end if;
    if pid is null then
      insert into people (name, lichess, chesscom) values (nm, li, cc) returning id into pid;
    else
      update people set name = nm, lichess = li, chesscom = cc where id = pid;
    end if;
    insert into person_contacts (person_id, email, telegram) values (pid, em, tg)
    on conflict (person_id) do update set email = excluded.email, telegram = coalesce(excluded.telegram, person_contacts.telegram);
  end if;
  if coalesce(p_captain, false) and coalesce(p_host, false) then
    raise exception 'Volunteer as captain or as host, not both. A host cannot be a captain.';
  end if;
  if coalesce(p_captain, false) and person_hosts(p_season, pid) then
    raise exception 'A host or organizer cannot be a captain.';
  end if;
  select * into e from season_entries where season_id = p_season and person_id = pid;
  if not found then
    insert into season_entries (season_id, person_id, captain_volunteer, host_volunteer, rules_hash)
      values (p_season, pid, coalesce(p_captain, false), coalesce(p_host, false), h);
  elsif e.withdrawn_at is not null then
    update season_entries set entered_at = now(), withdrawn_at = null, selected = null, captain_pick = null, captain_pick_at = null,
      captain_volunteer = coalesce(p_captain, false), host_volunteer = coalesce(p_host, false), rules_hash = h, rules_at = now()
      where season_id = p_season and person_id = pid;
  else
    raise exception 'This player has already entered this season.';
  end if;
  perform seed_note(p_season, pid, 'add_entry', nm || ' added by host.');
  return pid;
end $$;

create or replace function host_entry_pool(p_season uuid)
returns table (
  pos int, person_id uuid, selected boolean, selected_override boolean, status text,
  name text, email text, telegram text, lichess text, chesscom text, entered_at timestamptz,
  captain_volunteer boolean, host_volunteer boolean, captain_pick text,
  li_rapid int, li_rapid_prov boolean, li_blitz int, li_blitz_prov boolean,
  cc_rapid int, cc_rapid_rd int, cc_blitz int, cc_blitz_rd int, fetched_at timestamptz,
  override int, override_reason text, base_price_override bigint, base_price_override_reason text,
  rating int, source text, provisional boolean, rank int, pot text, s_tier boolean, base_price bigint, is_me boolean
)
language plpgsql stable security definer set search_path = public as $$
begin
  if not is_host(p_season) then
    raise exception 'Only a host of this season can view the full entrant list.';
  end if;
  return query
    with s as (select * from seasons where id = p_season),
    o as (select coalesce(s.seed_offsets, seed_offsets_live(p_season)) as j from s),
    e as (select ep.pos, ep.person_id, (ep.status = 'in') as selected, se.selected as selected_override,
                 ep.status, se.entered_at, se.captain_volunteer, se.host_volunteer, se.captain_pick
          from entry_positions(p_season) ep
          join season_entries se on se.season_id = p_season and se.person_id = ep.person_id),
    r as (select e.*, x.li_rapid, x.li_rapid_prov, x.li_blitz, x.li_blitz_prov,
                 x.cc_rapid, x.cc_rapid_rd, x.cc_blitz, x.cc_blitz_rd, x.fetched_at,
                 x.override, x.override_reason, x.base_price_override, x.base_price_override_reason,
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
    st as (select * from seed_table(p_season))
    select r.pos, r.person_id, r.selected, r.selected_override, r.status,
           p.name, c.email, c.telegram, p.lichess, p.chesscom, r.entered_at,
           r.captain_volunteer, r.host_volunteer, r.captain_pick,
           r.li_rapid, r.li_rapid_prov, r.li_blitz, r.li_blitz_prov,
           r.cc_rapid, r.cc_rapid_rd, r.cc_blitz, r.cc_blitz_rd, r.fetched_at,
           r.override, r.override_reason, r.base_price_override, r.base_price_override_reason,
           r.rating, r.source, r.provisional,
           st.rank, st.pot,
           coalesce(st.pot = 'A' and s.s_tier_count > 0 and st.rank <= s.s_tier_count, false) as s_tier,
           st.base_price,
           (p.id is not distinct from my_person_id()) as is_me
    from r
    cross join s
    join people p on p.id = r.person_id
    left join person_contacts c on c.person_id = r.person_id
    left join st on st.person_id = r.person_id
    order by r.pos;
end $$;

create or replace function host_unentered_people(p_season uuid)
returns table (person_id uuid, name text, lichess text, chesscom text, email text, telegram text)
language plpgsql stable security definer set search_path = public as $$
begin
  if not is_host(p_season) then
    raise exception 'Only a host of this season can view registered players.';
  end if;
  return query
    select p.id, p.name, p.lichess, p.chesscom, c.email, c.telegram
    from people p
    left join person_contacts c on c.person_id = p.id
    where not exists (
      select 1 from season_entries se
      where se.season_id = p_season and se.person_id = p.id and se.withdrawn_at is null
    )
    order by p.name, p.lichess;
end $$;

revoke execute on function set_entries_deadline(uuid, timestamptz, boolean),
  set_entry_selected(uuid, uuid, boolean),
  reset_entry_selection(uuid),
  host_add_entry(uuid, text, text, text, text, text, boolean, boolean, text, uuid),
  host_entry_pool(uuid),
  host_unentered_people(uuid) from public, anon;
grant execute on function set_entries_deadline(uuid, timestamptz, boolean),
  set_entry_selected(uuid, uuid, boolean),
  reset_entry_selection(uuid),
  host_add_entry(uuid, text, text, text, text, text, boolean, boolean, text, uuid),
  host_entry_pool(uuid),
  host_unentered_people(uuid) to authenticated;
