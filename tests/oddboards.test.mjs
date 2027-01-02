// Season rules of 12 Dec 2026: odd number of teams (byes), 4-player teams, league boards (4, or players - 2), split h = boards / 2,
// default board points. Pure rules (js/rules.js), the database (PGlite) and the browser-only demo store must agree.
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
import * as R from '../js/rules.js';
import { buildState, demoStore } from '../js/data.js';
globalThis.crypto ??= (await import('node:crypto')).webcrypto;

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };

// ---------------------------------------------------------------- pure rules: odd round robin
for (const n of [5, 7, 9]) {
  const rr = R.roundRobin(n);
  ok(`odd ${n} teams: ${n} rounds of ${(n - 1) / 2} matches`, rr.length === n && rr.every(m => m.length === (n - 1) / 2));
  const pairs = new Set(rr.flatMap(m => m.map(x => [Math.min(x.h, x.a), Math.max(x.h, x.a)].join('-'))));
  ok(`odd ${n} teams: every pair meets once`, pairs.size === n * (n - 1) / 2 && rr.flat().length === n * (n - 1) / 2);
  const rests = rr.map((m, r) => R.resting({ teams: [...Array(n).keys()], fixtures: rr }, r));
  ok(`odd ${n} teams: one team rests in each round, each team rests once`, rests.every(x => x.length === 1) && new Set(rests.flat()).size === n);
  ok(`odd ${n} teams: nobody plays twice in a round`, rr.every(m => new Set(m.flatMap(x => [x.h, x.a])).size === m.length * 2));
}
{
  const rr = R.roundRobin(7, 2);
  ok('odd 7 teams, 2 legs: 14 rounds', rr.length === 14 && R.leagueRounds(7, 2) === 14 && R.roundsPerLeg(7) === 7);
  ok('odd 7 teams, 2 legs: leg 2 repeats leg 1 with home and away swapped', rr.slice(0, 7).every((m, r) => m.every((x, i) => rr[r + 7][i].h === x.a && rr[r + 7][i].a === x.h)));
  const seen = new Map();
  rr.forEach(m => m.forEach(x => seen.set(x.h + '>' + x.a, (seen.get(x.h + '>' + x.a) || 0) + 1)));
  ok('odd 7 teams, 2 legs: every ordered pair meets once (42 home games)', seen.size === 42 && [...seen.values()].every(v => v === 1));
  ok('league matches per team stay legs x (n - 1)', R.leagueMatches(7, 2) === 12 && R.leagueMatches(5, 1) === 4);
  ok('even teams are unchanged: 8 teams = 7 rounds of 4', R.roundRobin(8).length === 7 && R.leagueRounds(8, 1) === 7 && R.roundRobin(8).every(m => m.length === 4));
}
ok('board minimum limit with an odd number of teams: floor(legs x (n - 1) / players)', R.boardMinLimit(7, 6, 2) === 2 && R.boardMinLimit(5, 4, 1) === 1 && R.boardMinLimit(5, 6, 1) === 0);
{
  const c = R.mockPairs(7, () => 0.3);
  ok('mock pairing with 7 teams: 3 matches, one team rests', c.length === 3 && new Set(c.flatMap(x => [x.h, x.a])).size === 6);
  ok('mock pairing with 8 teams: 4 matches, nobody rests', R.mockPairs(8).length === 4);
}
{
  const rows = (n, size) => [...Array(n).keys()].flatMap(t => [...Array(size).keys()].map(k => ({ team: 'T' + t, name: `P${t}_${k}`, lichess: `u${t}_${k}`, pot: k < size / 2 ? 'A' : 'C', captain: k === 0 })));
  ok('roster check: 5 teams pass', R.validateRoster(rows(5, 6)) === null);
  ok('roster check: 3 teams fail', /at least 4 teams/.test(R.validateRoster(rows(3, 6))));
  ok('roster check: 7 teams of 4 pass with team size 4 and n_teams 7', R.validateRoster(rows(7, 4), { teamSize: 4, nTeams: 7 }) === null);
  ok('roster check: 4-player team needs 2 A/B and 2 C/D', /needs exactly 4 players: 2 A\/B and 2 C\/D/.test(R.validateRoster(rows(5, 6), { teamSize: 4 })));
}

// ---------------------------------------------------------------- pure rules: default points, league boards, colours
ok('default league points: 4 boards = 4, 3.5, 3, 2.5', R.defaultLeaguePoints(4).join() === '4,3.5,3,2.5');
ok('default league points: 6 boards = 6 .. 4, 4 (balanced)', R.defaultLeaguePoints(6).join() === '6,5.5,5,4.5,4,4');
ok('default league points: 8 boards = 8 .. 4.5', R.defaultLeaguePoints(8).join() === '8,7.5,7,6.5,6,5.5,5,4.5');
ok('default playoff points: 4 players', R.defaultPlayoffPoints(4).join() === '4,3.5,3,2.5');
ok('default playoff points: 6 players = 6 .. 4, 4', R.defaultPlayoffPoints(6).join() === '6,5.5,5,4.5,4,4');
ok('default playoff points: 8 players = 8 .. 4.5', R.defaultPlayoffPoints(8).join() === '8,7.5,7,6.5,6,5.5,5,4.5');
ok('default playoff points: 10 players start at 10 (last +0.5)', R.defaultPlayoffPoints(10).join() === '10,9.5,9,8.5,8,7.5,7,6.5,6,6');
ok('league board options: all even counts 4..teamSize', R.leagueBoardOptions(4).join() === '4' && R.leagueBoardOptions(6).join() === '4,6' && R.leagueBoardOptions(8).join() === '4,6,8'
  && R.leagueBoardOptions(10).join() === '4,6,8,10' && R.leagueBoardOptions(12).join() === '4,6,8,10,12');
ok('colour 1, 6 league boards: home White on 1, 4 and 6 (playoff pattern)', [0, 1, 2, 3, 4, 5].map(b => R.homeWhite({ col: 1 }, b)).join() === 'true,false,false,true,false,true');
ok('colour 2, 6 league boards: the reverse', [0, 1, 2, 3, 4, 5].map(b => R.homeWhite({ col: 2 }, b)).join() === 'false,true,true,false,true,false');
ok('colour 1, 4 boards: unchanged', [0, 1, 2, 3].map(b => R.homeWhite({ col: 1 }, b)).join() === 'true,false,false,true');

// ---------------------------------------------------------------- pure rules: states
// nTeams teams of `size` players, pots: first half A/B, second half C/D. league boards B, boards points default.
const mkS = ({ nTeams = 5, size = 6, legs = 1, B = 4, jokers = 1, cdSwaps = 1 } = {}) => {
  const teams = [...Array(nTeams).keys()].map(t => ({ id: 't' + t, name: 'T' + t, captainId: null,
    players: [...Array(size).keys()].map(k => ({ id: `p${t}_${k}`, name: `P${t}_${k}`, pot: k < size / 2 ? 'AB'[k % 2] : 'CD'[k % 2], left: null, joined: null })) }));
  const pm = {}; teams.forEach((T, t) => T.players.forEach(p => (pm[p.id] = { ...p, t })));
  const fixtures = R.roundRobin(nTeams, legs).map((m, r) => m.map((x, i) => ({ id: `${r}-${i}`, h: x.h, a: x.a, col: 1, ff: null })));
  return { isMock: false, isPlayoff: false, teams, pm, fixtures, lineups: {}, submitted: new Set(), late: new Set(), results: {}, rounds: [], bonus: {}, replacements: [],
    season: { status: 'active', cfg: { jokers, cdSwaps, subs: 2 }, latePenalty: 1, boardMin: 0, bp: R.defaultLeaguePoints(B), bonusPlaces: [], teamSize: size, legs, nTeams, leagueBoards: B } };
};
// A lineup of team t with ab players from A/B and B - ab from C/D (the first ones of each group).
const lu = (S, t, ab) => { const B = R.leagueBoards(S), T = S.teams[t].players, AB = T.filter(p => p.pot === 'A' || p.pot === 'B'), CD = T.filter(p => p.pot === 'C' || p.pot === 'D');
  return { b: [...AB.slice(0, ab), ...CD.slice(0, B - ab)].map(p => p.id), subs: [] }; };

// bye in the Joker / 3 C/D sequence (5 teams, 1 leg: 4 matches, 5 rounds)
{
  const S = mkS();
  const rest = t => S.fixtures.findIndex((_, r) => R.resting(S, r).includes(t));
  const t = [0, 1, 2, 3, 4].find(x => rest(x) >= 1 && rest(x) <= 3), rr = rest(t);
  ok(`bye: team ${t} rests in round ${rr + 1} and has no fixture there`, R.fixIdx(S, t, rr) === -1);
  S.lineups[t + '|' + (rr - 1)] = lu(S, t, 3);
  const w1 = R.walk(S, t);
  ok('bye: a Joker before the bye is accepted (it is not the last match)', w1.kinds[rr - 1] === 'joker' && !w1.errs.some(Boolean));
  ok('bye: the bye round counts as no lineup and the 1+3 stays owed', w1.forced === true && w1.kinds[rr] === null);
  S.lineups[t + '|' + (rr + 1)] = lu(S, t, 2);
  ok('bye: after the bye the normal 2+2 lineup is refused (the Joker is still owed)', /Joker was used in the previous match.*1 A\/B \+ 3 C\/D/.test(R.walk(S, t).errs[rr + 1] || ''));
  S.lineups[t + '|' + (rr + 1)] = lu(S, t, 1);
  const w2 = R.walk(S, t);
  ok('bye: after the bye the 1+3 lineup pays the Joker', w2.kinds[rr + 1] === 'comp' && !w2.errs.some(Boolean) && w2.forced === false);
  // The Joker in the team's last match is refused, in the message of an odd league.
  const S2 = mkS(), last = [...S2.fixtures.keys()].filter(r => R.fixIdx(S2, 0, r) >= 0).pop();
  S2.lineups['0|' + last] = lu(S2, 0, 3);
  ok('bye: a Joker in the last of the 4 matches is refused (match 3 of 4)', /by match 3 of 4/.test(R.walk(S2, 0).errs[last] || ''), R.walk(S2, 0).errs[last]);
  const S3 = mkS(), third = [...S3.fixtures.keys()].filter(r => R.fixIdx(S3, 0, r) >= 0)[2];
  S3.lineups['0|' + third] = lu(S3, 0, 3);
  ok('bye: a Joker in the 3rd of 4 matches (second-last) is accepted', !R.walk(S3, 0).errs[third]);
  const S4 = mkS();   // 3 C/D option: a bye between cdfirst and reward changes nothing
  S4.lineups['0|0'] = lu(S4, 0, 1);
  S4.lineups['0|4'] = lu(S4, 0, 3);
  const w4 = R.walk(S4, 0);
  ok('bye: 3 C/D option, then a later strong lineup is the earned reward', w4.kinds[0] === 'cdfirst' && w4.kinds[4] === 'reward' && !w4.errs.some(Boolean));
}
// A bye scores nothing
{
  const S = mkS();
  S.fixtures.forEach((m, r) => m.forEach((f, i) => { S.lineups[f.h + '|' + r] = lu(S, f.h, 2); S.lineups[f.a + '|' + r] = lu(S, f.a, 2); S.submitted.add(f.h + '|' + r); S.submitted.add(f.a + '|' + r); S.results[r + '|' + i] = ['H', 'H', 'H', 'H']; }));
  const st = R.standings(S);
  ok('standings with byes: each team played 4 matches (a rest is not a match)', st.every(x => x.P === 4), JSON.stringify(st.map(x => x.P)));
  ok('standings with byes: wins + losses = matches, board points only from played matches', st.every(x => x.W + x.D + x.L === 4) && st.reduce((a, x) => a + x.BP, 0) === 10 * 13);
  ok('coverage with byes: all 4 matches counted, none left (5 rounds)', R.coverage(S, 0).R === 0);
}

// 4-player season: no Joker, no 3 C/D option, no substitution
{
  const S = mkS({ nTeams: 4, size: 4 });
  S.lineups['0|0'] = lu(S, 0, 2);
  ok('4 players: the lineup of all 4 players is valid (2 A/B + 2 C/D)', R.validateLineup(S, 0, 0, S.lineups['0|0'].b).ok && R.walk(S, 0).kinds[0] === 'normal');
  const three = [...S.teams[0].players.filter(p => p.pot === 'A' || p.pot === 'B').map(p => p.id), S.teams[1].players[0].id, S.teams[0].players[3].id];
  S.pm[S.teams[1].players[0].id].t = 0;
  S.lineups['0|1'] = { b: three.slice(0, 4), subs: [] };
  const w = R.walk(S, 0);
  ok('4 players: 3 A/B in a lineup is refused (no Joker)', w.kinds[1] === 'bad' && /4-player team fields all 4 players/.test(w.errs[1] || ''), JSON.stringify(w.errs));
  S.pm[S.teams[1].players[0].id].t = 1;
  const sub = R.checkSubstitution(S, 0, 0, 0, S.teams[0].players[1].id);
  ok('4 players: a substitution is refused', /Substitutions are not used in 4-player seasons/.test(sub || ''), String(sub));
  ok('4 players: jokersOff is true; false for 6 players', R.jokersOff(S) && !R.jokersOff(mkS()));
  const rep = { ...S, lineups: { '0|0': lu(S, 0, 2) }, replacements: [{ t: 0, out: 'p0_0', in: 'x', reason: 'withdrew', from: 1 }] };
  ok('4 players: the coverage calculation works with 4 boards and replacements', R.coverage(rep, 0).c['p0_0'].length === 4);
}

// 6-board league (8 players per team): split h = 3
{
  const S = mkS({ nTeams: 4, size: 8, B: 6 });
  ok('6 boards: half = 3, 6 board points', R.leagueBoards(S) === 6 && R.halfBoards(S) === 3 && S.season.bp.join() === '6,5.5,5,4.5,4,4');
  ok('6 boards: a lineup with 4 players is refused', !R.validateLineup(S, 0, 0, lu(S, 0, 2).b.slice(0, 4)).ok && /all 6 boards/.test(R.validateLineup(S, 0, 0, lu(S, 0, 2).b.slice(0, 4)).e[0]));
  const v = R.validateLineup(S, 0, 0, lu(S, 0, 3).b);
  ok('6 boards: normal = 3 A/B + 3 C/D', v.ok && v.kind === 'normal' && /3 A\/B \+ 3 C\/D/.test(v.n[0]));
  const vj = R.validateLineup(S, 0, 0, lu(S, 0, 4).b);
  ok('6 boards: Joker = 4 A/B + 2 C/D, next match 2 A/B + 4 C/D', vj.ok && vj.kind === 'joker' && /2 A\/B \+ 4 C\/D/.test(vj.n[0]), JSON.stringify(vj));
  ok('6 boards: 2 A/B + 4 C/D in a first match is the 3 C/D option', R.validateLineup(S, 0, 0, lu(S, 0, 2).b).kind === 'cdfirst');
  { const S10 = mkS({ nTeams: 4, size: 12, B: 10 });   // h = 5: 3 A/B + 7 C/D and 7 A/B + 3 C/D break the rules
  ok('10 boards: 3 A/B + 7 C/D and 7 A/B + 3 C/D are refused, 5+5 is normal', [3, 7].every(n => !R.validateLineup(S10, 0, 0, lu(S10, 0, n).b).ok) && R.validateLineup(S10, 0, 0, lu(S10, 0, 5).b).kind === 'normal'
    && R.validateLineup(S10, 0, 0, lu(S10, 0, 6).b).kind === 'joker' && R.validateLineup(S10, 0, 0, lu(S10, 0, 4).b).kind === 'cdfirst'); }
  S.lineups['0|0'] = lu(S, 0, 4);
  S.lineups['0|1'] = lu(S, 0, 3);
  ok('6 boards: after the Joker a 3+3 lineup is refused', /must be 2 A\/B \+ 4 C\/D/.test(R.walk(S, 0).errs[1] || ''));
  S.lineups['0|1'] = lu(S, 0, 2);
  const w = R.walk(S, 0);
  ok('6 boards: after the Joker 2+4 is the compensation', w.kinds.slice(0, 2).join() === 'joker,comp' && !w.errs.some(Boolean));
  const S2 = mkS({ nTeams: 4, size: 8, B: 6 });
  S2.lineups['0|0'] = lu(S2, 0, 2); S2.lineups['0|1'] = lu(S2, 0, 4); S2.lineups['0|2'] = lu(S2, 0, 4);
  const w2 = R.walk(S2, 0);
  ok('6 boards: 3 C/D option (2+4) earns one 4+2 lineup (reward); a second 4+2 needs the Joker, which is too late', w2.kinds.join() === 'cdfirst,reward,joker' && /by round 2/.test(w2.errs[2] || ''), JSON.stringify(w2));
  // Cross-group substitution
  const S3 = mkS({ nTeams: 4, size: 8, B: 6 }), T = S3.teams[0].players;
  S3.lineups['0|0'] = lu(S3, 0, 3);
  const ab = T.filter(p => p.pot === 'A' || p.pot === 'B'), cd = T.filter(p => p.pot === 'C' || p.pot === 'D');
  ok('6 boards: substitution within the group is allowed', R.checkSubstitution(S3, 0, 0, 0, ab[3].id) === null);
  const crossUp = R.checkSubstitution(S3, 0, 0, 5, ab[3].id);   // C/D out, A/B in: 4 A/B + 2 C/D = Joker
  ok('6 boards: cross-group substitution that makes 4 A/B + 2 C/D (Joker) is allowed', crossUp === null, String(crossUp));
  const crossDown = R.checkSubstitution(S3, 0, 0, 0, cd[3].id);   // A/B out, C/D in: 2 A/B + 4 C/D
  ok('6 boards: cross-group substitution that makes 2 A/B + 4 C/D is refused', /same pool group.*earned 4 A\/B option/.test(crossDown || ''), String(crossDown));
  S3.lineups['0|0'] = lu(S3, 0, 2);   // cdfirst earned a 4+2 lineup, so a cross-group sub that makes 4+2 in a later match is allowed
  S3.lineups['0|1'] = lu(S3, 0, 3);
  ok('6 boards: with an earned lineup (reward) the cross-group substitution is allowed', R.checkSubstitution(S3, 0, 1, 5, ab[3].id) === null);
  ok('6 boards: substitution board 7 refused', /Pick a board/.test(R.checkSubstitution(S3, 0, 0, 6, ab[3].id) || ''));
  // Points
  const S4 = mkS({ nTeams: 4, size: 8, B: 6 });
  const f = S4.fixtures[0][0];
  S4.lineups[f.h + '|0'] = lu(S4, f.h, 3); S4.lineups[f.a + '|0'] = lu(S4, f.a, 3);
  S4.submitted = new Set([f.h + '|0', f.a + '|0']);
  S4.results['0|0'] = ['H', 'H', 'H', 'H', 'H', 'H'];
  const sc = R.matchScore(S4, 0, 0);
  ok('6 boards: all six won = 29 - 0', sc.h === 29 && sc.a === 0 && sc.done, JSON.stringify(sc));
  S4.results['0|0'] = ['D', 'D', 'D', 'D', 'D', 'D'];
  ok('6 boards: all drawn = 14.5 - 14.5 (half of each board)', R.matchScore(S4, 0, 0).h === 14.5 && R.matchScore(S4, 0, 0).a === 14.5);
  S4.results['0|0'] = ['H', 'H', 'H', 'H', 'H'];
  ok('6 boards: 5 of 6 results is not done', !R.matchScore(S4, 0, 0).done && R.matchScore(S4, 0, 0).h === 25);
  S4.fixtures[0][0].ff = 'a';
  ok('6 boards: a forfeit gives the opponent 29', R.matchScore(S4, 0, 0).h === 29 && R.matchScore(S4, 0, 0).a === 0);
  S4.fixtures[0][0].ff = 'h';
  ok('6 boards: a forfeit by the home team gives the away team 29', R.matchScore(S4, 0, 0).a === 29);
  const cv = R.coverage(S4, f.h);
  ok('6 boards: coverage has 6 board columns', Object.values(cv.c)[0].length === 6 && Object.values(cv.need)[0].length === 6);
  // mock round: 1 to 6 players
  const M = { ...S4, isMock: true };
  ok('6 boards: a mock lineup of 1 to 6 players is valid, 7 is impossible', R.validateLineup(M, f.h, 0, [S4.teams[f.h].players[0].id, null, null, null, null, null]).ok && /1 of 6|6 boards/.test(R.validateLineup(M, f.h, 0, [S4.teams[f.h].players[0].id, null, null, null, null, null]).n[0] || ''));
}
// buildState reads league_boards
{
  const base = { id: 'x', name: 'S', slug: 's', status: 'setup', jokers: 1, cd_swaps: 1, subs: 2, board_points: [4, 3.5, 3, 2.5], bonus_places: [4, 4], playoff_format: 'none' };
  const mk = s => buildState({ season: { ...base, ...s }, teams: [], players: [], fixtures: [], rounds: [], submitted: [], lineups: [], substitutions: [], results: [], slots: [], bonus: [], tiebreaks: [], destiny: [], replacements: [] }).season;
  ok('buildState: an old season row has 4 league boards', mk({}).leagueBoards === 4);
  ok('buildState: league_boards 6 is read', mk({ team_size: 8, league_boards: 6, board_points: R.defaultLeaguePoints(6) }).leagueBoards === 6);
}

// ---------------------------------------------------------------- the demo store mirrors the database
const demoRoster = (n, size, tag = 'd') => [...Array(n).keys()].flatMap(t => [...Array(size).keys()].map(k => ({ team: 'Team ' + String(t + 1).padStart(2, '0'), name: `${tag}${t + 1}_${k}`, lichess: `${tag}${t + 1}_${k}`,
  pot: k < size / 2 ? 'AB'[k % 2] : 'CD'[k % 2], email: k === 0 ? `${tag}${t + 1}@x.com` : '', captain: k === 0, telegram: '' })));
{
  const store = demoStore(), msg = async f => { try { await f(); return null; } catch (e) { return e.message; } };
  const mkFix = (season_id, teams, legs) => {
    const rr = R.roundRobin(teams.length, legs);
    return [rr.flatMap((m, r) => m.map((x, i) => ({ season_id, round: r, slot: i, home_team: teams[x.h].id, away_team: teams[x.a].id, colour: 1 }))),
      rr.map((_, r) => ({ season_id, round: r, day1: '2030-01-01', day2: '2030-01-02' }))];
  };
  // settings
  const s0 = await store.createSeason({ name: 'O0', slug: 'o0', n_teams: 5 });
  ok('demo: 5 teams accepted; default 4 league boards, board points 4 .. 2.5', s0.n_teams === 5 && s0.league_boards === 4 && s0.board_points.join() === '4,3.5,3,2.5');
  ok('demo: 4 players accepted, gets 4 default playoff points', (await store.createSeason({ name: 'O4', slug: 'o4', team_size: 4, n_teams: 4 })).playoff_board_points.join() === '4,3.5,3,2.5');
  const s6 = await store.createSeason({ name: 'O6', slug: 'o6', team_size: 8, league_boards: 6, n_teams: 4 });
  ok('demo: 8 players, 6 league boards: board points 6 .. 4, 4, playoff points 8 .. 4.5', s6.board_points.join() === '6,5.5,5,4.5,4,4' && s6.playoff_board_points.join() === '8,7.5,7,6.5,6,5.5,5,4.5');
  ok('demo: 6 league boards with 6 players accepted (equal W/B split)', (await msg(() => store.createSeason({ name: 'X', slug: 'x1', league_boards: 6 }))) === null);
  ok('demo: 8 league boards with 8 players accepted', (await msg(() => store.createSeason({ name: 'X', slug: 'x2', team_size: 8, league_boards: 8 }))) === null);
  ok('demo: 5 league board points with 4 league boards refused', /league needs 4 board points/.test(await msg(() => store.createSeason({ name: 'X', slug: 'x3', board_points: [4, 3, 2, 1, 0.5] }))));
  ok('demo: team size 2 and 14 refused', /even, from 4 to 12/.test(await msg(() => store.createSeason({ name: 'X', slug: 'x4', team_size: 2 }))) && /even, from 4 to 12/.test(await msg(() => store.createSeason({ name: 'X', slug: 'x5', team_size: 14 }))));
  // defaults reset on Setup change
  await store.updateSeason(s6.id, { league_boards: 4 });
  ok('demo: league boards 6 -> 4 in setup resets the league board points', (await store.listSeasons()).find(x => x.id === s6.id).board_points.join() === '4,3.5,3,2.5');
  await store.updateSeason(s6.id, { league_boards: 6 });
  ok('demo: league boards 4 -> 6 in setup sets 6 .. 4, 4', (await store.listSeasons()).find(x => x.id === s6.id).board_points.join() === '6,5.5,5,4.5,4,4');
  await store.updateSeason(s6.id, { team_size: 10 });
  { const x = (await store.listSeasons()).find(y => y.id === s6.id);
    ok('demo: team size 8 -> 10 keeps valid 6 league boards and updates playoff points', x.league_boards === 6 && x.board_points.join() === '6,5.5,5,4.5,4,4' && x.playoff_board_points.join() === '10,9.5,9,8.5,8,7.5,7,6.5,6,6'); }
  await store.updateSeason(s6.id, { league_boards: 8 });
  ok('demo: 10 players, 8 league boards: points 8 .. 4.5', (await store.listSeasons()).find(x => x.id === s6.id).board_points.join() === '8,7.5,7,6.5,6,5.5,5,4.5');
  await store.updateSeason(s6.id, { team_size: 4, league_boards: 4 });
  ok('demo: team size 8 -> 4 gives 4 playoff points', (await store.listSeasons()).find(x => x.id === s6.id).playoff_board_points.join() === '4,3.5,3,2.5');
  await store.updateSeason(s6.id, { team_size: 8, league_boards: 6 });

  // odd season: 5 teams of 6, bye, Joker sequence as a captain
  const a = await store.createSeason({ name: 'DA', slug: 'da', n_teams: 5, board_min: 0 });
  ok('demo: roster with 4 teams refused (season has 5)', /This season has 5 teams, but the roster has 4/.test(await msg(() => store.importRoster(a.id, demoRoster(4, 6)))));
  await store.importRoster(a.id, demoRoster(5, 6));
  let st = await store.loadSeason(a.id);
  let [rows, rounds] = mkFix(a.id, st.teams, 1);
  await store.createFixtures(rows, rounds);
  ok('demo: odd fixtures: 5 rounds of 2 matches', (await store.loadSeason(a.id)).fixtures.length === 5 && (await store.loadSeason(a.id)).fixtures.every(m => m.length === 2));
  await store.startSeason(a.id);
  st = await store.loadSeason(a.id);
  const pid = li => store.people().find(p => p.lichess === li).id;
  const restRound = t => st.fixtures.findIndex((_, r) => R.resting(st, r).includes(t));
  const tt = [0, 1, 2, 3, 4].find(x => restRound(x) >= 1 && restRound(x) <= 3), rr = restRound(tt), tn = st.teams[tt].name, ti = +tn.slice(-2);
  const pl = k => pid(`d${ti}_${k}`);
  const fxOf = (r, t) => st.fixtures[r][R.fixIdx(st, t, r)];
  store.setActAs(pid(`d${ti}_0`));   // the captain of this team
  const J = [pl(0), pl(1), pl(2), pl(3)], N2 = [pl(0), pl(3), pl(1), pl(4)], W = [pl(0), pl(3), pl(4), pl(5)];
  ok('demo: Joker (3 A/B + 1 C/D) before the bye is accepted', (await msg(() => store.submitLineup(fxOf(rr - 1, tt).id, st.teams[tt].id, J))) === null);
  ok('demo: after the bye the 2+2 lineup is refused (Joker owed)', /Joker was used in the previous match/.test(await msg(() => store.submitLineup(fxOf(rr + 1, tt).id, st.teams[tt].id, N2)) || ''));
  ok('demo: after the bye the 1+3 lineup is accepted', (await msg(() => store.submitLineup(fxOf(rr + 1, tt).id, st.teams[tt].id, W))) === null);
  store.setActAs('admin');

  // 4-player season: no substitution, no Joker
  const b = await store.createSeason({ name: 'DB4', slug: 'db4', n_teams: 4, team_size: 4, board_min: 0 });
  await store.importRoster(b.id, demoRoster(4, 4, 'e'));
  st = await store.loadSeason(b.id);
  [rows, rounds] = mkFix(b.id, st.teams, 1);
  await store.createFixtures(rows, rounds);
  await store.startSeason(b.id);
  st = await store.loadSeason(b.id);
  const f4 = st.fixtures[0][0], t4 = st.teams[f4.h];
  await store.submitLineup(f4.id, t4.id, t4.players.map(p => p.id));
  ok('demo: 4-player substitution refused', /Substitutions are not used in 4-player seasons/.test(await msg(() => store.substitute(f4.id, t4.id, 0, t4.players[1].id)) || ''));
  ok('demo: 4-player replacement works', (await msg(() => store.replacePlayer(b.id, t4.players[3].id, 'withdrew', 1, { name: 'New Guy', lichess: 'newguy4' }))) === null);

  // 6-board season: lineups of 6, cross-group substitution, results on board 6, lock
  const c = await store.createSeason({ name: 'DC', slug: 'dc', n_teams: 4, team_size: 8, league_boards: 6, board_min: 0 });
  await store.importRoster(c.id, demoRoster(4, 8, 'f'));
  st = await store.loadSeason(c.id);
  [rows, rounds] = mkFix(c.id, st.teams, 1);
  rounds.forEach(x => { x.day1 = '2020-01-01'; x.day2 = '2020-01-02'; });
  await store.createFixtures(rows, rounds);
  await store.startSeason(c.id);
  st = await store.loadSeason(c.id);
  const fc = st.fixtures[0][0], th = st.teams[fc.h], ta = st.teams[fc.a];
  const ids = (T, ab) => { const A = T.players.filter(p => 'AB'.includes(p.pot)), D = T.players.filter(p => 'CD'.includes(p.pot)); return [...A.slice(0, ab), ...D.slice(0, 6 - ab)].map(p => p.id); };
  ok('demo: 6 boards: a lineup of 4 is refused', /Pick a player for all 6 boards/.test(await msg(() => store.submitLineup(fc.id, th.id, ids(th, 3).slice(0, 4))) || ''));
  await store.submitLineup(fc.id, th.id, ids(th, 3));
  await store.submitLineup(fc.id, ta.id, ids(ta, 3));
  const A8 = th.players.filter(p => 'AB'.includes(p.pot)), D8 = th.players.filter(p => 'CD'.includes(p.pot));
  ok('demo: 6 boards: cross-group substitution making 2 A/B + 4 C/D refused', /earned 4 A\/B option/.test(await msg(() => store.substitute(fc.id, th.id, 0, D8[3].id)) || ''));
  ok('demo: 6 boards: cross-group substitution making 4 A/B + 2 C/D allowed', (await msg(() => store.substitute(fc.id, th.id, 5, A8[3].id))) === null);
  ok('demo: 6 boards: substitution on board 7 refused', /Pick a board/.test(await msg(() => store.substitute(fc.id, th.id, 6, A8[2].id)) || ''));
  ok('demo: 6 boards: a result on board 6 is accepted, board 7 refused', (await msg(() => store.reportResult(fc.id, 5, 'H'))) === null && /Pick a board/.test(await msg(() => store.reportResult(fc.id, 6, 'H')) || ''));
  // Result lock (decided 2027-01-02): no substitution on a board with a result, not even by a host; allowed after the result is deleted.
  await store.reportResult(fc.id, 4, 'D');
  ok('demo: substitution on a board with a result refused (host)', /Board 5 already has a result\. A host must delete the result first\./.test(await msg(() => store.substitute(fc.id, th.id, 4, D8[3].id)) || ''));
  ok('demo: the host deletes the board result', (await msg(() => store.reportResult(fc.id, 4, ''))) === null);
  ok('demo: substitution allowed after the result is deleted', (await msg(() => store.substitute(fc.id, th.id, 4, D8[3].id))) === null);
  // The same lock for a host lineup correction.
  st = await store.loadSeason(c.id);
  const cb = st.lineups[fc.h + '|0'].b, swap = (x, i, j) => { const y = [...x]; [y[i], y[j]] = [y[j], y[i]]; return y; };
  await store.reportResult(fc.id, 3, 'D');
  ok('demo: host correction that changes a board with a result is refused', /Board 4 already has a result\. A host must delete the result first\./.test(await msg(() => store.submitLineup(fc.id, th.id, swap(cb, 2, 3))) || ''));
  ok('demo: host correction of free boards is allowed', (await msg(() => store.submitLineup(fc.id, th.id, swap(cb, 0, 1)))) === null);
  ok('demo: the same player on a board with a result is allowed', (await msg(() => store.submitLineup(fc.id, th.id, swap(cb, 0, 1)))) === null);
  await store.reportResult(fc.id, 3, '');
  ok('demo: host correction is allowed after the result is deleted', (await msg(() => store.submitLineup(fc.id, th.id, swap(cb, 2, 3)))) === null);
  ok('demo: league boards are fixed once the season starts', /fixed once the season starts/.test(await msg(() => store.updateSeason(c.id, { league_boards: 4 }))));
  ok('demo: unchanged league boards in the same patch are not a change', (await msg(() => store.updateSeason(c.id, { league_boards: 6, late_penalty: 2 }))) === null);
}

// ---------------------------------------------------------------- the database
const db = new PGlite();
const q = async (sql, p) => (await db.query(sql, p)).rows;
const su = async () => { await db.exec('reset role'); await db.exec("select set_config('request.jwt.claims','',false)"); };
const as = async email => { await db.exec('reset role'); await db.exec('set role authenticated'); await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ email })]); };
const err = async (sql, p) => { try { await db.query(sql, p); return null; } catch (e) { return e.message; } };
const expectErr = async (n, sql, p, re) => { const m = await err(sql, p); ok(n, m !== null && (!re || re.test(m)), 'got: ' + m); };
const expectOk = async (n, sql, p) => { const m = await err(sql, p); ok(n, m === null, 'got: ' + m); };

await db.exec(`
create role anon nologin; create role authenticated nologin;
grant usage on schema public to anon, authenticated;
alter default privileges in schema public grant select,insert,update,delete on tables to anon, authenticated;
alter default privileges in schema public grant usage,select on sequences to anon, authenticated;
create schema auth;
create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
grant usage on schema auth to anon, authenticated;
grant execute on function auth.jwt() to anon, authenticated;
`);
await db.exec(fs.readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8'));
// The migration alone is safe to run again on top of the schema (idempotent); then re-apply 024 which updates default_playoff_points.
{ let m = null; try { await db.exec(fs.readFileSync(new URL('../supabase/migrations/009_odd_teams_boards.sql', import.meta.url), 'utf8')); } catch (e) { m = e.message; } ok('migration 009 runs again without error', m === null, String(m)); }
await db.exec(fs.readFileSync(new URL('../supabase/migrations/024_playoff_colour_balance.sql', import.meta.url), 'utf8'));
await db.exec(fs.readFileSync(new URL('../supabase/migrations/027_season1_alignment.sql', import.meta.url), 'utf8'));
const ORG = 'org@x.com';
await db.exec(`insert into hosts (email, permanent) values ('${ORG}', true)`);
await as(ORG);

const dbRoster = (tag, nTeams, size) => {
  const rows = [];
  for (let t = 1; t <= nTeams; t++) for (let k = 0; k < size; k++)
    rows.push({ team: 'Team ' + String(t).padStart(2, '0'), name: `${tag}${t}_${k}`, lichess: `${tag}${t}_${k}`, pot: k < size / 2 ? 'AB'[k % 2] : 'CD'[k % 2], email: k === 0 ? `${tag}${t}@x.com` : '', captain: k === 0 });
  return rows;
};
const sid = async slug => (await q('select id from seasons where slug=$1', [slug]))[0].id;
const teamsOf = async id => q('select id, name from teams where season_id=$1 order by name', [id]);
const addFixtures = async (id, legs, dayOffset = 2) => {
  const teams = await teamsOf(id), rr = R.roundRobin(teams.length, legs);
  for (const [r, m] of rr.entries()) {
    await db.query('insert into rounds (season_id, round, day1, day2) values ($1,$2,current_date + $3::int,current_date + $4::int)', [id, r, dayOffset, dayOffset + 1]);
    for (const [i, f] of m.entries())
      await db.query('insert into fixtures (season_id, round, slot, home_team, away_team, colour) values ($1,$2,$3,$4,$5,$6)', [id, r, i, teams[f.h].id, teams[f.a].id, (r + i) % 2 ? 1 : 2]);
  }
  return teams;
};
const pidOf = async li => (await q('select id from people where lichess=$1', [li]))[0].id;

// ---- league_boards, n_teams, team_size: constraints and defaults
await db.exec("insert into seasons (name, slug) values ('Old','old')");
{
  const o = (await q("select league_boards, board_points from seasons where slug='old'"))[0];
  ok('db: a season without the new setting has 4 league boards and points 4 .. 2.5', o.league_boards === 4 && o.board_points.map(Number).join() === '4,3.5,3,2.5');
}
await expectOk('db: 5 teams accepted', "insert into seasons (name, slug, n_teams) values ('x','n5',5)");
await expectOk('db: 29 teams accepted', "insert into seasons (name, slug, n_teams) values ('x','n29',29)");
await expectErr('db: 3 teams refused', "insert into seasons (name, slug, n_teams) values ('x','n3',3)", [], /seasons_n_teams_check|check constraint/);
await expectErr('db: 31 teams refused', "insert into seasons (name, slug, n_teams) values ('x','n31',31)", [], /seasons_n_teams_check|check constraint/);
await expectOk('db: team size 4 accepted, gets 4 playoff points', "insert into seasons (name, slug, team_size) values ('x','t4',4)");
ok('db: ... default playoff points 4, 3.5, 3, 2.5', (await q("select playoff_board_points p from seasons where slug='t4'"))[0].p.map(Number).join() === '4,3.5,3,2.5');
await expectErr('db: team size 2 refused', "insert into seasons (name, slug, team_size) values ('x','t2',2)", [], /seasons_team_size_check|check constraint/);
await expectErr('db: team size 5 refused', "insert into seasons (name, slug, team_size) values ('x','t5',5)", [], /seasons_team_size_check|check constraint/);
await expectOk('db: 8 players with 6 league boards accepted', "insert into seasons (name, slug, team_size, league_boards) values ('x','lb6',8,6)");
ok('db: ... default league points 6 .. 4, 4 and playoff points 8 .. 4.5', (await q("select board_points b, playoff_board_points p from seasons where slug='lb6'"))[0].b.map(Number).join() === '6,5.5,5,4.5,4,4'
  && (await q("select playoff_board_points p from seasons where slug='lb6'"))[0].p.map(Number).join() === '8,7.5,7,6.5,6,5.5,5,4.5');
await expectOk('db: 10 players with 8 league boards accepted', "insert into seasons (name, slug, team_size, league_boards) values ('x','lb8',10,8)");
ok('db: ... default league points 8 .. 4.5', (await q("select board_points b from seasons where slug='lb8'"))[0].b.map(Number).join() === '8,7.5,7,6.5,6,5.5,5,4.5');
await expectOk('db: 12 players with 10 league boards accepted', "insert into seasons (name, slug, team_size, league_boards) values ('x','lb10',12,10)");
await expectOk('db: 6 league boards with 6 players accepted', "insert into seasons (name, slug, league_boards) values ('x','lb66',6)");
await expectErr('db: 6 league boards with 4 players refused', "insert into seasons (name, slug, team_size, league_boards) values ('x','e2',4,6)", [], /seasons_league_boards_check|check constraint/);
await expectOk('db: 8 league boards with 8 players accepted', "insert into seasons (name, slug, team_size, league_boards) values ('x','lb88',8,8)");
await expectErr('db: 5 league boards refused', "insert into seasons (name, slug, team_size, league_boards) values ('x','e4',8,5)", [], /seasons_league_boards_check|check constraint/);
await expectErr('db: board points must match the league boards', "insert into seasons (name, slug, team_size, league_boards, board_points) values ('x','e5',8,6,'{9,8,7,6}')", [], /seasons_league_boards_check|check constraint/);
await expectErr('db: 3 league board points with 4 league boards refused', "insert into seasons (name, slug, board_points) values ('x','e6','{4,3,2}')", [], /seasons_league_boards_check|check constraint/);
await expectErr('db: unsplittable explicit league points refused', "insert into seasons (name, slug, team_size, league_boards, board_points) values ('x','bad1',8,6,'{9,8,7,6,5,4}')", [], /No equal White\/Black split/);
await expectOk('db: splittable explicit points of the right length accepted', "insert into seasons (name, slug, team_size, league_boards, board_points) values ('x','ok1',8,6,'{9,8,7,6,5,5}')");

// ---- defaults reset on a setup change (db)
await expectOk('db: league boards 6 -> 4 in setup', "update seasons set league_boards=4 where slug='lb6'");
ok('db: ... league points reset to 4, 3.5, 3, 2.5', (await q("select board_points b from seasons where slug='lb6'"))[0].b.map(Number).join() === '4,3.5,3,2.5');
await db.query("update seasons set league_boards=6 where slug='lb6'");
ok('db: league boards 4 -> 6 sets 6 .. 4, 4', (await q("select board_points b from seasons where slug='lb6'"))[0].b.map(Number).join() === '6,5.5,5,4.5,4,4');
await expectOk('db: team size 8 -> 10 in setup keeps valid 6 league boards', "update seasons set team_size=10 where slug='lb6'");
{
  const x = (await q("select league_boards lb, board_points b, playoff_board_points p from seasons where slug='lb6'"))[0];
  ok('db: ... keeps league boards 6, updates playoff points 10 .. 6, 6', x.lb === 6 && x.b.map(Number).join() === '6,5.5,5,4.5,4,4' && x.p.map(Number).join() === '10,9.5,9,8.5,8,7.5,7,6.5,6,6');
}
await db.query("update seasons set league_boards=8 where slug='lb6'");
ok('db: 10 players, 8 league boards: points 8 .. 4.5', (await q("select board_points b from seasons where slug='lb6'"))[0].b.map(Number).join() === '8,7.5,7,6.5,6,5.5,5,4.5');
await expectOk('db: shrinking team size 10 -> 6 when league_boards=8 resets to default (4)', "update seasons set team_size=6 where slug='lb6'");
ok('db: ... league boards 4, playoff points 6 .. 4, 4', (await q("select league_boards lb, playoff_board_points p from seasons where slug='lb6'"))[0].lb === 4);
await expectOk('db: changing team size 6 -> 4 and league boards together', "update seasons set team_size=4, league_boards=4 where slug='lb6'");
ok('db: ... 4 playoff points', (await q("select playoff_board_points p from seasons where slug='lb6'"))[0].p.map(Number).join() === '4,3.5,3,2.5');
await db.exec("delete from seasons where slug in ('old','n5','n29','t4','lb6','lb8','lb10','lb66','lb88','ok1')");

// ---- season O: 5 teams (odd) of 6 players, 1 leg, 5 rounds, bye in each
await db.exec("insert into seasons (name, slug, n_teams, board_min) values ('O','so',5,0)");
const O = await sid('so');
await expectErr('db: roster with 4 teams refused (season has 5)', 'select import_roster($1,$2::jsonb)', [O, JSON.stringify(dbRoster('o', 4, 6))], /This season has 5 teams, but the roster has 4/);
await expectOk('db: roster with 5 teams accepted (odd)', 'select import_roster($1,$2::jsonb)', [O, JSON.stringify(dbRoster('o', 5, 6))]);
const oTeams = await addFixtures(O, 1);
ok('db: 5 rounds, 2 matches each, no fixture for the resting team', (await q('select count(*)::int c from rounds where season_id=$1', [O]))[0].c === 5
  && (await q('select count(*)::int c from fixtures where season_id=$1', [O]))[0].c === 10);
{
  const perTeam = await q(`select t.id, count(distinct f.round)::int c from teams t join fixtures f on t.id in (f.home_team, f.away_team) where t.season_id=$1 group by t.id`, [O]);
  ok('db: every team plays 4 of the 5 rounds (rests once)', perTeam.length === 5 && perTeam.every(x => x.c === 4));
}
await expectOk('db: start season O (board minimum 0, 5 teams)', 'select start_season($1)', [O]);
{
  const restRound = t => R.roundRobin(5).findIndex(m => !m.some(x => x.h === t || x.a === t));
  const t = [0, 1, 2, 3, 4].find(x => restRound(x) >= 1 && restRound(x) <= 3), rr = restRound(t), ti = t + 1;
  const pl = k => pidOf(`o${ti}_${k}`);
  const fx = async r => (await q('select * from fixtures where season_id=$1 and round=$2 and (home_team=$3 or away_team=$3)', [O, r, oTeams[t].id]))[0];
  ok('db: the resting team has no fixture in its rest round', (await fx(rr)) === undefined);
  const sub = async (r, boards) => { await as(`o${ti}@x.com`); return err('select submit_lineup($1,$2,$3::uuid[])', [(await fx(r)).id, oTeams[t].id, boards]); };
  const [p0, p1, p2, p3, p4, p5] = await Promise.all([0, 1, 2, 3, 4, 5].map(pl));
  ok('db: Joker (3 A/B + 1 C/D) before the bye accepted', (await sub(rr - 1, [p0, p1, p2, p3])) === null);
  ok('db: after the bye the 2+2 lineup is refused (Joker owed)', /Joker was used in the previous match, so this lineup must be 1 A\/B \+ 3 C\/D/.test(await sub(rr + 1, [p0, p3, p1, p4]) || ''));
  ok('db: after the bye the 1+3 lineup is accepted', (await sub(rr + 1, [p0, p3, p4, p5])) === null);
  // JS and database read the same walk
  await su();
  const loadO = async () => {
    const season = (await q('select * from seasons where id=$1', [O]))[0], fixtures = await q('select * from fixtures where season_id=$1', [O]), fids = fixtures.map(f => f.id);
    const inF = tb => q(`select * from ${tb} where fixture_id = any($1::uuid[])`, [fids]), d = x => (x instanceof Date ? x.toISOString().slice(0, 10) : x), ts = x => (x instanceof Date ? x.toISOString() : x);
    return buildState({ season, fixtures, teams: await q('select * from teams where season_id=$1', [O]),
      players: await q("select sp.team_id, sp.pot, sp.left_round, sp.left_reason, sp.joined_round, json_build_object('id',p.id,'name',p.name,'lichess',p.lichess) person from season_players sp join people p on p.id=sp.person_id where sp.season_id=$1", [O]),
      rounds: (await q('select * from rounds where season_id=$1', [O])).map(x => ({ ...x, day1: d(x.day1), day2: d(x.day2) })),
      submitted: (await q('select * from submitted_lineups($1)', [O])).map(x => ({ ...x, submitted_at: ts(x.submitted_at) })),
      lineups: await inF('lineups'), substitutions: await inF('substitutions'), results: await inF('results'), slots: await inF('slots'),
      bonus: [], tiebreaks: [], destiny: [], replacements: [] });
  };
  let LG = await loadO();
  const ti2 = LG.tIdx[oTeams[t].id], w = R.walk(LG, ti2);
  ok('state: the app walk sees the Joker, the bye and the 1+3 payment', w.kinds[rr - 1] === 'joker' && w.kinds[rr] === null && w.kinds[rr + 1] === 'comp' && !w.errs.some(Boolean), JSON.stringify(w.kinds));
  ok('state: 5 league rounds, 2 matches each; the resting team is found', LG.fixtures.length === 5 && R.resting(LG, rr).includes(ti2));
  // Joker in the last match: database and app give the same message
  const t2 = [0, 1, 2, 3, 4].find(x => x !== t), lastR = [0, 1, 2, 3, 4].filter(r => r !== restRound(t2)).pop();   // another team, still with its Joker
  const fx2 = (await q('select * from fixtures where season_id=$1 and round=$2 and (home_team=$3 or away_team=$3)', [O, lastR, oTeams[t2].id]))[0];
  const ps2 = await Promise.all([0, 1, 2, 3].map(k => pidOf(`o${t2 + 1}_${k}`)));
  await as(`o${t2 + 1}@x.com`);
  const e = await err('select submit_lineup($1,$2,$3::uuid[])', [fx2.id, oTeams[t2].id, [ps2[0], ps2[1], ps2[2], ps2[3]]]);
  ok('db: a Joker in the last of the 4 matches is refused: by match 3 of 4', /Joker must be used by match 3 of 4/.test(e || ''), String(e));
  await su();
  await db.query('insert into lineups (fixture_id, team_id, boards) values ($1,$2,$3::uuid[])', [fx2.id, oTeams[t2].id, [ps2[0], ps2[1], ps2[2], ps2[3]]]);
  const dbMsg = (await q('select lineup_sequence_error($1) m', [oTeams[t2].id]))[0].m;
  LG = await loadO();
  const jsMsg = R.walk(LG, LG.tIdx[oTeams[t2].id]).errs[lastR];
  ok('state: the app gives the same message as the database for a Joker in the last match', dbMsg.toLowerCase() === `Round ${lastR + 1}: ${jsMsg}`.toLowerCase(), `${dbMsg} | ${jsMsg}`);
  await as(ORG);
}

// ---- season F: 4 teams of 4 players (4-player season)
await db.exec("insert into seasons (name, slug, n_teams, team_size, board_min, subs) values ('F','sf',4,4,0,2)");
const F = await sid('sf');
ok('db: 4-player season has 4 league board points and 4 playoff points', (await q('select cardinality(board_points) b, cardinality(playoff_board_points) p from seasons where id=$1', [F]))[0].p === 4);
await expectErr('db: roster with 6 players per team refused', 'select import_roster($1,$2::jsonb)', [F, JSON.stringify(dbRoster('f', 4, 6))], /Each team needs exactly 4 players: 2 A\/B and 2 C\/D/);
await expectOk('db: roster with 4 players per team accepted', 'select import_roster($1,$2::jsonb)', [F, JSON.stringify(dbRoster('f', 4, 4))]);
const fTeams = await addFixtures(F, 1, -1);   // day 1 yesterday: lineups are revealed
await expectOk('db: start season F', 'select start_season($1)', [F]);
{
  const fx = async (r, t) => (await q('select * from fixtures where season_id=$1 and round=$2 and (home_team=$3 or away_team=$3)', [F, r, fTeams[t].id]))[0];
  const f0 = await fx(0, 0), allOf = async t => Promise.all([0, 1, 2, 3].map(k => pidOf(`f${t + 1}_${k}`)));
  await as('f1@x.com');
  await expectOk('db: 4-player lineup (all 4 players) accepted', 'select submit_lineup($1,$2,$3::uuid[])', [f0.id, fTeams[0].id, await allOf(0)]);
  await expectErr('db: 4-player lineup with 3 boards refused', 'select submit_lineup($1,$2,$3::uuid[])', [(await fx(1, 0)).id, fTeams[0].id, (await allOf(0)).slice(0, 3)], /Pick a player for all 4 boards/);
  await expectErr('db: 4-player substitution refused (captain)', 'select make_substitution($1,$2,0,$3)', [f0.id, fTeams[0].id, (await allOf(0))[1]], /Substitutions are not used in 4-player seasons/);
  await as(ORG);
  await expectErr('db: 4-player substitution refused (host)', 'select make_substitution($1,$2,0,$3)', [f0.id, fTeams[0].id, (await allOf(0))[1]], /Substitutions are not used in 4-player seasons/);
  // A lineup with 3 A/B (impossible for a captain: it holds all 4 players) is refused by the sequence check.
  await su();
  const own = await allOf(0), other = await allOf(1), f1 = await fx(1, 0);
  await db.query('insert into lineups (fixture_id, team_id, boards) values ($1,$2,$3::uuid[])', [f1.id, fTeams[0].id, [own[0], own[1], other[0], own[2]]]);
  ok('db: the sequence check refuses 3 A/B in a 4-player season (no Joker)', /4-player team fields all 4 players.*no Joker and no 3 C\/D option/.test((await q('select lineup_sequence_error($1) m', [fTeams[0].id]))[0].m || ''));
  await db.query('delete from lineups where fixture_id=$1 and team_id=$2', [f1.id, fTeams[0].id]);
  await as(ORG);
  await expectOk('db: 4-player replacement works', "select replace_player($1,$2,'withdrew',1,'New Guy','newguy4')", [F, own[3]]);
  await su();
  ok('db: ... the replacement took the pot of the player who left', (await q("select pot from season_players where season_id=$1 and person_id=(select id from people where lichess='newguy4')", [F]))[0].pot === 'D');
  await as(ORG);
}

// ---- season C: 4 teams of 8 players, 6 league boards
await db.exec("insert into seasons (name, slug, n_teams, team_size, league_boards, board_min, subs) values ('C','sc6',4,8,6,0,2)");
const C = await sid('sc6');
ok('db: 6 league boards: board points 6 .. 4, 4', (await q('select board_points b from seasons where id=$1', [C]))[0].b.map(Number).join() === '6,5.5,5,4.5,4,4');
await expectOk('db: roster 4 teams of 8', 'select import_roster($1,$2::jsonb)', [C, JSON.stringify(dbRoster('c', 4, 8))]);
const cTeams = await addFixtures(C, 1, 2);
await expectOk('db: league boards can still change in setup', 'update seasons set league_boards=4 where id=$1', [C]);
await expectOk('db: ... and back to 6', 'update seasons set league_boards=6 where id=$1', [C]);
await expectErr('db: board points of the wrong length refused', "update seasons set board_points='{4,3.5,3,2.5}' where id=$1", [C], /seasons_league_boards_check|check constraint/);
await expectOk('db: start season C', 'select start_season($1)', [C]);
await expectErr('db: league boards are fixed once the season starts', 'update seasons set league_boards=4 where id=$1', [C], /fixed once the season starts/);
await expectErr('db: board points of the wrong length are fixed after the start (migration 033)', "update seasons set board_points='{4,3.5,3,2.5}' where id=$1", [C], /league board points are fixed/);
{
  const P = {};   // team number -> person ids by k (k 0-3 A/B, 4-7 C/D)
  for (let t = 1; t <= 4; t++) { P[t] = []; for (let k = 0; k < 8; k++) P[t].push(await pidOf(`c${t}_${k}`)); }
  const lineup = (t, ab) => [...P[t].slice(0, ab), ...P[t].slice(4, 4 + 6 - ab)];   // ab from A/B, the rest from C/D
  const fx = async (r, t) => (await q('select * from fixtures where season_id=$1 and round=$2 and (home_team=$3 or away_team=$3)', [C, r, cTeams[t - 1].id]))[0];
  const sub = async (t, r, boards) => { const f = await fx(r, t); await as(`c${t}@x.com`); return err('select submit_lineup($1,$2,$3::uuid[])', [f.id, cTeams[t - 1].id, boards]); };
  ok('db: 6 boards: a lineup of 4 refused', /Pick a player for all 6 boards/.test(await sub(1, 0, P[1].slice(0, 4)) || ''));
  ok('db: 6 boards: normal 3 A/B + 3 C/D accepted (round 1)', (await sub(1, 0, lineup(1, 3))) === null);
  ok('db: 6 boards: Joker 4 A/B + 2 C/D accepted (team 2, round 1)', (await sub(2, 0, lineup(2, 4))) === null);
  ok('db: 6 boards: after the Joker a 3+3 lineup is refused: must be 2 A/B + 4 C/D', /Joker was used in the previous match, so this lineup must be 2 A\/B \+ 4 C\/D/.test(await sub(2, 1, lineup(2, 3)) || ''));
  ok('db: 6 boards: after the Joker 2 A/B + 4 C/D accepted (compensation)', (await sub(2, 1, lineup(2, 2))) === null);
  ok('db: 6 boards: 3 C/D option (2 A/B + 4 C/D) accepted (team 3, round 1)', (await sub(3, 0, lineup(3, 2))) === null);
  ok('db: 6 boards: ... earns a 4 A/B + 2 C/D lineup (reward) in round 2', (await sub(3, 1, lineup(3, 4))) === null);
  ok('db: 6 boards: a second 3 C/D option is refused (used up): field 3 A/B players', /3 C\/D option is used up, so field 3 A\/B players/.test(await sub(3, 2, lineup(3, 2)) || ''));
  ok('db: 6 boards: a Joker in the last match (round 3 of 3) is refused', /Joker must be used by round 2/.test(await sub(4, 2, lineup(4, 4)) || ''));
  // team 1 has lineup(1,3) in round 1; the opponent of team 1 in round 1 needs a lineup for results
  const f1 = await fx(0, 1), oppT = f1.home_team === cTeams[0].id ? f1.away_team : f1.home_team, oppN = cTeams.findIndex(x => x.id === oppT) + 1;
  if (oppN !== 2 && oppN !== 3) ok('db: opponent of team 1 submits a lineup', (await sub(oppN, 0, lineup(oppN, 3))) === null);
  // reveal round 1 and use substitutions (cross-group)
  await su();
  await db.query('update rounds set day1=current_date, day2=current_date + 1 where season_id=$1 and round=0', [C]);
  await as('c1@x.com');
  await expectErr('db: 6 boards: cross-group substitution making 2 A/B + 4 C/D refused', 'select make_substitution($1,$2,0,$3)', [f1.id, cTeams[0].id, P[1][4 + 3]], /same pool group.*earned 4 A\/B option/);
  await expectOk('db: 6 boards: cross-group substitution making 4 A/B + 2 C/D (Joker) accepted', 'select make_substitution($1,$2,5,$3)', [f1.id, cTeams[0].id, P[1][3]]);
  await expectErr('db: 6 boards: substitution on board 7 refused', 'select make_substitution($1,$2,6,$3)', [f1.id, cTeams[0].id, P[1][2]], /Pick a board/);
  await expectOk('db: 6 boards: substitution inside the group accepted', 'select make_substitution($1,$2,3,$3)', [f1.id, cTeams[0].id, P[1][7]]);
  await expectErr('db: 6 boards: a third substitution refused (limit 2)', 'select make_substitution($1,$2,4,$3)', [f1.id, cTeams[0].id, P[1][6]], /No substitutions left/);
  await as(ORG);
  await expectOk('db: 6 boards: a result on board 6 accepted', 'select report_result($1,5,$2)', [f1.id, 'H']);
  await expectErr('db: 6 boards: a result on board 7 refused', 'select report_result($1,6,$2)', [f1.id, 'H'], /Pick a board/);
  await su();
  ok('db: 6 boards: the stored lineup has 6 boards', (await q('select cardinality(boards) c from lineups where fixture_id=$1 and team_id=$2', [f1.id, cTeams[0].id]))[0].c === 6);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
