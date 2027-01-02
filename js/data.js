// Data layer. Two stores with the same API:
//   SupabaseStore: the shared league database (production).
//   DemoStore:     sample data in this browser only, used when js/config.js has no Supabase keys.
import { roundRobin, grp, forfeitAt, boardMinLimit, defaultPlayoffPoints, defaultLeaguePoints, defaultLeagueBoards, playoffSplitError, leagueBoardOptions, revealed, walk, resultsOpen, MOCK_BASE, PLAYOFF_BASE, mockPairs, tiebreakCandidates, leagueFinished, playoffTied, destinyWindow, entryStatus } from './rules.js';
import * as R from './rules.js';
import { sampleStats } from './chess-stats.js';
export { sampleStats };
import { reportCore, buildBoard, reportTiebreakCore, buildTiebreak, createLichessFetcher } from '../supabase/functions/_shared/report-core.js';

// Turns database rows of one season into the state shape that rules.js reads.
export function buildState(rows) {
  const s = rows.season;
  const season = {
    id: s.id, name: s.name, slug: s.slug, status: s.status, notes: s.notes || '', rules: s.rules ?? null,
    cfg: { jokers: s.jokers, cdSwaps: s.cd_swaps, subs: s.subs }, latePenalty: Number(s.late_penalty ?? 2), boardMin: Number(s.board_min ?? 1),
    bp: s.board_points.map(Number), bonusPlaces: s.bonus_places.map(Number), scoringMode: s.scoring_mode || 'board',
    poFormat: s.playoff_format || 'none', poTeams: Number(s.playoff_teams ?? 0), destinySwaps: Number(s.destiny_swaps ?? 2),
    teamSize: Number(s.team_size ?? 6), legs: Number(s.legs ?? 1), leagueBoards: Number(s.league_boards ?? 4), nTeams: s.n_teams == null ? null : Number(s.n_teams),
    timeControl: s.time_control || '10+5', entriesOpen: !!s.entries_open, entriesClosedAt: s.entries_closed_at || null, entriesCloseAt: s.entries_close_at || null, declinedTeams: s.declined_teams == null ? null : Number(s.declined_teams),
    // Seeding (migration 016): frozen time, frozen offsets, pot sizes (null = default), price bands, wallets in rupees.
    seedFrozenAt: s.seed_frozen_at || null, seedOffsets: s.seed_offsets || null, potSizes: s.pot_sizes || null, priceBands: s.price_bands || R.DEFAULT_BANDS,
    walletAb: s.wallet_ab == null ? null : Number(s.wallet_ab), walletCd: s.wallet_cd == null ? null : Number(s.wallet_cd),
    sTierCount: Number(s.s_tier_count ?? 0), botEnabled: !!s.bot_enabled,
    pbp: (s.playoff_board_points || defaultPlayoffPoints(Number(s.team_size ?? 6))).map(Number),
  };
  const teams = [...rows.teams].sort((a, b) => a.name.localeCompare(b.name))
    .map(t => ({ id: t.id, name: t.name, captainId: t.captain_id, viceId: t.vice_captain_id || null, players: [], renames: [] }));
  const tIdx = Object.fromEntries(teams.map((t, i) => [t.id, i]));
  // Team renames (migration 019), oldest first: { at, from, to, by, byCaptain }.
  [...(rows.renames || [])].sort((a, b) => a.id - b.id).forEach(x => { const t = tIdx[x.team_id];
    if (t != null) teams[t].renames.push({ at: x.at, from: x.old_name, to: x.new_name, by: x.by_name, byCaptain: !!x.by_captain }); });
  const hostIds = new Set((rows.hostIds || []).map(x => (typeof x === 'string' ? x : x.person_id)));
  const pm = {};
  rows.players.forEach(sp => {
    const t = tIdx[sp.team_id];
    if (t == null) return;
    const p = { id: sp.person.id, name: sp.person.name, li: sp.person.lichess, cc: sp.person.chesscom || '', pot: sp.pot, rating: sp.rating ?? null,
      left: sp.left_round ?? null, reason: sp.left_reason || null, joined: sp.joined_round ?? null, isHost: hostIds.has(sp.person.id) };
    teams[t].players.push(p);
    pm[p.id] = { ...p, t };
  });
  teams.forEach(t => t.players.sort((a, b) => a.pot.localeCompare(b.pot) || a.name.localeCompare(b.name)));
  // League rounds (0 to 99) go to the main state. Mock rounds (round < 0) go to state.mock, indexed from 0
  // (Mock round 1). Playoff stages (round >= 100) go to state.po, indexed from 0. Every lookup below routes
  // a row to its own part by its fixture.
  const part = () => ({ fixtures: [], lineups: {}, submitted: new Set(), late: new Set(), sentAt: {}, savedBy: {}, rounds: [], results: {}, urls: {}, sources: {}, checked: {}, disrupted: {}, slots: {} });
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
    if (y.checked_at) (x.P.checked[k] ||= [])[y.board] = true;
    if (y.disrupted_by != null && tIdx[y.disrupted_by] != null) (x.P.disrupted[k] ||= [])[y.board] = tIdx[y.disrupted_by];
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
    if (x) (PO.tiebreaks[x.r + '|' + x.i] ||= [])[y.game] = { hp: y.home_person || '', ap: y.away_person || '', res: y.outcome || '', url: y.game_url || '', checked: !!y.checked_at, disrupted: y.disrupted_by != null && tIdx[y.disrupted_by] != null ? tIdx[y.disrupted_by] : null };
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
  // The error keeps its Postgres/PostgREST code and the HTTP status, so a screen can tell a permanent error from a passing one.
  const ok = ({ data, error, status }) => { if (error) throw Object.assign(new Error(error.message), { code: error.code, status }); return data; };
  const inFx = (q, ids) => (ids.length ? q.in('fixture_id', ids) : q.eq('fixture_id', '00000000-0000-0000-0000-000000000000'));
  // A member who is not a host posts the Lichess link. The Edge Function report-result checks the game and saves the result (migrations 022 and 023).
  const checkedCall = async body => {
    const { data, error } = await sb.functions.invoke('report-result', { body });
    if (error) {
      let reason = ''; try { reason = (await error.context.json()).reason; } catch (e) { /* no body */ }
      throw new Error(reason || 'The result could not be checked. Try again in a minute.');
    }
    if (!data?.ok) throw new Error(data?.reason || 'The result could not be checked.');
    return data;
  };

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
    // Checks the IDs and password, then creates an email+password account (email confirmation enabled; profile saved by registerMe()).
    async register(r) {
      const c = await this.registrationConflicts(r.email, r.lichess, r.chesscom);
      if (c.length) throw new Error(c.join(' '));
      if (!r.password || String(r.password).length < 8) throw new Error('Choose a password of at least 8 characters.');
      const { data, error } = await sb.auth.signUp({
        email: r.email.trim().toLowerCase(),
        password: String(r.password),
        options: {
          emailRedirectTo: location.origin + location.pathname,
          data: { name: r.name, lichess: r.lichess, chesscom: r.chesscom, telegram: r.telegram || '' },
        },
      });
      if (error) throw new Error(error.message);
      if (!data.user?.identities?.length) throw new Error('An account with this email already exists. Sign in or reset your password.');
      if (data.session) {
        await this.registerMe(r);
        return { signedIn: true };
      }
      return { signedIn: false };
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
    async signIn(email, password) {
      if (!password) throw new Error('Enter your password.');
      ok(await sb.auth.signInWithPassword({ email: email.trim().toLowerCase(), password: String(password) }));
    },
    async resetPassword(email) {
      ok(await sb.auth.resetPasswordForEmail(email.trim().toLowerCase(), { redirectTo: location.origin + location.pathname }));
    },
    async updatePassword(password) {
      if (!password || String(password).length < 8) throw new Error('Choose a password of at least 8 characters.');
      ok(await sb.auth.updateUser({ password: String(password) }));
    },
    async signOut() { await sb.auth.signOut(); },
    onAuth(cb) { sb.auth.onAuthStateChange((ev, session) => { if (ev === 'SIGNED_IN' || ev === 'SIGNED_OUT' || ev === 'PASSWORD_RECOVERY') cb(ev, session?.user?.email); }); },
    async listSeasons() {
      return ok(await sb.from('seasons').select('*').order('created_at', { ascending: false }));
    },
    async loadSeason(id) {
      const season = ok(await sb.from('seasons').select('*').eq('id', id).single());
      const [teams, players, fixtures, bonus, rounds, replacements, renames, hostIds] = await Promise.all([
        sb.from('teams').select('*').eq('season_id', id).then(ok),
        sb.from('season_players').select('team_id,pot,left_round,left_reason,joined_round,rating,rating_at,person:people(id,name,lichess,chesscom)').eq('season_id', id).then(ok),
        sb.from('fixtures').select('*').eq('season_id', id).then(ok),
        sb.from('bonus').select('*').eq('season_id', id).then(ok),
        sb.from('rounds').select('*').eq('season_id', id).then(ok),
        sb.from('replacements').select('*').eq('season_id', id).order('id').then(ok),
        // Migration 019 may not be applied yet: no rename log then.
        sb.from('team_renames').select('*').eq('season_id', id).order('id').then(r => (r.error ? [] : r.data || [])),
        // Migration 029 may not be applied yet or caller is anonymous: empty host ID list then.
        sb.rpc('season_host_ids', { p_season: id }).then(r => (r.error ? [] : r.data || [])),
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
      return buildState({ season, teams, players, fixtures, rounds, submitted, lineups, substitutions, results, slots, bonus, tiebreaks, destiny, replacements, renames, hostIds });
    },
    async submitLineup(fixture, team, boards) { ok(await sb.rpc('submit_lineup', { p_fixture: fixture, p_team: team, p_boards: boards })); },
    async substitute(fixture, team, board, inId) { ok(await sb.rpc('make_substitution', { p_fixture: fixture, p_team: team, p_board: board, p_in: inId })); },
    async setSlots(fixture, team, board, times) { ok(await sb.rpc('set_slots', { p_fixture: fixture, p_team: team, p_board: board, p_times: times })); },
    async reportResult(fixture, board, outcome, url, disruptedBy) {
      if (disruptedBy === undefined) ok(await sb.rpc('report_result', { p_fixture: fixture, p_board: board, p_outcome: outcome, p_url: url || null }));
      else ok(await sb.rpc('report_result_with_disruption', { p_fixture: fixture, p_board: board, p_outcome: outcome, p_url: url || null, p_disrupted_by: disruptedBy || null }));
    },
    async setResultDisruption(fixture, board, disruptedBy) { ok(await sb.rpc('set_result_disruption', { p_fixture: fixture, p_board: board, p_disrupted_by: disruptedBy || null })); },
    async reportCheckedResult(fixture, board, url) { return checkedCall({ fixtureId: fixture, board, url }); },
    // The same function checks a tiebreak game (body field "tiebreak" = 0-based game, migration 023).
    async reportCheckedTiebreak(fixture, game, url) { return checkedCall({ fixtureId: fixture, tiebreak: game, url }); },
    async destinySwap(fixture, team, a, b) { ok(await sb.rpc('destiny_swap', { p_fixture: fixture, p_team: team, p_a: a, p_b: b })); },
    async setTiebreakPlayer(fixture, team, game, person) { ok(await sb.rpc('set_tiebreak_player', { p_fixture: fixture, p_team: team, p_game: game, p_person: person })); },
    async reportTiebreak(fixture, game, outcome, disruptedBy) {
      if (disruptedBy === undefined) ok(await sb.rpc('report_tiebreak', { p_fixture: fixture, p_game: game, p_outcome: outcome }));
      else ok(await sb.rpc('report_tiebreak_with_disruption', { p_fixture: fixture, p_game: game, p_outcome: outcome, p_disrupted_by: disruptedBy || null }));
    },
    async setTiebreakDisruption(fixture, game, disruptedBy) { ok(await sb.rpc('set_tiebreak_disruption', { p_fixture: fixture, p_game: game, p_disrupted_by: disruptedBy || null })); },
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
    // Vice-captain volunteering (migration 018). The vice-captain may only clear himself with setVice(team, null).
    async volunteerVice(teamId, on) { ok(await sb.rpc('volunteer_vice', { p_team: teamId, p_on: !!on })); },
    async setVice(teamId, personId) { ok(await sb.rpc('set_vice', { p_team: teamId, p_person: personId || null })); },
    async viceVolunteers(teamId) { return ok(await sb.rpc('vice_volunteer_list', { p_team: teamId })) || []; },
    // Team rename (migration 019): the captain once, a host any number of times. Returns the saved name.
    async renameTeam(teamId, name) { return ok(await sb.rpc('rename_team', { p_team: teamId, p_name: name })); },
    async setBonus(seasonId, teamId, battle, place) {
      if (!place) ok(await sb.from('bonus').delete().eq('team_id', teamId).eq('battle', battle));
      else ok(await sb.from('bonus').upsert({ season_id: seasonId, team_id: teamId, battle, place }));
    },
    // Season entries (migration 014 / 027). entryList requires sign-in and masks non-host columns.
    async entryList(seasonId) { return ok(await sb.rpc('entry_list', { p_season: seasonId })) || []; },
    async myEntry(seasonId) {
      const [rowRes, benchRes] = await Promise.all([
        sb.rpc('my_entry', { p_season: seasonId }),
        Promise.resolve(sb.rpc('my_bench', { p_season: seasonId })).then(r => r, () => ({ data: false })),
      ]);
      const row = (ok(rowRes) || [])[0] || null;
      return row ? { ...row, is_bench: !!benchRes?.data } : null;
    },
    async joinSeason(seasonId, captain, host, hash) { ok(await sb.rpc('join_season', { p_season: seasonId, p_captain: !!captain, p_host: !!host, p_rules_hash: hash })); },
    async leaveSeason(seasonId) { ok(await sb.rpc('leave_season', { p_season: seasonId })); },
    async joinBench(seasonId, hash) { ok(await sb.rpc('join_bench', { p_season: seasonId, p_rules_hash: hash })); },
    async withdrawBench(seasonId) { ok(await sb.rpc('withdraw_bench', { p_season: seasonId })); },
    async notifySeasonOpen(seasonId) {
      try {
        const { data, error } = await sb.functions.invoke('notify-season-open', { body: { seasonId } });
        if (error) return { ok: false, reason: error.message || 'Notification function unavailable.' };
        return data || { ok: true };
      } catch (e) { return { ok: false, reason: e.message || String(e) }; }
    },
    async setEntries(seasonId, open) { ok(await sb.rpc('set_entries', { p_season: seasonId, p_open: !!open })); },
    async setTeamCount(seasonId, n) { ok(await sb.rpc('set_team_count', { p_season: seasonId, p_n: n })); },
    async declineTeam(seasonId) { ok(await sb.rpc('decline_team', { p_season: seasonId })); },
    async entryExport(seasonId) { return ok(await sb.rpc('entry_export', { p_season: seasonId })) || []; },
    async setEntriesDeadline(seasonId, closeAt, open = false) {
      ok(await sb.rpc('set_entries_deadline', { p_season: seasonId, p_close_at: closeAt || null, p_open: !!open }));
    },
    async setEntrySelected(seasonId, personId, selected) {
      ok(await sb.rpc('set_entry_selected', { p_season: seasonId, p_person: personId, p_selected: selected }));
    },
    async resetEntrySelection(seasonId) {
      ok(await sb.rpc('reset_entry_selection', { p_season: seasonId }));
    },
    async hostAddEntry(seasonId, p) {
      return ok(await sb.rpc('host_add_entry', {
        p_season: seasonId,
        p_name: p.name ?? null,
        p_email: p.email ?? null,
        p_lichess: p.lichess ?? null,
        p_chesscom: p.chesscom ?? null,
        p_telegram: p.telegram ?? null,
        p_captain: !!p.captain,
        p_host: !!p.host,
        p_rules_hash: p.rulesHash ?? null,
        p_person_id: p.personId ?? null,
      }));
    },
    async hostEntryPool(seasonId) {
      const [rowsR, sR] = await Promise.all([
        sb.rpc('host_entry_pool', { p_season: seasonId }),
        sb.from('seasons').select('price_bands').eq('id', seasonId).single(),
      ]);
      const rows = ok(rowsR) || [];
      const bands = (sR.error ? null : sR.data?.price_bands) || R.DEFAULT_BANDS;
      return rows.map(r => ({ ...r, band_price: r.rank != null ? R.bandPrice(r.rank, bands) : null }));
    },
    async hostUnenteredPeople(seasonId) {
      return ok(await sb.rpc('host_unentered_people', { p_season: seasonId })) || [];
    },
    // Seeding (migration 016 / 027). Reads work without sign-in; host actions are logged in seed_log.
    async seedTable(sid) {
      const [rowsR, ovR, sR] = await Promise.all([
        sb.rpc('seed_table', { p_season: sid }),
        sb.from('season_seeds').select('person_id,base_price_override,base_price_override_reason').eq('season_id', sid),
        sb.from('seasons').select('s_tier_count,price_bands').eq('id', sid).single(),
      ]);
      const rows = ok(rowsR) || [];
      const ovMap = new Map((ovR.error ? [] : ovR.data || []).map(x => [x.person_id, x]));
      const sTier = Number(sR.error ? 0 : (sR.data?.s_tier_count ?? 0)) || 0;
      const bands = (sR.error ? null : sR.data?.price_bands) || R.DEFAULT_BANDS;
      return rows.map(r => {
        const ov = ovMap.get(r.person_id);
        return {
          ...r,
          band_price: R.bandPrice(r.rank, bands),
          base_price_override: ov?.base_price_override ?? null,
          base_price_override_reason: ov?.base_price_override_reason ?? null,
          s_tier: r.pot === 'A' && sTier > 0 && r.rank <= sTier,
        };
      });
    },
    async seasonPlayers(sid) {
      const seedP = this.seedTable(sid).catch(e => {
        if (e?.code === '42883' || e?.code === 'PGRST202') return [];
        throw e;
      });
      const [seedRes, spRes, teamRes] = await Promise.all([
        seedP,
        sb.from('season_players').select('team_id,pot,left_round,person:people(id,name,lichess)').eq('season_id', sid).then(ok),
        sb.from('teams').select('id,name').eq('season_id', sid).then(ok),
      ]);
      const teamMap = new Map((teamRes || []).map(t => [t.id, t.name]));
      const spByPerson = new Map((spRes || []).filter(x => x.person).map(x => [x.person.id, x]));
      const out = [], seen = new Set();
      for (const r of seedRes) {
        seen.add(r.person_id);
        const sp = spByPerson.get(r.person_id);
        out.push({
          person_id: r.person_id, rank: r.rank ?? null, name: r.name, lichess: r.lichess || '',
          pot: r.pot || sp?.pot || '', s_tier: !!r.s_tier, base_price: r.base_price ?? null,
          team: sp ? (teamMap.get(sp.team_id) || '') : '', is_me: !!r.is_me,
        });
      }
      for (const sp of spRes || []) {
        if (!sp.person || seen.has(sp.person.id)) continue;
        seen.add(sp.person.id);
        out.push({
          person_id: sp.person.id, rank: null, name: sp.person.name, lichess: sp.person.lichess || '',
          pot: sp.pot || '', s_tier: false, base_price: null,
          team: teamMap.get(sp.team_id) || '', is_me: false,
        });
      }
      if (!seedRes.length) out.sort((a, b) => (a.pot || 'Z').localeCompare(b.pot || 'Z') || a.name.localeCompare(b.name));
      return out;
    },
    async seedTeams(sid) { return ok(await sb.rpc('seed_teams', { p_season: sid })) || []; },
    async seedCheck(sid) { return ok(await sb.rpc('seed_start_check', { p_season: sid })) || []; },
    async seedOffsets(sid) { return ok(await sb.rpc('seed_offsets_live', { p_season: sid })) || null; },
    async seedLog(sid) { return ok(await sb.from('seed_log').select('*').eq('season_id', sid).order('id', { ascending: false })) || []; },
    async seedSaveRatings(sid, rows) { return ok(await sb.rpc('seed_save_ratings', { p_season: sid, p_rows: rows })); },
    // Player stats (migration 040). Before the migration runs: an empty list marked missing, so the app shows nothing new.
    async playerStats(personIds) {
      const out = [];
      for (let k = 0; k < personIds.length; k += 150) {
        const { data, error } = await sb.from('player_stats').select('*').in('person_id', personIds.slice(k, k + 150));
        if (error) {
          if (['42P01', 'PGRST205'].includes(error.code) || /player_stats.*(does not exist|schema cache)/i.test(error.message)) return Object.assign([], { missing: true });
          throw new Error(error.message);
        }
        out.push(...data);
      }
      return out;
    },
    async savePlayerStats(sid, rows) { return ok(await sb.rpc('save_player_stats', { p_season: sid, p_rows: rows })); },
    // Graphical auction player profiles (migration 043). Before the migration runs: empty list marked missing.
    async playerProfiles(personIds) {
      const out = [];
      for (let k = 0; k < personIds.length; k += 150) {
        const { data, error } = await sb.from('player_profiles').select('*').in('person_id', personIds.slice(k, k + 150));
        if (error) {
          if (['42P01', 'PGRST205'].includes(error.code) || /player_profiles.*(does not exist|schema cache)/i.test(error.message)) return Object.assign([], { missing: true });
          throw new Error(error.message);
        }
        out.push(...(data || []));
      }
      return out;
    },
    async playerProfileIds(personIds) {
      const out = [];
      for (let k = 0; k < personIds.length; k += 150) {
        const { data, error } = await sb.from('player_profiles').select('person_id').in('person_id', personIds.slice(k, k + 150));
        if (error) {
          if (['42P01', 'PGRST205'].includes(error.code) || /player_profiles.*(does not exist|schema cache)/i.test(error.message)) return Object.assign([], { missing: true });
          throw new Error(error.message);
        }
        out.push(...(data || []).map(x => x.person_id));
      }
      return out;
    },
    async savePlayerProfiles(sid, rows) { return ok(await sb.rpc('save_player_profiles', { p_season: sid, p_rows: rows })); },
    async seedOverride(sid, personId, rating, reason) { ok(await sb.rpc('seed_override', { p_season: sid, p_person: personId, p_rating: rating, p_reason: reason })); },
    async seedBasePriceOverride(sid, personId, price, reason = null, log = true) {
      ok(await sb.rpc('seed_base_price_override', { p_season: sid, p_person: personId, p_price: price, p_reason: reason || null, p_log: !!log }));
    },
    async seedOverrideBulk(sid, rows) { return ok(await sb.rpc('seed_override_bulk', { p_season: sid, p_rows: rows })); },
    async seedFreeze(sid, on, reason) { ok(await sb.rpc('seed_freeze', { p_season: sid, p_on: !!on, p_reason: reason || null })); },
    async seedSettings(sid, pots, bands, walletAb, walletCd, sTier = null) {
      ok(await sb.rpc('seed_settings', { p_season: sid, p_pots: pots, p_bands: bands, p_wallet_ab: walletAb, p_wallet_cd: walletCd }));
      if (sTier != null) ok(await sb.rpc('seed_set_s_tier', { p_season: sid, p_count: sTier }));
    },
    async seedPickCaptain(sid, personId, pick) { ok(await sb.rpc('seed_pick_captain', { p_season: sid, p_person: personId, p_pick: !!pick })); },
    async seedAnswerCaptain(sid, accept) { ok(await sb.rpc('seed_answer_captain', { p_season: sid, p_accept: !!accept })); },
    // Auction (migration 017, phases 3 and 4). auctionState advances the server clock and returns everything a screen needs;
    // null = no auction teams yet. Writes go only through the functions; every step is in auction_log.
    async auctionState(sid) { return ok(await sb.rpc('auction_state', { p_season: sid })); },
    // The public board (migration 041). Read-only: it never advances the clock.
    async auctionBoard(sid) {
      const { data, error } = await sb.rpc('auction_board', { p_season: sid });
      if (error) throw Object.assign(new Error(error.message), { unavailable: error.code === 'PGRST202' || /could not find the function/i.test(error.message) });
      return data;
    },
    async auctionList() { return ok(await sb.from('auctions').select('season_id,status,created_at,ended_at')) || []; },
    async auctionLog(sid) { return ok(await sb.from('auction_log').select('*').eq('season_id', sid).order('id', { ascending: true })) || []; },
    async auctionPlayers(sid) { return ok(await sb.from('auction_players').select('person_id, pot, rank, r2_eligible').eq('season_id', sid)) || []; },
    async auctionTeams(sid) { return ok(await sb.from('auction_teams').select('team_id, idx').eq('season_id', sid)) || []; },
    async auctionCreateTeams(sid) { ok(await sb.rpc('auction_create_teams', { p_season: sid })); },
    async auctionUndoTeams(sid, reason) { ok(await sb.rpc('auction_undo_teams', { p_season: sid, p_reason: reason })); },
    async auctionStart(sid) { ok(await sb.rpc('auction_start', { p_season: sid })); },
    async auctionPause(sid, on) { ok(await sb.rpc('auction_pause', { p_season: sid, p_on: !!on })); },
    async auctionNext(sid, afterLot) { ok(await sb.rpc('auction_next', { p_season: sid, p_after_lot: afterLot })); },
    async auctionUndo(sid, reason) { ok(await sb.rpc('auction_undo', { p_season: sid, p_reason: reason })); },
    async auctionBid(sid, teamId, amount) { ok(await sb.rpc('auction_bid', { p_season: sid, p_team: teamId, p_amount: amount })); },
    async auctionPick(sid, teamId, personId) { ok(await sb.rpc('auction_pick', { p_season: sid, p_team: teamId, p_person: personId })); },
    async auctionResolveStuck(sid, teamId, personId, reason) { ok(await sb.rpc('auction_resolve_stuck', { p_season: sid, p_team: teamId, p_person: personId, p_reason: reason })); },
    async auctionReset(sid, reason) { ok(await sb.rpc('auction_reset', { p_season: sid, p_reason: reason })); },
    // Realtime: fn() runs on every change of the season's auctions row. status(true|false) follows the connection.
    // Returns an unsubscribe function.
    auctionListen(sid, fn, status) {
      const ch = sb.channel('auction-' + sid).on('postgres_changes', { event: '*', schema: 'public', table: 'auctions', filter: `season_id=eq.${sid}` }, () => fn()).subscribe(s => status?.(s === 'SUBSCRIBED'));
      return () => sb.removeChannel(ch);
    },
    async contacts(seasonId) {
      const ps = ok(await sb.from('season_players').select('person_id').eq('season_id', seasonId)).map(x => x.person_id);
      if (!ps.length) return {};
      const rows = ok(await sb.from('person_contacts').select('*').in('person_id', ps));
      return Object.fromEntries(rows.map(r => [r.person_id, r.email || '']));
    },
  };
}

// ------------------------------------------------------------------ Demo (browser only)

const KEY = 'spl-desk-demo-v13';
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
    substitutions: [], slots: [], results: [], bonus: [], tiebreaks: [], destiny_swaps: [], entries: [], season_seeds: [], seed_log: [],
    auctions: [], auction_secrets: [], auction_teams: [], auction_players: [], auction_bids: [], auction_log: [] };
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
      playoff_format: 'page', playoff_teams: 4, destiny_swaps: 2, playoff_board_points: [4, 3.5, 3, 2.5, 2, 2], n_teams: null, team_size: 6, legs: 1, league_boards: 4, s_tier_count: 0, bot_enabled: false };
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
    playoff_format: 'page', playoff_teams: 4, destiny_swaps: 2, playoff_board_points: [4, 3.5, 3, 2.5, 2, 2], n_teams: 8, team_size: 6, legs: 1, league_boards: 4, s_tier_count: 0, bot_enabled: false,
    entries_open: true, entries_closed_at: null, entries_close_at: null, declined_teams: null, time_control: '15+10',
    seed_frozen_at: null, seed_offsets: null, pot_sizes: null, price_bands: R.DEFAULT_BANDS.map(b => [...b]), wallet_ab: null, wallet_cd: null };
  db.seasons.push(s4);
  const t0 = Date.now() - 60 * 3600e3, g4 = rng(2026);
  for (let n = 1; n <= 56; n++) {
    const id = uid();
    db.people.push({ id, name: 'Demo Player ' + n, lichess: 'demoplayer' + n, chesscom: 'demoplayer' + n, sample: true, actor: [1, 49, 55].includes(n) });
    db.contacts.push({ person_id: id, email: `demo${n}@example.com`, telegram: 'demo' + n });
    db.entries.push({ season_id: s4.id, person_id: id, entered_at: new Date(t0 + n * 3600e3).toISOString(), captain_volunteer: n % 7 === 0 || n === 48, host_volunteer: n === 20,
      rules_hash: '00000000', rules_at: new Date(t0 + n * 3600e3).toISOString(), withdrawn_at: null, selected: null,
      captain_pick: n === 1 ? 'asked' : null, captain_pick_at: n === 1 ? new Date(t0 + 57 * 3600e3).toISOString() : null });
    db.season_seeds.push(sampleSeed(s4.id, id, n, g4));
  }
  return db;
}

// opts.storage and opts.db: a private demo league (board.html?demo=play), so the saved demo data stays as it is.
export function demoStore(opts = {}) {
  const box = () => opts.storage || localStorage;
  let db = opts.db;
  if (!db) try { db = JSON.parse(box().getItem(KEY)); } catch { db = null; }
  // Tables added after a browser saved its demo data, and tables demoSeed() does not create: add them empty.
  // reset() runs this too (UI-15: without it every loadSeason() after Reset demo threw).
  const fill = d => {
    d.tiebreaks ||= []; d.destiny_swaps ||= []; d.replacements ||= []; d.entries ||= []; d.vice_volunteers ||= []; d.team_renames ||= []; d.season_seeds ||= []; d.seed_log ||= []; d.player_stats ||= []; d.player_profiles ||= [];
    ['auctions', 'auction_secrets', 'auction_teams', 'auction_players', 'auction_bids', 'auction_log'].forEach(t => { d[t] ||= []; });
    d.hosts.forEach(h => { if (h.season_id === undefined) { h.season_id = null; h.permanent = true; } });
    return d;
  };
  if (!db || !db.seasons) db = demoSeed();
  fill(db);
  let actAs = 'admin';
  try { actAs = box().getItem(KEY + '-as') || 'admin'; } catch { /* private mode */ }
  const save = () => { try { box().setItem(KEY, JSON.stringify(db)); box().setItem(KEY + '-as', actAs); } catch { /* ignore */ } };
  // Another tab can change the saved demo data; the board reads it again before each look.
  const refresh = () => {
    if (opts.db || opts.storage) return;
    try { const d = JSON.parse(box().getItem(KEY)); if (d?.seasons) db = fill(d); } catch { /* keep the data in memory */ }
  };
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
  // league boards any even count 4..team_size, one league board point per league board (equal W/B split),
  // one playoff board point per player (equal W/B split).
  const shapeCheck = (s, checkSplit = true, checkLeagueSplit = true) => {
    const { n_teams: n, team_size: size = 6, legs = 1, league_boards: lb = 4 } = s;
    if (n != null && !(Number.isInteger(n) && n >= 4 && n <= 30)) fail('The number of teams must be from 4 to 30.');
    if (!(Number.isInteger(size) && size >= 4 && size <= 12 && size % 2 === 0)) fail('Players per team must be even, from 4 to 12.');
    if (legs !== 1 && legs !== 2) fail('League legs must be 1 (single round robin) or 2 (double round robin).');
    if (!leagueBoardOptions(size).includes(lb)) fail(`League boards must be ${leagueBoardOptions(size).join(', ')} for ${size} players.`);
    if (s.board_points.length !== lb) fail(`The league needs ${lb} board points, one for each league board.`);
    if (s.board_points.some(x => !(typeof x === 'number' && x >= 0 && x <= 20 && Number.isInteger(x * 2)))) fail('Each league board point is from 0 to 20, in steps of 0.5.');
    if (checkLeagueSplit) {
      const lSplitErr = playoffSplitError(s.board_points);
      if (lSplitErr) fail(lSplitErr);
    }
    if (s.playoff_board_points.length !== size) fail(`The playoffs need ${size} board points, one for each player.`);
    // Migration 020: each playoff board point is from 0 to 20, in steps of 0.5.
    if (s.playoff_board_points.some(x => !(typeof x === 'number' && x >= 0 && x <= 20 && Number.isInteger(x * 2)))) fail('Each playoff board point is from 0 to 20, in steps of 0.5.');
    // Migration 024 (PO-6): playoff board points must split equally between White and Black boards.
    if (checkSplit) {
      const splitErr = playoffSplitError(s.playoff_board_points);
      if (splitErr) fail(splitErr);
    }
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
    const s = db.seasons.find(x => x.id === sid);
    if (!s) return [];
    const list = [...activeEntries(sid)].sort((a, b) => (a.is_bench ? 1 : 0) - (b.is_bench ? 1 : 0));
    const mainCount = list.filter(x => !x.is_bench).length;
    const st = entryStatus(mainCount, s.n_teams ?? 0, s.team_size ?? 6, s.declined_teams, R.entriesClosed(s));
    return list.map((e, k) => {
      const pos = k + 1;
      const status = e.is_bench ? 'waiting' : e.selected === true ? 'in' : e.selected === false ? 'waiting' : st.status(pos);
      return { e, p: db.people.find(x => x.id === e.person_id), pos, status };
    });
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

  const conflictsOf = (email, lichess, chesscom) => {
    const em = email.trim().toLowerCase(), li = lichess.trim().toLowerCase(), cc = String(chesscom ?? '').trim().toLowerCase() || null, m = [];
    const owner = p => p && db.contacts.find(c => c.person_id === p.id)?.email;
    const pl = db.people.find(p => p.lichess === li), pc = cc ? db.people.find(p => p.chesscom === cc) : null;
    if (owner(pl) && owner(pl) !== em) m.push(`The Lichess ID "${li}" is already registered with another email address.`);
    if (owner(pc) && owner(pc) !== em) m.push(`The Chess.com ID "${cc}" is already registered with another email address.`);
    if (!m.length && pl && pc && pl !== pc) m.push(`The Chess.com ID "${cc}" is already registered to a different player than the Lichess ID "${li}".`);
    const mine = db.people.find(p => owner(p) === em);
    if (mine && (mine.lichess !== li || (cc && mine.chesscom && mine.chesscom !== cc))) m.push('This email address is already registered with a different Lichess or Chess.com ID.');
    return m;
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
    async resetPassword() { fail('Demo mode: password reset emails are not sent in demo mode.'); },
    async updatePassword(password) {
      if (!password || String(password).length < 8) fail('Choose a password of at least 8 characters.');
      return { ok: true };
    },
    async signOut() { actAs = 'guest'; save(); },
    onAuth() {},
    reset() { db = fill(demoSeed()); save(); },
    // Same checks as registration_conflicts() in the database.
    async registrationConflicts(email, lichess, chesscom) { return conflictsOf(email, lichess, chesscom); },
    // Demo: registers at once and acts as the new player (no email is sent).
    async register(r) {
      const c = await this.registrationConflicts(r.email, r.lichess, r.chesscom);
      if (c.length) fail(c.join(' '));
      if ('password' in r && r.password != null && String(r.password).length < 8) fail('Choose a password of at least 8 characters.');
      const em = r.email.trim().toLowerCase(), li = r.lichess.trim().toLowerCase(), cc = String(r.chesscom ?? '').trim().toLowerCase() || null;
      let p = db.people.find(x => db.contacts.find(k => k.person_id === x.id)?.email === em) || db.people.find(x => x.lichess === li) || (cc && db.people.find(x => x.chesscom === cc));
      if (!p) { p = { id: uid(), name: r.name.trim(), lichess: li, chesscom: cc }; db.people.push(p); } else Object.assign(p, { name: r.name.trim(), lichess: li, chesscom: cc || p.chesscom || null });
      let k = db.contacts.find(x => x.person_id === p.id);
      if (!k) { k = { person_id: p.id }; db.contacts.push(k); }
      k.email = em; if (r.telegram) k.telegram = r.telegram.replace(/^@/, '');
      actAs = p.id; save();
      return { signedIn: true };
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
        renames: db.team_renames.filter(x => x.season_id === id),
        hostIds: actAs === 'guest' ? [] : [...new Set(db.season_players.filter(x => x.season_id === id && personHosts(id, x.person_id)).map(x => x.person_id))],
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
      // Result lock (decided 2027-01-02): a board with a result keeps its player, for hosts too.
      const locked = l && db.results.filter(x => x.fixture_id === fid && x.board < boards.length && (l.boards[x.board] || null) !== (boards[x.board] || null)).map(x => x.board);
      if (locked?.length) fail(`Board ${Math.min(...locked) + 1} already has a result. A host must delete the result first.`);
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
      if ((s.league_boards ?? 4) >= (s.team_size ?? 6)) {
        if ((s.team_size ?? 6) <= 4) fail('Substitutions are not used in 4-player seasons: every lineup is 2 A/B + 2 C/D.');
        fail(`Substitutions are not used when all ${s.team_size ?? 6} players play (${(s.league_boards ?? 4) / 2} A/B + ${(s.league_boards ?? 4) / 2} C/D).`);
      }
      if (!(hostOf(fid) || isCaptain(team))) fail('Only the team captain or a host can substitute.');
      guard(f);
      if (!hostOf(fid) && !isRevealed(f)) fail('Before the deadline, change the lineup itself. Substitutions start at 23:30 on the deadline day.');
      if (!db.lineups.some(x => x.fixture_id === fid && x.team_id === team)) fail('There is no lineup to change.');
      if (board < 0 || board >= (s.league_boards ?? 4)) fail('Pick a board.');
      if (db.results.some(x => x.fixture_id === fid && x.board === board)) fail(`Board ${board + 1} already has a result. A host must delete the result first.`);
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
    async reportResult(fid, board, outcome, url, disruptedBy) {
      const f = fixture(fid);
      if (!hostOf(fid)) fail('Paste the Lichess game link. The app checks the game and saves the result.');
      if (board < 0 || board > (isPO(f) ? (seasonOf(f).team_size ?? 6) : (seasonOf(f).league_boards ?? 4)) - 1) fail('Pick a board.');
      guard(f);
      if (nLineups(fid) !== 2) fail('Both lineups must be in first.');
      if (db.lineups.some(l => l.fixture_id === fid && !l.boards[board])) fail('There is no game on this board.');
      if (!hostOf(fid) && !resultsOpen({ rounds: { [f.round]: { day2: roundOf(f)?.day2 } } }, f.round))
        fail('Results closed at 23:00 on the second playing day. Ask a host to record this result.');
      if (!(hostOf(fid) || isCaptain(f.home_team) || isCaptain(f.away_team) || db.lineups.some(l => l.fixture_id === fid && l.boards[board] === meId())))
        fail('Only the two players, their captains or a host can record this result.');
      if (url && !/^https:\/\/lichess\.org\//.test(url)) fail('The game link must start with https://lichess.org/');
      if (disruptedBy) {
        if (f.round < 0) fail('Mock rounds do not count disruption claims.');
        if (disruptedBy !== f.home_team && disruptedBy !== f.away_team) fail('Pick one of the two teams in this match.');
      }
      const old = db.results.find(x => x.fixture_id === fid && x.board === board);
      db.results = db.results.filter(x => x !== old);
      if (outcome) {
        db.results.push({ fixture_id: fid, board, outcome, game_url: url || (!old?.game_id ? old?.game_url : null) || null, source: 'app',
          disrupted_by: disruptedBy === undefined ? (old?.disrupted_by || null) : (disruptedBy || null) });
      }
      save();
    },
    async setResultDisruption(fid, board, disruptedBy) {
      const f = fixture(fid);
      if (!hostOf(fid)) fail('Only a host can mark a disrupted game.');
      if (board < 0 || board > (isPO(f) ? (seasonOf(f).team_size ?? 6) : (seasonOf(f).league_boards ?? 4)) - 1) fail('Pick a board.');
      if (disruptedBy) {
        if (f.round < 0) fail('Mock rounds do not count disruption claims.');
        if (disruptedBy !== f.home_team && disruptedBy !== f.away_team) fail('Pick one of the two teams in this match.');
      }
      const row = db.results.find(x => x.fixture_id === fid && x.board === board) || fail('Save a result first before marking it as disrupted.');
      row.disrupted_by = disruptedBy || null;
      save();
    },
    // Same checks as report_result() and the Edge Function report-result (migration 022). The demo reads the game from Lichess in the browser.
    async reportCheckedResult(fid, board, url) {
      const f = fixture(fid), s = seasonOf(f);
      if (board < 0 || board > (isPO(f) ? (s.team_size ?? 6) : (s.league_boards ?? 4)) - 1) fail('Pick a board.');
      if (!meId()) fail('Sign in first.');
      guard(f);
      if (nLineups(fid) !== 2) fail('Both lineups must be in first.');
      if (db.lineups.some(l => l.fixture_id === fid && !l.boards[board])) fail('There is no game on this board.');
      if (!resultsOpen({ rounds: { [f.round]: { day2: roundOf(f)?.day2 } } }, f.round))
        fail('Results closed at 23:00 on the second playing day. Ask a host to record this result.');
      const out = await reportCore({ fixtureId: fid, board, url }, {
        personId: meId(),
        loadBoard: async () => buildBoard({ fixture: f, season: s, round: roundOf(f) || null, lineups: db.lineups.filter(l => l.fixture_id === fid), people: db.people }, board),
        fetchGame: createLichessFetcher({ fetchImpl: globalThis.fetch }),
        record: async a => {
          if (db.results.some(x => x.game_id === a.gameId && !(x.fixture_id === fid && x.board === board))) return { error: 'This Lichess game is already saved as another result.' };
          // Same rule as record_checked_result(): never replace a host's result or a result from another game.
          const old = db.results.find(x => x.fixture_id === fid && x.board === board);
          if (old && !old.game_id) return { error: 'This board already has a result that was not checked on Lichess. Ask a host to change it.' };
          if (old && old.game_id !== a.gameId) return { error: 'This board already has a result from another Lichess game. Ask a host to change it.' };
          db.results = db.results.filter(x => !(x.fixture_id === fid && x.board === board));
          db.results.push({ fixture_id: fid, board, outcome: a.outcome, game_url: a.url, game_id: a.gameId, checked_at: new Date().toISOString(), source: 'app', disrupted_by: old?.disrupted_by || null });
          save();
          return {};
        },
      });
      if (!out.ok) fail(out.reason);
      return out;
    },
    // Same checks as the seasons table constraints and triggers in the database (migration 008 / 027).
    async createSeason(row) {
      needAdmin();
      if (db.seasons.some(s => s.slug === row.slug)) fail('A season with that short name already exists.');
      const ts = row.team_size ?? 6;
      const lb = row.league_boards ?? defaultLeagueBoards(ts);
      const s = { id: uid(), status: 'setup', late_penalty: 2, board_min: 1, board_points: defaultLeaguePoints(lb), bonus_places: [4, 4, 2, 2, 1, 1, 0, 0], scoring_mode: 'board', notes: '', created_at: new Date().toISOString(),
        playoff_format: 'page', playoff_teams: 4, destiny_swaps: 2, n_teams: null, team_size: ts, legs: 1, league_boards: lb, entries_open: false, entries_closed_at: null, entries_close_at: null, declined_teams: null, time_control: '10+5',
        seed_frozen_at: null, seed_offsets: null, pot_sizes: null, price_bands: R.DEFAULT_BANDS.map(b => [...b]), wallet_ab: null, wallet_cd: null, s_tier_count: 0, bot_enabled: false, ...row };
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
      if (['n_teams', 'team_size'].some(k => k in patch && (patch[k] ?? null) !== (s0[k] ?? dflt[k] ?? null)) && db.auctions.some(x => x.season_id === id))
        fail('The number of teams and the players per team are fixed while the auction teams exist. Undo the teams or reset the auction first.');
      if ('board_points' in patch && JSON.stringify(patch.board_points) !== JSON.stringify(s0.board_points) && s0.status !== 'setup') fail('The season has started, so the league board points are fixed.');
      if ('scoring_mode' in patch && patch.scoring_mode !== (s0.scoring_mode || 'board') && s0.status !== 'setup') fail('The season has started, so the scoring mode is fixed.');
      const next = { ...s0, ...patch };
      if (next.status === 'completed' && s0.status !== 'completed') next.bot_enabled = false;
      // Migration 020: the playoff board points lock when the first playoff match of the season exists.
      if ('playoff_board_points' in patch && JSON.stringify(patch.playoff_board_points) !== JSON.stringify(s0.playoff_board_points)
        && db.fixtures.some(f => f.season_id === id && isPO(f))) fail('The playoffs have started, so the playoff board points are fixed.');
      // Migration 026: the playoff format locks when the first playoff match of the season exists.
      const poFmtChanged = (
        ('playoff_format' in patch && (patch.playoff_format ?? null) !== (s0.playoff_format ?? null)) ||
        ('playoff_teams' in patch && Number(patch.playoff_teams) !== Number(s0.playoff_teams)) ||
        ('destiny_swaps' in patch && Number(patch.destiny_swaps) !== Number(s0.destiny_swaps))
      );
      if (poFmtChanged && db.fixtures.some(f => f.season_id === id && isPO(f)))
        fail('The playoffs have started, so the playoff format is fixed.');
      // As the database trigger: a new team size without new playoff board points gets the default points, and a team size
      // that no longer fits the league boards resets to defaultLeagueBoards. New league boards without new board points get the default.
      if ('team_size' in patch && patch.team_size !== (s0.team_size ?? 6)) {
        if (!('league_boards' in patch) && !leagueBoardOptions(next.team_size).includes(next.league_boards ?? 4)) next.league_boards = defaultLeagueBoards(next.team_size);
        if (!('playoff_board_points' in patch)) next.playoff_board_points = defaultPlayoffPoints(next.team_size);
      }
      if ((next.league_boards ?? 4) !== (s0.league_boards ?? 4) && !('board_points' in patch)) next.board_points = defaultLeaguePoints(next.league_boards);
      const pbpChanged = JSON.stringify(next.playoff_board_points) !== JSON.stringify(s0.playoff_board_points);
      const bpChanged = JSON.stringify(next.board_points) !== JSON.stringify(s0.board_points);
      shapeCheck(next, pbpChanged, bpChanged);
      Object.assign(s0, next); save();
    },
    async startSeason(id) {
      needAdmin();
      const s = db.seasons.find(x => x.id === id);
      if (s.status !== 'setup') fail('Only a season in setup can be started.');
      if (db.auctions.some(x => x.season_id === id && x.status !== 'done')) fail('Finish the auction first.');
      if (!db.fixtures.some(f => f.season_id === id && f.round >= 0 && !isPO(f))) fail('Generate the fixtures first.');
      if (db.rounds.some(x => x.season_id === id && x.round >= 0 && x.round < PLAYOFF_BASE && (!x.day1 || !x.day2))) fail('Set both playing days of every round first.');
      // Same checks as start_season() in the database: the roster fits the season, and the board minimum is possible.
      const teams = db.teams.filter(t => t.season_id === id);
      const re = rosterShapeError(s, teams.map(t => db.season_players.filter(x => x.team_id === t.id && x.left_round == null)));
      if (re) fail(re);
      const size = s.team_size ?? 6, legs = s.legs ?? 1, top = boardMinLimit(teams.length, size, legs);
      if ((s.board_min ?? 1) * size > legs * (teams.length - 1))
        fail(`A minimum of ${s.board_min} games per board is not possible: each team plays ${legs * (teams.length - 1)} league matches with ${size} players. The highest possible minimum is ${top}.`);
      db.seasons.forEach(x => { if (x.status === 'active') { x.status = 'completed'; x.bot_enabled = false; } });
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
      ['teams', 'season_players', 'rounds', 'fixtures', 'bonus', 'replacements', 'hosts', 'entries', 'season_seeds', 'seed_log', 'auctions', 'auction_secrets', 'auction_teams', 'auction_players', 'auction_bids', 'auction_log'].forEach(t => (db[t] = db[t].filter(x => x.season_id !== id)));
      ['lineups', 'substitutions', 'slots', 'results', 'tiebreaks', 'destiny_swaps'].forEach(t => (db[t] = db[t].filter(x => !fx.has(x.fixture_id))));
      save();
    },
    async importRoster(sid, rows) {
      needAdmin();
      const season = db.seasons.find(s => s.id === sid);
      if (season.status !== 'setup') fail('The roster can only be replaced while the season is in setup.');
      if (db.auctions.some(x => x.season_id === sid)) fail('The auction sets the teams of this season. Change them in the auction, or undo the teams first.');
      // Same checks as import_roster() in the database: team count, team size and the A/B split of this season.
      const byTeam = new Map();
      rows.forEach(r => { if (!byTeam.has(r.team)) byTeam.set(r.team, []); byTeam.get(r.team).push({ pot: r.pot.toUpperCase() }); });
      const re = rosterShapeError(season, [...byTeam.values()]);
      if (re) fail(re);
      // Same role and email checks as import_roster() in the database (migration 010).
      if (rows.some(r => r.host) && !isAdmin()) fail('Only an organizer can make a player a host in the roster. Remove "host" from the Role column.');
      const ccSeen = new Map();
      for (const r of rows) {
        if (r.captain && r.vice) fail(`${r.name} is marked as captain and vice-captain. Pick one.`);
        const em = (r.email || '').toLowerCase(), li = r.lichess.toLowerCase();
        const other = em && db.contacts.find(c => c.email === em && db.people.find(p => p.id === c.person_id)?.lichess !== li);
        if (other) fail(`The email ${em} already belongs to Lichess ID ${db.people.find(p => p.id === other.person_id).lichess}. One email per player.`);
        if (r.host && !em) fail(`${r.name} is marked as host but has no email. A host signs in with an email.`);
        // Same Chess.com check as import_roster() in the database (migration 021).
        const cc = String(r.chesscom || '').trim().toLowerCase();
        if (cc) {
          if (!/^[a-z0-9_-]{3,25}$/.test(cc)) fail(`The Chess.com ID "${cc}" of ${r.name} is not valid. Use 3 to 25 letters, digits, "_" or "-".`);
          const own = db.people.find(p => p.chesscom === cc);
          if (own && own.lichess !== li) fail(`The Chess.com ID ${cc} already belongs to Lichess ID ${own.lichess}. One Chess.com ID per player.`);
          if (ccSeen.has(cc) && ccSeen.get(cc) !== li) fail(`The Chess.com ID ${cc} is used twice in the roster. One Chess.com ID per player.`);
          ccSeen.set(cc, li);
        }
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
        if (r.chesscom && String(r.chesscom).trim()) p.chesscom = String(r.chesscom).trim().toLowerCase();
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
      const hasRes = [a, b].filter(k => db.results.some(x => x.fixture_id === fid && x.board === k));
      if (hasRes.length) fail(`Board ${Math.min(...hasRes) + 1} already has a result. A host must delete the result first.`);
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
    async reportTiebreak(fid, game, outcome, disruptedBy) {
      const f = fixture(fid), s = seasonOf(f);
      if (!hostOf(fid)) fail('Paste the Lichess game link. The app checks the game and saves the result.');
      guard(f);
      const LG = fullState(s.id), x = LG.fx[fid], P = LG.po;
      if (!isPO(f) || !playoffTied(P, x.r, x.i)) fail('A tiebreak game is played only when a playoff match ends level.');
      const prev = (P.tiebreaks[x.r + '|' + x.i] || []).slice(0, game);
      if (prev.length < game || [...prev].some(y => y?.res !== 'D')) fail(`Tiebreak game ${game + 1} is played only after tiebreak game ${game} is drawn.`);
      if (outcome && !['H', 'D', 'A'].includes(outcome)) fail('Unknown result.');
      if (disruptedBy && disruptedBy !== f.home_team && disruptedBy !== f.away_team) fail('Pick one of the two teams in this match.');
      let g = db.tiebreaks.find(y => y.fixture_id === fid && y.game === game);
      if (!g) { g = { fixture_id: fid, game, home_person: null, away_person: null, outcome: null }; db.tiebreaks.push(g); }
      [['home_person', f.home_team], ['away_person', f.away_team]].forEach(([k, tm]) => {
        if (!g[k]) { const c = tiebreakCandidates(LG, x.r, x.i, LG.tIdx[tm], game); if (c.length === 1) g[k] = c[0].id; }
      });
      if (!g.home_person || !g.away_person) { save(); fail('A captain must pick the tiebreak player first: two or more players share the fewest league games.'); }
      g.outcome = outcome || null;
      g.reported_by = meId(); g.game_id = null; g.checked_at = null; g.game_url = null; g.game_at = null;
      g.disrupted_by = !outcome ? null : disruptedBy === undefined ? (g.disrupted_by || null) : (disruptedBy || null);
      save();
    },
    async setTiebreakDisruption(fid, game, disruptedBy) {
      const f = fixture(fid);
      if (!hostOf(fid)) fail('Only a host can mark a disrupted game.');
      if (!isPO(f)) fail('A tiebreak game is played only in a playoff match.');
      if (game == null || game < 0) fail('Pick a tiebreak game.');
      if (disruptedBy && disruptedBy !== f.home_team && disruptedBy !== f.away_team) fail('Pick one of the two teams in this match.');
      const g = db.tiebreaks.find(y => y.fixture_id === fid && y.game === game && y.outcome);
      if (!g) fail('Save a tiebreak result first before marking it as disrupted.');
      g.disrupted_by = disruptedBy || null;
      save();
    },
    // Same checks as record_checked_tiebreak() and the Edge Function report-result (migration 023). The demo reads the game from Lichess in the browser.
    async reportCheckedTiebreak(fid, game, url) {
      const f = fixture(fid), s = seasonOf(f);
      if (!meId()) fail('Sign in first.');
      guard(f);
      const LG = fullState(s.id), x = LG.fx[fid], P = LG.po;
      if (!isPO(f)) fail('A tiebreak game is played only in a playoff match.');
      const prev0 = (P.tiebreaks[x.r + '|' + x.i] || []).slice(0, game);
      if (!playoffTied(P, x.r, x.i) || prev0.length < game || prev0.some(y => y?.res !== 'D'))
        fail('A tiebreak game is played only when a playoff match ends level and every earlier tiebreak game is drawn.');
      // The same data as tiebreak_pair(): the stored pick, else the only candidate.
      const pair = () => {
        const g = db.tiebreaks.find(y => y.fixture_id === fid && y.game === game);
        const pick = (k, tm) => g?.[k] || (() => { const c = tiebreakCandidates(LG, x.r, x.i, LG.tIdx[tm], game); return c.length === 1 ? c[0].id : null; })();
        return { home_person: pick('home_person', f.home_team), away_person: pick('away_person', f.away_team) };
      };
      const out = await reportTiebreakCore({ fixtureId: fid, game, url }, {
        personId: meId(),
        loadTiebreak: async () => {
          const prev = db.tiebreaks.find(y => y.fixture_id === fid && y.game === game - 1);
          return buildTiebreak({ fixture: f, season: s, round: roundOf(f) || null, pair: pair(), people: db.people, prevAt: prev?.game_at ? Date.parse(prev.game_at) : null }, game);
        },
        fetchGame: createLichessFetcher({ fetchImpl: globalThis.fetch }),
        record: async a => {
          const pr = pair();
          if (!pr.home_person || !pr.away_person) return { error: 'A captain must pick the tiebreak player first: two or more players share the fewest league games.' };
          if (db.results.some(y => y.game_id === a.gameId) || db.tiebreaks.some(y => y.game_id === a.gameId && !(y.fixture_id === fid && y.game === game)))
            return { error: 'This Lichess game is already saved as another result.' };
          let g = db.tiebreaks.find(y => y.fixture_id === fid && y.game === game);
          // Same rule as record_checked_tiebreak(): never replace a host's result or a result from another game.
          if (g?.outcome && !g.game_id) return { error: 'This tiebreak game already has a result that was not checked on Lichess. Ask a host to change it.' };
          if (g?.outcome && g.game_id !== a.gameId) return { error: 'This tiebreak game already has a result from another Lichess game. Ask a host to change it.' };
          if (!g) { g = { fixture_id: fid, game, home_person: null, away_person: null, outcome: null, disrupted_by: null }; db.tiebreaks.push(g); }
          Object.assign(g, { home_person: pr.home_person, away_person: pr.away_person, outcome: a.outcome, reported_by: a.personId,
            game_id: a.gameId, game_url: a.url, game_at: new Date(a.gameAt).toISOString(), checked_at: new Date().toISOString(), disrupted_by: g.disrupted_by ?? null });
          save();
          return {};
        },
      });
      if (!out.ok) fail(out.reason);
      return out;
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
      const t = db.teams.find(x => x.id === teamId);
      const here = id => db.season_players.some(x => x.team_id === teamId && x.person_id === id && x.left_round == null);
      if (captain && !here(captain)) fail('The captain must be a player on the team. A player who left cannot be captain.');
      if (vice && !here(vice)) fail('The vice-captain must be a player on the team. A player who left cannot be vice-captain.');
      if (vice && vice === captain) fail('The captain and the vice-captain must be two different players.');
      if (captain && personHosts(t.season_id, captain)) fail('A host or organizer cannot be a captain.');
      if (vice && personHosts(t.season_id, vice)) fail('A host or organizer cannot be a vice-captain.');
      Object.assign(t, { captain_id: captain || null, vice_captain_id: vice || null }); save();
    },
    // Vice-captain volunteering, same rules and texts as migration 018. A confirmed volunteer's row is deleted;
    // the row of a player who left stays and the list ignores it.
    async volunteerVice(teamId, on) {
      const me = meId(), t = db.teams.find(x => x.id === teamId);
      if (!me) fail('Register as a player first.');
      if (!t) fail('Team not found.');
      if (db.seasons.find(x => x.id === t.season_id).status === 'completed') fail('This season is completed.');
      if (db.auctions.some(x => x.season_id === t.season_id && ['ready', 'live', 'paused'].includes(x.status))) fail('The auction is not finished. Volunteer after the auction.');
      if (!on) { db.vice_volunteers = db.vice_volunteers.filter(x => !(x.team_id === teamId && x.person_id === me)); save(); return; }
      if (!db.season_players.some(x => x.team_id === teamId && x.person_id === me && x.left_round == null)) fail('You are not a player on this team.');
      if (me === t.captain_id) fail('The captain cannot be the vice-captain.');
      if (me === t.vice_captain_id) fail('You are already the vice-captain.');
      if (personHosts(t.season_id, me)) fail('A host or organizer cannot be a vice-captain.');
      if (!db.vice_volunteers.some(x => x.team_id === teamId && x.person_id === me)) db.vice_volunteers.push({ team_id: teamId, person_id: me, created_at: new Date().toISOString() });
      save();
    },
    async setVice(teamId, personId) {
      const me = meId(), t = db.teams.find(x => x.id === teamId), host = isAdmin();
      if (!t) fail('Team not found.');
      if (!host && !me) fail('Register as a player first.');
      if (!host && db.seasons.find(x => x.id === t.season_id).status === 'completed') fail('This season is completed. Only a host can change it.');
      if (!host && me !== t.captain_id && !(!personId && me === t.vice_captain_id)) fail('Only the captain or a host can name the vice-captain. The vice-captain can only step down.');
      if (personId) {
        if (!db.season_players.some(x => x.team_id === teamId && x.person_id === personId && x.left_round == null)) fail('The vice-captain must be a player on the team. A player who left cannot be vice-captain.');
        if (personId === t.captain_id) fail('The captain and the vice-captain must be two different players.');
        if (personHosts(t.season_id, personId)) fail('A host or organizer cannot be a vice-captain.');
      }
      if (db.auctions.some(x => x.season_id === t.season_id && ['ready', 'live', 'paused'].includes(x.status))) fail('The auction sets the teams of this season. Change them in the auction, or undo the teams first.');
      t.vice_captain_id = personId || null;
      if (personId) db.vice_volunteers = db.vice_volunteers.filter(x => !(x.team_id === teamId && x.person_id === personId));
      save();
    },
    // Team rename, same rules and texts as migration 019.
    async renameTeam(teamId, name) {
      const me = meId(), t = db.teams.find(x => x.id === teamId), host = isAdmin();
      const nm = String(name ?? '').trim().replace(/\s+/g, ' ');
      if (!t) fail('Team not found.');
      if (!host) {
        if (!me) fail('Register as a player first.');
        if (me !== t.captain_id) fail('Only the captain or a host can rename the team.');
        if (db.seasons.find(x => x.id === t.season_id).status === 'completed') fail('This season is completed. Only a host can change it.');
        if (db.team_renames.some(x => x.team_id === teamId && x.by_captain)) fail('The captain has already renamed this team once. Ask a host for another change.');
      }
      if (db.auctions.some(x => x.season_id === t.season_id && ['ready', 'live', 'paused'].includes(x.status))) fail('The auction is not finished. Rename the team after the auction.');
      if (nm.length < 3 || nm.length > 25) fail('A team name has 3 to 25 characters.');
      if (!/^[A-Za-z0-9 .&'-]+$/.test(nm)) fail("A team name has only letters, digits, spaces and - ' . &");
      if (nm === t.name) fail('The team already has this name.');
      if (db.teams.some(x => x.season_id === t.season_id && x.id !== teamId && x.name.toLowerCase() === nm.toLowerCase())) fail('Another team in this season has this name.');
      const p = db.people.find(x => x.id === me);
      db.team_renames.push({ id: db.team_renames.length + 1, team_id: teamId, season_id: t.season_id, at: new Date().toISOString(),
        old_name: t.name, new_name: nm, by_person: me || null, by_name: host ? 'Host' : p?.name || 'Host', by_captain: !host });
      t.name = nm; save();
      return nm;
    },
    async viceVolunteers(teamId) {
      const me = meId(), t = db.teams.find(x => x.id === teamId);
      if (!t) return [];
      const all = isAdmin() || (!!me && (me === t.captain_id || me === t.vice_captain_id));
      return db.vice_volunteers.filter(v => v.team_id === teamId && v.person_id !== t.vice_captain_id && (all || v.person_id === me)
        && db.season_players.some(x => x.team_id === teamId && x.person_id === v.person_id && x.left_round == null))
        .map(v => { const p = db.people.find(x => x.id === v.person_id); return { person_id: p.id, name: p.name, lichess: p.lichess, is_me: p.id === me }; });
    },
    async setBonus(sid, teamId, battle, place) {
      needAdmin();
      db.bonus = db.bonus.filter(x => !(x.team_id === teamId && x.battle === battle));
      if (place) db.bonus.push({ season_id: sid, team_id: teamId, battle, place });
      save();
    },
    // Season entries, same rules as migration 014 & 027 (signed-in only; non-hosts see name & time only).
    async entryList(sid) {
      if (actAs === 'guest') fail('Sign in to see who has entered.');
      const host = isAdmin() || personHosts(sid, meId());
      return entryRows(sid).map(({ e, p, pos, status }) => host
        ? ({ pos, person_id: p.id, name: p.name, lichess: p.lichess, entered_at: e.entered_at, captain_volunteer: e.captain_volunteer, host_volunteer: e.host_volunteer, status, is_me: p.id === meId() })
        : ({ pos: null, person_id: null, name: p.name, lichess: null, entered_at: e.entered_at, captain_volunteer: null, host_volunteer: null, status: null, is_me: p.id === meId() }));
    },
    async myEntry(sid) {
      const e = db.entries.find(x => x.season_id === sid && x.person_id === meId());
      if (!e) return null;
      const r = entryRows(sid).find(x => x.e === e);
      return { pos: r?.pos ?? null, status: r?.status ?? 'withdrawn', captain_volunteer: e.captain_volunteer, host_volunteer: e.host_volunteer, rules_hash: e.rules_hash, rules_at: e.rules_at, withdrawn: !!e.withdrawn_at, is_bench: !!e.is_bench };
    },
    async joinBench(sid, hash) {
      const me = meId(), s = db.seasons.find(x => x.id === sid) || fail('Season not found.');
      if (!me) fail('Register as a player first.');
      if (s.status === 'completed') fail(`${s.name} is already completed.`);
      if (s.status === 'setup' && s.entries_open && !R.entriesClosed(s)) fail(`Main registration for ${s.name} is open. Join the season directly.`);
      const teamsExist = db.season_players.some(x => x.season_id === sid);
      if (s.status === 'setup' && !R.entriesClosed(s) && !teamsExist) fail(`Registration for ${s.name} has not opened yet.`);
      if (db.season_players.some(x => x.season_id === sid && x.person_id === me)) fail(`You are already playing in ${s.name}.`);
      const cur = entryRows(sid).find(x => x.p?.id === me);
      if (cur?.status === 'in') fail(`You are already entered in ${s.name}.`);
      if (!hash || !/^[0-9a-f]{8,64}$/.test(hash)) fail('Read and accept the rules first.');
      const e = db.entries.find(x => x.season_id === sid && x.person_id === me), now = new Date().toISOString();
      if (!e) db.entries.push({ season_id: sid, person_id: me, entered_at: now, captain_volunteer: false, host_volunteer: false, rules_hash: hash, rules_at: now, withdrawn_at: null, selected: null, is_bench: true });
      else if (e.withdrawn_at) Object.assign(e, { entered_at: now, withdrawn_at: null, captain_volunteer: false, host_volunteer: false, captain_pick: null, captain_pick_at: null, selected: null, is_bench: true, rules_hash: hash, rules_at: now });
      else Object.assign(e, { is_bench: true, selected: null, captain_volunteer: false, host_volunteer: false, captain_pick: null, captain_pick_at: null, rules_at: e.rules_hash === hash ? e.rules_at : now, rules_hash: hash });
      save();
    },
    async withdrawBench(sid) {
      const me = meId();
      if (!me) fail('Sign in first.');
      if (db.season_players.some(x => x.season_id === sid && x.person_id === me)) fail('You are already on a team in this season. Ask a host if you need to withdraw.');
      const cur = entryRows(sid).find(x => x.p?.id === me);
      if (cur?.status === 'in') fail('You are already in the main pool for this season.');
      const e = db.entries.find(x => x.season_id === sid && x.person_id === me && !x.withdrawn_at);
      if (!e || !e.is_bench) fail('You are not on the replacement bench for this season.');
      e.withdrawn_at = new Date().toISOString(); e.is_bench = false; save();
    },
    async notifySeasonOpen(sid) {
      const recipients = new Set((db.contacts || []).map(c => (c.email || '').trim().toLowerCase()).filter(Boolean)).size;
      return { ok: true, demo: true, emailsSent: recipients, telegramSent: true };
    },
    async joinSeason(sid, captain, host, hash) {
      const me = meId(), s = db.seasons.find(x => x.id === sid) || fail('Season not found.');
      if (!me) fail('Register as a player first.');
      if (s.status !== 'setup' || !s.entries_open || R.entriesClosed(s)) fail(`Entries for ${s.name} are not open.`);
      if (captain && host) fail('Volunteer as captain or as host, not both. A host cannot be a captain.');
      if (captain && personHosts(sid, me)) fail('You are a host of this season. A host or organizer cannot be a captain.');
      if (!hash || !/^[0-9a-f]{8,64}$/.test(hash)) fail('Read and accept the rules first.');
      const e = db.entries.find(x => x.season_id === sid && x.person_id === me), now = new Date().toISOString();
      if (!e) db.entries.push({ season_id: sid, person_id: me, entered_at: now, captain_volunteer: !!captain, host_volunteer: !!host, rules_hash: hash, rules_at: now, withdrawn_at: null, selected: null, is_bench: false });
      else if (e.withdrawn_at || e.is_bench) Object.assign(e, { entered_at: now, withdrawn_at: null, selected: null, is_bench: false, captain_pick: null, captain_pick_at: null, captain_volunteer: !!captain, host_volunteer: !!host, rules_hash: hash, rules_at: now });
      else Object.assign(e, { captain_volunteer: !!captain, host_volunteer: !!host, rules_at: e.rules_hash === hash ? e.rules_at : now, rules_hash: hash });
      save();
    },
    async leaveSeason(sid) {
      const e = db.entries.find(x => x.season_id === sid && x.person_id === meId() && !x.withdrawn_at);
      if (!meId()) fail('Sign in first.');
      if (!e) fail('You have not entered this season.');
      if (db.seasons.find(x => x.id === sid).status !== 'setup' || db.season_players.some(x => x.season_id === sid)) fail('The teams are set. Ask a host: a player who leaves now is replaced.');
      e.withdrawn_at = new Date().toISOString(); e.is_bench = false; save();
    },
    async setEntries(sid, open) {
      const s = entryHost(sid);
      if (open) {
        if (s.seed_frozen_at) fail('The ratings are frozen. Unfreeze them first (with a reason).');
        if (db.season_players.some(x => x.season_id === sid)) fail('The teams are set. Entries cannot open again.');
        if (s.n_teams == null) fail('Set the planned number of teams first.');
        s.entries_open = true; s.entries_closed_at = null;
        if (s.entries_close_at && new Date(s.entries_close_at).getTime() <= Date.now()) s.entries_close_at = null;
      } else { s.entries_open = false; s.entries_closed_at ||= new Date().toISOString(); }
      save();
    },
    async setTeamCount(sid, n) {
      const s = entryHost(sid), have = activeEntries(sid).filter(x => !x.is_bench).length;
      if (!Number.isInteger(n) || n < 4) fail('A season needs at least 4 teams.');
      if (db.season_players.some(x => x.season_id === sid)) fail('The teams are set. The number of teams is fixed.');
      if (s.seed_frozen_at) fail('The ratings are frozen. Unfreeze them first (with a reason).');
      if (n > (s.n_teams ?? 0) && n * s.team_size > have) fail(`${n} teams need ${n * s.team_size} players; ${have} have entered.`);
      s.n_teams = n; save();
    },
    async declineTeam(sid) {
      const s = entryHost(sid), have = activeEntries(sid).filter(x => !x.is_bench).length, t = s.n_teams ?? 0;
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
          override: x.override ?? null, override_reason: x.override_reason ?? null, base_price_override: x.base_price_override ?? null, base_price_override_reason: x.base_price_override_reason ?? null,
          captain_volunteer: !!e.captain_volunteer, captain_pick: e.captain_pick ?? null, is_me: p.id === meId() };
      });
      const seasonOf2 = sid => db.seasons.find(x => x.id === sid) || fail('Season not found.');
      const tableOf = sid => { const s = seasonOf2(sid); return R.seedTable(rowsOf(sid), { seed_offsets: s.seed_offsets, pot_sizes: s.pot_sizes, price_bands: s.price_bands || R.DEFAULT_BANDS, s_tier_count: s.s_tier_count ?? 0 }); };
      const entry = (sid, pid) => db.entries.find(x => x.season_id === sid && x.person_id === pid && !x.withdrawn_at);
      const putSeed = (sid, pid, patch) => {
        let x = db.season_seeds.find(y => y.season_id === sid && y.person_id === pid);
        if (!x) { x = { season_id: sid, person_id: pid, li_rapid: null, li_rapid_prov: false, li_blitz: null, li_blitz_prov: false, cc_rapid: null, cc_rapid_rd: null, cc_blitz: null, cc_blitz_rd: null, fetched_at: new Date().toISOString(), override: null, override_reason: null, override_at: null, base_price_override: null, base_price_override_reason: null, base_price_override_at: null }; db.season_seeds.push(x); }
        Object.assign(x, patch);
      };
      const reasonOk = r => length5(r) || fail('Give a reason (at least 5 characters). It is shown to everyone.');
      const length5 = r => (r || '').trim().length >= 5;
      return {
        ...auctionEngine({ db: () => db, fail, save, refresh, meId, isAdmin, actor, tableOf, seasonOf: seasonOf2, personHosts, seedNote: note }),
        async seedTable(sid) { return tableOf(sid); },
        async seasonPlayers(sid) {
          const seedRes = tableOf(sid);
          const teamMap = new Map(db.teams.filter(t => t.season_id === sid).map(t => [t.id, t.name]));
          const spRows = db.season_players.filter(x => x.season_id === sid);
          const spByPerson = new Map(spRows.map(x => [x.person_id, x]));
          const ppl = new Map(db.people.map(p => [p.id, p]));
          const out = [], seen = new Set();
          for (const r of seedRes) {
            seen.add(r.person_id);
            const sp = spByPerson.get(r.person_id);
            out.push({
              person_id: r.person_id, rank: r.rank ?? null, name: r.name, lichess: r.lichess || '',
              pot: r.pot || sp?.pot || '', s_tier: !!r.s_tier, base_price: r.base_price ?? null,
              team: sp ? (teamMap.get(sp.team_id) || '') : '', is_me: !!r.is_me,
            });
          }
          for (const sp of spRows) {
            const p = ppl.get(sp.person_id);
            if (!p || seen.has(p.id)) continue;
            seen.add(p.id);
            out.push({
              person_id: p.id, rank: null, name: p.name, lichess: p.lichess || '',
              pot: sp.pot || '', s_tier: false, base_price: null,
              team: teamMap.get(sp.team_id) || '', is_me: p.id === meId(),
            });
          }
          if (!seedRes.length) out.sort((a, b) => (a.pot || 'Z').localeCompare(b.pot || 'Z') || a.name.localeCompare(b.name));
          return out;
        },
        async seedTeams(sid) { return R.seedTeams(tableOf(sid), seasonOf2(sid)); },
        async seedCheck(sid) { return R.startCheck(tableOf(sid), seasonOf2(sid), pid => personHosts(sid, pid)); },
        async seedOffsets(sid) { return R.seedOffsets(rowsOf(sid)); },
        async seedLog(sid) { return db.seed_log.filter(x => x.season_id === sid).sort((a, b) => b.id - a.id); },
        async playerProfileIds(personIds) { const want = new Set(personIds); return db.player_profiles.filter(x => want.has(x.person_id)).map(x => x.person_id); },
        async playerProfiles(personIds) { const want = new Set(personIds); return structuredClone(db.player_profiles.filter(x => want.has(x.person_id))); },
        async savePlayerProfiles(sid, rows) {
          if (!isAdmin()) fail('Only a host of this season can do this.');
          for (const r of rows || []) {
            if (!entry(sid, r.person_id) && !db.season_players.some(x => x.season_id === sid && x.person_id === r.person_id)) fail('This player is not in this season.');
            const row = { person_id: r.person_id, profile: r.profile, updated_at: new Date().toISOString() };
            db.player_profiles = [...db.player_profiles.filter(x => x.person_id !== r.person_id), structuredClone(row)];
          }
          save();
          return (rows || []).length;
        },
        async playerStats(personIds) { const want = new Set(personIds); return structuredClone(db.player_stats.filter(x => want.has(x.person_id))); },
        async savePlayerStats(sid, rows) {
          if (!isAdmin()) fail('Only a host of this season can do this.');
          for (const r of rows || []) {
            if (!entry(sid, r.person_id) && !db.season_players.some(x => x.season_id === sid && x.person_id === r.person_id)) fail('This player is not in this season.');
            const row = { person_id: r.person_id, sources: r.sources, ratings: r.ratings, summary: r.summary, recent: r.recent, tags: r.tags, fetched_at: new Date().toISOString() };
            db.player_stats = [...db.player_stats.filter(x => x.person_id !== r.person_id), structuredClone(row)];
          }
          save();
          return (rows || []).length;
        },
        // Demo only: made-up stats stand in for the calls to Lichess and Chess.com.
        async demoPlayerStats(player) {
          await new Promise(done => setTimeout(done, 40));
          const n = +(/\d+$/.exec(player.lichess || '')?.[0] || db.people.findIndex(p => p.id === player.person_id) + 1), x = db.season_seeds.find(y => y.person_id === player.person_id) || {};
          const row = { person_id: player.person_id, ...sampleStats(n, player.rating ?? x.override ?? x.li_rapid ?? 1500) };
          return { row, games: row.summary.total_games, problems: [] };
        },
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
        async seedBasePriceOverride(sid, pid, price, reason = null, log = true) {
          seedHost(sid);
          if (price != null && !(typeof price === 'number' && Number.isInteger(price) && price > 0)) fail('Base price override must be above 0 in rupees.');
          if (!entry(sid, pid)) fail('This player has not entered the season.');
          const old = db.season_seeds.find(y => y.season_id === sid && y.person_id === pid)?.base_price_override ?? null;
          const rsn = reason && String(reason).trim() ? String(reason).trim() : null;
          putSeed(sid, pid, { base_price_override: price ?? null, base_price_override_reason: price == null ? null : rsn, base_price_override_at: new Date().toISOString() });
          if (log) note(sid, pid, 'base_price', `${nameOf(pid)}: ${old ?? 'band'} → ${price ?? 'band'}.`, rsn);
          save();
        },
        async seedOverrideBulk(sid, rows) {
          seedHost(sid);
          if (!Array.isArray(rows) || !rows.length) fail('Give at least one player override.');
          const parsed = [];
          for (const r of rows) {
            reasonOk(r.reason);
            const rat = r.rating == null || String(r.rating).trim() === '' ? null : Number(r.rating);
            if (rat != null && !(Number.isInteger(rat) && rat >= 100 && rat <= 3500)) fail('A rating must be between 100 and 3500.');
            if (!entry(sid, r.person_id)) fail('This player has not entered the season.');
            parsed.push({ pid: r.person_id, rating: rat, reason: String(r.reason).trim() });
          }
          for (const x of parsed) {
            const old = db.season_seeds.find(y => y.season_id === sid && y.person_id === x.pid)?.override ?? null;
            putSeed(sid, x.pid, { override: x.rating, override_reason: x.rating == null ? null : x.reason, override_at: new Date().toISOString() });
            note(sid, x.pid, 'override', `${nameOf(x.pid)}: ${old ?? 'formula'} → ${x.rating ?? 'formula'}.`, x.reason);
          }
          save();
          return parsed.length;
        },
        async seedFreeze(sid, on, reason) {
          const s = seedHost(sid);
          if (on) {
            if (s.seed_frozen_at) fail('The ratings are already frozen.');
            if (!R.entriesClosed(s)) fail('Close the entries first.');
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
        async seedSettings(sid, pots, bands, walletAb, walletCd, sTier = null) {
          const s = seedHost(sid);
          if (pots != null && (pots.length !== 4 || pots.some(x => !(x >= 0)))) fail('Give 4 pot sizes, none below 0.');
          if ((walletAb != null && walletAb < 0) || (walletCd != null && walletCd < 0)) fail('A wallet cannot be negative.');
          if (sTier != null && !(Number.isInteger(sTier) && sTier >= 0)) fail('S-tier count cannot be negative.');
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
          if (sTier != null && (s.s_tier_count ?? 0) !== sTier) d += ` S-tier count ${sTier}.`;
          Object.assign(s, { pot_sizes: pots ?? null, price_bands: bands, wallet_ab: walletAb ?? null, wallet_cd: walletCd ?? null, s_tier_count: sTier ?? s.s_tier_count ?? 0 });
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
        async setEntriesDeadline(sid, closeAt, open = false) {
          const s = seedHost(sid);
          const iso = closeAt ? new Date(closeAt).toISOString() : null;
          // A future closing date on closed entries reopens them: refused while the ratings are frozen.
          if (iso && new Date(iso).getTime() > Date.now() && s.seed_frozen_at && (open || R.entriesClosed(s))) fail('The ratings are frozen. Unfreeze them first (with a reason).');
          if (iso && new Date(iso).getTime() > Date.now() && (open || s.entries_closed_at)) {
            if (s.n_teams == null) fail('Set the planned number of teams first.');
            s.entries_open = true; s.entries_closed_at = null;
          } else if (!iso && s.entries_close_at && new Date(s.entries_close_at).getTime() <= Date.now()) {
            s.entries_open = false; s.entries_closed_at ||= s.entries_close_at;
          }
          s.entries_close_at = iso;
          note(sid, null, 'deadline', iso ? `Registration closing date set to ${new Date(new Date(iso).getTime() + 5.5 * 3600e3).toISOString().slice(0, 16).replace('T', ' ')} IST.` : 'Registration closing date cleared.');
          save();
        },
        async setEntrySelected(sid, pid, selected) {
          const s = seedHost(sid);
          if (s.seed_frozen_at) fail('The ratings are frozen. Unfreeze them first (with a reason).');
          const e = entry(sid, pid);
          if (!e) fail('This player has not entered the season.');
          e.selected = selected === true ? true : selected === false ? false : null;
          if (selected === true) e.is_bench = false;
          const r = entryRows(sid).find(x => x.p.id === pid);
          if (r?.status !== 'in' && e.captain_pick != null) { e.captain_pick = null; e.captain_pick_at = null; }
          note(sid, pid, 'select', `${nameOf(pid)}: ${e.selected === true ? 'checked in pool.' : e.selected === false ? 'unchecked (waitlist).' : 'reset to default order.'}`);
          save();
        },
        async resetEntrySelection(sid) {
          const s = seedHost(sid);
          if (s.seed_frozen_at) fail('The ratings are frozen. Unfreeze them first (with a reason).');
          db.entries.filter(x => x.season_id === sid && !x.withdrawn_at).forEach(x => { x.selected = null; });
          entryRows(sid).filter(r => r.status !== 'in' && r.e.captain_pick != null).forEach(r => { r.e.captain_pick = null; r.e.captain_pick_at = null; });
          note(sid, null, 'select', 'Reset player selection to default registration order.');
          save();
        },
        async hostAddEntry(sid, p = {}) {
          const s = seedHost(sid);
          if (s.seed_frozen_at) fail('The ratings are frozen. Unfreeze them first (with a reason).');
          let pers;
          if (p.personId) {
            pers = db.people.find(x => x.id === p.personId) || fail('Player not found.');
          } else {
            const nm = String(p.name ?? '').trim();
            const em = String(p.email ?? '').trim().toLowerCase();
            const li = String(p.lichess ?? '').trim().toLowerCase();
            const cc = String(p.chesscom ?? '').trim().toLowerCase() || null;
            const tg = String(p.telegram ?? '').trim().replace(/^@/, '') || null;
            if (!nm) fail("Enter the player's name.");
            // Same as host_add_entry() in the database (migration 032): the email is optional.
            if (em && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) fail('Enter a valid email address, or leave it empty.');
            if (!/^[a-z0-9_-]{2,30}$/.test(li)) fail('Enter a valid Lichess ID.');
            if (cc && !/^[a-z0-9_-]{3,25}$/.test(cc)) fail('Enter a valid Chess.com ID, or leave it empty.');
            if (tg && !/^[A-Za-z0-9_]{3,32}$/.test(tg)) fail('Enter a valid Telegram username, or leave it empty.');
            const pl = db.people.find(x => x.lichess === li), pc = cc ? db.people.find(x => x.chesscom === cc) : null;
            const msgs = em ? conflictsOf(em, li, cc)
              : pl && pc && pl !== pc ? [`The Chess.com ID "${cc}" is already registered to a different player than the Lichess ID "${li}".`] : [];
            if (msgs.length) fail(msgs.join(' '));
            pers = (em && db.people.find(x => db.contacts.find(k => k.person_id === x.id)?.email === em))
              || pl
              || (cc && db.people.find(x => x.chesscom === cc));
            if (!pers) { pers = { id: uid(), name: nm, lichess: li, chesscom: cc }; db.people.push(pers); }
            else Object.assign(pers, { name: nm, lichess: li, chesscom: cc || pers.chesscom || null });
            let k = db.contacts.find(x => x.person_id === pers.id);
            if (!k) { k = { person_id: pers.id }; db.contacts.push(k); }
            if (em) k.email = em; if (tg) k.telegram = tg;
          }
          if (p.captain && p.host) fail('Volunteer as captain or as host, not both. A host cannot be a captain.');
          if (p.captain && personHosts(sid, pers.id)) fail('A host or organizer cannot be a captain.');
          const h = p.rulesHash && /^[0-9a-f]{8,64}$/.test(p.rulesHash) ? p.rulesHash : '00000000';
          const now = new Date().toISOString();
          const ex = db.entries.find(x => x.season_id === sid && x.person_id === pers.id);
          if (!ex) db.entries.push({ season_id: sid, person_id: pers.id, entered_at: now, captain_volunteer: !!p.captain, host_volunteer: !!p.host, rules_hash: h, rules_at: now, withdrawn_at: null, selected: null, is_bench: false });
          else if (ex.withdrawn_at || ex.is_bench) Object.assign(ex, { entered_at: now, withdrawn_at: null, selected: null, is_bench: false, captain_pick: null, captain_pick_at: null, captain_volunteer: !!p.captain, host_volunteer: !!p.host, rules_hash: h, rules_at: now });
          else fail('This player has already entered this season.');
          note(sid, pers.id, 'add_entry', `${pers.name} added by host.`);
          save();
          return pers.id;
        },
        async hostEntryPool(sid) {
          if (!isAdmin()) fail('Only a host of this season can view the full entrant list.');
          const s = seasonOf2(sid);
          const all = entryRows(sid).map(({ e, p, pos, status }) => {
            const x = db.season_seeds.find(y => y.season_id === sid && y.person_id === p.id) || {};
            const c = db.contacts.find(k => k.person_id === p.id);
            return {
              pos, person_id: p.id, selected: status === 'in', selected_override: e.selected ?? null, status,
              name: p.name, email: c?.email || '', telegram: c?.telegram || '', lichess: p.lichess, chesscom: p.chesscom || '',
              entered_at: e.entered_at, captain_volunteer: !!e.captain_volunteer, host_volunteer: !!e.host_volunteer,
              captain_pick: e.captain_pick ?? null,
              li_rapid: x.li_rapid ?? null, li_rapid_prov: !!x.li_rapid_prov, li_blitz: x.li_blitz ?? null, li_blitz_prov: !!x.li_blitz_prov,
              cc_rapid: x.cc_rapid ?? null, cc_rapid_rd: x.cc_rapid_rd ?? null, cc_blitz: x.cc_blitz ?? null, cc_blitz_rd: x.cc_blitz_rd ?? null,
              fetched_at: x.fetched_at ?? null, override: x.override ?? null, override_reason: x.override_reason ?? null,
              base_price_override: x.base_price_override ?? null, base_price_override_reason: x.base_price_override_reason ?? null,
              is_me: p.id === meId(),
            };
          });
          return R.hostPoolTable(all, {
            seed_offsets: s.seed_offsets, pot_sizes: s.pot_sizes,
            price_bands: s.price_bands || R.DEFAULT_BANDS, s_tier_count: s.s_tier_count ?? 0,
          });
        },
        async hostUnenteredPeople(sid) {
          if (!isAdmin()) fail('Only a host of this season can view registered players.');
          const active = new Set(activeEntries(sid).map(x => x.person_id));
          return db.people.filter(p => !active.has(p.id)).map(p => {
            const c = db.contacts.find(k => k.person_id === p.id);
            return { person_id: p.id, name: p.name, lichess: p.lichess, chesscom: p.chesscom || '', email: c?.email || '', telegram: c?.telegram || '' };
          }).sort((a, b) => a.name.localeCompare(b.name) || a.lichess.localeCompare(b.lichess));
        },
      };
    })(),
    async contacts(sid) {
      const ps = new Set(db.season_players.filter(x => x.season_id === sid).map(x => x.person_id));
      return Object.fromEntries(db.contacts.filter(c => ps.has(c.person_id)).map(c => [c.person_id, c.email]));
    },
  };
}

// ---- Demo auction engine (migration 017, part 19). Same rules and messages as the SQL; the server clock is Date.now().
// ctx: db() = the demo tables, fail, save, meId(), isAdmin(), actor() = host name for the log, tableOf(sid), seasonOf(sid),
// personHosts(sid, pid), seedNote(sid, pid, action, detail, reason).
function auctionEngine(ctx) {
  const { db, fail, save, refresh, meId, isAdmin, actor, tableOf, seasonOf, personHosts, seedNote } = ctx;
  const P = 'ABCD', STEP = { AB: R.BID_STEP.AB, CD: R.BID_STEP.CD }, iso = ms => (ms == null ? null : new Date(ms).toISOString());
  const stepOf = pot => (pot === 'A' || pot === 'B' ? STEP.AB : STEP.CD);
  const A = sid => db().auctions.find(x => x.season_id === sid);
  const secret = sid => db().auction_secrets.find(x => x.season_id === sid)?.seed;
  const tm = sid => db().auction_teams.filter(x => x.season_id === sid).sort((a, b) => a.idx - b.idx);
  const pl = sid => db().auction_players.filter(x => x.season_id === sid);
  const spOf = tid => db().season_players.filter(x => x.team_id === tid && x.left_round == null);
  const half = sid => (seasonOf(sid).team_size ?? 6) / 2;
  const name = pid => db().people.find(p => p.id === pid)?.name;
  const tname = idx => R.auctionTeamName(idx);
  // One snapshot of the counts and the unsold base prices, for the max-bid maths.
  const snap = sid => {
    const teams = tm(sid), players = pl(sid);
    return { teams, players, cnt: teams.map(t => [...P].map(c => spOf(t.team_id).filter(x => x.pot === c).length)), half: half(sid),
      bases: [...P].map(c => players.filter(x => x.pot === c && !x.team_id).map(x => x.base_price).sort((a, b) => a - b)) };
  };
  const maxBid = (sn, idx, ap, addStep = true) => {
    const t = sn.teams.find(x => x.idx === idx);
    if (!t || !ap || ap.team_id) return null;
    const p = P.indexOf(ap.pot);
    return R.auctionMaxBid(sn.cnt, idx - 1, p, sn.half, sn.bases, p < 2 ? t.wallet_ab : t.wallet_cd, ap.base_price, addStep);
  };
  const takers = (sn, ap, addStep = true) => sn.teams.filter(t => { const m = maxBid(sn, t.idx, ap, addStep); return m != null && m >= ap.base_price; }).map(t => t.idx);
  const note = (sid, kind, detail, o = {}) => {
    const a = A(sid), host = ['teams', 'start', 'next', 'pause', 'resume', 'undo', 'teamsundo', 'recover'].includes(kind) || (kind === 'pick' && o.reason === 'host');
    const id = db().auction_log.reduce((m, x) => Math.max(m, x.id), 0) + 1;
    db().auction_log.push({ id, season_id: sid, at: iso(Date.now()), kind, lot_no: o.lot_no ?? null, phase: a?.phase ?? null, pot: o.pot ?? null, person_id: o.person_id ?? null,
      team_id: o.team_id ?? null, price: o.price ?? null, n: o.n ?? null, idx: o.ix ?? null, prev_ms: o.prev_ms ?? null, close_ms: o.close_ms ?? null, detail, reason: o.reason ?? null,
      by_name: host ? actor() : 'Server' });
  };
  const sell = (sid, idx, person, price, how) => {
    const a = A(sid), ap = pl(sid).find(x => x.person_id === person), t = tm(sid).find(x => x.idx === idx), g = 'AB'.includes(ap.pot) ? 1 : 2;
    db().season_players.push({ season_id: sid, person_id: person, team_id: t.team_id, pot: ap.pot, rating: ap.rating >= 400 && ap.rating <= 3500 ? ap.rating : null, rating_at: iso(Date.now()) });
    if (g === 1) t.wallet_ab -= price; else t.wallet_cd -= price;
    const full = spOf(t.team_id).filter(x => (g === 1 ? 'AB' : 'CD').includes(x.pot)).length;
    let spAb = 0, spCd = 0;
    if (full >= half(sid)) {
      if (g === 1 && t.wallet_ab > 0) { spAb = t.wallet_ab; t.wallet_cd += t.wallet_ab; t.wallet_ab = 0; }
      else if (g === 2 && t.wallet_cd > 0) { spCd = t.wallet_cd; t.wallet_ab += t.wallet_cd; t.wallet_cd = 0; }
    }
    Object.assign(ap, { team_id: t.team_id, price, how, lot_no: a.lot_no, sold_at: iso(Date.now()), spill_ab: spAb, spill_cd: spCd });
    note(sid, 'sale', `${name(person)} (${ap.pot}) to ${tname(idx)} for ${price}`
      + ({ auto: ' (auto-sale: only this team can take him).', pick: ' (pick).', timeout: ' (pick time ran out: cheapest legal player).' }[how] || '.'),
      { lot_no: ['bid', 'auto'].includes(how) ? a.lot_no : null, person_id: person, team_id: t.team_id, price });
    if (spAb + spCd) note(sid, 'spill', `${tname(idx)}: ${g === 1 ? 'A/B' : 'C/D'} group full; ${spAb + spCd} moves to the ${g === 1 ? 'C/D' : 'A/B'} wallet.`, { team_id: t.team_id, price: spAb + spCd });
  };
  const close = (sid, result) => {
    const a = A(sid), t = Date.now(), nm = name(a.lot_person);
    Object.assign(a, { lot_state: 'closed', lot_result: result, lot_closed_at: t, lot_ends_at: null, next_at: null });   // waits for Next player (migration 031)
    note(sid, 'close', `Lot ${a.lot_no} closed: ${nm}` + (result === 'sold' ? ' sold.' : result === 'auto' ? ' auto-sold.' : a.phase === 'r1' ? ' no bid; Round 2.' : ' no bid; pick round.'),
      { lot_no: a.lot_no, pot: a.lot_pot, person_id: a.lot_person, team_id: result === 'sold' ? a.lot_leader : null, price: result === 'sold' ? a.lot_price : null, close_ms: t });
  };
  const finish = sid => {
    const a = A(sid), sd = secret(sid);
    Object.assign(a, { status: 'done', seed: sd, ended_at: Date.now(), lot_state: null, lot_person: null, lot_pot: null, lot_base: null, lot_price: null, lot_leader: null,
      lot_ends_at: null, next_at: null, pick_turn: null, pick_ends_at: null });
    note(sid, 'done', `Auction complete. Seed revealed: ${sd}. Anyone can check the draw.`);
  };
  // Pick round: auto-sales first, then the next team in the order with an open slot and a legal pick (60 s).
  const pickNext = sid => {
    const a = A(sid);
    for (let moved = true; moved;) {
      moved = false;
      for (const p of pl(sid).filter(x => !x.team_id).sort((x, y) => x.rank - y.rank)) {
        const tk = takers(snap(sid), p, false);
        if (tk.length === 1) { sell(sid, tk[0], p.person_id, p.base_price, 'auto'); moved = true; }
      }
    }
    if (!pl(sid).some(x => !x.team_id)) return finish(sid);
    const nord = a.pick_order.length;
    for (let k = 1; k <= nord; k++) {
      const ti = (((a.pick_turn || 0) + k - 1) % nord) + 1, t = tm(sid).find(x => x.team_id === a.pick_order[ti - 1]), sn = snap(sid);
      if (sn.players.some(x => !x.team_id && (maxBid(sn, t.idx, x, false) ?? -1) >= x.base_price)) {
        Object.assign(a, { pick_turn: ti, pick_no: a.pick_no + 1, pick_ends_at: Date.now() + 60000 });
        return;
      }
    }
    Object.assign(a, { status: 'paused', paused_at: Date.now(), pick_turn: null, pick_ends_at: null });
    note(sid, 'stuck', 'No team has a legal pick, but players are left. The auction is paused. Hosts: check the pots and the wallets.');
  };
  // Draw the next lot (or move to round 2, the pick round, or the end).
  const draw = async sid => {
    const a = A(sid), sd = secret(sid);
    let np;
    for (;;) {
      if (a.phase === 'pick') return pickNext(sid);
      const ps = pl(sid), r1 = a.phase === 'r1';
      const left = [0, 1, 2, 3].map(i => ps.filter(x => x.pot === P[i] && (r1 ? !x.r1_drawn : x.r2_eligible && !x.r2_drawn)).length);
      const start = [0, 1, 2, 3].map(i => ps.filter(x => x.pot === P[i] && (r1 || x.r2_eligible)).length);
      np = R.auctionNextPot({ grp: a.grp, batchN: a.batch_n, lastAb: a.last_ab, lastCd: a.last_cd }, left, start);
      if (np) break;
      if (r1 && ps.some(x => !x.team_id)) {
        ps.filter(x => !x.team_id).forEach(x => { x.r2_eligible = true; });
        Object.assign(a, { phase: 'r2', grp: 1, batch_n: 0, last_ab: null, last_cd: null });
        note(sid, 'round2', `Round 2: ${ps.filter(x => x.r2_eligible).length} players without a bid come up again at their base price.`);
      } else if (ps.some(x => !x.team_id)) {
        const hs = await Promise.all(tm(sid).map(async t => ({ t, h: await R.auctionHash(`${sd}:order:${t.idx}`) })));
        hs.sort((x, y) => x.h - y.h || x.t.idx - y.t.idx);
        Object.assign(a, { phase: 'pick', pick_order: hs.map(x => x.t.team_id), pick_turn: 0, lot_state: null, lot_person: null, lot_pot: null, lot_base: null, lot_price: null,
          lot_leader: null, lot_ends_at: null, next_at: null });
        note(sid, 'pickorder', `Pick round. Order: ${hs.map(x => tname(x.t.idx)).join(', ')}. 60 seconds per pick, base price.`);
      } else return finish(sid);
    }
    const r1 = a.phase === 'r1';
    const cand = pl(sid).filter(x => x.pot === np.pot && (r1 ? !x.r1_drawn : x.r2_eligible && !x.r2_drawn)).sort((x, y) => x.rank - y.rank);
    const prev = a.lot_no === 0 ? a.started_at : a.lot_closed_at, ix = (await R.auctionHash(`${sd}:${a.lot_no + 1}:${prev}`)) % cand.length, ap = cand[ix];
    if (r1) ap.r1_drawn = true; else ap.r2_drawn = true;
    Object.assign(a, { lot_no: a.lot_no + 1, grp: np.grp, batch_n: np.batchN, last_ab: 'AB'.includes(np.pot) ? np.pot : a.last_ab, last_cd: 'CD'.includes(np.pot) ? np.pot : a.last_cd,
      lot_person: ap.person_id, lot_pot: np.pot, lot_base: ap.base_price, lot_price: null, lot_leader: null, lot_result: null, lot_state: 'bidding', lot_ends_at: Date.now() + 15000,
      lot_closed_at: null, next_at: null });
    note(sid, 'draw', `Lot ${a.lot_no}: ${name(ap.person_id)} (pot ${np.pot}, base ${ap.base_price}). Drawn ${ix + 1} of ${cand.length}.`,
      { lot_no: a.lot_no, pot: np.pot, person_id: ap.person_id, price: ap.base_price, n: cand.length, ix, prev_ms: prev });
    const tk = takers(snap(sid), ap);
    if (tk.length === 1) { sell(sid, tk[0], ap.person_id, ap.base_price, 'auto'); close(sid, 'auto'); }
    else if (!tk.length) close(sid, 'nobid');
  };
  // Advance the clock: close a lot whose clock ended, or time out a pick. Anyone may call it. A host opens the next lot (auctionNext).
  const tick = async sid => {
    const a = A(sid);
    if (!a) return;
    let acted = false;
    for (let i = 0; a.status === 'live' && i < 20; i++) {
      const now = Date.now();
      if (a.phase !== 'pick' && a.lot_state === 'bidding' && now >= a.lot_ends_at) {
        if (a.lot_leader) { sell(sid, tm(sid).find(t => t.team_id === a.lot_leader).idx, a.lot_person, a.lot_price, 'bid'); close(sid, 'sold'); } else close(sid, 'nobid');
      } else if (a.phase === 'pick' && a.pick_turn != null && now >= a.pick_ends_at) {
        const t = tm(sid).find(x => x.team_id === a.pick_order[a.pick_turn - 1]), sn = snap(sid);
        const ok = sn.players.filter(x => !x.team_id && (maxBid(sn, t.idx, x, false) ?? -1) >= x.base_price);
        const low = Math.min(...ok.map(x => x.base_price)), tied = ok.filter(x => x.base_price === low).sort((x, y) => x.rank - y.rank);
        const ix = (await R.auctionHash(`${secret(sid)}:pick:${a.pick_no}`)) % Math.max(tied.length, 1), pk = tied[ix];
        note(sid, 'timeout', `Pick ${a.pick_no}: ${tname(t.idx)} ran out of time. Cheapest legal player: ${name(pk.person_id)}${tied.length > 1 ? ` (drawn ${ix + 1} of ${tied.length} at the same price).` : '.'}`,
          { team_id: t.team_id, person_id: pk.person_id, n: tied.length, ix });
        sell(sid, t.idx, pk.person_id, pk.base_price, 'timeout');
        pickNext(sid);
      } else break;
      acted = true;
    }
    if (acted) a.version++;
  };
  // The state a screen shows. full = false: without reserves and takers, as auction_board (migration 041).
  const view = (sid, full = true) => {
    const a = A(sid), sn = snap(sid), D = db(), lotAp = a.lot_person ? sn.players.find(x => x.person_id === a.lot_person) : null, pk = a.phase === 'pick';
    const sp = sn.players.filter(x => !x.team_id);
    const teams = sn.teams.map((t, k) => {
      const tr = D.teams.find(x => x.id === t.team_id), rs = g => { const v = R.safeReserve(sn.cnt, k, g, sn.half, sn.bases, !pk); return v === Infinity ? null : v; };
      const rated = spOf(t.team_id).filter(x => x.rating != null);
      return { team_id: t.team_id, idx: t.idx, name: tr.name, captain_id: tr.captain_id, captain: name(tr.captain_id), wallet_ab: t.wallet_ab, wallet_cd: t.wallet_cd, start_ab: t.start_ab, start_cd: t.start_cd,
        cnt: sn.cnt[k], ...(full ? { reserve_ab: rs(1), reserve_cd: rs(2) } : {}), max_bid: a.lot_state === 'bidding' && !pk && lotAp ? maxBid(sn, t.idx, lotAp) : null,
        avg_rating: rated.length ? Math.round(rated.reduce((s, x) => s + x.rating, 0) / rated.length) : null,
        players: spOf(t.team_id).map(x => { const ap = sn.players.find(y => y.person_id === x.person_id);
          return { person_id: x.person_id, name: name(x.person_id), pot: x.pot, rating: x.rating, price: ap?.price ?? null, how: ap?.how ?? 'captain', _lot: ap?.lot_no ?? -1 }; })
          .sort((x, y) => x.pot.localeCompare(y.pot) || x._lot - y._lot).map(({ _lot, ...r }) => r) };
    });
    const row = { ...a, started_at: iso(a.started_at), ended_at: iso(a.ended_at), paused_at: iso(a.paused_at), lot_ends_at: iso(a.lot_ends_at), lot_closed_at: iso(a.lot_closed_at),
      next_at: iso(a.next_at), pick_ends_at: iso(a.pick_ends_at), created_at: iso(a.created_at), pick_order: a.pick_order ? [...a.pick_order] : null };
    if (a.status !== 'done') delete row.seed;
    return JSON.parse(JSON.stringify({ auction: row, now: iso(Date.now()),
      lot: lotAp ? { person_id: lotAp.person_id, name: name(lotAp.person_id), lichess: D.people.find(p => p.id === lotAp.person_id)?.lichess, rank: lotAp.rank, rating: lotAp.rating, pot: lotAp.pot, base: lotAp.base_price,
        next_bid: a.lot_price == null ? a.lot_base : a.lot_price + stepOf(a.lot_pot) } : null,
      bids: D.auction_bids.filter(b => b.season_id === sid && b.lot_no === a.lot_no && !b.void).sort((x, y) => y.id - x.id).map(b => ({ team_id: b.team_id, amount: b.amount, at: b.at, by: b.by_name })),
      teams,
      pots: [0, 1, 2, 3].map(i => { const need = sn.cnt.filter(c => c[i] === 0).length, lft = sp.filter(x => x.pot === P[i]).length;
        return { pot: P[i], left: lft, need, spare: lft - need, bases: sn.bases[i] }; }),
      unsold: sp.sort((x, y) => x.rank - y.rank).map(x => ({ person_id: x.person_id, name: name(x.person_id), pot: x.pot, rank: x.rank, rating: x.rating, base: x.base_price, r1_drawn: x.r1_drawn,
        r2_eligible: x.r2_eligible, r2_drawn: x.r2_drawn, ...(full ? { takers: pk ? takers(sn, x, false) : null } : {}) })) }));
  };
  // Same result as the SQL auction_board: no tick, no save, no write.
  const boardView = sid => {
    const a = A(sid);
    if (!a) return null;
    const s = seasonOf(sid), v = view(sid, false);
    const sales = pl(sid).filter(x => x.team_id).sort((x, y) => String(x.sold_at).localeCompare(String(y.sold_at)) || (x.lot_no ?? 0) - (y.lot_no ?? 0) || x.rank - y.rank)
      .map(x => ({ person_id: x.person_id, name: name(x.person_id), pot: x.pot, rank: x.rank, rating: x.rating, base: x.base_price, team_id: x.team_id, price: x.price, how: x.how, lot_no: x.lot_no, at: x.sold_at }));
    return { ...v, season: { id: s.id, name: s.name, slug: s.slug, team_size: s.team_size, s_tier_count: s.s_tier_count ?? 0 },
      pots: v.pots.map(({ bases, ...p }) => p), sales, total_spend: sales.reduce((t, x) => t + x.price, 0) };
  };
  const reasonOk = r => (r || '').trim().length >= 5 || fail('Give a reason (at least 5 characters). It is shown to everyone.');
  const needHost = sid => {
    if (!isAdmin()) fail('Only a host of this season can do this.');
    return A(sid) || fail('Create the teams first.');
  };
  let chain = Promise.resolve();
  const locked = fn => { const r = chain.then(fn); chain = r.catch(() => {}); return r; };
  const canAct = t => meId() && (t.captain_id === meId() || t.vice_captain_id === meId()) || isAdmin();

  return {
    async auctionState(sid) {
      return locked(async () => {
        if (!A(sid)) return null;
        await tick(sid); save();
        return view(sid);
      });
    },
    async auctionBoard(sid) { return locked(async () => { refresh?.(); return boardView(sid); }); },
    async auctionList() { refresh?.(); return db().auctions.map(a => ({ season_id: a.season_id, status: a.status, created_at: iso(a.created_at), ended_at: iso(a.ended_at) })); },
    auctionListen(sid, fn, status) {
      const on = e => { if (!e.key || e.key === KEY) fn(); };
      globalThis.addEventListener?.('storage', on);
      status?.(true);
      return () => globalThis.removeEventListener?.('storage', on);
    },
    async auctionLog(sid) { return db().auction_log.filter(x => x.season_id === sid).sort((a, b) => a.id - b.id).map(x => ({ ...x })); },
    async auctionPlayers(sid) { return pl(sid).map(x => ({ person_id: x.person_id, pot: x.pot, rank: x.rank, r2_eligible: x.r2_eligible })); },
    async auctionTeams(sid) { return tm(sid).map(x => ({ team_id: x.team_id, idx: x.idx })); },
    async auctionCreateTeams(sid) {
      return locked(async () => {
        const s = seasonOf(sid);
        if (!isAdmin()) fail('Only a host of this season can do this.');
        if (s.status !== 'setup') fail('This season has started. Entries are fixed.');
        if (db().season_players.some(x => x.season_id === sid)) fail('The teams are set. Seeding is fixed.');
        const table = tableOf(sid), bad = R.startCheck(table, s, pid => personHosts(sid, pid)).filter(c => !c.ok).map(c => c.label);
        if (bad.length) fail(`The start check fails: ${bad.join('; ')}.`);
        const D = db(), st = R.seedTeams(table, s);
        st.forEach(c => {
          const tid = uid(), row = table.find(r => r.person_id === c.person_id);
          D.teams.push({ id: tid, season_id: sid, name: R.auctionTeamName(c.team), captain_id: c.person_id });
          D.season_players.push({ season_id: sid, person_id: c.person_id, team_id: tid, pot: c.pot, rating: row.rating >= 400 && row.rating <= 3500 ? row.rating : null, rating_at: iso(Date.now()) });
          D.auction_teams.push({ team_id: tid, season_id: sid, idx: c.team, start_ab: c.wallet_ab, start_cd: c.wallet_cd, wallet_ab: c.wallet_ab, wallet_cd: c.wallet_cd });
        });
        table.filter(r => r.captain_pick !== 'yes').forEach(r => D.auction_players.push({ season_id: sid, person_id: r.person_id, rank: r.rank, pot: r.pot, base_price: r.base_price, rating: r.rating,
          r1_drawn: false, r2_eligible: false, r2_drawn: false, team_id: null, price: null, how: null, lot_no: null, sold_at: null, spill_ab: 0, spill_cd: 0 }));
        const sd = [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('');
        D.auction_secrets.push({ season_id: sid, seed: sd });
        D.auctions.push({ season_id: sid, status: 'ready', seed_hash: await R.sha256Hex(sd), seed: null, created_at: Date.now(), started_at: null, ended_at: null, paused_at: null, phase: 'r1', grp: 1, batch_n: 0,
          last_ab: null, last_cd: null, lot_no: 0, lot_person: null, lot_pot: null, lot_base: null, lot_price: null, lot_leader: null, lot_state: null, lot_result: null, lot_ends_at: null,
          lot_closed_at: null, next_at: null, pick_no: 0, pick_order: null, pick_turn: null, pick_ends_at: null, version: 0 });
        seedNote(sid, null, 'teams', `${st.length} teams created from the captains. Seeding is fixed.`);
        note(sid, 'teams', `${st.length} teams created. Seed hash: ${A(sid).seed_hash}.`);
        save();
      });
    },
    async auctionUndoTeams(sid, reason) {
      return locked(async () => {
        if (!isAdmin()) fail('Only a host of this season can do this.');
        const a = A(sid);
        if (!a) fail('There are no auction teams to undo.');
        if (a.status !== 'ready') fail('The auction has started. The teams cannot be undone.');
        reasonOk(reason);
        const D = db();
        ['auction_log', 'auctions', 'auction_secrets', 'auction_players', 'auction_teams', 'auction_bids', 'teams', 'season_players'].forEach(t => { D[t] = D[t].filter(x => x.season_id !== sid); });
        seedNote(sid, null, 'teams', 'Teams undone. Seeding is open again.', reason.trim());
        save();
      });
    },
    async auctionStart(sid) {
      return locked(async () => {
        const a = needHost(sid);
        if (a.status !== 'ready') fail('The auction has already started.');
        const t = Date.now();
        Object.assign(a, { status: 'live', started_at: t });
        note(sid, 'start', `Auction started. Seed hash: ${a.seed_hash}.`, { close_ms: t });
        a.version++; save();
      });
    },
    // Next player (migration 031): a host opens the next lot. afterLot = the lot on the host's screen, so two clicks open one lot.
    async auctionNext(sid, afterLot) {
      return locked(async () => {
        needHost(sid);
        await tick(sid);
        const a = A(sid);
        if (a.status === 'paused') fail('The auction is paused. Resume it first.');
        if (a.status !== 'live') fail('The auction is not running.');
        if (a.phase === 'pick') fail('The pick round runs by itself.');
        if (a.lot_no !== afterLot) fail(`Lot ${a.lot_no} is already open. The screen updates now.`);
        if (a.lot_state === 'bidding') fail(`Lot ${a.lot_no} is still open.`);
        note(sid, 'next', a.lot_no === 0 ? 'Host opens lot 1.' : `Host opens the lot after lot ${a.lot_no}.`, { lot_no: a.lot_no });
        await draw(sid); a.version++; save();
      });
    },
    async auctionPause(sid, on) {
      return locked(async () => {
        const a = needHost(sid);
        if (on) {
          if (a.status !== 'live') fail('The auction is not running.');
          Object.assign(a, { status: 'paused', paused_at: Date.now() });
          note(sid, 'pause', 'Auction paused.', { lot_no: a.lot_no });
        } else {
          if (a.status !== 'paused') fail('The auction is not paused.');
          const d = Date.now() - a.paused_at, sh = v => (v == null ? v : v + d);
          Object.assign(a, { status: 'live', paused_at: null, lot_ends_at: sh(a.lot_ends_at), next_at: sh(a.next_at), pick_ends_at: sh(a.pick_ends_at) });
          note(sid, 'resume', 'Auction resumed.', { lot_no: a.lot_no });
          if (a.phase === 'pick' && a.pick_turn == null) pickNext(sid);
        }
        a.version++; save();
      });
    },
    async auctionUndo(sid, reason) {
      return locked(async () => {
        const a = needHost(sid);
        reasonOk(reason);
        if (!['live', 'paused'].includes(a.status) || a.phase === 'pick' || a.lot_state !== 'closed' || a.lot_result !== 'sold') fail('Only the last sale can be undone, before the next lot.');
        const D = db(), ap = pl(sid).find(x => x.person_id === a.lot_person), t = D.auction_teams.find(x => x.team_id === ap.team_id);
        t.wallet_ab += ap.spill_ab - ap.spill_cd; t.wallet_cd += ap.spill_cd - ap.spill_ab;
        if ('AB'.includes(ap.pot)) t.wallet_ab += ap.price; else t.wallet_cd += ap.price;
        D.season_players = D.season_players.filter(x => !(x.season_id === sid && x.person_id === ap.person_id));
        const price = ap.price, teamId = ap.team_id;
        Object.assign(ap, { team_id: null, price: null, how: null, lot_no: null, sold_at: null, spill_ab: 0, spill_cd: 0 });
        D.auction_bids.filter(b => b.season_id === sid && b.lot_no === a.lot_no).forEach(b => { b.void = true; });
        Object.assign(a, { lot_state: 'bidding', lot_result: null, lot_price: null, lot_leader: null, lot_closed_at: null, next_at: null, lot_ends_at: (a.paused_at ?? Date.now()) + 15000 });
        note(sid, 'undo', `Sale undone: ${name(ap.person_id)} (${price}). He comes up again at ${ap.base_price}.`, { lot_no: a.lot_no, person_id: ap.person_id, team_id: teamId, price, reason: reason.trim() });
        a.version++; save();
      });
    },
    async auctionBid(sid, teamId, amount) {
      return locked(async () => {
        await tick(sid);
        const a = A(sid), D = db();
        if (!a || a.status !== 'live') fail('The auction is not running.');
        const t = D.teams.find(x => x.id === teamId && x.season_id === sid) || fail('Team not found.');
        if (!canAct(t)) fail(`Only the captain of ${t.name} can bid for it.`);
        if (a.phase === 'pick' || a.lot_state !== 'bidding' || Date.now() >= a.lot_ends_at) fail('Too late: this lot is closed.');
        if (a.lot_leader === teamId) fail(`${t.name} already leads.`);
        const need = a.lot_price == null ? a.lot_base : a.lot_price + stepOf(a.lot_pot);
        if (amount !== need) fail(`The price is now ${need}. Bid again.`);
        const sn = snap(sid), atm = sn.teams.find(x => x.team_id === teamId), mx = maxBid(sn, atm.idx, sn.players.find(x => x.person_id === a.lot_person));
        if (mx == null) {
          const left = sn.players.filter(x => x.pot === a.lot_pot && !x.team_id).length, p = P.indexOf(a.lot_pot);
          fail(`Pot ${a.lot_pot}: ${left} left, ${sn.cnt.filter(c => c[p] === 0).length} teams still need one. ${t.name} cannot take another.`);
        }
        if (amount > mx) fail(`Above the max bid of ${t.name} (${mx}).`);
        D.auction_bids.push({ id: D.auction_bids.reduce((m, x) => Math.max(m, x.id), 0) + 1, season_id: sid, lot_no: a.lot_no, person_id: a.lot_person, team_id: teamId, amount, at: iso(Date.now()),
          by_name: (meId() && name(meId())) || actor(), void: false });
        Object.assign(a, { lot_price: amount, lot_leader: teamId, lot_ends_at: Date.now() + 15000 }); a.version++; save();
      });
    },
    async auctionPick(sid, teamId, personId) {
      return locked(async () => {
        await tick(sid);
        const a = A(sid), D = db();
        if (!a || a.status !== 'live' || a.phase !== 'pick' || a.pick_turn == null) fail('No pick is open.');
        const t = D.teams.find(x => x.id === teamId && x.season_id === sid) || fail('Team not found.');
        if (!canAct(t)) fail(`Only the captain of ${t.name} can pick for it.`);
        if (a.pick_order[a.pick_turn - 1] !== teamId) fail(`It is not the turn of ${t.name}.`);
        const sn = snap(sid), ap = sn.players.find(x => x.person_id === personId && !x.team_id) || fail('This player is not available.');
        const atm = sn.teams.find(x => x.team_id === teamId);
        if ((maxBid(sn, atm.idx, ap, false) ?? -1) < ap.base_price) fail(`${t.name} cannot take this player (team shape, pot guard or wallet).`);
        sell(sid, atm.idx, personId, ap.base_price, 'pick');
        pickNext(sid); a.version++; save();
      });
    },
    async auctionResolveStuck(sid, teamId, personId, reason) {
      return locked(async () => {
        const a = needHost(sid), D = db();
        reasonOk(reason);
        if (a.status !== 'paused' || a.phase !== 'pick' || a.pick_turn != null) fail('Recovery is only available when the auction is paused and stuck in the pick round.');
        const t = D.teams.find(x => x.id === teamId && x.season_id === sid) || fail('Team not found.');
        const sn = snap(sid), atm = sn.teams.find(x => x.team_id === teamId) || fail('Team not found in this auction.');
        const ap = sn.players.find(x => x.person_id === personId && !x.team_id) || fail('This player is not available.');
        const pi = P.indexOf(ap.pot), g = pi < 2 ? 1 : 2;
        if (!R.auctionCanTakeShape(sn.cnt, atm.idx - 1, pi, sn.half, sn.bases[pi].length)) fail(`${t.name} cannot legally take this player (team shape or pot guard).`);
        const pay = Math.min(ap.base_price, g === 1 ? atm.wallet_ab : atm.wallet_cd);
        note(sid, 'recover', `Host recovery: ${name(personId)} (${ap.pot}) assigned to ${tname(atm.idx)} for ${pay} (base ${ap.base_price}).`,
          { person_id: personId, team_id: teamId, price: pay, reason: reason.trim() });
        sell(sid, atm.idx, personId, pay, 'pick');
        Object.assign(a, { status: 'live', paused_at: null });
        pickNext(sid); a.version++; save();
      });
    },
    async auctionReset(sid, reason) {
      return locked(async () => {
        if (!isAdmin()) fail('Only a host of this season can do this.');
        const s = seasonOf(sid);
        if (s.status !== 'setup') fail('This season has started. Entries are fixed.');
        const a = A(sid);
        if (!a) fail('There is no auction to reset.');
        const D = db();
        if (D.fixtures.some(x => x.season_id === sid)) fail('Delete the fixtures and mock rounds first before resetting the auction.');
        reasonOk(reason);
        const st = a.status, lots = a.lot_no || 0, sh = (a.seed_hash || '').slice(0, 12);
        ['auction_bids', 'auction_log', 'auctions', 'auction_secrets', 'auction_players', 'auction_teams', 'teams', 'season_players', 'team_renames', 'vice_volunteers', 'replacements', 'bonus']
          .forEach(tb => { if (D[tb]) D[tb] = D[tb].filter(x => x.season_id !== sid); });
        seedNote(sid, null, 'auction_reset', `Auction (${st}, ${lots} lots, seed hash ${sh}…) deleted and reset. Teams cleared; seeding is open again.`, reason.trim());
        save();
      });
    },
  };
}
