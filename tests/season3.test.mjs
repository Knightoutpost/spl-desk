// Test Season 3: the 60 players of Test Season 2 plus 6 replacement players who join midseason
// (tests/season3-players.mjs, real names, git-ignored), in Postgres (PGlite).
// Replacements (league rounds 1-based):
//   E1  R3  Team 02  pot B  disqualified before the R3 lineups; replacement registers himself; used in a Joker.
//   E2  R4  Team 04  pot C  withdraws after the R4 lineup is in: replacement takes the board, time slots cleared.
//   E3  R8  Team 04  pot C  the E2 replacement withdraws too: a replacement of a replacement.
//   E4  R5  Team 06  captain withdraws after the R5 lineup is in, no replacement; nobody corrects the lineup;
//           R5 closes; the replacement comes in R6. Closed rounds must stay as played.
//   E5  R7  Team 08  pot D  withdraws after the R7 lineups are shown, while other boards already have results.
//   E6  Final  a finalist (pot A/B) is disqualified after the semi-finals; done by a season host.
// Also: organizers and a season host, a knockout playoff (4 teams) with two tiebreaks.
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
import { buildState } from '../js/data.js';
import * as R from '../js/rules.js';
let PLAYERS, REPLACEMENTS, rosterRows;
try { ({ PLAYERS, REPLACEMENTS, rosterRows } = await import('./season3-players.mjs')); }
catch { console.log('SKIP Test Season 3: tests/season3-players.mjs is not here (kept out of git).'); process.exit(0); }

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
const ORG = 'organizer@test.local', SH = 'season3host@test.local';
await db.exec(`insert into hosts (email, permanent) values ('${ORG}', true)`);

// ---------------------------------------------------------------- season, roster, season host, registration
const mail = li => li.toLowerCase() + '@test.local';
await as(ORG);
await db.exec("insert into seasons (name, slug, playoff_format, playoff_teams, destiny_swaps, playoff_board_points) values ('Test Season 3','test-season-3','knockout',4,2,'{4,3.5,3,2.5,2,2}')");
const sid = (await q("select id from seasons where slug='test-season-3'"))[0].id;
await expectOk('organizer imports the 60 players into 10 teams', 'select import_roster($1,$2::jsonb)', [sid, JSON.stringify(rosterRows())]);
await expectOk('organizer adds a season host for Test Season 3', 'insert into hosts (email, season_id) values ($1,$2)', [SH, sid]);
await expectErr('the organizer cannot be removed', 'delete from hosts where email=$1', [ORG], /is an organizer and cannot be removed/);
for (const [, name, li, cc] of PLAYERS) { await as(mail(li)); const m = await err('select register_me($1,$2,$3)', [name, li, cc]); if (m) ok('register ' + li, false, m); }
await su();
ok('60 players registered', (await q('select count(*)::int c from person_contacts'))[0].c === 60);

const teams = await q('select id, name from teams where season_id=$1 order by name', [sid]);
const T = name => teams.find(t => t.name === name);
const tm = id => teams.find(t => t.id === id);
const seedOf = Object.fromEntries([...PLAYERS, ...REPLACEMENTS].map(([s, , li]) => [li.toLowerCase(), s]));
const pid = async li => (await q('select id from people where lichess=$1', [li.toLowerCase()]))[0]?.id;
const PID = {}; for (const [s, , li] of PLAYERS) PID[s] = await pid(li);
const emailOf = {}; for (const [s, , li] of PLAYERS) emailOf[PID[s]] = mail(li);
const RP = n => REPLACEMENTS.find(x => x[0] === n);
// The team's players in round r (stored round), from the database, by seed.
const cur = async (t, r) => (await q(`select sp.person_id id, sp.pot, p.lichess from season_players sp join people p on p.id=sp.person_id
  where sp.team_id=$1 and (sp.left_round is null or $2 < sp.left_round) and (sp.joined_round is null or $2 >= sp.joined_round)`, [t.id, r]))
  .sort((a, b) => seedOf[a.lichess] - seedOf[b.lichess]);
const AB = async (t, r) => (await cur(t, r)).filter(p => 'AB'.includes(p.pot)).map(p => p.id);
const CD = async (t, r) => (await cur(t, r)).filter(p => 'CD'.includes(p.pot)).map(p => p.id);
const capOf = async t => (await q('select captain_id from teams where id=$1', [t.id]))[0].captain_id;
const capEmail = async t => emailOf[await capOf(t)];

// ---------------------------------------------------------------- fixtures: 9 rounds, start
await as(ORG);
const rr = R.roundRobin(10);
for (let r = 0; r < 9; r++) {
  await db.query('insert into rounds (season_id, round, day1, day2) values ($1,$2,current_date + 2,current_date + 3)', [sid, r]);
  for (const [i, f] of rr[r].entries())
    await db.query('insert into fixtures (season_id, round, slot, home_team, away_team, colour) values ($1,$2,$3,$4,$5,$6)', [sid, r, i, teams[f.h].id, teams[f.a].id, (r + i) % 2 ? 1 : 2]);
}
ok('board minimum defaults to 1 at creation', (await q('select board_min from seasons where id=$1', [sid]))[0].board_min === 1);
await expectErr('board minimum above 9 is refused', 'update seasons set board_min=10 where id=$1', [sid], /check constraint|board_min/);
await expectOk('the organizer can change the board minimum before the start', 'update seasons set board_min=0 where id=$1', [sid]);
await db.query('update seasons set board_min=1 where id=$1', [sid]);
await expectOk('organizer starts Test Season 3', 'select start_season($1)', [sid]);
await as(SH);
await expectErr('the board minimum is fixed once the season starts', 'update seasons set board_min=0 where id=$1', [sid], /fixed once the season starts/);

const fixturesOf = async r => q('select * from fixtures where season_id=$1 and round=$2 order by slot', [sid, r]);
const fixOf = (fx, t) => fx.find(x => [x.home_team, x.away_team].includes(t.id));
const lineup = async (f, t) => (await su(), await q('select boards from lineups where fixture_id=$1 and team_id=$2', [f.id, t.id]))[0]?.boards;
const submit = async (email, fid, team, boards) => { await as(email); return err('select submit_lineup($1,$2,$3::uuid[])', [fid, team, boards]); };
const reveal = async r => { await su(); await db.query('update rounds set day1=current_date, day2=current_date + 1 where season_id=$1 and round=$2', [sid, r]); };
const replace = (who, out, reason, from, rep, email) => { const x = rep ? RP(rep) : null;
  return as(who).then(() => err('select replace_player($1,$2,$3,$4,$5,$6,$7)', [sid, out, reason, from, x?.[1] ?? null, x?.[2] ?? null, email ?? null])); };

const T2 = T('Team 02'), T4 = T('Team 04'), T6 = T('Team 06'), T8 = T('Team 08');
const lineupFor = async (t, r) => {
  const ab = await AB(t, r), cd = await CD(t, r);
  if (t === T2 && r === 3) return [ab[0], ab[1], ab[2], cd[0]];        // Joker, with the E1 replacement
  if (t === T2 && r === 4) return [ab[1], cd[0], cd[1], cd[2]];        // 1 A/B + 3 C/D owed
  if (t === T6 && r === 4) return [ab[0], cd[0], ab[1], cd[1]];        // captain (seed 6) on board 1
  if (t === T8 && r === 6) return [ab[0], cd[2], ab[1], cd[0]];        // seed 53 on board 2
  const k = r % 3;
  return [ab[k], cd[k], ab[(k + 1) % 3], cd[(k + 1) % 3]];
};

let seed = 20261213;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const outcomes = {};                    // fixture id -> ['H'|'D'|'A'|'X' x 4]; X = no result at close
const BP = [4, 3.5, 3, 2.5];
const ids = {};                         // replacement person ids by number 61-66
let E4board = null, E4fix = null;

for (let r = 0; r < 9; r++) {
  const fx = await fixturesOf(r);

  // ---- events before the lineups
  if (r === 2) {   // E1: Team 02 seed 24 (pot B) disqualified from R3. No email: the replacement registers himself.
    const X = PID[24];
    await as(await capEmail(T2));
    await expectErr('E1: a captain cannot replace a player', "select replace_player($1,$2,'disqualified',2,'A','aaa1')", [sid, X], /Only a host/);
    ok('E1: season host replaces Team 02 seed 24 from R3 (disqualified)', (await replace(SH, X, 'disqualified', 2, 61)) === null);
    ids[61] = await pid(RP(61)[2]);
    await su();
    ok('E1: the replacement takes pot B on Team 02 from R3', JSON.stringify((await q('select team_id, pot, joined_round from season_players where person_id=$1', [ids[61]]))[0]) === JSON.stringify({ team_id: T2.id, pot: 'B', joined_round: 2 }));
    ok('E1: Lichess ID stored in lower case', (await q('select lichess from people where id=$1', [ids[61]]))[0].lichess === 'ajat_shatru');
    await as(mail(RP(61)[2]));
    ok('E1: the replacement registers with Lichess and Chess.com IDs and claims the entry', (await err('select register_me($1,$2,$3)', [RP(61)[1], RP(61)[2], RP(61)[3]])) === null);
    await su();
    ok('E1: registration adds no second person', (await q('select count(*)::int c from people where lichess=$1', ['ajat_shatru']))[0].c === 1 && (await q('select chesscom from people where id=$1', [ids[61]]))[0].chesscom === 'ajatshatru123');
    emailOf[ids[61]] = mail(RP(61)[2]);
    await as('someone.else@test.local');
    const c = (await q('select registration_conflicts($1,$2,$3) m', ['someone.else@test.local', 'AJAT_SHATRU', 'x123']))[0].m;
    ok("E1: the replacement's Lichess ID is taken for other registrations", c.length === 1 && c[0].includes('"ajat_shatru"'), JSON.stringify(c));
    const ab = await AB(T2, 2), cd = await CD(T2, 2);
    const m = await submit(await capEmail(T2), fixOf(fx, T2).id, T2.id, [X, cd[0], ab[0], cd[1]]);
    ok('E1: the captain cannot pick the disqualified player in R3', /does not play for the team/.test(m || ''), m);
  }
  if (r === 5) {   // E4 (second half): the Team 06 replacement comes after R5 is closed.
    ok('E4: season host adds the Team 06 replacement in R6', (await replace(SH, PID[6], 'withdrew', null, 64, mail(RP(64)[2]))) === null);
    ids[64] = await pid(RP(64)[2]); emailOf[ids[64]] = mail(RP(64)[2]);
    await su();
    const j = (await q('select pot, joined_round from season_players where person_id=$1', [ids[64]]))[0];
    ok('E4: the late replacement plays from R6 (the first open round), with pot A', j.pot === 'A' && j.joined_round === 5, JSON.stringify(j));
    ok('E4: the closed R5 lineup still shows the captain who played it', (await lineup(E4fix, T6))[E4board] === PID[6]);
  }
  if (r === 7) {   // E3: the E2 replacement (Team 04) withdraws from R8: a replacement of a replacement.
    await expectErr('E3: the replacement already in the season cannot come in again', "select replace_player($1,$2,'withdrew',7,'X',$3)", [sid, ids[62], 'bharathi20'], /already plays/);
    ok('E3: season host replaces the E2 replacement from R8', (await replace(SH, ids[62], 'withdrew', 7, 63, mail(RP(63)[2]))) === null);
    ids[63] = await pid(RP(63)[2]); emailOf[ids[63]] = mail(RP(63)[2]);
    await su();
    const rows = await q('select p.lichess, sp.pot, sp.joined_round, sp.left_round from season_players sp join people p on p.id=sp.person_id where sp.team_id=$1 and sp.pot=$2 order by p.lichess', [T4.id, 'C']);
    ok('E3: Team 04 pot C chain: seed 37 to R3, ChandraGupta R4-R7, Bimbisara from R8', JSON.stringify(rows) === JSON.stringify([
      { lichess: 'bimbisarali', pot: 'C', joined_round: 7, left_round: null },
      { lichess: 'chandra_gupta', pot: 'C', joined_round: 3, left_round: 7 },
      { lichess: PLAYERS[36][2].toLowerCase(), pot: 'C', joined_round: null, left_round: 3 }]), JSON.stringify(rows));
  }

  // ---- lineups from the captains
  const lineupErrs = [];
  for (const f of fx) for (const tid of [f.home_team, f.away_team]) {
    const t = tm(tid);
    if (t === T2 && r === 4) {
      const ab = await AB(t, r), cd = await CD(t, r);
      const m = await submit(await capEmail(t), f.id, tid, [ab[0], cd[0], ab[1], cd[1]]);
      ok('R5: Team 02 cannot field 2+2 after its Joker with the replacement', /Joker was used in the previous match/.test(m || ''), m);
    }
    const m = await submit(await capEmail(t), f.id, tid, await lineupFor(t, r));
    if (m) lineupErrs.push(`${t.name}: ${m}`);
  }
  ok(`R${r + 1}: every lineup accepted from the captains`, !lineupErrs.length, lineupErrs.join(' | '));
  if (r === 2) ok('E1: the replacement plays R3 for Team 02', (await lineup(fixOf(fx, T2), T2)).includes(ids[61]));

  // ---- events after the lineups, before the deadline
  if (r === 3) {   // E2: Team 04 seed 37 (pot C) withdraws; the R4 lineup is in and he has time slots.
    const f = fixOf(fx, T4), side = f.home_team === T4.id ? 'h' : 'a', b = (await lineup(f, T4)).indexOf(PID[37]);
    await as(emailOf[PID[37]]);
    await expectOk('E2: seed 37 gives time slots for R4', 'select set_slots($1,$2,$3,$4::text[])', [f.id, T4.id, b, '{"1 19:00","2 20:00"}']);
    ok('E2: season host replaces seed 37 from R4 (withdrew)', (await replace(SH, PID[37], 'withdrew', 3, 62, mail(RP(62)[2]))) === null);
    ids[62] = await pid(RP(62)[2]); emailOf[ids[62]] = mail(RP(62)[2]);
    await su();
    ok('E2: the replacement is on the same board of the R4 lineup', (await lineup(f, T4))[b] === ids[62]);
    ok("E2: seed 37's R4 time slots are cleared", (await q('select count(*)::int c from slots where fixture_id=$1 and board=$2 and side=$3', [f.id, b, side]))[0].c === 0);
    ok('E2: the replacement email is stored', (await q('select email from person_contacts where person_id=$1', [ids[62]]))[0]?.email === mail(RP(62)[2]));
    ok('E2: the replacement used no substitution', (await q('select count(*)::int c from substitutions where team_id=$1', [T4.id]))[0].c === 0);
  }
  if (r === 4) {   // E4: Team 06 captain (seed 6) withdraws after the R5 lineup is in. No replacement yet.
    E4fix = fixOf(fx, T6); E4board = (await lineup(E4fix, T6)).indexOf(PID[6]);
    ok('E4: season host records that the Team 06 captain withdrew from R5', (await replace(SH, PID[6], 'withdrew', 4)) === null);
    await su();
    ok('E4: Team 06 has no captain now', (await capOf(T6)) === null);
    ok('E4: the R5 lineup keeps the leaver until someone changes it', (await lineup(E4fix, T6))[E4board] === PID[6]);
    await as(emailOf[PID[6]]);
    await expectErr('E4: the former captain cannot change the lineup', 'select submit_lineup($1,$2,$3::uuid[])', [E4fix.id, T6.id, await lineupFor(T6, 4)], /captain or a host|does not play/);
    await as(SH);
    await expectErr('E4: the host cannot name the leaver captain again', 'update teams set captain_id=$2 where id=$1', [T6.id, PID[6]], /captain must be a player/);
    await expectOk('E4: the host names seed 15 captain of Team 06', 'update teams set captain_id=$2 where id=$1', [T6.id, PID[15]]);
  }

  await reveal(r);
  if (r === 5) {   // the disqualified player of E1 cannot come back as a substitute
    const f = fixOf(fx, T2), L = await lineup(f, T2);
    await as(await capEmail(T2));
    await expectErr('R6: Team 02 cannot bring the disqualified player in as a substitute', 'select make_substitution($1,$2,$3,$4)', [f.id, T2.id, L.indexOf(ids[61]) >= 0 ? L.indexOf(ids[61]) : 0, PID[24]], /does not play|not on the team|not a player/i);
  }

  // ---- results: even boards by the home player, odd boards by the away player
  for (const f of fx) {
    const Lh = await lineup(f, tm(f.home_team)), La = await lineup(f, tm(f.away_team));
    outcomes[f.id] = [];
    const e5 = r === 6 && [f.home_team, f.away_team].includes(T8.id);
    const e5b = e5 ? (await lineup(f, T8)).indexOf(PID[53]) : -1;
    for (let b = 0; b < 4; b++) {
      if (e5 && b === e5b) continue;                                         // played after the replacement
      const x = rnd(), o = x < 0.42 ? 'H' : x < 0.58 ? 'D' : 'A';
      if (r === 4 && f.id === E4fix.id && b === E4board) { outcomes[f.id][b] = 'X'; continue; }   // the leaver's board: no game
      outcomes[f.id][b] = o;
      let who = emailOf[b % 2 ? La[b] : Lh[b]];
      if (r === 2 && f.id === fixOf(fx, T2).id && b === 0) {
        await as(emailOf[PID[24]]);
        const bb = (await lineup(f, T2)).indexOf(ids[61]);
        await expectErr('E1: a member cannot call report_result (a game link is needed)', 'select report_result($1,$2,$3)', [f.id, bb, 'H'], /Paste the Lichess game link/);
      }
      const m = await recErr(f.id, b, o);
      if (m) ok(`R${r + 1} result board ${b + 1} by ${who}`, false, m);
    }
    if (e5) {    // E5: seed 53 withdraws after the reveal; other boards already have results.
      const other = (await lineup(f, T8)).find((x, b) => b !== e5b);
      await as(SH);
      await expectErr('E5: a player who already has an R7 result cannot be replaced from R7', "select replace_player($1,$2,'withdrew',6,'Z','zzz9')", [sid, other], /has a result/);
      await su(); await as(SH);
      await expectErr('E5: a replacement from a closed round is refused', "select replace_player($1,$2,'withdrew',5,'Z','zzz9')", [sid, PID[53]], /closed/);
      ok('E5: season host replaces Team 08 seed 53 from R7 after the reveal', (await replace(SH, PID[53], 'withdrew', 6, 65, mail(RP(65)[2]))) === null);
      ids[65] = await pid(RP(65)[2]); emailOf[ids[65]] = mail(RP(65)[2]);
      await su();
      ok('E5: the replacement takes pot D, whatever his rating', (await q('select pot from season_players where person_id=$1', [ids[65]]))[0].pot === 'D');
      ok('E5: the replacement is on the board in the shown R7 lineup', (await lineup(f, T8))[e5b] === ids[65]);
      { const m5 = await recErr(f.id, e5b, 'D'); ok('E5: the replacement\'s own R7 result is recorded (checked)', m5 === null, m5); }
      outcomes[f.id][e5b] = 'D';
    }
  }
  await as(SH);
  await db.query('update rounds set closed=true where season_id=$1 and round=$2', [sid, r]);
}

// ---------------------------------------------------------------- league check
async function loadLG() {
  await su();
  const d = x => (x instanceof Date ? x.toISOString().slice(0, 10) : x);
  const ts = x => (x instanceof Date ? x.toISOString() : x);
  const season = (await q('select * from seasons where id=$1', [sid]))[0];
  const fixtures = await q('select * from fixtures where season_id=$1', [sid]), fids = fixtures.map(f => f.id);
  const inF = async t => q(`select * from ${t} where fixture_id = any($1::uuid[])`, [fids]);
  return buildState({
    season, fixtures, teams: await q('select * from teams where season_id=$1', [sid]),
    players: await q("select sp.team_id, sp.pot, sp.left_round, sp.left_reason, sp.joined_round, json_build_object('id',p.id,'name',p.name,'lichess',p.lichess) person from season_players sp join people p on p.id=sp.person_id where sp.season_id=$1", [sid]),
    rounds: (await q('select * from rounds where season_id=$1', [sid])).map(x => ({ ...x, day1: d(x.day1), day2: d(x.day2) })),
    submitted: (await q('select * from submitted_lineups($1)', [sid])).map(x => ({ ...x, submitted_at: ts(x.submitted_at) })),
    lineups: await inF('lineups'), substitutions: await inF('substitutions'), results: await inF('results'), slots: await inF('slots'),
    bonus: await q('select * from bonus where season_id=$1', [sid]), tiebreaks: await inF('tiebreaks'), destiny: await inF('destiny_swaps'),
    replacements: await q('select * from replacements where season_id=$1', [sid]),
  });
}
const LG = await loadLG();
const exp = Object.fromEntries(teams.map(t => [t.id, { W: 0, D: 0, L: 0, BP: 0 }]));
const mism = [];
for (let r = 0; r < 9; r++) for (const f of await fixturesOf(r)) {
  let h = 0, a = 0;
  outcomes[f.id].forEach((o, b) => { if (o === 'H') h += BP[b]; else if (o === 'A') a += BP[b]; else if (o === 'D') { h += BP[b] / 2; a += BP[b] / 2; } });
  const H = exp[f.home_team], A = exp[f.away_team];
  if (h > a) { H.W++; A.L++; } else if (a > h) { A.W++; H.L++; } else { H.D++; A.D++; }
  H.BP += h; A.BP += a;
  const x = LG.fx[f.id], s = R.matchScore(LG, x.r, x.i);
  if (s.h !== h || s.a !== a || !s.done) mism.push(`R${r + 1} ${f.slot}: app ${s.h}-${s.a}, expected ${h}-${a}`);
}
ok('45 matches: every app score matches the independent sum (with replacements on the boards)', !mism.length, mism.slice(0, 5).join(' | '));
const table = R.standings(LG);
const tblErr = table.filter(x => { const e = exp[LG.teams[x.i].id]; return x.W !== e.W || x.D !== e.D || x.L !== e.L || x.BP !== e.BP || x.Pts !== e.BP; }).map(x => x.name);
ok('league table (Pts = board points, no bonus or penalty) matches for all 10 teams', !tblErr.length, tblErr.join(','));
const w2 = R.walk(LG, LG.tIdx[T2.id]);
ok("the app's sequence walk of Team 02 shows the Joker in R4 and 1+3 in R5", w2.kinds[3] === 'joker' && w2.kinds[4] === 'comp', JSON.stringify(w2.kinds));
ok('6 replacement rows, the E4 row filled in later', (await q('select count(*)::int c from replacements where season_id=$1 and in_person is not null', [sid]))[0].c === 5);
// League games: app and database agree for leavers and replacements.
const lgErr = [];
for (const p of [PID[24], PID[37], PID[6], PID[53], ids[61], ids[62], ids[63], ids[64], ids[65]]) {
  const js = R.leagueGames(LG, p), sq = (await q('select league_games($1,$2) g', [sid, p]))[0].g;
  if (js !== sq) lgErr.push(`${p}: app ${js}, db ${sq}`);
}
ok('league games of leavers and replacements agree in app and database', !lgErr.length, lgErr.join(' | '));
// Board coverage: no warning names a player who left.
const left = new Set([PID[24], PID[37], PID[6], PID[53], ids[62]].map(id => LG.pm[id]?.name));
const covWarn = teams.flatMap(t => R.coverage(LG, LG.tIdx[t.id]).warn.map(w => `${t.name}: ${w}`));
ok('board coverage warns about no player who left', !covWarn.some(w => [...left].some(n => w.includes(n))), covWarn.join(' | '));
// A replacement takes over the boards of the player(s) he replaced; each player keeps his own games.
const own = id => { const g = [0, 0, 0, 0]; for (let r = 0; r < 9; r++) { const L = LG.lineups[LG.pm[id].t + '|' + r]; if (L) L.b.forEach((x, b) => { if (x === id) g[b]++; }); } return g; };
const sum = (...a) => a.reduce((s, g) => s.map((v, i) => v + g[i]), [0, 0, 0, 0]);
const chains = [[ids[61], [PID[24]]], [ids[62], [PID[37]]], [ids[63], [PID[37], ids[62]]], [ids[64], [PID[6]]], [ids[65], [PID[53]]]];
const inhErr = [];
for (const [rid, before] of chains) {
  const cv = R.coverage(LG, LG.pm[rid].t), want = sum(...before.map(own));
  if (JSON.stringify(cv.inh[rid]) !== JSON.stringify(want)) inhErr.push(`${LG.pm[rid].name}: inherited ${cv.inh[rid]}, expected ${want}`);
  if (JSON.stringify(cv.c[rid]) !== JSON.stringify(own(rid))) inhErr.push(`${LG.pm[rid].name}: own ${cv.c[rid]}, expected ${own(rid)}`);
  const needWant = sum(want, own(rid)).map(v => Math.max(0, 1 - v));
  if (JSON.stringify(cv.need[rid]) !== JSON.stringify(needWant)) inhErr.push(`${LG.pm[rid].name}: needs ${cv.need[rid]}, expected ${needWant}`);
  for (const b of before) if (JSON.stringify(cv.c[b]) !== JSON.stringify(own(b))) inhErr.push(`leaver ${LG.pm[b].name}: record changed`);
}
ok('5 league replacements take over the boards of the players they replaced (Bimbisara: both earlier players); records stay separate', !inhErr.length, inhErr.join(' | '));
console.log('Board coverage of the replacements at the end of the league (own games + taken over):');
for (const [rid, before] of chains) { const cv = R.coverage(LG, LG.pm[rid].t);
  console.log(`  ${LG.pm[rid].name} replaced ${before.map(b => LG.pm[b].name).join(' and ')}: own ${cv.c[rid].join('/')} + taken over ${cv.inh[rid].join('/')}; still needs ${R.needText(cv.need[rid]) || 'nothing'}`); }
console.log('\nTest Season 3 league table');
table.forEach((x, k) => console.log(`${String(k + 1).padStart(2)}. ${x.name}  W${x.W} D${x.D} L${x.L}  BP ${R.fmt(x.BP)}  Pts ${R.fmt(x.Pts)}`));

// ---------------------------------------------------------------- playoffs: knockout, 4 teams, by the season host
for (const [k, t] of teams.entries()) for (const battle of [1, 2]) { await as(SH); await db.query('insert into bonus (season_id, team_id, battle, place) values ($1,$2,$3,$4)', [sid, t.id, battle, ((k * 3 + battle * 5) % 10) + 1]); }
let LP = await loadLG();
const st = R.standings(LP), seeds = st.slice(0, 4).map(x => LP.teams[x.i].id);
ok('no tie at the playoff cut', !(st[3].tie && st[4].tie));
const six = async (t, r) => (await cur(tm(t), r)).map(p => p.id);
const PBP = [4, 3.5, 3, 2.5, 2, 2];
const play = async (f, os) => { for (let b = 0; b < 6; b++) { await as(SH); const m = await err('select report_result($1,$2,$3)', [f.id, b, os[b]]); if (m) ok('playoff result', false, m); } };
const stage = async (s, slot, h, a, name) => {
  await as(SH);
  await expectOk(`season host creates ${name}: ${tm(h).name} v ${tm(a).name}`, 'select add_playoff_match($1,$2,$3,$4,$5)', [sid, s, slot, h, a]);
  await db.query('update rounds set day1=current_date + 2, day2=current_date + 3 where season_id=$1 and round=$2', [sid, 100 + s]);
  const f = (await q('select * from fixtures where season_id=$1 and round=$2 and slot=$3', [sid, 100 + s, slot]))[0];
  for (const t of [h, a]) { const m = await submit(await capEmail(tm(t)), f.id, t, await six(t, 100 + s)); ok(`${name}: captain of ${tm(t).name} sends all 6 players`, !m, m); }
  return f;
};
const showStage = async s => { await su(); await db.query('update rounds set day1=current_date, day2=current_date + 1 where season_id=$1 and round=$2', [sid, 100 + s]); };

const SF1 = await stage(0, 0, seeds[0], seeds[3], 'Semi-final 1');
const SF2 = await stage(0, 1, seeds[1], seeds[2], 'Semi-final 2');
await showStage(0);
await play(SF1, ['D', 'D', 'D', 'D', 'D', 'D']);           // level 8.5-8.5
await play(SF2, ['A', 'H', 'A', 'A', 'D', 'H']);           // 3.5+1+2 = 6.5 v 4+3+2.5+1 = 10.5
LP = await loadLG();
ok('Semi-final 1 is level', R.playoffTied(LP.po, 0, 0));
const pickTb = async (f, g) => { for (const t of [f.home_team, f.away_team]) {
  const js = R.tiebreakCandidates(LP, f.round - 100, f.slot, LP.tIdx[t], g).map(p => p.id).sort();
  const sq = (await q('select tiebreak_candidates($1,$2,$3) c', [f.id, t, g]))[0].c.sort();
  ok(`${tm(t).name} game ${g + 1}: tiebreak candidates agree in app and database (${js.length})`, js.length > 0 && js.join() === sq.join(), JSON.stringify([js, sq]));
  if (sq.length > 1) { await as(await capEmail(tm(t))); await expectOk(`${tm(t).name}: captain picks the tiebreak player`, 'select set_tiebreak_player($1,$2,$3,$4)', [f.id, t, g, sq[0]]); }
} };
await pickTb(SF1, 0);
await as(SH); await expectOk('Semi-final 1 tiebreak game 1: home wins', "select report_tiebreak($1,0,'H')", [SF1.id]);
await as(SH); await db.query('update rounds set closed=true where season_id=$1 and round=100', [sid]);
LP = await loadLG();
let br = R.playoffBracket(LP, seeds.map(id => LP.tIdx[id]));
const FIN = br.matches.find(x => x.key === 'F'), fh = LP.teams[FIN.ht].id, fa = LP.teams[FIN.at].id;
ok('bracket: Final = seed 1 v seed 3', fh === seeds[0] && fa === seeds[2]);

// E6: a finalist of seed 1's team (pot A/B, not the captain) is disqualified before the final.
const capF = await capOf(tm(fh));
const out6 = (await cur(tm(fh), 101)).find(p => 'AB'.includes(p.pot) && p.id !== capF).id;
await as(SH);
await expectErr('E6: a replacement from the closed semi-final round is refused', "select replace_player($1,$2,'disqualified',100,'Z','zzz8')", [sid, out6], /closed/);
ok('E6: season host replaces a finalist from the final (disqualified)', (await replace(SH, out6, 'disqualified', 101, 66, mail(RP(66)[2]))) === null);
ids[66] = await pid(RP(66)[2]); emailOf[ids[66]] = mail(RP(66)[2]);
LP = await loadLG();
{ // The semi-final tiebreak as played: app and database must still agree after the replacement.
  const js = R.tiebreakCandidates(LP, 0, 0, LP.tIdx[fh], 0).map(p => p.id).sort();
  const sq = (await q('select tiebreak_candidates($1,$2,0) c', [SF1.id, fh]))[0].c.sort();
  ok('E6: the semi-final tiebreak candidates stay the same in app and database after the replacement', js.join() === sq.join() && !js.includes(ids[66]), JSON.stringify([js, sq]));
}
const F = await (async () => {
  await as(SH);
  await expectOk('season host creates the Final', 'select add_playoff_match($1,1,0,$2,$3)', [sid, fh, fa]);
  await db.query('update rounds set day1=current_date + 2, day2=current_date + 3 where season_id=$1 and round=101', [sid]);
  return (await q('select * from fixtures where season_id=$1 and round=101', [sid]))[0];
})();
const sixF = await six(fh, 101);
ok('E6: the finalist team has 6 players with the replacement', sixF.length === 6 && sixF.includes(ids[66]) && !sixF.includes(out6));
const withOut = sixF.map(x => (x === ids[66] ? out6 : x));
const mF = await submit(await capEmail(tm(fh)), F.id, fh, withOut);
ok('E6: the captain cannot put the disqualified player in the final', /does not play for the team/.test(mF || ''), mF);
for (const t of [fh, fa]) { const m = await submit(await capEmail(tm(t)), F.id, t, await six(t, 101)); ok(`Final: captain of ${tm(t).name} sends all 6 players`, !m, m); }
await showStage(1);
await play(F, ['D', 'D', 'D', 'D', 'D', 'D']);              // 4+1.5+2.5+1 = 9 v 3.5+1.5+2+1 = 8 ... adjusted below
   // 2+1.5+2.5+1 = 7 ... level check below
LP = await loadLG();
const sF = R.matchScore(LP.po, 1, 0);
ok(`Final score in app = database (${sF.h}-${sF.a})`, JSON.stringify((await q('select playoff_score($1) s', [F.id]))[0].s.map(Number).slice(0, 2)) === JSON.stringify([sF.h, sF.a]));
if (!R.playoffTied(LP.po, 1, 0)) { await as(SH); await db.query("select report_result($1,4,'D')", [F.id]); LP = await loadLG(); }
ok('the Final is level', R.playoffTied(LP.po, 1, 0), JSON.stringify(R.matchScore(LP.po, 1, 0)));
const kc = (await q('select tiebreak_candidates($1,$2,0) c', [F.id, fh]))[0].c;
ok('E6: the replacement (0 league games) is the only tiebreak candidate of his team', kc.length === 1 && kc[0] === ids[66], JSON.stringify(kc));
ok('E6: the replacement has 0 league games in app and database', R.leagueGames(LP, ids[66]) === 0 && (await q('select league_games($1,$2) g', [sid, ids[66]]))[0].g === 0);
await pickTb(F, 0);
await as(SH);   // BT-4: only a host calls report_tiebreak
await expectOk('E6: the host records the drawn tiebreak game 1 of the replacement', "select report_tiebreak($1,0,'D')", [F.id]);
LP = await loadLG();
await pickTb(F, 1);
const g1 = (await q('select home_person from tiebreaks where fixture_id=$1 and game=1', [F.id]))[0]?.home_person;
ok('tiebreak game 2: the replacement does not play again', g1 !== ids[66]);
await as(SH); await expectOk('tiebreak game 2: away wins', "select report_tiebreak($1,1,'A')", [F.id]);
LP = await loadLG();
br = R.playoffBracket(LP, seeds.map(id => LP.tIdx[id]));
ok('champion = seed 3 (won the final on tiebreak game 2)', br.champion === LP.tIdx[fa]);
console.log(`Playoffs: SF1 ${tm(seeds[0]).name} beat ${tm(seeds[3]).name} on tiebreak; SF2 ${tm(seeds[2]).name} beat ${tm(seeds[1]).name}; champion ${tm(fa).name}`);
await su();
console.log('Replacements: ' + (await q(`select t.name team, o.name out_p, i.name in_p, r.reason, r.from_round from replacements r join teams t on t.id=r.team_id
  join people o on o.id=r.out_person left join people i on i.id=r.in_person where r.season_id=$1 order by r.from_round`, [sid])).map(x => `${x.team} R${x.from_round + 1}: ${x.out_p} -> ${x.in_p} (${x.reason})`).join('; '));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
