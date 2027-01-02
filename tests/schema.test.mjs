import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
const SCHEMA = new URL('../supabase/schema.sql', import.meta.url);
const db = new PGlite();
let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };
const q = async (sql, p) => (await db.query(sql, p)).rows;
const su = async () => { await db.exec('reset role'); await db.exec("select set_config('request.jwt.claims','',false)"); };
const as = async (email) => { await db.exec('reset role'); await db.exec('set role authenticated'); await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ email })]); };
const svc = async () => { await db.exec('reset role'); await db.exec(`select set_config('request.jwt.claims','{"role":"service_role"}',false)`); };
const anon = async () => { await db.exec('reset role'); await db.exec('set role anon'); await db.exec("select set_config('request.jwt.claims','',false)"); };
const err = async (sql, p) => { try { await db.query(sql, p); return null; } catch (e) { return e.message; } };
const expectErr = async (n, sql, p, re) => { const m = await err(sql, p); ok(n, m !== null && (!re || re.test(m)), 'got: ' + m); };
const expectOk = async (n, sql, p) => { const m = await err(sql, p); ok(n, m === null, 'got: ' + m); };
// BT-2 (migration 022): non-hosts no longer call report_result. The Edge Function checks the game, then the service role calls record_checked_result.
let gseq = 0;
const recSql = (fid, b, o) => ['select record_checked_result($1,$2,$3,$4,$5,(select id from people limit 1))', [fid, b, o, `https://lichess.org/Gm${String(++gseq).padStart(6, '0')}`, `Gm${String(gseq).padStart(6, '0')}`]];
const LINK_MSG = /Paste the Lichess game link/;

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
try { await db.exec(fs.readFileSync(SCHEMA, 'utf8')); ok('schema.sql loads', true); }
catch (e) { ok('schema.sql loads', false, e.message + ' pos=' + e.position); process.exit(1); }

const HOST = 'host@x.com';
await db.exec(`insert into hosts (email, permanent) values ('${HOST}', true)`);
await as(HOST);
await db.exec("insert into seasons (name, slug) values ('S1','s1')");
const s1 = (await q("select id from seasons where slug='s1'"))[0].id;
const rows = [];
for (let t = 1; t <= 8; t++) for (let k = 1; k <= 6; k++)
  rows.push({ team: 'Team ' + t, name: `P${t}_${k}`, lichess: `u${t}_${k}`, pot: ['A', 'B', 'A', 'C', 'D', 'C'][k - 1], email: `p${t}_${k}@x.com`, captain: k === 1, ...(t === 1 && k === 1 ? { telegram: '@abc_12' } : {}) });
await expectOk('import_roster s1', 'select import_roster($1,$2::jsonb)', [s1, JSON.stringify(rows)]);
await su();
ok('8 teams', (await q('select count(*)::int c from teams where season_id=$1', [s1]))[0].c === 8);
ok('48 season_players', (await q('select count(*)::int c from season_players where season_id=$1', [s1]))[0].c === 48);
ok('48 people', (await q('select count(*)::int c from people'))[0].c === 48);
ok('8 captains set', (await q('select count(*)::int c from teams where captain_id is not null'))[0].c === 8);
ok("telegram '@abc_12' stored as 'abc_12'", (await q("select telegram from person_contacts pc join people p on p.id=pc.person_id where p.lichess='u1_1'"))[0].telegram === 'abc_12');
ok('persons without telegram have null telegram', (await q("select count(*)::int c from person_contacts where telegram is not null"))[0].c === 1);

// start_season s1
const teams = await q("select id, name from teams where season_id=$1 order by name", [s1]);
await as(HOST);
await expectErr('start_season s1 without fixtures fails', 'select start_season($1)', [s1], /Generate the fixtures first/);
// Round 0 starts NOT revealed: day1 = today + 2 -> reveal is tomorrow 18:00 UTC.
await db.query("insert into rounds (season_id, round, day1, day2) values ($1,0,current_date + 2,current_date + 3)", [s1]);
for (let i = 0; i < 4; i++) await db.query('insert into fixtures (season_id,round,slot,home_team,away_team) values ($1,0,$2,$3,$4)', [s1, i, teams[i].id, teams[7 - i].id]);
await expectOk('start_season s1 works', 'select start_season($1)', [s1]);
await su();
ok('4 fixtures, season s1 active', (await q('select count(*)::int c from fixtures where season_id=$1', [s1]))[0].c === 4 && (await q('select status from seasons where id=$1', [s1]))[0].status === 'active');
ok('rounds row for round 0 exists, not closed', (await q('select closed from rounds where season_id=$1 and round=0', [s1]))[0].closed === false);

const fx = (await q('select id, home_team h, away_team a from fixtures where season_id=$1 and round=0 and slot=0', [s1]))[0];
const fx1 = (await q('select id, home_team h, away_team a from fixtures where season_id=$1 and round=0 and slot=1', [s1]))[0];
const pid = async (lich) => (await q('select id from people where lichess=$1', [lich]))[0].id;
const homeN = teams[0].name.split(' ')[1], awayN = teams[7].name.split(' ')[1];
const H = (k) => `p${homeN}_${k}@x.com`, A = (k) => `p${awayN}_${k}@x.com`;
const hp = {}, ap = {};
for (let k = 1; k <= 6; k++) { hp[k] = await pid(`u${homeN}_${k}`); ap[k] = await pid(`u${awayN}_${k}`); }
// third teams: fx1 = slot 1 (Team 2 vs Team 7), same round, different match
const n2 = teams[1].name.split(' ')[1], n7 = teams[6].name.split(' ')[1];
const E = (n, k) => `p${n}_${k}@x.com`;
const tp2 = {}, tp7 = {};
for (let k = 1; k <= 6; k++) { tp2[k] = await pid(`u${n2}_${k}`); tp7[k] = await pid(`u${n7}_${k}`); }
const hostDays = async (d1, d2) => { await su(); await db.query('update rounds set day1 = current_date + $1::int, day2 = current_date + $2::int where season_id=$3 and round=0', [d1, d2, s1]); };

// bot tables: hosts only
await as(HOST);
await db.exec("insert into bot_state values ('offset','1')");
await db.exec("insert into bot_log (key) values ('reminder-1')");
ok('host reads bot_state/bot_log', (await q('select * from bot_state')).length === 1 && (await q('select * from bot_log')).length === 1);
await as(H(1));
ok('non-host user reads 0 bot_state rows', (await q('select * from bot_state')).length === 0);
ok('non-host user reads 0 bot_log rows', (await q('select * from bot_log')).length === 0);
await anon();
ok('anon reads 0 bot_state rows', (await q('select * from bot_state')).length === 0);
ok('anon reads 0 bot_log rows', (await q('select * from bot_log')).length === 0);

await as(H(1));
await expectErr('submit_lineup with other-team player fails', 'select submit_lineup($1,$2,$3::uuid[])', [fx.id, fx.h, [hp[1], hp[2], hp[4], ap[5]]], /not on the team/);
await as(H(2));
await expectErr('submit_lineup by non-captain fails', 'select submit_lineup($1,$2,$3::uuid[])', [fx.id, fx.h, [hp[1], hp[2], hp[4], hp[5]]], /Only the team captain/);
await as(H(1));
await expectOk('home captain submit_lineup ok', 'select submit_lineup($1,$2,$3::uuid[])', [fx.id, fx.h, [hp[1], hp[2], hp[4], hp[5]]]);

// ---- unrevealed round (day1 = today + 2): lineup hidden from every other team and anon
await su();
ok('round 0 not revealed', (await q('select lineup_revealed($1) r', [fx.id]))[0].r === false);
await as(A(1));
ok('away captain cannot see home lineup (unrevealed)', (await q('select * from lineups where fixture_id=$1 and team_id=$2', [fx.id, fx.h])).length === 0);
await as(E(n2, 1));
ok('third-team captain cannot see lineup (unrevealed)', (await q('select * from lineups where fixture_id=$1', [fx.id])).length === 0);
await as(E(n2, 2));
ok('third-team player cannot see lineup (unrevealed)', (await q('select * from lineups where fixture_id=$1', [fx.id])).length === 0);
await anon();
ok('anon cannot see lineup (unrevealed)', (await q('select * from lineups where fixture_id=$1', [fx.id])).length === 0);
ok('submitted_lineups(season) anon = 1 row', (await q('select * from submitted_lineups($1)', [s1])).length === 1);
await as(H(2));
ok('home team player sees own lineup (unrevealed)', (await q('select * from lineups where fixture_id=$1', [fx.id])).length === 1);
await as(H(1));
ok('home captain sees own lineup (unrevealed)', (await q('select * from lineups where fixture_id=$1', [fx.id])).length === 1);
await as(HOST);
ok('host sees lineup (unrevealed)', (await q('select * from lineups where fixture_id=$1', [fx.id])).length === 1);
// captain of team X cannot act for team Y
await as(H(1));
await expectErr('captain of X submit_lineup for team Y fails', 'select submit_lineup($1,$2,$3::uuid[])', [fx.id, fx.a, [ap[1], ap[2], ap[4], ap[5]]], /Only the team captain/);
await as(E(n2, 1));
await expectErr('captain of third team submit_lineup for a team in another match fails', 'select submit_lineup($1,$2,$3::uuid[])', [fx.id, fx.h, [hp[1], hp[2], hp[4], hp[5]]], /does not play|Only the team captain/);
// home captain can edit before reveal
await as(H(1));
await expectOk('home captain resubmit (edit) before reveal ok', 'select submit_lineup($1,$2,$3::uuid[])', [fx.id, fx.h, [hp[1], hp[3], hp[4], hp[5]]]);
await expectOk('home captain resubmit back to original before reveal ok', 'select submit_lineup($1,$2,$3::uuid[])', [fx.id, fx.h, [hp[1], hp[2], hp[4], hp[5]]]);
await su();
ok('home lineup boards restored', (await q('select boards from lineups where fixture_id=$1 and team_id=$2', [fx.id, fx.h]))[0].boards[1] === hp[2]);

await as(A(1));
await expectOk('away captain submit ok', 'select submit_lineup($1,$2,$3::uuid[])', [fx.id, fx.a, [ap[1], ap[2], ap[4], ap[5]]]);
ok('away captain sees only own lineup (unrevealed)', (await q('select * from lineups where fixture_id=$1', [fx.id])).length === 1);
await anon();
ok('anon sees 0 lineups (both in, unrevealed)', (await q('select * from lineups where fixture_id=$1', [fx.id])).length === 0);
ok('submitted_lineups(season) anon = 2 rows', (await q('select * from submitted_lineups($1)', [s1])).length === 2);
await as(HOST);
ok('host sees 2 lineups (unrevealed)', (await q('select * from lineups where fixture_id=$1', [fx.id])).length === 2);

// substitutions before reveal: captain fails, host works
await as(H(1));
await expectErr('captain substitution before reveal fails', 'select make_substitution($1,$2,0,$3)', [fx.id, fx.h, hp[3]], /Substitutions start at 23:30/);
await as(HOST);
await expectOk('host substitution before reveal ok (away board 3 k5->k6)', 'select make_substitution($1,$2,3,$3)', [fx.id, fx.a, ap[6]]);
await su();
ok('host substitution stored for away team', (await q('select * from substitutions where team_id=$1', [fx.a])).length === 1);
// host can submit for any team before reveal (fx1 away team)
await as(HOST);
await expectOk('host submit_lineup for any team ok (fx1 away, unrevealed)', 'select submit_lineup($1,$2,$3::uuid[])', [fx1.id, fx1.a, [tp7[1], tp7[2], tp7[4], tp7[5]]]);

// ---- reveal the round: day1 = yesterday -> reveal was the day before yesterday 18:00 UTC
await hostDays(-1, 1);
ok('round 0 revealed', (await q('select lineup_revealed($1) r', [fx.id]))[0].r === true);
// Round 0 has 3 of 8 lineups in. Readers outside a submitted team see none of them.
await anon();
ok('anon sees 0 lineups (revealed, round not complete)', (await q('select * from lineups where fixture_id=$1', [fx.id])).length === 0);
await as(E(n2, 1));
ok('captain of team without lineup sees 0 other lineups (revealed)', (await q('select * from lineups where fixture_id=$1', [fx.id])).length === 0);
ok('captain of team without lineup sees 0 substitutions of others', (await q('select * from substitutions where fixture_id=$1', [fx.id])).length === 0);
await as(E(n7, 2));
ok('player of submitted third team sees 2 lineups (revealed)', (await q('select * from lineups where fixture_id=$1', [fx.id])).length === 2);
await as(A(1));
ok('away captain sees 2 lineups (revealed)', (await q('select * from lineups where fixture_id=$1', [fx.id])).length === 2);
await as(H(1));
await expectErr('home resubmit after reveal fails: deadline passed', 'select submit_lineup($1,$2,$3::uuid[])', [fx.id, fx.h, [hp[1], hp[3], hp[4], hp[5]]], /The lineup deadline has passed\. Use a substitution instead\./);
await as(E(n2, 1));
// fx1: away team (Team 7) is in, home team (Team 2) is late. Team 7's lineup stays hidden from other teams.
await as(E(n7, 2));
ok('own team sees its lineup while the opponent is late', (await q('select * from lineups where fixture_id=$1', [fx1.id])).length === 1);
await as(A(2));
ok('submitted team cannot see a lineup whose opponent is late', (await q('select * from lineups where fixture_id=$1', [fx1.id])).length === 0);
await anon();
ok('anon cannot see a lineup whose opponent is late', (await q('select * from lineups where fixture_id=$1', [fx1.id])).length === 0);
// The 13:00 IST forfeit time (migration 011) depends on the clock: pin it for these checks, then restore it.
const forfeitAt = async expr => { await su(); await db.exec(`create or replace function lineup_forfeit_at(p_fixture uuid) returns timestamptz language sql stable as $$ select ${expr} $$`); };
await forfeitAt("now() - interval '1 minute'");
await as(E(n2, 1));
await expectErr('after 13:00 IST on day 1 a captain cannot send a missing lineup', 'select submit_lineup($1,$2,$3::uuid[])', [fx1.id, fx1.h, [tp2[1], tp2[2], tp2[4], tp2[5]]], /past 13:00 IST on playing day 1/);
await forfeitAt("now() + interval '1 hour'");
await as(E(n2, 1));
await expectOk('team with no lineup can still submit late (fx1 home)', 'select submit_lineup($1,$2,$3::uuid[])', [fx1.id, fx1.h, [tp2[1], tp2[2], tp2[4], tp2[5]]]);
ok('late team sees other lineups once its own is in', (await q('select * from lineups where fixture_id=$1', [fx.id])).length === 2);
ok('late team sees its opponent once its own is in', (await q('select * from lineups where fixture_id=$1', [fx1.id])).length === 2);
await as(A(2));
ok('other teams see the match once both lineups are in', (await q('select * from lineups where fixture_id=$1', [fx1.id])).length === 2);
ok('submitted_lineups marks the late lineup', (await q('select late from submitted_lineups($1) where fixture_id=$2 and team_id=$3', [s1, fx1.id, fx1.h]))[0].late === true);
ok('on-time lineups are not late', (await q('select count(*)::int c from submitted_lineups($1) where late', [s1]))[0].c === 1);
await forfeitAt(`(select (r.day1 + time '07:30') at time zone 'UTC' from fixtures f join rounds r on r.season_id = f.season_id and r.round = f.round where f.id = p_fixture)`);
await as(E(n2, 1));
await expectErr('late submit then edit fails', 'select submit_lineup($1,$2,$3::uuid[])', [fx1.id, fx1.h, [tp2[1], tp2[3], tp2[4], tp2[5]]], /deadline has passed/);
await as(H(1));
await expectErr('captain of X substitution for team Y fails', 'select make_substitution($1,$2,0,$3)', [fx.id, fx.a, ap[3]], /Only the team captain/);
await as(HOST);
await expectOk('host can resubmit any lineup after reveal', 'select submit_lineup($1,$2,$3::uuid[])', [fx1.id, fx1.a, [tp7[1], tp7[2], tp7[4], tp7[5]]]);
// captain must be a player on the team
await expectErr('setting captain to a non-member fails (trigger)', 'update teams set captain_id=$1 where id=$2', [ap[1], fx.h], /The captain must be a player on the team\./);
await su();
ok('captain unchanged after rejected update', (await q('select captain_id from teams where id=$1', [fx.h]))[0].captain_id === hp[1]);

// result lock (decided 2027-01-02): a board with a result cannot be substituted, not even by a host; a host deletes the result first
const LOCK = /Board 1 already has a result\. A host must delete the result first\./;
await as(HOST);
await expectOk('host saves a result on board 1', "select report_result($1,0,'H')", [fx.id]);
await as(H(1));
await expectErr('captain substitution on a board with a result refused', 'select make_substitution($1,$2,0,$3)', [fx.id, fx.h, hp[3]], LOCK);
await as(HOST);
await expectErr('host substitution on a board with a result refused', 'select make_substitution($1,$2,0,$3)', [fx.id, fx.h, hp[3]], LOCK);
await expectOk('host deletes the board result (empty outcome)', "select report_result($1,0,'')", [fx.id]);
await su();
ok('the board result is gone', (await q('select * from results where fixture_id=$1 and board=0', [fx.id])).length === 0);
// the same lock for a host lineup correction (submit_lineup)
const L0 = [hp[1], hp[2], hp[4], hp[5]];
await as(HOST);
await expectOk('host saves a result on board 1 again', "select report_result($1,0,'H')", [fx.id]);
await expectOk('host correction of a free board (board 4) is allowed', 'select submit_lineup($1,$2,$3::uuid[])', [fx.id, fx.h, [hp[1], hp[2], hp[4], hp[6]]]);
await expectOk('host correction with the same player on the board with a result is allowed', 'select submit_lineup($1,$2,$3::uuid[])', [fx.id, fx.h, L0]);
await expectErr('host correction that changes the board with a result is refused', 'select submit_lineup($1,$2,$3::uuid[])', [fx.id, fx.h, [hp[3], hp[2], hp[4], hp[5]]], LOCK);
await expectOk('the other team of the match is not locked by that result', 'select submit_lineup($1,$2,$3::uuid[])', [fx.id, fx.a, (await q('select boards from lineups where fixture_id=$1 and team_id=$2', [fx.id, fx.a]))[0].boards]);
await expectOk('host deletes the board result before the correction', "select report_result($1,0,'')", [fx.id]);
await expectOk('host correction of board 1 is allowed after the result is deleted', 'select submit_lineup($1,$2,$3::uuid[])', [fx.id, fx.h, [hp[3], hp[2], hp[4], hp[5]]]);
await expectOk('host restores the lineup', 'select submit_lineup($1,$2,$3::uuid[])', [fx.id, fx.h, L0]);
// substitutions
await as(H(1));
await expectOk('sub1 same-group (A board0 k1->k3)', 'select make_substitution($1,$2,0,$3)', [fx.id, fx.h, hp[3]]);
await su();
ok('substitutions row 1 correct', (await q('select * from substitutions where team_id=$1', [fx.h])).length === 1);
const b = (await q('select boards from lineups where fixture_id=$1 and team_id=$2', [fx.id, fx.h]))[0].boards;
ok('lineups.boards updated', b[0] === hp[3] && b[1] === hp[2]);
await as(H(1));
await expectOk('sub2 same-group (C board2 k4->k6)', 'select make_substitution($1,$2,2,$3)', [fx.id, fx.h, hp[6]]);
await expectErr('sub3 fails (subs=2)', 'select make_substitution($1,$2,1,$3)', [fx.id, fx.h, hp[1]], /No substitutions left/);
await su();
ok('2 substitutions rows total', (await q('select * from substitutions where team_id=$1', [fx.h])).length === 2);

// slots ("D HH:MM")
await as(H(3));
await expectOk('set_slots by board-0 player ok', 'select set_slots($1,$2,0,$3::text[])', [fx.id, fx.h, ['1 20:00', '2 21:30']]);
await as(H(4)); // k4 was subbed out -> not on board
await expectErr('set_slots by other player fails', 'select set_slots($1,$2,0,$3::text[])', [fx.id, fx.h, ['1 20:00']], /Only the player on this board/);
await as(H(3));
await expectErr("set_slots '2 23:30' rejected", 'select set_slots($1,$2,0,$3::text[])', [fx.id, fx.h, ['2 23:30']], /playing day|23:00/);
await expectErr("set_slots plain '20:00' rejected", 'select set_slots($1,$2,0,$3::text[])', [fx.id, fx.h, ['20:00']], /playing day|23:00/);
await expectErr("set_slots '3 20:00' rejected", 'select set_slots($1,$2,0,$3::text[])', [fx.id, fx.h, ['3 20:00']], /playing day|23:00/);
await expectOk("set_slots '2 22:59' accepted", 'select set_slots($1,$2,0,$3::text[])', [fx.id, fx.h, ['1 20:00', '2 21:30', '2 22:59']]);
await expectOk('set_slots back to 2 entries', 'select set_slots($1,$2,0,$3::text[])', [fx.id, fx.h, ['1 20:00', '2 21:30']]);
await su();
ok('slots row stored', (await q("select times from slots where fixture_id=$1 and board=0 and side='h'", [fx.id]))[0]?.times.join() === '1 20:00,2 21:30');

// results
await as(A(2));
await expectErr('report_result by away board-1 player refused (BT-2: link needed)', "select report_result($1,1,'A','https://lichess.org/abc')", [fx.id], LINK_MSG);
await svc();
await expectOk('checked result for away board 1 ok (service role)', ...recSql(fx.id, 1, 'A'));
await su();
{ const r = (await q('select source, note from results where fixture_id=$1 and board=1', [fx.id]))[0]; ok("report_result sets source 'app'", r.source === 'app' && r.note === null); }
await anon();
await expectErr('report_result by anon denied', "select report_result($1,1,'H')", [fx.id], /permission denied/);

// round complete: all 8 lineups of round 0 in -> anon sees them
await as(HOST);
for (const k of [2, 3]) {
  const f = (await q('select id, home_team h, away_team a from fixtures where season_id=$1 and round=0 and slot=$2', [s1, k]))[0];
  for (const tm of [f.h, f.a]) {
    const ids = (await q("select person_id from season_players where team_id=$1 order by pot, person_id", [tm])).map(x => x.person_id);
    // pots sorted A,A,B,C,C,D -> 2 A/B + 2 C/D
    await expectOk('host submits remaining lineup', 'select submit_lineup($1,$2,$3::uuid[])', [f.id, tm, [ids[0], ids[1], ids[3], ids[4]]]);
  }
}
await anon();
ok('anon sees lineups once every lineup of the round is in', (await q('select * from lineups where fixture_id=$1', [fx.id])).length === 2);
ok('host-sent lineups after the deadline are late too', (await q('select count(*)::int c from submitted_lineups($1) where late', [s1]))[0].c === 5);
await as(HOST);
await expectOk('host clears a late flag', 'update lineups set late=false where fixture_id=$1 and team_id=$2', [fx1.id, fx1.h]);

// result cutoff: 23:00 IST on day 2
await hostDays(-3, -1);
await svc();
await expectErr('checked result after the cutoff fails', ...recSql(fx.id, 2, 'D'), /Results closed/);
await as(H(1));
await expectErr('captain report_result is refused (link needed)', "select report_result($1,2,'D')", [fx.id], LINK_MSG);
await as(HOST);
await expectOk('host result after the cutoff ok', "select report_result($1,2,'D')", [fx.id]);
await hostDays(-1, 1);

// contacts
await as(H(3));
const pc = await q('select * from person_contacts');
ok('player reads only own contact row', pc.length === 1 && pc[0].email === H(3));
await anon();
ok('anon reads 0 person_contacts', (await q('select * from person_contacts')).length === 0);

// non-host cannot change seasons.status
await as(H(1));
{
  let n = 0; try { n = (await q("update seasons set status='completed' where id=$1 returning id", [s1])).length; } catch (e) { n = 0; }
  ok('captain cannot update seasons.status (0 rows or error)', n === 0);
  await su();
  ok('season s1 status unchanged after captain attempt', (await q('select status from seasons where id=$1', [s1]))[0].status === 'active');
}

// round close: round 0
await as(HOST);
await db.query('update rounds set closed = true where season_id=$1 and round=0', [s1]);
await svc();
await expectErr('checked result in closed round fails', ...recSql(fx.id, 0, 'H'), /Round 1 is completed/);
await as(H(1));
await expectErr('captain set_slots in closed round fails', 'select set_slots($1,$2,1,$3::text[])', [fx.id, fx.h, ['1 20:00']], /Round 1 is completed/);
await as(A(1));
await expectErr('captain make_substitution in closed round fails', 'select make_substitution($1,$2,3,$3)', [fx.id, fx.a, ap[3]], /Round 1 is completed/);
await as(HOST);
await expectOk('host report_result in closed round ok', "select report_result($1,1,'H')", [fx.id]);
await su();
ok('host result in closed round stored (H)', (await q('select outcome from results where fixture_id=$1 and board=1', [fx.id]))[0].outcome === 'H');
await as(HOST);
await expectOk('host direct update of closed-round result ok', "update results set outcome='D' where fixture_id=$1 and board=1", [fx.id]);

// service role emulation: no email claim
await as(HOST);
await db.query("insert into rounds (season_id, round, day1, day2) values ($1,1,'2026-01-12','2026-01-13')", [s1]);
await db.query('insert into fixtures (season_id,round,slot,home_team,away_team) values ($1,1,0,$2,$3)', [s1, teams[0].id, teams[1].id]);
const fxr1 = (await q('select id from fixtures where season_id=$1 and round=1 and slot=0', [s1]))[0].id;
await su();
ok('lineup_reveal_at = (day1 - 1) 18:00 UTC', (await q("select to_char(lineup_reveal_at($1) at time zone 'UTC','YYYY-MM-DD HH24:MI') v", [fxr1]))[0].v === '2026-01-11 18:00');
await as(HOST);
await db.query("insert into rounds (season_id, round, day1, day2) values ($1,2,null,null)", [s1]);
await db.query('insert into fixtures (season_id,round,slot,home_team,away_team) values ($1,2,0,$2,$3)', [s1, teams[2].id, teams[3].id]);
const fxr2 = (await q('select id from fixtures where season_id=$1 and round=2 and slot=0', [s1]))[0].id;
await su();
ok('lineup_reveal_at null when day1 is null', (await q('select lineup_reveal_at($1) v', [fxr2]))[0].v === null);
ok('lineup_revealed false when day1 is null', (await q('select lineup_revealed($1) v', [fxr2]))[0].v === false);
await svc();
await expectErr('service role (no email) insert result into closed round fails', "insert into results (fixture_id,board,outcome,source) values ($1,0,'H','telegram')", [fx1.id], /Round 1 is completed/);
await expectOk('service role insert result into open round of active season ok', "insert into results (fixture_id,board,outcome,source,note) values ($1,0,'H','telegram','1-0')", [fxr1]);
await su();
{ const r = (await q('select source, note from results where fixture_id=$1 and board=0', [fxr1]))[0]; ok("telegram result stored with source/note", r?.source === 'telegram' && r?.note === '1-0'); }
await expectErr("results.source rejects other values", "insert into results (fixture_id,board,outcome,source) values ($1,1,'H','web')", [fxr1]);

// season 2 + one-active rule
const cnt = async () => (await q('select (select count(*) from lineups l join fixtures f on f.id=l.fixture_id where f.season_id=$1)::int l, (select count(*) from results r join fixtures f on f.id=r.fixture_id where f.season_id=$1)::int r, (select count(*) from season_players where season_id=$1)::int sp, (select count(*) from teams where season_id=$1)::int t', [s1]))[0];
const before = await cnt();
const people0 = (await q('select count(*)::int c from people'))[0].c;
await as(HOST);
await db.exec("insert into seasons (name, slug) values ('S2','s2')");
const s2 = (await q("select id from seasons where slug='s2'"))[0].id;
const rows2 = rows.map(r => ({ ...r, team: 'Other ' + r.team.split(' ')[1] }));
await expectOk('import_roster s2 reusing usernames', 'select import_roster($1,$2::jsonb)', [s2, JSON.stringify(rows2)]);
await su();
ok('people count unchanged', (await q('select count(*)::int c from people'))[0].c === people0);
const after = await cnt();
ok('season 1 data untouched', JSON.stringify(before) === JSON.stringify(after), JSON.stringify({ before, after }));
ok('s2 has 8 teams / 48 players', (await q('select (select count(*) from teams where season_id=$1)::int t,(select count(*) from season_players where season_id=$1)::int p', [s2]))[0].t === 8);
const teams2 = await q("select id, name from teams where season_id=$1 order by name", [s2]);
await as(HOST);
await expectErr('start_season s2 without fixtures fails', 'select start_season($1)', [s2], /Generate the fixtures first/);
await db.query("insert into rounds (season_id, round, day1, day2) values ($1,0,'2026-03-02','2026-03-03')", [s2]);
for (let i = 0; i < 4; i++) await db.query('insert into fixtures (season_id,round,slot,home_team,away_team) values ($1,0,$2,$3,$4)', [s2, i, teams2[i].id, teams2[7 - i].id]);
await expectErr('direct update to active fails while s1 is active (one active season)', "update seasons set status='active' where id=$1", [s2], /one_active_season|duplicate key|unique/);
await as(H(1));
await expectErr('non-host start_season fails', 'select start_season($1)', [s2], /Only a host/);
await as(HOST);
await db.query('update rounds set day2 = null where season_id=$1 and round=0', [s2]);
await expectErr('start_season fails when a round lacks day2', 'select start_season($1)', [s2], /Set both playing days of every round first\./);
await db.query("update rounds set day2 = '2026-03-03' where season_id=$1 and round=0", [s2]);
await expectErr('start_season on an active season fails', 'select start_season($1)', [s1], /in setup/);
await expectOk('start_season s2 works', 'select start_season($1)', [s2]);
await su();
{
  const st = Object.fromEntries((await q('select id, status from seasons')).map(r => [r.id, r.status]));
  ok("s1 completed and s2 active after start_season(s2)", st[s1] === 'completed' && st[s2] === 'active');
  ok('exactly one active season', (await q("select count(*)::int c from seasons where status='active'"))[0].c === 1);
}
await as(HOST);
await db.exec("insert into seasons (name, slug) values ('S3','s3')");
await expectErr('direct update making two seasons active fails', "update seasons set status='active' where slug='s3'", [], /one_active_season|duplicate key|unique/);
await su();
ok('s3 still in setup, s2 still active', (await q("select string_agg(slug||':'||status, ',' order by slug) v from seasons where slug in ('s2','s3')"))[0].v === 's2:active,s3:setup');
await expectOk('s2 data untouched by activating s2 (4 fixtures)', 'select 1 from fixtures where season_id=$1', [s2]);

// completed season (s1)
await svc();
await expectErr('checked result fails in completed season', ...recSql(fx.id, 1, 'H'), /not being played/);
await as(A(1));
await expectErr('captain set_slots fails in completed season', 'select set_slots($1,$2,1,$3::text[])', [fx.id, fx.a, ['1 20:00']], /not being played/);
await expectErr('captain make_substitution fails in completed season', 'select make_substitution($1,$2,1,$3)', [fx.id, fx.a, ap[3]], /not being played/);
await svc();
await expectErr('service role insert into completed season fails', "insert into results (fixture_id,board,outcome) values ($1,1,'H')", [fxr1], /season is completed/);
await as(HOST);
await expectOk('host direct update of result in completed season ok (no reopen)', "update results set outcome='A' where fixture_id=$1 and board=1", [fx.id]);
await su();
ok('result updated to A in completed season', (await q('select outcome from results where fixture_id=$1 and board=1', [fx.id]))[0].outcome === 'A');
await as(HOST);
await expectOk('host report_result in completed season ok', "select report_result($1,1,'H')", [fx.id]);
await su();
ok('result updated to H via host report_result', (await q('select outcome from results where fixture_id=$1 and board=1', [fx.id]))[0].outcome === 'H');
await as(HOST);
await expectErr('delete completed season blocked even for host', 'delete from seasons where id=$1', [s1], /cannot be deleted/);
await as(H(1));
{
  let n = 0; try { n = (await q("update seasons set status='active' where id=$1 returning id", [s1])).length; } catch (e) { n = 0; }
  ok('captain cannot reopen completed season', n === 0);
}
await su();
ok('s1 still completed', (await q('select status from seasons where id=$1', [s1]))[0].status === 'completed');

// ---- Joker and 3 C/D sequence (season s3, 7 rounds, all before the deadline)
await as(HOST);
await db.exec("insert into seasons (name, slug) values ('S9','seq-test')");
const sq = (await q("select id from seasons where slug='seq-test'"))[0].id;
await expectOk('import_roster s3', 'select import_roster($1,$2::jsonb)', [sq, JSON.stringify(rows)]);
const t3 = await q("select id from teams where season_id=$1 order by name", [sq]);
const rr3 = [];
{ const ids = t3.map((_, i) => i); for (let r = 0; r < 7; r++) { for (let i = 0; i < 4; i++) rr3.push([r, i, ids[i], ids[7 - i]]); ids.splice(1, 0, ids.pop()); } }
for (let r = 0; r < 7; r++) await db.query('insert into rounds (season_id, round, day1, day2) values ($1,$2,current_date + 10 + 2*$2::int, current_date + 11 + 2*$2::int)', [sq, r]);
for (const [r, i, h, a] of rr3) await db.query('insert into fixtures (season_id,round,slot,home_team,away_team) values ($1,$2,$3,$4,$5)', [sq, r, i, t3[h].id, t3[a].id]);
await expectOk('start_season s3', 'select start_season($1)', [sq]);
const T0 = t3[0].id, cap0 = (await q('select captain_id from teams where id=$1', [T0]))[0].captain_id;
const capMail = (await q('select email from person_contacts where person_id=$1', [cap0]))[0].email;
const pl = await q("select person_id id, pot from season_players where team_id=$1 order by pot, person_id", [T0]); // A,A,B,C,C,D
const [a1, a2, b1, c1, c2, d1] = pl.map(x => x.id);
const fx3 = async r => (await q('select id from fixtures where season_id=$1 and round=$2 and (home_team=$3 or away_team=$3)', [sq, r, T0]))[0].id;
const L = { normal: [a1, c1, a2, c2], joker: [a1, a2, b1, c1], weak: [a1, c1, c2, d1] };
await as(capMail);
await expectOk('R1 Joker (3 A/B) ok', 'select submit_lineup($1,$2,$3::uuid[])', [await fx3(0), T0, L.joker]);
await expectErr('R2 after Joker: 2+2 rejected', 'select submit_lineup($1,$2,$3::uuid[])', [await fx3(1), T0, L.normal], /must be 1 A\/B \+ 3 C\/D/);
await su();
ok('rejected lineup not stored', (await q('select count(*)::int c from lineups where team_id=$1', [T0]))[0].c === 1);
await as(capMail);
await expectOk('R2 after Joker: 1+3 ok', 'select submit_lineup($1,$2,$3::uuid[])', [await fx3(1), T0, L.weak]);
await expectOk('R3 3 C/D option ok', 'select submit_lineup($1,$2,$3::uuid[])', [await fx3(2), T0, L.weak]);
await expectOk('R4 2+2 ok (earned option kept)', 'select submit_lineup($1,$2,$3::uuid[])', [await fx3(3), T0, L.normal]);
await expectOk('R6 3 A/B uses the earned option, not a Joker', 'select submit_lineup($1,$2,$3::uuid[])', [await fx3(5), T0, L.joker]);
await expectErr('R7 3 A/B again: no option, no Joker left', 'select submit_lineup($1,$2,$3::uuid[])', [await fx3(6), T0, L.joker], /no Joker left/);
await expectErr('R5 second 3 C/D option rejected (limit 1)', 'select submit_lineup($1,$2,$3::uuid[])', [await fx3(4), T0, L.weak], /used up/);
await expectErr('changing R3 to 2+2 breaks R6 (no earned option)', 'select submit_lineup($1,$2,$3::uuid[])', [await fx3(2), T0, L.normal], /Round 6/);
await as(HOST);
await expectOk('host may override the sequence', 'select submit_lineup($1,$2,$3::uuid[])', [await fx3(6), T0, L.joker]);

// ---- rules text: hosts write, everyone reads
await as(HOST);
await expectOk('host saves rules text', "update seasons set rules='## Test\n- Rule one' where id=$1", [sq]);
await as(capMail);
{ const n = (await q("update seasons set rules='hacked' where id=$1 returning id", [sq])).length; ok('captain cannot change the rules (0 rows)', n === 0); }
await as(E(n2, 2));
{ const n = (await q("update seasons set rules='hacked' where id=$1 returning id", [sq])).length; ok('player cannot change the rules (0 rows)', n === 0); }
await anon();
{ let n = 0; try { n = (await q("update seasons set rules='hacked' where id=$1 returning id", [sq])).length; } catch { n = 0; } ok('anon cannot change the rules', n === 0); }
ok('anyone reads the rules, unchanged', (await q('select rules from seasons where id=$1', [sq]))[0].rules === '## Test\n- Rule one');

// ---- registration (Lichess + Chess.com, one email each) and hosts
await anon();
ok('free ids: no conflicts', (await q("select registration_conflicts('new1@x.com','newli','newcc') m"))[0].m.length === 0);
const NEW = 'new1@x.com';
await as(NEW);
await expectOk('register_me new player', "select register_me('New One','NewLi','NewCC','@new_tg')");
await su();
{ const r = (await q("select p.lichess, p.chesscom, c.email, c.telegram from people p join person_contacts c on c.person_id=p.id where c.email=$1", [NEW]))[0];
  ok('registered row stored lower-case', r && r.lichess === 'newli' && r.chesscom === 'newcc' && r.telegram === 'new_tg'); }
await anon();
{ const m = (await q("select registration_conflicts('other@x.com','newli','freecc') m"))[0].m;
  ok('conflict names the Lichess ID only', m.length === 1 && /Lichess ID "newli"/.test(m[0])); }
{ const m = (await q("select registration_conflicts('other@x.com','freeli','NEWCC') m"))[0].m;
  ok('conflict names the Chess.com ID only', m.length === 1 && /Chess\.com ID "newcc"/.test(m[0])); }
{ const m = (await q("select registration_conflicts('other@x.com','newli','newcc') m"))[0].m;
  ok('conflict names both IDs', m.length === 2); }
await as('other@x.com');
await expectErr('register_me with a taken Lichess ID fails', "select register_me('Other','newli','othercc')", [], /Lichess ID "newli" is already registered/);
await expectErr('register_me with a taken Chess.com ID fails', "select register_me('Other','otherli','newcc')", [], /Chess\.com ID "newcc" is already registered/);
await as(NEW);
await expectErr('same email cannot switch to another Lichess ID', "select register_me('New One','anotherli','newcc')", [], /email address is already registered/);
// roster entry without email can be claimed by its player
await su();
await db.exec("insert into people (name, lichess) values ('Roster Only','rosteronly')");
await as('claim@x.com');
await expectOk('player claims a roster entry without email', "select register_me('Roster Only','rosteronly','rostercc')");
await su();
ok('claimed entry keeps one people row', (await q("select count(*)::int c from people where lichess='rosteronly'"))[0].c === 1);
// optional Chess.com ID (migration 030): blank is stored as null and never merges two players
await as('nocc1@x.com');
await expectOk('register_me without a Chess.com ID', "select register_me('No CC One','nocc1','')");
await as('nocc2@x.com');
await expectOk('second player without a Chess.com ID', "select register_me('No CC Two','nocc2',null)");
await su();
{ const r = await q("select lichess, chesscom from people where lichess in ('nocc1','nocc2') order by lichess");
  ok('blank Chess.com IDs stored as null, two separate players', r.length === 2 && r.every(x => x.chesscom === null)); }
await as(NEW);
await expectOk('blank Chess.com ID keeps the saved ID', "select register_me('New One','newli','')");
await su();
ok('saved Chess.com ID kept', (await q("select chesscom from people where lichess='newli'"))[0].chesscom === 'newcc');
await as('badcc@x.com');
await expectErr('invalid Chess.com ID still fails', "select register_me('Bad','badccli','x')", [], /valid Chess\.com ID, or leave it empty/);
await anon();
await expectErr('anon cannot call register_me', "select register_me('X','xli','xcc')", [], /permission denied/);
// hosts
await as(HOST);
await expectErr('host cannot add an all-season host', "insert into hosts values ('second@x.com')", [], /Pick the season/);
await expectOk('host adds a season host', "insert into hosts (email, season_id) values ('second@x.com', $1)", [s1]);
await expectOk('host removes a season host', "delete from hosts where email='second@x.com'");
await expectErr('a permanent host cannot be removed', 'delete from hosts where email=$1', [HOST], /organizer/);
await as(NEW);
{ let n = 0; try { n = (await q("insert into hosts values ('me@x.com') returning email")).length; } catch { n = 0; } ok('non-host cannot add a host', n === 0); }

// ---- mock rounds (practice before the league; optional; never counted)
await as(HOST);
await db.exec("insert into seasons (name, slug) values ('SM','sm')");
const sm = (await q("select id from seasons where slug='sm'"))[0].id;
await expectOk('import_roster sm', 'select import_roster($1,$2::jsonb)', [sm, JSON.stringify(rows.map(r => ({ ...r, team: 'Mock ' + r.team.split(' ')[1] })))]);
const tm = await q("select id, name from teams where season_id=$1 order by name", [sm]);
const mp = async (t, k) => pid(`u${tm[t].name.split(' ')[1]}_${k}`);
const capM = t => `p${tm[t].name.split(' ')[1]}_1@x.com`;
await db.query("insert into rounds (season_id, round, day1, day2) values ($1,-100,current_date + 2,current_date + 3), ($1,0,current_date + 9,current_date + 10)", [sm]);
await db.query('insert into fixtures (season_id,round,slot,home_team,away_team) values ($1,-100,0,$2,$3), ($1,0,0,$2,$3)', [sm, tm[0].id, tm[1].id]);
await expectErr('rounds below -100 are rejected', 'insert into rounds (season_id, round) values ($1,-101)', [sm], /check/);
const mfx = (await q('select id from fixtures where season_id=$1 and round=-100', [sm]))[0].id;
const lfx = (await q('select id from fixtures where season_id=$1 and round=0', [sm]))[0].id;
const m0 = [await mp(0, 1), await mp(0, 2), await mp(0, 3), null];          // 3 A/B and an empty board
await as(capM(0));
await expectOk('captain sends a mock lineup while the season is upcoming (3 players, any pots)', 'select submit_lineup($1,$2,$3::uuid[])', [mfx, tm[0].id, m0]);
await expectErr('captain cannot send a league lineup while the season is upcoming', 'select submit_lineup($1,$2,$3::uuid[])', [lfx, tm[0].id, [await mp(0, 1), await mp(0, 4), await mp(0, 2), await mp(0, 5)]], /not being played/);
await expectErr('mock lineup needs at least one player', 'select submit_lineup($1,$2,$3::uuid[])', [mfx, tm[0].id, [null, null, null, null]], /at least one player/);
await expectErr('mock lineup rejects a player twice', 'select submit_lineup($1,$2,$3::uuid[])', [mfx, tm[0].id, [await mp(0, 1), await mp(0, 1), null, null]], /two boards/);
await expectErr('captain cannot send a short league lineup', 'select submit_lineup($1,$2,$3::uuid[])', [lfx, tm[0].id, [await mp(0, 1), null, null, null]], /not being played|all 4 boards/);
await su();
await db.query('update rounds set day1 = current_date, day2 = current_date + 1 where season_id=$1 and round=-100', [sm]);
await as(capM(1));
await expectOk('opponent sends a mock lineup after the deadline', 'select submit_lineup($1,$2,$3::uuid[])', [mfx, tm[1].id, [await mp(1, 4), await mp(1, 5), await mp(1, 6), await mp(1, 1)]]);
await su();
ok('a mock lineup after the deadline is not late', (await q('select count(*)::int c from submitted_lineups($1) where late', [sm]))[0].c === 0);
await as(capM(0));
await expectErr('after the deadline a mock lineup changes only by substitution', 'select submit_lineup($1,$2,$3::uuid[])', [mfx, tm[0].id, m0], /Use a substitution/);
await expectOk('mock substitution fills the empty board with a C/D player', 'select make_substitution($1,$2,3,$3)', [mfx, tm[0].id, await mp(0, 4)]);
await expectOk('mock substitution across pool groups (A for D)', 'select make_substitution($1,$2,3,$3)', [mfx, tm[0].id, await mp(0, 5)]);
await expectOk('third mock substitution: no limit in mock rounds', 'select make_substitution($1,$2,0,$3)', [mfx, tm[0].id, await mp(0, 6)]);
await as(capM(1));
await expectOk('opponent mock substitution on board 4', 'select make_substitution($1,$2,3,$3)', [mfx, tm[1].id, await mp(1, 2)]);
await su();
await db.query('update lineups set boards[2] = null where fixture_id=$1 and team_id=$2', [mfx, tm[1].id]);
await as(capM(1));
await expectErr('slots on an empty board are rejected', "select set_slots($1,$2,1,'{\"1 18:00\"}'::text[])", [mfx, tm[1].id], /Nobody plays/);
await expectOk('slots on a played mock board', "select set_slots($1,$2,0,'{\"1 18:00\"}'::text[])", [mfx, tm[1].id]);
await svc();
await expectErr('no result on a board without a game', ...recSql(mfx, 1, 'H'), /no game on this board/);
await expectOk('checked mock result recorded', ...recSql(mfx, 0, 'A'));
await su();
ok('league substitution count ignores mock substitutions',
  (await q('select count(*)::int c from substitutions x join fixtures f on f.id=x.fixture_id where x.team_id=$1 and f.round >= 0', [tm[0].id]))[0].c === 0
  && (await q('select count(*)::int c from substitutions where team_id=$1', [tm[0].id]))[0].c === 3);
ok('lineup_sequence_error ignores the mock 3 A/B lineup', (await q('select lineup_sequence_error($1) e', [tm[0].id]))[0].e === null);
await as(HOST);
await expectOk('start_season sm (mock rounds need no league days)', 'select start_season($1)', [sm]);
await su();
ok('start_season closes the mock rounds', (await q('select closed from rounds where season_id=$1 and round=-100', [sm]))[0].closed === true);
await svc();
// Same game as the saved result, so the lock (not the no-overwrite rule of 022) refuses it.
{ await su(); const g = (await q('select game_id from results where fixture_id=$1 and board=0', [mfx]))[0].game_id; await svc();
  await expectErr('after the start, a closed mock round is locked', 'select record_checked_result($1,0,$2,$3,$4,(select id from people limit 1))', [mfx, 'H', 'https://lichess.org/' + g, g], /completed/); }

// ---- permanent hosts
await su();
await db.exec("insert into hosts (email, permanent) values ('perm@x.com', true)");
await as(HOST);
await expectErr('a host cannot remove a permanent host', "delete from hosts where email='perm@x.com'", [], /organizer/);
await expectErr('a host cannot add a permanent host', "insert into hosts (email, permanent) values ('p2@x.com', true)", [], /database owner/);
await expectErr('a host cannot make a host permanent', "update hosts set permanent = true where email=$1", [HOST], /database owner/);
await expectErr('a host cannot unset permanent', "update hosts set permanent = false where email='perm@x.com'", [], /database owner/);
await as('perm@x.com');
ok('a permanent host is a host', (await q('select is_admin() a'))[0].a === true);
await su();
await expectErr('even the owner cannot delete a permanent host directly', "delete from hosts where email='perm@x.com'", [], /organizer/);
await expectOk('the owner unsets permanent', "update hosts set permanent = false where email='perm@x.com'");
await expectOk('then removes the host', "delete from hosts where email='perm@x.com'");

// ---- 033: a replaced player does not count in the roster check (schema.sql alone), and the league board points lock.
await as(HOST);
await db.exec("insert into seasons (name, slug, board_min) values ('S9','s9',0)");
const s9 = (await q("select id from seasons where slug='s9'"))[0].id;
await expectOk('import_roster s9', 'select import_roster($1,$2::jsonb)', [s9, JSON.stringify(rows.slice(0, 24).map(r => ({ ...r, name: 'N' + r.name, lichess: 'n' + r.lichess, email: 'n' + r.email, telegram: undefined })))]);
const T9 = (await q('select id from teams where season_id=$1 order by name', [s9])).map(x => x.id);
await db.query('insert into rounds (season_id, round, day1, day2) values ($1,0,current_date + 2,current_date + 3)', [s9]);
for (let i = 0; i < 2; i++) await db.query('insert into fixtures (season_id,round,slot,home_team,away_team) values ($1,0,$2,$3,$4)', [s9, i, T9[i], T9[3 - i]]);
await expectOk('replace_player before the start', "select replace_player($1,$2,'withdrew',0,'Late Sub','latesub9')", [s9, await pid('nu1_2')]);
await expectOk('start_season accepts a replaced roster', 'select start_season($1)', [s9]);
await expectErr('league board points are fixed once the season starts', "update seasons set board_points = '{4,3,2,1}' where id=$1", [s9], /league board points are fixed|fixed/);

// ---- drift: the last definition of every function in schema.sql is the one of the newest migration that defines it.
{
  const defs = url => new Map([...fs.readFileSync(url, 'utf8').replace(/--.*$/gm, '').replace(/\r/g, '').replace(/\n\s*\n/g, '\n')
    .matchAll(/^create (?:or replace )?function\s+(\w+)[\s\S]*?(\$\w*\$)[\s\S]*?\2[^;]*;/gm)].map(m => [m[1], m[0].replace(/\s+/g, ' ')]));
  const dir = new URL('../supabase/migrations/', import.meta.url), newest = new Map(), all = defs(SCHEMA);
  for (const f of fs.readdirSync(dir).sort()) for (const [n, d] of defs(new URL(f, dir))) newest.set(n, d);
  const drift = [...newest].filter(([n, d]) => all.get(n) !== d).map(([n]) => n);
  ok('schema.sql has the newest definition of every migrated function', drift.length === 0, drift.join(', '));
}

console.log(`\nTOTAL ${pass + fail}  PASS ${pass}  FAIL ${fail}`);
