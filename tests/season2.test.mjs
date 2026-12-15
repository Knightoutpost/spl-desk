// Test Season 2: a second full run with the same 60 players (tests/season2-players.mjs) in Postgres (PGlite).
// Differences from Test Season 1:
//   * Seeds 1-10 captain Teams 01-10, so every lineup comes from a captain, never from a host.
//   * The roster is imported without emails; every player then registers (Lichess + Chess.com ID) and claims it.
//   * Edge cases: captain and player permissions, direct table writes, lineup visibility for a late team,
//     a waived late penalty, Joker in the second-last round, Joker refused in the last round, the 3 C/D option
//     used up, the substitution limit, a double forfeit, a board without a result at round close, the results
//     cutoff, and a step-ladder playoff (4 teams) with a Destiny Swap and a tiebreak.
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
import { buildState } from '../js/data.js';
import * as R from '../js/rules.js';
// The roster holds real names, so it stays out of git. Without it this test is skipped.
let rosterRows, PLAYERS;
try { ({ rosterRows, PLAYERS } = await import('./season2-players.mjs')); }
catch { console.log('SKIP Test Season 2: tests/season2-players.mjs is not here (kept out of git).'); process.exit(0); }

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

// ---------------------------------------------------------------- season, roster (no emails), captains
const mail = li => li.toLowerCase() + '@test.local';
await as(HOST);
await db.exec("insert into seasons (name, slug, playoff_format, playoff_teams, destiny_swaps, playoff_board_points) values ('Test Season 2','test-season-2','stepladder',4,2,'{4,3.5,3,2.5,2,2}')");
const sid = (await q("select id from seasons where slug='test-season-2'"))[0].id;
await expectOk('import 60 players without emails into 10 teams', 'select import_roster($1,$2::jsonb)', [sid, JSON.stringify(rosterRows())]);
await su();
const teams = await q('select id, name, captain_id from teams where season_id=$1 order by name', [sid]);
ok('10 teams of 6', teams.length === 10 && (await q('select count(*)::int c from season_players where season_id=$1', [sid]))[0].c === 60);
const cap = await q('select t.name, p.name pn from teams t join people p on p.id=t.captain_id where t.season_id=$1 order by t.name', [sid]);
ok('captains: seed k leads Team k for k = 1-10', cap.length === 10 && cap.map(x => x.pn).join(',') === PLAYERS.slice(0, 10).map(p => p[1]).join(','), JSON.stringify(cap));
ok('no contacts before registration', (await q('select count(*)::int c from person_contacts'))[0].c === 0);

// ---------------------------------------------------------------- registration with Chess.com IDs
let regErr = [];
for (const [, name, li, cc] of PLAYERS) {
  await as(mail(li));
  const c = (await q('select registration_conflicts($1,$2,$3) m', [mail(li), li, cc]))[0].m;
  if (c.length) regErr.push(`${li}: ${c.join(' ')}`);
  const m = await err('select register_me($1,$2,$3)', [name, li, cc]);
  if (m) regErr.push(`${li}: ${m}`);
}
ok('60 players register with Lichess and Chess.com IDs and claim their roster entries', !regErr.length, regErr.slice(0, 3).join(' | '));
await su();
ok('registration adds no new person (60 people, 60 contacts)', (await q('select count(*)::int c from people'))[0].c === 60 && (await q('select count(*)::int c from person_contacts'))[0].c === 60);
const ccDb = Object.fromEntries((await q('select lichess, chesscom from people')).map(x => [x.lichess, x.chesscom]));
ok('every Chess.com ID is stored in lower case against the right player', PLAYERS.every(([, , li, cc]) => ccDb[li.toLowerCase()] === cc.toLowerCase()));
await as('intruder@test.local');
// Conflict checks use roster IDs (no real IDs in this file): P1 = seed 1, P5 = seed 5.
const [, P1name, P1li, P1cc] = PLAYERS[0], P5cc = PLAYERS[4][3];
let m0 = (await q('select registration_conflicts($1,$2,$3) m', ['intruder@test.local', P1li, 'freshid1']))[0].m;
ok('a taken Lichess ID is named in the conflict message', m0.length === 1 && m0[0].includes(`Lichess ID "${P1li.toLowerCase()}"`), JSON.stringify(m0));
m0 = (await q('select registration_conflicts($1,$2,$3) m', ['intruder@test.local', 'freshid1', P1cc.toUpperCase()]))[0].m;
ok('a taken Chess.com ID is named, whatever its letter case', m0.length === 1 && m0[0].includes(`Chess.com ID "${P1cc.toLowerCase()}"`), JSON.stringify(m0));
const m1 = await err('select register_me($1,$2,$3)', ['Intruder', 'freshid1', P5cc]);
ok('register_me refuses a taken Chess.com ID', (m1 || '').includes(`Chess.com ID "${P5cc.toLowerCase()}"`), m1);
await as(mail(P1li));
await expectOk('a player can register again with the same IDs', 'select register_me($1,$2,$3)', [P1name, P1li, P1cc]);
await su();
ok('registering again adds no person', (await q('select count(*)::int c from people'))[0].c === 60);

const people = await q('select p.id, p.lichess, sp.pot, sp.team_id from people p join season_players sp on sp.person_id=p.id where sp.season_id=$1', [sid]);
const seedOf = Object.fromEntries(PLAYERS.map(([s, , li]) => [li.toLowerCase(), s]));
const tp = Object.fromEntries(teams.map(t => [t.id, people.filter(p => p.team_id === t.id).sort((a, b) => seedOf[a.lichess] - seedOf[b.lichess])]));
const emailOf = Object.fromEntries(people.map(p => [p.id, mail(p.lichess)]));
const capEmail = t => emailOf[t.captain_id];
const potOf = Object.fromEntries(people.map(p => [p.id, p.pot]));
const T = name => teams.find(t => t.name === name);
const AB = t => tp[t.id].filter(p => 'AB'.includes(p.pot)).map(p => p.id);
const CD = t => tp[t.id].filter(p => 'CD'.includes(p.pot)).map(p => p.id);
ok('each captain is the top seed of the team', teams.every(t => tp[t.id][0].id === t.captain_id));

// ---------------------------------------------------------------- fixtures: 9 rounds
await as(HOST);
const rr = R.roundRobin(10);
for (let r = 0; r < 9; r++) {
  await db.query('insert into rounds (season_id, round, day1, day2) values ($1,$2,current_date + 2,current_date + 3)', [sid, r]);
  for (const [i, f] of rr[r].entries())
    await db.query('insert into fixtures (season_id, round, slot, home_team, away_team, colour) values ($1,$2,$3,$4,$5,$6)', [sid, r, i, teams[f.h].id, teams[f.a].id, (r + i) % 2 ? 1 : 2]);
}
await expectOk('start Test Season 2', 'select start_season($1)', [sid]);

const fixturesOf = async r => q('select * from fixtures where season_id=$1 and round=$2 order by slot', [sid, r]);
const fixOf = (fx, t) => fx.find(x => [x.home_team, x.away_team].includes(t.id));
const submit = async (email, fid, team, boards) => { await as(email); return err('select submit_lineup($1,$2,$3::uuid[])', [fid, team, boards]); };
// Migration 011: a captain's missing lineup is refused after 13:00 IST on day 1. Pin that time one hour ahead for a late send, then restore it.
const pinForfeit = async () => { await su(); await db.exec(`create or replace function lineup_forfeit_at(p_fixture uuid) returns timestamptz language sql stable as $$ select now() + interval '1 hour' $$`); };
const unpinForfeit = async () => { await su(); await db.exec(`create or replace function lineup_forfeit_at(p_fixture uuid) returns timestamptz language sql stable as $$ select (r.day1 + time '07:30') at time zone 'UTC' from fixtures f join rounds r on r.season_id = f.season_id and r.round = f.round where f.id = p_fixture $$`); };
// Day 1 of round r is yesterday: 13:00 IST has passed whatever the clock says.
const pastDeadline = async r => { await su(); await db.query('update rounds set day1=current_date - 1, day2=current_date where season_id=$1 and round=$2', [sid, r]); };
const reveal = async r => { await su(); await db.query('update rounds set day1=current_date, day2=current_date + 1 where season_id=$1 and round=$2', [sid, r]); };
const seenBy = async (email, r) => { await as(email); return (await q('select l.team_id from lineups l join fixtures f on f.id=l.fixture_id where f.season_id=$1 and f.round=$2', [sid, r])).map(x => x.team_id); };

// The round where Team 09 meets Team 10: neither sends a lineup (double forfeit).
const T9 = T('Team 09'), T10 = T('Team 10');
const R_BOTH = rr.findIndex(m => m.some(f => [teams[f.h].id, teams[f.a].id].sort().join() === [T9.id, T10.id].sort().join()));
console.log(`Team 09 v Team 10 is in round ${R_BOTH + 1} (double forfeit).`);

// Lineup plans. Default 2 A/B + 2 C/D, rotating, so one A/B and one C/D player rest.
const lineupFor = (t, r) => {
  const ab = AB(t), cd = CD(t);
  if (t.name === 'Team 05' && r === 0) return [ab[0], ab[1], ab[2], cd[0]];          // Joker in round 1
  if (t.name === 'Team 05' && r === 1) return [ab[1], cd[0], cd[1], cd[2]];          // 1 A/B + 3 C/D owed
  if (t.name === 'Team 07' && r === 1) return [ab[0], cd[0], cd[1], cd[2]];          // 3 C/D option: earns 3 A/B
  if (t.name === 'Team 07' && r === 5) return [ab[0], ab[1], ab[2], cd[0]];          // uses the earned 3 A/B
  if (t.name === 'Team 07' && r === 7) return [ab[0], ab[1], ab[2], cd[1]];          // Joker in round 8 (second-last)
  if (t.name === 'Team 07' && r === 8) return [ab[2], cd[0], cd[1], cd[2]];          // 1 A/B + 3 C/D owed
  if (r >= 6) return [ab[0], cd[0], ab[1], cd[1]];
  const k = r % 3;
  return [ab[k], cd[k], ab[(k + 1) % 3], cd[(k + 1) % 3]];
};
// Lineups that the database must refuse before the accepted one: [round, team, boards(t), message].
const refused = [
  [1, 'Team 05', t => [AB(t)[0], CD(t)[0], AB(t)[1], CD(t)[1]], /Joker was used in the previous match/, 'R2: Team 05 cannot field 2+2 right after its Joker'],
  [2, 'Team 07', t => [AB(t)[1], CD(t)[0], CD(t)[1], CD(t)[2]], /3 C\/D option is used up/, 'R3: Team 07 cannot use the 3 C/D option twice'],
  [8, 'Team 07', t => [AB(t)[0], CD(t)[0], AB(t)[1], CD(t)[1]], /Joker was used in the previous match/, 'R9: Team 07 cannot field 2+2 right after its round-8 Joker'],
  [8, 'Team 08', t => [AB(t)[0], AB(t)[1], AB(t)[2], CD(t)[0]], /must be used by round 8/, 'R9: Team 08 cannot use its Joker in the last round'],
];

let seed = 20261212;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const outcomes = {};   // fixture id -> ['H'|'D'|'A'|'X' x 4]; X = no result at close
const forfeits = {};   // fixture id -> 'h' | 'a' | 'both'
const BP = [4, 3.5, 3, 2.5];
const skip = (r, t) => (r === 1 && t.name === 'Team 04') || (r === 2 && t.name === 'Team 06')   // late, sent below
  || (r === 6 && t.name === 'Team 03') || (r === R_BOTH && (t === T9 || t === T10));            // never sent

for (let r = 0; r < 9; r++) {
  const fx = await fixturesOf(r);
  const lineupErrs = [];
  if (r === 0) {
    // Permissions before the first lineup.
    const t1 = T('Team 01'), t2 = T('Team 02'), f2 = fixOf(fx, t2);
    const m1 = await submit(capEmail(t1), f2.id, t2.id, lineupFor(t2, 0));
    ok("R1: Team 01's captain cannot send Team 02's lineup", /Only the team captain or a host|does not play/.test(m1 || ''), m1);
    const p11 = tp[T10.id][1];                                                     // seed 11, not a captain
    const m2 = await submit(emailOf[p11.id], fixOf(fx, T10).id, T10.id, lineupFor(T10, 0));
    ok('R1: a player who is not the captain cannot send the lineup', /Only the team captain or a host/.test(m2 || ''), m2);
  }
  for (const f of fx) for (const tid of [f.home_team, f.away_team]) {
    const t = teams.find(x => x.id === tid);
    for (const [rr0, nm, bf, re, label] of refused) if (rr0 === r && nm === t.name) {
      const m = await submit(capEmail(t), f.id, tid, bf(t));
      ok(label, re.test(m || ''), m);
    }
    if (skip(r, t)) continue;
    const m = await submit(capEmail(t), f.id, tid, lineupFor(t, r));
    if (m) lineupErrs.push(`${t.name}: ${m}`);
  }
  ok(`R${r + 1}: every planned lineup accepted from the captains before the deadline`, !lineupErrs.length, lineupErrs.join(' | '));
  if (r === 0) {
    const t1 = T('Team 01'), f1 = fixOf(fx, t1), opp = f1.home_team === t1.id ? f1.away_team : f1.home_team;
    const seen = await seenBy(capEmail(t1), 0);
    ok("R1 before the deadline: Team 01's captain sees only Team 01's lineup", seen.length === 1 && seen[0] === t1.id, seen.length);
    const seenP = await seenBy(emailOf[tp[t1.id][3].id], 0);
    ok('R1 before the deadline: a Team 01 player also sees only Team 01', seenP.length === 1 && seenP[0] === t1.id, seenP.length);
    ok("R1 before the deadline: the opponent's lineup is hidden", !seen.includes(opp));
  }
  await reveal(r);
  if (r === 1) {
    const t4 = T('Team 04'), f4 = fixOf(fx, t4), opp4 = f4.home_team === t4.id ? f4.away_team : f4.home_team;
    const third = teams.find(t => t.id !== t4.id && t.id !== opp4);
    ok('R2 after the deadline: late Team 04 sees no lineup', (await seenBy(capEmail(t4), 1)).length === 0);
    const s3 = await seenBy(capEmail(third), 1);
    ok("R2 after the deadline: a third team cannot see Team 04's opponent", s3.length === 8 && !s3.includes(opp4), `${s3.length} seen`);
    await pinForfeit();
    const m = await submit(capEmail(t4), f4.id, t4.id, lineupFor(t4, 1));
    await unpinForfeit();
    ok('R2: Team 04 sends late; the lineup is marked late', !m && (await q('select late from lineups where fixture_id=$1 and team_id=$2', [f4.id, t4.id]))[0]?.late === true, m);
    ok('R2: after the late lineup the third team sees all 10', (await seenBy(capEmail(third), 1)).length === 10);
    await as(capEmail(t4));
    await err('update lineups set late=false where fixture_id=$1 and team_id=$2', [f4.id, t4.id]);
    await su();
    ok("R2: Team 04's captain cannot clear its own late flag", (await q('select late from lineups where fixture_id=$1 and team_id=$2', [f4.id, t4.id]))[0].late === true);
    await as(capEmail(t4));
    await expectErr("R2: a captain cannot change a lineup after the deadline (substitution needed)", 'select submit_lineup($1,$2,$3::uuid[])', [f4.id, t4.id, lineupFor(t4, 0)], /Use a substitution/);
  }
  if (r === 2) {
    const t6 = T('Team 06'), f6 = fixOf(fx, t6);
    await pinForfeit();
    await submit(capEmail(t6), f6.id, t6.id, lineupFor(t6, 2));
    await unpinForfeit();
    await as(HOST);
    await expectOk('R3: host waives the late penalty of Team 06', 'update lineups set late=false where fixture_id=$1 and team_id=$2', [f6.id, t6.id]);
  }
  // Substitutions of Team 02: two allowed in the league phase, the third refused.
  if ([2, 4, 5].includes(r)) {
    const t2 = T('Team 02'), f2 = fixOf(fx, t2);
    const L = (await q('select boards from lineups where fixture_id=$1 and team_id=$2', [f2.id, t2.id]))[0].boards;
    const restAB = AB(t2).find(id => !L.includes(id)), b = L.findIndex(x => 'AB'.includes(potOf[x]));
    await as(capEmail(t2));
    if (r < 5) await expectOk(`R${r + 1}: Team 02 substitution ${r === 2 ? 1 : 2} of 2 (same pool group)`, 'select make_substitution($1,$2,$3,$4)', [f2.id, t2.id, b, restAB]);
    else await expectErr('R6: Team 02 substitution 3 is refused', 'select make_substitution($1,$2,$3,$4)', [f2.id, t2.id, b, restAB], /No substitutions left/);
    const t3 = T('Team 03');
    if (r === 2) await expectErr("R3: Team 02's captain cannot substitute for Team 03", 'select make_substitution($1,$2,$3,$4)', [fixOf(fx, t3).id, t3.id, 0, AB(t3)[2]], /Only the team captain or a host|does not|not on the team/);
  }
  // Round 9: the results cutoff has passed. Players are refused; a host records every result.
  if (r === 8) { await su(); await db.query('update rounds set day1=current_date - 2, day2=current_date - 1 where season_id=$1 and round=8', [sid]); }

  for (const f of fx) {
    const n = (await q('select count(*)::int c from lineups where fixture_id=$1', [f.id]))[0].c;
    if (n < 2) continue;
    const Lh = (await q('select boards from lineups where fixture_id=$1 and team_id=$2', [f.id, f.home_team]))[0].boards;
    outcomes[f.id] = [];
    for (let b = 0; b < 4; b++) {
      const x = rnd(), o = x < 0.42 ? 'H' : x < 0.58 ? 'D' : 'A';
      if (r === 7 && f.slot === 0 && b === 3) { outcomes[f.id][b] = 'X'; continue; }   // never reported
      outcomes[f.id][b] = o;
      let who = emailOf[Lh[b]];
      if (r === 0 && f.slot === 0 && b === 0) {
        const outsider = emailOf[tp[(await fixturesOf(0))[1].home_team][0].id];
        await as(outsider);
        await expectErr('R1: a member cannot call report_result (a game link is needed)', 'select report_result($1,$2,$3)', [f.id, b, o], /Paste the Lichess game link/);
        who = capEmail(teams.find(t => t.id === f.away_team));                             // the opponent's captain records it
      }
      if (r === 8) {
        if (f.slot === 0 && b === 0) { const m9 = await recErr(f.id, b, o); ok('R9: a checked result is refused after the results cutoff', /Results closed at 23:00/.test(m9 || ''), m9); }
        who = HOST;
      }
      let m; if (who === HOST) { await as(HOST); m = await err('select report_result($1,$2,$3)', [f.id, b, o]); } else m = await recErr(f.id, b, o);
      if (m) ok(`R${r + 1} result`, false, m);
    }
  }
  if (r === 6) {
    const t3 = T('Team 03'), f = fixOf(fx, t3), side = f.home_team === t3.id ? 'h' : 'a';
    await pastDeadline(r);
    let S = await loadLG(), x = S.fx[f.id];
    ok('R7: Team 03 missing; the forfeit is automatic at 13:00 IST, no host action needed', R.autoForfeit(S, x.r, x.i) === side && R.forfeit(S, x.r, x.i) === side && R.matchScore(S, x.r, x.i).done && R.forfeitDue(S, x.r, x.i) === null);
    const opp = teams.find(t => t.id === (side === 'h' ? f.away_team : f.home_team));
    await as(capEmail(opp));
    await err('update fixtures set forfeit=$2 where id=$1', [f.id, side]);
    await su();
    ok("R7: the opponent's captain cannot confirm the forfeit", (await q('select forfeit from fixtures where id=$1', [f.id]))[0].forfeit === null);
    await as(HOST);
    await expectOk('R7: a host may still set the same forfeit explicitly', 'update fixtures set forfeit=$2 where id=$1', [f.id, side]);
    forfeits[f.id] = side;
  }
  if (r === R_BOTH) {
    const f = fixOf(fx, T9);
    await pastDeadline(r);
    const S = await loadLG(), x = S.fx[f.id];
    ok(`R${r + 1}: Team 09 v Team 10, no lineups: both forfeit automatically at 13:00 IST`, R.autoForfeit(S, x.r, x.i) === 'both' && R.forfeit(S, x.r, x.i) === 'both' && R.matchScore(S, x.r, x.i).done);
    await as(HOST);
    await expectOk(`R${r + 1}: host confirms a double forfeit`, "update fixtures set forfeit='both' where id=$1", [f.id]);
    forfeits[f.id] = 'both';
  }
  await as(HOST);
  await db.query('update rounds set closed=true where season_id=$1 and round=$2', [sid, r]);
}
await as(capEmail(T('Team 01')));
await expectErr('a captain cannot send a lineup in a closed round', 'select submit_lineup($1,$2,$3::uuid[])', [fixOf(await fixturesOf(0), T('Team 01')).id, T('Team 01').id, lineupFor(T('Team 01'), 0)], /closed|deadline|locked/i);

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
const exp = Object.fromEntries(teams.map(t => [t.id, { W: 0, D: 0, L: 0, BP: 0, late: 0, ff: 0 }]));
const mism = [];
for (let r = 0; r < 9; r++) for (const f of await fixturesOf(r)) {
  let h = 0, a = 0;
  const ff = forfeits[f.id], H = exp[f.home_team], A = exp[f.away_team];
  if (ff === 'both') { H.L++; A.L++; H.ff++; A.ff++; }
  else {
    if (ff) { h = ff === 'a' ? 13 : 0; a = ff === 'h' ? 13 : 0; (ff === 'h' ? H : A).ff++; }
    else outcomes[f.id].forEach((o, b) => { if (o === 'H') h += BP[b]; else if (o === 'A') a += BP[b]; else if (o === 'D') { h += BP[b] / 2; a += BP[b] / 2; } });
    if (h > a) { H.W++; A.L++; } else if (a > h) { A.W++; H.L++; } else { H.D++; A.D++; }
  }
  H.BP += h; A.BP += a;
  const x = LG.fx[f.id], s = R.matchScore(LG, x.r, x.i);
  if (s.h !== h || s.a !== a || !s.done) mism.push(`R${r + 1} ${f.slot}: app ${s.h}-${s.a}${s.done ? '' : ' (not done)'}, expected ${h}-${a}`);
}
ok('45 matches: every app score matches the independent sum (forfeits, double forfeit, unreported board)', !mism.length, mism.slice(0, 5).join(' | '));
const f80 = (await fixturesOf(7))[0];
ok('R8: the board without a result counts 0 for both after the round closes', (await q('select count(*)::int c from results where fixture_id=$1 and board=3', [f80.id]))[0].c === 0 && R.matchScore(LG, 7, 0).done);
exp[T('Team 04').id].late = 1;
const table = R.standings(LG);
const tblErr = table.filter(x => { const e = exp[LG.teams[x.i].id];
  return x.W !== e.W || x.D !== e.D || x.L !== e.L || x.BP !== e.BP || x.Pts !== e.BP - 2 * e.late || (x.ff || 0) !== e.ff; }).map(x => x.name);
ok('league table: W, D, L, board points, forfeits and team points match for all 10 teams', !tblErr.length, tblErr.join(','));
ok('late penalties: Team 04 = 1 late x 2 points, Team 06 = 0 (waived)', table.find(x => x.name === 'Team 04').late === 1 && table.find(x => x.name === 'Team 04').pen === 2 && !table.find(x => x.name === 'Team 06').pen);
const w = R.walk(LG, LG.tIdx[T('Team 07').id]);
ok("the app's sequence walk of Team 07 agrees: option, earned 3 A/B, Joker", w.kinds[1] === 'cdfirst' && w.kinds[5] === 'reward' && w.kinds[7] === 'joker' && w.kinds[8] === 'comp', JSON.stringify(w.kinds));
ok('board points show quarter points in full (79.25, not 79.3)', R.fmt(79.25) === '79.25' && R.fmt(55.75) === '55.75' && R.fmt(8.5) === '8.5' && R.fmt(4) === '4' && R.fmt(-1) === '-1');
console.log('\nTest Season 2 league table');
table.forEach((x, k) => console.log(`${String(k + 1).padStart(2)}. ${x.name}  P${x.P} W${x.W} D${x.D} L${x.L}  BP ${R.fmt(x.BP)}  ff ${x.ff || 0}  late ${x.pen || 0}  Pts ${R.fmt(x.Pts)}`));
console.log('');

// ---------------------------------------------------------------- playoffs: step ladder, 4 teams
for (const [k, t] of teams.entries()) for (const battle of [1, 2]) { await as(HOST); await db.query('insert into bonus (season_id, team_id, battle, place) values ($1,$2,$3,$4)', [sid, t.id, battle, ((k * 7 + battle) % 10) + 1]); }
let LP = await loadLG();
const st = R.standings(LP), seeds = st.slice(0, 4).map(x => LP.teams[x.i].id);
console.log('Table after the team-battle bonus (playoff seeds = top 4)');
st.forEach((x, k) => console.log(`${String(k + 1).padStart(2)}. ${x.name}  W${x.W} D${x.D} L${x.L}  BP ${R.fmt(x.BP)}  bonus ${x.bonus}  late ${x.pen || 0}  Pts ${R.fmt(x.Pts)}${x.tie ? '  TIE' : ''}`));
console.log('');
ok('no tie at the playoff cut (4th v 5th)', !(st[3].tie && st[4].tie));
const plan = R.playoffPlan('stepladder', 4);
ok('step ladder plan: 3v4, 2 v winner, 1 v winner', plan.map(x => x.key).join() === 'L1,L2,F' && plan[0].h.seed === 3 && plan[0].a.seed === 4 && plan[1].h.seed === 2 && plan[2].h.seed === 1);

const tm = id => teams.find(t => t.id === id);
const six = id => tp[id].map(p => p.id);
const pfx = async s => (await q('select * from fixtures where season_id=$1 and round=$2 order by slot', [sid, 100 + s]))[0];
const PBP = [4, 3.5, 3, 2.5, 2, 2];
const play = async (f, os) => { for (let b = 0; b < 6; b++) { await as(HOST); const m = await err('select report_result($1,$2,$3)', [f.id, b, os[b]]); if (m) ok('playoff result', false, m); } };
const stage = async (s, h, a) => {
  await as(HOST);
  await expectOk(`host creates ${plan[s].name}: ${tm(h).name} v ${tm(a).name}`, 'select add_playoff_match($1,$2,0,$3,$4)', [sid, s, h, a]);
  await db.query('update rounds set day1=current_date + 2, day2=current_date + 3 where season_id=$1 and round=$2', [sid, 100 + s]);
  const f = await pfx(s);
  for (const t of [h, a]) { const m = await submit(capEmail(tm(t)), f.id, t, six(t)); ok(`${plan[s].name}: captain of ${tm(t).name} sends all 6 players`, !m, m); }
  await su();
  await db.query('update rounds set day1=current_date, day2=current_date + 1 where season_id=$1 and round=$2', [sid, 100 + s]);
  return f;
};
const close = async s => { await as(HOST); await db.query('update rounds set closed=true where season_id=$1 and round=$2', [sid, 100 + s]); };

// Eliminator 1 (3 v 4): Destiny Swaps, a level score and a tiebreak.
const L1 = await stage(0, seeds[2], seeds[3]);
await as(capEmail(tm(L1.away_team)));
await expectErr("the away captain cannot Destiny Swap the home team's boards", 'select destiny_swap($1,$2,0,5)', [L1.id, L1.home_team], /captain|host/i);
const before = (await q('select boards from lineups where fixture_id=$1 and team_id=$2', [L1.id, L1.home_team]))[0]?.boards;
await as(capEmail(tm(L1.home_team)));
await expectOk('home captain uses Destiny Swap 1 (boards 2 and 3)', 'select destiny_swap($1,$2,1,2)', [L1.id, L1.home_team]);
await su();
const after = (await q('select boards from lineups where fixture_id=$1 and team_id=$2', [L1.id, L1.home_team]))[0].boards;
ok('boards 2 and 3 are swapped', after[1] === before[1 + 1] && after[2] === before[1]);
await play(L1, ['D', 'D', 'D', 'D', 'D', 'H']);   // 7.5 + 2 = 9.5 v 7.5
LP = await loadLG();
let s1 = R.matchScore(LP.po, 0, 0), db1 = (await q('select playoff_score($1) s', [L1.id]))[0].s.map(Number);
ok(`Eliminator 1 score: app 9.5-7.5 = database`, s1.h === 9.5 && s1.a === 7.5 && db1[0] === 9.5 && db1[1] === 7.5, JSON.stringify([s1, db1]));
// A host corrects board 6 to a draw: level 8.5-8.5, so a tiebreak decides.
await as(HOST); await db.query("select report_result($1,5,'D')", [L1.id]);
LP = await loadLG();
ok('Eliminator 1 is level after the correction', R.playoffTied(LP.po, 0, 0), JSON.stringify(R.matchScore(LP.po, 0, 0)));
for (const t of [L1.home_team, L1.away_team]) {
  const js = R.tiebreakCandidates(LP, 0, 0, LP.tIdx[t], 0).map(p => p.id).sort();
  const sq = (await q('select tiebreak_candidates($1,$2,0) c', [L1.id, t]))[0].c.sort();
  ok(`${tm(t).name}: tiebreak candidates agree in app and database (${js.length})`, js.length > 0 && js.join() === sq.join(), JSON.stringify([js, sq]));
  if (js.length > 1) { await as(capEmail(tm(t))); await expectOk(`${tm(t).name}: captain picks the tiebreak player`, 'select set_tiebreak_player($1,$2,0,$3)', [L1.id, t, js[0]]); }
}
await as(HOST);
await expectOk('tiebreak game 1 won by the home side', "select report_tiebreak($1,0,'H')", [L1.id]);
LP = await loadLG();
ok('Eliminator 1 winner = home team (seed 3), by tiebreak', R.playoffWinner(LP.po, 0, 0) === 'h');
await close(0);

// Eliminator 2 (2 v winner): the ladder climber wins.
const L2 = await stage(1, seeds[1], L1.home_team);
await play(L2, ['A', 'A', 'D', 'A', 'H', 'D']);   // away: 4 + 3.5 + 1.5 + 2.5 + 1 = 12.5 v 1.5 + 2 + 1 = 4.5
LP = await loadLG();
ok('Eliminator 2: app 4.5-12.5', R.matchScore(LP.po, 1, 0).h === 4.5 && R.matchScore(LP.po, 1, 0).a === 12.5, JSON.stringify(R.matchScore(LP.po, 1, 0)));
await close(1);

// Final (1 v winner).
let br = R.playoffBracket(LP, seeds.map(id => LP.tIdx[id]));
const Fm = br.matches.find(x => x.key === 'F');
ok('bracket: Final = seed 1 v winner of Eliminator 2', LP.teams[Fm.ht].id === seeds[0] && LP.teams[Fm.at].id === L1.home_team);
const F = await stage(2, seeds[0], L1.home_team);
await play(F, ['D', 'H', 'H', 'A', 'D', 'H']);   // home: 2 + 3.5 + 3 + 1 + 2 = 11.5 v 2 + 2.5 + 1 = 5.5
LP = await loadLG();
br = R.playoffBracket(LP, seeds.map(id => LP.tIdx[id]));
ok('champion = seed 1 (the team that waited in the final)', br.champion === LP.tIdx[seeds[0]]);
await su();
ok('Destiny Swaps used: 1 by the Eliminator 1 home team', R.destinyUsed(LP.po, LP.tIdx[L1.home_team]) === 1);
console.log(`Playoffs: ${tm(L1.home_team).name} beat ${tm(L1.away_team).name} on tiebreak; ${tm(L1.home_team).name} beat ${tm(seeds[1]).name}; champion ${LP.teams[br.champion].name}\n`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
