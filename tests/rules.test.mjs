import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  roundRobin, homeWhite, validateLineup, checkSubstitution, matchScore,
  safeGameUrl, standings, tiedAtCut, MATCH_BONUS_PLACES, BOARD_BONUS_PLACES, coverage, needText, agree, parseRoster, autoForfeit, forfeit, playerBoard, validateRoster, history, bonusPts, resultsCloseAt, resultsOpen,
} from '../js/rules.js';

const POT_OF = ['A', 'A', 'B', 'C', 'C', 'D'];

// Player ids: `${t}-${k}`; k 0..2 are A/B, k 3..5 are C/D.
const pid = (t, k) => `${t}-${k}`;

function mkS({ n = 8, fixtures, lineups = {}, results = {}, bonus = {}, cfg } = {}) {
  const teams = [], pm = {};
  for (let t = 0; t < n; t++) {
    const players = POT_OF.map((pot, k) => ({ id: pid(t, k), name: `P${t}${k}`, li: pid(t, k), pot }));
    teams.push({ id: 't' + t, name: 'Team ' + t, captainId: pid(t, 0), players });
    players.forEach(p => (pm[p.id] = { ...p, t }));
  }
  const fx = fixtures ?? roundRobin(n).map((m, r) => m.map((x, i) => ({ id: `${r}-${i}`, h: x.h, a: x.a, col: 1, date: '' })));
  return {
    season: {
      id: 's', name: 'S', slug: 's', status: 'live',
      cfg: cfg ?? { jokers: 1, cdSwaps: 1, subs: 2 },
      bp: [4, 3.5, 3, 2.5], bonusPlaces: [4, 4, 2, 2, 1, 1, 0, 0],
    },
    teams, pm, fixtures: fx, lineups, results, slots: {}, bonus,
  };
}
const L = (...ids) => ({ b: ids, subs: [] });
// Lineup shapes for team t. AB = k0..2, CD = k3..5.
const normal = t => L(pid(t, 0), pid(t, 3), pid(t, 1), pid(t, 4));      // 2+2
const jokerL = t => L(pid(t, 0), pid(t, 1), pid(t, 2), pid(t, 3));      // 3+1
const cdL = t => L(pid(t, 0), pid(t, 3), pid(t, 4), pid(t, 5));         // 1+3

describe('roundRobin', () => {
  test('8 teams: 7 rounds, 4 matches each, every pair once', () => {
    const rr = roundRobin(8);
    assert.equal(rr.length, 7);
    const seen = new Set();
    for (const round of rr) {
      assert.equal(round.length, 4);
      const inRound = new Set();
      for (const { h, a } of round) {
        assert.notEqual(h, a);
        inRound.add(h); inRound.add(a);
        const key = [h, a].sort((x, y) => x - y).join('-');
        assert.ok(!seen.has(key), 'duplicate pair ' + key);
        seen.add(key);
      }
      assert.equal(inRound.size, 8, 'each team plays once per round');
    }
    assert.equal(seen.size, 28);
  });
});

describe('homeWhite', () => {
  test('colour 1: home White on boards 0 and 3, Black on 1 and 2', () => {
    const f = { col: 1 };
    assert.deepEqual([0, 1, 2, 3].map(b => homeWhite(f, b)), [true, false, false, true]);
  });
  test('colour 2 is the reverse', () => {
    const f = { col: 2 };
    assert.deepEqual([0, 1, 2, 3].map(b => homeWhite(f, b)), [false, true, true, false]);
  });
});

describe('validateLineup', () => {
  test('normal 2+2 ok', () => {
    const S = mkS();
    const v = validateLineup(S, 0, 0, normal(0).b);
    assert.equal(v.ok, true);
    assert.equal(v.kind, 'normal');
  });
  test('3 A/B is a joker when available', () => {
    const S = mkS();
    const v = validateLineup(S, 0, 0, jokerL(0).b);
    assert.equal(v.ok, true);
    assert.equal(v.kind, 'joker');
  });
  test('joker fails once jokers are used up', () => {
    const S = mkS({ lineups: { '0|0': jokerL(0), '0|1': cdL(0) } });
    const v = validateLineup(S, 0, 2, jokerL(0).b);
    assert.equal(v.ok, false);
    assert.match(v.e[0], /No Joker left/);
  });
  test('joker in round index > N-3 fails; N-3 itself is ok', () => {
    const S = mkS(); // N=8, so index 5 ok, 6 fails
    assert.equal(validateLineup(S, 0, 5, jokerL(0).b).ok, true);
    const v = validateLineup(S, 0, 6, jokerL(0).b);
    assert.equal(v.ok, false);
    assert.match(v.e[0], /Joker must be used by round/);
  });
  test('after a joker the next round must be 1+3; 2+2 fails, 1+3 is comp', () => {
    const S = mkS({ lineups: { '0|0': jokerL(0) } });
    const bad = validateLineup(S, 0, 1, normal(0).b);
    assert.equal(bad.ok, false);
    assert.match(bad.e[0], /1 A\/B \+ 3 C\/D/);
    const good = validateLineup(S, 0, 1, cdL(0).b);
    assert.equal(good.ok, true);
    assert.equal(good.kind, 'comp');
  });
  test('1+3 (cdfirst) then 3+1 next round is a reward, joker count stays 0', () => {
    const S = mkS({ lineups: { '0|0': cdL(0) } });
    assert.equal(validateLineup(S, 0, 0, cdL(0).b).kind, 'cdfirst');
    const v = validateLineup(S, 0, 1, jokerL(0).b);
    assert.equal(v.ok, true);
    assert.equal(v.kind, 'reward');
    S.lineups['0|1'] = jokerL(0);
    const h = history(S, 0, 2);
    assert.equal(h.jk, 0);
    assert.equal(h.cd, 1);
    assert.deepEqual(h.kinds, ['cdfirst', 'reward']);
  });
  test('second cdfirst fails when cdSwaps=1', () => {
    const S = mkS({ lineups: { '0|0': cdL(0), '0|1': normal(0) } });
    const v = validateLineup(S, 0, 2, cdL(0).b);
    assert.equal(v.ok, false);
    assert.match(v.e[0], /used up/);
  });
  test('duplicate player fails', () => {
    const S = mkS();
    const v = validateLineup(S, 0, 0, [pid(0, 0), pid(0, 0), pid(0, 3), pid(0, 4)]);
    assert.equal(v.ok, false);
    assert.match(v.e.join(' '), /two boards/);
  });
  test('missing board fails', () => {
    const S = mkS();
    const v = validateLineup(S, 0, 0, [pid(0, 0), '', pid(0, 3), pid(0, 4)]);
    assert.equal(v.ok, false);
    assert.match(v.e[0], /all 4 boards/);
  });
  test('player from another team fails', () => {
    const S = mkS();
    const v = validateLineup(S, 0, 0, [pid(0, 0), pid(0, 3), pid(0, 1), pid(1, 4)]);
    assert.equal(v.ok, false);
    assert.match(v.e.join(' '), /not on the team/);
  });
});

describe('checkSubstitution', () => {
  const base = () => mkS({ lineups: { '0|0': normal(0) } }); // bench: 0-2 (AB), 0-5 (CD)
  test('same-group swap ok', () => {
    assert.equal(checkSubstitution(base(), 0, 0, 0, pid(0, 2)), null);
    assert.equal(checkSubstitution(base(), 0, 0, 1, pid(0, 5)), null);
  });
  test('cross-group swap rejected unless it makes a valid joker', () => {
    const S = base();
    // C/D replaces A/B on board 0 -> 1+3 (valid cdfirst) but cross-group, not joker
    assert.match(checkSubstitution(S, 0, 0, 0, pid(0, 5)), /same pool group/);
    // A/B replaces C/D on board 3 -> 3+1 = valid joker
    assert.equal(checkSubstitution(S, 0, 0, 3, pid(0, 2)), null);
  });
  test('cross-group joker rejected when joker not allowed', () => {
    const S = mkS({ lineups: { '0|0': normal(0) } });
    S.lineups['0|6'] = normal(0); // round index 6 > N-3
    const err = checkSubstitution(S, 0, 6, 3, pid(0, 2));
    assert.match(err, /Joker must be used by round/);
  });
  test('limit of 2 subs per team, counted across lineups', () => {
    const S = base();
    S.lineups['0|1'] = { ...normal(0), subs: [{ b: 0, out: pid(0, 0), in: pid(0, 2) }] };
    S.lineups['0|0'].subs = [{ b: 1, out: pid(0, 3), in: pid(0, 5) }];
    assert.match(checkSubstitution(S, 0, 0, 0, pid(0, 2)), /No substitutions left/);
    // other team's subs are not counted
    S.lineups['1|0'] = normal(1);
    assert.equal(checkSubstitution(S, 1, 0, 0, pid(1, 2)), null);
  });
  test('one used sub still leaves one', () => {
    const S = base();
    S.lineups['0|0'].subs = [{ b: 1, out: pid(0, 3), in: pid(0, 5) }];
    assert.equal(checkSubstitution(S, 0, 0, 0, pid(0, 2)), null);
  });
  test('player already in lineup rejected', () => {
    assert.match(checkSubstitution(base(), 0, 0, 0, pid(0, 1)), /already in the lineup/);
  });
  test('misc guards', () => {
    const S = base();
    assert.match(checkSubstitution(S, 0, 3, 0, pid(0, 2)), /no lineup/);
    assert.match(checkSubstitution(S, 0, 0, 4, pid(0, 2)), /Pick a board/);
    assert.match(checkSubstitution(S, 0, 0, 0, pid(1, 2)), /from your team/);
  });
});

describe('matchScore', () => {
  test('draw gives half points; X counts as played with 0', () => {
    const S = mkS({ results: { '0|0': ['H', 'D', 'A', 'X'] } });
    const s = matchScore(S, 0, 0);
    assert.equal(s.h, 4 + 1.75);
    assert.equal(s.a, 1.75 + 3);
    assert.equal(s.done, true);
  });
  test('done only when 4 boards set', () => {
    const S = mkS({ results: { '0|0': ['H', 'H', 'H', ''], '0|1': ['H', 'H'] } });
    assert.equal(matchScore(S, 0, 0).done, false);
    assert.equal(matchScore(S, 0, 1).done, false);
    assert.deepEqual(matchScore(S, 5, 5), { h: 0, a: 0, done: false });
  });
});

describe('standings', () => {
  const fx = rounds => rounds.map((r, ri) => r.map(([h, a], i) => ({ id: `${ri}-${i}`, h, a, col: 1, date: '' })));
  const order = rows => rows.map(r => r.i);

  test('team points = board points + bonus (rule of 13 Dec 2026)', () => {
    assert.equal(bonusPts(mkS(), 0), 0);
    assert.equal(bonusPts(mkS(), 3), 2);
    const S = mkS({
      n: 4,
      fixtures: fx([[[0, 1], [2, 3]]]),
      results: { '0|0': ['H', 'H', 'H', 'H'], '0|1': ['D', 'D', 'D', 'D'] },
      bonus: { 3: [1, 3] },
    });
    const rows = standings(S);
    const by = Object.fromEntries(rows.map(r => [r.i, r]));
    assert.equal(by[0].Pts, 13);
    assert.equal(by[1].Pts, 0);
    assert.equal(by[2].Pts, 6.5);
    assert.equal(by[3].bonus, 4 + 2);
    assert.equal(by[3].Pts, 6.5 + 6);
    assert.deepEqual(order(rows), [0, 3, 2, 1]);
  });

  test('equal points: head-to-head board points beat matches won', () => {
    // t0 beat t1 7.5-5.5 but won 1 match; t1 won 2. Both 20.5 points (t0 has a +2 bonus).
    const S = mkS({
      n: 4,
      fixtures: fx([[[0, 1], [2, 3]], [[0, 2], [1, 3]], [[0, 3], [1, 2]]]),
      results: {
        '0|0': ['H', 'H', 'A', 'A'], '0|1': ['D', 'D', 'D', 'D'],
        '1|0': ['A', 'A', 'H', 'H'], '1|1': ['H', 'H', 'A', 'A'],
        '2|0': ['A', 'A', 'H', 'H'], '2|1': ['H', 'H', 'A', 'A'],
      },
      bonus: { 0: [3] },
    });
    const rows = standings(S);
    assert.deepEqual(rows.slice(0, 2).map(r => [r.i, r.Pts, r.W]), [[0, 20.5, 1], [1, 20.5, 2]]);
    assert.ok(!rows[0].tie);
  });

  test('equal points, never met: matches won decides', () => {
    const S = mkS({ n: 4, fixtures: fx([[[0, 1], [2, 3]]]), results: { '0|0': ['H', 'H', 'A', 'A'], '0|1': ['D', 'D', 'D', 'D'] }, bonus: { 2: [5] } });
    const rows = standings(S);
    assert.deepEqual(rows.slice(0, 2).map(r => [r.i, r.Pts]), [[0, 7.5], [2, 7.5]]);
  });

  test('automatic forfeit at 13:00 IST on day 1: opponent 13 minus its own late penalty, forfeiter 0', () => {
    const S = mkS({ n: 4, fixtures: fx([[[0, 1], [2, 3]]]), lineups: { '1|0': normal(1), '2|0': normal(2), '3|0': normal(3) } });
    S.rounds = { 0: { day1: '2026-01-09', day2: '2026-01-10' } };
    S.submitted = new Set(['1|0', '2|0', '3|0']);
    S.late = new Set(['1|0']);
    S.season.latePenalty = 2;
    const at = Date.UTC(2026, 0, 9, 7, 30);
    assert.equal(autoForfeit(S, 0, 0, at - 1), null, 'not before 13:00 IST');
    assert.equal(autoForfeit(S, 0, 0, at), 'h');
    assert.equal(autoForfeit(S, 0, 1, at), null);
    const rows = standings(S), by = Object.fromEntries(rows.map(r => [r.i, r]));
    assert.equal(by[1].BP, 13);
    assert.equal(by[1].Pts, 11);
    assert.equal(by[0].Pts, 0);
    S.fixtures[0][0].ff = 'none';
    assert.equal(forfeit(S, 0, 0, at), null, 'a host undid it');
    delete S.fixtures[0][0].ff;
    S.submitted.delete('1|0'); S.late.clear();
    assert.equal(autoForfeit(S, 0, 0, at), 'both');
    const both = standings(S), b2 = Object.fromEntries(both.map(r => [r.i, r]));
    assert.deepEqual([b2[0].Pts, b2[1].Pts], [0, 0]);
  });

  test('player leaderboard: board points per player, forfeits left out', () => {
    const S = mkS({ n: 4, fixtures: fx([[[0, 1], [2, 3]]]), lineups: { '0|0': normal(0), '1|0': normal(1), '2|0': normal(2), '3|0': normal(3) },
      results: { '0|0': ['H', 'D', 'A', 'X'], '0|1': ['H', 'H', 'H', 'H'] } });
    S.fixtures[0][1].ff = 'h';
    const P = playerBoard(S), by = Object.fromEntries(P.map(x => [x.id, x]));
    assert.equal(P.length, 6, 'boards 1-3 of match 0 only');
    assert.deepEqual([by[pid(0, 0)].BP, by[pid(0, 3)].BP, by[pid(1, 3)].BP, by[pid(1, 1)].BP], [0 + 4, 1.75, 1.75, 3]);
    assert.equal(P[0].id, pid(0, 0));
    assert.equal(by[pid(0, 0)].pct, 1);
    assert.equal(by[pid(1, 1)].W, 1);
  });

  test('order by board points, then head-to-head', () => {
    // t0 beat t1 narrowly in r0; later t0 loses to t2 0-13 and t1 beats t3 7.5-5.5.
    // t0: W1 L1 BP 10.25. t1: L1 W1 BP 2.75+7.5=10.25. Equal -> h2h: t0 beat t1 -> t0 first.
    // t2: W1, BP 13 beats them on BP.
    const mk = (r0) => mkS({
      n: 4,
      fixtures: fx([[[0, 1]], [[0, 2], [1, 3]]]),
      results: { '0|0': r0, '1|0': ['A', 'A', 'A', 'A'], '1|1': ['H', 'H', 'A', 'A'] },
    });
    const S = mk(['H', 'H', 'D', 'D']);
    const rows = standings(S);
    assert.equal(rows[0].BP, 13);
    assert.equal(rows[0].i, 2);
    assert.equal(rows[1].BP, 10.25);
    assert.equal(rows[2].BP, 10.25);
    assert.deepEqual(order(rows), [2, 0, 1, 3]);
    assert.ok(!rows[1].tie && !rows[2].tie, 'h2h separates them: no tie flag');
    // reverse head-to-head: t1 beats t0 first meeting (0-... swap scores)
    const S2 = mkS({
      n: 4,
      fixtures: fx([[[1, 0]], [[0, 2], [1, 3]]]),
      results: { '0|0': ['H', 'H', 'D', 'D'], '1|0': ['A', 'A', 'A', 'A'], '1|1': ['H', 'H', 'A', 'A'] },
    });
    const r2 = standings(S2);
    // here t1 is home vs t0 and wins; t1 BP 10.25 + 7.5 = 17.75 so t1 ahead on BP
    assert.equal(r2.findIndex(r => r.i === 1) < r2.findIndex(r => r.i === 0), true);
  });

  test('tie flag set when everything equal and no head-to-head result', () => {
    const S = mkS({ n: 4, fixtures: fx([[[0, 1], [2, 3]]]), results: { '0|0': ['D', 'D', 'D', 'D'] } });
    const rows = standings(S);
    const by = Object.fromEntries(rows.map(r => [r.i, r]));
    // 0v1 played and drawn: h2h = 0 -> tie. 2v3 unplayed (P=0): no tie flag.
    assert.equal(by[0].tie, true);
    assert.equal(by[1].tie, true);
    assert.equal(by[2].tie, undefined);
    assert.equal(by[3].tie, undefined);
  });

  test('tie flag set for equal teams that never met', () => {
    // t0 and t2 each win 13-0 against different opponents, never meet
    const S = mkS({
      n: 4,
      fixtures: fx([[[0, 1], [2, 3]], [[0, 2], [1, 3]]]),
      results: { '0|0': ['H', 'H', 'H', 'H'], '0|1': ['H', 'H', 'H', 'H'] },
    });
    const rows = standings(S);
    const by = Object.fromEntries(rows.map(r => [r.i, r]));
    // 0v2 in r1 is unplayed -> h2h returns 0 -> tie
    assert.equal(by[0].tie, true);
    assert.equal(by[2].tie, true);
    assert.equal(by[1].tie, true); // 1 and 3 both 0 pts, P=1, equal
    assert.equal(by[3].tie, true);
  });

  test('3-way H2H cycle is order-independent and marks all 3 tied at the same rank', () => {
    // 0 beat 1 (7.5-5.5), 1 beat 2 (7.5-5.5), 2 beat 0 (7.5-5.5): all 13 BP, 1W 1L, mini-table net = 0.
    const S = mkS({
      n: 4,
      fixtures: fx([[[0, 1], [2, 3]], [[1, 2], [0, 3]], [[2, 0], [1, 3]]]),
      results: {
        '0|0': ['H', 'H', 'A', 'A'], '0|1': ['H', 'H', 'H', 'H'],
        '1|0': ['H', 'H', 'A', 'A'], '1|1': ['H', 'H', 'H', 'H'],
        '2|0': ['H', 'H', 'A', 'A'], '2|1': ['H', 'H', 'H', 'H'],
      },
    });
    const rows = standings(S);
    const top3 = rows.slice(0, 3);
    assert.equal(top3.every(r => r.Pts === 26 && r.tie && r.rank === 1), true);
    assert.equal(rows[3].rank, 4);
    assert.equal(rows[3].tie, undefined);
  });

  test('3-way H2H resolves by mini-table net board points regardless of team order', () => {
    // 0 beat 1 (13-0), 1 beat 2 (7.5-5.5), 2 beat 0 (7.5-5.5). Add bonus to equalize total Pts at 25.
    // 0: 13 + 5.5 = 18.5 (+6.5 -> use bonus on 1 & 2 instead).
    // Even simpler: 0 beat 1 (9.5-3.5), 1 beat 2 (7.5-5.5), 2 beat 0 (7.5-5.5), and vs team 3:
    // 0 gets 6.5 (total 21.5), 1 gets 10.5 (total 21.5), 2 gets 8.5 (total 21.5).
    // Mini-table net: 0 = +6 - 2 = +4; 2 = -2 + 2 = 0; 1 = -6 + 2 = -4 => order [0, 2, 1].
    const S = mkS({
      n: 4,
      fixtures: fx([[[0, 1], [2, 3]], [[1, 2], [0, 3]], [[2, 0], [1, 3]]]),
      results: {
        '0|0': ['H', 'H', 'A', 'H'], '0|1': ['H', 'A', 'H', 'D'], // 0v1: 10-3; 2v3: 8.25-4.75 (wait: H=4+3+1.25=8.25)
        '1|0': ['H', 'H', 'A', 'A'], '1|1': ['D', 'D', 'D', 'D'], // 1v2: 7.5-5.5; 0v3: 6.5-6.5
        '2|0': ['H', 'H', 'A', 'A'], '2|1': ['H', 'H', 'H', 'A'], // 2v0: 7.5-5.5; 1v3: 10.5-2.5
      },
      bonus: { 0: [5], 1: [5], 2: [5] },
    });
    // Adjust 2v3 to give team 2 exact same total as 0 (10+5.5+6.5 = 22) and 1 (3+7.5+10.5 = 21 -> give 1 bonus +1):
    // 0: 10 + 5.5 + 6.5 = 22 (+1 = 23)
    // 1: 3 + 7.5 + 10.5 = 21 (+2 = 23) -> bonus place 3 (+2)
    // 2: 5.5 + 7.5 + 8 = 21 (+2 = 23) -> 2v3: ['H','A','H','H']? 4+3+2.5=9.5 -> 5.5+7.5+9.5=22.5. Use ['H','D','D','H']=4+1.75+1.5+2.5=9.75.
    // Easier: 2v3 = ['H','H','D','A'] = 4+3.5+1.5 = 9 -> 2 has 5.5+7.5+9 = 22 (+1 = 23)!
    S.results['0|1'] = ['H', 'H', 'D', 'A'];
    S.bonus = { 0: [5], 1: [3], 2: [5] }; // place 5 = +1, place 3 = +2 -> all 3 teams = 23 Pts!
    const rows = standings(S);
    assert.deepEqual(order(rows).slice(0, 3), [0, 2, 1]);
    assert.deepEqual(rows.slice(0, 3).map(r => r.rank), [1, 2, 3]);
    assert.equal(rows.slice(0, 3).every(r => !r.tie), true);
  });

  test('tiedAtCut is false when 3rd=4th and 5th=6th have different points, true when 4th=5th', () => {
    const fakeNoCutTie = [
      { i: 0, Pts: 20, rank: 1 },
      { i: 1, Pts: 18, rank: 2 },
      { i: 2, Pts: 13, rank: 3, tie: true },
      { i: 3, Pts: 13, rank: 3, tie: true },
      { i: 4, Pts: 6.5, rank: 5, tie: true },
      { i: 5, Pts: 6.5, rank: 5, tie: true },
    ];
    assert.equal(tiedAtCut(fakeNoCutTie, 4), false);
    const fakeCutTie = [
      { i: 0, Pts: 20, rank: 1 },
      { i: 1, Pts: 18, rank: 2 },
      { i: 2, Pts: 15, rank: 3 },
      { i: 3, Pts: 13, rank: 4, tie: true },
      { i: 4, Pts: 13, rank: 4, tie: true },
      { i: 5, Pts: 6.5, rank: 6 },
    ];
    assert.equal(tiedAtCut(fakeCutTie, 4), true);
  });

  test('match scoring mode: 4/2/0 + team-battle bonus (8/8/6/6/4/4/2/2) - late penalty, tiebreaks BP -> H2H -> W', () => {
    const S = mkS({
      n: 4,
      fixtures: fx([[[0, 1], [2, 3]], [[0, 2], [1, 3]]]),
      results: {
        '0|0': ['H', 'H', 'H', 'H'], // 0 beats 1 (13-0): 0 gets 4 MP, 1 gets 0 MP
        '0|1': ['D', 'D', 'D', 'D'], // 2 draws 3 (6.5-6.5): both get 2 MP
        '1|0': ['H', 'H', 'A', 'A'], // 0 beats 2 (7.5-5.5): 0 gets 4 MP, 2 gets 0 MP
        '1|1': ['H', 'H', 'H', 'H'], // 1 beats 3 (13-0): 1 gets 4 MP, 3 gets 0 MP
      },
      bonus: { 0: [5], 1: [3], 2: [7], 3: [1] }, // 0:+4, 1:+6, 2:+2, 3:+8
    });
    S.season.scoringMode = 'match';
    S.season.latePenalty = 1;
    S.season.bonusPlaces = MATCH_BONUS_PLACES;
    S.late = new Set(['0|0', '2|0']); // 0 loses 1 pt, 2 loses 1 pt
    const rows = standings(S);
    const by = Object.fromEntries(rows.map(r => [r.i, r]));
    // 0: 2W (8 MP) + 4 bonus - 1 late = 11 Pts, BP = 20.5
    // 1: 1W 1L (4 MP) + 6 bonus - 0 late = 10 Pts, BP = 13
    // 2: 0W 1D 1L (2 MP) + 2 bonus - 1 late = 3 Pts, BP = 12
    // 3: 0W 1D 1L (2 MP) + 8 bonus - 0 late = 10 Pts, BP = 6.5
    assert.equal(by[0].Pts, 11);
    assert.equal(by[1].Pts, 10);
    assert.equal(by[2].Pts, 3);
    assert.equal(by[3].Pts, 10);
    assert.equal(by[0].W, 2); // late penalty did not flip match result
    // 1 and 3 both have 10 Pts; 1 has higher BP (13 > 6.5) so 1 ranks 2nd, 3 ranks 3rd
    assert.deepEqual(order(rows), [0, 1, 3, 2]);
    assert.deepEqual(rows.map(r => r.rank), [1, 2, 3, 4]);
    assert.equal(rows.every(r => !r.tie), true);
  });
});

describe('coverage', () => {
  test('no warnings with no lineups and plenty of rounds', () => {
    const S = mkS();
    const c = coverage(S, 0);
    assert.equal(c.R, 7);
    assert.deepEqual(c.warn, []);
  });
  test('warns when remaining matches cannot cover all boards', () => {
    const lineups = {};
    for (let r = 0; r < 5; r++) lineups['0|' + r] = normal(0);
    const S = mkS({ lineups });
    const c = coverage(S, 0);
    assert.equal(c.R, 2);
    assert.ok(c.warn.length > 0);
    assert.ok(c.warn.some(w => /^Board 1: the players still need 5 games on it, but only 2 matches left\./.test(w)));
    assert.ok(c.warn.some(w => /still needs B\d/.test(w)));
    assert.deepEqual(c.c[pid(0, 0)], [5, 0, 0, 0]);
  });
  test('singular match wording when one left', () => {
    const lineups = {};
    for (let r = 0; r < 6; r++) lineups['0|' + r] = normal(0);
    const c = coverage(mkS({ lineups }), 0);
    assert.equal(c.R, 1);
    assert.ok(c.warn.some(w => /only 1 match left/.test(w)));
  });
  test('a replacement takes over the boards of the player he replaced; records stay separate', () => {
    // k1 (pot A) plays board 3 in R1 and board 1 in R2 (as k0's partner), then leaves; X replaces him from R3.
    const S = mkS({ lineups: { '0|0': L(pid(0, 0), pid(0, 3), pid(0, 1), pid(0, 4)), '0|1': L(pid(0, 1), pid(0, 3), pid(0, 2), pid(0, 4)) } });
    S.teams[0].players.find(p => p.id === pid(0, 1)).left = 2;
    const X = { id: 'X', name: 'X', li: 'x', pot: 'A', joined: 2 };
    S.teams[0].players.push(X); S.pm.X = { ...X, t: 0 };
    S.replacements = [{ t: 0, out: pid(0, 1), in: 'X', reason: 'withdrew', from: 2 }];
    const c = coverage(S, 0);
    assert.deepEqual(c.c[pid(0, 1)], [1, 0, 1, 0], 'the leaver keeps his own games');
    assert.deepEqual(c.c.X, [0, 0, 0, 0], 'the replacement has no games of his own yet');
    assert.deepEqual(c.inh.X, [1, 0, 1, 0]);
    assert.deepEqual(c.need.X, [0, 1, 0, 1], 'the replacement still needs boards 2 and 4 only');
    assert.equal(needText(c.need.X), 'B2, B4');
    assert.ok(!c.warn.some(w => w.includes('P01')), 'no warning names the leaver');
  });
  test('a replacement of a replacement takes over both earlier players', () => {
    const S = mkS({ lineups: { '0|0': L(pid(0, 1), pid(0, 3), pid(0, 2), pid(0, 4)) } });
    S.teams[0].players.find(p => p.id === pid(0, 1)).left = 1;
    for (const [id, joined, left] of [['X', 1, 2], ['Y', 2, null]]) { const p = { id, name: id, li: id, pot: 'A', joined, left }; S.teams[0].players.push(p); S.pm[id] = { ...p, t: 0 }; }
    S.lineups['0|1'] = L(pid(0, 0), pid(0, 3), 'X', pid(0, 4));
    S.replacements = [{ t: 0, out: pid(0, 1), in: 'X' }, { t: 0, out: 'X', in: 'Y' }];
    const c = coverage(S, 0);
    assert.deepEqual(c.inh.Y, [1, 0, 1, 0]);
    assert.deepEqual(c.need.Y, [0, 1, 0, 1]);
  });
  test('the season minimum per board: 0 = none; too high for the number of matches warns', () => {
    const S0 = mkS(); S0.season.boardMin = 0;
    const c0 = coverage(S0, 0);
    assert.deepEqual(c0.warn, []);
    assert.deepEqual(c0.need[pid(0, 0)], [0, 0, 0, 0]);
    const S2 = mkS(); S2.season.boardMin = 2;
    const c2 = coverage(S2, 0);
    assert.deepEqual(c2.need[pid(0, 0)], [2, 2, 2, 2]);
    assert.ok(c2.warn.some(w => /6 players cannot each play every board 2 times: a team has only 7 league matches/.test(w)), c2.warn.join('|'));
    const S1 = mkS(); assert.equal(coverage(S1, 0).min, 1, 'default minimum is 1');
  });
  test('needText shows repeated boards', () => assert.equal(needText([2, 0, 1, 0]), 'B1 ×2, B3'));
});

describe('agree', () => {
  test('overlap picks the later start of the earliest overlapping pair', () => {
    const r = agree({ h: ['20:00', '', ''], a: ['20:30', '', ''] });
    assert.deepEqual([r.ok, r.at], [true, '20:30']);
  });
  test('earliest common start across several slots', () => {
    const r = agree({ h: ['21:00', '20:00', '20:50'], a: ['20:20', '21:10', '20:00'] });
    assert.equal(r.ok, true);
    assert.equal(r.at, '20:00');
  });
  test('40-minute window is exclusive', () => {
    assert.equal(agree({ h: ['20:00', '', ''], a: ['20:39', '', ''] }).ok, true);
    assert.equal(agree({ h: ['20:00', '', ''], a: ['20:40', '', ''] }).ok, false);
  });
  test('no slot at or after 23:00', () => {
    assert.equal(agree({ h: ['22:50', '', ''], a: ['23:10', '', ''] }).ok, false);
    assert.equal(agree({ h: ['23:00', '', ''], a: ['23:00', '', ''] }).ok, false);
    const r = agree({ h: ['22:30', '', ''], a: ['22:50', '', ''] });
    assert.deepEqual([r.ok, r.at], [true, '22:50']);
  });
  test('waiting message when one side has none', () => {
    const r = agree({ h: ['', '', ''], a: ['20:00', '', ''] });
    assert.equal(r.ok, false);
    assert.equal(r.t, 'Waiting for slots (0/3 and 1/3)');
    assert.equal(agree({ h: ['20:00', '', ''], a: ['', '', ''] }).t, 'Waiting for slots (1/3 and 0/3)');
  });
  test('no-overlap and "3 slots" hint', () => {
    const r = agree({ h: ['19:00', '', ''], a: ['21:00', '', ''] });
    assert.equal(r.ok, false);
    assert.match(r.t, /No overlap yet/);
    assert.match(r.t, /3 slots/);
    const r3 = agree({ h: ['19:00', '19:10', '19:20'], a: ['21:00', '21:10', '21:20'] });
    assert.doesNotMatch(r3.t, /3 slots/);
  });
});

describe('parseRoster / validateRoster', () => {
  const POTS = ['A', 'A', 'B', 'C', 'C', 'D'];
  const lines = (n = 8, edit) => {
    const out = ['team,player,lichess,pot,email,captain'];
    for (let t = 0; t < n; t++) for (let k = 0; k < 6; k++) {
      const row = [`Team${t}`, `Name ${t} ${k}`, `user_${t}_${k}`, POTS[k], `u${t}${k}@x.org`, k === 0 ? 'c' : ''];
      if (edit) edit(row, t, k);
      out.push(row.join(','));
    }
    return out.join('\n');
  };

  test('good 8x6 roster passes', () => {
    const r = parseRoster(lines());
    assert.equal(r.error, null);
    assert.equal(r.rows.length, 48);
    assert.equal(r.rows[0].captain, true);
    assert.equal(r.rows[1].captain, false);
    assert.equal(r.rows[0].email, 'u00@x.org');
  });
  test('rows pasted from a spreadsheet (tab separated, header "Pot") pass', () => {
    const tsv = lines().split('\n').map(l => l.split(',').join('\t')).join('\n').replace('pot', 'Pot');
    const r = parseRoster(tsv);
    assert.equal(r.error, null);
    assert.equal(r.rows.length, 48);
    assert.equal(r.rows[0].captain, true);
    assert.equal(r.rows[0].lichess, 'user_0_0');
  });
  test('a comma inside a spreadsheet cell does not split it', () => {
    const r = parseRoster(lines(8, (row, t, k) => { if (t === 0 && k === 1) row[1] = 'Rao, Kiran'; }).split('\n').map(l => l.replace('Rao, Kiran', 'Rao; Kiran').split(',').join('\t').replace('Rao; Kiran', 'Rao, Kiran')).join('\n'));
    assert.equal(r.error, null);
    assert.equal(r.rows[1].name, 'Rao, Kiran');
  });
  test('CRLF and header line handled', () => {
    const r = parseRoster(lines().replace(/\n/g, '\r\n'));
    assert.equal(r.error, null);
    assert.equal(r.rows.length, 48);
  });
  test('odd team count accepted from 4 teams (byes); fewer than 4 rejected', () => {
    assert.equal(parseRoster(lines(7)).error, null);
    assert.equal(parseRoster(lines(5)).error, null);
    assert.match(parseRoster(lines(3)).error, /at least 4 teams/);
  });
  test('wrong A/B split rejected', () => {
    const r = parseRoster(lines(8, (row, t, k) => { if (t === 2 && k === 0) row[3] = 'C'; }));
    assert.match(r.error, /Team2 needs exactly 6 players/);
  });
  test('wrong team size rejected', () => {
    const rows = parseRoster(lines()).rows.slice(1);
    assert.match(validateRoster(rows), /Team0 needs exactly 6/);
  });
  test('duplicate lichess rejected, case-insensitive', () => {
    const r = parseRoster(lines(8, (row, t, k) => { if (t === 1 && k === 1) row[2] = 'USER_0_0'; }));
    assert.match(r.error, /USER_0_0 appears twice/);
  });
  test('bad pot rejected', () => {
    const r = parseRoster(lines(8, (row, t, k) => { if (t === 0 && k === 5) row[3] = 'E'; }));
    assert.match(r.error, /Unknown pot/);
    assert.equal(r.rows, undefined);
  });
  test('lowercase pot accepted and uppercased', () => {
    const r = parseRoster(lines(8, (row, t, k) => { if (k === 3) row[3] = 'c'; }));
    assert.equal(r.error, null);
    assert.equal(r.rows[3].pot, 'C');
  });
  test('bad lichess username rejected', () => {
    const r = parseRoster(lines(8, (row, t, k) => { if (t === 0 && k === 0) row[2] = 'a'; }));
    assert.match(r.error, /Bad Lichess/);
  });
  test('empty text', () => {
    assert.equal(parseRoster('').error, 'Paste the roster first.');
    assert.equal(parseRoster('team,player,lichess,pot').error, 'Paste the roster first.');
  });
  test('captain column parsing', () => {
    for (const [v, want] of [['c', true], ['Y', true], ['yes', true], ['Captain', true], ['TRUE', true], ['no', false], ['', false], ['x', false]]) {
      const r = parseRoster(lines(8, (row, t, k) => { if (t === 0 && k === 4) row[5] = v; }));
      assert.equal(r.rows[4].captain, want, `captain value "${v}"`);
    }
    // 5-column rows (no captain column)
    const r5 = parseRoster('T,N,abc,A\nT,N2,abd,B');
    assert.equal(r5.rows[0].captain, false);
    assert.equal(r5.rows[0].email, '');
  });
  test('two captains on one team rejected', () => {
    const r = parseRoster(lines(8, (row, t, k) => { if (t === 3 && k === 4) row[5] = 'yes'; }));
    assert.match(r.error, /Team3 has more than one captain/);
  });
});

// ---- two playing days and round status
import { roundStatus, activeRound, parseSlot } from '../js/rules.js';

describe('two-day slots', () => {
  test('parses "D HH:MM" and plain "HH:MM" as day 1', () => {
    assert.deepEqual(parseSlot('2 20:30'), { day: 2, min: 1230 });
    assert.deepEqual(parseSlot('20:30'), { day: 1, min: 1230 });
    assert.equal(parseSlot('3 20:30'), null);
  });
  test('only overlaps on the same day', () => {
    assert.equal(agree({ h: ['1 20:00', '', ''], a: ['2 20:00', '', ''] }).ok, false);
    const r = agree({ h: ['2 19:00', '1 21:00', ''], a: ['2 19:10', '1 21:20', ''] });
    assert.deepEqual([r.ok, r.day, r.at], [true, 1, '21:20']);
  });
});

describe('roundStatus', () => {
  const mk = (status, closed) => ({ season: { status }, fixtures: [[], [], []], rounds: closed.map(c => ({ closed: c })) });
  test('first open round is active, closed are done, rest upcoming', () => {
    const S = mk('active', [true, false, false]);
    assert.deepEqual([0, 1, 2].map(r => roundStatus(S, r)), ['done', 'active', 'upcoming']);
    assert.equal(activeRound(S), 1);
  });
  test('completed season: all done; setup: all upcoming', () => {
    assert.deepEqual([0, 1, 2].map(r => roundStatus(mk('completed', [false, false, false]), r)), ['done', 'done', 'done']);
    assert.deepEqual([0, 1, 2].map(r => roundStatus(mk('setup', [false, false, false]), r)), ['upcoming', 'upcoming', 'upcoming']);
  });
});

// ---- lineup deadline and reveal: 23:30 IST on the day before playing day 1
import { revealAt, revealed } from '../js/rules.js';

describe('revealAt', () => {
  const S = { rounds: [{ day1: '2026-12-11' }, { day1: '' }] };
  test('is 18:00 UTC (23:30 IST) on the day before day 1', () => {
    assert.equal(revealAt(S, 0).toISOString(), '2026-12-10T18:00:00.000Z');
  });
  test('handles a month boundary', () => {
    assert.equal(revealAt({ rounds: [{ day1: '2027-01-01' }] }, 0).toISOString(), '2026-12-31T18:00:00.000Z');
  });
  test('revealed only from that moment; never without day 1', () => {
    assert.equal(revealed(S, 0, Date.parse('2026-12-10T17:59:59Z')), false);
    assert.equal(revealed(S, 0, Date.parse('2026-12-10T18:00:00Z')), true);
    assert.equal(revealed(S, 1, Date.parse('2030-01-01T00:00:00Z')), false);
  });
});

describe('Joker and 3 C/D sequence (rule of 11 Dec 2026)', () => {
  test('3 C/D earns 3 A/B in any later match, not only the next one', () => {
    const S = mkS({ lineups: { '0|0': cdL(0), '0|1': normal(0), '0|2': normal(0) } });
    const v = validateLineup(S, 0, 4, jokerL(0).b);
    assert.equal(v.kind, 'reward');
    assert.equal(v.ok, true);
  });
  test('the earned option is used once; a second 3 A/B is a Joker', () => {
    const S = mkS({ lineups: { '0|0': cdL(0), '0|1': jokerL(0) } });
    const v = validateLineup(S, 0, 3, jokerL(0).b);
    assert.equal(v.kind, 'joker');
    assert.equal(v.ok, true);
  });
  test('Joker owed 1+3 carries over a missing lineup', () => {
    const S = mkS({ lineups: { '0|0': jokerL(0) } });
    const v = validateLineup(S, 0, 2, normal(0).b);
    assert.equal(v.ok, false);
    assert.match(v.e[0], /1 A\/B \+ 3 C\/D/);
  });
  test('changing an earlier lineup that breaks a later one is rejected', () => {
    const S = mkS({ lineups: { '0|0': cdL(0), '0|3': jokerL(0), '0|4': cdL(0) } });
    // Round 1 changed from 3 C/D to a Joker: the 1+3 is then owed in the next lineup (round 4), which is 3+1.
    const v = validateLineup(S, 0, 0, jokerL(0).b);
    assert.equal(v.ok, false);
    assert.match(v.e.join(' '), /Round 4 lineup would then break the rules/);
  });
  test('note tells the captain about an unused earned option', () => {
    const S = mkS({ lineups: { '0|0': cdL(0) } });
    assert.match(validateLineup(S, 0, 1, normal(0).b).n[0], /earned 3 A\/B option/);
  });
});

describe('late lineup penalty', () => {
  test('each late lineup costs latePenalty team points', () => {
    const S = mkS();
    S.late = new Set(['0|0', '0|1', '1|0']);
    S.season.latePenalty = 1;
    const rows = standings(S);
    assert.equal(rows.find(x => x.i === 0).Pts, -2);
    assert.equal(rows.find(x => x.i === 1).pen, 1);
    assert.equal(rows.find(x => x.i === 2).Pts, 0);
  });
});

describe('discarded boards', () => {
  test('closed round: a board without a result counts as both absent', () => {
    const S = mkS({ results: { '0|0': ['H', 'H', '', ''] } });
    const f = S.fixtures[0][0];
    S.submitted = new Set([f.h + '|0', f.a + '|0']);
    S.rounds = [{ closed: false }];
    assert.equal(matchScore(S, 0, 0).done, false);
    S.rounds = [{ closed: true }];
    const s = matchScore(S, 0, 0);
    assert.equal(s.done, true);
    assert.equal(s.h, 7.5);
    assert.equal(s.a, 0);
  });
  test('closed round without both lineups is not scored', () => {
    const S = mkS();
    S.submitted = new Set();
    S.rounds = [{ closed: true }];
    assert.equal(matchScore(S, 0, 0).done, false);
  });
});

describe('result cutoff', () => {
  test('results close at 23:00 IST on day 2 (17:30 UTC)', () => {
    const S = mkS();
    S.rounds = [{ day1: '2026-12-11', day2: '2026-12-12' }];
    assert.equal(resultsCloseAt(S, 0).toISOString(), '2026-12-12T17:30:00.000Z');
    assert.equal(resultsOpen(S, 0, Date.UTC(2026, 11, 12, 17, 29)), true);
    assert.equal(resultsOpen(S, 0, Date.UTC(2026, 11, 12, 17, 30)), false);
  });
});

// ---- mock rounds: buildState splits them off; they never reach the league table
import { buildState } from '../js/data.js';
import { MOCK_BASE, mockPairs, roundLabel } from '../js/rules.js';

describe('mock rounds', () => {
  const rowsFor = () => {
    const teams = [0, 1, 2, 3].map(t => ({ id: 't' + t, name: 'Team ' + t, captain_id: null }));
    const players = teams.flatMap((t, ti) => POT_OF.map((pot, k) => ({ team_id: t.id, pot, person: { id: pid(ti, k), name: `P${ti}${k}`, lichess: pid(ti, k) } })));
    const fixtures = [
      { id: 'L0', round: 0, slot: 0, home_team: 't0', away_team: 't1', colour: 1 },
      { id: 'L1', round: 0, slot: 1, home_team: 't2', away_team: 't3', colour: 1 },
      { id: 'M0', round: MOCK_BASE, slot: 0, home_team: 't0', away_team: 't2', colour: 1 },
      { id: 'M1', round: MOCK_BASE, slot: 1, home_team: 't1', away_team: 't3', colour: 1 },
    ];
    const lu = (f, t, b) => ({ fixture_id: f, team_id: t, boards: b });
    const lineups = [
      lu('M0', 't0', [pid(0, 0), pid(0, 1), pid(0, 2), null]),      // 3 players: board 4 has no game
      lu('M0', 't2', [pid(2, 0), pid(2, 3), pid(2, 1), pid(2, 4)]),
      lu('L0', 't0', [pid(0, 0), pid(0, 3), pid(0, 1), pid(0, 4)]),
      lu('L0', 't1', [pid(1, 0), pid(1, 3), pid(1, 1), pid(1, 4)]),
    ];
    const results = [0, 1, 2].map(b => ({ fixture_id: 'M0', board: b, outcome: 'H', source: 'app' }))
      .concat([0, 1, 2, 3].map(b => ({ fixture_id: 'L0', board: b, outcome: 'A', source: 'app' })));
    return {
      season: { id: 's', name: 'S', slug: 's', status: 'setup', jokers: 1, cd_swaps: 1, subs: 2, late_penalty: 1, board_points: [4, 3.5, 3, 2.5], bonus_places: [4, 4, 2, 2] },
      teams, players, fixtures, lineups, results, slots: [], bonus: [], substitutions: [],
      rounds: [{ round: 0, day1: '2026-12-20', day2: '2026-12-21', closed: false }, { round: MOCK_BASE, day1: '2026-12-12', day2: '2026-12-13', closed: false }],
      submitted: lineups.map(l => ({ fixture_id: l.fixture_id, team_id: l.team_id, late: true })),
    };
  };
  test('buildState puts mock rounds in S.mock, indexed from 0', () => {
    const S = buildState(rowsFor());
    assert.equal(S.fixtures.length, 1);
    assert.equal(S.mock.fixtures.length, 1);
    assert.equal(S.mock.isMock, true);
    assert.equal(S.isMock, false);
    assert.equal(S.mock.rounds[0].day1, '2026-12-12');
    assert.equal(S.rounds[0].day1, '2026-12-20');
    assert.equal(roundLabel(S.mock, 0), 'Mock round 1');
  });
  test('mock results do not change the league table', () => {
    const S = buildState(rowsFor()), t0 = standings(S).find(x => x.name === 'Team 0');
    assert.equal(t0.P, 1);
    assert.equal(t0.W, 0);
    assert.equal(t0.BP, 0);
  });
  test('mock lineups are never late', () => {
    const S = buildState(rowsFor());
    assert.equal(S.mock.late.size, 0);
    assert.equal(S.late.size, 2);
  });
  test('mock table: a board without a game is left out, so 3 boards finish the match', () => {
    const S = buildState(rowsFor()), sc = matchScore(S.mock, 0, 0);
    assert.equal(sc.done, true);
    assert.equal(sc.h, 10.5);
    const t0 = standings(S.mock).find(x => x.name === 'Team 0');
    assert.equal(t0.W, 1);
    assert.equal(standings(S.mock).find(x => x.name === 'Team 1').P, 0);
  });
  test('mock lineup: 1 to 4 players, any pots; no Joker sequence', () => {
    const S = buildState(rowsFor());
    assert.equal(validateLineup(S.mock, 0, 0, [pid(0, 0), pid(0, 1), pid(0, 2), '']).ok, true);
    assert.equal(validateLineup(S.mock, 0, 0, ['', '', '', '']).ok, false);
    assert.equal(validateLineup(S.mock, 0, 0, [pid(0, 0), pid(0, 0), '', '']).ok, false);
    assert.equal(validateLineup(S.mock, 0, 0, [pid(1, 0), '', '', '']).ok, false);
  });
  test('mock substitution: any pot, no limit', () => {
    const S = buildState(rowsFor());
    assert.equal(checkSubstitution(S.mock, 0, 0, 3, pid(0, 5)), null);
    assert.equal(checkSubstitution(S.mock, 0, 0, 0, pid(0, 1)), 'That player is already in the lineup.');
    assert.equal(checkSubstitution(S.mock, 0, 0, 0, pid(0, 5)), 'Board 1 already has a result. A host must delete the result first.');
  });
  test('mock round status: open while the season is upcoming, done when closed', () => {
    const S = buildState(rowsFor());
    assert.equal(roundStatus(S.mock, 0), 'active');
    assert.equal(roundStatus(S, 0), 'upcoming');
    S.mock.rounds[0].closed = true;
    assert.equal(roundStatus(S.mock, 0), 'done');
  });
  test('mockPairs pairs every team once', () => {
    const p = mockPairs(8);
    assert.equal(p.length, 4);
    assert.equal(new Set(p.flatMap(x => [x.h, x.a])).size, 8);
  });
});
test('mock table with live = true counts board points of a match in play', () => {
  const S = mkS({ n: 4 });
  S.results = { '0|0': ['H', '', '', ''] };
  assert.equal(standings(S).find(x => x.i === S.fixtures[0][0].h).BP, 0);
  const row = standings(S, true).find(x => x.i === S.fixtures[0][0].h);
  assert.equal(row.BP, 4);
  assert.equal(row.W, 0);
});

// Roster roles, emails and clear errors (13 Dec 2026).
describe('roster roles and checks', () => {
  const POTS = ['A', 'A', 'B', 'C', 'C', 'D'];
  const text = (n = 8, edit) => {
    const out = ['team,player,lichess,pot,email,role'];
    for (let t = 0; t < n; t++) for (let k = 0; k < 6; k++) {
      const row = [`Team${t}`, `Name ${t} ${k}`, `user_${t}_${k}`, POTS[k], `u${t}${k}@x.org`, k === 0 ? 'c' : k === 1 ? 'vc' : ''];
      if (edit) edit(row, t, k);
      out.push(row.join(','));
    }
    return out.join('\n');
  };
  test('c, vc and host roles', () => {
    const r = parseRoster(text(8, (row, t, k) => { if (t === 0 && k === 2) row[5] = 'host'; if (t === 1 && k === 0) row[5] = 'c + host'; }), { nTeams: 8, requireEmail: true });
    assert.equal(r.error, null);
    assert.deepEqual([r.rows[0].captain, r.rows[1].vice, r.rows[2].host], [true, true, true]);
    assert.deepEqual([r.rows[6].captain, r.rows[6].host, r.rows[6].vice], [true, true, false]);
    assert.equal(r.rows[0].line, 2);
  });
  test('10 teams pasted into an 8-team season: error with the arithmetic', () => {
    const r = parseRoster(text(10), { nTeams: 8, teamSize: 6 });
    assert.match(r.error, /This season has 8 teams, but the roster has 10\. The season expects 8 teams × 6 players = 48 players; the roster has 60 players in 10 teams\./);
    assert.deepEqual(r.summary, { teams: 10, players: 60, nTeams: 8, teamSize: 6 });
  });
  test('missing email blocks when required, with the line and name', () => {
    const r = parseRoster(text(8, (row, t, k) => { if (t === 0 && k === 3) row[4] = ''; }), { requireEmail: true });
    assert.match(r.error, /Line 5 \(Name 0 3\): no email/);
    assert.equal(parseRoster(text(8, (row, t, k) => { if (t === 0 && k === 3) row[4] = ''; })).error, null);
  });
  test('repeated email, bad email, two vice-captains, captain+vice on one row, unknown role', () => {
    const r = parseRoster(text(8, (row, t, k) => {
      if (t === 1 && k === 4) row[4] = 'U00@x.org';
      if (t === 2 && k === 3) row[4] = 'not-an-email';
      if (t === 3 && k === 5) row[5] = 'vc';
      if (t === 4 && k === 0) row[5] = 'c vc';
    }));
    assert.equal(r.problems.length, 5, r.problems.join('\n'));
    assert.match(r.problems.join('\n'), /Line 2 and Line 12: the email u00@x\.org is used twice/);
    assert.match(r.problems.join('\n'), /not an email address/);
    assert.match(r.problems.join('\n'), /Team3 has more than one vice-captain/);
    assert.match(r.problems.join('\n'), /captain and vice-captain\. Pick one/);
    assert.match(parseRoster(text(8, (row, t, k) => { if (t === 0 && k === 5) row[5] = 'boss'; })).error, /Line 7: unknown role "boss"/);
  });
  test('host without email', () => {
    assert.match(parseRoster(text(8, (row, t, k) => { if (t === 0 && k === 5) { row[5] = 'host'; row[4] = ''; } })).error, /marked as host but has no email/);
  });
  test('every wrong team is listed, with its count', () => {
    const r = parseRoster(text(8, (row, t, k) => { if ((t === 2 || t === 5) && k === 0) row[3] = 'C'; }));
    assert.equal(r.problems.filter(x => /needs exactly 6/.test(x)).length, 2);
    assert.match(r.error, /Team2 needs exactly 6 players: 3 A\/B and 3 C\/D\. It has 6: 2 A\/B and 4 C\/D\./);
  });
});

describe('safeGameUrl', () => {
  test('keeps a lichess game link', () => assert.equal(safeGameUrl(' https://lichess.org/AbCd1234 '), 'https://lichess.org/AbCd1234'));
  test('drops other schemes and hosts', () => {
    for (const u of ['javascript:alert(1)', 'http://lichess.org/x', 'https://lichess.org.evil.com/x', 'https://evil.com/https://lichess.org/', '', null, undefined])
      assert.equal(safeGameUrl(u), '');
  });
});
