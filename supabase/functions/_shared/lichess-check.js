// Checks a Lichess game against the board it is posted for. Plain ES module, no dependencies.
// Runs in the browser (demo store), in Node (tests) and in Deno (Edge Function report-result).
// Rule (user decision, 2026-12-15): a member posts the game link; the server reads the game on Lichess and
// saves the result only if the game matches the board.

// 8-character game id from a Lichess game URL, or ''.
// Accepts https://lichess.org/<id>, /<id>/black, /<id>/white, 12-character player URLs, a query or a hash.
export function lichessGameId(url) {
  if (typeof url !== 'string') return '';
  const m = /^https:\/\/lichess\.org\/([A-Za-z0-9]{8})(?:[A-Za-z0-9]{4})?(?:\/(?:white|black))?\/?(?:[?#].*)?$/.exec(url.trim());
  return m ? m[1] : '';
}

// Default (league) White pattern for colour code 1 (0-based board): White on boards 1 and 4 (0, 3),
// then alternating Black/White from board 5 (White on odd 0-based boards >= 4).
const leagueWhite = board => (board < 4 ? board === 0 || board === 3 : board % 2 === 1);

// Default playoff board points for team size n: board k (1-based) = n - 0.5 (k - 1),
// with +0.5 on the last board for n = 6 and n = 10 so White and Black split equally (PO-6, 17 Dec 2026).
export function defaultPlayoffPoints(size = 6) {
  const pts = Array.from({ length: size }, (_, k) => size - 0.5 * k);
  if (size === 6 || size === 10) pts[pts.length - 1] += 0.5;
  return pts;
}

// Default league board points for b boards (same balanced scheme as defaultPlayoffPoints).
export const defaultLeaguePoints = (boards = 4) => defaultPlayoffPoints(boards);

// Finds an exact equal-points White/Black split of playoff board points `pts` (0-based board indexes).
// Returns { ok: true, white: [0-based indexes], whitePts, blackPts } or { ok: false, white: null, low, high }
// where low < high is the closest possible split.
// Tie-break when several exact splits exist:
//   1. Prefer the existing pattern (boards 1, 4, 6, 8, ...) if it already splits the points equally.
//   2. Otherwise, among all exact splits containing board 1 (index 0), choose the one closest to equal
//      board count (|2 * |W| - n| minimal), and tie-break by lexicographically smallest board list.
export function playoffColourSplit(pts) {
  if (!Array.isArray(pts) || pts.length < 2) return { ok: false, white: null, low: 0, high: Number(pts?.[0] || 0) };
  const n = pts.length;
  // Multiply by 2 so half-point values are exact integers.
  const w = pts.map(x => Math.round(Number(x) * 2));
  const total = w.reduce((a, b) => a + b, 0);

  if (total % 2 === 0) {
    const target = total / 2;
    const oldW = [];
    let oldSum = 0;
    for (let b = 0; b < n; b++) if (leagueWhite(b)) { oldW.push(b); oldSum += w[b]; }
    if (oldSum === target) return { ok: true, white: oldW, whitePts: target / 2, blackPts: target / 2 };
  }

  const limit = 1 << n;
  const target = total / 2;
  let bestExact = null;
  let bestCountDiff = Infinity;
  let bestCloseDiff = Infinity;
  let bestCloseSum = 0;

  const cmpLex = (a, b) => {
    const m = Math.min(a.length, b.length);
    for (let i = 0; i < m; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return a.length - b.length;
  };

  // Every partition has one side containing board 0 (board 1); enumerating proper subsets with bit 0 set covers all splits once.
  for (let mask = 1; mask < limit - 1; mask += 2) {
    let sum = 0;
    for (let b = 0; b < n; b++) if (mask & (1 << b)) sum += w[b];
    if (total % 2 === 0 && sum === target) {
      const boards = [];
      for (let b = 0; b < n; b++) if (mask & (1 << b)) boards.push(b);
      const countDiff = Math.abs(2 * boards.length - n);
      if (!bestExact || countDiff < bestCountDiff || (countDiff === bestCountDiff && cmpLex(boards, bestExact) < 0)) {
        bestExact = boards;
        bestCountDiff = countDiff;
      }
    } else if (!bestExact) {
      const diff = Math.abs(total - 2 * sum);
      if (diff < bestCloseDiff) { bestCloseDiff = diff; bestCloseSum = sum; }
    }
  }

  if (bestExact) return { ok: true, white: bestExact, whitePts: target / 2, blackPts: target / 2 };
  const a = bestCloseSum / 2, b = (total - bestCloseSum) / 2;
  return { ok: false, white: null, low: Math.min(a, b), high: Math.max(a, b) };
}

// 0-based board indexes where colour code 1 gives the first-listed team White in a playoff match.
// Falls back to the league pattern if a legacy season has unsplittable points.
export function playoffWhiteBoards(pts) {
  const s = playoffColourSplit(pts);
  if (s.ok) return s.white;
  return Array.isArray(pts) ? pts.map((_, b) => b).filter(leagueWhite) : [];
}

// Colours per board. Same rule as homeWhite() in js/rules.js (a test compares them).
// colour: fixtures.colour (1 or 2). board: 0-based.
// playoffPoints: season's playoff board points for a playoff match, or null/undefined for league and mock rounds.
export function boardHomeIsWhite(colour, board, playoffPoints = null) {
  const w = Array.isArray(playoffPoints) && playoffPoints.length
    ? playoffWhiteBoards(playoffPoints).includes(board)
    : leagueWhite(board);
  return (colour === 1) === w;
}

const UNFINISHED = { created: 'has not started', started: 'is still being played', aborted: 'was aborted', noStart: 'never started', unknownFinish: 'has an unknown end' };
const TC = { '5+5': [300, 5], '10+5': [600, 5], '15+10': [900, 10] };
const lower = s => String(s || '').toLowerCase();
const who = p => lower(p?.user?.id || p?.user?.name);

// Parts shared by checkGame and checkTiebreakGame. Each returns a refusal { ok: false, reason } or null.
const gameExists = game => (!game || typeof game !== 'object' || !game.id ? { ok: false, reason: 'Lichess did not return a game for this link.' } : null);
const gameState = game => {
  if (game.variant && game.variant !== 'standard') return { ok: false, reason: `This game is a ${game.variant} game. Only standard chess counts.` };
  if (UNFINISHED[game.status]) return { ok: false, reason: `This game ${UNFINISHED[game.status]}. Post the link when the game is finished.` };
  return null;
};
const gameClock = (game, timeControl) => {
  const tc = TC[timeControl];
  return !tc || game.clock?.initial !== tc[0] || game.clock?.increment !== tc[1] ? { ok: false, reason: `The time control must be ${timeControl}.` } : null;
};
// Winner of a finished game: 'white', 'black', 'draw', or a refusal.
const gameEnd = game => {
  if (game.status === 'cheat') return { ok: false, reason: 'Lichess marked this game. A host decides the result.' };
  // A finished game without a winner is a draw: draw, stalemate, and a flag fall or a timeout claim
  // against a side that cannot mate (status outoftime / timeout with no winner). Review fix 2, 15 Dec 2026.
  // Mate and resign always have a winner; without one the data is wrong.
  const hasWinner = game.winner === 'white' || game.winner === 'black';
  if (!hasWinner && ['mate', 'resign', 'variantEnd'].includes(game.status)) return { ok: false, reason: 'Lichess shows no result for this game. A host can record it.' };
  return { ok: true, win: hasWinner ? game.winner : 'draw' };
};

// game: Lichess export JSON. exp: { white, black (lowercase Lichess usernames), homeIsWhite, timeControl, from, to (ms) }.
// Returns { ok: true, outcome: 'H' | 'A' | 'D' } or { ok: false, reason }.
export function checkGame(game, exp) {
  const bad0 = gameExists(game) || gameState(game);
  if (bad0) return bad0;
  const w = who(game.players?.white), b = who(game.players?.black), ew = lower(exp.white), eb = lower(exp.black);
  if (w === ew && b === eb) { /* right players, right colours */ }
  else if (w === eb && b === ew) return { ok: false, reason: `The colours are swapped: ${ew} must play White and ${eb} Black on this board. A host can record this result.` };
  else return { ok: false, reason: `The players do not match this board. Expected ${ew} (White) against ${eb} (Black).` };
  const bad1 = gameClock(game, exp.timeControl);
  if (bad1) return bad1;
  const at = Number(game.createdAt);
  if (!Number.isFinite(at) || at < exp.from || at > exp.to) return { ok: false, reason: 'This game was not played in the playing days of this round.' };
  if (Array.isArray(exp.days) && exp.days.length) {
    const istDay = new Date(at + 330 * 60000).toISOString().slice(0, 10);
    if (!exp.days.includes(istDay)) return { ok: false, reason: 'This game was not played on play day 1 or play day 2 of this round.' };
  }
  const end = gameEnd(game);
  if (!end.ok) return end;
  if (end.win === 'draw') return { ok: true, outcome: 'D' };
  return { ok: true, outcome: (end.win === 'white') === !!exp.homeIsWhite ? 'H' : 'A' };
}

// Tiebreak game (5+5). The player with more league games chooses colours, so either colour order is accepted.
// exp: { home, away (lowercase Lichess usernames of the two players), from (ms: 00:00 IST on playing day 1),
//        prevAt (ms: createdAt of the previous tiebreak game of the match, or null) }. No end of the window.
// Returns { ok: true, outcome: 'H' | 'A' | 'D', at (ms) } or { ok: false, reason }.
export function checkTiebreakGame(game, exp) {
  const bad0 = gameExists(game) || gameState(game);
  if (bad0) return bad0;
  const w = who(game.players?.white), b = who(game.players?.black), eh = lower(exp.home), ea = lower(exp.away);
  const homeIsWhite = w === eh && b === ea;
  if (!homeIsWhite && !(w === ea && b === eh)) return { ok: false, reason: `The players do not match this tiebreak game. Expected ${eh} against ${ea}.` };
  const bad1 = gameClock(game, '5+5');
  if (bad1) return bad1;
  const at = Number(game.createdAt);
  if (!Number.isFinite(at) || at < exp.from) return { ok: false, reason: 'This game was not played in the playing days of this round.' };
  if (exp.prevAt != null && at <= exp.prevAt) return { ok: false, reason: 'This game was played before the previous tiebreak game. Post the game that follows it.' };
  const end = gameEnd(game);
  if (!end.ok) return end;
  if (end.win === 'draw') return { ok: true, outcome: 'D', at };
  return { ok: true, outcome: (end.win === 'white') === homeIsWhite ? 'H' : 'A', at };
}
