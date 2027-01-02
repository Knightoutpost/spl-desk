// Season shape: number of teams, players per team (4-12) and league legs (1 or 2).
// Odd team counts, 4-player teams and league boards are in oddboards.test.mjs.
// Pure rules (js/rules.js), the database (PGlite) and the browser-only demo store must agree.
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
import * as R from '../js/rules.js';
import { buildState, demoStore } from '../js/data.js';
globalThis.crypto ??= (await import('node:crypto')).webcrypto;   // Node 18 has no global crypto; the demo store needs it

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };

// ---------------------------------------------------------------- pure rules
ok('highest board minimum: 8 teams, 6 players, 1 leg = 1', R.boardMinLimit(8, 6, 1) === 1);
ok('highest board minimum: 8 teams, 6 players, 2 legs = 2', R.boardMinLimit(8, 6, 2) === 2);
ok('highest board minimum: 10 teams, 6 players, 1 leg = 1', R.boardMinLimit(10, 6, 1) === 1);
ok('highest board minimum: 8 teams, 8 players, 2 legs = 1', R.boardMinLimit(8, 8, 2) === 1);
ok('highest board minimum: 14 teams, 6 players, 1 leg = 2', R.boardMinLimit(14, 6, 1) === 2);
ok('highest board minimum: 4 teams, 6 players, 1 leg = 0', R.boardMinLimit(4, 6, 1) === 0);
ok('league matches per team = legs x (teams - 1)', R.leagueMatches(8, 1) === 7 && R.leagueMatches(8, 2) === 14);

ok('default playoff points: 6 players', R.defaultPlayoffPoints(6).join() === '6,5.5,5,4.5,4,4');
ok('default playoff points: 8 players (n - 0.5 (k - 1), rule of 12 Dec 2026)', R.defaultPlayoffPoints(8).join() === '8,7.5,7,6.5,6,5.5,5,4.5');
ok('default playoff points: 12 players', R.defaultPlayoffPoints(12).join() === '12,11.5,11,10.5,10,9.5,9,8.5,8,7.5,7,6.5');

const rr2 = R.roundRobin(8, 2);
ok('double round robin: 14 rounds of 4 matches', rr2.length === 14 && rr2.every(m => m.length === 4));
ok('leg 2 repeats leg 1 with home and away swapped', rr2.slice(0, 7).every((m, r) => m.every((x, i) => rr2[r + 7][i].h === x.a && rr2[r + 7][i].a === x.h)));
{
  const seen = new Map();
  rr2.forEach(m => m.forEach(x => seen.set(x.h + '>' + x.a, (seen.get(x.h + '>' + x.a) || 0) + 1)));
  ok('double round robin: every ordered pair meets once (56 home games)', seen.size === 56 && [...seen.values()].every(v => v === 1));
}
ok('single round robin is unchanged: 7 rounds', R.roundRobin(8).length === 7 && R.roundRobin(8, 1).length === 7);

ok('colour 1, 8 boards: home White on 1, 4, 6, 8', [0, 1, 2, 3, 4, 5, 6, 7].map(b => R.homeWhite({ col: 1 }, b)).join() === 'true,false,false,true,false,true,false,true');
ok('colour 2, 8 boards: the reverse', [0, 1, 2, 3, 4, 5, 6, 7].map(b => R.homeWhite({ col: 2 }, b)).join() === 'false,true,true,false,true,false,true,false');
ok('colour 1, 12 boards: Black on 9, White on 10, Black on 11, White on 12', [8, 9, 10, 11].map(b => R.homeWhite({ col: 1 }, b)).join() === 'false,true,false,true');

const rosterRows = (nTeams, size, tweak = () => {}) => {
  const rows = [];
  for (let t = 0; t < nTeams; t++) for (let k = 0; k < size; k++) {
    const row = { team: 'Team' + t, name: `P${t}_${k}`, lichess: `user_${t}_${k}`, pot: k < size / 2 ? 'AB'[k % 2] : 'CD'[k % 2], email: '', captain: k === 0, telegram: '' };
    tweak(row, t, k); rows.push(row);
  }
  return rows;
};
ok('roster check: 8 teams of 6 pass the default', R.validateRoster(rosterRows(8, 6)) === null);
ok('roster check: 8 teams of 8 fail the default (6)', /needs exactly 6 players: 3 A\/B and 3 C\/D/.test(R.validateRoster(rosterRows(8, 8))));
ok('roster check: 8 teams of 8 pass with team size 8', R.validateRoster(rosterRows(8, 8), { teamSize: 8, nTeams: 8 }) === null);
ok('roster check: wrong number of teams names the season value', /This season has 8 teams, but the roster has 6/.test(R.validateRoster(rosterRows(6, 8), { teamSize: 8, nTeams: 8 })));
ok('roster check: wrong pot split names the season values', /needs exactly 8 players: 4 A\/B and 4 C\/D/.test(R.validateRoster(rosterRows(8, 8, (r, t, k) => { if (t === 2 && k === 4) r.pot = 'A'; }), { teamSize: 8, nTeams: 8 })));
ok('roster check: a team with 7 players fails', /Team1 needs exactly 8 players/.test(R.validateRoster(rosterRows(8, 8).filter(r => !(r.team === 'Team1' && r.name === 'P1_7')), { teamSize: 8 })));

// A state with 8 teams of 8 players, 2 legs.
const mkS = (size, legs, nTeams = 8) => {
  const teams = [...Array(nTeams).keys()].map(t => ({ id: 't' + t, name: 'T' + t, captainId: null,
    players: [...Array(size).keys()].map(k => ({ id: `p${t}_${k}`, name: `P${t}_${k}`, pot: k < size / 2 ? 'AB'[k % 2] : 'CD'[k % 2], left: null, joined: null })) }));
  const pm = {}; teams.forEach((T, t) => T.players.forEach(p => (pm[p.id] = { ...p, t })));
  const fixtures = R.roundRobin(nTeams, legs).map((m, r) => m.map((x, i) => ({ id: `${r}-${i}`, h: x.h, a: x.a, col: 1, ff: null })));
  return { isMock: false, isPlayoff: false, teams, pm, fixtures, lineups: {}, submitted: new Set(), late: new Set(), results: {}, rounds: [], bonus: {},
    season: { status: 'active', cfg: { jokers: 1, cdSwaps: 1, subs: 2 }, latePenalty: 1, boardMin: 1, bp: [4, 3.5, 3, 2.5], bonusPlaces: [], teamSize: size, legs, nTeams } };
};
{
  const S = mkS(8, 2);
  const lu = (t, r) => { const k = r % 4; return [`p${t}_${k}`, `p${t}_${4 + k}`, `p${t}_${(k + 1) % 4}`, `p${t}_${4 + (k + 1) % 4}`]; };
  for (let r = 0; r < 3; r++) S.lineups['0|' + r] = { b: lu(0, r), subs: [] };
  const c = R.coverage(S, 0);
  ok('coverage: 14 league matches, 3 lineups in, 11 left', c.R === 11, 'R=' + c.R);
  for (let r = 3; r < 14; r++) S.lineups['0|' + r] = { b: lu(0, r), subs: [] };
  ok('coverage: all 14 lineups counted, none left', R.coverage(S, 0).R === 0);
  ok('coverage: 8 players x minimum 1 fits in 14 matches (no warning)', !R.coverage(S, 0).warn.some(w => /cannot each play/.test(w)));
  S.season.boardMin = 2;
  ok('coverage: 8 players x minimum 2 does not fit in 14 matches', R.coverage(S, 0).warn.some(w => /8 players cannot each play every board 2 times: a team has only 14 league matches/.test(w)));
  const S1 = mkS(8, 1); S1.season.boardMin = 1;
  ok('coverage: single leg, 8 players, 7 matches: warning', R.coverage(S1, 0).warn.some(w => /only 7 league matches/.test(w)));
  // Joker deadline follows the number of league rounds (14).
  const S2 = mkS(8, 2), joker = (t, r) => [`p${t}_0`, `p${t}_1`, `p${t}_2`, `p${t}_4`];
  S2.lineups['0|12'] = { b: joker(0, 12), subs: [] };
  ok('Joker in round 13 of 14 (second-last) is allowed', !R.walk(S2, 0).errs[12]);
  S2.lineups['1|13'] = { b: joker(1, 13), subs: [] };
  ok('Joker in round 14 of 14 is refused: use it by round 13', /by round 13/.test(R.walk(S2, 1).errs[13] || ''));
  const S3 = mkS(6, 1);
  S3.lineups['0|6'] = { b: ['p0_0', 'p0_1', 'p0_2', 'p0_3'], subs: [] };
  ok('single leg, 8 teams: the Joker is still due by round 6 of 7', /by round 6/.test(R.walk(S3, 0).errs[6] || ''));
}

// Playoffs with 8 boards.
{
  const mkP = () => {
    const S = mkS(8, 2), pbp = R.defaultPlayoffPoints(8);
    const P = { ...S, isPlayoff: true, season: { ...S.season, bp: pbp, pbp }, fixtures: [[{ id: 'f', h: 0, a: 1, col: 1, ff: null }]], lineups: {}, submitted: new Set(), results: {}, rounds: [{ day1: '2020-01-01', day2: '2020-01-02', closed: false }] };
    return P;
  };
  const P = mkP();
  const all = t => [...Array(8).keys()].map(k => `p${t}_${k}`);
  ok('playoff lineup: 8 players on 8 boards is valid', R.validateLineup(P, 0, 0, all(0)).ok);
  const v6 = R.validateLineup(P, 0, 0, all(0).slice(0, 6));
  ok('playoff lineup: 6 boards refused for an 8-player season', !v6.ok && /all 8 boards/.test(v6.e[0]), JSON.stringify(v6.e));
  ok('playoff lineup: an empty board is refused', !R.validateLineup(P, 0, 0, [...all(0).slice(0, 7), '']).ok);
  ok('playoff substitution message names the team size', /All 8 players play/.test(R.checkSubstitution({ ...P, lineups: { '0|0': { b: all(0), subs: [] } } }, 0, 0, 0, 'p0_1')));
  P.lineups['0|0'] = { b: all(0), subs: [] }; P.lineups['1|0'] = { b: all(1), subs: [] };
  P.submitted = new Set(['0|0', '1|0']);
  const res = ['H', 'D', 'A', 'H', 'H', 'A', 'D', 'H'];
  P.results['0|0'] = res;
  const sc = R.matchScore(P, 0, 0);
  ok('playoff scoring with 8 board points: 31.25 - 18.75, done', sc.h === 31.25 && sc.a === 18.75 && sc.done, JSON.stringify(sc));
  P.results['0|0'] = res.slice(0, 7);
  ok('playoff match with 7 of 8 results is not done', !R.matchScore(P, 0, 0).done);
  P.results['0|0'] = Array(8).fill('D');
  ok('level playoff match: 25 - 25, tiebreak needed', R.matchScore(P, 0, 0).h === 25 && R.playoffTied(P, 0, 0));
  P.results['0|0'] = res;
  P.fixtures[0][0].ff = 'h';
  const ff = R.matchScore(P, 0, 0);
  ok('forfeit by the home team: the opponent wins every board (50 board points)', ff.h === 0 && ff.a === 50 && ff.forfeit === 'h', JSON.stringify(ff));
  P.fixtures[0][0].ff = 'a';
  ok('forfeit by the away team: home gets 50', R.matchScore(P, 0, 0).h === 50);
  const P6 = { ...P, season: { ...P.season, bp: R.defaultPlayoffPoints(6), teamSize: 6 } };
  P6.fixtures = [[{ id: 'f', h: 0, a: 1, col: 1, ff: 'h' }]];
  ok('forfeit with 6 boards: 29 board points (6 down to 4, 4)', R.matchScore(P6, 0, 0).a === 29);
}

// buildState reads the new columns, and defaults old rows to 6 players, 1 leg.
{
  const base = { id: 'x', name: 'S', slug: 's', status: 'setup', jokers: 1, cd_swaps: 1, subs: 2, board_points: [4, 3.5, 3, 2.5], bonus_places: [4, 4], playoff_format: 'none' };
  const mk = s => buildState({ season: { ...base, ...s }, teams: [], players: [], fixtures: [], rounds: [], submitted: [], lineups: [], substitutions: [], results: [], slots: [], bonus: [], tiebreaks: [], destiny: [], replacements: [] });
  const old = mk({}).season, neu = mk({ team_size: 8, legs: 2, n_teams: 8 }).season;
  ok('old season row: 6 players, 1 leg, n_teams unset, 6 playoff points', old.teamSize === 6 && old.legs === 1 && old.nTeams === null && old.pbp.join() === '6,5.5,5,4.5,4,4');
  ok('new season row: 8 players, 2 legs, 8 teams, 8 playoff points', neu.teamSize === 8 && neu.legs === 2 && neu.nTeams === 8 && neu.pbp.length === 8);
}

// ---------------------------------------------------------------- the demo store mirrors the database
{
  const store = demoStore(), msg = async f => { try { await f(); return null; } catch (e) { return e.message; } };
  const mkFix = (season_id, teams, legs) => {
    const rr = R.roundRobin(teams.length, legs);
    return [rr.flatMap((m, r) => m.map((x, i) => ({ season_id, round: r, slot: i, home_team: teams[x.h].id, away_team: teams[x.a].id, colour: 1 }))),
      rr.map((_, r) => ({ season_id, round: r, day1: '2030-01-01', day2: '2030-01-02' }))];
  };
  const s0 = await store.createSeason({ name: 'D0', slug: 'd0' });
  ok('demo: defaults 6 players, 1 leg, n_teams unset, 6 playoff points', s0.team_size === 6 && s0.legs === 1 && s0.n_teams === null && s0.playoff_board_points.join() === '6,5.5,5,4.5,4,4');
  const s8 = await store.createSeason({ name: 'D8', slug: 'd8', team_size: 8, n_teams: 8 });
  ok('demo: team size 8 gets 8 default playoff points', s8.playoff_board_points.length === 8);
  ok('demo: odd team size refused', /even, from 4 to 12/.test(await msg(() => store.createSeason({ name: 'X', slug: 'x1', team_size: 7 }))));
  ok('demo: 3 legs refused', /League legs/.test(await msg(() => store.createSeason({ name: 'X', slug: 'x2', legs: 3 }))));
  ok('demo: 3 teams refused (any number from 4 to 30 is allowed)', /from 4 to 30/.test(await msg(() => store.createSeason({ name: 'X', slug: 'x3', n_teams: 3 }))));
  await store.updateSeason(s0.id, { team_size: 8 });
  ok('demo: a new team size in setup resets the playoff points', (await store.listSeasons()).find(x => x.id === s0.id).playoff_board_points.length === 8);
  await store.updateSeason(s0.id, { team_size: 6 });

  const a = await store.createSeason({ name: 'DA', slug: 'da', n_teams: 8, team_size: 6, legs: 1, board_min: 2 });
  ok('demo: roster with 6 teams refused (season has 8)', /This season has 8 teams, but the roster has 6/.test(await msg(() => store.importRoster(a.id, rosterRows(6, 6)))));
  ok('demo: roster with a 5-player team refused', /exactly 6 players: 3 A\/B and 3 C\/D/.test(await msg(() => store.importRoster(a.id, rosterRows(8, 6).filter(r => r.name !== 'P3_5')))));
  ok('demo: roster with a wrong pot split refused', /exactly 6 players/.test(await msg(() => store.importRoster(a.id, rosterRows(8, 6, (r, t, k) => { if (t === 1 && k === 3) r.pot = 'A'; })))));
  await store.importRoster(a.id, rosterRows(8, 6));
  let st = await store.loadSeason(a.id);
  let [rows, rounds] = mkFix(a.id, st.teams, 1);
  await store.createFixtures(rows, rounds);
  const err2 = await msg(() => store.startSeason(a.id));
  ok('demo: start refused with minimum 2 (8 teams, 6 players, 1 leg)', /highest possible minimum is 1/.test(err2 || ''), String(err2));
  ok('demo: players, teams and legs are editable before the start', (await msg(() => store.updateSeason(a.id, { legs: 2 }))) === null);
  await store.deleteFixtures(a.id);
  [rows, rounds] = mkFix(a.id, st.teams, 2);
  await store.createFixtures(rows, rounds);
  ok('demo: start accepted with 2 legs and minimum 2', (await msg(() => store.startSeason(a.id))) === null);
  ok('demo: shape is fixed once the season starts', /fixed once the season starts/.test(await msg(() => store.updateSeason(a.id, { team_size: 8, playoff_board_points: R.defaultPlayoffPoints(8) }))));
  ok('demo: league rounds 0-13 exist for 2 legs', (await store.loadSeason(a.id)).fixtures.length === 14);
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
const ORG = 'org@x.com';
await db.exec(`insert into hosts (email, permanent) values ('${ORG}', true)`);
await as(ORG);

// Roster rows as import_roster() takes them: pots A B / C D by half, captain = player 0 with an email.
const dbRoster = (tag, nTeams, size, tweak = () => {}) => {
  const rows = [];
  for (let t = 1; t <= nTeams; t++) for (let k = 0; k < size; k++) {
    const row = { team: 'Team ' + String(t).padStart(2, '0'), name: `${tag}${t}_${k}`, lichess: `${tag}${t}_${k}`, pot: k < size / 2 ? 'AB'[k % 2] : 'CD'[k % 2], email: k === 0 ? `${tag}${t}@x.com` : '', captain: k === 0 };
    tweak(row, t, k); rows.push(row);
  }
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

// ---- columns, constraints, defaults
await db.exec("insert into seasons (name, slug) values ('Old','old')");
{
  const o = (await q("select n_teams, team_size, legs, playoff_board_points from seasons where slug='old'"))[0];
  ok('db: a season without the new settings has 6 players, 1 leg, no team count, 6 playoff points', o.n_teams === null && o.team_size === 6 && o.legs === 1 && o.playoff_board_points.map(Number).join() === '6,5.5,5,4.5,4,4');
}
await db.exec("insert into seasons (name, slug, team_size, n_teams, legs) values ('Eight','eight',8,8,2)");
ok('db: team size 8 without points gets the 8 default playoff points', (await q("select playoff_board_points p from seasons where slug='eight'"))[0].p.map(Number).join() === '8,7.5,7,6.5,6,5.5,5,4.5');
await expectErr('db: odd team size refused', "insert into seasons (name, slug, team_size) values ('x','x1',7)", [], /seasons_team_size_check|check constraint/);
await expectErr('db: team size 14 refused', "insert into seasons (name, slug, team_size) values ('x','x2',14)", [], /seasons_team_size_check|check constraint/);
await expectErr('db: 3 legs refused', "insert into seasons (name, slug, legs) values ('x','x3',3)", [], /seasons_legs_check|check constraint/);
await expectErr('db: 3 teams refused', "insert into seasons (name, slug, n_teams) values ('x','x4',3)", [], /seasons_n_teams_check|check constraint/);
await expectErr('db: 32 teams refused', "insert into seasons (name, slug, n_teams) values ('x','x5',32)", [], /seasons_n_teams_check|check constraint/);
await expectErr('db: playoff points must match the team size', "insert into seasons (name, slug, team_size, playoff_board_points) values ('x','x6',8,'{4,3,2,1,1,1}')", [], /seasons_playoff_check|check constraint/);
await expectOk('db: team size 12 with 12 explicit points is accepted', "insert into seasons (name, slug, team_size, playoff_board_points) values ('x','x7',12,'{6,5,4,3,2,2,1,1,1,1,1,1}')");
await expectOk('db: a new team size without new points resets them (setup)', "update seasons set team_size = 10 where slug='x7'");
ok('db: ... to 10 default points', (await q("select cardinality(playoff_board_points) c from seasons where slug='x7'"))[0].c === 10);
await db.exec("delete from seasons where slug in ('x7','eight','old')");

// ---- season A: 8 teams, 6 players, 1 leg, minimum 2
await db.exec("insert into seasons (name, slug, n_teams, board_min) values ('A','sa',8,2)");
const A = await sid('sa');
await expectErr('db: roster with 6 teams refused (season has 8)', 'select import_roster($1,$2::jsonb)', [A, JSON.stringify(dbRoster('a', 6, 6))], /This season has 8 teams, but the roster has 6/);
await expectErr('db: roster with a 5-player team refused', 'select import_roster($1,$2::jsonb)', [A, JSON.stringify(dbRoster('a', 8, 6).filter(r => r.name !== 'a3_5'))], /Each team needs exactly 6 players: 3 A\/B and 3 C\/D/);
await expectErr('db: roster with 4 A/B and 2 C/D refused', 'select import_roster($1,$2::jsonb)', [A, JSON.stringify(dbRoster('a', 8, 6, (r, t, k) => { if (t === 2 && k === 3) r.pot = 'A'; }))], /3 A\/B and 3 C\/D/);
await expectErr('db: roster with 7 teams refused (season has 8)', 'select import_roster($1,$2::jsonb)', [A, JSON.stringify(dbRoster('a', 7, 6))], /This season has 8 teams, but the roster has 7/);
ok('db: a refused import leaves no teams behind', (await q('select count(*)::int c from teams where season_id=$1', [A]))[0].c === 0);
await expectOk('db: roster with 8 teams of 6 accepted', 'select import_roster($1,$2::jsonb)', [A, JSON.stringify(dbRoster('a', 8, 6))]);
await addFixtures(A, 1);
await expectErr('db: start refused with minimum 2 (8 teams, 6 players, 1 leg): names the highest possible', 'select start_season($1)', [A], /highest possible minimum is 1/);
ok('db: the refused start leaves the season in setup', (await q('select status from seasons where id=$1', [A]))[0].status === 'setup');
await expectOk('db: team size can change in setup', 'update seasons set team_size=8 where id=$1', [A]);
await expectErr('db: start refused when the roster does not fit the team size', 'select start_season($1)', [A], /Each team needs exactly 8 players: 4 A\/B and 4 C\/D/);
await db.query('update seasons set team_size=6, board_min=1 where id=$1', [A]);
await expectOk('db: start accepted with minimum 1', 'select start_season($1)', [A]);
await expectErr('db: the number of teams is fixed once the season starts', 'update seasons set n_teams=10 where id=$1', [A], /fixed once the season starts/);
await expectErr('db: the team size is fixed once the season starts', 'update seasons set team_size=8 where id=$1', [A], /fixed once the season starts/);
await expectErr('db: the league legs are fixed once the season starts', 'update seasons set legs=2 where id=$1', [A], /fixed once the season starts/);
await expectOk('db: other season settings still change after the start (late penalty)', 'update seasons set late_penalty=2 where id=$1', [A]);

// ---- season B: 8 teams, 6 players, 2 legs, minimum 2 is accepted
await db.exec("insert into seasons (name, slug, n_teams, legs, board_min) values ('B','sb',8,2,2)");
const B = await sid('sb');
await expectOk('db: season B roster', 'select import_roster($1,$2::jsonb)', [B, JSON.stringify(dbRoster('b', 8, 6))]);
await addFixtures(B, 2);
await expectOk('db: start accepted with minimum 2 and 2 legs (completes season A)', 'select start_season($1)', [B]);
ok('db: season B is active, season A completed', (await q("select slug, status from seasons where slug in ('sa','sb') order by slug")).map(x => x.status).join() === 'completed,active');

// ---- season C: 8 teams x 8 players, 4 league boards, 2 legs, 14 league rounds, 8-board playoffs
await db.exec("insert into seasons (name, slug, n_teams, team_size, league_boards, legs, board_min, playoff_format, playoff_teams, destiny_swaps) values ('C','sc',8,8,4,2,1,'knockout',2,2)");
const C = await sid('sc');
await expectErr('db: season C roster with 6 players per team refused', 'select import_roster($1,$2::jsonb)', [C, JSON.stringify(dbRoster('c', 8, 6))], /Each team needs exactly 8 players: 4 A\/B and 4 C\/D/);
await expectOk('db: season C roster with 8 players per team', 'select import_roster($1,$2::jsonb)', [C, JSON.stringify(dbRoster('c', 8, 8))]);
const cTeams = await addFixtures(C, 2);
ok('db: 14 league rounds, 56 matches generated', (await q('select count(*)::int c from rounds where season_id=$1 and round between 0 and 99', [C]))[0].c === 14
  && (await q('select count(*)::int c from fixtures where season_id=$1', [C]))[0].c === 56);
{
  const m = await q(`select count(*)::int c from fixtures a join fixtures b on a.season_id=b.season_id and a.home_team=b.away_team and a.away_team=b.home_team and a.round + 7 = b.round where a.season_id=$1 and a.round < 7`, [C]);
  ok('db: every leg 1 match has its mirror (home and away swapped) 7 rounds later', m[0].c === 28);
}
await db.query('update seasons set board_min=2 where id=$1', [C]);
await expectErr('db: start refused with minimum 2 (8 teams, 8 players, 2 legs: 14 matches, highest 1)', 'select start_season($1)', [C], /minimum of 2 games per board.*14 league matches with 8 players.*highest possible minimum is 1/);
await db.query('update seasons set board_min=1 where id=$1', [C]);
await expectOk('db: start season C (completes season B)', 'select start_season($1)', [C]);

const pidOf = async li => (await q('select id from people where lichess=$1', [li]))[0].id;
const players = {};   // team number -> person ids by k
for (let t = 1; t <= 8; t++) { players[t] = []; for (let k = 0; k < 8; k++) players[t].push(await pidOf(`c${t}_${k}`)); }
const tnum = id => +cTeams.find(x => x.id === id).name.split(' ')[1];
const fxOf = async (r, t) => (await q('select * from fixtures where season_id=$1 and round=$2 and (home_team=$3 or away_team=$3)', [C, r, cTeams[t - 1].id]))[0];
const normal = (t, r) => { const k = r % 4, p = players[t]; return [p[k], p[4 + k], p[(k + 1) % 4], p[4 + (k + 1) % 4]]; };
const cap = t => `c${t}@x.com`;
const sub = async (t, r, boards) => { const f = await fxOf(r, t); await as(cap(t)); return err('select submit_lineup($1,$2,$3::uuid[])', [f.id, cTeams[t - 1].id, boards]); };

// lineup sequence over 14 rounds
for (let r = 0; r < 14; r++) { const m = await sub(1, r, normal(1, r)); if (m) ok(`db: team 1 lineup in round ${r + 1}`, false, m); }
ok('db: team 1 sent normal 2+2 lineups for all 14 league rounds', (await (async () => { await su(); return (await q('select count(*)::int c from lineups l join fixtures f on f.id=l.fixture_id where l.team_id=$1 and f.round between 0 and 99', [cTeams[0].id]))[0].c; })()) === 14);
{
  const p = players[2];
  await expectErr('db: Joker (3 A/B) in round 14 of 14 refused: due by round 13', (await as(cap(2)), 'select submit_lineup($1,$2,$3::uuid[])'), [(await fxOf(13, 2)).id, cTeams[1].id, [p[0], p[1], p[2], p[4]]], /must be used by round 13/);
  const p3 = players[3];
  ok('db: Joker in round 13 of 14 accepted', (await sub(3, 12, [p3[0], p3[1], p3[2], p3[4]])) === null);
  ok('db: after the Joker, a 2+2 lineup in round 14 is refused', /Joker was used in the previous match/.test(await sub(3, 13, normal(3, 13)) || ''));
  ok('db: after the Joker, a 1 A/B + 3 C/D lineup in round 14 is accepted', (await sub(3, 13, [p3[0], p3[4], p3[5], p3[6]])) === null);
}

// the app state reads the same 14 rounds
const loadLG = async () => {
  await su();
  const d = x => (x instanceof Date ? x.toISOString().slice(0, 10) : x), ts = x => (x instanceof Date ? x.toISOString() : x);
  const season = (await q('select * from seasons where id=$1', [C]))[0];
  const fixtures = await q('select * from fixtures where season_id=$1', [C]), fids = fixtures.map(f => f.id);
  const inF = t => q(`select * from ${t} where fixture_id = any($1::uuid[])`, [fids]);
  return buildState({
    season, fixtures, teams: await q('select * from teams where season_id=$1', [C]),
    players: await q("select sp.team_id, sp.pot, sp.left_round, sp.left_reason, sp.joined_round, json_build_object('id',p.id,'name',p.name,'lichess',p.lichess) person from season_players sp join people p on p.id=sp.person_id where sp.season_id=$1", [C]),
    rounds: (await q('select * from rounds where season_id=$1', [C])).map(x => ({ ...x, day1: d(x.day1), day2: d(x.day2) })),
    submitted: (await q('select * from submitted_lineups($1)', [C])).map(x => ({ ...x, submitted_at: ts(x.submitted_at) })),
    lineups: await inF('lineups'), substitutions: await inF('substitutions'), results: await inF('results'), slots: await inF('slots'),
    bonus: await q('select * from bonus where season_id=$1', [C]), tiebreaks: await inF('tiebreaks'), destiny: await inF('destiny_swaps'),
    replacements: await q('select * from replacements where season_id=$1', [C]),
  });
};
let LG = await loadLG();
ok('state: season C reads 8 players, 2 legs, 8 teams, 8 playoff points', LG.season.teamSize === 8 && LG.season.legs === 2 && LG.season.nTeams === 8 && LG.season.pbp.length === 8);
ok('state: 14 league rounds', LG.fixtures.length === 14);
{
  const t1 = LG.tIdx[cTeams[0].id], c1 = R.coverage(LG, t1);
  ok('state: coverage counts 14 league matches (team 1: 14 lineups, none left)', c1.R === 0 && Object.values(c1.c).reduce((a, v) => a + v.reduce((x, y) => x + y, 0), 0) === 56, 'R=' + c1.R);
  const t4 = LG.tIdx[cTeams[3].id], c4 = R.coverage(LG, t4);
  ok('state: coverage of a team with no lineups: 14 matches left', c4.R === 14);
  ok('state: the Joker walk reads the same rounds as the database', !R.walk(LG, LG.tIdx[cTeams[2].id]).errs.some(Boolean));
  const w = R.leagueFinished(LG);
  ok('state: league not finished while rounds are open', !w.ok && !w.rounds);
}

// close the league, bonus places, one playoff match (the final of a 2-team knockout)
await su();
await db.query('update rounds set closed=true where season_id=$1 and round between 0 and 99', [C]);
for (const [i, t] of cTeams.entries()) for (const b of [1, 2]) await db.query('insert into bonus (season_id, team_id, battle, place) values ($1,$2,$3,$4)', [C, t.id, b, i + 1]);
await as(ORG);
await expectOk('db: host adds the playoff final', 'select add_playoff_match($1,0,0,$2,$3)', [C, cTeams[0].id, cTeams[1].id]);
await su();
await db.query('update rounds set day1=current_date + 2, day2=current_date + 3 where season_id=$1 and round=100', [C]);
const pf = (await q('select * from fixtures where season_id=$1 and round=100', [C]))[0];
const po = t => players[t].slice();
await as(cap(1));
await expectErr('db: playoff lineup with 6 boards refused (8-player season)', 'select submit_lineup($1,$2,$3::uuid[])', [pf.id, cTeams[0].id, po(1).slice(0, 6)], /Pick a player for all 8 boards/);
await expectErr('db: playoff lineup with an empty board refused', 'select submit_lineup($1,$2,$3::uuid[])', [pf.id, cTeams[0].id, [...po(1).slice(0, 7), null]], /Pick a player for all 8 boards/);
await expectOk('db: playoff lineup with 8 boards accepted (home)', 'select submit_lineup($1,$2,$3::uuid[])', [pf.id, cTeams[0].id, po(1)]);
await as(cap(2));
await expectOk('db: playoff lineup with 8 boards accepted (away)', 'select submit_lineup($1,$2,$3::uuid[])', [pf.id, cTeams[1].id, po(2)]);
ok('db: the playoff lineup is stored with 8 boards', (await (async () => { await su(); return (await q('select cardinality(boards) c from lineups where fixture_id=$1 and team_id=$2', [pf.id, cTeams[0].id]))[0].c; })()) === 8);
await as(cap(1));
await expectErr('db: playoff substitution refused, message names 8 players', 'select make_substitution($1,$2,0,$3)', [pf.id, cTeams[0].id, players[1][0]], /All 8 players play in a playoff match/);
await as(ORG); // BT-2: only a host calls report_result; members post a Lichess link (see results-checked.test.mjs)
const res = ['H', 'D', 'A', 'H', 'H', 'A', 'D', 'H'];
for (const [b, o] of res.entries()) await expectOk(`db: result on playoff board ${b + 1}`, 'select report_result($1,$2,$3)', [pf.id, b, o]);
await expectErr('db: result on board 9 refused (8 boards)', 'select report_result($1,8,$2)', [pf.id, 'H'], /Pick a board/);
await su();
ok('db: playoff_score with 8 board points = {31.25, 18.75, 8}', (await q('select playoff_score($1) s', [pf.id]))[0].s.map(Number).join() === '31.25,18.75,8');
ok('db: the match is not level', (await q('select tiebreak_open($1,0) o', [pf.id]))[0].o === false);
await db.query("update results set outcome='D' where fixture_id=$1", [pf.id]);
ok('db: all 8 boards drawn: level, tiebreak game 1 is open', (await q('select tiebreak_open($1,0) o', [pf.id]))[0].o === true);
await db.query('delete from results where fixture_id=$1 and board in (6,7)', [pf.id]);
ok('db: only 6 of 8 results in: no tiebreak yet', (await q('select tiebreak_open($1,0) o', [pf.id]))[0].o === false);
await db.query("insert into results (fixture_id, board, outcome) values ($1,6,'D'), ($1,7,'D')", [pf.id]);
await db.query('update rounds set day1=current_date, day2=current_date + 1 where season_id=$1 and round=100', [C]);   // lineups are shown now
// Result lock (decided 2027-01-02): a Destiny Swap is refused when either board has a result, for a host too.
const swapLock = n => new RegExp(`Board ${n} already has a result\\. A host must delete the result first\\.`);
await as(cap(1));
await expectErr('db: Destiny Swap refused, both boards have a result (captain)', 'select destiny_swap($1,$2,0,7)', [pf.id, cTeams[0].id], swapLock(1));
await as(ORG);
await expectErr('db: Destiny Swap refused, both boards have a result (host)', 'select destiny_swap($1,$2,0,7)', [pf.id, cTeams[0].id], swapLock(1));
await expectOk('db: host deletes the result of board 1', "select report_result($1,0,'')", [pf.id]);
await as(cap(1));
await expectErr('db: Destiny Swap refused, board 8 still has a result', 'select destiny_swap($1,$2,0,7)', [pf.id, cTeams[0].id], swapLock(8));
await expectErr('db: Destiny Swap refused, board 4 has a result', 'select destiny_swap($1,$2,0,3)', [pf.id, cTeams[0].id], swapLock(4));
await as(ORG);
await expectOk('db: host deletes the result of board 8', "select report_result($1,7,'')", [pf.id]);
await as(cap(1));
await expectOk('db: Destiny Swap of boards 1 and 8 (captain, window open)', 'select destiny_swap($1,$2,0,7)', [pf.id, cTeams[0].id]);
await expectErr('db: Destiny Swap of board 9 refused', 'select destiny_swap($1,$2,0,8)', [pf.id, cTeams[0].id], /Pick two different boards/);
await su();
ok('db: the swap moved the players on boards 1 and 8', (await q('select boards[1] a, boards[8] b from lineups where fixture_id=$1 and team_id=$2', [pf.id, cTeams[0].id]))[0].a === players[1][7]);
// Host correction of the playoff lineup: same lock
{
  const cur = (await q('select boards from lineups where fixture_id=$1 and team_id=$2', [pf.id, cTeams[0].id]))[0].boards;
  await as(ORG);
  await expectOk('db: host saves a result on playoff board 1', "select report_result($1,0,'D')", [pf.id]);
  const swapped = [...cur]; [swapped[0], swapped[1]] = [swapped[1], swapped[0]];
  await expectErr('db: playoff host correction of a board with a result is refused', 'select submit_lineup($1,$2,$3::uuid[])', [pf.id, cTeams[0].id, swapped], swapLock(1));
  const free = [...cur]; [free[2], free[3]] = [free[3], free[2]];
  await su(); await db.query("delete from results where fixture_id=$1 and board in (2,3)", [pf.id]);
  await as(ORG);
  await expectOk('db: playoff host correction of free boards 3 and 4 is allowed', 'select submit_lineup($1,$2,$3::uuid[])', [pf.id, cTeams[0].id, free]);
  await expectOk('db: playoff host correction with the same player on board 1 is allowed', 'select submit_lineup($1,$2,$3::uuid[])', [pf.id, cTeams[0].id, cur]);
  await expectOk('db: the host deletes the results of boards 1 and 2', "select report_result($1,0,''), report_result($1,1,'')", [pf.id]);
  await expectOk('db: playoff host correction of board 1 is allowed after that', 'select submit_lineup($1,$2,$3::uuid[])', [pf.id, cTeams[0].id, swapped]);
  await expectOk('db: host restores the playoff lineup', 'select submit_lineup($1,$2,$3::uuid[])', [pf.id, cTeams[0].id, cur]);
  await su();
  await db.query("insert into results (fixture_id, board, outcome) values ($1,1,'D'), ($1,2,'D'), ($1,3,'D') on conflict do nothing", [pf.id]);
}
await as(ORG);
await expectOk('db: host saves the results of boards 1 and 8 again', "select report_result($1,0,'D'), report_result($1,7,'D')", [pf.id]);

// state of the playoff: 8 boards, scoring, colours, forfeit
await su();
await db.query("update results set outcome = case board when 0 then 'H' when 1 then 'D' when 2 then 'A' when 3 then 'H' when 4 then 'H' when 5 then 'A' when 6 then 'D' else 'H' end where fixture_id=$1", [pf.id]);
LG = await loadLG();
{
  const P = LG.po;
  ok('state: playoff match has 8 board points', P.season.bp.length === 8 && P.season.bp.join() === '8,7.5,7,6.5,6,5.5,5,4.5');
  const sc = R.matchScore(P, 0, 0);
  ok('state: playoff score from the database results = 31.25 - 18.75', sc.h === 31.25 && sc.a === 18.75 && sc.done, JSON.stringify(sc));
  ok('state: colour 1 gives the home team Black on boards 5 and 7, White on 6 and 8', [4, 5, 6, 7].map(b => R.homeWhite({ col: 1 }, b)).join() === 'false,true,false,true');
  P.fixtures[0][0].ff = 'a';
  const ff = R.matchScore(P, 0, 0);
  ok('state: forfeit by the away team scores the home team 50 (all 8 board points)', ff.h === 50 && ff.a === 0 && ff.forfeit === 'a');
  ok('state: playoff lineup of 8 validates', R.validateLineup(P, LG.tIdx[cTeams[0].id], 0, players[1].map(String)).ok);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
