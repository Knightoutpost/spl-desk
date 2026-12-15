// SS-5: full test seasons with 12-player teams (the other season tests use 6 or 8 players).
// All players are synthetic (T01-P01 ...). Expected values are computed in this file from the rules, not read back from the code under test.
//   Season A: 5 teams x 12 players, 1 leg, 4 league boards, bye in every round, board minimum limit 0.
//   Season B: 7 teams x 12 players, 2 legs, 10 league boards, 12 league matches per team, board minimum limit 1.
//   Demo store: the same shapes and the same board minimum limit.
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
import * as R from '../js/rules.js';
import { buildState, demoStore } from '../js/data.js';
globalThis.crypto ??= (await import('node:crypto')).webcrypto;

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };
const nn = x => String(x).padStart(2, '0');
const sum = a => a.reduce((x, y) => x + y, 0);

// Synthetic roster rows. Pots: players 1-6 from A/B (alternating), players 7-12 from C/D. Player 1 is the captain.
const rosterRows = (tag, nTeams, size, tweak = () => {}) => {
  const rows = [];
  for (let t = 1; t <= nTeams; t++) for (let k = 0; k < size; k++) {
    const row = { team: 'Team ' + nn(t), name: `T${nn(t)}-P${nn(k + 1)}`, lichess: `${tag}_t${nn(t)}_p${nn(k + 1)}`,
      pot: k < size / 2 ? 'AB'[k % 2] : 'CD'[k % 2], email: k === 0 ? `${tag}-t${nn(t)}@example.test` : '', captain: k === 0, telegram: '' };
    tweak(row, t, k); rows.push(row);
  }
  return rows;
};

// ---------------------------------------------------------------- pure rules for 12-player teams
ok('board minimum limit = floor(league matches / 12): 5 teams, 1 leg -> 0', R.boardMinLimit(5, 12, 1) === 0);
ok('... 7 teams, 2 legs (12 matches) -> 1', R.boardMinLimit(7, 12, 2) === 1);
ok('... 7 teams, 1 leg (6 matches) -> 0', R.boardMinLimit(7, 12, 1) === 0);
ok('... 13 teams, 1 leg (12 matches) -> 1', R.boardMinLimit(13, 12, 1) === 1);
ok('... 8 teams, 2 legs (14 matches) -> 1; 14 teams, 2 legs (26 matches) -> 2', R.boardMinLimit(8, 12, 2) === 1 && R.boardMinLimit(14, 12, 2) === 2);
ok('league board options for 12 players: 4 or 10', R.leagueBoardOptions(12).join() === '4,10');
ok('default league points: 10 boards = 10 .. 5.5', R.defaultLeaguePoints(10).join() === '10,9.5,9,8.5,8,7.5,7,6.5,6,5.5');
ok('default playoff points: 12 players = 12 .. 6.5', R.defaultPlayoffPoints(12).join() === '12,11.5,11,10.5,10,9.5,9,8.5,8,7.5,7,6.5');
ok('roster check: 5 teams of 12 pass with team size 12 and 5 teams', R.validateRoster(rosterRows('x', 5, 12), { teamSize: 12, nTeams: 5 }) === null);
ok('roster check: 5 teams of 12 fail the default team size (6)', /needs exactly 6 players: 3 A\/B and 3 C\/D/.test(R.validateRoster(rosterRows('x', 5, 12))));
ok('roster check: a team of 11 fails', /Team 03 needs exactly 12 players: 6 A\/B and 6 C\/D/.test(R.validateRoster(rosterRows('x', 5, 12).filter(r => !(r.team === 'Team 03' && r.name === 'T03-P12')), { teamSize: 12 })));
ok('roster check: 7 A/B and 5 C/D fails', /exactly 12 players: 6 A\/B and 6 C\/D/.test(R.validateRoster(rosterRows('x', 5, 12, (r, t, k) => { if (t === 2 && k === 7) r.pot = 'A'; }), { teamSize: 12 })));
ok('roster check: 4 teams, but the season has 5', /This season has 5 teams, but the roster has 4/.test(R.validateRoster(rosterRows('x', 4, 12), { teamSize: 12, nTeams: 5 })));

// ---------------------------------------------------------------- demo store (browser-only) mirrors the database
const demoRoster = (n, size, tag) => rosterRows(tag, n, size);
{
  const store = demoStore(), msg = async f => { try { await f(); return null; } catch (e) { return e.message; } };
  const mkFix = (season_id, teams, legs) => {
    const rr = R.roundRobin(teams.length, legs);
    return [rr.flatMap((m, r) => m.map((x, i) => ({ season_id, round: r, slot: i, home_team: teams[x.h].id, away_team: teams[x.a].id, colour: 1 }))),
      rr.map((_, r) => ({ season_id, round: r, day1: '2030-01-01', day2: '2030-01-02' }))];
  };
  const s5 = await store.createSeason({ name: 'D5', slug: 'd5', team_size: 12, n_teams: 5, board_min: 0 });
  ok('demo: 12 players, 5 teams: 4 league boards, 12 playoff points', s5.team_size === 12 && s5.n_teams === 5 && s5.league_boards === 4 && s5.playoff_board_points.join() === '12,11.5,11,10.5,10,9.5,9,8.5,8,7.5,7,6.5');
  const s10 = await store.createSeason({ name: 'D10', slug: 'd10', team_size: 12, n_teams: 7, legs: 2, league_boards: 10, board_min: 1 });
  ok('demo: 12 players, 10 league boards: league points 10 .. 5.5', s10.league_boards === 10 && s10.board_points.join() === '10,9.5,9,8.5,8,7.5,7,6.5,6,5.5');
  ok('demo: 6 and 8 league boards refused for 12 players', /League boards must be 4 or 10 for 12 players/.test(await msg(() => store.createSeason({ name: 'X', slug: 'x1', team_size: 12, league_boards: 6 })))
    && /League boards must be 4 or 10 for 12 players/.test(await msg(() => store.createSeason({ name: 'X', slug: 'x2', team_size: 12, league_boards: 8 }))));
  ok('demo: 14 players refused', /even, from 4 to 12/.test(await msg(() => store.createSeason({ name: 'X', slug: 'x3', team_size: 14 }))));

  // Season of 7 teams x 12, 2 legs: limit 1.
  ok('demo: roster of 6 players per team refused', /exactly 12 players: 6 A\/B and 6 C\/D/.test(await msg(() => store.importRoster(s10.id, demoRoster(7, 6, 'q')))));
  ok('demo: roster of 6 teams refused (season has 7)', /This season has 7 teams, but the roster has 6/.test(await msg(() => store.importRoster(s10.id, demoRoster(6, 12, 'q')))));
  await store.importRoster(s10.id, demoRoster(7, 12, 'q'));
  let st = await store.loadSeason(s10.id);
  let [rows, rounds] = mkFix(s10.id, st.teams, 2);
  await store.createFixtures(rows, rounds);
  st = await store.loadSeason(s10.id);
  ok('demo: 7 teams, 2 legs: 14 rounds of 3 matches, 7 teams of 12', st.fixtures.length === 14 && st.fixtures.every(m => m.length === 3) && st.teams.length === 7 && st.teams.every(t => t.players.length === 12));
  await store.updateSeason(s10.id, { board_min: 2 });
  ok('demo: start refused with minimum 2 (limit + 1); names the highest possible, 1', /highest possible minimum is 1/.test(await msg(() => store.startSeason(s10.id)) || ''));
  await store.updateSeason(s10.id, { board_min: 1 });
  ok('demo: start accepted with minimum 1 (the limit)', (await msg(() => store.startSeason(s10.id))) === null);
  ok('demo: shape fixed after the start', /fixed once the season starts/.test(await msg(() => store.updateSeason(s10.id, { team_size: 10 })) || ''));

  // Season of 5 teams x 12, 1 leg: limit 0.
  await store.importRoster(s5.id, demoRoster(5, 12, 'r'));
  st = await store.loadSeason(s5.id);
  [rows, rounds] = mkFix(s5.id, st.teams, 1);
  await store.createFixtures(rows, rounds);
  st = await store.loadSeason(s5.id);
  ok('demo: 5 teams: 5 rounds of 2 matches, one team rests in each', st.fixtures.length === 5 && st.fixtures.every((m, r) => m.length === 2 && R.resting(st, r).length === 1));
  await store.updateSeason(s5.id, { board_min: 1 });
  ok('demo: start refused with minimum 1 when the limit is 0', /highest possible minimum is 0/.test(await msg(() => store.startSeason(s5.id)) || ''));
  await store.updateSeason(s5.id, { board_min: 0 });
  ok('demo: start accepted with minimum 0', (await msg(() => store.startSeason(s5.id))) === null);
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
const ORG = 'org@example.test';
await db.exec(`insert into hosts (email, permanent) values ('${ORG}', true)`);
await as(ORG);

const sid = async slug => (await q('select id from seasons where slug=$1', [slug]))[0].id;
const addFixtures = async (id, legs, dayOffset = 2) => {
  const teams = await q('select id, name from teams where season_id=$1 order by name', [id]), rr = R.roundRobin(teams.length, legs);
  for (const [r, m] of rr.entries()) {
    await db.query('insert into rounds (season_id, round, day1, day2) values ($1,$2,current_date + $3::int,current_date + $4::int)', [id, r, dayOffset, dayOffset + 1]);
    for (const [i, f] of m.entries())
      await db.query('insert into fixtures (season_id, round, slot, home_team, away_team, colour) values ($1,$2,$3,$4,$5,$6)', [id, r, i, teams[f.h].id, teams[f.a].id, (r + i) % 2 ? 1 : 2]);
  }
  return teams;
};
const pidOf = async li => (await q('select id from people where lichess=$1', [li]))[0].id;
const loadState = async id => {
  await su();
  const d = x => (x instanceof Date ? x.toISOString().slice(0, 10) : x), ts = x => (x instanceof Date ? x.toISOString() : x);
  const season = (await q('select * from seasons where id=$1', [id]))[0];
  const fixtures = await q('select * from fixtures where season_id=$1', [id]), fids = fixtures.map(f => f.id);
  const inF = t => q(`select * from ${t} where fixture_id = any($1::uuid[])`, [fids]);
  return buildState({
    season, fixtures, teams: await q('select * from teams where season_id=$1', [id]),
    players: await q("select sp.team_id, sp.pot, sp.left_round, sp.left_reason, sp.joined_round, json_build_object('id',p.id,'name',p.name,'lichess',p.lichess) person from season_players sp join people p on p.id=sp.person_id where sp.season_id=$1", [id]),
    rounds: (await q('select * from rounds where season_id=$1', [id])).map(x => ({ ...x, day1: d(x.day1), day2: d(x.day2) })),
    submitted: (await q('select * from submitted_lineups($1)', [id])).map(x => ({ ...x, submitted_at: ts(x.submitted_at) })),
    lineups: await inF('lineups'), substitutions: await inF('substitutions'), results: await inF('results'), slots: await inF('slots'),
    bonus: await q('select * from bonus where season_id=$1', [id]), tiebreaks: await inF('tiebreaks'), destiny: await inF('destiny_swaps'),
    replacements: await q('select * from replacements where season_id=$1', [id]),
  });
};

// ---- season settings: constraints and defaults for 12 players
await expectOk('db: team size 12 accepted', "insert into seasons (name, slug, team_size) values ('x','z12',12)");
ok('db: ... 4 league boards, league points 4 .. 2.5, playoff points 12 .. 6.5', (await q("select league_boards lb, board_points b, playoff_board_points p from seasons where slug='z12'"))
  .every(x => x.lb === 4 && x.b.map(Number).join() === '4,3.5,3,2.5' && x.p.map(Number).join() === '12,11.5,11,10.5,10,9.5,9,8.5,8,7.5,7,6.5'));
await expectOk('db: 12 players with 10 league boards accepted', "insert into seasons (name, slug, team_size, league_boards) values ('x','z10',12,10)");
ok('db: ... league points 10 .. 5.5', (await q("select board_points b from seasons where slug='z10'"))[0].b.map(Number).join() === '10,9.5,9,8.5,8,7.5,7,6.5,6,5.5');
await expectErr('db: 12 players with 6 league boards refused', "insert into seasons (name, slug, team_size, league_boards) values ('x','z6',12,6)", [], /seasons_league_boards_check|check constraint/);
await expectErr('db: 12 players with 8 league boards refused', "insert into seasons (name, slug, team_size, league_boards) values ('x','z8',12,8)", [], /seasons_league_boards_check|check constraint/);
await expectErr('db: team size 14 refused', "insert into seasons (name, slug, team_size) values ('x','z14',14)", [], /seasons_team_size_check|check constraint/);
await expectErr('db: 12 playoff points needed for 12 players', "insert into seasons (name, slug, team_size, playoff_board_points) values ('x','zp',12,'{6,5,4,3,2,1}')", [], /seasons_playoff_check|check constraint/);
await db.exec("delete from seasons where slug in ('z12','z10')");

// ================================================================ season A: 5 teams x 12 players, 1 leg, 4 boards, byes
await db.exec("insert into seasons (name, slug, n_teams, team_size, legs, board_min) values ('A','sa',5,12,1,0)");
const A = await sid('sa');
await expectErr('db: A roster of 4 teams refused (season has 5)', 'select import_roster($1,$2::jsonb)', [A, JSON.stringify(rosterRows('a', 4, 12))], /This season has 5 teams, but the roster has 4/);
await expectErr('db: A roster with 6 players per team refused', 'select import_roster($1,$2::jsonb)', [A, JSON.stringify(rosterRows('a', 5, 6))], /Each team needs exactly 12 players: 6 A\/B and 6 C\/D/);
await expectErr('db: A roster with a team of 11 refused', 'select import_roster($1,$2::jsonb)', [A, JSON.stringify(rosterRows('a', 5, 12).filter(r => r.name !== 'T04-P12'))], /Each team needs exactly 12 players/);
await expectErr('db: A roster with 7 A/B and 5 C/D refused', 'select import_roster($1,$2::jsonb)', [A, JSON.stringify(rosterRows('a', 5, 12, (r, t, k) => { if (t === 2 && k === 7) r.pot = 'B'; }))], /6 A\/B and 6 C\/D/);
ok('db: refused imports leave no teams behind', (await q('select count(*)::int c from teams where season_id=$1', [A]))[0].c === 0);
await expectOk('db: A roster of 5 teams x 12 accepted', 'select import_roster($1,$2::jsonb)', [A, JSON.stringify(rosterRows('a', 5, 12))]);
ok('db: A has 5 teams and 60 players, 30 from A/B and 30 from C/D', (await q('select count(*)::int c from teams where season_id=$1', [A]))[0].c === 5
  && (await q("select count(*)::int c, count(*) filter (where pot in ('A','B'))::int ab from season_players where season_id=$1", [A]))[0].c === 60
  && (await q("select count(*) filter (where pot in ('A','B'))::int ab from season_players where season_id=$1", [A]))[0].ab === 30);
const aTeams = await addFixtures(A, 1);
{
  const rounds = (await q('select count(*)::int c from rounds where season_id=$1', [A]))[0].c, fx = (await q('select count(*)::int c from fixtures where season_id=$1', [A]))[0].c;
  ok('db: A has 5 rounds and 10 fixtures (2 per round)', rounds === 5 && fx === 10);
  const per = await q('select t.id, (select count(*)::int from fixtures f where f.home_team=t.id or f.away_team=t.id) c, (select count(distinct f.round)::int from fixtures f where f.home_team=t.id or f.away_team=t.id) r from teams t where t.season_id=$1', [A]);
  ok('db: A: every team plays 4 matches in 4 different rounds (leagueMatches = 4)', per.every(x => x.c === 4 && x.r === 4) && R.leagueMatches(5, 1) === 4);
  const rest = await q(`select distinct f.round, (select t.id from teams t where t.season_id=$1 and not exists (select 1 from fixtures g where g.season_id=$1 and g.round=f.round and (g.home_team=t.id or g.away_team=t.id))) rt from fixtures f where f.season_id=$1 order by 1`, [A]);
  ok('db: A: one team rests in each round, and each team rests exactly once', rest.length === 5 && new Set(rest.map(x => x.rt)).size === 5);
  const pairs = await q(`select count(*)::int c from (select distinct least(home_team, away_team) a, greatest(home_team, away_team) b from fixtures where season_id=$1) x`, [A]);
  ok('db: A: every pair of teams meets once (10 pairs)', pairs[0].c === 10);
}
await db.query('update seasons set board_min=1 where id=$1', [A]);
await expectErr('db: A start refused with minimum 1 (4 matches, 12 players: highest possible minimum is 0)', 'select start_season($1)', [A], /minimum of 1 games per board.*4 league matches with 12 players.*highest possible minimum is 0/);
ok('db: A is still in setup after the refused start', (await q('select status from seasons where id=$1', [A]))[0].status === 'setup');
await db.query('update seasons set board_min=0 where id=$1', [A]);
await expectOk('db: A start accepted with minimum 0', 'select start_season($1)', [A]);
await expectErr('db: A team size is fixed once the season starts', 'update seasons set team_size=10 where id=$1', [A], /fixed once the season starts/);
await expectErr('db: A board minimum is fixed once the season starts', 'update seasons set board_min=1 where id=$1', [A], /fixed once the season starts/);

// Lineups of 4 boards, 2 A/B + 2 C/D, for every match. Team t plays matches in round order (ordinal m); players of a lineup rotate.
const aPlayers = {};
for (let t = 1; t <= 5; t++) { aPlayers[t] = []; for (let k = 1; k <= 12; k++) aPlayers[t].push(await pidOf(`a_t${nn(t)}_p${nn(k)}`)); }
const aFix = await q('select * from fixtures where season_id=$1 order by round, slot', [A]);
const tn = (teams, id) => teams.findIndex(x => x.id === id) + 1;   // team number 1..n by name order
const aLineup = (t, m) => [aPlayers[t][m % 6], aPlayers[t][6 + (m + 2) % 6], aPlayers[t][(m + 1) % 6], aPlayers[t][6 + (m + 3) % 6]];
{
  const ord = {}, subm = async (f, tNum, boards) => { await as(`a-t${nn(tNum)}@example.test`); return err('select submit_lineup($1,$2,$3::uuid[])', [f.id, aTeams[tNum - 1].id, boards]); };
  let allOk = true, firstErr = null;
  for (const f of aFix) for (const id of [f.home_team, f.away_team]) {
    const t = tn(aTeams, id), m = ord[t] = (ord[t] ?? -1) + 1, e = await subm(f, t, aLineup(t, m));
    if (e) { allOk = false; firstErr ||= `team ${t} match ${m}: ${e}`; }
  }
  ok('db: A: 20 lineups of 4 boards (2 A/B + 2 C/D) accepted, one per team and match', allOk, firstErr);
  const f0 = aFix[0], t1 = tn(aTeams, f0.home_team);
  ok('db: A: a lineup of 12 players refused (4 boards)', /Pick a player for all 4 boards/.test(await subm(aFix.find(f => f.home_team === f0.home_team && f.id !== f0.id) || aFix[1], t1, aPlayers[t1]) || ''));
}
await su();
ok('db: A: 20 lineups stored, each with 4 boards', (await q('select count(*)::int c, min(cardinality(boards))::int mn, max(cardinality(boards))::int mx from lineups l join fixtures f on f.id=l.fixture_id where f.season_id=$1', [A]))
  .every(x => x.c === 20 && x.mn === 4 && x.mx === 4));

// Results: outcome of board b in the n-th fixture. 4 boards.
const outcome = (n, b) => ['H', 'D', 'A'][(n * 7 + b * 3 + (b >> 1)) % 3];
await as(ORG);
{
  let bad = null;
  for (const [n, f] of aFix.entries()) for (let b = 0; b < 4; b++) { const e = await err('select report_result($1,$2,$3)', [f.id, b, outcome(n, b)]); if (e) bad ||= `fixture ${n} board ${b}: ${e}`; }
  ok('db: A: 40 results (10 matches x 4 boards) recorded by the host', bad === null, bad);
  await expectErr('db: A: a result on board 5 refused (4 league boards)', 'select report_result($1,4,$2)', [aFix[0].id, 'H'], /Pick a board/);
}
await su();
await db.query('update rounds set closed=true where season_id=$1', [A]);
{
  const LG = await loadState(A), bp = R.defaultLeaguePoints(4);
  ok('state A: 12 players, 5 teams, 1 leg, 4 league boards, 4 board points', LG.season.teamSize === 12 && LG.season.nTeams === 5 && LG.season.legs === 1 && LG.season.leagueBoards === 4 && LG.season.bp.join() === bp.join());
  ok('state A: 5 rounds; each team has one round without a fixture (bye)', LG.fixtures.length === 5 && LG.fixtures.every((m, r) => m.length === 2 && R.resting(LG, r).length === 1)
    && LG.teams.every((_, t) => LG.fixtures.filter((_, r) => R.resting(LG, r).includes(t)).length === 1));
  ok('state A: every team has 12 players, 6 A/B and 6 C/D', LG.teams.every(T => T.players.length === 12 && T.players.filter(p => R.grp(p) === 'AB').length === 6));
  // Expected standings from the result pattern, computed independently.
  const exp = LG.teams.map(T => ({ name: T.name, P: 0, W: 0, D: 0, L: 0, BP: 0 }));
  const nameOf = id => aTeams.find(x => x.id === id).name;
  aFix.forEach((f, n) => {
    const h = exp.find(x => x.name === nameOf(f.home_team)), a = exp.find(x => x.name === nameOf(f.away_team));
    let sh = 0, sa = 0;
    for (let b = 0; b < 4; b++) { const o = outcome(n, b); if (o === 'H') sh += bp[b]; else if (o === 'A') sa += bp[b]; else { sh += bp[b] / 2; sa += bp[b] / 2; } }
    h.P++; a.P++; h.BP += sh; a.BP += sa;
    if (sh > sa) { h.W++; a.L++; } else if (sh < sa) { a.W++; h.L++; } else { h.D++; a.D++; }
  });
  const S = R.standings(LG);
  ok('state A: all 5 teams have played 4 matches', S.every(x => x.P === 4));
  ok('state A: standings match the independent computation (P, W, D, L, board points, team points)', S.every(x => { const e = exp.find(y => y.name === x.name);
    return x.P === e.P && x.W === e.W && x.D === e.D && x.L === e.L && x.BP === e.BP && x.Pts === e.BP && x.bonus === 0 && x.pen === 0; }), JSON.stringify(S.map(x => [x.name, x.P, x.W, x.D, x.L, x.BP, x.Pts])));
  ok('state A: board points over all teams = 10 matches x 13', sum(S.map(x => x.BP)) === 10 * sum(bp) && sum(bp) === 13);
  ok('state A: wins = losses, draws are even', sum(S.map(x => x.W)) === sum(S.map(x => x.L)) && sum(S.map(x => x.D)) % 2 === 0 && sum(S.map(x => x.W + x.L + x.D)) === 20);
  ok('state A: standings sorted by team points, highest first', S.every((x, k) => k === 0 || S[k - 1].Pts >= x.Pts));
  ok('state A: match score of the first fixture = board points of its 4 results', (() => { const s = R.matchScore(LG, 0, 0), b = bp; let h = 0; for (let k = 0; k < 4; k++) { const o = outcome(0, k); h += o === 'H' ? b[k] : o === 'D' ? b[k] / 2 : 0; } return s.done && s.h === h && s.h + s.a === 13; })());
  // board minimum 0: no warning about boards, whatever the lineups
  ok('state A: board minimum 0: coverage has no warning for any team', LG.teams.every((_, t) => R.coverage(LG, t).warn.length === 0 && R.coverage(LG, t).R === 0));
  ok('state A: Joker walk: no rule error in any lineup (bye rounds skipped)', LG.teams.every((_, t) => !R.walk(LG, t).errs.some(Boolean)));
}

// ================================================================ season B: 7 teams x 12 players, 2 legs, 10 boards
await as(ORG);
await db.exec("insert into seasons (name, slug, n_teams, team_size, legs, league_boards, board_min) values ('B','sb',7,12,2,10,2)");
const B = await sid('sb');
ok('db: B has 10 board points 10 .. 5.5 and 12 playoff points', (await q('select board_points b, playoff_board_points p from seasons where id=$1', [B]))
  .every(x => x.b.map(Number).join() === '10,9.5,9,8.5,8,7.5,7,6.5,6,5.5' && x.p.length === 12));
await expectErr('db: B roster of 6 teams refused (season has 7)', 'select import_roster($1,$2::jsonb)', [B, JSON.stringify(rosterRows('b', 6, 12))], /This season has 7 teams, but the roster has 6/);
await expectErr('db: B roster of 8 teams refused (season has 7)', 'select import_roster($1,$2::jsonb)', [B, JSON.stringify(rosterRows('b', 8, 12))], /This season has 7 teams, but the roster has 8/);
await expectOk('db: B roster of 7 teams x 12 accepted', 'select import_roster($1,$2::jsonb)', [B, JSON.stringify(rosterRows('b', 7, 12))]);
const bTeams = await addFixtures(B, 2);
{
  const rounds = (await q('select count(*)::int c from rounds where season_id=$1', [B]))[0].c, fx = (await q('select count(*)::int c from fixtures where season_id=$1', [B]))[0].c;
  ok('db: B has 14 rounds (7 per leg) and 42 fixtures (3 per round)', rounds === 14 && fx === 42 && R.leagueRounds(7, 2) === 14);
  const per = await q('select (select count(*)::int from fixtures f where f.home_team=t.id or f.away_team=t.id) c from teams t where t.season_id=$1', [B]);
  ok('db: B: every team plays 12 matches = legs x (teams - 1)', per.every(x => x.c === 12) && R.leagueMatches(7, 2) === 12);
  const home = await q('select count(*)::int c from fixtures a join fixtures b on a.home_team=b.away_team and a.away_team=b.home_team and a.round + 7 = b.round and a.season_id=b.season_id where a.season_id=$1 and a.round < 7', [B]);
  ok('db: B: every leg 1 match has its mirror 7 rounds later with home and away swapped (21)', home[0].c === 21);
  const rest = await q(`select f.round, (select count(*)::int from teams t where t.season_id=$1 and not exists (select 1 from fixtures g where g.season_id=$1 and g.round=f.round and (g.home_team=t.id or g.away_team=t.id))) r from (select distinct round from fixtures where season_id=$1) f`, [B]);
  ok('db: B: one team rests in each of the 14 rounds', rest.length === 14 && rest.every(x => x.r === 1));
}
// Board minimum: limit = floor(12 / 12) = 1.
await expectErr('db: B start refused with minimum 2 (limit + 1): highest possible minimum is 1', 'select start_season($1)', [B], /minimum of 2 games per board.*12 league matches with 12 players.*highest possible minimum is 1/);
ok('db: B is still in setup after the refused start', (await q('select status from seasons where id=$1', [B]))[0].status === 'setup');
await db.query('update seasons set board_min=1 where id=$1', [B]);
await expectOk('db: B start accepted with minimum 1 (the limit); season A completes', 'select start_season($1)', [B]);
ok('db: B is active, A is completed', (await q("select slug, status from seasons where slug in ('sa','sb') order by slug")).map(x => x.status).join() === 'completed,active');

const bPlayers = {};
for (let t = 1; t <= 7; t++) { bPlayers[t] = []; for (let k = 1; k <= 12; k++) bPlayers[t].push(await pidOf(`b_t${nn(t)}_p${nn(k)}`)); }
const bFix = await q('select * from fixtures where season_id=$1 order by round, slot', [B]);
// Lineup of team t in its m-th match (m = 0..11): 5 A/B + 5 C/D. e = m % 2, k = floor(m / 2). Board 2c+e gets A/B player (k+1+c) % 6,
// board 2c+1-e gets C/D player 6 + (k+1+c) % 6. Each player then plays every one of the 10 boards exactly once over the 12 matches.
const latin = (t, m) => {
  const e = m % 2, k = m >> 1, L = Array(10);
  for (let c = 0; c < 5; c++) { L[2 * c + e] = bPlayers[t][(k + 1 + c) % 6]; L[2 * c + 1 - e] = bPlayers[t][6 + (k + 1 + c) % 6]; }
  return L;
};
// Team 7 fields the same 10 players in every match (players 6 and 12 never play): its board minimum is not reached.
const same = t => [0, 6, 1, 7, 2, 8, 3, 9, 4, 10].map(i => bPlayers[t][i]);
const bSub = async (f, t, boards) => { await as(`b-t${nn(t)}@example.test`); return err('select submit_lineup($1,$2,$3::uuid[])', [f.id, bTeams[t - 1].id, boards]); };
{
  const ord = {}, last = {};
  bFix.forEach(f => [f.home_team, f.away_team].forEach(id => { last[tn(bTeams, id)] = f.id; }));
  let allOk = true, firstErr = null, checked = false;
  for (const f of bFix) for (const id of [f.home_team, f.away_team]) {
    const t = tn(bTeams, id), m = ord[t] = (ord[t] ?? -1) + 1, L = t === 7 ? same(t) : latin(t, m);
    if (t === 1 && m === 0) {
      ok('db: B: a lineup of 4 boards refused (season has 10 league boards)', /Pick a player for all 10 boards/.test(await bSub(f, 1, L.slice(0, 4)) || ''));
      ok('db: B: a lineup with an empty board refused', /Pick a player for all 10 boards/.test(await bSub(f, 1, [...L.slice(0, 9), null]) || ''));
      ok('db: B: the same player on two boards refused', /same player is on two boards/.test(await bSub(f, 1, [L[0], ...L.slice(0, 9)]) || ''));
    }
    if (t === 1 && m === 11 && !checked) {
      checked = true;
      const jk = bPlayers[1].slice(0, 10);   // players 1-6 (6 A/B) + 7-10 (4 C/D): a Joker
      ok('db: B: a Joker (6 A/B + 4 C/D) in the 12th of 12 matches refused: by match 11 of 12', /Joker must be used by match 11 of 12/.test(await bSub(f, 1, jk) || ''));
    }
    const e = await bSub(f, t, L);
    if (e) { allOk = false; firstErr ||= `team ${t} match ${m}: ${e}`; }
  }
  ok('db: B: 84 lineups of 10 boards (5 A/B + 5 C/D) accepted, one per team and match', allOk, firstErr);
}
await su();
ok('db: B: 84 lineups stored, each with 10 boards', (await q('select count(*)::int c, min(cardinality(boards))::int mn, max(cardinality(boards))::int mx from lineups l join fixtures f on f.id=l.fixture_id where f.season_id=$1', [B]))
  .every(x => x.c === 84 && x.mn === 10 && x.mx === 10));

await as(ORG);
{
  let bad = null;
  for (const [n, f] of bFix.entries()) for (let b = 0; b < 10; b++) { const e = await err('select report_result($1,$2,$3)', [f.id, b, outcome(n, b)]); if (e) bad ||= `fixture ${n} board ${b}: ${e}`; }
  ok('db: B: 420 results (42 matches x 10 boards) recorded by the host', bad === null, bad);
  await expectErr('db: B: a result on board 11 refused (10 league boards)', 'select report_result($1,10,$2)', [bFix[0].id, 'H'], /Pick a board/);
}
await su();
await db.query('update rounds set closed=true where season_id=$1', [B]);
{
  const LG = await loadState(B), bp = R.defaultLeaguePoints(10);
  ok('state B: 12 players, 7 teams, 2 legs, 10 league boards', LG.season.teamSize === 12 && LG.season.nTeams === 7 && LG.season.legs === 2 && LG.season.leagueBoards === 10 && LG.season.bp.join() === bp.join());
  ok('state B: 14 rounds, 3 matches each; one team rests in every round and each team rests twice (once per leg)', LG.fixtures.length === 14 && LG.fixtures.every((m, r) => m.length === 3 && R.resting(LG, r).length === 1)
    && LG.teams.every((_, t) => LG.fixtures.filter((_, r) => R.resting(LG, r).includes(t)).length === 2));
  const nameOf = id => bTeams.find(x => x.id === id).name;
  const exp = LG.teams.map(T => ({ name: T.name, P: 0, W: 0, D: 0, L: 0, BP: 0 }));
  bFix.forEach((f, n) => {
    const h = exp.find(x => x.name === nameOf(f.home_team)), a = exp.find(x => x.name === nameOf(f.away_team));
    let sh = 0, sa = 0;
    for (let b = 0; b < 10; b++) { const o = outcome(n, b); if (o === 'H') sh += bp[b]; else if (o === 'A') sa += bp[b]; else { sh += bp[b] / 2; sa += bp[b] / 2; } }
    h.P++; a.P++; h.BP += sh; a.BP += sa;
    if (sh > sa) { h.W++; a.L++; } else if (sh < sa) { a.W++; h.L++; } else { h.D++; a.D++; }
  });
  const S = R.standings(LG);
  ok('state B: every team has played 12 matches', S.every(x => x.P === 12));
  ok('state B: standings match the independent computation (P, W, D, L, board points, team points)', S.every(x => { const e = exp.find(y => y.name === x.name);
    return x.P === e.P && x.W === e.W && x.D === e.D && x.L === e.L && x.BP === e.BP && x.Pts === e.BP && x.bonus === 0 && x.pen === 0; }), JSON.stringify(S.map(x => [x.name, x.P, x.W, x.D, x.L, x.BP, x.Pts])));
  ok('state B: board points over all teams = 42 matches x 77.5 = 3255', sum(S.map(x => x.BP)) === 3255 && sum(bp) === 77.5);
  ok('state B: every match gives 77.5 board points in total', LG.fixtures.every((m, r) => m.every((_, i) => { const s = R.matchScore(LG, r, i); return s.done && s.h + s.a === 77.5; })));
  ok('state B: standings sorted by team points, highest first', S.every((x, k) => k === 0 || S[k - 1].Pts >= x.Pts));
  ok('state B: no rule error in the Joker walk of any team (bye rounds skipped)', LG.teams.every((_, t) => !R.walk(LG, t).errs.some(Boolean)));
  const pb = R.playerBoard(LG);
  ok('state B: the player leaderboard has 82 players with games (team 7 fields 10 of its 12)', pb.length === 82 && pb.every(x => x.G > 0));
  ok('state B: leaderboard board points add up to the league board points of all teams', sum(pb.map(x => x.BP)) === 3255, String(sum(pb.map(x => x.BP))));

  // Board minimum 1 at the end of the season: every player of teams 1-6 played each of the 10 boards once; team 7 did not.
  ok('state B: board minimum is 1', LG.season.boardMin === 1);
  ok('state B: teams 1-6: every one of the 12 players played each of the 10 boards once; nothing needed, no warning', LG.teams.slice(0, 6).every((T, t) => { const c = R.coverage(LG, t);
    return c.R === 0 && c.warn.length === 0 && T.players.every(p => c.c[p.id].length === 10 && c.c[p.id].every(v => v === 1) && c.need[p.id].every(v => v === 0)); }));
  ok('state B: teams 1-6: 12 matches counted, none left', LG.teams.slice(0, 6).every((_, t) => R.coverage(LG, t).R === 0));
  const c7 = R.coverage(LG, 6), p7 = LG.teams[6].players;
  ok('state B: team 7 (same 10 players every match) is flagged: the two idle players still need 10 games each', c7.R === 0
    && c7.warn.some(w => /T07-P06 still needs B1, B2, B3, B4, B5, B6, B7, B8, B9, B10, but only 0 matches left/.test(w))
    && c7.warn.some(w => /T07-P12 still needs/.test(w)) && sum(p7.map(p => sum(c7.need[p.id]))) > 0, JSON.stringify(c7.warn));
  ok('state B: team 7: each of the 10 regulars played their 10 boards 12 times over, so each board has 12 games in total', [...Array(10).keys()].every(b => sum(p7.map(p => c7.c[p.id][b])) === 12));
  ok('state B: team 7: a warning for each of the 10 boards and for each of the 12 players', c7.warn.filter(w => /^Board \d+: the players still need/.test(w)).length === 10 && c7.warn.filter(w => /still needs/.test(w)).length === 12, JSON.stringify(c7.warn));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
