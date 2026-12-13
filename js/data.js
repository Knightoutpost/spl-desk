// Data layer. Two stores with the same API:
//   SupabaseStore: the shared league database (production).
//   DemoStore:     sample data in this browser only, used when js/config.js has no Supabase keys.
import { roundRobin, grp, forfeitAt, boardMinLimit, defaultPlayoffPoints, defaultLeaguePoints, leagueBoardOptions, revealed, walk, resultsOpen, MOCK_BASE, PLAYOFF_BASE, mockPairs, tiebreakCandidates, leagueFinished, playoffTied, destinyWindow, entryStatus } from './rules.js';
import * as R from './rules.js';

// Turns database rows of one season into the state shape that rules.js reads.
export function buildState(rows) {
  const s = rows.season;
  const season = {
    id: s.id, name: s.name, slug: s.slug, status: s.status, notes: s.notes || '', rules: s.rules ?? null,
    cfg: { jokers: s.jokers, cdSwaps: s.cd_swaps, subs: s.subs }, latePenalty: Number(s.late_penalty ?? 2), boardMin: Number(s.board_min ?? 1),
    bp: s.board_points.map(Number), bonusPlaces: s.bonus_places.map(Number),
    poFormat: s.playoff_format || 'none', poTeams: Number(s.playoff_teams ?? 0), destinySwaps: Number(s.destiny_swaps ?? 2),
    teamSize: Number(s.team_size ?? 6), legs: Number(s.legs ?? 1), leagueBoards: Number(s.league_boards ?? 4), nTeams: s.n_teams == null ? null : Number(s.n_teams),
    timeControl: s.time_control || '10+5', entriesOpen: !!s.entries_open, entriesClosedAt: s.entries_closed_at || null, declinedTeams: s.declined_teams == null ? null : Number(s.declined_teams),
    // Seeding (migration 016): frozen time, frozen offsets, pot sizes (null = default), price bands, wallets in rupees.
    seedFrozenAt: s.seed_frozen_at || null, seedOffsets: s.seed_offsets || null, potSizes: s.pot_sizes || null, priceBands: s.price_bands || R.DEFAULT_BANDS,
    walletAb: s.wallet_ab == null ? null : Number(s.wallet_ab), walletCd: s.wallet_cd == null ? null : Number(s.wallet_cd),
    pbp: (s.playoff_board_points || defaultPlayoffPoints(Number(s.team_size ?? 6))).map(Number),
  };
  const teams = [...rows.teams].sort((a, b) => a.name.localeCompare(b.name))
    .map(t => ({ id: t.id, name: t.name, captainId: t.captain_id, viceId: t.vice_captain_id || null, players: [] }));
  const tIdx = Object.fromEntries(teams.map((t, i) => [t.id, i]));
  const pm = {};
  rows.players.forEach(sp => {
    const t = tIdx[sp.team_id];
    if (t == null) return;
    const p = { id: sp.person.id, name: sp.person.name, li: sp.person.lichess, pot: sp.pot, rating: sp.rating ?? null,
      left: sp.left_round ?? null, reason: sp.left_reason || null, joined: sp.joined_round ?? null };
    teams[t].players.push(p);
    pm[p.id] = { ...p, t };
  });
  teams.forEach(t => t.players.sort((a, b) => a.pot.localeCompare(b.pot) || a.name.localeCompare(b.name)));
  // League rounds (0 to 99) go to the main state. Mock rounds (round < 0) go to state.mock, indexed from 0
  // (Mock round 1). Playoff stages (round >= 100) go to state.po, indexed from 0. Every lookup below routes
  // a row to its own part by its fixture.
  const part = () => ({ fixtures: [], lineups: {}, submitted: new Set(), late: new Set(), sentAt: {}, savedBy: {}, rounds: [], results: {}, urls: {}, sources: {}, slots: {} });
  const L = part(), M = part(), PO = { ...part(), tiebreaks: {}, destiny: [] }, fx = {};
  const partOf = round => (round < 0 ? [M, MOCK_BASE] : round >= PLAYOFF_BASE ? [PO, PLAYOFF_BASE] : [L, 0]);
  [...rows.fixtures].sort((a, b) => a.round - b.round || a.slot - b.slot).forEach(f => {
    const [P, base] = partOf(f.round), r = f.round - base;
    (P.fixtures[r] ||= [])[f.slot] = { id: f.id, h: tIdx[f.home_team], a: tIdx[f.away_team], col: f.colour, ff: f.forfeit || null };
    fx[f.id] = { r, i: f.slot, P, mock: P === M };
  });
  const at = id => fx[id];
  rows.lineups.forEach(l => {
    const x = at(l.fixture_id);
    if (x) x.P.lineups[tIdx[l.team_id] + '|' + x.r] = { b: [...l.boards], subs: [] };
  });
  // Substitutions happen only after both lineups are published, so their lineup is always visible.
  rows.substitutions.forEach(s => {
    const x = at(s.fixture_id), Lu = x && x.P.lineups[tIdx[s.team_id] + '|' + x.r];
    if (Lu) Lu.subs.push({ b: s.board, out: s.out_person, in: s.in_person });
  });
  // "t|r" for every lineup that is in, including ones hidden from this reader, and for every late one.
  // Each late league lineup costs the team season.latePenalty points. Mock lineups are never late.
  rows.submitted.forEach(s => {
    const x = at(s.fixture_id);
    if (!x) return;
    x.P.submitted.add(tIdx[s.team_id] + '|' + x.r);
    if (s.submitted_at) x.P.sentAt[tIdx[s.team_id] + '|' + x.r] = s.submitted_at;
    // Who last saved the lineup (migration 013): only for readers who may see the lineup.
    if (s.saved_by || s.saved_role) x.P.savedBy[tIdx[s.team_id] + '|' + x.r] = { name: s.saved_by || '', role: s.saved_role || '' };
    if (s.late && x.P === L) x.P.late.add(tIdx[s.team_id] + '|' + x.r);
  });
  [[L, 0], [M, MOCK_BASE], [PO, PLAYOFF_BASE]].forEach(([P, base]) => {
    P.rounds = P.fixtures.map((_, r) => {
      const y = rows.rounds.find(z => z.round === r + base);
      return { day1: y?.day1 || '', day2: y?.day2 || '', closed: !!y?.closed };
    });
  });
  rows.results.forEach(y => {
    const x = at(y.fixture_id);
    if (!x) return;
    const k = x.r + '|' + x.i;
    (x.P.results[k] ||= (x.P === PO ? season.pbp : season.bp).map(() => ''))[y.board] = y.outcome;
    if (y.game_url) (x.P.urls[k] ||= [])[y.board] = y.game_url;
    if (y.source === 'telegram') (x.P.sources[k] ||= [])[y.board] = 'telegram';
  });
  rows.slots.forEach(y => {
    const x = at(y.fixture_id);
    if (!x) return;
    const k = x.r + '|' + x.i + '|' + y.board, sl = (x.P.slots[k] ||= { h: ['', '', ''], a: ['', '', ''] });
    sl[y.side] = [0, 1, 2].map(j => y.times[j] || '');
  });
  const bonus = {};
  rows.bonus.forEach(x => {
    const t = tIdx[x.team_id];
    if (t != null) (bonus[t] ||= ['', ''])[x.battle - 1] = x.place;
  });
  // Playoff tiebreak games and Destiny Swaps.
  (rows.tiebreaks || []).forEach(y => {
    const x = at(y.fixture_id);
    if (x) (PO.tiebreaks[x.r + '|' + x.i] ||= [])[y.game] = { hp: y.home_person || '', ap: y.away_person || '', res: y.outcome || '' };
  });
  (rows.destiny || []).forEach(y => { const x = at(y.fixture_id); if (x) PO.destiny.push({ t: tIdx[y.team_id], r: x.r, i: x.i, a: y.board_a, b: y.board_b }); });
  // Players who left the team, and their replacements (in = null until the host adds one).
  const replacements = (rows.replacements || []).filter(x => tIdx[x.team_id] != null)
    .map(x => ({ t: tIdx[x.team_id], out: x.out_person, in: x.in_person || null, reason: x.reason, from: x.from_round }));
  const shared = { season, teams, pm, tIdx, fx, replacements };
  return { ...shared, ...L, bonus, isMock: false, isPlayoff: false, mock: { ...shared, ...M, bonus: {}, isMock: true },
    po: { ...shared, ...PO, season: { ...season, bp: season.pbp }, bonus: {}, isMock: false, isPlayoff: true } };
}

// Lichess rapid ratings of many players (public API, no key; at most 300 IDs per call).
// Returns { ratings: { lichessId: rating }, missing: [ids not found, closed, or with no rapid rating], prov: [ids whose rating is provisional] }.
// A provisional rating is still stored: it is the best number Lichess has.
export async function fetchLichessRatings(ids, fetchFn = globalThis.fetch) {
  const want = [...new Set(ids.map(x => String(x).toLowerCase()))], ratings = {}, prov = [];
  for (let k = 0; k < want.length; k += 300) {
    const res = await fetchFn('https://lichess.org/api/users', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: want.slice(k, k + 300).join(',') });
    if (!res.ok) throw new Error(`Lichess answered ${res.status}. Try again in a minute.`);
    (await res.json()).forEach(u => {
      const rp = u.perfs?.rapid;
      if (u.disabled || u.tosViolation || !rp?.rating || !rp.games) return;
      ratings[u.id] = Math.round(rp.rating);
      if (rp.prov) prov.push(u.id);
    });
  }
  return { ratings, missing: want.filter(x => !(x in ratings)), prov };
}

// Raw ratings for seeding (migration 016). players = [{ person_id, lichess, chesscom }]. No key needed.
// Lichess: POST /api/users, at most 300 IDs per call; rapid and blitz, with the provisional flag. A perf with 0 games counts as none.
// Chess.com: GET /pub/player/{id}/stats, one ID at a time (no parallel calls); rapid and blitz, with the rating deviation (RD).
// A player that a site does not know, or a failed call, gives null ratings and goes on the missing list.
// Returns { rows: [{ person_id, li_rapid, li_rapid_prov, li_blitz, li_blitz_prov, cc_rapid, cc_rapid_rd, cc_blitz, cc_blitz_rd }], missing: [names] }.
export async function fetchSeedRatings(players, fetchFn = globalThis.fetch) {
  const low = x => String(x || '').trim().toLowerCase();
  const li = {}, ids = [...new Set(players.map(p => low(p.lichess)).filter(Boolean))];
  for (let k = 0; k < ids.length; k += 300) {
    const res = await fetchFn('https://lichess.org/api/users', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: ids.slice(k, k + 300).join(',') });
    if (!res.ok) throw new Error(`Lichess answered ${res.status}. Try again in a minute.`);
    (await res.json()).forEach(u => { if (!u.disabled && !u.tosViolation) li[low(u.id)] = u.perfs || {}; });
  }
  const perf = (pf, k) => (pf?.[k]?.games > 0 && pf[k].rating ? { r: Math.round(pf[k].rating), prov: !!pf[k].prov } : null);
  const cc = {};
  for (const id of [...new Set(players.map(p => low(p.chesscom)).filter(Boolean))]) {
    try {
      const res = await fetchFn(`https://api.chess.com/pub/player/${encodeURIComponent(id)}/stats`);
      if (!res.ok) { cc[id] = null; continue; }
      const j = await res.json(), g = k => (j[k]?.last?.rating ? { r: Math.round(j[k].last.rating), rd: j[k].last.rd == null ? null : Math.round(j[k].last.rd) } : null);
      cc[id] = { rapid: g('chess_rapid'), blitz: g('chess_blitz') };
    } catch { cc[id] = null; }
  }
  const missing = [];
  const rows = players.map(p => {
    const l = li[low(p.lichess)], c = cc[low(p.chesscom)], lr = perf(l, 'rapid'), lb = perf(l, 'blitz');
    if (!lr && !lb && !c?.rapid && !c?.blitz) missing.push(p.lichess || p.chesscom || p.person_id);
    return { person_id: p.person_id, li_rapid: lr?.r ?? null, li_rapid_prov: !!lr?.prov, li_blitz: lb?.r ?? null, li_blitz_prov: !!lb?.prov,
      cc_rapid: c?.rapid?.r ?? null, cc_rapid_rd: c?.rapid?.rd ?? null, cc_blitz: c?.blitz?.r ?? null, cc_blitz_rd: c?.blitz?.rd ?? null };
  });
  return { rows, missing };
}

// ------------------------------------------------------------------ Supabase

export async function supabaseStore(url, key) {
  const { createClient } = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/+esm');
  const sb = createClient(url, key);
  const ok = ({ data, error }) => { if (error) throw new Error(error.message); return data; };
  const inFx = (q, ids) => (ids.length ? q.in('fixture_id', ids) : q.eq('fixture_id', '00000000-0000-0000-0000-000000000000'));

  return {
    demo: false,
    async me() {
      const { data: { session } } = await sb.auth.getSession();
      if (!session) return null;
      const w = ok(await sb.rpc('whoami'));
      return { email: w.email, personId: w.person_id, name: w.name, isAdmin: w.is_admin, allSeasons: w.is_admin, hostSeasons: w.host_seasons || [], captainOf: w.captain_of || [],
        pending: session.user.user_metadata?.lichess ? session.user.user_metadata : null };
    },
    // Messages for IDs already registered with another email. Empty array = free.
    async registrationConflicts(email, lichess, chesscom) {
      return ok(await sb.rpc('registration_conflicts', { p_email: email, p_lichess: lichess, p_chesscom: chesscom })) || [];
    },
    // Checks the IDs, then emails a sign-in link. The IDs travel in the sign-in link and are saved by registerMe().
    async register(r) {
      const c = await this.registrationConflicts(r.email, r.lichess, r.chesscom);
      if (c.length) throw new Error(c.join(' '));
      ok(await sb.auth.signInWithOtp({ email: r.email, options: { emailRedirectTo: location.origin + location.pathname,
        data: { name: r.name, lichess: r.lichess, chesscom: r.chesscom, telegram: r.telegram || '' } } }));
    },
    async registerMe(r) { ok(await sb.rpc('register_me', { p_name: r.name, p_lichess: r.lichess, p_chesscom: r.chesscom, p_telegram: r.telegram || null })); },
    // [{email, permanent, season_id}]. permanent = organizer; organizers cannot be removed in the app.
    async listHosts() { return ok(await sb.from('hosts').select('email,permanent,season_id').order('email')); },
    async addHost(email, seasonId) { ok(await sb.from('hosts').insert({ email: email.trim().toLowerCase(), season_id: seasonId })); },
    async removeHost(email, seasonId) { ok(await sb.from('hosts').delete().eq('email', email).eq('season_id', seasonId)); },
    // A player leaves the team from round `from` (as stored); with lichess given, the replacement joins with the same pot.
    async replacePlayer(seasonId, out, reason, from, r) {
      return ok(await sb.rpc('replace_player', { p_season: seasonId, p_out: out, p_reason: reason, p_from: from,
        p_name: r?.name || null, p_lichess: r?.lichess || null, p_email: r?.email || null }));
    },
    async signIn(email) {
      ok(await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: location.origin + location.pathname } }));
    },
    async signOut() { await sb.auth.signOut(); },
    onAuth(cb) { sb.auth.onAuthStateChange((ev) => { if (ev === 'SIGNED_IN' || ev === 'SIGNED_OUT') cb(); }); },
    async listSeasons() {
      return ok(await sb.from('seasons').select('*').order('created_at', { ascending: false }));
    },
    async loadSeason(id) {
      const season = ok(await sb.from('seasons').select('*').eq('id', id).single());
      const [teams, players, fixtures, bonus, rounds, replacements] = await Promise.all([
        sb.from('teams').select('*').eq('season_id', id).then(ok),
        sb.from('season_players').select('team_id,pot,left_round,left_reason,joined_round,rating,rating_at,person:people(id,name,lichess)').eq('season_id', id).then(ok),
        sb.from('fixtures').select('*').eq('season_id', id).then(ok),
        sb.from('bonus').select('*').eq('season_id', id).then(ok),
        sb.from('rounds').select('*').eq('season_id', id).then(ok),
        sb.from('replacements').select('*').eq('season_id', id).order('id').then(ok),
      ]);
      const ids = fixtures.map(f => f.id);
      const [submitted, lineups, substitutions, results, slots, tiebreaks, destiny] = await Promise.all([
        sb.rpc('submitted_lineups', { p_season: id }).then(ok),
        inFx(sb.from('lineups').select('*'), ids).then(ok),
        inFx(sb.from('substitutions').select('*'), ids).order('id').then(ok),
        inFx(sb.from('results').select('*'), ids).then(ok),
        inFx(sb.from('slots').select('*'), ids).then(ok),
        inFx(sb.from('tiebreaks').select('*'), ids).then(ok),
        inFx(sb.from('destiny_swaps').select('*'), ids).order('id').then(ok),
      ]);
      return buildState({ season, teams, players, fixtures, rounds, submitted, lineups, substitutions, results, slots, bonus, tiebreaks, destiny, replacements });
    },
    async submitLineup(fixture, team, boards) { ok(await sb.rpc('submit_lineup', { p_fixture: fixture, p_team: team, p_boards: boards })); },
    async substitute(fixture, team, board, inId) { ok(await sb.rpc('make_substitution', { p_fixture: fixture, p_team: team, p_board: board, p_in: inId })); },
    async setSlots(fixture, team, board, times) { ok(await sb.rpc('set_slots', { p_fixture: fixture, p_team: team, p_board: board, p_times: times })); },
    async reportResult(fixture, board, outcome, url) { ok(await sb.rpc('report_result', { p_fixture: fixture, p_board: board, p_outcome: outcome, p_url: url || null })); },
    async destinySwap(fixture, team, a, b) { ok(await sb.rpc('destiny_swap', { p_fixture: fixture, p_team: team, p_a: a, p_b: b })); },
    async setTiebreakPlayer(fixture, team, game, person) { ok(await sb.rpc('set_tiebreak_player', { p_fixture: fixture, p_team: team, p_game: game, p_person: person })); },
    async reportTiebreak(fixture, game, outcome) { ok(await sb.rpc('report_tiebreak', { p_fixture: fixture, p_game: game, p_outcome: outcome })); },
    // Host operations
    async createSeason(row) { return ok(await sb.from('seasons').insert(row).select().single()); },
    async updateSeason(id, patch) { ok(await sb.from('seasons').update(patch).eq('id', id)); },
    async startSeason(id) { ok(await sb.rpc('start_season', { p_season: id })); },
    async updateRound(seasonId, round, patch) { ok(await sb.from('rounds').update(patch).eq('season_id', seasonId).eq('round', round)); },
    async deleteSeason(id) { ok(await sb.from('seasons').delete().eq('id', id)); },
    async importRoster(seasonId, rows) { ok(await sb.rpc('import_roster', { p_season: seasonId, p_rows: rows })); },
    async createFixtures(rows, rounds) { ok(await sb.from('rounds').insert(rounds)); ok(await sb.from('fixtures').insert(rows)); },
    // League fixtures only. Mock rounds (round < 0) and playoff stages (round >= 100) stay.
    async deleteFixtures(seasonId) {
      ok(await sb.from('fixtures').delete().eq('season_id', seasonId).gte('round', 0).lt('round', PLAYOFF_BASE));
      ok(await sb.from('rounds').delete().eq('season_id', seasonId).gte('round', 0).lt('round', PLAYOFF_BASE));
    },
    // Adds one playoff match (and its stage round, if new). Host only; the database checks the league is finished.
    async addPlayoffMatch(seasonId, stage, slot, home, away) {
      ok(await sb.rpc('add_playoff_match', { p_season: seasonId, p_stage: stage, p_slot: slot, p_home: home, p_away: away }));
    },
    // Deletes one round (a mock round) with its fixtures, lineups, slots and results.
    async deleteRound(seasonId, round) {
      ok(await sb.from('fixtures').delete().eq('season_id', seasonId).eq('round', round));
      ok(await sb.from('rounds').delete().eq('season_id', seasonId).eq('round', round));
    },
    async updateFixture(id, patch) { ok(await sb.from('fixtures').update(patch).eq('id', id)); },
    async setLate(fixture, team, late) { ok(await sb.from('lineups').update({ late }).eq('fixture_id', fixture).eq('team_id', team)); },
    async setCaptain(teamId, personId) { ok(await sb.from('teams').update({ captain_id: personId || null }).eq('id', teamId)); },
    // Captain and vice-captain in one write, so a swap of the two passes the "two different players" check.
    // Lichess rapid ratings by Lichess ID (migration 013). Returns the number of players changed.
    async setRatings(seasonId, ratings) { return ok(await sb.rpc('set_ratings', { p_season: seasonId, p_ratings: ratings })); },
    async setCaptains(teamId, captain, vice) { ok(await sb.from('teams').update({ captain_id: captain || null, vice_captain_id: vice || null }).eq('id', teamId)); },
    async setBonus(seasonId, teamId, battle, place) {
      if (!place) ok(await sb.from('bonus').delete().eq('team_id', teamId).eq('battle', battle));
      else ok(await sb.from('bonus').upsert({ season_id: seasonId, team_id: teamId, battle, place }));
    },
    // Season entries (migration 014). entryList works without sign-in.
    async entryList(seasonId) { return ok(await sb.rpc('entry_list', { p_season: seasonId })) || []; },
    async myEntry(seasonId) { return (ok(await sb.rpc('my_entry', { p_season: seasonId })) || [])[0] || null; },
    async joinSeason(seasonId, captain, host, hash) { ok(await sb.rpc('join_season', { p_season: seasonId, p_captain: !!captain, p_host: !!host, p_rules_hash: hash })); },
    async leaveSeason(seasonId) { ok(await sb.rpc('leave_season', { p_season: seasonId })); },
    async setEntries(seasonId, open) { ok(await sb.rpc('set_entries', { p_season: seasonId, p_open: !!open })); },
    async setTeamCount(seasonId, n) { ok(await sb.rpc('set_team_count', { p_season: seasonId, p_n: n })); },
    async declineTeam(seasonId) { ok(await sb.rpc('decline_team', { p_season: seasonId })); },
    async entryExport(seasonId) { return ok(await sb.rpc('entry_export', { p_season: seasonId })) || []; },
    // Seeding (migration 016, auction phase 2). Reads work without sign-in; the host actions are logged in seed_log.
    async seedTable(sid) { return ok(await sb.rpc('seed_table', { p_season: sid })) || []; },
    async seedTeams(sid) { return ok(await sb.rpc('seed_teams', { p_season: sid })) || []; },
    async seedCheck(sid) { return ok(await sb.rpc('seed_start_check', { p_season: sid })) || []; },
    async seedOffsets(sid) { return ok(await sb.rpc('seed_offsets_live', { p_season: sid })) || null; },
    async seedLog(sid) { return ok(await sb.from('seed_log').select('*').eq('season_id', sid).order('id', { ascending: false })) || []; },
    async seedSaveRatings(sid, rows) { return ok(await sb.rpc('seed_save_ratings', { p_season: sid, p_rows: rows })); },
    async seedOverride(sid, personId, rating, reason) { ok(await sb.rpc('seed_override', { p_season: sid, p_person: personId, p_rating: rating, p_reason: reason })); },
    async seedFreeze(sid, on, reason) { ok(await sb.rpc('seed_freeze', { p_season: sid, p_on: !!on, p_reason: reason || null })); },
    async seedSettings(sid, pots, bands, walletAb, walletCd) { ok(await sb.rpc('seed_settings', { p_season: sid, p_pots: pots, p_bands: bands, p_wallet_ab: walletAb, p_wallet_cd: walletCd })); },
    async seedPickCaptain(sid, personId, pick) { ok(await sb.rpc('seed_pick_captain', { p_season: sid, p_person: personId, p_pick: !!pick })); },
    async seedAnswerCaptain(sid, accept) { ok(await sb.rpc('seed_answer_captain', { p_season: sid, p_accept: !!accept })); },
    async contacts(seasonId) {
      const ps = ok(await sb.from('season_players').select('person_id').eq('season_id', seasonId)).map(x => x.person_id);
      if (!ps.length) return {};
      const rows = ok(await sb.from('person_contacts').select('*').in('person_id', ps));
      return Object.fromEntries(rows.map(r => [r.person_id, r.email || '']));
    },
  };
}

// ------------------------------------------------------------------ Demo (browser only)

const KEY = 'spl-desk-demo-v12';
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Math.random().toString(36).slice(2));
const NAMES = ['Aarav', 'Vihaan', 'Ishaan', 'Kabir', 'Rohan', 'Arjun', 'Meera', 'Ananya', 'Diya', 'Kavya', 'Nikhil', 'Pranav',
  'Sneha', 'Tanvi', 'Rahul', 'Siddharth', 'Neha', 'Pooja', 'Varun', 'Aditi', 'Karan', 'Riya', 'Manav', 'Isha', 'Dev', 'Nisha',
  'Omkar', 'Priya', 'Harsh', 'Sanya', 'Yash', 'Tara', 'Gaurav', 'Lavanya', 'Akash', 'Mira', 'Rishi', 'Shreya', 'Kunal', 'Asha',
  'Vikram', 'Zoya', 'Abhay', 'Bhavna', 'Chetan', 'Divya', 'Farhan', 'Gayatri'];
const TEAMS_1 = ['Fianchetto Five', 'Rook Lift', 'Zugzwang Club', 'Sicilian Storm', 'Gambit Guild', 'Endgame Edge', 'Pawn Storm', 'Castle Crew'];
const TEAMS_2 = ['Knight Riders', 'Bishop Pair', 'Open File', 'Queen Side', 'Back Rank', 'Passed Pawns', 'Smothered Mates', 'Tempo Kings'];

function rng(seed) { return () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }; }

// Sample raw ratings of demo entrant n (1 = strongest) for the seeding screens. Not real players.
// Most have a firm Lichess rapid rating; some have a provisional one with a Chess.com rapid rating; a few have blitz only; one has nothing.
function sampleSeed(season_id, person_id, n, g) {
  const base = 2150 - n * 17 + Math.round((g() - 0.5) * 120), j = k => Math.round((g() - 0.5) * k);
  const x = { season_id, person_id, li_rapid: base, li_rapid_prov: false, li_blitz: null, li_blitz_prov: false, cc_rapid: null, cc_rapid_rd: null, cc_blitz: null, cc_blitz_rd: null,
    fetched_at: new Date().toISOString(), override: null, override_reason: null, override_at: null };
  if (g() < 0.7) { x.cc_rapid = base - 250 + j(60); x.cc_rapid_rd = 45 + Math.round(g() * 40); }
  if (g() < 0.6) { x.li_blitz = base - 200 + j(80); }
  if (g() < 0.4) { x.cc_blitz = base - 400 + j(100); x.cc_blitz_rd = 40 + Math.round(g() * 50); }
  if ([5, 11, 17, 23, 29, 35, 41, 44, 47, 50].includes(n)) {            // provisional Lichess rapid; Chess.com rapid is firm
    x.li_rapid_prov = true; x.cc_rapid = base - 250 + j(60); x.cc_rapid_rd = 60 + Math.round(g() * 30);
  }
  if (n === 14) { x.li_rapid_prov = true; x.cc_rapid = base - 250; x.cc_rapid_rd = 140; x.li_blitz = base - 200; }   // everything else is weak: blitz decides
  if (n === 26) Object.assign(x, { li_rapid_prov: true, cc_rapid: null, cc_rapid_rd: null, li_blitz: null, cc_blitz: null, cc_blitz_rd: null });   // only a provisional rating: shown as provisional
  if ([8, 19, 33, 46].includes(n)) {                                    // blitz only
    x.li_rapid = null; x.cc_rapid = null; x.cc_rapid_rd = null; x.li_blitz = base - 200 + j(80); x.cc_blitz = n === 19 ? null : base - 400 + j(100); x.cc_blitz_rd = n === 19 ? null : 60;
  }
  if (n === 42) Object.assign(x, { li_rapid: null, li_rapid_prov: false, li_blitz: null, cc_rapid: null, cc_rapid_rd: null, cc_blitz: null, cc_blitz_rd: null });   // nothing: needs an override
  return x;
}

function demoSeed() {
  const db = { hosts: [{ email: 'host@example.com', permanent: true, season_id: null }, { email: 'league@example.com', permanent: true, season_id: null }], people: [], contacts: [], seasons: [], teams: [], season_players: [], rounds: [], fixtures: [], lineups: [],
    substitutions: [], slots: [], results: [], bonus: [], tiebreaks: [], destiny_swaps: [], entries: [], season_seeds: [], seed_log: [] };
  NAMES.forEach((n, k) => {
    const id = uid();
    db.people.push({ id, name: n, lichess: n.toLowerCase() + (10 + k) });
    db.contacts.push({ person_id: id, email: n.toLowerCase() + '@example.com', telegram: n.toLowerCase() + '_spl' });
  });
  // Rounds are played on a Saturday and Sunday, one week apart.
  const iso = x => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
  const day = (start, r, d) => { const x = new Date(start + 'T12:00:00'); x.setDate(x.getDate() + 7 * r + d); return iso(x); };
  const mk = (name, slug, status, teamNames, seed, playedRounds, lineupRounds, start) => {
    const g = rng(seed), season = { id: uid(), name, slug, status, jokers: 1, cd_swaps: 1, subs: 2, late_penalty: 2,
      board_points: [4, 3.5, 3, 2.5], bonus_places: [4, 4, 2, 2, 1, 1, 0, 0], notes: '', created_at: new Date(2025 + db.seasons.length, 0, 1).toISOString(),
      playoff_format: 'page', playoff_teams: 4, destiny_swaps: 2, playoff_board_points: [4, 3.5, 3, 2.5, 2, 2], n_teams: null, team_size: 6, legs: 1, league_boards: 4 };
    db.seasons.push(season);
    const teams = teamNames.map(n => ({ id: uid(), season_id: season.id, name: n, captain_id: null }));
    db.teams.push(...teams);
    const order = [...db.people].sort(() => g() - 0.5);
    // 24 A/B players then 24 C/D players, snake-drafted.
    order.forEach((p, k) => {
      const half = k < 24 ? 0 : 1, pos = k % 24, rd = Math.floor(pos / 8), slot = pos % 8;
      const t = teams[rd % 2 ? 7 - slot : slot];
      db.season_players.push({ season_id: season.id, person_id: p.id, team_id: t.id, pot: (half ? 'CD' : 'AB')[rd === 2 ? 1 : 0],
        rating: (half ? 1300 : 1650) + ((k * 137 + seed * 31) % 400) });   // demo Lichess rapid ratings (hot form)
    });
    teams.forEach(t => { t.captain_id = db.season_players.find(sp => sp.team_id === t.id).person_id; });
    const rr = roundRobin(8);
    rr.forEach((_, r) => db.rounds.push({ season_id: season.id, round: r, day1: day(start, r, 0), day2: day(start, r, 1), closed: r < playedRounds }));
    rr.forEach((m, r) => m.forEach((f, i) => db.fixtures.push({ id: uid(), season_id: season.id, round: r, slot: i,
      home_team: teams[f.h].id, away_team: teams[f.a].id, colour: g() < 0.5 ? 1 : 2 })));
    for (let r = 0; r < lineupRounds; r++) teams.forEach(t => {
      const sp = db.season_players.filter(x => x.team_id === t.id);
      const ab = sp.filter(x => 'AB'.includes(x.pot)).map(x => x.person_id), cd = sp.filter(x => 'CD'.includes(x.pot)).map(x => x.person_id);
      const b = [ab[r % 3], cd[r % 3], ab[(r + 1) % 3], cd[(r + 1) % 3]];
      for (let k = 0; k < r; k++) b.push(b.shift());
      const f = db.fixtures.find(x => x.season_id === season.id && x.round === r && (x.home_team === t.id || x.away_team === t.id));
      db.lineups.push({ fixture_id: f.id, team_id: t.id, boards: b, late: false });
    });
    db.fixtures.filter(f => f.season_id === season.id && f.round < playedRounds).forEach(f => {
      for (let b = 0; b < 4; b++) { const x = g(); db.results.push({ fixture_id: f.id, board: b, outcome: x < 0.42 ? 'H' : x < 0.58 ? 'D' : 'A', game_url: null, source: b === 1 ? 'telegram' : 'app' }); }
    });
    return { season, teams };
  };
  const s1 = mk('Season 1', 'season-1', 'completed', TEAMS_1, 11, 7, 7, '2025-06-07');
  s1.teams.forEach((t, i) => db.bonus.push({ season_id: s1.season.id, team_id: t.id, battle: 1, place: i + 1 }));
  // Season 2 dates follow today's date: Round 3 starts in 2 days, so its lineups are revealed at 23:30 tomorrow.
  const start = new Date(); start.setDate(start.getDate() - 12);
  const s2 = mk('Season 2', 'season-2', 'active', TEAMS_2, 42, 2, 3, iso(start));
  // One late lineup in Season 2 Round 1, to show the penalty.
  const f0 = db.fixtures.find(f => f.season_id === s2.season.id && f.round === 0);
  db.lineups.find(l => l.fixture_id === f0.id && l.team_id === f0.home_team).late = true;
  // Season 3 is upcoming and plays its 2 mock rounds: Mock round 1 today and tomorrow, Mock round 2 next week.
  const s3 = mk('Season 3', 'season-3', 'setup', TEAMS_1, 7, 0, 0, iso(new Date(Date.now() + 21 * 864e5)));
  const g = rng(3), today = iso(new Date());
  [0, 1].forEach(m => {
    db.rounds.push({ season_id: s3.season.id, round: m + MOCK_BASE, day1: day(today, m, 0), day2: day(today, m, 1), closed: false });
    mockPairs(8, g).forEach((f, i) => db.fixtures.push({ id: uid(), season_id: s3.season.id, round: m + MOCK_BASE, slot: i,
      home_team: s3.teams[f.h].id, away_team: s3.teams[f.a].id, colour: i % 2 ? 2 : 1 }));
  });
  // Mock round 1: three matches with both lineups (one team fields only 3 players), one team takes no part.
  db.fixtures.filter(f => f.season_id === s3.season.id && f.round === MOCK_BASE).forEach((f, i) => {
    [f.home_team, f.away_team].forEach((t, side) => {
      if (i === 3 && side === 1) return;
      const ps = db.season_players.filter(x => x.team_id === t).map(x => x.person_id);
      db.lineups.push({ fixture_id: f.id, team_id: t, boards: i === 2 && side === 0 ? [ps[0], ps[3], ps[1], null] : [ps[0], ps[3], ps[1], ps[4]], late: false });
    });
    if (i === 0) db.results.push({ fixture_id: f.id, board: 0, outcome: 'H', game_url: null, source: 'app' }, { fixture_id: f.id, board: 2, outcome: 'D', game_url: null, source: 'telegram' });
  });
  // Season 4 is upcoming with entries open: 8 teams planned, 6 players per team, 56 entrants.
  // 48 are in, 6 are pending (one more team is on offer), 2 are waiting. Demo Players 1, 49 and 55 can be played in "Demo: act as".
  // Their rules hash is a placeholder, so they see "The rules changed" until they accept the rules again.
  const s4 = { id: uid(), name: 'Season 4', slug: 'season-4', status: 'setup', jokers: 1, cd_swaps: 1, subs: 2, late_penalty: 2,
    board_points: [4, 3.5, 3, 2.5], bonus_places: [4, 4, 2, 2, 1, 1, 0, 0], notes: '', created_at: new Date(2025 + db.seasons.length, 0, 1).toISOString(),
    playoff_format: 'page', playoff_teams: 4, destiny_swaps: 2, playoff_board_points: [4, 3.5, 3, 2.5, 2, 2], n_teams: 8, team_size: 6, legs: 1, league_boards: 4,
    entries_open: true, entries_closed_at: null, declined_teams: null, time_control: '15+10',
    seed_frozen_at: null, seed_offsets: null, pot_sizes: null, price_bands: R.DEFAULT_BANDS.map(b => [...b]), wallet_ab: null, wallet_cd: null };
  db.seasons.push(s4);
  const t0 = Date.now() - 60 * 3600e3, g4 = rng(2026);
  for (let n = 1; n <= 56; n++) {
    const id = uid();
    db.people.push({ id, name: 'Demo Player ' + n, lichess: 'demoplayer' + n, chesscom: 'demoplayer' + n, sample: true, actor: [1, 49, 55].includes(n) });
    db.contacts.push({ person_id: id, email: `demo${n}@example.com`, telegram: 'demo' + n });
    db.entries.push({ season_id: s4.id, person_id: id, entered_at: new Date(t0 + n * 3600e3).toISOString(), captain_volunteer: n % 7 === 0, host_volunteer: n === 20,
      rules_hash: '00000000', rules_at: new Date(t0 + n * 3600e3).toISOString(), withdrawn_at: null,
      captain_pick: n === 1 ? 'asked' : null, captain_pick_at: n === 1 ? new Date(t0 + 57 * 3600e3).toISOString() : null });
    db.season_seeds.push(sampleSeed(s4.id, id, n, g4));
  }
  return db;
}

export function demoStore() {
  let db;
  try { db = JSON.parse(localStorage.getItem(KEY)); } catch { db = null; }
  if (!db || !db.seasons) db = demoSeed();
  db.tiebreaks ||= []; db.destiny_swaps ||= []; db.replacements ||= []; db.entries ||= []; db.season_seeds ||= []; db.seed_log ||= [];
  db.hosts.forEach(h => { if (h.season_id === undefined) { h.season_id = null; h.permanent = true; } });
  let actAs = 'admin';
  try { actAs = localStorage.getItem(KEY + '-as') || 'admin'; } catch { /* private mode */ }
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(db)); localStorage.setItem(KEY + '-as', actAs); } catch { /* ignore */ } };
  save();
  const fail = m => { throw new Error(m); };
  // 'host:<person id>' = an organizer who also plays on a team (playing host, migration 012).
  const isAdmin = () => actAs === 'admin' || actAs.startsWith('host:');
  const meId = () => (actAs.startsWith('host:') ? actAs.slice(5) : actAs !== 'admin' && actAs !== 'guest' ? actAs : null);
  const isMember = t => db.season_players.some(x => x.team_id === t && x.person_id === meId());
  // Captain of the team and a player on it, as is_captain() in the database.
  const isCaptain = t => !!meId() && isMember(t) && db.teams.some(x => x.id === t && (x.captain_id === meId() || x.vice_captain_id === meId()));
  const roundOf = f => db.rounds.find(x => x.season_id === f.season_id && x.round === f.round);
  const isRevealed = f => revealed({ rounds: { [f.round]: { day1: roundOf(f)?.day1 } } }, f.round);
  const roundFx = f => db.fixtures.filter(x => x.season_id === f.season_id && x.round === f.round);
  // Same rules as my_team_submitted() and round_lineups_complete() in the database.
  const myTeamSubmitted = f => roundFx(f).some(x => db.lineups.some(l => l.fixture_id === x.id && isMember(l.team_id)));
  const roundComplete = f => !!roundOf(f)?.closed || seasonOf(f).status === 'completed'
    || db.lineups.filter(l => roundFx(f).some(x => x.id === l.fixture_id)).length === 2 * roundFx(f).length;
  // Same as plays_fixture() and host_of_fixture() in the database: no host rights in a match of one's own team.
  const playsFx = fid => { const f = fixture(fid); return !!meId() && (isMember(f.home_team) || isMember(f.away_team)); };
  const hostOf = fid => isAdmin() && !playsFx(fid);
  const visible = (fid, team) => { const f = fixture(fid);
    return hostOf(fid) || isMember(team) || isCaptain(team)
      || (isRevealed(f) && (roundComplete(f) || (myTeamSubmitted(f) && nLineups(fid) === 2))); };
  // Joker and 3 C/D sequence over the whole season, as lineup_sequence_error() in the database.
  const seqErr = (sid, team) => {
    const fixtures = db.fixtures.filter(f => f.season_id === sid), ids = new Set(fixtures.map(f => f.id));
    const S = buildState({ season: db.seasons.find(s => s.id === sid), fixtures, rounds: db.rounds.filter(r => r.season_id === sid),
      teams: db.teams.filter(t => t.season_id === sid), submitted: [], substitutions: [], results: [], slots: [], bonus: [],
      players: db.season_players.filter(x => x.season_id === sid).map(x => ({ ...x, person: db.people.find(p => p.id === x.person_id) })),
      lineups: db.lineups.filter(l => ids.has(l.fixture_id)) });
    const w = walk(S, S.tIdx[team]), k = w.errs.findIndex(Boolean);
    return k < 0 ? null : `Round ${k + 1}: ${w.errs[k]}`;
  };
  const fixture = id => db.fixtures.find(f => f.id === id) || fail('Match not found.');
  const seasonOf = f => db.seasons.find(s => s.id === f.season_id);
  const nLineups = id => db.lineups.filter(l => l.fixture_id === id).length;
  // Who last saved a lineup, as submitted_lineups() in the database (migration 013).
  const savedBy = l => {
    if (!visible(l.fixture_id, l.team_id) || !l.submitted_by) return { saved_by: null, saved_role: null };
    const t = db.teams.find(x => x.id === l.team_id), p = db.people.find(x => x.id === l.submitted_by);
    const role = l.submitted_by === t?.captain_id ? 'C' : l.submitted_by === t?.vice_captain_id ? 'VC' : l.by_host ? 'host' : null;
    return { saved_by: p?.name || null, saved_role: role };
  };
    // Same locks as the database trigger: only hosts change a completed season or a closed round.
  const guard = f => {
    if (hostOf(f.id)) return;
    if (seasonOf(f).status === 'completed') fail('This season is completed. Only a host can change it.');
    if (db.rounds.some(x => x.season_id === f.season_id && x.round === f.round && x.closed)) fail(`Round ${f.round + 1} is completed. Only a host can change it.`);
    // Mock rounds also run while the season is upcoming, as season_open_for() in the database.
    if (!(seasonOf(f).status === 'active' || (f.round < 0 && seasonOf(f).status === 'setup'))) fail('The season is not being played.');
  };
  const needAdmin = () => !isAdmin() && fail('Only hosts can do this.');
  const playsIn = (sid, team, pid, round) => db.season_players.some(x => x.season_id === sid && x.team_id === team && x.person_id === pid
    && (x.left_round == null || round < x.left_round) && (x.joined_round == null || round >= x.joined_round));
  const potOf = (sid, pid) => db.season_players.find(x => x.season_id === sid && x.person_id === pid)?.pot;
  const isPO = f => f.round >= PLAYOFF_BASE;
  // Season shape rules (migrations 008 and 009): teams 4-30 (odd or even, or unset), team size 4-12 and even, legs 1 or 2,
  // league boards 4 or team size - 2 (from 8 players), one league board point per league board,
  // one playoff board point per player.
  const shapeCheck = s => {
    const { n_teams: n, team_size: size = 6, legs = 1, league_boards: lb = 4 } = s;
    if (n != null && !(Number.isInteger(n) && n >= 4 && n <= 30)) fail('The number of teams must be from 4 to 30.');
    if (!(Number.isInteger(size) && size >= 4 && size <= 12 && size % 2 === 0)) fail('Players per team must be even, from 4 to 12.');
    if (legs !== 1 && legs !== 2) fail('League legs must be 1 (single round robin) or 2 (double round robin).');
    if (!leagueBoardOptions(size).includes(lb)) fail(`League boards must be ${leagueBoardOptions(size).join(' or ')} for ${size} players.`);
    if (s.board_points.length !== lb) fail(`The league needs ${lb} board points, one for each league board.`);
    if (s.playoff_board_points.length !== size) fail(`The playoffs need ${size} board points, one for each player.`);
  };
  // Roster check shared by importRoster and startSeason, as roster_error() in the database. teams = [[{pot}]] per team.
  const rosterShapeError = (s, teams) => {
    const size = s.team_size ?? 6;
    if (teams.length < 4) return 'You need at least 4 teams.';
    if (s.n_teams != null && teams.length !== s.n_teams) {
      const np = teams.reduce((a, ps) => a + ps.length, 0);
      return `This season has ${s.n_teams} teams, but the roster has ${teams.length}. The season expects ${s.n_teams} teams × ${size} players = ${s.n_teams * size} players; the roster has ${np} players in ${teams.length} teams.`;
    }
    if (teams.some(ps => ps.length !== size || ps.filter(p => 'AB'.includes(p.pot)).length !== size / 2))
      return `Each team needs exactly ${size} players: ${size / 2} A/B and ${size / 2} C/D.`;
    return null;
  };
  // Season entries (migration 014): active entries in order, with position and status from R.entryStatus (same rule as the SQL).
  const activeEntries = sid => db.entries.map((e, i) => ({ e, i })).filter(x => x.e.season_id === sid && !x.e.withdrawn_at)
    .sort((a, b) => a.e.entered_at.localeCompare(b.e.entered_at) || a.i - b.i).map(x => x.e);
  const entryRows = sid => {
    const s = db.seasons.find(x => x.id === sid), list = activeEntries(sid);
    if (!s) return [];
    const st = entryStatus(list.length, s.n_teams ?? 0, s.team_size ?? 6, s.declined_teams, !!s.entries_closed_at);
    return list.map((e, k) => ({ e, p: db.people.find(x => x.id === e.person_id), pos: k + 1, status: st.status(k + 1) }));
  };
  // Host of the season, as person_hosts() in the database.
  const personHosts = (sid, pid) => actAs.startsWith('host:') && pid === meId() || db.hosts.some(h => (h.season_id == null || h.season_id === sid) && h.email === db.contacts.find(c => c.person_id === pid)?.email);
  const entryHost = sid => {
    const s = db.seasons.find(x => x.id === sid) || fail('Season not found.');
    if (!isAdmin()) fail('Only a host of this season can do this.');
    if (s.status !== 'setup') fail('This season has started. Entries are fixed.');
    return s;
  };
  // The whole season as a host sees it, for rule checks.
  const fullState = sid => {
    const fixtures = db.fixtures.filter(f => f.season_id === sid), ids = new Set(fixtures.map(f => f.id));
    return buildState({ season: db.seasons.find(s => s.id === sid), fixtures, rounds: db.rounds.filter(r => r.season_id === sid),
      teams: db.teams.filter(t => t.season_id === sid), substitutions: [], slots: [],
      players: db.season_players.filter(x => x.season_id === sid).map(x => ({ ...x, person: db.people.find(p => p.id === x.person_id) })),
      lineups: db.lineups.filter(l => ids.has(l.fixture_id)), results: db.results.filter(x => ids.has(x.fixture_id)),
      submitted: db.lineups.filter(l => ids.has(l.fixture_id)).map(l => ({ fixture_id: l.fixture_id, team_id: l.team_id, late: !!l.late, submitted_at: l.submitted_at })),
      bonus: db.bonus.filter(x => x.season_id === sid), tiebreaks: db.tiebreaks.filter(x => ids.has(x.fixture_id)),
      destiny: db.destiny_swaps.filter(x => ids.has(x.fixture_id)) });
  };

  return {
    demo: true,
    get actAs() { return actAs; },
    setActAs(v) { actAs = v; save(); },
    people() { return db.people.filter(p => !p.sample || p.actor); },
    async me() {
      if (actAs === 'guest') return null;
      const p = db.people.find(x => x.id === meId());
      return { email: actAs === 'admin' ? 'host@example.com' : db.contacts.find(c => c.person_id === meId())?.email, personId: meId(),
        name: actAs === 'admin' ? 'Host' : p?.name, isAdmin: isAdmin(), allSeasons: isAdmin(), hostSeasons: [], captainOf: db.teams.filter(t => meId() && (t.captain_id === meId() || t.vice_captain_id === meId())).map(t => t.id) };
    },
    async signIn() { fail('Demo mode: pick who you are in the "Demo: act as" menu.'); },
    async signOut() { actAs = 'guest'; save(); },
    onAuth() {},
    reset() { db = demoSeed(); save(); },
    // Same checks as registration_conflicts() in the database.
    async registrationConflicts(email, lichess, chesscom) {
      const em = email.trim().toLowerCase(), li = lichess.trim().toLowerCase(), cc = chesscom.trim().toLowerCase(), m = [];
      const owner = p => p && db.contacts.find(c => c.person_id === p.id)?.email;
      const pl = db.people.find(p => p.lichess === li), pc = db.people.find(p => p.chesscom === cc);
      if (owner(pl) && owner(pl) !== em) m.push(`The Lichess ID "${li}" is already registered with another email address.`);
      if (owner(pc) && owner(pc) !== em) m.push(`The Chess.com ID "${cc}" is already registered with another email address.`);
      if (!m.length && pl && pc && pl !== pc) m.push(`The Chess.com ID "${cc}" is already registered to a different player than the Lichess ID "${li}".`);
      const mine = db.people.find(p => owner(p) === em);
      if (mine && (mine.lichess !== li || (mine.chesscom && mine.chesscom !== cc))) m.push('This email address is already registered with a different Lichess or Chess.com ID.');
      return m;
    },
    // Demo: registers at once and acts as the new player (no email is sent).
    async register(r) {
      const c = await this.registrationConflicts(r.email, r.lichess, r.chesscom);
      if (c.length) fail(c.join(' '));
      const em = r.email.trim().toLowerCase(), li = r.lichess.trim().toLowerCase(), cc = r.chesscom.trim().toLowerCase();
      let p = db.people.find(x => db.contacts.find(k => k.person_id === x.id)?.email === em) || db.people.find(x => x.lichess === li) || db.people.find(x => x.chesscom === cc);
      if (!p) { p = { id: uid(), name: r.name.trim(), lichess: li, chesscom: cc }; db.people.push(p); } else Object.assign(p, { name: r.name.trim(), lichess: li, chesscom: cc });
      let k = db.contacts.find(x => x.person_id === p.id);
      if (!k) { k = { person_id: p.id }; db.contacts.push(k); }
      k.email = em; if (r.telegram) k.telegram = r.telegram.replace(/^@/, '');
      actAs = p.id; save();
    },
    async registerMe() {},
    async listHosts() { return [...db.hosts].sort((a, b) => a.email.localeCompare(b.email)); },
    async addHost(email, seasonId) {
      needAdmin(); const e = email.trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+$/.test(e)) fail('Enter an email address.');
      if (!seasonId) fail('Pick the season for this host. Only organizers work in every season.');
      if (!db.hosts.some(h => h.email === e && h.season_id === seasonId)) db.hosts.push({ email: e, permanent: false, season_id: seasonId }); save();
    },
    async removeHost(email, seasonId) {
      needAdmin();
      const h = db.hosts.find(x => x.email === email && x.season_id === seasonId);
      if (h?.permanent) fail(`${email} is an organizer and cannot be removed.`);
      db.hosts = db.hosts.filter(x => x !== h); save();
    },
    // Same rules as replace_player() in the database.
    async replacePlayer(sid, out, reason, from, r) {
      needAdmin();
      const s = db.seasons.find(x => x.id === sid), sp = db.season_players.find(x => x.season_id === sid && x.person_id === out);
      if (s.status === 'completed') fail('This season is completed.');
      if (!sp) fail('That player is not in this season.');
      if (!['disqualified', 'withdrew'].includes(reason)) fail('Pick a reason: disqualified or withdrew.');
      const rp = db.replacements.find(x => x.season_id === sid && x.out_person === out);
      if (rp?.in_person) fail('This player already has a replacement.');
      const v = sp.left_round ?? from;
      if (v == null || v < -100) fail('Pick the first round the player misses.');
      if (sp.left_round == null && db.rounds.some(x => x.season_id === sid && x.round >= v && x.closed)) fail('A round from that round on is closed. Pick the first round that is not closed.');
      // A replacement added after the leaver left plays from the first round that is not closed (as the database).
      const later = db.rounds.filter(x => x.season_id === sid && x.round >= v);
      const open = later.filter(x => !x.closed).map(x => x.round);
      const join = open.length ? Math.min(...open) : later.length ? Math.max(...later.map(x => x.round)) + 1 : v;
      if (db.lineups.filter(l => l.team_id === sp.team_id && fixture(l.fixture_id).round >= v).some(l => db.results.some(x => x.fixture_id === l.fixture_id && l.boards[x.board] === out)))
        fail('The player has a result in a round from that round on. Clear it first, or pick a later round.');
      const li = (r?.lichess || '').trim().toLowerCase();
      let p = null;
      if (li) {
        if (!/^[a-z0-9_-]{2,30}$/.test(li)) fail('Enter a valid Lichess ID for the replacement.');
        if (!(r.name || '').trim()) fail("Enter the replacement's name.");
        p = db.people.find(x => x.lichess === li);
        if (!p) { p = { id: uid(), name: r.name.trim(), lichess: li }; db.people.push(p); }
        if (db.season_players.some(x => x.season_id === sid && x.person_id === p.id)) fail('The replacement already plays in this season.');
        const em = (r.email || '').trim().toLowerCase();
        if (em) {
          if (db.contacts.some(c => c.email === em && c.person_id !== p.id)) fail('That email address belongs to another player.');
          const c = db.contacts.find(x => x.person_id === p.id);
          if (!c) db.contacts.push({ person_id: p.id, email: em }); else c.email ||= em;
        }
      }
      Object.assign(sp, { left_round: v, left_reason: reason });
      db.teams.forEach(t => { if (t.id === sp.team_id && t.captain_id === out) t.captain_id = null; if (t.id === sp.team_id && t.vice_captain_id === out) t.vice_captain_id = null; });
      if (p) {
        db.season_players.push({ season_id: sid, person_id: p.id, team_id: sp.team_id, pot: sp.pot, joined_round: join });
        db.lineups.filter(l => l.team_id === sp.team_id && fixture(l.fixture_id).round >= join).forEach(l => {
          const b = l.boards.indexOf(out);
          if (b < 0) return;
          l.boards[b] = p.id;
          const f = fixture(l.fixture_id), side = sp.team_id === f.home_team ? 'h' : 'a';
          db.slots = db.slots.filter(x => !(x.fixture_id === l.fixture_id && x.board === b && x.side === side));
        });
      }
      if (rp) rp.in_person = p?.id || null;
      else db.replacements.push({ season_id: sid, team_id: sp.team_id, out_person: out, in_person: p?.id || null, reason, from_round: v });
      save();
      return p?.id || null;
    },
    async listSeasons() { return [...db.seasons].sort((a, b) => b.created_at.localeCompare(a.created_at)); },
    async loadSeason(id) {
      const season = db.seasons.find(s => s.id === id);
      const fixtures = db.fixtures.filter(f => f.season_id === id), ids = new Set(fixtures.map(f => f.id));
      const vis = l => visible(l.fixture_id, l.team_id);
      return buildState({
        season, fixtures, rounds: db.rounds.filter(r => r.season_id === id),
        teams: db.teams.filter(t => t.season_id === id),
        players: db.season_players.filter(x => x.season_id === id).map(x => ({ ...x, person: db.people.find(p => p.id === x.person_id) })),
        submitted: db.lineups.filter(l => ids.has(l.fixture_id)).map(l => ({ fixture_id: l.fixture_id, team_id: l.team_id, late: !!l.late, submitted_at: l.submitted_at, ...savedBy(l) })),
        lineups: db.lineups.filter(l => ids.has(l.fixture_id) && vis(l)),
        substitutions: db.substitutions.filter(x => ids.has(x.fixture_id) && visible(x.fixture_id, x.team_id)),
        results: db.results.filter(x => ids.has(x.fixture_id)),
        slots: actAs === 'guest' ? [] : db.slots.filter(x => ids.has(x.fixture_id)),
        bonus: db.bonus.filter(x => x.season_id === id),
        tiebreaks: db.tiebreaks.filter(x => ids.has(x.fixture_id)),
        destiny: db.destiny_swaps.filter(x => ids.has(x.fixture_id) && visible(x.fixture_id, x.team_id)),
        replacements: db.replacements.filter(x => x.season_id === id),
      });
    },
    async submitLineup(fid, team, boards) {
      const f = fixture(fid);
      if (![f.home_team, f.away_team].includes(team)) fail('That team does not play this match.');
      if (!(hostOf(fid) || isCaptain(team))) fail('Only the team captain or a host can submit this lineup.');
      guard(f);
      const mock = f.round < 0, filled = boards.filter(Boolean), n = isPO(f) ? (seasonOf(f).team_size ?? 6) : (seasonOf(f).league_boards ?? 4);
      if (boards.length !== n || (!mock && filled.length !== n)) fail(`Pick a player for all ${n} boards.`);
      if (!filled.length) fail('Pick at least one player.');
      if (new Set(filled).size !== filled.length) fail('The same player is on two boards.');
      if (filled.some(x => !db.season_players.some(sp => sp.person_id === x && sp.team_id === team))) fail('A player on this lineup is not on the team.');
      const gone = filled.find(x => !playsIn(f.season_id, team, x, f.round));
      if (gone) fail(`${db.people.find(p => p.id === gone)?.name} does not play for the team in this round (left the team, or a replacement from a later round).`);
      if (!hostOf(fid) && isRevealed(f) && db.lineups.some(x => x.fixture_id === fid && x.team_id === team)) fail('The lineup deadline has passed. Use a substitution instead.');
      // 13:00 IST on playing day 1: a missing league lineup is a forfeit (as submit_lineup() in the database).
      const ffAt = forfeitAt({ rounds: { [f.round]: { day1: roundOf(f)?.day1 } } }, f.round);
      if (!hostOf(fid) && !mock && !isPO(f) && ffAt && Date.now() >= ffAt.getTime() && !db.lineups.some(x => x.fixture_id === fid && x.team_id === team))
        fail('It is past 13:00 IST on playing day 1, so the missing lineup is a forfeit. Only a host can change that.');
      const l = db.lineups.find(x => x.fixture_id === fid && x.team_id === team), old = l && [...l.boards];
      const by = { submitted_by: meId() || 'host', by_host: isAdmin() };
      if (l) Object.assign(l, { boards: [...boards], submitted_at: new Date().toISOString(), ...by });
      else db.lineups.push({ fixture_id: fid, team_id: team, boards: boards.map(x => x || null), late: isRevealed(f) && !mock && !isPO(f), submitted_at: new Date().toISOString(), ...by });
      const e = !hostOf(fid) && !mock && !isPO(f) && seqErr(f.season_id, team);
      if (e) { if (l) l.boards = old; else db.lineups.pop(); fail(e); }
      save();
    },
    async substitute(fid, team, board, inId) {
      const f = fixture(fid), s = seasonOf(f);
      if (isPO(f)) fail(`All ${s.team_size ?? 6} players play in a playoff match. Use a Destiny Swap to change boards.`);
      if ((s.team_size ?? 6) === 4) fail('Substitutions are not used in 4-player seasons: every lineup is 2 A/B + 2 C/D.');
      if (!(hostOf(fid) || isCaptain(team))) fail('Only the team captain or a host can substitute.');
      guard(f);
      if (!hostOf(fid) && !isRevealed(f)) fail('Before the deadline, change the lineup itself. Substitutions start at 23:30 on the deadline day.');
      if (!db.lineups.some(x => x.fixture_id === fid && x.team_id === team)) fail('There is no lineup to change.');
      if (board < 0 || board >= (s.league_boards ?? 4)) fail('Pick a board.');
      const mock = f.round < 0;
      if (!mock && db.substitutions.filter(x => x.team_id === team && fixture(x.fixture_id).round >= 0).length >= s.subs) fail('No substitutions left in the league phase.');
      const l = db.lineups.find(x => x.fixture_id === fid && x.team_id === team);
      if (!db.season_players.some(sp => sp.person_id === inId && sp.team_id === team)) fail('The replacement is not on the team.');
      if (!playsIn(s.id, team, inId, f.round)) fail('That player does not play for the team in this round.');
      if (l.boards.includes(inId)) fail('That player is already in the lineup.');
      const out = l.boards[board], nb = [...l.boards];
      nb[board] = inId;
      if (!mock && grp({ pot: potOf(s.id, out) }) !== grp({ pot: potOf(s.id, inId) }) && nb.filter(x => 'AB'.includes(potOf(s.id, x))).length !== (s.league_boards ?? 4) / 2 + 1)
        fail(`A substitute must come from the same pool group (A/B or C/D) unless the Joker or an earned ${(s.league_boards ?? 4) / 2 + 1} A/B option is used.`);
      const old = l.boards;
      l.boards = nb;
      const e = !hostOf(fid) && !mock && seqErr(s.id, team);
      if (e) { l.boards = old; fail(e); }
      db.substitutions.push({ id: Date.now(), fixture_id: fid, team_id: team, board, out_person: out, in_person: inId });
      const side = team === f.home_team ? 'h' : 'a';
      db.slots = db.slots.filter(x => !(x.fixture_id === fid && x.board === board && x.side === side));
      save();
    },
    async setSlots(fid, team, board, times) {
      const f = fixture(fid);
      guard(f);
      const l = db.lineups.find(x => x.fixture_id === fid && x.team_id === team) || fail('The lineup is not in yet.');
      if (!l.boards[board]) fail('Nobody plays on this board.');
      if (!(hostOf(fid) || isCaptain(team) || l.boards[board] === meId())) fail('Only the player on this board, the captain or a host can set these slots.');
      if (times.some(t => !/^[12] ([01][0-9]|2[0-2]):[0-5][0-9]$/.test(t))) fail('Each slot needs a playing day (1 or 2) and a time before 23:00.');
      const side = team === f.home_team ? 'h' : 'a';
      db.slots = db.slots.filter(x => !(x.fixture_id === fid && x.board === board && x.side === side));
      db.slots.push({ fixture_id: fid, board, side, times });
      save();
    },
    async reportResult(fid, board, outcome, url) {
      const f = fixture(fid);
      if (board < 0 || board > (isPO(f) ? (seasonOf(f).team_size ?? 6) : (seasonOf(f).league_boards ?? 4)) - 1) fail('Pick a board.');
      guard(f);
      if (nLineups(fid) !== 2) fail('Both lineups must be in first.');
      if (db.lineups.some(l => l.fixture_id === fid && !l.boards[board])) fail('There is no game on this board.');
      if (!hostOf(fid) && !resultsOpen({ rounds: { [f.round]: { day2: roundOf(f)?.day2 } } }, f.round))
        fail('Results closed at 23:00 on the second playing day. Ask a host to record this result.');
      if (!(hostOf(fid) || isCaptain(f.home_team) || isCaptain(f.away_team) || db.lineups.some(l => l.fixture_id === fid && l.boards[board] === meId())))
        fail('Only the two players, their captains or a host can record this result.');
      if (url && !/^https:\/\/lichess\.org\//.test(url)) fail('The game link must start with https://lichess.org/');
      const old = db.results.find(x => x.fixture_id === fid && x.board === board);
      db.results = db.results.filter(x => x !== old);
      if (outcome) db.results.push({ fixture_id: fid, board, outcome, game_url: url || old?.game_url || null, source: 'app' });
      save();
    },
    // Same checks as the seasons table constraints and triggers in the database (migration 008).
    async createSeason(row) {
      needAdmin();
      if (db.seasons.some(s => s.slug === row.slug)) fail('A season with that short name already exists.');
      const s = { id: uid(), status: 'setup', late_penalty: 2, board_min: 1, board_points: [4, 3.5, 3, 2.5], bonus_places: [4, 4, 2, 2, 1, 1, 0, 0], notes: '', created_at: new Date().toISOString(),
        playoff_format: 'page', playoff_teams: 4, destiny_swaps: 2, n_teams: null, team_size: 6, legs: 1, league_boards: 4, entries_open: false, entries_closed_at: null, declined_teams: null, time_control: '10+5',
        seed_frozen_at: null, seed_offsets: null, pot_sizes: null, price_bands: R.DEFAULT_BANDS.map(b => [...b]), wallet_ab: null, wallet_cd: null, ...row };
      // As the insert trigger in the database: no points of its own gets the default points of the size.
      if (!row.playoff_board_points) s.playoff_board_points = defaultPlayoffPoints(s.team_size);
      if (!row.board_points) s.board_points = defaultLeaguePoints(s.league_boards);
      shapeCheck(s);
      db.seasons.push(s); save(); return s;
    },
    async updateSeason(id, patch) {
      needAdmin();
      const s0 = db.seasons.find(s => s.id === id);
      if ('board_min' in patch && patch.board_min !== (s0.board_min ?? 1) && s0.status !== 'setup') fail('The minimum games per board is fixed once the season starts.');
      const dflt = { team_size: 6, legs: 1, league_boards: 4 };
      const shape = ['n_teams', 'team_size', 'legs', 'league_boards'].some(k => k in patch && (patch[k] ?? null) !== (s0[k] ?? dflt[k] ?? null));
      if (shape && s0.status !== 'setup') fail('The number of teams, the players per team, the league boards and the league legs are fixed once the season starts.');
      const next = { ...s0, ...patch };
      // As the database trigger: a new team size without new playoff board points gets the default points, and a team size
      // that no longer fits the league boards sets them back to 4. New league boards without new board points get the default.
      if ('team_size' in patch && patch.team_size !== (s0.team_size ?? 6)) {
        if (!('league_boards' in patch) && !leagueBoardOptions(next.team_size).includes(next.league_boards ?? 4)) next.league_boards = 4;
        if (!('playoff_board_points' in patch)) next.playoff_board_points = defaultPlayoffPoints(next.team_size);
      }
      if ((next.league_boards ?? 4) !== (s0.league_boards ?? 4) && !('board_points' in patch)) next.board_points = defaultLeaguePoints(next.league_boards);
      shapeCheck(next);
      Object.assign(s0, next); save();
    },
    async startSeason(id) {
      needAdmin();
      const s = db.seasons.find(x => x.id === id);
      if (s.status !== 'setup') fail('Only a season in setup can be started.');
      if (!db.fixtures.some(f => f.season_id === id && f.round >= 0 && !isPO(f))) fail('Generate the fixtures first.');
      if (db.rounds.some(x => x.season_id === id && x.round >= 0 && x.round < PLAYOFF_BASE && (!x.day1 || !x.day2))) fail('Set both playing days of every round first.');
      // Same checks as start_season() in the database: the roster fits the season, and the board minimum is possible.
      const teams = db.teams.filter(t => t.season_id === id);
      const re = rosterShapeError(s, teams.map(t => db.season_players.filter(x => x.team_id === t.id)));
      if (re) fail(re);
      const size = s.team_size ?? 6, legs = s.legs ?? 1, top = boardMinLimit(teams.length, size, legs);
      if ((s.board_min ?? 1) * size > legs * (teams.length - 1))
        fail(`A minimum of ${s.board_min} games per board is not possible: each team plays ${legs * (teams.length - 1)} league matches with ${size} players. The highest possible minimum is ${top}.`);
      db.seasons.forEach(x => { if (x.status === 'active') x.status = 'completed'; });
      s.status = 'active';
      db.rounds.forEach(x => { if (x.season_id === id && x.round < 0) x.closed = true; }); // mock rounds end
      save();
    },
    async updateRound(sid, round, patch) { needAdmin(); Object.assign(db.rounds.find(x => x.season_id === sid && x.round === round), patch); save(); },
    async deleteSeason(id) {
      needAdmin();
      if (db.seasons.find(s => s.id === id).status === 'completed') fail('A completed season cannot be deleted. Its record is kept.');
      const fx = new Set(db.fixtures.filter(f => f.season_id === id).map(f => f.id));
      db.seasons = db.seasons.filter(s => s.id !== id);
      ['teams', 'season_players', 'rounds', 'fixtures', 'bonus', 'replacements', 'hosts', 'entries', 'season_seeds', 'seed_log'].forEach(t => (db[t] = db[t].filter(x => x.season_id !== id)));
      ['lineups', 'substitutions', 'slots', 'results', 'tiebreaks', 'destiny_swaps'].forEach(t => (db[t] = db[t].filter(x => !fx.has(x.fixture_id))));
      save();
    },
    async importRoster(sid, rows) {
      needAdmin();
      const season = db.seasons.find(s => s.id === sid);
      if (season.status !== 'setup') fail('The roster can only be replaced while the season is in setup.');
      // Same checks as import_roster() in the database: team count, team size and the A/B split of this season.
      const byTeam = new Map();
      rows.forEach(r => { if (!byTeam.has(r.team)) byTeam.set(r.team, []); byTeam.get(r.team).push({ pot: r.pot.toUpperCase() }); });
      const re = rosterShapeError(season, [...byTeam.values()]);
      if (re) fail(re);
      // Same role and email checks as import_roster() in the database (migration 010).
      if (rows.some(r => r.host) && !isAdmin()) fail('Only an organizer can make a player a host in the roster. Remove "host" from the Role column.');
      for (const r of rows) {
        if (r.captain && r.vice) fail(`${r.name} is marked as captain and vice-captain. Pick one.`);
        const em = (r.email || '').toLowerCase(), li = r.lichess.toLowerCase();
        const other = em && db.contacts.find(c => c.email === em && db.people.find(p => p.id === c.person_id)?.lichess !== li);
        if (other) fail(`The email ${em} already belongs to Lichess ID ${db.people.find(p => p.id === other.person_id).lichess}. One email per player.`);
        if (r.host && !em) fail(`${r.name} is marked as host but has no email. A host signs in with an email.`);
      }
      db.fixtures = db.fixtures.filter(f => f.season_id !== sid);
      db.rounds = db.rounds.filter(f => f.season_id !== sid);
      const old = new Set(db.teams.filter(t => t.season_id === sid).map(t => t.id));
      db.teams = db.teams.filter(t => !old.has(t.id));
      db.season_players = db.season_players.filter(x => x.season_id !== sid);
      db.replacements = db.replacements.filter(x => x.season_id !== sid);
      rows.forEach(r => {
        const li = r.lichess.toLowerCase();
        let p = db.people.find(x => x.lichess === li);
        if (!p) { p = { id: uid(), name: r.name, lichess: li }; db.people.push(p); } else p.name = r.name;
        if (r.email || r.telegram) {
          let c = db.contacts.find(x => x.person_id === p.id);
          if (!c) { c = { person_id: p.id }; db.contacts.push(c); }
          if (r.email) c.email = r.email.toLowerCase();
          if (r.telegram) c.telegram = r.telegram.replace(/^@/, '');
        }
        let t = db.teams.find(x => x.season_id === sid && x.name === r.team);
        if (!t) { t = { id: uid(), season_id: sid, name: r.team, captain_id: null, vice_captain_id: null }; db.teams.push(t); }
        db.season_players.push({ season_id: sid, person_id: p.id, team_id: t.id, pot: r.pot });
        if (r.captain) t.captain_id = p.id;
        if (r.vice) t.vice_captain_id = p.id;
        const em = (r.email || '').toLowerCase();
        if (r.host && !db.hosts.some(h => h.email === em && (h.season_id === sid || h.season_id == null))) db.hosts.push({ email: em, season_id: sid, permanent: false });
      });
      save();
    },
    async createFixtures(rows, rounds) { needAdmin(); db.rounds.push(...rounds.map(r => ({ day1: null, day2: null, closed: false, ...r }))); db.fixtures.push(...rows.map(r => ({ id: uid(), ...r }))); save(); },
    // League fixtures only, or one round when round is given. Mock rounds stay unless named.
    async deleteFixtures(sid, round = null) {
      needAdmin();
      const hit = x => x.season_id === sid && (round == null ? x.round >= 0 && x.round < PLAYOFF_BASE : x.round === round);
      const fx = new Set(db.fixtures.filter(hit).map(f => f.id));
      db.fixtures = db.fixtures.filter(f => !fx.has(f.id));
      db.rounds = db.rounds.filter(x => !hit(x));
      ['lineups', 'substitutions', 'slots', 'results'].forEach(t => (db[t] = db[t].filter(x => !fx.has(x.fixture_id))));
      save();
    },
    async deleteRound(sid, round) { return this.deleteFixtures(sid, round); },
    // Same checks as add_playoff_match() in the database.
    async addPlayoffMatch(sid, stage, slot, home, away) {
      needAdmin();
      const s = db.seasons.find(x => x.id === sid);
      if (s.status !== 'active') fail('Playoffs are played while the season is in progress.');
      const fin = leagueFinished(fullState(sid));
      if (!fin.rounds) fail('Close every league round first.');
      if (!fin.battles) fail('Enter both team-battle places for every team first.');
      const round = PLAYOFF_BASE + stage;
      if (db.fixtures.some(f => f.season_id === sid && f.round === round && f.slot === slot)) fail('That playoff match already exists.');
      if (!db.rounds.some(x => x.season_id === sid && x.round === round)) db.rounds.push({ season_id: sid, round, day1: null, day2: null, closed: false });
      db.fixtures.push({ id: uid(), season_id: sid, round, slot, home_team: home, away_team: away, colour: 1 });
      save();
    },
    // Same checks as destiny_swap() in the database.
    async destinySwap(fid, team, a, b) {
      const f = fixture(fid), s = seasonOf(f);
      if (!isPO(f)) fail('A Destiny Swap is for playoff matches only.');
      if (!(hostOf(fid) || isCaptain(team))) fail('Only the team captain or a host can use a Destiny Swap.');
      guard(f);
      const nb = s.team_size ?? 6;
      if (a === b || a < 0 || b < 0 || a >= nb || b >= nb) fail('Pick two different boards.');
      if (db.destiny_swaps.filter(x => x.team_id === team && fixture(x.fixture_id).season_id === s.id).length >= s.destiny_swaps) fail('No Destiny Swaps left this season.');
      const LG = fullState(s.id), x = LG.fx[fid];
      if (!hostOf(fid)) { const w = destinyWindow(LG.po, x.r, x.i); if (!w.open) fail(w.why); }
      const l = db.lineups.find(y => y.fixture_id === fid && y.team_id === team) || fail('There is no lineup to change.');
      [l.boards[a], l.boards[b]] = [l.boards[b], l.boards[a]];
      db.destiny_swaps.push({ id: Date.now(), fixture_id: fid, team_id: team, board_a: a, board_b: b });
      const side = team === f.home_team ? 'h' : 'a';
      db.slots = db.slots.filter(y => !(y.fixture_id === fid && (y.board === a || y.board === b) && y.side === side));
      save();
    },
    // Same checks as set_tiebreak_player() in the database.
    async setTiebreakPlayer(fid, team, game, person) {
      const f = fixture(fid), s = seasonOf(f);
      if (!(hostOf(fid) || isCaptain(team))) fail('Only the team captain or a host can pick the tiebreak player.');
      guard(f);
      const LG = fullState(s.id), x = LG.fx[fid], P = LG.po, t = LG.tIdx[team];
      if (!isPO(f) || !playoffTied(P, x.r, x.i)) fail('A tiebreak game is played only when a playoff match ends level.');
      const prev = (P.tiebreaks[x.r + '|' + x.i] || []).slice(0, game);
      if (prev.length < game || [...prev].some(y => y?.res !== 'D')) fail(`Tiebreak game ${game + 1} is played only after tiebreak game ${game} is drawn.`);
      if (!tiebreakCandidates(LG, x.r, x.i, t, game).some(p => p.id === person)) fail('That player is not one of the players with the fewest league games left.');
      let g = db.tiebreaks.find(y => y.fixture_id === fid && y.game === game);
      if (!g) { g = { fixture_id: fid, game, home_person: null, away_person: null, outcome: null }; db.tiebreaks.push(g); }
      if (g.outcome) fail('This tiebreak game has a result already.');
      g[team === f.home_team ? 'home_person' : 'away_person'] = person;
      save();
    },
    // Same checks as report_tiebreak() in the database. A side with one candidate needs no pick.
    async reportTiebreak(fid, game, outcome) {
      const f = fixture(fid), s = seasonOf(f);
      guard(f);
      const LG = fullState(s.id), x = LG.fx[fid], P = LG.po;
      if (!isPO(f) || !playoffTied(P, x.r, x.i)) fail('A tiebreak game is played only when a playoff match ends level.');
      const prev = (P.tiebreaks[x.r + '|' + x.i] || []).slice(0, game);
      if (prev.length < game || [...prev].some(y => y?.res !== 'D')) fail(`Tiebreak game ${game + 1} is played only after tiebreak game ${game} is drawn.`);
      let g = db.tiebreaks.find(y => y.fixture_id === fid && y.game === game);
      if (!g) { g = { fixture_id: fid, game, home_person: null, away_person: null, outcome: null }; db.tiebreaks.push(g); }
      [['home_person', f.home_team], ['away_person', f.away_team]].forEach(([k, tm]) => {
        if (!g[k]) { const c = tiebreakCandidates(LG, x.r, x.i, LG.tIdx[tm], game); if (c.length === 1) g[k] = c[0].id; }
      });
      if (!g.home_person || !g.away_person) { save(); fail('A captain must pick the tiebreak player first: two or more players share the fewest league games.'); }
      if (!(hostOf(fid) || isCaptain(f.home_team) || isCaptain(f.away_team) || [g.home_person, g.away_person].includes(meId())))
        fail('Only the two players, their captains or a host can record this result.');
      if (outcome && !['H', 'D', 'A'].includes(outcome)) fail('Unknown result.');
      g.outcome = outcome || null;
      save();
    },
    async updateFixture(id, patch) { needAdmin(); const f = fixture(id);
      if ('forfeit' in patch && (patch.forfeit ?? null) !== (f.forfeit ?? null) && playsFx(id)) fail('You play in this match, so another host must change its forfeit.'); Object.assign(f, patch); save(); },
    async setLate(fid, team, late) { needAdmin(); if (playsFx(fid)) fail('You play in this match, so another host must waive its penalty.'); db.lineups.find(x => x.fixture_id === fid && x.team_id === team).late = late; save(); },
    async setCaptain(teamId, personId) {
      needAdmin();
      if (personId && !db.season_players.some(x => x.team_id === teamId && x.person_id === personId && x.left_round == null)) fail('The captain must be a player on the team. A player who left cannot be captain.');
      db.teams.find(x => x.id === teamId).captain_id = personId || null; save();
    },
    // As set_ratings() in the database (migration 013).
    async setRatings(sid, ratings) {
      const s = db.seasons.find(x => x.id === sid) || fail('Season not found.');
      needAdmin();
      if (s.status === 'completed') fail('This season is completed. Its ratings stay as stored.');
      Object.entries(ratings).forEach(([k, v]) => { if (!Number.isInteger(v) || v < 400 || v > 3500) fail(`Rating of ${k} must be a whole number from 400 to 3500.`); });
      const low = Object.fromEntries(Object.entries(ratings).map(([k, v]) => [k.toLowerCase(), v]));
      let n = 0;
      db.season_players.filter(x => x.season_id === sid).forEach(sp => {
        const li = db.people.find(p => p.id === sp.person_id)?.lichess;
        if (li in low && (s.status === 'setup' || sp.rating == null)) { sp.rating = low[li]; sp.rating_at = new Date().toISOString(); n++; }
      });
      save();
      return n;
    },
    async setCaptains(teamId, captain, vice) {
      needAdmin();
      const here = id => db.season_players.some(x => x.team_id === teamId && x.person_id === id && x.left_round == null);
      if (captain && !here(captain)) fail('The captain must be a player on the team. A player who left cannot be captain.');
      if (vice && !here(vice)) fail('The vice-captain must be a player on the team. A player who left cannot be vice-captain.');
      if (vice && vice === captain) fail('The captain and the vice-captain must be two different players.');
      Object.assign(db.teams.find(x => x.id === teamId), { captain_id: captain || null, vice_captain_id: vice || null }); save();
    },
    async setBonus(sid, teamId, battle, place) {
      needAdmin();
      db.bonus = db.bonus.filter(x => !(x.team_id === teamId && x.battle === battle));
      if (place) db.bonus.push({ season_id: sid, team_id: teamId, battle, place });
      save();
    },
    // Season entries, same rules as migration 014.
    async entryList(sid) { return entryRows(sid).map(({ e, p, pos, status }) => ({ pos, person_id: p.id, name: p.name, lichess: p.lichess, entered_at: e.entered_at,
      captain_volunteer: e.captain_volunteer, host_volunteer: e.host_volunteer, status, is_me: p.id === meId() })); },
    async myEntry(sid) {
      const e = db.entries.find(x => x.season_id === sid && x.person_id === meId());
      if (!e) return null;
      const r = entryRows(sid).find(x => x.e === e);
      return { pos: r?.pos ?? null, status: r?.status ?? 'withdrawn', captain_volunteer: e.captain_volunteer, host_volunteer: e.host_volunteer, rules_hash: e.rules_hash, rules_at: e.rules_at, withdrawn: !!e.withdrawn_at };
    },
    async joinSeason(sid, captain, host, hash) {
      const me = meId(), s = db.seasons.find(x => x.id === sid) || fail('Season not found.');
      if (!me) fail('Register as a player first.');
      if (s.status !== 'setup' || !s.entries_open || s.entries_closed_at) fail(`Entries for ${s.name} are not open.`);
      if (captain && host) fail('Volunteer as captain or as host, not both. A host cannot be a captain.');
      if (captain && personHosts(sid, me)) fail('You are a host of this season. A host or organizer cannot be a captain.');
      if (!hash || !/^[0-9a-f]{8,64}$/.test(hash)) fail('Read and accept the rules first.');
      const e = db.entries.find(x => x.season_id === sid && x.person_id === me), now = new Date().toISOString();
      if (!e) db.entries.push({ season_id: sid, person_id: me, entered_at: now, captain_volunteer: !!captain, host_volunteer: !!host, rules_hash: hash, rules_at: now, withdrawn_at: null });
      else if (e.withdrawn_at) Object.assign(e, { entered_at: now, withdrawn_at: null, captain_volunteer: !!captain, host_volunteer: !!host, rules_hash: hash, rules_at: now });
      else Object.assign(e, { captain_volunteer: !!captain, host_volunteer: !!host, rules_at: e.rules_hash === hash ? e.rules_at : now, rules_hash: hash });
      save();
    },
    async leaveSeason(sid) {
      const e = db.entries.find(x => x.season_id === sid && x.person_id === meId() && !x.withdrawn_at);
      if (!meId()) fail('Sign in first.');
      if (!e) fail('You have not entered this season.');
      if (db.seasons.find(x => x.id === sid).status !== 'setup' || db.season_players.some(x => x.season_id === sid)) fail('The teams are set. Ask a host: a player who leaves now is replaced.');
      e.withdrawn_at = new Date().toISOString(); save();
    },
    async setEntries(sid, open) {
      const s = entryHost(sid);
      if (open) {
        if (db.season_players.some(x => x.season_id === sid)) fail('The teams are set. Entries cannot open again.');
        if (s.n_teams == null) fail('Set the planned number of teams first.');
        s.entries_open = true; s.entries_closed_at = null;
      } else { s.entries_open = false; s.entries_closed_at ||= new Date().toISOString(); }
      save();
    },
    async setTeamCount(sid, n) {
      const s = entryHost(sid), have = activeEntries(sid).length;
      if (!Number.isInteger(n) || n < 4) fail('A season needs at least 4 teams.');
      if (db.season_players.some(x => x.season_id === sid)) fail('The teams are set. The number of teams is fixed.');
      if (n > (s.n_teams ?? 0) && n * s.team_size > have) fail(`${n} teams need ${n * s.team_size} players; ${have} have entered.`);
      s.n_teams = n; save();
    },
    async declineTeam(sid) {
      const s = entryHost(sid), have = activeEntries(sid).length, t = s.n_teams ?? 0;
      s.declined_teams = t + Math.max(Math.floor((have - t * s.team_size) / s.team_size), 0); save();
    },
    async entryExport(sid) {
      if (!isAdmin()) fail('Only a host of this season can export the entries.');
      return entryRows(sid).map(({ e, p, pos, status }) => { const c = db.contacts.find(x => x.person_id === p.id);
        return { pos, status, name: p.name, lichess: p.lichess, email: c?.email || '', telegram: c?.telegram || '', chesscom: p.chesscom || '', entered_at: e.entered_at,
          captain_volunteer: e.captain_volunteer, host_volunteer: e.host_volunteer, rules_at: e.rules_at }; });
    },
    // Seeding, same rules and messages as migration 016. The tables come from R.seedTable / R.seedTeams / R.startCheck.
    // Rows of the "in" entrants with their raw ratings. The server version is seed_table().
    ...(() => {
      const actor = () => (actAs.startsWith('host:') ? db.people.find(p => p.id === meId())?.name || 'Host' : 'Organizer');
      const note = (sid, pid, action, detail, reason = null, by = null) => db.seed_log.push({ id: Math.max(0, ...db.seed_log.map(x => x.id)) + 1, season_id: sid, at: new Date().toISOString(), by_name: by || actor(), person_id: pid, action, detail, reason });
      const nameOf = pid => db.people.find(p => p.id === pid)?.name;
      const seedHost = sid => { const s = entryHost(sid); if (db.season_players.some(x => x.season_id === sid)) fail('The teams are set. Seeding is fixed.'); return s; };
      const rowsOf = sid => entryRows(sid).filter(x => x.status === 'in').map(({ e, p, pos }) => {
        const x = db.season_seeds.find(y => y.season_id === sid && y.person_id === p.id) || {};
        return { pos, person_id: p.id, name: p.name, lichess: p.lichess, chesscom: p.chesscom || '', li_rapid: x.li_rapid ?? null, li_rapid_prov: !!x.li_rapid_prov, li_blitz: x.li_blitz ?? null, li_blitz_prov: !!x.li_blitz_prov,
          cc_rapid: x.cc_rapid ?? null, cc_rapid_rd: x.cc_rapid_rd ?? null, cc_blitz: x.cc_blitz ?? null, cc_blitz_rd: x.cc_blitz_rd ?? null, fetched_at: x.fetched_at ?? null,
          override: x.override ?? null, override_reason: x.override_reason ?? null, captain_volunteer: !!e.captain_volunteer, captain_pick: e.captain_pick ?? null, is_me: p.id === meId() };
      });
      const seasonOf2 = sid => db.seasons.find(x => x.id === sid) || fail('Season not found.');
      const tableOf = sid => { const s = seasonOf2(sid); return R.seedTable(rowsOf(sid), { seed_offsets: s.seed_offsets, pot_sizes: s.pot_sizes, price_bands: s.price_bands || R.DEFAULT_BANDS }); };
      const entry = (sid, pid) => db.entries.find(x => x.season_id === sid && x.person_id === pid && !x.withdrawn_at);
      const putSeed = (sid, pid, patch) => {
        let x = db.season_seeds.find(y => y.season_id === sid && y.person_id === pid);
        if (!x) { x = { season_id: sid, person_id: pid, li_rapid: null, li_rapid_prov: false, li_blitz: null, li_blitz_prov: false, cc_rapid: null, cc_rapid_rd: null, cc_blitz: null, cc_blitz_rd: null, fetched_at: new Date().toISOString(), override: null, override_reason: null, override_at: null }; db.season_seeds.push(x); }
        Object.assign(x, patch);
      };
      const reasonOk = r => length5(r) || fail('Give a reason (at least 5 characters). It is shown to everyone.');
      const length5 = r => (r || '').trim().length >= 5;
      return {
        async seedTable(sid) { return tableOf(sid); },
        async seedTeams(sid) { return R.seedTeams(tableOf(sid), seasonOf2(sid)); },
        async seedCheck(sid) { return R.startCheck(tableOf(sid), seasonOf2(sid), pid => personHosts(sid, pid)); },
        async seedOffsets(sid) { return R.seedOffsets(rowsOf(sid)); },
        async seedLog(sid) { return db.seed_log.filter(x => x.season_id === sid).sort((a, b) => b.id - a.id); },
        // Demo only: the sample ratings stand in for the Lichess and Chess.com calls (the demo players do not exist there).
        async demoRatings(players) {
          const rows = players.map(p => { const x = db.season_seeds.find(y => y.person_id === p.person_id) || {};
            return { person_id: p.person_id, li_rapid: x.li_rapid ?? null, li_rapid_prov: !!x.li_rapid_prov, li_blitz: x.li_blitz ?? null, li_blitz_prov: !!x.li_blitz_prov,
              cc_rapid: x.cc_rapid ?? null, cc_rapid_rd: x.cc_rapid_rd ?? null, cc_blitz: x.cc_blitz ?? null, cc_blitz_rd: x.cc_blitz_rd ?? null }; });
          return { rows, missing: rows.filter(r => r.li_rapid == null && r.li_blitz == null && r.cc_rapid == null && r.cc_blitz == null).map(r => players.find(p => p.person_id === r.person_id).lichess) };
        },
        async seedSaveRatings(sid, rows) {
          const s = seedHost(sid);
          if (s.seed_frozen_at) fail('The ratings are frozen. Unfreeze them first (with a reason).');
          let n = 0;
          for (const r of rows || []) {
            if (!entry(sid, r.person_id)) continue;
            putSeed(sid, r.person_id, { li_rapid: r.li_rapid ?? null, li_rapid_prov: !!r.li_rapid_prov, li_blitz: r.li_blitz ?? null, li_blitz_prov: !!r.li_blitz_prov,
              cc_rapid: r.cc_rapid ?? null, cc_rapid_rd: r.cc_rapid_rd ?? null, cc_blitz: r.cc_blitz ?? null, cc_blitz_rd: r.cc_blitz_rd ?? null, fetched_at: new Date().toISOString() });
            n++;
          }
          note(sid, null, 'fetch', `${n} players: ratings fetched from Lichess and Chess.com.`);
          save();
          return n;
        },
        async seedOverride(sid, pid, rating, reason) {
          seedHost(sid);
          reasonOk(reason);
          if (rating != null && !(rating >= 100 && rating <= 3500)) fail('A rating must be between 100 and 3500.');
          if (!entry(sid, pid)) fail('This player has not entered the season.');
          const old = db.season_seeds.find(y => y.season_id === sid && y.person_id === pid)?.override ?? null;
          putSeed(sid, pid, { override: rating ?? null, override_reason: rating == null ? null : reason.trim(), override_at: new Date().toISOString() });
          note(sid, pid, 'override', `${nameOf(pid)}: ${old ?? 'formula'} → ${rating ?? 'formula'}.`, reason.trim());
          save();
        },
        async seedFreeze(sid, on, reason) {
          const s = seedHost(sid);
          if (on) {
            if (s.seed_frozen_at) fail('The ratings are already frozen.');
            if (!s.entries_closed_at) fail('Close the entries first.');
            const miss = tableOf(sid).filter(r => r.rating == null).sort((a, b) => a.pos - b.pos).map(r => r.name).join(', ');
            if (miss) fail(`No rating for: ${miss}. Fetch again or enter an override with a reason.`);
            const o = R.seedOffsets(rowsOf(sid));
            s.seed_frozen_at = new Date().toISOString(); s.seed_offsets = o;
            note(sid, null, 'freeze', `Ratings frozen. Offsets: Chess.com rapid ${o.cc_rapid.offset} (${o.cc_rapid.pairs} pairs), Lichess blitz ${o.li_blitz.offset} (${o.li_blitz.pairs} pairs), Chess.com blitz ${o.cc_blitz.offset} (${o.cc_blitz.pairs} pairs).`);
          } else {
            if (!s.seed_frozen_at) fail('The ratings are not frozen.');
            reasonOk(reason);
            s.seed_frozen_at = null; s.seed_offsets = null;
            note(sid, null, 'unfreeze', 'Ratings unfrozen.', reason.trim());
          }
          save();
        },
        async seedSettings(sid, pots, bands, walletAb, walletCd) {
          const s = seedHost(sid);
          if (pots != null && (pots.length !== 4 || pots.some(x => !(x >= 0)))) fail('Give 4 pot sizes, none below 0.');
          if ((walletAb != null && walletAb < 0) || (walletCd != null && walletCd < 0)) fail('A wallet cannot be negative.');
          if (!Array.isArray(bands) || !bands.length) fail('Give at least one price band.');
          let prev = 0;
          bands.forEach((b, k) => {
            if (!Array.isArray(b) || b.length !== 2 || typeof b[1] !== 'number' || b[1] <= 0 || !Number.isInteger(b[1])) fail(`Band ${k + 1}: give a rank and a price above 0 in rupees.`);
            if (k < bands.length - 1) { if (typeof b[0] !== 'number' || b[0] <= prev) fail(`Band ${k + 1}: the last rank must be higher than in the band before.`); prev = b[0]; }
            else if (b[0] !== null) fail('The last band must cover every rank that is left (no last rank).');
          });
          const J = JSON.stringify;
          let d = '';
          if (J(s.pot_sizes ?? null) !== J(pots ?? null)) d += ` Pot sizes ${pots ? pots.join('/') : 'default'}.`;
          if (J(s.price_bands) !== J(bands)) d += ` Price bands ${J(bands).replace(/,/g, ', ')}.`;
          if ((s.wallet_ab ?? null) !== (walletAb ?? null) || (s.wallet_cd ?? null) !== (walletCd ?? null)) d += ` Wallets A/B ${walletAb ?? '-'}, C/D ${walletCd ?? '-'}.`;
          Object.assign(s, { pot_sizes: pots ?? null, price_bands: bands, wallet_ab: walletAb ?? null, wallet_cd: walletCd ?? null });
          if (d) note(sid, null, 'settings', d.trim());
          save();
        },
        async seedPickCaptain(sid, pid, pick) {
          const s = seedHost(sid), e = entry(sid, pid), r = entryRows(sid).find(x => x.p.id === pid);
          if (!e || r?.status !== 'in') fail('Only a player who is in the season can be a captain.');
          const nm = nameOf(pid);
          if (pick) {
            if (personHosts(sid, pid)) fail('A host or organizer cannot be a captain.');
            if (['asked', 'yes'].includes(e.captain_pick)) return;
            const used = entryRows(sid).filter(x => x.status === 'in' && ['asked', 'yes'].includes(x.e.captain_pick)).length;
            if (used >= (s.n_teams ?? 0)) fail('Every team has a captain or an open request. Remove one first.');
            e.captain_pick = e.captain_volunteer ? 'yes' : 'asked'; e.captain_pick_at = new Date().toISOString();
            note(sid, pid, 'captain', nm + (e.captain_volunteer ? ' (volunteer) is a captain.' : ' is asked to captain.'));
          } else {
            if (e.captain_pick == null) return;
            e.captain_pick = null; e.captain_pick_at = new Date().toISOString();
            note(sid, pid, 'captain', nm + ' is no longer picked as captain.');
          }
          save();
        },
        async seedAnswerCaptain(sid, accept) {
          const me = meId();
          if (!me) fail('Sign in first.');
          const e = entry(sid, me);
          if (!e || e.captain_pick == null) fail('You are not picked as a captain.');
          if (db.season_players.some(x => x.season_id === sid)) fail('The teams are set.');
          if (accept && personHosts(sid, me)) fail('You are a host of this season. A host or organizer cannot be a captain.');
          e.captain_pick = accept ? 'yes' : 'no'; e.captain_pick_at = new Date().toISOString();
          note(sid, me, 'captain', nameOf(me) + (accept ? ' accepts the captaincy.' : ' declines the captaincy.'), null, nameOf(me));
          save();
        },
      };
    })(),
    async contacts(sid) {
      const ps = new Set(db.season_players.filter(x => x.season_id === sid).map(x => x.person_id));
      return Object.fromEntries(db.contacts.filter(c => ps.has(c.person_id)).map(c => [c.person_id, c.email]));
    },
  };
}
