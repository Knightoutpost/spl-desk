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

// Colours per board. Same rule as homeWhite() in js/rules.js (a test compares them).
// colour: fixtures.colour (1 or 2). board: 0-based.
export const boardHomeIsWhite = (colour, board) => (colour === 1) === (board < 4 ? board === 0 || board === 3 : board % 2 === 1);

const UNFINISHED = { created: 'has not started', started: 'is still being played', aborted: 'was aborted', noStart: 'never started', unknownFinish: 'has an unknown end' };
const TC = { '10+5': [600, 5], '15+10': [900, 10] };
const lower = s => String(s || '').toLowerCase();
const who = p => lower(p?.user?.id || p?.user?.name);

// game: Lichess export JSON. exp: { white, black (lowercase Lichess usernames), homeIsWhite, timeControl, from, to (ms) }.
// Returns { ok: true, outcome: 'H' | 'A' | 'D' } or { ok: false, reason }.
export function checkGame(game, exp) {
  if (!game || typeof game !== 'object' || !game.id) return { ok: false, reason: 'Lichess did not return a game for this link.' };
  if (game.variant && game.variant !== 'standard') return { ok: false, reason: `This game is a ${game.variant} game. Only standard chess counts.` };
  if (UNFINISHED[game.status]) return { ok: false, reason: `This game ${UNFINISHED[game.status]}. Post the link when the game is finished.` };
  const w = who(game.players?.white), b = who(game.players?.black), ew = lower(exp.white), eb = lower(exp.black);
  if (w === ew && b === eb) { /* right players, right colours */ }
  else if (w === eb && b === ew) return { ok: false, reason: `The colours are swapped: ${ew} must play White and ${eb} Black on this board. A host can record this result.` };
  else return { ok: false, reason: `The players do not match this board. Expected ${ew} (White) against ${eb} (Black).` };
  const tc = TC[exp.timeControl];
  if (!tc || game.clock?.initial !== tc[0] || game.clock?.increment !== tc[1]) return { ok: false, reason: `The time control must be ${exp.timeControl}.` };
  const at = Number(game.createdAt);
  if (!Number.isFinite(at) || at < exp.from || at > exp.to) return { ok: false, reason: 'This game was not played in the playing days of this round.' };
  if (game.status === 'cheat') return { ok: false, reason: 'Lichess marked this game. A host decides the result.' };
  // A finished game without a winner is a draw: draw, stalemate, and a flag fall or a timeout claim
  // against a side that cannot mate (status outoftime / timeout with no winner). Review fix 2, 15 Dec 2026.
  // Mate and resign always have a winner; without one the data is wrong.
  const hasWinner = game.winner === 'white' || game.winner === 'black';
  if (!hasWinner && ['mate', 'resign', 'variantEnd'].includes(game.status)) return { ok: false, reason: 'Lichess shows no result for this game. A host can record it.' };
  const win = hasWinner ? game.winner : 'draw';
  if (win === 'draw') return { ok: true, outcome: 'D' };
  return { ok: true, outcome: (win === 'white') === !!exp.homeIsWhite ? 'H' : 'A' };
}
