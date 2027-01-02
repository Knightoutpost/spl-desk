import { lichessGameId, checkGame, boardHomeIsWhite, defaultPlayoffPoints, defaultLeaguePoints, playoffColourSplit, playoffWhiteBoards } from '../supabase/functions/_shared/lichess-check.js';
export { lichessGameId, checkGame, boardHomeIsWhite, defaultPlayoffPoints, defaultLeaguePoints, playoffColourSplit, playoffWhiteBoards };

// League rules. Pure functions, no DOM, no network.
// All functions read a season state S built by buildState() in data.js:
//   S.season  {id,name,slug,status,cfg:{jokers,cdSwaps,subs},latePenalty,bp:[4,3.5,3,2.5],bonusPlaces:[4,4,2,2,1,1,0,0],
//              teamSize (players per team, even 4-12, default 6), legs (1 = single, 2 = double round robin, default 1),
//              leagueBoards (boards in a league match: 4, or teamSize - 2 from 8 players; bp has this many values; default 4),
//              nTeams (4-30, odd or even; set by the organizer, or null = count the roster), pbp (playoff board points, teamSize values)}
//   S.submitted, S.late  Sets of "t|r": lineups that are in / that were sent after the deadline
//   S.teams   [{id,name,captainId,players:[{id,name,li,pot,left,reason,joined}]}]
//             left = first round (as stored) the player misses after leaving the team; joined = first round of a replacement.
//   S.pm      {personId: {...player, t: teamIndex}}
//   S.fixtures [round][slot] = {id,h,a,col,date}   (h,a = team index)
//   S.lineups {"t|r": {b:[pid x leagueBoards], subs:[{b,out,in}]}}
//   S.results {"r|i": ['H'|'D'|'A'|'X'|'' x leagueBoards]}
//   With an odd number of teams one team rests (a bye) in each round: it has no fixture and no lineup that round.
//   S.slots   {"r|i|b": {h:['','',''], a:['','','']}}
//   S.bonus   {teamIndex: [place1, place2]}
//   S.mock    the mock rounds, in the same shape with S.mock.isMock = true (see buildState).
//             Mock rounds are practice: they never count in standings, coverage, the lineup sequence,
//             late penalties or the substitution limit. Those functions read the league state only.

export const POTS = 'ABCD';
export const grp = p => (p && (p.pot === 'A' || p.pot === 'B') ? 'AB' : 'CD');

// A player who left the team (disqualified or withdrew) plays only before p.left; a replacement from p.joined.
// r is the round index of the part S (league, mock or playoffs). Same rule as plays_in() in the database.
export const plays = (S, p, r) => { const d = dbRound(S, r); return !!p && (p.left == null || d < p.left) && (p.joined == null || d >= p.joined); };
export const roster = (S, t, r) => S.teams[t].players.filter(p => plays(S, p, r));
const notPlaying = (S, t, r, f) => f.map(id => S.pm[id]).filter(p => p && p.t === t && !plays(S, p, r))
  .map(p => `${p.name} does not play for the team in this round (${p.left != null ? 'left the team' : 'a replacement from a later round'}).`);

// Season shape. teamSize and legs default to 6 and 1 (older seasons, and test states without them).
export const teamSize = S => S.season?.teamSize ?? 6;
export const legsOf = S => S.season?.legs ?? 1;
// Boards in a league match (any even count from 4 up to teamSize; defaults to max(4, teamSize - 2)).
export const leagueBoards = S => S.season?.leagueBoards ?? 4;
export const halfBoards = S => leagueBoards(S) / 2;
export const defaultLeagueBoards = (size = 6) => (size <= 4 ? 4 : size - 2);
// Valid league boards for a team size: every even count from 4 up to teamSize.
export const leagueBoardOptions = (size = 6) => {
  const out = [];
  for (let b = 4; b <= size; b += 2) out.push(b);
  return out;
};
// Joker, 3 C/D option, and substitutions are off when every player must play (leagueBoards >= teamSize).
export const jokersOff = S => leagueBoards(S) >= teamSize(S);
// League matches per team: legs x (teams - 1). With an odd number of teams each team also rests once per leg.
export const leagueMatches = (nTeams, legs = 1) => legs * (nTeams - 1);
// League rounds: each leg has n - 1 rounds for an even n and n rounds for an odd n (one team rests in each).
export const roundsPerLeg = nTeams => (nTeams % 2 ? nTeams : nTeams - 1);
export const leagueRounds = (nTeams, legs = 1) => legs * roundsPerLeg(nTeams);
// Indexes of the teams that have no match in round r of S (a bye; only with an odd number of teams).
export const resting = (S, r) => S.teams.map((_, t) => t).filter(t => !(S.fixtures[r] || []).some(f => f.h === t || f.a === t));
// Highest minimum games per board that every player can reach: each board has M slots per team, and
// teamSize players each need `min` of them, so min <= floor(M / teamSize).
export const boardMinLimit = (nTeams, teamSize = 6, legs = 1) => Math.max(0, Math.floor(leagueMatches(nTeams, legs) / teamSize));
// League board points are imported and re-exported from lichess-check.js (balanced W/B splits for 4/6/8/10/12).
// Default playoff board points are re-exported from lichess-check.js: board k = n - 0.5 (k - 1),
// with +0.5 on the last board for n = 6 and n = 10 (PO-6, 17 Dec 2026), e.g. 6 -> 6,5.5,5,4.5,4,4 (sum 29).
// Error message when playoff board points have no equal White/Black split, or null if balanced.
export const playoffSplitError = pts => {
  const s = playoffColourSplit(pts);
  return s.ok ? null : `No equal White/Black split: closest is ${fmt(s.low)} vs ${fmt(s.high)}.`;
};

// Circle-method round robin. Returns rounds of {h,a} team indexes.
// Even n: n - 1 rounds of n / 2 matches. Odd n: a phantom team is added and the team drawn against it rests (no match),
// so there are n rounds of (n - 1) / 2 matches and every team rests once.
// legs = 2: the second leg repeats the first leg in the same order with home and away swapped.
export function roundRobin(n, legs = 1) {
  const m = n + (n % 2), ids = [...Array(m).keys()], out = [];   // index n is the phantom team when n is odd
  for (let r = 0; r < m - 1; r++) {
    const rd = [];
    for (let i = 0; i < m / 2; i++) {
      let h = ids[i], a = ids[m - 1 - i];
      if (i === 0 && r % 2) [h, a] = [a, h];
      if (h < n && a < n) rd.push({ h, a });
    }
    out.push(rd);
    ids.splice(1, 0, ids.pop());
  }
  for (let l = 1; l < legs; l++) out.push(...out.slice(0, m - 1).map(rd => rd.map(({ h, a }) => ({ h: a, a: h }))));
  return out;
}

export const BOARD_BONUS_PLACES = [4, 4, 2, 2, 1, 1, 0, 0];
export const MATCH_BONUS_PLACES = [8, 8, 6, 6, 4, 4, 2, 2];
export const bonusPts = (S, place) => (place ? S.season.bonusPlaces[place - 1] ?? 0 : 0);

// Colour code 1: in league and mock matches, home team is White on boards 1 and 4, Black on 2 and 3,
// then Black on 5, White on 6, Black on 7, White on 8, and so on (b is 0-based: White on every odd b from 4).
// In playoffs (pass playoffPoints, the season's playoff board points), code 1 gives the home team White
// on the deterministic balanced White set W so White and Black board points are equal (PO-6, 17 Dec 2026).
// Code 2: reverse.
export const homeWhite = (f, b, playoffPoints = null) => boardHomeIsWhite(f.col, b, playoffPoints);

export const fixIdx = (S, t, r) => S.fixtures[r].findIndex(f => f.h === t || f.a === t);
export const abCount = (S, b) => b.filter(x => x && grp(S.pm[x]) === 'AB').length;
export const subsUsed = (S, t) =>
  Object.entries(S.lineups).reduce((a, [k, L]) => a + (+k.split('|')[0] === t ? (L.subs || []).length : 0), 0);

// Lineup kinds, with h = half the league boards (2 for 4 boards): normal h A/B + h C/D, joker (h+1) A/B + (h-1) C/D,
// comp (h-1) + (h+1) owed in the match after a joker, cdfirst (h-1) + (h+1) by choice,
// reward (h+1) + (h-1) paid for by an earlier cdfirst (any later match), bad = breaks the rules.
// Rule (confirmed 11 Dec 2026): strong first (Joker) forces weak in the very next match;
// weak first (3 C/D option) earns one strong lineup in any later match of the team's choice.
export function classify(abCnt, st, h = 2) {
  if (st.forced) return abCnt === h - 1 ? 'comp' : 'bad';
  if (abCnt === h) return 'normal';
  if (abCnt === h - 1) return 'cdfirst';
  if (abCnt === h + 1) return st.credit > 0 ? 'reward' : 'joker';
  return 'bad';
}

// Walks a team's lineups in round order and records the kind and rule error of each.
// over = {r, b} puts boards b in round r instead of the stored lineup. Stops before round upto.
// A round in which the team rests (a bye) has no lineup, so it is skipped like a missing lineup: what is owed carries on.
// The Joker needs a later match: it is refused in the team's last league match.
// 4-player seasons have no Joker and no 3 C/D option: every lineup is 2 A/B + 2 C/D.
// Same walk as lineup_sequence_error() in supabase/schema.sql.
export function walk(S, t, over = null, upto = S.fixtures.length) {
  const M = leagueMatches(S.teams.length, legsOf(S)), cfg = S.season.cfg, h = halfBoards(S), off = jokersOff(S), odd = S.teams.length % 2 === 1;
  const st = { jk: 0, cd: 0, credit: 0, forced: false, kinds: [], errs: [] };
  let played = 0;   // league matches of this team before round r
  for (let r = 0; r < upto; r++) {
    const ord = odd ? played : r;
    if ((S.fixtures[r] || []).some(f => f.h === t || f.a === t)) played++;
    const b = over && over.r === r ? over.b : S.lineups[t + '|' + r]?.b;
    if (!b) { st.kinds.push(null); st.errs.push(null); continue; } // a missing lineup does not clear what is owed
    if (off) {
      const ok = abCount(S, b) === h;
      st.kinds.push(ok ? 'normal' : 'bad');
      st.errs.push(ok ? null : (teamSize(S) <= 4
        ? 'A 4-player team fields all 4 players: 2 A/B + 2 C/D. This season has no Joker and no 3 C/D option.'
        : `Every player plays when boards = team size (${h * 2}): field ${h} A/B + ${h} C/D. This season has no Joker and no 3 C/D option.`));
      continue;
    }
    const kind = classify(abCount(S, b), st, h);
    let err = null;
    if (kind === 'bad')
      err = st.forced
        ? `The Joker was used in the previous match, so this lineup must be ${h - 1} A/B + ${h + 1} C/D.`
        : `A lineup needs ${h} A/B + ${h} C/D players, unless the Joker or the 3 C/D option applies.`;
    if (kind === 'joker') {
      if (st.jk >= cfg.jokers) err = `No Joker left, so at most ${h} A/B players.`;
      else if (ord > M - 2)
        err = odd ? `The Joker must be used by match ${M - 1} of ${M} (the team's second-last match).`
          : `The Joker must be used by round ${M - 1} (second-last) so the ${h - 1} A/B + ${h + 1} C/D match fits.`;
      st.jk++; st.forced = true;
    }
    if (kind === 'comp') st.forced = false;
    if (kind === 'cdfirst') {
      if (st.cd >= cfg.cdSwaps) err = `The 3 C/D option is used up, so field ${h} A/B players.`;
      st.cd++; st.credit++;
    }
    if (kind === 'reward') st.credit--;
    st.kinds.push(kind); st.errs.push(err);
  }
  return st;
}

export const history = (S, t, upto) => walk(S, t, null, upto);

// Mock round lineup: 1 to leagueBoards players of the team, any pots. An empty board means no game on it.
function validateMock(S, t, b) {
  const e = [], f = b.filter(Boolean);
  if (!f.length) e.push('Pick at least one player.');
  if (new Set(f).size !== f.length) e.push('The same player is on two boards.');
  if (f.some(id => S.pm[id]?.t !== t)) e.push('A player on this lineup is not on the team.');
  const n = e.length ? [] : [`Mock round: ${f.length} of ${leagueBoards(S)} boards filled, any pots. It does not count in the league.`];
  return { ok: !e.length, e, n, kind: 'mock' };
}

// Playoff lineup: all players of the team (teamSize), one per board, in the captain's order.
function validatePlayoff(S, t, b, r) {
  const e = [], f = b.filter(Boolean), n = roster(S, t, r).length, size = teamSize(S);
  if (f.length < b.length || b.length !== size) e.push(`Pick a player for all ${size} boards.`);
  if (new Set(f).size !== f.length) e.push('The same player is on two boards.');
  if (f.some(id => S.pm[id]?.t !== t)) e.push('A player on this lineup is not on the team.');
  if (!e.length && n !== size) e.push(`The team has ${n} players, but a playoff lineup needs all ${size}.`);
  return { ok: !e.length, e, n: e.length ? [] : [`All ${size} players play. Valid.`], kind: 'playoff' };
}

export function validateLineup(S, t, r, b) {
  const left = notPlaying(S, t, r, b.filter(Boolean));
  if (left.length) return { ok: false, e: left, n: [] };
  if (S.isMock) return validateMock(S, t, b);
  if (S.isPlayoff) return validatePlayoff(S, t, b, r);
  const e = [], n = [], f = b.filter(Boolean), cfg = S.season.cfg, B = leagueBoards(S), h = B / 2;
  if (f.length < B || b.length !== B) e.push(`Pick a player for all ${B} boards.`);
  if (new Set(f).size !== f.length) e.push('The same player is on two boards.');
  if (f.some(id => S.pm[id]?.t !== t)) e.push('A player on this lineup is not on the team.');
  if (e.length) return { ok: false, e, n };
  const pre = walk(S, t, null, r), w = walk(S, t, { r, b }), kind = w.kinds[r];
  if (w.errs[r]) e.push(w.errs[r]);
  // A change here can break a lineup already sent for a later round.
  w.errs.forEach((x, k) => { if (k > r && x) e.push(`Round ${k + 1} lineup would then break the rules: ${x}`); });
  if (kind === 'joker' && !w.errs[r]) n.push(`Uses Joker ${pre.jk + 1} of ${cfg.jokers}. The next match must be ${h - 1} A/B + ${h + 1} C/D.`);
  if (kind === 'cdfirst' && !w.errs[r]) n.push(`Fields ${h + 1} C/D. One later match of your choice may field ${h + 1} A/B without using the Joker.`);
  if (kind === 'comp') n.push(`Joker compensation: ${h - 1} A/B + ${h + 1} C/D, as required.`);
  if (kind === 'reward') n.push(`Uses the ${h + 1} A/B option earned by an earlier ${h + 1} C/D lineup.`);
  if (kind === 'normal') n.push(`${h} A/B + ${h} C/D. Valid.` + (pre.credit > 0 ? ` You still have an earned ${h + 1} A/B option for a later match.` : ''));
  return { ok: !e.length, e, n, kind };
}

// A board with a result cannot be substituted or swapped (decided 2027-01-02): a host deletes the result first.
const RESULT_LOCK = b => `Board ${b + 1} already has a result. A host must delete the result first.`;
const boardHasResult = (S, t, r, b) => !!(S.results[r + '|' + fixIdx(S, t, r)] || [])[b];

// Checks a substitution against the rules. Returns an error string or null.
export function checkSubstitution(S, t, r, board, inId) {
  const L = S.lineups[t + '|' + r], B = leagueBoards(S), h = B / 2;
  if (!L) return 'There is no lineup to change.';
  if (S.isPlayoff) return `All ${teamSize(S)} players play in a playoff match. Use a Destiny Swap to change boards.`;
  if (jokersOff(S)) return teamSize(S) <= 4
    ? 'Substitutions are not used in 4-player seasons: every lineup is 2 A/B + 2 C/D.'
    : 'Substitutions are not used when every player plays (league boards = team size).';
  if (S.isMock) { // no limit, no pool rule
    if (board == null || board < 0 || board >= B) return 'Pick a board.';
    if (!inId || S.pm[inId]?.t !== t) return 'Pick a replacement from your team.';
    if (!plays(S, S.pm[inId], r)) return 'That player does not play for the team in this round.';
    if (L.b.includes(inId)) return 'That player is already in the lineup.';
    return boardHasResult(S, t, r, board) ? RESULT_LOCK(board) : null;
  }
  if (subsUsed(S, t) >= S.season.cfg.subs) return 'No substitutions left in the league phase.';
  if (board == null || board < 0 || board >= B) return 'Pick a board.';
  if (!inId || S.pm[inId]?.t !== t) return 'Pick a replacement from your team.';
  if (!plays(S, S.pm[inId], r)) return 'That player does not play for the team in this round.';
  if (L.b.includes(inId)) return 'That player is already in the lineup.';
  if (boardHasResult(S, t, r, board)) return RESULT_LOCK(board);
  const nb = [...L.b], out = nb[board];
  nb[board] = inId;
  const v = validateLineup(S, t, r, nb);
  if (!v.ok) return v.e[0];
  // Cross-group is allowed when the lineup becomes (h + 1) A/B: a Joker, or an earned option
  // (decision of 11 Dec 2026; same rule as make_substitution() in the database).
  if (grp(S.pm[out]) !== grp(S.pm[inId]) && v.kind !== 'joker' && v.kind !== 'reward')
    return `A substitute must come from the same pool group (A/B or C/D) unless the Joker or an earned ${h + 1} A/B option is used.`;
  return null;
}

// A board without a result when the round is closed is discarded: 0 points for both players.
export const roundClosed = (S, r) => S.season.status === 'completed' || !!S.rounds?.[r]?.closed;

// Forfeit (user rule, 13 Dec 2026): a league team with no lineup at 13:00 IST on playing day 1 forfeits at once.
// The opponent wins every board; the forfeiting team scores 0. Both missing: 0 for both.
// fixtures.forfeit (f.ff): 'h', 'a' or 'both' = set by a host; 'none' = a host undid the automatic forfeit.
// Playoffs keep the host-confirmed forfeit (decision of 11 Dec 2026). Mock rounds are optional: no forfeits.
// 13:00 IST = 07:30 UTC on playing day 1. Same rule as lineup_forfeit_at() in supabase/schema.sql.
const forfeitTime = day1 => {
  if (!day1) return null;
  const [y, m, day] = day1.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, day, 7, 30));
};
export const forfeitAt = (S, r) => forfeitTime(S.rounds?.[r]?.day1);
const missing = (h, a) => (h && a ? null : !h && !a ? 'both' : !h ? 'h' : 'a');
const hasLineup = (S, r, t) => (S.submitted ? S.submitted.has(t + '|' + r) : !!S.lineups[t + '|' + r]);
const missingSide = (S, r, f) => missing(hasLineup(S, r, f.h), hasLineup(S, r, f.a));
// Forfeit of a match from raw values (the bot uses it too): day1 = date of playing day 1, ff = fixtures.forfeit,
// hasH / hasA = a lineup is in. Same rules as forfeit() below. null = no forfeit.
export function forfeitOf({ day1, ff, isMock, isPlayoff, hasH, hasA, now = Date.now() }) {
  if (isMock || ff === 'none') return null;
  if (ff) return ff;
  const t = forfeitTime(day1);
  if (isPlayoff || !t || now < t.getTime()) return null;
  return missing(hasH, hasA);
}
const forfeitIn = (S, r, f, ff, now) => forfeitOf({ day1: S.rounds?.[r]?.day1, ff, isMock: S.isMock, isPlayoff: S.isPlayoff, hasH: hasLineup(S, r, f.h), hasA: hasLineup(S, r, f.a), now });
// The automatic forfeit of a league match, ignoring any host decision. null = none.
export function autoForfeit(S, r, i, now = Date.now()) {
  const f = S.fixtures[r]?.[i];
  return f ? forfeitIn(S, r, f, null, now) : null;
}
export function forfeit(S, r, i, now = Date.now()) {
  const f = S.fixtures[r]?.[i];
  return f ? forfeitIn(S, r, f, f.ff, now) : null;
}

// Playoffs: the side a host may declare forfeit: the lineup deadline has passed and that team's lineup is missing.
export function forfeitDue(S, r, i, now = Date.now()) {
  const f = S.fixtures[r]?.[i];
  if (!f || !S.isPlayoff || f.ff || !revealed(S, r, now)) return null;
  return missingSide(S, r, f);
}

export function matchScore(S, r, i) {
  const f = S.fixtures[r]?.[i], sub = S.submitted;
  const both = !!f && (sub ? sub.has(f.h + '|' + r) && sub.has(f.a + '|' + r) : !!(S.lineups[f.h + '|' + r] && S.lineups[f.a + '|' + r]));
  const bp = S.season.bp, closed = roundClosed(S, r) && both;
  const ff = forfeit(S, r, i);
  if (ff) { const all = bp.reduce((x, y) => x + y, 0); return { h: ff === 'a' ? all : 0, a: ff === 'h' ? all : 0, done: true, forfeit: ff }; }
  // Mock rounds: a board with an empty side has no game and is left out.
  const Lh = f && S.lineups[f.h + '|' + r], La = f && S.lineups[f.a + '|' + r];
  const noGame = b => !!(S.isMock && Lh && La && (!Lh.b[b] || !La.b[b]));
  const B = bp.map((_, b) => b), games = B.filter(b => !noGame(b)).length;
  const res = B.map(b => (noGame(b) ? '' : (S.results[r + '|' + i] || [])[b] || (closed ? 'X' : '')));
  let h = 0, a = 0, n = 0;
  res.forEach((x, b) => {
    if (!x) return;
    n++;
    if (x === 'H') h += bp[b];
    else if (x === 'A') a += bp[b];
    else if (x === 'D') { h += bp[b] / 2; a += bp[b] / 2; }
  });
  return { h, a, done: games > 0 && n === games };
}

// live = true (mock table): board points of matches still in play count too; W/D/L only when a match is finished.
export function standings(S, live = false) {
  const rows = S.teams.map((t, i) => {
    const bn = S.bonus[i] || [];
    return { i, name: t.name, P: 0, W: 0, D: 0, L: 0, BP: 0, bonus: bonusPts(S, +bn[0]) + bonusPts(S, +bn[1]), late: lateCount(S, i) };
  });
  S.fixtures.forEach((m, r) => m.forEach((f, i) => {
    const s = matchScore(S, r, i);
    if (!s.done) { if (live) { rows[f.h].BP += s.h; rows[f.a].BP += s.a; rows[f.h].live = rows[f.a].live = true; } return; }
    const H = rows[f.h], A = rows[f.a];
    H.P++; A.P++; H.BP += s.h; A.BP += s.a;
    if (s.forfeit === 'both') { H.L++; A.L++; H.ff = (H.ff || 0) + 1; A.ff = (A.ff || 0) + 1; }
    else if (s.forfeit) { const x = s.forfeit === 'h' ? H : A; x.ff = (x.ff || 0) + 1; if (x === H) { A.W++; H.L++; } else { H.W++; A.L++; } }
    else if (s.h > s.a) { H.W++; A.L++; } else if (s.h < s.a) { A.W++; H.L++; } else { H.D++; A.D++; }
  }));
  // Team points:
  //   'board' (legacy default): board points + team-battle bonus − late penalties.
  //   'match' (migration 035): 4×W + 2×D + team-battle bonus − late penalties; tiebreaks add board points before H2H.
  const pen = S.season.latePenalty ?? 2;
  const matchMode = S.season.scoringMode === 'match';
  rows.forEach(x => {
    x.pen = x.late * pen;
    x.MP = x.W * 4 + x.D * 2;
    x.Pts = (matchMode ? x.MP : x.BP) + x.bonus - x.pen;
  });
  // Mini-table head-to-head net board points among a tied group G (transitive, order-independent).
  // Uses finished meetings strictly inside G when every team in G played the same number of matches in G (> 0).
  const miniH2h = group => {
    const ids = new Set(group.map(x => x.i)), net = new Map(group.map(x => [x.i, 0])), played = new Map(group.map(x => [x.i, 0]));
    S.fixtures.forEach((m, r) => m.forEach((f, i) => {
      if (!ids.has(f.h) || !ids.has(f.a)) return;
      const s = matchScore(S, r, i);
      if (!s.done) return;
      net.set(f.h, net.get(f.h) + s.h - s.a);
      net.set(f.a, net.get(f.a) + s.a - s.h);
      played.set(f.h, played.get(f.h) + 1);
      played.set(f.a, played.get(f.a) + 1);
    }));
    const counts = [...played.values()];
    if (!counts.length || counts[0] === 0 || counts.some(c => c !== counts[0])) return null;
    return net;
  };
  const splitBy = (arr, keyFn) => {
    const sorted = [...arr].sort((a, b) => keyFn(b) - keyFn(a));
    const groups = [];
    for (const x of sorted) {
      const k = keyFn(x);
      if (!groups.length || keyFn(groups[groups.length - 1][0]) !== k) groups.push([x]);
      else groups[groups.length - 1].push(x);
    }
    return groups;
  };
  const resolveTie = group => {
    if (group.length <= 1) return [group];
    const net = miniH2h(group);
    if (net) {
      const sub = splitBy(group, x => net.get(x.i));
      if (sub.length > 1) return sub.flatMap(resolveTie);
    }
    return splitBy(group, x => x.W);
  };
  // Tiebreaks: in 'match' mode, board points first; then head-to-head mini-table board points (recursive), then matches won.
  const out = [];
  let rank = 1;
  for (const g of splitBy(rows, x => x.Pts)) {
    const bpGroups = matchMode ? splitBy(g, x => x.BP) : [g];
    for (const bg of bpGroups) {
      for (const sub of resolveTie(bg)) {
        const tied = sub.length > 1 && sub[0].P > 0;
        for (const x of sub) { x.rank = rank; if (tied) x.tie = true; out.push(x); }
        rank += sub.length;
      }
    }
  }
  return out;
}

// True only when the teams directly across the playoff cutoff (poTeams vs poTeams + 1) share the same tied rank.
export const tiedAtCut = (table, poTeams) =>
  !!(poTeams > 0 && table[poTeams - 1]?.tie && table[poTeams]?.tie && table[poTeams - 1].rank === table[poTeams].rank);

// Player leaderboard (user request, 13 Dec 2026): board points each player scored in league games.
// Counts only games played: both lineups in, a result of win, draw or loss. Forfeits, "both absent"
// and empty boards are left out. Order: board points, then score % (wins + half draws per game), then wins.
export function playerBoard(S) {
  const rows = {};
  const row = (pid, t) => (rows[pid] ||= { id: pid, name: S.pm[pid]?.name || '?', t, team: S.teams[t]?.name || '', pot: S.pm[pid]?.pot || '', G: 0, W: 0, D: 0, L: 0, BP: 0 });
  S.fixtures.forEach((m, r) => m.forEach((f, i) => {
    if (forfeit(S, r, i)) return;
    const Lh = S.lineups[f.h + '|' + r], La = S.lineups[f.a + '|' + r];
    if (!Lh || !La) return;
    const res = S.results[r + '|' + i] || [];
    S.season.bp.forEach((pt, b) => {
      const x = res[b], hp = Lh.b[b], ap = La.b[b];
      if (!x || x === 'X' || !hp || !ap) return;
      const H = row(hp, f.h), A = row(ap, f.a);
      H.G++; A.G++;
      if (x === 'H') { H.W++; A.L++; H.BP += pt; }
      else if (x === 'A') { A.W++; H.L++; A.BP += pt; }
      else if (x === 'D') { H.D++; A.D++; H.BP += pt / 2; A.BP += pt / 2; }
    });
  }));
  return Object.values(rows).map(x => ({ ...x, pct: x.G ? (x.W + x.D / 2) / x.G : 0 }))
    .sort((x, y) => y.BP - x.BP || y.pct - x.pct || y.W - x.W || x.name.localeCompare(y.name));
}

// Elo expected score of a player rated r against a player rated o.
export const expectedScore = (r, o) => 1 / (1 + 10 ** ((o - r) / 400));

// Hot form (user decision, 13 Dec 2026): players who score more board points than their Lichess rapid rating
// (stored at the season start) predicts. Same games as playerBoard; a game counts only when both players have
// a rating. Expected board points = board points × Elo expected score. Plus = board points − expected.
// Only players with a plus above 0 are listed: nobody is marked for playing below the rating.
// formRows returns every rated player (plus may be negative: for checks only, never shown).
// hotForm keeps plus > 0. Order: plus, then games, then name. Returns at most `top` rows.
export const hotForm = (S, top = 10) => formRows(S).filter(x => x.plus > 0.005).slice(0, top);
// Hot form shows from round 3 (user decision RS-6, 15 Dec 2026): after one or two games the plus is mostly noise.
// Open when rounds 1 and 2 are closed (round 3 is active), or when the season is completed.
export const HOT_FORM_FROM_ROUND = 3;
export const hotFormOpen = S => S.season.status === 'completed'
  || S.fixtures.filter((_, r) => S.rounds?.[r]?.closed).length >= HOT_FORM_FROM_ROUND - 1;
export function formRows(S) {
  const rows = {};
  const row = (pid, t) => (rows[pid] ||= { id: pid, name: S.pm[pid]?.name || '?', t, team: S.teams[t]?.name || '', pot: S.pm[pid]?.pot || '', rating: S.pm[pid]?.rating, G: 0, BP: 0, xBP: 0, opp: 0 });
  S.fixtures.forEach((m, r) => m.forEach((f, i) => {
    if (forfeit(S, r, i)) return;
    const Lh = S.lineups[f.h + '|' + r], La = S.lineups[f.a + '|' + r];
    if (!Lh || !La) return;
    const res = S.results[r + '|' + i] || [];
    S.season.bp.forEach((pt, b) => {
      const x = res[b], hp = Lh.b[b], ap = La.b[b];
      if (!x || x === 'X' || !hp || !ap) return;
      const hr = S.pm[hp]?.rating, ar = S.pm[ap]?.rating;
      if (!hr || !ar) return;
      const sh = x === 'H' ? 1 : x === 'D' ? 0.5 : 0;
      [[row(hp, f.h), sh, hr, ar], [row(ap, f.a), 1 - sh, ar, hr]].forEach(([P, s, me, op]) => {
        P.G++; P.BP += pt * s; P.xBP += pt * expectedScore(me, op); P.opp += op;
      });
    });
  }));
  return Object.values(rows).map(x => ({ ...x, plus: x.BP - x.xBP, oppAvg: Math.round(x.opp / x.G) }))
    .sort((x, y) => y.plus - x.plus || y.G - x.G || x.name.localeCompare(y.name));
}

// Board coverage in the league phase. Every current player must play each board at least
// season.boardMin times (0 = no minimum). A replacement takes over the boards that the player he replaced
// (and that player's own predecessors) already played. Each player's own games stay his own record.
// Returns c = own games per board, inh = games taken over, eff = c + inh, need = games still needed per board.
export function coverage(S, t) {
  const T = S.teams[t], M = leagueMatches(S.teams.length, legsOf(S)), min = S.season.boardMin ?? 1, c = {}, B = leagueBoards(S), zero = () => Array(B).fill(0);
  T.players.forEach(p => (c[p.id] = zero()));
  let done = 0;
  for (let r = 0; r < Math.max(M, S.fixtures.length); r++) {   // with byes there are more rounds than matches
    const L = S.lineups[t + '|' + r];
    if (!L) continue;
    done++;
    L.b.forEach((pid, i) => { if (c[pid]) c[pid][i]++; });
  }
  const prev = {};
  (S.replacements || []).forEach(x => { if (x.t === t && x.in) prev[x.in] = x.out; });
  const inh = {}, eff = {}, need = {};
  const taken = (id, seen = new Set()) => {
    const o = prev[id];
    if (!o || !c[o] || seen.has(o)) return zero();
    seen.add(o);
    const up = taken(o, seen);
    return c[o].map((v, i) => v + up[i]);
  };
  T.players.forEach(p => {
    inh[p.id] = taken(p.id);
    eff[p.id] = c[p.id].map((v, i) => v + inh[p.id][i]);
    need[p.id] = eff[p.id].map(v => Math.max(0, min - v));
  });
  const R = M - done, warn = [], es = n => (n === 1 ? '' : 'es');
  const cur = T.players.filter(p => p.left == null);
  if (min && cur.length * min > M)
    warn.push(`${cur.length} players cannot each play every board ${min} time${min === 1 ? '' : 's'}: a team has only ${M} league match${es(M)}.`);
  for (let i = 0; i < B; i++) {
    const n = cur.reduce((a, p) => a + need[p.id][i], 0);
    if (n > R) warn.push(`Board ${i + 1}: the players still need ${n} game${n === 1 ? '' : 's'} on it, but only ${R} match${es(R)} left.`);
  }
  cur.forEach(p => {
    const n = need[p.id].reduce((a, b) => a + b, 0);
    if (n > R) warn.push(`${p.name} still needs ${needText(need[p.id])}, but only ${R} match${es(R)} left.`);
  });
  return { c, inh, eff, need, R, warn, min };
}
// "B2, B4" or "B1 ×2, B3": the games a player still needs, per board.
export const needText = n => n.map((x, i) => (x ? `B${i + 1}${x > 1 ? ' ×' + x : ''}` : '')).filter(Boolean).join(', ');

const hhmm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

// Slot text: "D HH:MM", D = playing day 1 or 2 of the round. Plain "HH:MM" counts as day 1.
export function parseSlot(v) {
  const m = /^(?:([12]) )?(\d{2}):(\d{2})$/.exec(v || '');
  return m ? { day: +(m[1] || 1), min: +m[2] * 60 + +m[3] } : null;
}
export const slotText = (day, time) => (time ? `${day} ${time}` : '');

// Each slot is a 40-minute start window on one playing day.
// Agreed time = earliest overlapping start (day 1 before day 2) before 23:00.
export function agree(sl) {
  const H = sl.h.map(parseSlot).filter(Boolean), A = sl.a.map(parseSlot).filter(Boolean);
  if (!H.length || !A.length) return { ok: false, t: `Waiting for slots (${H.length}/3 and ${A.length}/3)` };
  let best = null;
  H.forEach(x => A.forEach(y => {
    if (x.day !== y.day || Math.abs(x.min - y.min) >= 40) return;
    const s = { day: x.day, min: Math.max(x.min, y.min) };
    if (s.min < 23 * 60 && (!best || s.day < best.day || (s.day === best.day && s.min < best.min))) best = s;
  }));
  const few = H.length < 3 || A.length < 3 ? ' Each player should give 3 slots.' : '';
  return best == null
    ? { ok: false, t: 'No overlap yet. Add more slots.' + few }
    : { ok: true, day: best.day, at: hhmm(best.min), t: `Agreed start: day ${best.day} at ${hhmm(best.min)}.` };
}

// Lineup deadline = reveal time: 23:30 IST (18:00 UTC) on the day before playing day 1.
// Same rule as lineup_reveal_at() in supabase/schema.sql. Null while day 1 is not set.
export function revealAt(S, r) {
  const d = S.rounds[r]?.day1;
  if (!d) return null;
  const [y, m, day] = d.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, day - 1, 18, 0));
}
export const revealed = (S, r, now = Date.now()) => { const t = revealAt(S, r); return !!t && now >= t.getTime(); };

// Late lineups: sent after the deadline. Each costs the team S.season.latePenalty team points.
// S.late = Set of "t|r" (from submitted_lineups(), so every reader sees it).
export const lateCount = (S, t) => [...(S.late || [])].filter(k => +k.split('|')[0] === t).length;

// Disruption claims (RS-1/RS-2, 17 Dec 2026): hosts settle claims manually in Telegram (10-move minimum, ±3.0 rule).
// Claims across league boards, playoff boards and tiebreak games count toward the season limit; mock rounds never count.
export const DISRUPTION_LIMIT = 3;
export const DISRUPTION_MIN_MOVES = 10;
export function disruptionClaims(LG, t = null) {
  if (!LG) return [];
  const out = [], add = (P, kind) => {
    for (const [k, row] of Object.entries(P?.disrupted || {})) {
      const [r, i] = k.split('|').map(Number);
      (row || []).forEach((team, b) => { if (team != null && (t == null || team === t)) out.push({ t: team, kind, r, i, b }); });
    }
  };
  if (!LG.isMock) add(LG, LG.isPlayoff ? 'playoff' : 'league');
  if (!LG.isPlayoff && LG.po) add(LG.po, 'playoff');
  const tbs = LG.isPlayoff ? LG.tiebreaks : LG.po?.tiebreaks;
  for (const [k, games] of Object.entries(tbs || {})) {
    const [r, i] = k.split('|').map(Number);
    (games || []).forEach((g, idx) => { if (g?.disrupted != null && (t == null || g.disrupted === t)) out.push({ t: g.disrupted, kind: 'tiebreak', r, i, g: idx }); });
  }
  const ord = { league: 0, playoff: 1, tiebreak: 2 };
  return out.sort((a, b) => (ord[a.kind] - ord[b.kind]) || a.r - b.r || a.i - b.i || (a.b ?? a.g) - (b.b ?? b.g));
}
export const disruptionCount = (LG, t) => disruptionClaims(LG, t).length;

// Results close at 23:00 IST on playing day 2 (= day 2, 17:30 UTC). After that only a host records a result.
// Same rule as results_close_at() in supabase/schema.sql.
export function resultsCloseAt(S, r) {
  const d = S.rounds[r]?.day2;
  if (!d) return null;
  const [y, m, day] = d.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, day, 17, 30));
}
export const resultsOpen = (S, r, now = Date.now()) => { const t = resultsCloseAt(S, r); return !t || now < t.getTime(); };

// Round status: 'done' (host closed it, or the season is completed), 'active' (first open round), 'upcoming'.
// Mock rounds run while the season is upcoming; start_season() closes them.
export function roundStatus(S, r) {
  if (S.season.status === 'completed') return 'done';
  if (S.isMock) {
    if (S.rounds[r]?.closed) return 'done';
    return r === S.fixtures.findIndex((_, k) => !S.rounds[k]?.closed) ? 'active' : 'upcoming';
  }
  if (S.season.status === 'setup') return 'upcoming';
  if (S.rounds[r]?.closed) return 'done';
  const first = S.fixtures.findIndex((_, k) => !S.rounds[k]?.closed);
  return r === first ? 'active' : 'upcoming';
}
export const activeRound = S => {
  const k = S.fixtures.findIndex((_, r) => roundStatus(S, r) === 'active');
  return k < 0 ? Math.max(0, S.fixtures.length - 1) : k;
};

// Roster text: one player per line: team, player, lichess, pot[, email[, role[, telegram[, chess.com]]]]
// Chess.com ID (optional): column 8, or the column whose header names chess.com / chesscom. A header row without it: no Chess.com column.
// Columns are separated by commas, or by tabs (rows copied from Google Sheets or Excel).
// The captain column is "c", "y", "yes", "captain" or "true". Telegram is the @username, with or without "@".
// Role column (6): any of c / captain / yes (captain), vc / vice (vice-captain), host (host of this season),
// joined by spaces, "+", "/" or ";". Empty, "no", "x" and "-" mean a plain player.
const ROLE = { c: 'captain', captain: 'captain', y: 'captain', yes: 'captain', true: 'captain',
  vc: 'vice', vice: 'vice', 'vice-captain': 'vice', vicecaptain: 'vice', host: 'host', h: 'host' };
export function parseRole(v) {
  const out = { captain: false, vice: false, host: false, bad: '' };
  for (const w of String(v || '').toLowerCase().split(/[\s+\/;&]+/).filter(Boolean)) {
    if (ROLE[w]) out[ROLE[w]] = true;
    else if (!/^(n|no|x|-|false|player)$/.test(w)) out.bad = w;
  }
  return out;
}

// Parses pasted roster text. Returns {rows, error, problems, summary}:
// problems = every problem found (error = the first); rows is undefined when a line cannot be read.
// opts = {teamSize, nTeams, requireEmail}. The app sets requireEmail: a player signs in with this email (user rule, 13 Dec 2026).
export function parseRoster(text, opts = {}) {
  const rows = [], problems = [];
  let ccCol = 7;
  text.split(/\r?\n/).forEach((line, n) => {
    // Commas, or tabs when the rows are pasted from a spreadsheet.
    const c = line.split(line.includes('\t') ? '\t' : ',').map(x => x.trim());
    // A header row sets the Chess.com column. A header without one turns the column off, so extra columns are never read as IDs.
    if (c.length >= 4 && c[3].toLowerCase() === 'pot') { ccCol = c.findIndex(x => /^chess\.?com/i.test(x)); return; }
    if (c.length < 4 || !c[0]) return;
    const at = `Line ${n + 1}`, pot = c[3].toUpperCase(), role = parseRole(c[5]);
    if (!/^[ABCD]$/.test(pot)) problems.push(`${at}: unknown pot "${c[3]}". Use A, B, C or D. (Unknown pot on line: ${line})`);
    if (!/^[A-Za-z0-9_-]{2,30}$/.test(c[2])) problems.push(`${at}: bad Lichess username "${c[2]}". (Bad Lichess username on line: ${line})`);
    const cc = (c[ccCol] || '').toLowerCase();
    if (cc && !/^[a-z0-9_-]{3,25}$/.test(cc)) problems.push(`${at}: bad Chess.com username "${c[ccCol]}". Use 3 to 25 letters, digits, "_" or "-", or leave it empty.`);
    if (role.bad) problems.push(`${at}: unknown role "${role.bad}". Use c, vc or host.`);
    rows.push({ line: n + 1, team: c[0], name: c[1], lichess: c[2], pot, email: (c[4] || '').toLowerCase(),
      captain: role.captain, vice: role.vice, host: role.host, telegram: (c[6] || '').replace(/^@/, ''), chesscom: cc });
  });
  if (problems.length) return { error: problems[0], problems };
  if (!rows.length) return { error: 'Paste the roster first.', problems: ['Paste the roster first.'] };
  const all = rosterProblems(rows, opts), teams = new Set(rows.map(r => r.team)).size;
  return { rows, error: all[0] || null, problems: all,
    summary: { teams, players: rows.length, nTeams: opts.nTeams ?? null, teamSize: opts.teamSize ?? 6 } };
}

// First roster problem, or null. opts = {teamSize (default 6), nTeams (the season's number of teams, or null = any number from 4)}.
export const validateRoster = (rows, opts = {}) => rosterProblems(rows, opts)[0] || null;

// Every roster problem, in this order: repeated IDs and emails, missing emails, team count, team size, roles.
// Half of each team comes from pots A/B and half from pots C/D.
export function rosterProblems(rows, { teamSize: size = 6, nTeams = null, requireEmail = false } = {}) {
  const out = [], teams = new Map(), seen = new Map(), mails = new Map(), ccs = new Map(), at = r => (r.line ? `Line ${r.line}` : r.name);
  for (const r of rows) {
    const k = r.lichess.toLowerCase();
    if (seen.has(k)) out.push(`${r.lichess} appears twice (${at(seen.get(k))} and ${at(r)}).`);
    else seen.set(k, r);
    const m = (r.email || '').toLowerCase();
    if (m && mails.has(m)) out.push(`${at(mails.get(m))} and ${at(r)}: the email ${m} is used twice. One email per player.`);
    else if (m) mails.set(m, r);
    const cc = String(r.chesscom || '').trim().toLowerCase();
    if (cc && ccs.has(cc)) out.push(`${at(ccs.get(cc))} and ${at(r)}: the Chess.com ID ${cc} is used twice. One Chess.com ID per player.`);
    else if (cc) ccs.set(cc, r);
    if (m && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(m)) out.push(`${at(r)} (${r.name}): "${m}" is not an email address.`);
    if (!m && requireEmail) out.push(`${at(r)} (${r.name}): no email. Every player needs the email they sign in with.`);
    if (!m && r.host) out.push(`${at(r)} (${r.name}) is marked as host but has no email. A host signs in with an email.`);
    if (r.captain && r.vice) out.push(`${at(r)} (${r.name}) is marked as captain and vice-captain. Pick one.`);
    if (!teams.has(r.team)) teams.set(r.team, []);
    teams.get(r.team).push(r);
  }
  if (teams.size < 4) out.push('You need at least 4 teams.');
  else if (nTeams != null && teams.size !== nTeams)
    out.push(`This season has ${nTeams} teams, but the roster has ${teams.size}. The season expects ${nTeams} teams × ${size} players = ${nTeams * size} players; the roster has ${rows.length} players in ${teams.size} teams.`);
  for (const [name, ps] of teams) {
    const ab = ps.filter(p => grp(p) === 'AB').length;
    if (ps.length !== size || ab !== size / 2)
      out.push(`${name} needs exactly ${size} players: ${size / 2} A/B and ${size / 2} C/D. It has ${ps.length}: ${ab} A/B and ${ps.length - ab} C/D.`);
    if (ps.filter(p => p.captain).length > 1) out.push(`${name} has more than one captain.`);
    if (ps.filter(p => p.vice).length > 1) out.push(`${name} has more than one vice-captain.`);
  }
  return out;
}

// Mock round m (0-based) is stored as round m - 100 in the database, so it sorts before league round 0.
export const MOCK_BASE = -100;
export const dbRound = (S, r) => (S.isMock ? r + MOCK_BASE : S.isPlayoff ? r + PLAYOFF_BASE : r);
export const roundLabel = (S, r) => (S.isMock ? `Mock round ${r + 1}` : S.isPlayoff ? `Playoff stage ${r + 1}` : `Round ${r + 1}`);
export const roundShort = (S, r) => (S.isMock ? `M${r + 1}` : S.isPlayoff ? `P${r + 1}` : `R${r + 1}`);

// Pairs teams for a mock round: a shuffled order, then 1 v 2, 3 v 4, ... rnd = random function.
// With an odd number of teams the last team of the order rests.
export function mockPairs(n, rnd = Math.random) {
  const o = [...Array(n).keys()];
  for (let k = n - 1; k > 0; k--) { const j = Math.floor(rnd() * (k + 1)); [o[k], o[j]] = [o[j], o[k]]; }
  const out = [];
  for (let k = 0; k + 1 < n; k += 2) out.push({ h: o[k], a: o[k + 1] });
  return out;
}

// Points come in quarters (a draw on board 4 = 1.25), so show up to 2 decimals: 79.25, 8.5, 4.
export const fmt = x => String(Math.round(x * 100) / 100);

// ------------------------------------------------------------------ playoffs (added 11 Dec 2026)
// Playoff stage k is stored as round PLAYOFF_BASE + k. Each stage holds the matches that can be played at the
// same time. The host sets the format and the number of teams per season (seasons.playoff_format, playoff_teams).
// All players of each team play, one per board (seasons.team_size boards, seasons.playoff_board_points).
export const PLAYOFF_BASE = 100;
export const PLAYOFF_FORMATS = {
  none: 'No playoffs',
  knockout: 'Knockout: semi-finals, then the final (2, 4 or 8 teams)',
  stepladder: 'Step ladder: the top team waits in the final; the others play up a ladder (2 to 8 teams)',
  page: 'Qualifier, Eliminator, Redemption, Final (IPL style, 4 teams)',
};
export const playoffSizes = fmt => ({ none: [0], knockout: [2, 4, 8], stepladder: [2, 3, 4, 5, 6, 7, 8], page: [4] }[fmt] || [0]);

// The bracket: [{key, name, stage, h, a}], h and a = {seed: n} | {win: key} | {lose: key}. Home = the h side.
export function playoffPlan(fmt, n) {
  if (!playoffSizes(fmt).includes(n) || !n) return [];
  const m = (key, name, stage, h, a) => ({ key, name, stage, h, a });
  const seed = x => ({ seed: x }), win = k => ({ win: k }), lose = k => ({ lose: k });
  if (fmt === 'page') return [
    m('Q', 'Qualifier', 0, seed(1), seed(2)), m('E', 'Eliminator', 0, seed(3), seed(4)),
    m('R', 'Redemption', 1, lose('Q'), win('E')), m('F', 'Final', 2, win('Q'), win('R'))];
  if (fmt === 'stepladder') {
    const out = [];
    for (let k = 0; k < n - 1; k++) {
      const top = n - 1 - k, last = k === n - 2;
      out.push(m(last ? 'F' : 'L' + (k + 1), last ? 'Final' : `Eliminator ${k + 1}`, k, seed(top), k ? win('L' + k) : seed(n)));
    }
    return out;
  }
  // knockout: 1 v n, then the winners meet; seeds 1 and 2 can only meet in the final.
  const order = n === 8 ? [1, 8, 4, 5, 2, 7, 3, 6] : n === 4 ? [1, 4, 2, 3] : [1, 2];
  const out = [];
  let prev = [], stage = 0;
  const names = { 8: ['Quarter-final', 'Semi-final', 'Final'], 4: ['Semi-final', 'Final'], 2: ['Final'] }[n];
  for (let k = 0; k < order.length; k += 2) prev.push(m(`${names[0][0]}${k / 2 + 1}`, names.length > 1 ? `${names[0]} ${k / 2 + 1}` : 'Final', 0, seed(order[k]), seed(order[k + 1])));
  out.push(...prev);
  while (prev.length > 1) {
    stage++;
    const next = [];
    for (let k = 0; k < prev.length; k += 2) {
      const fin = prev.length === 2;
      next.push(m(fin ? 'F' : `${names[stage][0]}${k / 2 + 1}`, fin ? 'Final' : `${names[stage]} ${k / 2 + 1}`, stage, win(prev[k].key), win(prev[k + 1].key)));
    }
    out.push(...next);
    prev = next;
  }
  return out;
}

// Playoffs start only after every league round is closed and both team battles have a place for every team.
export function leagueFinished(LG) {
  const rounds = LG.fixtures.length && LG.fixtures.every((_, r) => roundClosed(LG, r));
  const battles = LG.teams.every((_, t) => (LG.bonus[t] || [])[0] && (LG.bonus[t] || [])[1]);
  return { ok: !!rounds && battles, rounds: !!rounds, battles };
}

// Winner of a playoff match: 'h', 'a' or null. Forfeit first; then board points; on equal board points,
// the first tiebreak game that is not drawn.
export function playoffWinner(P, r, i) {
  const s = matchScore(P, r, i);
  if (s.forfeit) return s.forfeit === 'h' ? 'a' : s.forfeit === 'a' ? 'h' : null;
  if (!s.done) return null;
  if (s.h !== s.a) return s.h > s.a ? 'h' : 'a';
  const g = (P.tiebreaks[r + '|' + i] || []).find(x => x?.res === 'H' || x?.res === 'A');
  return g ? (g.res === 'H' ? 'h' : 'a') : null;
}
export const playoffTied = (P, r, i) => { const s = matchScore(P, r, i); return s.done && !s.forfeit && s.h === s.a; };

// Resolves the bracket: each plan match with its teams (index or null), its fixture slot and its winner.
// seeds = team indexes in league order (seed 1 first).
export function playoffBracket(LG, seeds) {
  const P = LG.po, s = LG.season, plan = playoffPlan(s.poFormat, s.poTeams), done = {};
  const at = (stage, key) => plan.filter(x => x.stage === stage).findIndex(x => x.key === key);
  const out = plan.map(x => ({ ...x, slot: at(x.stage, x.key) }));
  const team = (src) => {
    if (src.seed) return seeds[src.seed - 1] ?? null;
    const d = done[src.win || src.lose];
    if (!d || d.winner == null) return null;
    return src.win ? d.winner : d.loser;
  };
  out.forEach(x => {
    const f = P.fixtures[x.stage]?.[x.slot];
    x.ht = team(x.h); x.at = team(x.a); x.fixture = f || null;
    const w = f ? playoffWinner(P, x.stage, x.slot) : null;
    x.winner = w ? (w === 'h' ? f.h : f.a) : null;
    x.loser = w ? (w === 'h' ? f.a : f.h) : null;
    done[x.key] = x;
  });
  const fin = out[out.length - 1];
  return { matches: out, champion: fin?.winner ?? null };
}

// League appearances: the number of league matches a player played (lineup after substitutions).
export function leagueGames(LG, pid) {
  const t = LG.pm[pid]?.t;
  return LG.fixtures.reduce((n, _, r) => n + (LG.lineups[t + '|' + r]?.b.includes(pid) ? 1 : 0), 0);
}

// Tiebreak game g (0-based) of a drawn playoff match: the players of team t who may play it.
// Rule: the player with the fewest league games plays first; after a drawn tiebreak game, the next fewest.
// When two or more players share the fewest games, the captain picks one of them.
export function tiebreakCandidates(LG, r, i, t, g) {
  const P = LG.po, f = P.fixtures[r][i], side = f.h === t ? 'hp' : 'ap';
  const used = (P.tiebreaks[r + '|' + i] || []).slice(0, g).map(x => x?.[side]).filter(Boolean);
  const left = LG.teams[t].players.filter(p => plays(P, p, r) && !used.includes(p.id)).map(p => ({ ...p, games: leagueGames(LG, p.id) }));
  if (!left.length) return [];
  const min = Math.min(...left.map(p => p.games));
  return left.filter(p => p.games === min);
}

// Destiny Swap: a team swaps the boards of two of its own players within 2 hours after the playoff lineups
// are shown (the later of the deadline and the second lineup). seasons.destiny_swaps per team per season.
export const DESTINY_HOURS = 2;
export const destinyUsed = (P, t) => P.destiny.filter(x => x.t === t).length;
export function destinyWindow(P, r, i, now = Date.now()) {
  const f = P.fixtures[r][i], rev = revealAt(P, r);
  const th = P.sentAt[f.h + '|' + r], ta = P.sentAt[f.a + '|' + r];
  if (!rev || !th || !ta) return { open: false, why: 'Both lineups must be in and shown first.' };
  const start = Math.max(rev.getTime(), Date.parse(th), Date.parse(ta)), end = start + DESTINY_HOURS * 3600e3;
  if (now < start) return { open: false, why: 'The lineups are not shown yet.', start, end };
  return now < end ? { open: true, start, end } : { open: false, why: 'The 2 hours for a Destiny Swap have passed.', start, end };
}

// Season entries (migration 014, part 17). Mirrors entry_positions() in SQL.
// n active entrants in entry order, t approved teams, k team size, declined = possible team count when a host
// last declined, closed = entries closed. Returns counts and the status of position pos (1-based).
export const entriesClosed = (season, nowMs = Date.now()) => {
  if (!season) return false;
  if (season.entriesClosedAt ?? season.entries_closed_at) return true;
  const dl = season.entriesCloseAt ?? season.entries_close_at;
  if (!dl) return false;
  const ms = new Date(dl).getTime();
  return Number.isFinite(ms) && nowMs >= ms;
};
export const entriesOpenNow = (season, nowMs = Date.now()) => {
  if (!season) return false;
  const open = season.entriesOpen ?? season.entries_open;
  return season.status === 'setup' && !!open && !entriesClosed(season, nowMs);
};

// Smart capacity & team-expansion options for pre-auction host review.
export const teamExpansionPlan = (total, selectedCount, t, k, declined = null) => {
  const teams = t || 0, size = k || 6;
  const cap = teams * size;
  const extra = Math.max(total - cap, 0);
  const maxTeams = teams > 0 ? Math.floor(total / size) : 0;
  const expandOptions = [];
  for (let m = teams + 1; m <= maxTeams; m++) {
    expandOptions.push({ teams: m, players: m * size, added: m - teams, waitlist: total - m * size, odd: m % 2 === 1 });
  }
  const rem = total >= cap ? (total - cap) % size : 0;
  const toNextTeam = total >= cap ? size - rem : cap - total;
  const nearNext = teams > 0 && total >= cap && rem > 0 && toNextTeam <= Math.max(2, Math.floor(size / 3));
  const matchCheckedTeams = teams > 0 && selectedCount !== cap && selectedCount >= 4 * size
    && selectedCount % size === 0 && selectedCount <= total ? selectedCount / size : null;
  const diffChecked = selectedCount - cap;
  const dismissed = declined != null && maxTeams <= declined;
  return { cap, extra, maxTeams, expandOptions, toNextTeam, nearNext, matchCheckedTeams, diffChecked, dismissed };
};

export const entryStatus = (n, t, k, declined = null, closed = false) => {
  const inN = Math.min(n, t * k);
  const possible = t + Math.max(Math.floor((n - t * k) / k), 0);
  const from = Math.max(t, declined || 0);
  const offer = closed ? 0 : Math.max(possible - from, 0);   // extra teams to approve now
  const status = pos => pos <= t * k ? 'in' : (!closed && pos <= possible * k && pos > from * k) ? 'pending' : 'waiting';
  const pending = offer * k;
  return { in: inN, pending, waiting: n - inN - pending, possible, full: Math.floor(n / k), offer, short: Math.max(t * k - n, 0),
    toNext: (n - t * k) >= 0 ? k - ((n - t * k) % k) : t * k - n, status };
};

// ------------------------------------------------------------------ seeding (auction phase 2, migration 016, part 18)
// Mirrors of the SQL functions seed_offsets_live, seed_table, safe_reserve, seed_teams, seed_start_check.

export const OFFSET_DEFAULT = { cc_rapid: 250, li_blitz: 200, cc_blitz: 400 };
export const OFFSET_MIN_PAIRS = 8;
export const BID_STEP = { AB: 25000, CD: 20000 };
export const DEFAULT_BANDS = [[1, 800000], [6, 700000], [14, 500000], [29, 300000], [44, 200000], [null, 100000]];
export const SEED_SOURCES = { li_rapid: 'Lichess rapid', cc_rapid: 'Chess.com rapid', li_blitz: 'Lichess blitz', cc_blitz: 'Chess.com blitz', override: 'Host override' };
const ccProv = rd => rd != null && rd >= 110;
const round10 = x => Math.sign(x) * Math.round(Math.abs(x) / 10) * 10;   // SQL round(numeric): half away from zero
const median = a => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// rows: raw ratings of the "in" entrants { li_rapid, li_rapid_prov, li_blitz, li_blitz_prov, cc_rapid, cc_rapid_rd, cc_blitz, cc_blitz_rd }.
export const seedOffsets = rows => {
  const firm = rows.filter(r => r.li_rapid != null && !r.li_rapid_prov);
  const pairs = {
    cc_rapid: firm.filter(r => r.cc_rapid != null && !ccProv(r.cc_rapid_rd)).map(r => r.li_rapid - r.cc_rapid),
    li_blitz: firm.filter(r => r.li_blitz != null && !r.li_blitz_prov).map(r => r.li_rapid - r.li_blitz),
    cc_blitz: firm.filter(r => r.cc_blitz != null && !ccProv(r.cc_blitz_rd)).map(r => r.li_rapid - r.cc_blitz),
  };
  return Object.fromEntries(Object.entries(pairs).map(([k, v]) => [k, { pairs: v.length, measured: v.length >= OFFSET_MIN_PAIRS,
    offset: v.length >= OFFSET_MIN_PAIRS ? round10(median(v)) : OFFSET_DEFAULT[k] }]));
};

// True rating of one row: override; else the first firm rating in order; else the first provisional one.
export const seedRating = (r, off) => {
  if (r.override != null) return { rating: r.override, source: 'override', provisional: false };
  const c = [
    [r.li_rapid, 'li_rapid', !!r.li_rapid_prov],
    [r.cc_rapid == null ? null : r.cc_rapid + off.cc_rapid.offset, 'cc_rapid', ccProv(r.cc_rapid_rd)],
    [r.li_blitz == null ? null : r.li_blitz + off.li_blitz.offset, 'li_blitz', !!r.li_blitz_prov],
    [r.cc_blitz == null ? null : r.cc_blitz + off.cc_blitz.offset, 'cc_blitz', ccProv(r.cc_blitz_rd)],
  ].filter(x => x[0] != null);
  const pick = c.find(x => !x[2]) || c[0];
  return pick ? { rating: pick[0], source: pick[1], provisional: pick[2] } : { rating: null, source: null, provisional: false };
};

// Default pot sizes for n players: top half A/B, the rest C/D; an odd group gives the extra player to the lower pot.
export const defaultPots = n => { const ab = Math.floor(n / 2), cd = n - ab; return [Math.floor(ab / 2), ab - Math.floor(ab / 2), Math.floor(cd / 2), cd - Math.floor(cd / 2)]; };
export const bandPrice = (rank, bands) => { const b = bands.find(([to]) => to == null || rank <= to); return b ? b[1] : null; };
export const potOf = (rank, ps) => { let s = 0; for (let i = 0; i < 4; i++) { s += ps[i]; if (rank <= s) return 'ABCD'[i]; } return null; };

// rows: "in" entrants with pos and raw ratings; season: { seed_offsets, pot_sizes, price_bands, s_tier_count }. Returns rows sorted by rank.
export const seedTable = (rows, season) => {
  const off = season.seed_offsets || seedOffsets(rows);
  const ps = season.pot_sizes || defaultPots(rows.length), bands = season.price_bands || DEFAULT_BANDS;
  const sTier = Math.max(0, Number(season.s_tier_count ?? 0) || 0);
  return rows.map(r => ({ ...r, ...seedRating(r, off) }))
    .sort((a, b) => (a.rating == null) - (b.rating == null) || (b.rating ?? 0) - (a.rating ?? 0) || a.pos - b.pos)
    .map((r, i) => {
      const rank = i + 1, pot = potOf(rank, ps), bp = bandPrice(rank, bands);
      const ov = r.base_price_override != null ? Number(r.base_price_override) : null;
      return { ...r, rank, pot, base_price: ov ?? bp, band_price: bp, s_tier: pot === 'A' && rank <= sTier };
    });
};

// Full host pool table (checked + unchecked registrants) with derived SPL ratings for everyone and seeding for selected players.
export const hostPoolTable = (allRows, season) => {
  const inRows = allRows.filter(r => r.selected);
  const off = season.seed_offsets || seedOffsets(inRows);
  const ranked = seedTable(inRows, { ...season, seed_offsets: off });
  const byId = new Map(ranked.map(r => [r.person_id, r]));
  return [...allRows].sort((a, b) => a.pos - b.pos).map(r => {
    const sr = seedRating(r, off);
    const rk = byId.get(r.person_id);
    return {
      ...r,
      rating: sr.rating,
      source: sr.source,
      provisional: sr.provisional,
      rank: rk?.rank ?? null,
      pot: rk?.pot ?? null,
      s_tier: !!rk?.s_tier,
      base_price: rk?.base_price ?? null,
      band_price: rk?.band_price ?? null,
    };
  });
};

// Safe reserve (migration 034): reserves the k dearest unsold base prices in each pot (+ one bid step during bidding;
// +0 in the pick round). Checks every feasible (nx + a_extra, ny + fr - a_extra) split so all team sizes work cleanly.
// cnt[t] = [A, B, C, D] players of team t (0-based); bases = [A[], B[], C[], D[]] unsold base prices, sorted low to high.
// Infinity = the slots cannot be filled.
export const auctionCanTakeShape = (cnt, u, p, half, left) => {
  const x = p < 2 ? 0 : 2, oth = p === x ? x + 1 : x, op = half - cnt[u][x] - cnt[u][x + 1];
  if (op < 1 || op - 1 < (cnt[u][oth] === 0 ? 1 : 0)) return false;
  if (cnt[u][p] >= 1 && left - 1 < cnt.filter(c => c[p] === 0).length) return false;
  return true;
};
const canTake = auctionCanTakeShape;
const potReserve = (p, k, bases, addStep = true) => {
  if (k <= 0) return 0;
  const b = bases[p], len = b.length;
  if (len < k) return Infinity;
  const step = addStep ? (p < 2 ? BID_STEP.AB : BID_STEP.CD) : 0;
  let tot = 0;
  for (let j = 1; j <= k; j++) tot += b[len - j] + step;
  return tot;
};
export const safeReserve = (cnt, t, grp, half, bases, addStep = true) => {
  const x = grp === 1 ? 0 : 2, cx = cnt[t][x], cy = cnt[t][x + 1], op = half - cx - cy;
  if (op <= 0) return 0;
  const nx = cx === 0 ? 1 : 0, ny = cy === 0 ? 1 : 0, fr = op - nx - ny;
  if (fr < 0) return Infinity;
  let best = -1;
  for (let a = 0; a <= fr; a++) {
    const rx = potReserve(x, nx + a, bases, addStep), ry = potReserve(x + 1, ny + (fr - a), bases, addStep);
    if (rx !== Infinity && ry !== Infinity && rx + ry > best) best = rx + ry;
  }
  return best < 0 ? Infinity : best;
};

// Captain charge (migration 037, decided 2026-12-29): base price × market multiplier of the captain's group,
// rounded half up to the group's bid step. Multiplier = teams × group wallet ÷ base-price total of every player in the group
// (captains included). No wallet or no base total: the charge is the base price. BigInt keeps JS equal to SQL numeric.
// Cap (option 1, decided 2026-12-29): with the team's start reserve of that group, the charge is at most
// group wallet − reserve, rounded down to the bid step, and never below the base price. The start check then holds.
export const captainCharge = (table, season, c, reserve = null) => {
  const base = c.base_price || 0, ab = 'AB'.includes(c.pot), w = ab ? season.wallet_ab : season.wallet_cd;
  const tot = table.filter(r => 'AB'.includes(r.pot) === ab && r.pot).reduce((s, r) => s + (r.base_price || 0), 0);
  const n = season.n_teams || table.filter(r => r.captain_pick === 'yes').length;
  if (w == null || !tot || !n) return base;
  const stp = ab ? BID_STEP.AB : BID_STEP.CD, step = BigInt(stp), num = BigInt(base) * BigInt(n) * BigInt(w), den = BigInt(tot) * step;
  const market = Number(((2n * num + den) / (2n * den)) * step);
  if (reserve == null || reserve === Infinity) return market;
  return Math.max(base, Math.min(market, Math.floor((w - reserve) / stp) * stp));
};

// Teams at the auction start: one per accepted captain, in captain rank order.
export const seedTeams = (table, season) => {
  const caps = table.filter(r => r.captain_pick === 'yes');
  const bases = [0, 1, 2, 3].map(i => table.filter(r => r.captain_pick !== 'yes' && r.pot === 'ABCD'[i]).map(r => r.base_price).sort((a, b) => a - b));
  const cnt = caps.map(c => [0, 1, 2, 3].map(i => +(c.pot === 'ABCD'[i])));
  const half = season.team_size / 2, inf = v => v === Infinity ? null : v;
  return caps.map((c, t) => {
    const reserve_ab = inf(safeReserve(cnt, t, 1, half, bases)), reserve_cd = inf(safeReserve(cnt, t, 2, half, bases));
    const charge = captainCharge(table, season, c, 'AB'.includes(c.pot) ? reserve_ab : reserve_cd);
    return { team: t + 1, person_id: c.person_id, name: c.name, pot: c.pot, base_price: c.base_price,
      wallet_ab: season.wallet_ab == null ? null : season.wallet_ab - ('AB'.includes(c.pot) ? charge : 0),
      wallet_cd: season.wallet_cd == null ? null : season.wallet_cd - ('CD'.includes(c.pot) ? charge : 0),
      reserve_ab, reserve_cd };
  });
};

// Start check (§60). season: { n_teams, team_size, entries_closed_at, seed_frozen_at, wallet_ab, wallet_cd };
// isHost(person_id) = true for a host or organizer of the season. Same rows as SQL seed_start_check.
export const startCheck = (table, season, isHost = () => false) => {
  const t = season.n_teams || 0, k = season.team_size, n = table.length, g = t * k / 2;
  const nr = table.filter(r => r.rating == null).length;
  const ps = [0, 1, 2, 3].map(i => table.filter(r => r.pot === 'ABCD'[i]).length), sum = ps.reduce((a, b) => a + b, 0);
  const caps = table.filter(r => r.captain_pick === 'yes'), hostCaps = caps.filter(r => isHost(r.person_id)).map(r => r.name);
  const asked = table.filter(r => r.captain_pick === 'asked').map(r => r.name);
  const out = [];
  const row = (item, label, ok, detail) => out.push({ item, label, ok, detail });
  const closed = entriesClosed(season);
  row(1, 'Entries closed', closed, closed ? 'Closed.' : 'Close the entries first.');
  row(2, 'Ratings frozen', !!season.seed_frozen_at && nr === 0, nr > 0 ? `${nr} player(s) have no rating.` : season.seed_frozen_at ? 'Frozen.' : 'Freeze the ratings.');
  row(3, 'Players = teams × team size', t > 0 && n === t * k, `${n} players; ${t} teams × ${k} = ${t * k}.`);
  row(4, 'A + B = C + D = teams × half the team size', ps[0] + ps[1] === g && ps[2] + ps[3] === g && n === sum,
    `A ${ps[0]}, B ${ps[1]}, C ${ps[2]}, D ${ps[3]}; each group needs ${g}.` + (n !== sum ? ` Pot sizes do not add up to ${n} players.` : ''));
  row(5, 'Each pot has at least one player per team', t > 0 && Math.min(...ps) >= t, `Smallest pot ${Math.min(...ps)}; teams ${t}.`);
  row(6, 'One captain per team', caps.length === t && !hostCaps.length, `${caps.length} of ${t} captains accepted.`
    + (hostCaps.length ? ` Hosts cannot be captains: ${hostCaps.join(', ')}.` : '') + (asked.length ? ` Waiting for: ${asked.join(', ')}.` : ''));
  if (season.wallet_ab == null || season.wallet_cd == null) row(7, 'Every wallet covers its start reserve', false, 'Set the A/B and C/D wallets.');
  else if (!caps.length) row(7, 'Every wallet covers its start reserve', false, 'Pick the captains first.');
  else {
    const bad = [];
    for (const x of seedTeams(table, season)) {
      if (x.reserve_ab == null || x.wallet_ab < x.reserve_ab) bad.push(`Team ${x.team} (${x.name}) A/B ${x.wallet_ab} < ${x.reserve_ab ?? 'no players left'}`);
      if (x.reserve_cd == null || x.wallet_cd < x.reserve_cd) bad.push(`Team ${x.team} (${x.name}) C/D ${x.wallet_cd} < ${x.reserve_cd ?? 'no players left'}`);
    }
    row(7, 'Every wallet covers its start reserve', !bad.length, bad.length ? bad.join('; ') : 'All wallets pass.');
  }
  return out;
};

// Suggested wallets: the purse split by the share of the base-price total in each group (part 16 §60), rounded to 25,000.
export const suggestWallets = (table, purse) => {
  const ab = table.filter(r => 'AB'.includes(r.pot)).reduce((a, r) => a + (r.base_price || 0), 0);
  const cd = table.filter(r => 'CD'.includes(r.pot)).reduce((a, r) => a + (r.base_price || 0), 0);
  if (!(ab + cd) || !purse) return null;
  const wab = Math.round(purse * ab / (ab + cd) / 25000) * 25000;
  return { wallet_ab: wab, wallet_cd: purse - wab };
};

// ---- Live auction (migration 017, part 19). Mirrors of the SQL draw rules, used by Check draw and the demo.

// First 48 bits of SHA-256 of a text, as a number. SQL: auction_h.
export const sha256Hex = async text => [...new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))]
  .map(b => b.toString(16).padStart(2, '0')).join('');
export const auctionHash = async text => parseInt((await sha256Hex(text)).slice(0, 12), 16);
export const auctionTeamName = i => 'Team ' + (i <= 26 ? String.fromCharCode(64 + i) : String(i));

// Next pot of the round. st = { grp, batchN, lastAb, lastCd }; left, start = [A, B, C, D] players of this round.
// Batches of 5: A/B, then C/D. In a group: larger share left; tie: more left; tie: the pot not drawn last; first: higher pot.
// Returns { pot, grp, batchN } or null when the round is over. SQL: auction_next_pot.
export const auctionNextPot = (st, left, start) => {
  let g = st.grp, n = st.batchN;
  const av = [left[0] + left[1], left[2] + left[3]];
  if (av[0] + av[1] === 0) return null;
  if (n >= 5 || av[g - 1] === 0) { if (av[2 - g] > 0) g = 3 - g; n = 0; }
  const x = g === 1 ? 0 : 2, lx = left[x], ly = left[x + 1], sx = start[x], sy = start[x + 1], P = 'ABCD';
  const last = g === 1 ? st.lastAb : st.lastCd;
  const pot = ly === 0 ? P[x] : lx === 0 ? P[x + 1] : lx * sy > ly * sx ? P[x] : lx * sy < ly * sx ? P[x + 1]
    : lx > ly ? P[x] : lx < ly ? P[x + 1] : last === P[x] ? P[x + 1] : P[x];
  return { pot, grp: g, batchN: n + 1 };
};

// Check draw: recompute every lot from the revealed seed. players = auction_players rows (person_id, pot, rank, r2_eligible);
// log = auction_log rows in id order; teams = auction_teams rows (team_id, idx). Returns { ok, lines: [text], bad: n }.
export const checkDraw = async ({ seed, seedHash, players, log, teams = [] }) => {
  const lines = [], say = (good, t) => { lines.push((good ? 'OK ' : 'FAIL ') + t); if (!good) bad++; };
  let bad = 0;
  if (!seed) return { ok: false, bad: 1, lines: ['The seed is revealed when the auction ends.'] };
  say(await sha256Hex(seed) === seedHash, `SHA-256 of the seed = the hash shown before lot 1 (${seedHash.slice(0, 16)}…).`);
  const closes = {};                                   // last close time of each lot (an undo closes a lot again)
  for (const e of log) if (e.kind === 'close') closes[e.lot_no] = Number(e.close_ms);
  const start = log.find(e => e.kind === 'start');
  const P = 'ABCD', byRank = (a, b) => a.rank - b.rank;
  let phase = 'r1', st = { grp: 1, batchN: 0, lastAb: null, lastCd: null };
  const drawn = { r1: new Set(), r2: new Set() };
  const pool = ph => [0, 1, 2, 3].map(i => players.filter(p => p.pot === P[i] && (ph === 'r1' || p.r2_eligible)));
  for (const e of log) {
    if (e.kind === 'round2') { phase = 'r2'; st = { grp: 1, batchN: 0, lastAb: null, lastCd: null }; continue; }
    if (e.kind === 'pickorder') {
      const ord = [];
      for (const t of teams) ord.push({ t, h: await auctionHash(`${seed}:order:${t.idx}`) });
      ord.sort((a, b) => a.h - b.h || a.t.idx - b.t.idx);
      const want = 'Pick round. Order: ' + ord.map(o => auctionTeamName(o.t.idx)).join(', ') + '.';
      say(e.detail.startsWith(want.slice(0, -1)), `Pick order = ${ord.map(o => auctionTeamName(o.t.idx)).join(', ')}.`);
      continue;
    }
    if (e.kind === 'timeout' && e.n > 1) {
      const pn = Number((e.detail.match(/^Pick (\d+)/) || [])[1]);
      say((await auctionHash(`${seed}:pick:${pn}`)) % e.n === e.idx, `Pick ${pn}: tie of ${e.n} at the same price, drawn ${e.idx + 1}.`);
      continue;
    }
    if (e.kind !== 'draw') continue;
    const all = pool(phase), left = all.map(a => a.filter(p => !drawn[phase].has(p.person_id)).length), startN = all.map(a => a.length);
    const np = auctionNextPot(st, left, startN);
    const prev = e.lot_no === 1 ? Number(start?.close_ms) : closes[e.lot_no - 1];
    const cand = all[P.indexOf(e.pot)].filter(p => !drawn[phase].has(p.person_id)).sort(byRank);
    const ix = (await auctionHash(`${seed}:${e.lot_no}:${prev}`)) % cand.length;
    const good = !!np && np.pot === e.pot && Number(e.prev_ms) === prev && cand.length === e.n && ix === e.idx && cand[ix]?.person_id === e.person_id;
    say(good, `Lot ${e.lot_no}: pot ${e.pot}${np && np.pot !== e.pot ? ` (expected ${np.pot})` : ''}, ${ix + 1} of ${cand.length}.`);
    if (np) st = { grp: np.grp, batchN: np.batchN, lastAb: 'AB'.includes(np.pot) ? np.pot : st.lastAb, lastCd: 'CD'.includes(np.pot) ? np.pot : st.lastCd };
    drawn[phase].add(e.person_id);
  }
  return { ok: bad === 0, bad, lines };
};

// Max bid of team t (0-based) on a lot of pot p (0-based): wallet minus the safe reserve after the purchase. Null = the team cannot
// take him (team guard, league pot guard, or its slots cannot be filled). cnt = [A, B, C, D] per team; bases = unsold base prices
// per pot, sorted, including this lot; base = his base price; wallet = the wallet of his group. SQL: auction_max_bid.
export const auctionMaxBid = (cnt, t, p, half, bases, wallet, base, addStep = true) => {
  if (!canTake(cnt, t, p, half, bases[p].length)) return null;
  const c2 = cnt.map((c, u) => (u === t ? c.map((x, i) => x + (i === p ? 1 : 0)) : c));
  const b2 = bases.map((b, i) => { const k = i === p ? b.indexOf(base) : -1; return k < 0 ? b : [...b.slice(0, k), ...b.slice(k + 1)]; });
  const res = safeReserve(c2, t, p < 2 ? 1 : 2, half, b2, addStep);
  return res === Infinity ? null : wallet - res;
};

// Selection kept in the URL after the view: "#/season-2/fixtures?r=5&t=3" (round and team count from 1; "m2" is mock round 2).
export function parseSel(q = '') {
  const p = new URLSearchParams(q), n = k => { const v = /^\d+$/.test(p.get(k) || '') ? +p.get(k) - 1 : -1; return v >= 0 ? v : null; };
  const m = /^m(\d+)$/.exec(p.get('r') || ''), r = m ? +m[1] - 1 : n('r');
  return { r: r >= 0 ? r : null, mock: !!m, t: n('t'), tab: p.get('tab') || null };
}
export function buildSel({ r, mock, t, tab } = {}) {
  const p = new URLSearchParams();
  if (r != null && r >= 0) p.set('r', (mock ? 'm' : '') + (r + 1));
  if (t != null && t >= 0) p.set('t', t + 1);
  if (tab) p.set('tab', tab);
  const s = p.toString();
  return s ? '?' + s : '';
}
// A game link is shown and saved only when it starts with https://lichess.org/ (same rule as the database check).
export const safeGameUrl = u => (typeof u === 'string' && /^https:\/\/lichess\.org\//.test(u.trim()) ? u.trim() : '');
