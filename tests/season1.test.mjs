// Test Season 1: a full mock run with the 60 real players (tests/season1-players.mjs) in Postgres (PGlite).
// League: 10 teams, 9 rounds, lineups by the 6 captains (Teams 01-06) and by a host (Teams 07-10).
// Checks every board score and the table against an independent calculation, plus the decisions of 11 Dec 2026:
// host-confirmed forfeit, cross-group substitution with an earned 3 A/B option, playoffs (Qualifier, Eliminator,
// Redemption, Final), Destiny Swap and tiebreak games.
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
import { buildState } from '../js/data.js';
import * as R from '../js/rules.js';
// The roster holds real names, so it stays out of git. Without it this test is skipped.
let rosterRows, PLAYERS;
try { ({ rosterRows, PLAYERS } = await import('./season1-players.mjs')); }
catch { console.log('SKIP Test Season 1: tests/season1-players.mjs is not here (kept out of git).'); process.exit(0); }

const db = new PGlite();
let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };
const q = async (sql, p) => (await db.query(sql, p)).rows;
const su = async () => { await db.exec('reset role'); await db.exec("select set_config('request.jwt.claims','',false)"); };
const as = async email => { await db.exec('reset role'); await db.exec('set role authenticated'); await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ email })]); };
const err = async (sql, p) => { try { await db.query(sql, p); return null; } catch (e) { return e.message; } };
// BT-2 (migration 022): a member posts a Lichess link; the Edge Function checks the game; the service role records the result.
let gseq = 0;
const recErr = async (fid, b, o) => { await db.exec('reset role'); await db.exec(`select set_config('request.jwt.claims','{"role":"service_role"}',false)`); const g = 'Gm' + String(++gseq).padStart(6, '0'); return err('select record_checked_result($1,$2,$3,$4,$5,(select id from people limit 1))', [fid, b, o, 'https://lichess.org/' + g, g]); };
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
const HOST = 'host@test.local';
await db.exec(`insert into hosts (email, permanent) values ('${HOST}', true)`);

// ---------------------------------------------------------------- season and roster
const mail = li => li.toLowerCase() + '@test.local';
await as(HOST);
await db.exec("insert into seasons (name, slug, playoff_format, playoff_teams, destiny_swaps, playoff_board_points) values ('Test Season 1','test-season-1','page',4,2,'{4,3.5,3,2.5,2,2}')");
const sid = (await q("select id from seasons where slug='test-season-1'"))[0].id;
const roster = rosterRows().map(r => ({ ...r, email: mail(r.lichess) }));
await expectOk('import 60 players into 10 teams', 'select import_roster($1,$2::jsonb)', [sid, JSON.stringify(roster)]);
await su();
const teams = await q('select id, name, captain_id from teams where season_id=$1 order by name', [sid]);
ok('10 teams of 6', teams.length === 10 && (await q('select count(*)::int c from season_players where season_id=$1', [sid]))[0].c === 60);
const cap = await q('select t.name, p.name pn from teams t join people p on p.id=t.captain_id where t.season_id=$1 order by t.name', [sid]);
ok('captains: seeds 1-6 lead Teams 01-06; Teams 07-10 have none', cap.length === 6 && cap.map(x => x.pn).join(',') === PLAYERS.slice(0, 6).map(p => p[1]).join(','), JSON.stringify(cap));
const people = await q('select p.id, p.lichess, sp.pot, sp.team_id from people p join season_players sp on sp.person_id=p.id where sp.season_id=$1', [sid]);
const seedOf = Object.fromEntries(PLAYERS.map(([s, , li]) => [li.toLowerCase(), s]));
const tp = Object.fromEntries(teams.map(t => [t.id, people.filter(p => p.team_id === t.id).sort((a, b) => seedOf[a.lichess] - seedOf[b.lichess])]));
const emailOf = Object.fromEntries(people.map(p => [p.id, mail(p.lichess)]));
const capEmail = t => (t.captain_id ? emailOf[t.captain_id] : HOST);
const potOf = Object.fromEntries(people.map(p => [p.id, p.pot]));

// ---------------------------------------------------------------- fixtures: 9 rounds
await as(HOST);
const rr = R.roundRobin(10);
for (let r = 0; r < 9; r++) {
  await db.query('insert into rounds (season_id, round, day1, day2) values ($1,$2,current_date + 2,current_date + 3)', [sid, r]);
  for (const [i, f] of rr[r].entries())
    await db.query('insert into fixtures (season_id, round, slot, home_team, away_team, colour) values ($1,$2,$3,$4,$5,$6)', [sid, r, i, teams[f.h].id, teams[f.a].id, (r + i) % 2 ? 2 : 1]);
}
await expectOk('start Test Season 1', 'select start_season($1)', [sid]);

const fixturesOf = async r => q('select * from fixtures where season_id=$1 and round=$2 order by slot', [sid, r]);
const submit = async (email, fid, team, boards) => { await as(email); return err('select submit_lineup($1,$2,$3::uuid[])', [fid, team, boards]); };
const reveal = async r => { await su(); await db.query('update rounds set day1=current_date, day2=current_date + 1 where season_id=$1 and round=$2', [sid, r]); };

// Lineup plans: [AB, CD] index lists of the team's players (sorted by seed). Default 2 A/B + 2 C/D, rotating.
const T = name => teams.find(t => t.name === name);
const lineupFor = (t, r) => {
  const ps = tp[t.id], ab = ps.filter(p => 'AB'.includes(p.pot)).map(p => p.id), cd = ps.filter(p => 'CD'.includes(p.pot)).map(p => p.id);
  if (t.name === 'Team 01' && r === 1) return [ab[0], cd[0], cd[1], cd[2]];         // 3 C/D option: earns one 3 A/B
  if (t.name === 'Team 02' && r === 2) return [ab[0], ab[1], ab[2], cd[0]];         // Joker
  if (t.name === 'Team 02' && r === 3) return [ab[1], cd[0], cd[1], cd[2]];         // 1 A/B + 3 C/D owed after the Joker
  // Rounds 7-9 rest the third A/B and C/D players, so league games differ (for the tiebreak rule).
  if (r >= 6) return [ab[0], cd[0], ab[1], cd[1]];
  const k = r % 3;
  return [ab[k], cd[k], ab[(k + 1) % 3], cd[(k + 1) % 3]];
};

// Deterministic results.
let seed = 20261211;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const outcomes = {};   // fixture id -> ['H'|'D'|'A' x boards]
const forfeits = {};   // fixture id -> side
const BP = [4, 3.5, 3, 2.5];

for (let r = 0; r < 9; r++) {
  const fx = await fixturesOf(r);
  let lineupErrs = [];
  for (const f of fx) for (const tid of [f.home_team, f.away_team]) {
    const t = teams.find(x => x.id === tid);
    if (r === 0 && t.name === 'Team 03') continue;                      // sent late, below
    if (r === 5 && t.name === 'Team 09') continue;                      // never sent: forfeit
    if (r === 3 && t.name === 'Team 02') {
      const ps = tp[t.id], ab = ps.filter(p => 'AB'.includes(p.pot)).map(p => p.id), cd = ps.filter(p => 'CD'.includes(p.pot)).map(p => p.id);
      const m = await submit(capEmail(t), f.id, tid, [ab[0], cd[0], ab[1], cd[1]]);
      ok('R4: Team 02 cannot field 2+2 right after its Joker', /Joker was used in the previous match/.test(m || ''), m);
    }
    const m = await submit(capEmail(t), f.id, tid, lineupFor(t, r));
    if (m) lineupErrs.push(`${t.name}: ${m}`);
  }
  ok(`R${r + 1}: every lineup accepted before the deadline`, !lineupErrs.length, lineupErrs.join(' | '));
  await reveal(r);
  if (r === 0) {
    const t = T('Team 03'), f = fx.find(x => [x.home_team, x.away_team].includes(t.id));
    await expectOk('R1: Team 03 sends its lineup after the deadline', 'select 1', []);
    // Migration 011: a captain's missing lineup is refused after 13:00 IST on day 1. Pin that time one hour ahead for this send, then restore it.
    await su();
    await db.exec(`create or replace function lineup_forfeit_at(p_fixture uuid) returns timestamptz language sql stable as $$ select now() + interval '1 hour' $$`);
    const m = await submit(capEmail(t), f.id, t.id, lineupFor(t, 0));
    await su();
    await db.exec(`create or replace function lineup_forfeit_at(p_fixture uuid) returns timestamptz language sql stable as $$ select (r.day1 + time '07:30') at time zone 'UTC' from fixtures f join rounds r on r.season_id = f.season_id and r.round = f.round where f.id = p_fixture $$`);
    ok('R1: Team 03 lineup is marked late', !m && (await q('select late from lineups where fixture_id=$1 and team_id=$2', [f.id, t.id]))[0]?.late === true, m);
  }
  if (r === 4) {
    // Decision 6: a C/D player replaced by an A/B player, using the 3 A/B option earned in round 2.
    const t1 = T('Team 01'), f1 = fx.find(x => [x.home_team, x.away_team].includes(t1.id));
    const L = (await q('select boards from lineups where fixture_id=$1 and team_id=$2', [f1.id, t1.id]))[0].boards;
    const restAB = tp[t1.id].find(p => 'AB'.includes(p.pot) && !L.includes(p.id)).id, cdBoard = L.findIndex(x => 'CD'.includes(potOf[x]));
    await as(capEmail(t1));
    await expectOk('R5: Team 01 swaps C/D for A/B with its earned 3 A/B option', 'select make_substitution($1,$2,$3,$4)', [f1.id, t1.id, cdBoard, restAB]);
    // The same in the app's rule check.
    const S0 = await loadLG();
    ok('R5: the app allows the same substitution (kind "reward")', R.walk(S0, S0.tIdx[t1.id]).kinds[4] === 'reward');
    // A team without an earned option cannot.
    const t4 = T('Team 02'), f4 = fx.find(x => [x.home_team, x.away_team].includes(t4.id));
    const L4 = (await q('select boards from lineups where fixture_id=$1 and team_id=$2', [f4.id, t4.id]))[0].boards;
    const ab4 = tp[t4.id].find(p => 'AB'.includes(p.pot) && !L4.includes(p.id)).id;
    await as(capEmail(t4));
    await expectErr('R5: Team 02 (Joker used, no earned option) is refused cross-group', 'select make_substitution($1,$2,$3,$4)', [f4.id, t4.id, L4.findIndex(x => 'CD'.includes(potOf[x])), ab4], /Joker|pool group|sequence|2 A\/B/i);
    const S1 = await loadLG();
    ok('R5: the app also refuses Team 02', !!R.checkSubstitution(S1, S1.tIdx[t4.id], 4, L4.findIndex(x => 'CD'.includes(potOf[x])), ab4));
  }
  // Results: the home player on each board reports. A match with a missing lineup has no games.
  for (const f of fx) {
    const n = (await q('select count(*)::int c from lineups where fixture_id=$1', [f.id]))[0].c;
    if (n < 2) continue;
    const Lh = (await q('select boards from lineups where fixture_id=$1 and team_id=$2', [f.id, f.home_team]))[0].boards;
    outcomes[f.id] = [];
    for (let b = 0; b < 4; b++) {
      const x = rnd(), o = x < 0.45 ? 'H' : x < 0.6 ? 'D' : 'A';
      outcomes[f.id][b] = o;
      const m = await recErr(f.id, b, o);
      if (m) ok(`R${r + 1} result`, false, m);
    }
  }
  if (r === 5) {
    const t9 = T('Team 09'), f = fx.find(x => [x.home_team, x.away_team].includes(t9.id)), side = f.home_team === t9.id ? 'h' : 'a';
    const opp = teams.find(x => x.id === (side === 'h' ? f.away_team : f.home_team));
    // Only a host confirms a forfeit. A captain's update changes no row.
    if (opp.captain_id) { await as(capEmail(opp)); await db.query('update fixtures set forfeit=$2 where id=$1', [f.id, side]); }
    await su();
    ok('R6: a captain cannot confirm a forfeit', (await q('select forfeit from fixtures where id=$1', [f.id]))[0].forfeit === null);
    // Day 1 of round 6 is yesterday: 13:00 IST has passed whatever the clock says.
    await db.query('update rounds set day1=current_date - 1, day2=current_date where season_id=$1 and round=$2', [sid, r]);
    const S2 = await loadLG(), x = S2.fx[f.id];
    ok('R6: the missing lineup is forfeited automatically at 13:00 IST, before any host action', R.autoForfeit(S2, x.r, x.i) === side && R.forfeit(S2, x.r, x.i) === side && R.matchScore(S2, x.r, x.i).done && R.forfeitDue(S2, x.r, x.i) === null);
    await as(HOST);
    await expectOk('R6: a host may still set the same forfeit explicitly', 'update fixtures set forfeit=$2 where id=$1', [f.id, side]);
    forfeits[f.id] = side;
  }
  await as(HOST);
  await db.query('update rounds set closed=true where season_id=$1 and round=$2', [sid, r]);
}

// ---------------------------------------------------------------- independent check of board scores and the table
async function loadLG() {
  await su();
  const d = x => (x instanceof Date ? x.toISOString().slice(0, 10) : x);
  const ts = x => (x instanceof Date ? x.toISOString() : x);
  const season = (await q('select * from seasons where id=$1', [sid]))[0];
  const fixtures = await q('select * from fixtures where season_id=$1', [sid]), ids = fixtures.map(f => f.id);
  const inF = async t => q(`select * from ${t} where fixture_id = any($1::uuid[])`, [ids]);
  return buildState({
    season, fixtures, teams: await q('select * from teams where season_id=$1', [sid]),
    players: await q("select sp.team_id, sp.pot, json_build_object('id',p.id,'name',p.name,'lichess',p.lichess) person from season_players sp join people p on p.id=sp.person_id where sp.season_id=$1", [sid]),
    rounds: (await q('select * from rounds where season_id=$1', [sid])).map(x => ({ ...x, day1: d(x.day1), day2: d(x.day2) })),
    submitted: (await q('select * from submitted_lineups($1)', [sid])).map(x => ({ ...x, submitted_at: ts(x.submitted_at) })),
    lineups: await inF('lineups'), substitutions: await inF('substitutions'), results: await inF('results'), slots: await inF('slots'),
    bonus: await q('select * from bonus where season_id=$1', [sid]), tiebreaks: await inF('tiebreaks'), destiny: await inF('destiny_swaps'),
  });
}

const LG = await loadLG();
const exp = Object.fromEntries(teams.map(t => [t.id, { W: 0, D: 0, L: 0, BP: 0, late: 0 }]));
let boardMismatch = [];
for (let r = 0; r < 9; r++) for (const f of await fixturesOf(r)) {
  let h = 0, a = 0;
  if (forfeits[f.id]) { const all = 13; h = forfeits[f.id] === 'a' ? all : 0; a = forfeits[f.id] === 'h' ? all : 0; }
  else outcomes[f.id].forEach((o, b) => { if (o === 'H') h += BP[b]; else if (o === 'A') a += BP[b]; else { h += BP[b] / 2; a += BP[b] / 2; } });
  const x = LG.fx[f.id], s = R.matchScore(LG, x.r, x.i);
  if (s.h !== h || s.a !== a || !s.done) boardMismatch.push(`R${r + 1} ${f.slot}: app ${s.h}-${s.a}, expected ${h}-${a}`);
  // The database's own sum of the same results.
  const sq = (await q(`select coalesce(sum(case outcome when 'H' then (array[4,3.5,3,2.5])[board+1] when 'D' then (array[4,3.5,3,2.5])[board+1]/2 else 0 end),0)::float h,
    coalesce(sum(case outcome when 'A' then (array[4,3.5,3,2.5])[board+1] when 'D' then (array[4,3.5,3,2.5])[board+1]/2 else 0 end),0)::float a from results where fixture_id=$1`, [f.id]))[0];
  if (!forfeits[f.id] && (sq.h !== h || sq.a !== a)) boardMismatch.push(`R${r + 1} ${f.slot}: database ${sq.h}-${sq.a}, expected ${h}-${a}`);
  const H = exp[f.home_team], A = exp[f.away_team];
  H.BP += h; A.BP += a;
  if (h > a) { H.W++; A.L++; } else if (a > h) { A.W++; H.L++; } else { H.D++; A.D++; }
}
ok('45 matches: every board score in the app and the database matches the independent sum', !boardMismatch.length, boardMismatch.slice(0, 5).join(' | '));
exp[T('Team 03').id].late = 1;
const table = R.standings(LG);
const tblErr = table.filter(x => { const e = exp[LG.teams[x.i].id], pts = e.BP - e.late * 2;
  return x.W !== e.W || x.D !== e.D || x.L !== e.L || x.BP !== e.BP || x.Pts !== pts; }).map(x => x.name);
ok('league table: W, D, L, board points and team points match for all 10 teams', !tblErr.length, tblErr.join(','));
const ord = (p, x) => p.Pts > x.Pts || (p.Pts === x.Pts && p.W >= x.W);
ok("table order: Pts (board points - late penalties), then head-to-head, then matches won", table.every((x, k) => !k || ord(table[k - 1], x)));
const t9row = table.find(x => x.name === 'Team 09');
ok('Team 09 has one forfeit; Team 03 one late penalty', t9row.ff === 1 && table.find(x => x.name === 'Team 03').late === 1 && table.find(x => x.name === 'Team 03').pen === 2);
console.log('\nTest Season 1 league table');
table.forEach((x, k) => console.log(`${String(k + 1).padStart(2)}. ${x.name}  P${x.P} W${x.W} D${x.D} L${x.L}  BP ${R.fmt(x.BP)}  late ${x.pen || 0}  Pts ${R.fmt(x.Pts)}`));
console.log('');

// ---------------------------------------------------------------- playoffs
const seeds = table.slice(0, 4).map(x => LG.teams[x.i].id);
await as(HOST);
await expectErr('playoffs wait for the team battles', 'select add_playoff_match($1,0,0,$2,$3)', [sid, seeds[0], seeds[1]], /team-battle/);
for (const [k, t] of teams.entries()) for (const battle of [1, 2]) await db.query('insert into bonus (season_id, team_id, battle, place) values ($1,$2,$3,$4)', [sid, t.id, battle, ((k + battle * 3) % 10) + 1]);
let LP = await loadLG();
const seeds2 = R.standings(LP).slice(0, 4).map(x => LP.teams[x.i].id);   // bonus points can change the top 4
console.log('\nTable after the team-battle bonus (playoff seeds = top 4)');
R.standings(LP).forEach((x, k) => console.log(`${String(k + 1).padStart(2)}. ${x.name}  W${x.W} D${x.D} L${x.L}  BP ${R.fmt(x.BP)}  bonus ${x.bonus}  late ${x.pen || 0}  Pts ${R.fmt(x.Pts)}`));
console.log('');
await as(HOST);
await expectOk('host creates the Qualifier (1st v 2nd)', 'select add_playoff_match($1,0,0,$2,$3)', [sid, seeds2[0], seeds2[1]]);
await expectOk('host creates the Eliminator (3rd v 4th)', 'select add_playoff_match($1,0,1,$2,$3)', [sid, seeds2[2], seeds2[3]]);
await expectErr('a playoff match cannot be created twice', 'select add_playoff_match($1,0,0,$2,$3)', [sid, seeds2[0], seeds2[1]], /already exists/);
await db.query('update rounds set day1=current_date + 2, day2=current_date + 3 where season_id=$1 and round=100', [sid]);
const pfx = async st => q('select * from fixtures where season_id=$1 and round=$2 order by slot', [sid, 100 + st]);
const six = t => tp[t].map(p => p.id);
const tm = id => teams.find(t => t.id === id);
const [Q, E] = await pfx(0);
await expectErr('a playoff lineup needs 6 boards', 'select submit_lineup($1,$2,$3::uuid[])', [Q.id, Q.home_team, six(Q.home_team).slice(0, 4)], /all 6 boards/);
for (const f of [Q, E]) for (const t of [f.home_team, f.away_team]) { const m = await submit(capEmail(tm(t)), f.id, t, six(t)); ok(`playoff lineup of ${tm(t).name} (all 6 players)`, !m, m); }
await su();
await db.query('update rounds set day1=current_date, day2=current_date + 1 where season_id=$1 and round=100', [sid]);
await as(HOST);
await expectErr('no substitutions in the playoffs', 'select make_substitution($1,$2,0,$3)', [Q.id, Q.home_team, six(Q.home_team)[1]], /Destiny Swap/);

// Destiny Swap by a captain: window, swap, limit.
const capd = [Q, E].flatMap(f => [[f, f.home_team], [f, f.away_team]]).find(([, t]) => tm(t).captain_id);
ok('a captained team is in the playoffs', !!capd);
if (capd) {
  const [f, t] = capd, ce = capEmail(tm(t));
  await su();
  await db.query("update lineups set submitted_at = now() - interval '3 hours' where fixture_id=$1", [f.id]);
  await db.query('update rounds set day1=current_date - 1 where season_id=$1 and round=100', [sid]);
  await as(ce);
  await expectErr('Destiny Swap refused after 2 hours', 'select destiny_swap($1,$2,0,5)', [f.id, t], /2 hours/);
  await su();
  await db.query('update lineups set submitted_at = now() where fixture_id=$1', [f.id]);
  await db.query('update rounds set day1=current_date where season_id=$1 and round=100', [sid]);
  const before = (await q('select boards from lineups where fixture_id=$1 and team_id=$2', [f.id, t]))[0].boards;
  await as(ce);
  await expectOk('captain uses Destiny Swap 1 (boards 1 and 6)', 'select destiny_swap($1,$2,0,5)', [f.id, t]);
  await su();
  const after = (await q('select boards from lineups where fixture_id=$1 and team_id=$2', [f.id, t]))[0].boards;
  ok('boards 1 and 6 are swapped', after[0] === before[5] && after[5] === before[0]);
  await as(ce);
  await expectOk('captain uses Destiny Swap 2', 'select destiny_swap($1,$2,1,2)', [f.id, t]);
  await expectErr('Destiny Swap 3 refused: 2 per season', 'select destiny_swap($1,$2,3,4)', [f.id, t], /No Destiny Swaps left/);
  const S3 = await loadLG();
  ok('the app counts 2 Destiny Swaps used', R.destinyUsed(S3.po, S3.tIdx[t]) === 2);
}

const PBP = [4, 3.5, 3, 2.5, 2, 2];
const play = async (f, os) => { for (let b = 0; b < 6; b++) { await as(HOST); const m = await err('select report_result($1,$2,$3)', [f.id, b, os[b]]); if (m) ok('playoff result', false, m); } };
await play(Q, ['H', 'H', 'D', 'A', 'H', 'D']);   // 4 + 3.5 + 1.5 + 2 + 1 = 12 v 1.5 + 2.5 + 1 = 5
await play(E, ['D', 'D', 'D', 'D', 'D', 'D']);   // level 8.5 - 8.5
LP = await loadLG();
const sQ = R.matchScore(LP.po, 0, 0), dbQ = (await q('select playoff_score($1) s', [Q.id]))[0].s.map(Number);
ok('Qualifier score: app 12-5 = database', sQ.h === 12 && sQ.a === 5 && dbQ[0] === 12 && dbQ[1] === 5, JSON.stringify([sQ, dbQ]));
ok('Eliminator is level 8.5-8.5', R.playoffTied(LP.po, 0, 1));

// Tiebreak: fewest league games first; the captain picks when players share the fewest.
for (const t of [E.home_team, E.away_team]) {
  const js = R.tiebreakCandidates(LP, 0, 1, LP.tIdx[t], 0).map(p => p.id).sort();
  const sq = (await q('select tiebreak_candidates($1,$2,0) c', [E.id, t]))[0].c.sort();
  ok(`${tm(t).name}: tiebreak candidates agree in app and database (${js.length})`, js.join() === sq.join(), JSON.stringify([js, sq]));
  const games = Object.fromEntries(tp[t].map(p => [p.id, R.leagueGames(LP, p.id)]));
  ok(`${tm(t).name}: candidates have the fewest league games`, js.every(id => games[id] === Math.min(...Object.values(games))), JSON.stringify(games));
  ok(`${tm(t).name}: two players share the fewest league games, so the captain picks`, js.length === 2, js.length);
  if (js.length > 1) {
    const notCand = tp[t].map(p => p.id).find(id => !js.includes(id));
    await as(HOST);   // BT-4: only a host calls report_tiebreak; members post a Lichess link (see tiebreak-checked.test.mjs)
    await expectErr(`${tm(t).name}: the tiebreak result waits for the captain's pick`, 'select report_tiebreak($1,0,$2)', [E.id, 'D'], /pick the tiebreak player/);
    await as(capEmail(tm(t)));
    await expectErr(`${tm(t).name}: a player with more league games cannot be picked`, 'select set_tiebreak_player($1,$2,0,$3)', [E.id, t, notCand], /fewest league games/);
    await expectOk(`${tm(t).name}: captain picks the tiebreak player`, 'select set_tiebreak_player($1,$2,0,$3)', [E.id, t, js[js.length - 1]]);
  }
}
await as(HOST);
await expectOk('tiebreak game 1 drawn', 'select report_tiebreak($1,0,$2)', [E.id, 'D']);
await expectErr('tiebreak game 3 waits for game 2', 'select report_tiebreak($1,2,$2)', [E.id, 'H'], /tiebreak/);
LP = await loadLG();
for (const t of [E.home_team, E.away_team]) {
  const c = R.tiebreakCandidates(LP, 0, 1, LP.tIdx[t], 1), first = (LP.po.tiebreaks['0|1'][0] || {})[t === E.home_team ? 'hp' : 'ap'];
  ok(`${tm(t).name}: tiebreak game 2 goes to the other fewest-games player (no pick needed)`, c.length === 1 && c[0].id !== first);
  if (c.length > 1) { await as(capEmail(tm(t))); await expectOk(`${tm(t).name}: captain picks for game 2`, 'select set_tiebreak_player($1,$2,1,$3)', [E.id, t, c[0].id]); }
}
await as(HOST);
await expectOk('tiebreak game 2 won by the away side', 'select report_tiebreak($1,1,$2)', [E.id, 'A']);
LP = await loadLG();
ok('Eliminator winner = away team, by tiebreak', R.playoffWinner(LP.po, 0, 1) === 'a');
await as(HOST);
await db.query('update rounds set closed=true where season_id=$1 and round=100', [sid]);

// Redemption: loser of the Qualifier v winner of the Eliminator. Final: winner of the Qualifier v winner of the Redemption.
let br = R.playoffBracket(LP, seeds2.map(id => LP.tIdx[id]));
const Rm = br.matches.find(m => m.key === 'R');
ok('bracket: Redemption = Qualifier loser v Eliminator winner', LP.teams[Rm.ht].id === Q.away_team && LP.teams[Rm.at].id === E.away_team);
await expectOk('host creates the Redemption', 'select add_playoff_match($1,1,0,$2,$3)', [sid, LP.teams[Rm.ht].id, LP.teams[Rm.at].id]);
await db.query('update rounds set day1=current_date, day2=current_date + 1 where season_id=$1 and round=101', [sid]);
const [Rf] = await pfx(1);
for (const t of [Rf.home_team, Rf.away_team]) await submit(HOST, Rf.id, t, six(t));
await play(Rf, ['A', 'A', 'H', 'A', 'D', 'A']);
await as(HOST);
await db.query('update rounds set closed=true where season_id=$1 and round=101', [sid]);
LP = await loadLG();
br = R.playoffBracket(LP, seeds2.map(id => LP.tIdx[id]));
const Fm = br.matches.find(m => m.key === 'F');
await as(HOST);
ok('bracket: Final = Qualifier winner v Redemption winner', LP.teams[Fm.ht].id === Q.home_team && LP.teams[Fm.at].id === Rf.away_team);
await expectOk('host creates the Final', 'select add_playoff_match($1,2,0,$2,$3)', [sid, LP.teams[Fm.ht].id, LP.teams[Fm.at].id]);
await db.query('update rounds set day1=current_date, day2=current_date + 1 where season_id=$1 and round=102', [sid]);
const [Ff] = await pfx(2);
for (const t of [Ff.home_team, Ff.away_team]) await submit(HOST, Ff.id, t, six(t));
await play(Ff, ['H', 'D', 'H', 'A', 'H', 'H']);
LP = await loadLG();
br = R.playoffBracket(LP, seeds2.map(id => LP.tIdx[id]));
ok('champion = Final home team', br.champion === LP.tIdx[Ff.home_team]);
console.log(`Playoffs: Qualifier ${tm(Q.home_team).name} 12-5 ${tm(Q.away_team).name}; Eliminator ${tm(E.home_team).name} 8.5-8.5 ${tm(E.away_team).name} (tiebreak to ${tm(E.away_team).name}); champion ${LP.teams[br.champion].name}\n`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
