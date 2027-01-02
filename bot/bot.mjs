// Telegram league bot. One invocation = one run. Node 20, no dependencies.
import { pathToFileURL } from 'node:url';
import { agree, homeWhite, forfeitOf, defaultLeaguePoints, defaultPlayoffPoints, PLAYOFF_BASE } from '../js/rules.js';
import { parseResults } from './parse.mjs';
import { lichessGameId } from '../supabase/functions/_shared/lichess-check.js';
import { buildBoard, reportCore, buildTiebreak, reportTiebreakCore, createLichessFetcher } from '../supabase/functions/_shared/report-core.js';

const IST_MS = 5.5 * 3600 * 1000;
const SLOT_HOURS = [9, 13, 17, 21]; // scheduled run hours, IST
const REMIND_MIN = 240;
const pts = n => String(+n.toFixed(2)); // board points: up to 2 decimals, like the app (1.25, 6.75)
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ---------- pure logic ----------

export function ist(ms) {
  const d = new Date(ms + IST_MS);
  return { date: d.toISOString().slice(0, 10), min: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

const prettyDate = s => {
  const d = new Date(s + 'T00:00:00Z');
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
};

export const scoreText = o => ({ H: '1–0', A: '0–1', D: '½–½', X: 'void' })[o] || o;

// Announce newly opened season registrations to the Telegram group once per season.
export function announceOpenEntries({ seasons = [], sent = [], now = Date.now(), appUrl = 'https://knightoutpost.github.io/spl-desk/' }) {
  const seen = new Set(sent);
  const base = String(appUrl || 'https://knightoutpost.github.io/spl-desk/').replace(/\/?$/, '/');
  const actions = [];
  for (const s of seasons) {
    if (s.status !== 'setup' || !s.entries_open || s.entries_closed_at) continue;
    if (s.entries_close_at && Date.parse(s.entries_close_at) <= now) continue;
    const key = `entries_open_tg:${s.id}`;
    if (seen.has(key)) continue;
    const closeStr = s.entries_close_at
      ? `${prettyDate(ist(Date.parse(s.entries_close_at)).date)} ${new Date(Date.parse(s.entries_close_at) + IST_MS).toISOString().slice(11, 16)} IST`
      : '';
    const link = s.slug ? `${base}#/${encodeURIComponent(s.slug)}/home` : base;
    const lines = [
      `Registration is now open for ${s.name}!`,
      `Format: ${s.time_control || '10+5'}, ${s.team_size || 6} players per team.`,
      ...(closeStr ? [`Closes: ${closeStr}.`] : []),
      `Sign in to SPL Desk to read the rules and join: ${link}`,
    ];
    actions.push({ type: 'send', text: lines.join('\n'), logKeys: [key] });
  }
  return actions;
}

// First open round. A season in progress: any round (mock rounds are closed when it starts).
// An upcoming season ('setup'): mock rounds only (round < 0).
export function activeRound(rounds, status = 'active') {
  return [...rounds].sort((a, b) => a.round - b.round).find(r => !r.closed && (status === 'active' || r.round < 0)) || null;
}

// Mock round m is stored as round m - 101 (Mock round 1 = -100). Playoff stage k (1-based) is round 99 + k.
export const roundName = n => (n < 0 ? `Mock round ${n + 101}` : n >= 100 ? `Playoff stage ${n - 99}` : `Round ${n + 1}`);

export function buildPairings({ fixtures, teams, lineups, people, contacts, season, round }) {
  const T = new Map(teams.map(t => [t.id, t]));
  const P = new Map(people.map(p => [p.id, p]));
  const C = new Map((contacts || []).map(c => [c.person_id, c]));
  const L = new Map(lineups.map(l => [l.fixture_id + '|' + l.team_id, l.boards]));
  const who = id => {
    const p = P.get(id);
    return p ? { id, name: p.name, lichess: p.lichess, telegram: C.get(id)?.telegram || null } : null;
  };
  const out = [];
  for (const f of fixtures) {
    const hb = L.get(f.id + '|' + f.home_team), ab = L.get(f.id + '|' + f.away_team);
    if (!hb || !ab) continue;
    const isPo = f.round != null ? f.round >= PLAYOFF_BASE : (round?.round ?? 0) >= PLAYOFF_BASE;
    const boardPts = isPo
      ? (season?.playoff_board_points || defaultPlayoffPoints(Number(season?.team_size ?? 6)))
      : (season ? (season.board_points || defaultLeaguePoints(Number(season.league_boards ?? 4))) : null);
    for (let b = 0; b < Math.min(hb.length, ab.length); b++) {
      const home = who(hb[b]), away = who(ab[b]);
      if (!home || !away) continue;
      out.push({
        fixtureId: f.id, board: b, home, away,
        homeTeam: T.get(f.home_team)?.name || '?', awayTeam: T.get(f.away_team)?.name || '?',
        homeWhite: homeWhite({ col: f.colour }, b, boardPts),
      });
    }
  }
  return out;
}

const mention = p => (p.telegram ? '@' + p.telegram : p.name);

function chunk(text, max = 3800) {
  const parts = [];
  let cur = '';
  for (const line of text.split('\n')) {
    if (cur && cur.length + line.length + 1 > max) { parts.push(cur); cur = line; }
    else cur = cur ? cur + '\n' + line : line;
  }
  if (cur) parts.push(cur);
  return parts;
}

// ---------- checked results (BT-2) ----------

const ASK_LINK = 'Post the Lichess game link here, for example https://lichess.org/abcd1234. The bot checks the game and saves the result.';
const UNKNOWN_SENDER = 'I do not know your Telegram username. Add it in the app, or post the game link in the app.';

const stripUsername = s => String(s || '').replace(/^@/, '').trim().toLowerCase();

// Person id of the sender, from person_contacts.telegram, or null.
export function senderOf(d, m) {
  const u = stripUsername(m.from?.username);
  if (!u) return null;
  return (d.contacts || []).find(c => stripUsername(c.telegram) === u)?.person_id || null;
}

// Lichess game links of a message: [{ id, url }], at most 6, one per game.
export function linksOf(m) {
  const found = [];
  for (const x of String(m.text).match(/https:\/\/lichess\.org\/[^\s<>]+/gi) || []) found.push(x.replace(/[.,;:!?)\]]+$/, ''));
  for (const e of m.entities || []) if (e.type === 'text_link' && e.url) found.push(e.url);
  const out = new Map();
  for (const url of found) { const id = lichessGameId(url); if (id && !out.has(id)) out.set(id, { id, url }); }
  return [...out.values()].slice(0, 6);
}

// Messages of the group inside the playing days, before the results cutoff. The last version of an edited message wins.
export function eligibleMessages(d) {
  const { round } = d;
  const pairings = buildPairings(d);
  const byId = new Map();
  for (const u of d.updates || []) {
    const m = u.message || u.edited_message;
    if (!m || typeof m.text !== 'string') continue;
    if (String(m.chat?.id) !== String(d.chatId)) continue;
    const day = ist(m.date * 1000).date;
    // Results close at 23:00 IST (17:30 UTC) on playing day 2, as results_close_at() in the database.
    const inWindow = (day === round.day1 || day === round.day2) && m.date * 1000 < Date.parse(round.day2 + 'T17:30:00Z');
    // BT-4: tiebreak games have no end of the window. A later message counts only for an open tiebreak game.
    const late = !inWindow && !!d.tiebreakPairs?.length && m.date * 1000 >= Date.parse(round.day1 + 'T00:00:00+05:30');
    if (!inWindow && !late) continue;
    byId.set(m.message_id, { m, late });
  }
  return [...byId.values()].map(({ m, late }) => ({ m, late, links: linksOf(m), parsed: parseResults(m.text, pairings) }));
}

// fetchGame(id) for Lichess: game JSON, or null when Lichess has no such game. Throws when Lichess does not answer.
export const lichessFetcher = (fetchImpl = fetch, opts) => createLichessFetcher({ fetchImpl, ...opts });

const lc = s => String(s || '').toLowerCase();
const playerOf = p => lc(p?.user?.id || p?.user?.name);

// Reads and checks every link of every eligible message. Returns Map(message_id -> [result]).
// result: { ok: true, fixtureId, board, outcome, gameId, personId, skip? } | { ok: false, reason }.
// deps: { fetchGame(id) } (default: Lichess with the global fetch).
export async function checkMessages(d, deps = {}) {
  const fetchGame = deps.fetchGame || lichessFetcher(deps.fetch);
  const pairings = buildPairings(d);
  const rn = roundName(d.round.round);
  const existing = new Map((d.results || []).map(r => [r.fixture_id + '|' + r.board, r]));
  const out = new Map();
  for (const c of eligibleMessages(d)) {
    const personId = senderOf(d, c.m);
    if (!c.links.length || !personId) continue;
    const list = [];
    for (const { id } of c.links) list.push(await checkLink(id, c, personId));
    const kept = list.filter(Boolean);
    if (kept.length) out.set(c.m.message_id, kept);
  }
  return out;

  async function checkLink(id, c, personId) {
    let game;
    try { game = await fetchGame(id); }
    catch (e) { return { ok: false, reason: 'Lichess did not answer. Try again in a minute.' }; }
    if (!game) return { ok: false, reason: 'Lichess has no game with this link.' };
    const names = [playerOf(game.players?.white), playerOf(game.players?.black)];
    // BT-4: a game of the two players of an open tiebreak game (either colour order) goes to the tiebreak path.
    const tb = names[0] && names[1] && names[0] !== names[1] && (d.tiebreakPairs || []).find(t => {
      const pair = [lc(t.home.lichess), lc(t.away.lichess)];
      return pair.includes(names[0]) && pair.includes(names[1]);
    });
    if (tb) return checkTiebreak(tb, id, game, personId);
    if (c.late) return null;
    const pr = names[0] && names[1] && pairings.find(p => {
      const pair = [lc(p.home.lichess), lc(p.away.lichess)];
      return pair.includes(names[0]) && pair.includes(names[1]) && names[0] !== names[1];
    });
    if (!pr) return { ok: false, reason: `The players of this game are not paired in ${rn}.` };
    const r = await reportCore({ fixtureId: pr.fixtureId, board: pr.board, url: 'https://lichess.org/' + id }, {
      personId,
      loadBoard: async (fixtureId, board) => buildBoard({
        fixture: d.fixtures.find(f => f.id === fixtureId), season: d.season, round: d.round, lineups: d.lineups, people: d.people,
      }, board),
      fetchGame: async () => game,
      record: async () => ({}), // the write happens through record_checked_result after decide()
    });
    if (!r.ok) return r;
    // A result text next to the link must agree with the game.
    const said = c.parsed.results.filter(x => x.fixtureId === pr.fixtureId && x.board === pr.board);
    const wrong = said.find(x => x.outcome !== r.outcome);
    if (wrong || (!said.length && c.parsed.results.length && c.links.length === 1))
      return { ok: false, reason: `Your text does not match the game: the game shows ${pr.home.name} ${scoreText(r.outcome)} ${pr.away.name}.` };
    const have = existing.get(pr.fixtureId + '|' + pr.board);
    return { ok: true, fixtureId: pr.fixtureId, board: pr.board, outcome: r.outcome, gameId: id, personId, skip: have?.game_id === id && have.outcome === r.outcome };
  }

  // tb: { fixtureId, game, home, away ({ id, name, lichess }), prevAt (ms | null), have ({ game_id, outcome } | null) }.
  async function checkTiebreak(tb, id, game, personId) {
    const r = await reportTiebreakCore({ fixtureId: tb.fixtureId, game: tb.game, url: 'https://lichess.org/' + id }, {
      personId,
      loadTiebreak: async () => buildTiebreak({
        fixture: d.fixtures.find(f => f.id === tb.fixtureId), season: d.season, round: d.round,
        pair: { home_person: tb.home.id, away_person: tb.away.id }, people: [tb.home, tb.away], prevAt: tb.prevAt ?? null,
      }, tb.game),
      fetchGame: async () => game,
      record: async () => ({}), // the write happens through record_checked_tiebreak after decide()
    });
    if (!r.ok) return r;
    return { ok: true, kind: 'tiebreak', fixtureId: tb.fixtureId, game: tb.game, outcome: r.outcome, gameId: id, personId, gameAt: r.gameAt, skip: tb.have?.game_id === id && tb.have.outcome === r.outcome };
  }
}

const pk = p => p.fixtureId + '|' + p.board;
export const resultMap = d => new Map((d.results || []).map(r => [r.fixture_id + '|' + r.board, r.outcome]));
const botOpen = d => {
  const { season, round } = d;
  return !!season && !!round && !round.closed && season.bot_enabled !== false
    && (season.status === 'active' || (season.status === 'setup' && round.round < 0));
};

// d = {season, round, fixtures, teams, lineups, people, contacts, slots, results, updates, now(Date), chatId, sent(Set|array of log keys)}
// Returns {actions:[{type:'result',args,okText,replyTo} | {type:'send',text,replyTo?,logKeys?} | {type:'log',logKeys}]}
// This assumes every result write is accepted. The runner calls decideMessages(), writes the results, and then
// calls decideReport() with the results the database accepted, so a scorecard never shows a refused result.
export function decide(d) {
  const m = decideMessages(d);
  return { actions: [...m.actions, ...decideReport(d, m.results, m.actions.some(a => a.type === 'result'))] };
}

// Step 1: messages -> replies and result writes. results = the results map including the proposed writes.
export function decideMessages(d) {
  const actions = [];
  const results = resultMap(d);
  if (!botOpen(d)) return { actions, results };
  const { round } = d;
  const rn = roundName(round.round);
  const pairings = buildPairings(d);

  // 1. messages -> checked results. A result needs a Lichess game link; checkMessages() has read the games (d.checks).
  const taken = new Set(); // boards queued in this run
  for (const c of eligibleMessages(d)) {
    const { m } = c;
    const reply = text => actions.push({ type: 'send', text, replyTo: m.message_id });
    if (c.late && !d.checks?.get(m.message_id)?.length) continue; // after the window: only tiebreak links count
    if (!c.links.length) {
      if (c.parsed.results.length || c.parsed.looksLikeResult) reply(ASK_LINK);
      continue;
    }
    if (!senderOf(d, m)) { reply(UNKNOWN_SENDER); continue; }
    const refusals = [];
    for (const r of d.checks?.get(m.message_id) || []) {
      if (!r.ok) { if (!refusals.includes(r.reason)) refusals.push(r.reason); continue; }
      if (r.kind === 'tiebreak') {
        const key = r.fixtureId + '|tb' + r.game + '|' + r.gameId;
        if (r.skip || taken.has(key)) continue;
        taken.add(key);
        const f = d.fixtures.find(x => x.id === r.fixtureId), tp = d.tiebreakPairs.find(x => x.fixtureId === r.fixtureId && x.game === r.game);
        const tn = id => d.teams.find(t => t.id === id)?.name || '?';
        actions.push({
          type: 'result', rpc: 'record_checked_tiebreak', replyTo: m.message_id,
          args: { p_fixture: r.fixtureId, p_game: r.game, p_outcome: r.outcome, p_url: 'https://lichess.org/' + r.gameId, p_game_id: r.gameId, p_game_at: new Date(r.gameAt).toISOString(), p_person: r.personId },
          okText: `Recorded: ${tn(f.home_team)} v ${tn(f.away_team)}, tiebreak ${r.game + 1}: ${tp.home.name} ${scoreText(r.outcome)} ${tp.away.name} (game checked)`,
        });
        continue;
      }
      const key = r.fixtureId + '|' + r.board;
      if (r.skip || taken.has(key + '|' + r.gameId)) continue;
      taken.add(key + '|' + r.gameId);
      results.set(key, r.outcome);
      const p = pairings.find(x => pk(x) === key);
      actions.push({
        type: 'result', replyTo: m.message_id, resultKey: key,
        args: { p_fixture: r.fixtureId, p_board: r.board, p_outcome: r.outcome, p_url: 'https://lichess.org/' + r.gameId, p_game_id: r.gameId, p_person: r.personId },
        okText: `Recorded: ${rn}, ${p.homeTeam} v ${p.awayTeam}, B${r.board + 1}: ${p.home.name} ${scoreText(r.outcome)} ${p.away.name} (game checked)`,
      });
    }
    if (refusals.length) reply(`Not recorded. ${refusals.join(' ')}`);
  }
  return { actions, results };
}

// Step 2: scorecard and reminders. Playing days, plus the morning after day 2 (scorecard only, when this run recorded results).
// results = Map('fixture|board' -> outcome) of the results the database holds. recorded = a result was saved in this run.
export function decideReport(d, results, recorded) {
  const actions = [];
  if (!botOpen(d)) return actions;
  const { season, round } = d;
  const sent0 = d.sent || [], sent = new Set(sent0);
  const rn = roundName(round.round);
  const pairings = buildPairings(d);
  if (!round.day1 || !round.day2) return actions;
  const now = ist(d.now.getTime());
  const dayNum = now.date === round.day1 ? 1 : now.date === round.day2 ? 2 : 0;
  const dayAfter = now.date === ist(Date.parse(round.day2 + 'T00:00:00Z') + 24 * 3600 * 1000).date;
  if (!dayNum && !(dayAfter && recorded)) return actions;
  const slotMap = new Map();
  for (const s of d.slots || []) {
    const k = s.fixture_id + '|' + s.board;
    if (!slotMap.has(k)) slotMap.set(k, { h: [], a: [] });
    slotMap.get(k)[s.side] = s.times || [];
  }
  const agreed = p => {
    const a = agree(slotMap.get(pk(p)) || { h: [], a: [] });
    return a.ok ? a : null;
  };

  // Scorecard / fixture list slot = latest scheduled hour (09, 13, 17, 21 IST) that has started.
  // 13:00 (1 PM) on playing days posts only upcoming 4-hour games (no full scorecard).
  const slotHour = [...SLOT_HOURS].reverse().find(h => now.min >= h * 60);
  const wantSummary = slotHour !== undefined && (!dayNum || slotHour !== 13);
  const sumKey = !wantSummary ? null : `summary:${season.id}:${round.round}:${now.date}:${String(slotHour).padStart(2, '0')}`;
  if (sumKey && !sent.has(sumKey)) {
    const label = dayNum === 1 && slotHour === 9
      ? `${rn} fixtures & pairings, day 1 of 2 (${prettyDate(now.date)}, 09:00 IST)`
      : dayNum === 2 && slotHour === 9
        ? `${rn} pending games & overnight update, day 2 of 2 (${prettyDate(now.date)}, 09:00 IST)`
        : dayNum
          ? `${rn} scorecard, day ${dayNum} of 2 (${prettyDate(now.date)}, ${String(slotHour).padStart(2, '0')}:00 IST)`
          : `${rn} scorecard, results recorded after day 2 (${prettyDate(now.date)})`;
    const out = [label];
    // Board points of this round: playoffs use seasons.playoff_board_points, league and mock rounds seasons.board_points.
    const bp = round.round >= PLAYOFF_BASE
      ? (season.playoff_board_points || defaultPlayoffPoints(Number(season.team_size ?? 6)))
      : (season.board_points || defaultLeaguePoints(Number(season.league_boards ?? 4)));
    for (const f of [...d.fixtures].sort((a, b) => (a.slot ?? 0) - (b.slot ?? 0))) {
      const ps = pairings.filter(p => p.fixtureId === f.id);
      const hn = d.teams.find(t => t.id === f.home_team)?.name || '?';
      const an = d.teams.find(t => t.id === f.away_team)?.name || '?';
      const has = t => (d.lineups || []).some(l => l.fixture_id === f.id && l.team_id === t);
      const both = has(f.home_team) && has(f.away_team);
      // Forfeit, as in the app (rules.js forfeitOf): the opponent gets every board point.
      const ff = forfeitOf({ day1: round.day1, ff: f.forfeit, isMock: round.round < 0, isPlayoff: round.round >= PLAYOFF_BASE, hasH: has(f.home_team), hasA: has(f.away_team), now: d.now.getTime() });
      if (ff) {
        const all = bp.reduce((x, y) => x + Number(y), 0);
        const why = f.forfeit === ff ? 'forfeit confirmed by a host'
          : ff === 'both' ? 'forfeit: neither team had a lineup' : `forfeit: ${ff === 'h' ? hn : an} had no lineup`;
        out.push('', `${hn} ${pts(ff === 'a' ? all : 0)}–${pts(ff === 'h' ? all : 0)} ${an} · ${why}`);
        continue;
      }
      if (!both || !ps.length) { out.push('', `${hn} v ${an}: ${round.round < 0 && both ? 'no games' : 'lineups pending'}`); continue; }
      // Match score in board points, as in the app: a win earns the board's points, a draw half.
      let hs = 0, as = 0;
      for (const p of ps) {
        const res = results.get(pk(p)), v = Number(bp[p.board] ?? 0);
        if (res === 'H') hs += v; else if (res === 'A') as += v; else if (res === 'D') { hs += v / 2; as += v / 2; }
      }
      out.push('', `${hn} ${pts(hs)}–${pts(as)} ${an}`);
      for (const p of ps) {
        const res = results.get(pk(p));
        let st;
        if (res) st = `played: ${scoreText(res)}`;
        else {
          const a = agreed(p);
          st = !a ? 'no agreed time yet' : a.day === dayNum ? `${a.at} today` : `day ${a.day} at ${a.at}`;
        }
        const w = p.homeWhite ? ['W', 'B'] : ['B', 'W'];
        out.push(`B${p.board + 1} ${mention(p.home)} (${w[0]}) v ${mention(p.away)} (${w[1]}) · ${st}`);
      }
    }
    // An odd number of teams: the team with no match in this round rests (a bye). d.allTeams = every team of the season.
    const playing = new Set(d.fixtures.flatMap(f => [f.home_team, f.away_team]));
    const rests = (d.allTeams || []).filter(t => !playing.has(t.id)).map(t => t.name);
    if (rests.length && d.fixtures.length) out.push('', `Rests: ${rests.join(', ')}`);
    if (dayNum) out.push('', 'Post the Lichess game link here to record a result.');
    const parts = chunk(out.join('\n'));
    parts.forEach((text, i) => actions.push({ type: 'send', text, logKeys: i === parts.length - 1 ? [sumKey] : undefined }));
  }

  // Reminders: agreed start within the next 4 hours, no result yet, once per game.
  if (!dayNum) return actions;
  // The key holds the agreed day and time, so a reschedule gets a new reminder (decided 2027-01-02).
  // Old keys 'remind:fixture:board' (no day and time) count as "reminded for the current agreed time": no new
  // reminder the first run after the deploy; the new key is written without a message.
  // d.sent is ordered by time (oldest first), so the last timed key of a board is its most recent reminder.
  // A return to an earlier time (A, B, A) differs from the most recent reminder, so it is sent again.
  const reminded = new Map(); // 'remind:fixture:board' -> { bare, last }
  for (const k of sent0) {
    const m = /^(remind:[^:]+:\d+)(:.+)?$/.exec(k);
    if (!m) continue;
    const e = reminded.get(m[1]) || { bare: false, last: null };
    if (m[2]) e.last = k; else e.bare = true;
    reminded.set(m[1], e);
  }
  const soon = [], keys = [], quiet = [];
  for (const p of pairings) {
    if (results.get(pk(p))) continue;
    const a = agreed(p);
    if (!a || a.day !== dayNum) continue;
    const [h, mi] = a.at.split(':').map(Number);
    const diff = h * 60 + mi - now.min;
    if (diff < 0 || diff > REMIND_MIN) continue;
    const base = `remind:${p.fixtureId}:${p.board}`, key = `${base}:${a.day}:${a.at}`, prior = reminded.get(base);
    if (prior?.last === key) continue;
    if (prior && !prior.last) { quiet.push(key); continue; } // only an old key: already reminded for this time
    soon.push(`B${p.board + 1} ${mention(p.home)} v ${mention(p.away)} (${p.homeTeam} v ${p.awayTeam}) · ${prior?.last ? 'Rescheduled: now ' : ''}${a.at} IST`);
    keys.push(key);
  }
  if (quiet.length) actions.push({ type: 'log', logKeys: quiet });
  if (soon.length) actions.push({ type: 'send', text: 'Starting within 4 hours:\n' + soon.join('\n'), logKeys: keys });

  // At 17:00 & 21:00: tag players whose agreed game time already passed without a result.
  if (slotHour >= 17) {
    const missed = [], mKeys = [];
    for (const p of pairings) {
      if (results.get(pk(p))) continue;
      const a = agreed(p);
      if (!a) continue;
      const [h, mi] = a.at.split(':').map(Number);
      const passed = a.day < dayNum || (a.day === dayNum && h * 60 + mi < now.min);
      if (!passed) continue;
      const key = `missed:${p.fixtureId}:${p.board}:${a.day}:${a.at}`;
      if (sent.has(key)) continue;
      missed.push(`B${p.board + 1} ${mention(p.home)} v ${mention(p.away)} (${p.homeTeam} v ${p.awayTeam}) · scheduled day ${a.day} ${a.at} IST`);
      mKeys.push(key);
    }
    if (missed.length) actions.push({ type: 'send', text: 'Scheduled games without a result yet — please play or post the Lichess link:\n' + missed.join('\n'), logKeys: mKeys });
  }

  // On Day 2 at 21:00: final reminder to complete pending games before 23:00 IST.
  if (dayNum === 2 && slotHour === 21) {
    const fKey = `final:${season.id}:${round.round}`;
    if (!sent.has(fKey)) {
      const pending = pairings.filter(p => !results.get(pk(p)))
        .map(p => `B${p.board + 1} ${mention(p.home)} v ${mention(p.away)} (${p.homeTeam} v ${p.awayTeam})`);
      if (pending.length) {
        actions.push({
          type: 'send',
          text: `${rn} final reminder — complete pending games now (games posted after 23:00 IST will not be considered):\n` + pending.join('\n'),
          logKeys: [fKey],
        });
      }
    }
  }
  return actions;
}

// Telegram offset that makes the next run read the message of a refused write again.
// No update of that message in this batch: keep the stored offset (read everything again).
export function rewindOffset(updates, replyTo, stored) {
  const ids = updates.filter(u => (u.message || u.edited_message)?.message_id === replyTo).map(u => u.update_id);
  return ids.length ? Math.min(...ids) : stored;
}

// ---------- I/O shell ----------

async function main() {
  const env = process.env;
  const need = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID'];
  const missing = need.filter(k => !env[k]);
  if (missing.length) throw new Error('Missing env: ' + missing.join(', '));
  const dry = ['1', 'true'].includes(String(env.DRY_RUN || '').toLowerCase());
  const now = env.NOW ? new Date(env.NOW) : new Date();
  if (isNaN(now)) throw new Error('Bad NOW');
  const base = env.SUPABASE_URL.replace(/\/+$/, '') + '/rest/v1/';
  let failed = false;

  const rest = async (path, { method = 'GET', body, prefer } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json', ...(prefer ? { Prefer: prefer } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const t = await res.text();
    if (!res.ok) { const e = new Error(`Supabase ${method} ${path} -> ${res.status} ${t}`); e.status = res.status; e.body = t; throw e; }
    return t ? JSON.parse(t) : null;
  };
  const tg = async (method, body) => {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.ok) throw new Error(`Telegram ${method} -> ${res.status} ${j.description || ''}`);
    return j.result;
  };
  const inList = ids => `in.(${ids.join(',')})`;

  const stored = (await rest('bot_state?key=eq.telegram_offset&select=value'))[0]?.value?.offset;
  const updates = await tg('getUpdates', { offset: stored, timeout: 0, allowed_updates: ['message', 'edited_message'] });
  let newOffset = updates.length ? Math.max(...updates.map(u => u.update_id)) + 1 : stored;
  const saveOffset = async () => {
    if (dry || newOffset === undefined || newOffset === stored) return;
    await rest('bot_state?on_conflict=key', { method: 'POST', prefer: 'resolution=merge-duplicates', body: { key: 'telegram_offset', value: { offset: newOffset } } });
  };

  // Announce newly opened season registrations even when no round is active yet.
  try {
    const openSeasons = await rest('seasons?status=eq.setup&entries_open=is.true&entries_closed_at=is.null&select=id,name,slug,status,entries_open,entries_closed_at,entries_close_at,time_control,team_size,n_teams');
    if (openSeasons.length) {
      const sentOpen = await rest(`bot_log?key=like.${encodeURIComponent('entries_open_tg:')}*&select=key`);
      const openActions = announceOpenEntries({ seasons: openSeasons, sent: sentOpen.map(r => r.key), now, appUrl: env.APP_URL });
      for (const a of openActions) {
        if (dry) console.log('[dry] send:\n' + a.text + '\n');
        else {
          // Claim key before sending so a concurrent Edge Function call cannot double-post.
          const key = a.logKeys[0];
          const claimed = await rest('bot_log', { method: 'POST', prefer: 'resolution=ignore-duplicates,return=representation', body: [{ key }] });
          if (!Array.isArray(claimed) || !claimed.length) continue;
          try {
            await tg('sendMessage', { chat_id: env.TELEGRAM_CHAT_ID, text: a.text });
          } catch (sendErr) {
            await rest(`bot_log?key=eq.${encodeURIComponent(key)}`, { method: 'DELETE' }).catch(() => {});
            throw sendErr;
          }
        }
      }
    }
  } catch (e) {
    failed = true;
    console.error('Season-open announcement check failed:', e.message);
  }

  // The season in progress first; otherwise an upcoming season that is playing a mock round (only when bot is enabled).
  let season = null, round = null;
  for (const s of await rest('seasons?bot_enabled=is.true&status=in.(active,setup)&select=id,name,status,bot_enabled,board_points,playoff_board_points,league_boards,team_size,time_control&order=status.asc,created_at.desc')) {
    const r = activeRound(await rest(`rounds?season_id=eq.${s.id}&select=*&order=round.asc`), s.status);
    if (r) { season = s; round = r; break; }
  }
  if (!season || !round) { await saveOffset(); console.log('No active round with bot enabled.'); return; }

  const fixtures = await rest(`fixtures?season_id=eq.${season.id}&round=eq.${round.round}&select=*&order=slot.asc`);
  const fids = fixtures.map(f => f.id);
  const tids = [...new Set(fixtures.flatMap(f => [f.home_team, f.away_team]))];
  let teams = [], lineups = [], people = [], contacts = [], slots = [], results = [];
  const allTeams = await rest(`teams?season_id=eq.${season.id}&select=id,name`);
  if (fids.length) {
    [teams, lineups, slots, results] = await Promise.all([
      rest(`teams?id=${inList(tids)}&select=id,name`),
      rest(`lineups?fixture_id=${inList(fids)}&select=fixture_id,team_id,boards`),
      rest(`slots?fixture_id=${inList(fids)}&select=fixture_id,board,side,times`),
      rest(`results?fixture_id=${inList(fids)}&select=fixture_id,board,outcome,game_id`),
    ]);
    const pids = [...new Set(lineups.flatMap(l => l.boards || []).filter(Boolean))];
    if (pids.length) people = await rest(`people?id=${inList(pids)}&select=id,name,lichess`);
    // Every known Telegram username: the sender of a result may not play in this round.
    contacts = await rest('person_contacts?telegram=not.is.null&select=person_id,telegram');
  }
  // BT-4: open tiebreak games of playoff matches (decided by tiebreak_open, the two players by tiebreak_pair).
  const tiebreakPairs = [];
  const pfx = fixtures.filter(f => f.round >= 100);
  if (pfx.length) {
    const rows = await rest(`tiebreaks?fixture_id=${inList(pfx.map(f => f.id))}&select=fixture_id,game,outcome,game_id,game_at&order=game.asc`);
    for (const f of pfx) {
      const mine = rows.filter(x => x.fixture_id === f.id);
      let g = 0;
      while (mine.find(x => x.game === g)?.outcome === 'D') g++;
      if (mine.some(x => x.outcome === 'H' || x.outcome === 'A')) continue; // decided
      if (!await rest('rpc/tiebreak_open', { method: 'POST', body: { p_fixture: f.id, p_game: g } })) continue;
      const pr = (await rest('rpc/tiebreak_pair', { method: 'POST', body: { p_fixture: f.id, p_game: g } }))?.[0];
      if (!pr?.home_person || !pr?.away_person) continue;
      const pp = await rest(`people?id=${inList([pr.home_person, pr.away_person])}&select=id,name,lichess`);
      const who = id => pp.find(x => x.id === id);
      if (!who(pr.home_person) || !who(pr.away_person)) continue;
      const prev = mine.find(x => x.game === g - 1), have = mine.find(x => x.game === g);
      tiebreakPairs.push({ fixtureId: f.id, game: g, home: who(pr.home_person), away: who(pr.away_person), prevAt: prev?.game_at ? Date.parse(prev.game_at) : null, have: have || null });
    }
  }
  const logRows = [
    ...(await rest(`bot_log?key=like.${encodeURIComponent(`summary:${season.id}:${round.round}:`)}*&select=key`)),
    ...(await rest(`bot_log?key=like.${encodeURIComponent(`final:${season.id}:${round.round}`)}*&select=key`)),
  ];
  // Reminder and missed-game keys of this round's matches only. One query per match keeps each
  // result far below PostgREST's row limit, however many keys earlier rounds left in bot_log.
  for (const f of fixtures) {
    for (const kind of ['remind', 'missed']) {
      logRows.push(...(await rest(`bot_log?key=like.${encodeURIComponent(`${kind}:${f.id}:`)}*&select=key,at&order=at.asc`)));
    }
  }

  const input = {
    season, round, fixtures, teams, allTeams, lineups, people, contacts, slots, results, tiebreakPairs, updates, now,
    chatId: env.TELEGRAM_CHAT_ID, sent: logRows.map(r => r.key),
  };
  input.checks = await checkMessages(input);
  const say = (text, replyTo) => tg('sendMessage', {
    chat_id: env.TELEGRAM_CHAT_ID, text, ...(replyTo ? { reply_to_message_id: replyTo, allow_sending_without_reply: true } : {}),
  });

  // Results first. The scorecard and reminders are built afterwards from the results the database accepted.
  const accepted = resultMap(input);
  let recorded = false, stopped = false, count = 0;
  // A reminder key can exist already (time A again after B): merge-duplicates moves its "at" to now, so it is the latest.
  // Other keys keep ignore-duplicates. The bot uses the service role, which bypasses RLS, so the update is allowed.
  const writeKeys = async keys => {
    const rem = keys.filter(k => k.startsWith('remind:')), rest0 = keys.filter(k => !k.startsWith('remind:'));
    if (rest0.length) await rest('bot_log?on_conflict=key', { method: 'POST', prefer: 'resolution=ignore-duplicates', body: rest0.map(key => ({ key })) });
    if (rem.length) await rest('bot_log?on_conflict=key', { method: 'POST', prefer: 'resolution=merge-duplicates', body: rem.map(key => ({ key, at: new Date().toISOString() })) });
  };
  const exec = async list => {
    count += list.length;
    for (const a of list) {
      try {
        if (a.type === 'result') {
          if (dry) console.log('[dry] ' + (a.rpc || 'record_checked_result'), JSON.stringify(a.args), '\n' + a.okText + '\n');
          else {
            try { await rest('rpc/' + (a.rpc || 'record_checked_result'), { method: 'POST', body: a.args }); }
            catch (e) {
              // The database refuses (results closed, game already saved, ...): tell the sender, do not fail the run.
              let msg = '';
              try { msg = e.status === 400 ? JSON.parse(e.body).message || '' : ''; } catch { /* not JSON */ }
              if (!msg) throw e;
              console.log('Refused: ' + msg);
              await say(`Not recorded. ${msg}`, a.replyTo);
              continue;
            }
          }
          recorded = true;
          if (a.resultKey) accepted.set(a.resultKey, a.args.p_outcome);
          // The result is saved: a failed confirmation must not stop the later results.
          if (!dry) await say(a.okText, a.replyTo).catch(e => { failed = true; console.error(e.message); });
        } else if (a.type === 'send') {
          if (dry) console.log('[dry] send' + (a.replyTo ? ` (reply to ${a.replyTo})` : '') + ':\n' + a.text + '\n');
          else {
            await tg('sendMessage', {
              chat_id: env.TELEGRAM_CHAT_ID, text: a.text,
              ...(a.replyTo ? { reply_to_message_id: a.replyTo, allow_sending_without_reply: true } : {}),
            });
            if (a.logKeys) await writeKeys(a.logKeys);
          }
        } else if (a.type === 'log') {
          if (dry) console.log('[dry] log: ' + a.logKeys.join(', ') + '\n');
          else await writeKeys(a.logKeys);
        }
      } catch (e) {
        failed = true;
        console.error(e.message);
        if (a.type === 'result') { // keep order: do not reply about unsaved results
          // Telegram sends this message and all later ones again on the next run.
          newOffset = rewindOffset(updates, a.replyTo, stored);
          stopped = true;
          return;
        }
      }
    }
  };
  await exec(decideMessages(input).actions);
  if (!stopped) await exec(decideReport(input, accepted, recorded));
  await saveOffset();
  console.log(`Done. ${count} action(s), ${updates.length} update(s).`);
  if (failed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(e => { console.error(e); process.exit(1); });
