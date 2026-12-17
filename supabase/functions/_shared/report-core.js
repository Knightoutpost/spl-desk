// Logic of the Edge Function report-result. Plain ES module; the dependencies are injected so Node tests can fake them.
import { lichessGameId, checkGame, checkTiebreakGame, boardHomeIsWhite, defaultPlayoffPoints, defaultLeaguePoints } from './lichess-check.js';

const IST_MS = 330 * 60000;
const day = d => Date.UTC(+String(d).slice(0, 4), +String(d).slice(5, 7) - 1, +String(d).slice(8, 10));

// Turns database rows into the board data checkGame needs, or { error }.
// rows: { fixture, season, round (rounds row or null), lineups: [{ team_id, boards }], people: [{ id, lichess }] }.
export function buildBoard(rows, board) {
  const { fixture: f, season: s, round, lineups = [], people = [] } = rows;
  if (!f || !s) return { error: 'Match not found.' };
  const n = f.round >= 100 ? s.team_size : s.league_boards;
  if (!Number.isInteger(board) || board < 0 || board >= n) return { error: 'Pick a board.' };
  const home = lineups.find(l => l.team_id === f.home_team), away = lineups.find(l => l.team_id === f.away_team);
  if (!home || !away) return { error: 'Both lineups must be in first.' };
  const hid = home.boards?.[board], aid = away.boards?.[board];
  if (!hid || !aid) return { error: 'There is no game on this board.' };
  const li = id => people.find(p => p.id === id)?.lichess;
  const boardPts = f.round >= 100
    ? (s.playoff_board_points || defaultPlayoffPoints(Number(s.team_size ?? 6)))
    : (s.board_points || defaultLeaguePoints(Number(s.league_boards ?? 4)));
  const homeIsWhite = boardHomeIsWhite(f.colour, board, boardPts), hl = li(hid), al = li(aid);
  if (!hl || !al) return { error: 'A player of this board has no Lichess username.' };
  // No playing days: no time window, so an old game between the same players would pass (review of PR #43, 2026-12-16).
  if (!round?.day1 || !round?.day2) return { error: 'This round has no playing days yet. Ask a host to record this result.' };
  return {
    white: homeIsWhite ? hl : al, black: homeIsWhite ? al : hl, homeIsWhite, timeControl: s.time_control,
    // Window: from 00:00 IST on playing day 1 to 23:00 IST on playing day 2 (when results close), restricted to those two IST dates.
    from: day(round.day1) - IST_MS,
    to: day(round.day2) + 17.5 * 3600000,
    days: [String(round.day1).slice(0, 10), String(round.day2).slice(0, 10)],
  };
}

// deps: { personId, loadBoard(fixtureId, board) -> board data | { error }, fetchGame(id) -> game JSON | null (not found),
//         record({ fixtureId, board, outcome, url, gameId, personId }) -> { error? } }.
// Returns { ok: true, outcome, gameId } or { ok: false, reason }.
export async function reportCore({ fixtureId, board, url }, deps) {
  const id = lichessGameId(url);
  if (!id) return { ok: false, reason: 'Paste the Lichess game link, for example https://lichess.org/abcd1234.' };
  if (!deps.personId) return { ok: false, reason: 'Your account is not linked to a player. Ask a host.' };
  const exp = await deps.loadBoard(fixtureId, board);
  if (!exp || exp.error) return { ok: false, reason: exp?.error || 'Match not found.' };
  let game;
  try { game = await deps.fetchGame(id); }
  catch (e) { return { ok: false, reason: 'Lichess did not answer. Try again in a minute.' }; }
  if (!game) return { ok: false, reason: 'Lichess has no game with this link.' };
  const c = checkGame(game, exp);
  if (!c.ok) return c;
  const r = await deps.record({ fixtureId, board, outcome: c.outcome, url: 'https://lichess.org/' + id, gameId: id, personId: deps.personId });
  if (r?.error) return { ok: false, reason: r.error };
  return { ok: true, outcome: c.outcome, gameId: id };
}

// Turns database rows into the tiebreak data checkTiebreakGame needs, or { error }. Tiebreaks have no end of the window.
// rows: { fixture, season, round (rounds row or null), pair: { home_person, away_person } | null, people: [{ id, lichess }], prevAt (ms | null) }.
export function buildTiebreak(rows, game) {
  const { fixture: f, season: s, round, pair, people = [], prevAt = null } = rows;
  if (!f || !s) return { error: 'Match not found.' };
  if (!(f.round >= 100)) return { error: 'A tiebreak game is played only in a playoff match.' };
  if (!Number.isInteger(game) || game < 0 || game >= s.team_size) return { error: 'Pick a tiebreak game.' };
  if (!pair?.home_person || !pair?.away_person) return { error: 'A captain must pick the tiebreak player first: two or more players share the fewest league games.' };
  const li = id => people.find(p => p.id === id)?.lichess, hl = li(pair.home_person), al = li(pair.away_person);
  if (!hl || !al) return { error: 'A player of this tiebreak game has no Lichess username.' };
  if (!round?.day1 || !round?.day2) return { error: 'This round has no playing days yet. Ask a host to record this result.' };
  return { home: hl, away: al, from: day(round.day1) - IST_MS, prevAt };
}

// deps: { personId, loadTiebreak(fixtureId, game) -> tiebreak data | { error }, fetchGame(id),
//         record({ fixtureId, game, outcome, url, gameId, gameAt (ms), personId }) -> { error? } }.
// Returns { ok: true, outcome, gameId, gameAt (ms) } or { ok: false, reason }.
export async function reportTiebreakCore({ fixtureId, game, url }, deps) {
  const id = lichessGameId(url);
  if (!id) return { ok: false, reason: 'Paste the Lichess game link, for example https://lichess.org/abcd1234.' };
  if (!deps.personId) return { ok: false, reason: 'Your account is not linked to a player. Ask a host.' };
  const exp = await deps.loadTiebreak(fixtureId, game);
  if (!exp || exp.error) return { ok: false, reason: exp?.error || 'Match not found.' };
  let g;
  try { g = await deps.fetchGame(id); }
  catch (e) { return { ok: false, reason: 'Lichess did not answer. Try again in a minute.' }; }
  if (!g) return { ok: false, reason: 'Lichess has no game with this link.' };
  const c = checkTiebreakGame(g, exp);
  if (!c.ok) return c;
  const r = await deps.record({ fixtureId, game, outcome: c.outcome, url: 'https://lichess.org/' + id, gameId: id, gameAt: c.at, personId: deps.personId });
  if (r?.error) return { ok: false, reason: r.error };
  return { ok: true, outcome: c.outcome, gameId: id, gameAt: c.at };
}

// Shared Lichess game export fetcher with timeout (AbortController) and one retry on HTTP 429.
// Returns game JSON, or null on 404. Throws on timeout, network error, or non-OK status after retry.
export function createLichessFetcher({
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000,
  retryDelayMs = 1500,
  sleep = ms => new Promise(r => setTimeout(r, ms)),
} = {}) {
  return async function fetchGame(id) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctrl && timeoutMs > 0 ? setTimeout(() => ctrl.abort(new Error('Lichess timeout')), timeoutMs) : null;
      let retryWait = null;
      try {
        const res = await fetchImpl(`https://lichess.org/game/export/${id}`, {
          headers: { Accept: 'application/json' },
          ...(ctrl ? { signal: ctrl.signal } : {}),
        });
        if (res.status === 404) return null;
        if (res.status === 429 && attempt === 0) {
          const ra = Number(res.headers?.get?.('retry-after'));
          retryWait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 5000) : retryDelayMs;
        } else {
          if (!res.ok) throw new Error('Lichess ' + res.status);
          return await res.json();
        }
      } finally {
        if (timer) clearTimeout(timer);
      }
      await sleep(retryWait);
    }
    throw new Error('Lichess 429');
  };
}
