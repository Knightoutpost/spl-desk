// Pure rule tests: playoff formats, forfeit, 6-board colours, cross-group substitution text.
import * as R from '../js/rules.js';
let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };

ok('page (IPL style), 4 teams: 4 matches', R.playoffPlan('page', 4).map(m => m.key).join() === 'Q,E,R,F');
ok('step ladder, 4 teams: 3 matches, top seed waits in the final', R.playoffPlan('stepladder', 4).length === 3 && R.playoffPlan('stepladder', 4)[2].h.seed === 1);
ok('step ladder starts with 3rd v 4th', JSON.stringify(R.playoffPlan('stepladder', 4)[0]) .includes('"seed":3') && R.playoffPlan('stepladder', 4)[0].a.seed === 4);
ok('knockout, 4 teams: 2 semi-finals and the final', R.playoffPlan('knockout', 4).map(m => m.name).join() === 'Semi-final 1,Semi-final 2,Final');
ok('knockout, 8 teams: 7 matches in 3 stages', R.playoffPlan('knockout', 8).length === 7 && R.playoffPlan('knockout', 8).at(-1).stage === 2);
ok('knockout, 6 teams is not offered', !R.playoffPlan('knockout', 6).length && !R.playoffSizes('knockout').includes(6));
ok('none: no matches', !R.playoffPlan('none', 4).length);

ok('colour 1, 6 boards: home White on 1, 4, 6', [0, 1, 2, 3, 4, 5].map(b => R.homeWhite({ col: 1 }, b)).join() === 'true,false,false,true,false,true');
ok('colour 2, 6 boards: the reverse', [0, 1, 2, 3, 4, 5].map(b => R.homeWhite({ col: 2 }, b)).join() === 'false,true,true,false,true,false');
ok('league colours unchanged on boards 1-4', [0, 1, 2, 3].map(b => R.homeWhite({ col: 1 }, b)).join() === 'true,false,false,true');

// Playoff forfeit: confirmed by a host (fixture.ff), not automatic. League forfeits are automatic (rules tests).
const day = d => new Date(Date.now() + d * 864e5).toISOString().slice(0, 10);
const S = { isMock: false, isPlayoff: true, season: { status: 'active', bp: [4, 3.5, 3, 2.5] }, rounds: [{ day1: day(0), day2: day(1), closed: true }],
  fixtures: [[{ h: 0, a: 1, ff: null }]], lineups: { '1|0': { b: ['x', 'y', 'z', 'w'] } }, submitted: new Set(['1|0']), results: {} };
ok('closed round, one lineup missing: not scored until a host confirms', !R.matchScore(S, 0, 0).done && R.forfeitDue(S, 0, 0) === 'h');
S.fixtures[0][0].ff = 'h';
const s = R.matchScore(S, 0, 0);
ok('confirmed forfeit: the opponent wins all 4 boards (13)', s.done && s.h === 0 && s.a === 13 && s.forfeit === 'h');
ok('no forfeit offered once confirmed', R.forfeitDue(S, 0, 0) === null);
S.fixtures[0][0].ff = 'both';
ok('double forfeit: 0-0, done', R.matchScore(S, 0, 0).done && R.matchScore(S, 0, 0).h === 0);
ok('mock rounds have no forfeit', R.forfeitDue({ ...S, isMock: true }, 0, 0) === null);
S.rounds[0].day1 = day(3); S.fixtures[0][0].ff = null;
ok('no forfeit before the deadline', R.forfeitDue(S, 0, 0) === null);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
