// Season entries (migration 014, auction phase 1, part 17), in PGlite.
// Join with rules confirmation, volunteer ticks, role split, approve / decline / reduce teams, waitlist, withdrawal, export.
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
import * as R from '../js/rules.js';
const db = new PGlite();
let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };
const q = async (sql, p) => (await db.query(sql, p)).rows;
const su = async () => { await db.exec('reset role'); await db.exec("select set_config('request.jwt.claims','',false)"); };
const as = async (email) => { await db.exec('reset role'); await db.exec('set role authenticated'); await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ email })]); };
const anon = async () => { await db.exec('reset role'); await db.exec('set role anon'); await db.exec("select set_config('request.jwt.claims','',false)"); };
const err = async (sql, p) => { try { await db.query(sql, p); return null; } catch (e) { return e.message; } };
const expectErr = async (n, sql, p, re) => { const m = await err(sql, p); ok(n, m !== null && (!re || re.test(m)), 'got: ' + m); };
const expectOk = async (n, sql, p) => { const m = await err(sql, p); ok(n, m === null, 'got: ' + m); };
const one = async (sql, p) => Object.values((await q(sql, p))[0])[0];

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

// ORG = organizer (does not play); SH = season host; 70 registered players p01..p70; NR = signed in, not registered.
const ORG = 'org@x.com', SH = 'sh@x.com', NR = 'new@x.com', H = 'abcdef0123456789';
const em = i => `p${String(i).padStart(2, '0')}@x.com`;
await db.exec(`insert into hosts (email, permanent) values ('${ORG}', true)`);
for (let i = 1; i <= 70; i++) {
  const li = 'p' + String(i).padStart(2, '0');
  const pid = await one('insert into people (name, lichess) values ($1,$2) returning id', ['Player ' + i, li]);
  await db.query('insert into person_contacts (person_id, email) values ($1,$2)', [pid, em(i)]);
}
const pidOf = async i => one('select person_id from person_contacts where email=$1', [em(i)]);
await as(ORG);
await db.exec("insert into seasons (name, slug, n_teams, team_size, board_min) values ('S5','s5',8,6,0), ('S6','s6',null,6,0)");
const sid = await one("select id from seasons where slug='s5'"), s6 = await one("select id from seasons where slug='s6'");
await db.query('insert into hosts (email, season_id) values ($1,$2)', [SH, sid]);

// PGlite stamps now() to the millisecond: two joins in one millisecond tie on entered_at, and the random person_id then
// decides the queue order (ES-5). A 2 ms wait after each join gives every entry its own time, as on live.
const tick = () => new Promise(r => setTimeout(r, 2));
const join = (i, c = false, h = false, hash = H) => as(em(i)).then(() => err('select join_season($1,$2,$3,$4)', [sid, c, h, hash])).then(async m => { await tick(); return m; });
const statuses = async () => { await su(); return (await q('select status from entry_positions($1) order by pos', [sid])).map(r => r.status); };
const jsStatuses = (n, t, k = 6, d = null, closed = false) => { const e = R.entryStatus(n, t, k, d, closed); return Array.from({ length: n }, (_, i) => e.status(i + 1)); };
const season = async () => { await su(); return (await q('select n_teams, declined_teams, entries_closed_at from seasons where id=$1', [sid]))[0]; };
const same = async (n, label) => { const s = await season(); const a = await statuses();
  ok(`SQL status = R.entryStatus at ${n} (${label})`, JSON.stringify(a) === JSON.stringify(jsStatuses(a.length, s.n_teams, 6, s.declined_teams, !!s.entries_closed_at)), a.join(',')); };

// ---- opening entries
ok('a closed season refuses a join', (await join(1)) !== null);
await as(em(1));
await expectErr('a player cannot open entries', 'select set_entries($1,true)', [sid], /Only a host/);
await as(ORG);
await expectErr('entries need a planned team count', 'select set_entries($1,true)', [s6], /planned number of teams/);
await as(SH);
await expectOk('the season host opens entries', 'select set_entries($1,true)', [sid]);

// ---- join rules
await as(NR);
await expectErr('signed in but not registered: refused', 'select join_season($1,false,false,$2)', [sid, H], /Register/);
ok('no rules hash: refused', /accept the rules/.test(await join(1, false, false, '')));
ok('captain and host together: refused', /not both/.test(await join(1, true, true)));
await su();
await db.query('insert into hosts (email, season_id) values ($1,$2)', [em(70), sid]);
ok('a season host volunteering as captain: refused', /cannot be a captain/.test(await join(70, true)));
ok('the same season host may enter as a player', (await join(70)) === null);
await as(em(70)); await expectOk('p70 withdraws again (keeps the counts below simple)', 'select leave_season($1)', [sid]);
ok('p01 joins as captain volunteer', (await join(1, true)) === null);
ok('p01 joins again: flags updated, no error', (await join(1, true)) === null);
await su(); ok('one entry row for p01', await one('select count(*)::int from season_entries where season_id=$1 and person_id=$2', [sid, await pidOf(1)]) === 1);
ok('p02 volunteers as host', (await join(2, false, true)) === null);
for (let i = 3; i <= 47; i++) await join(i, i % 8 === 3);   // 47 entrants: p01-p47
await same(47, '47 of 48');
ok('47 entrants, 8 teams planned: all in, 1 short', (await statuses()).every(s => s === 'in') && R.entryStatus(47, 8, 6).short === 1);
await join(48); await same(48, 'exactly 48');
await join(49); await same(49, '1 over');
for (let i = 50; i <= 53; i++) await join(i);
await same(53, '5 over');
ok('53: 48 in, 5 waiting', JSON.stringify((await statuses()).slice(48)) === JSON.stringify(['waiting', 'waiting', 'waiting', 'waiting', 'waiting']));
await join(54); await same(54, 'full block');
ok('54: positions 49-54 pending, offer 1 team', (await statuses()).slice(48).every(s => s === 'pending') && R.entryStatus(54, 8, 6).offer === 1);
await join(55); await join(56); await same(56, 'user example');
{ const s = await statuses(); ok('56: 48 in, 6 pending, 2 waiting (user example)', s.filter(x => x === 'in').length === 48 && s.filter(x => x === 'pending').length === 6 && s.slice(54).every(x => x === 'waiting')); }

// ---- my_entry and entry_list (027 privacy: anon denied, non-host masked to name + entered_at + is_me, host full)
await as(em(56));
{ const m = (await q('select * from my_entry($1)', [sid]))[0]; ok('my_entry: position 56, waiting', m.pos === 56 && m.status === 'waiting' && !m.withdrawn); }
await anon();
await expectErr('anon cannot call entry_list', 'select * from entry_list($1)', [sid], /permission denied/);
await as(em(56));
{ const rows = await q('select * from entry_list($1)', [sid]);
  ok('signed-in player sees 56 entry_list rows', rows.length === 56);
  ok('non-host entry_list shows name, entered_at and is_me only',
    rows.every(r => r.name && r.entered_at && r.pos === null && r.person_id === null && r.lichess === null && r.captain_volunteer === null && r.host_volunteer === null && r.status === null)
    && rows.filter(r => r.is_me).length === 1); }
await as(SH);
{ const rows = await q('select * from entry_list($1)', [sid]);
  ok('host entry_list has all columns including lichess and captain_volunteer', rows.length === 56 && rows.find(r => r.lichess === 'p01')?.captain_volunteer === true);
  ok('entry_list has no email or Telegram', !Object.keys(rows[0]).some(k => /mail|telegram/.test(k))); }
await anon();
ok('anon reads no season_entries rows directly', await one('select count(*)::int from season_entries') === 0);
await as(em(3));
ok('a player reads only his own season_entries row', await one('select count(*)::int from season_entries') === 1);

// ---- decline, then approve
await as(em(3));
await expectErr('a player cannot decline a team', 'select decline_team($1)', [sid], /Only a host/);
await as(SH);
await expectOk('season host declines team 9', 'select decline_team($1)', [sid]);
await same(56, 'after decline');
ok('after decline: 49-56 all waiting', (await statuses()).slice(48).every(s => s === 'waiting'));
for (let i = 57; i <= 62; i++) await join(i);   // 62 = 48 + 14: two full blocks
await same(62, 'decline at 9, 62 entrants');
{ const s = await statuses(); ok('after decline, 62: block 9 waiting, block 10 pending, 2 waiting', s.slice(48, 54).every(x => x === 'waiting') && s.slice(54, 60).every(x => x === 'pending') && s.slice(60).every(x => x === 'waiting')); }
await as(SH);
await expectErr('11 teams need 66 players: refused', 'select set_team_count($1,11)', [sid], /need 66 players/);
await expectOk('host approves team 9', 'select set_team_count($1,9)', [sid]);
await same(62, '9 approved');
await as(SH);
await expectOk('host approves team 10', 'select set_team_count($1,10)', [sid]);
{ const s = await statuses(); ok('10 teams: 60 in, 2 waiting', s.filter(x => x === 'in').length === 60 && s.slice(60).every(x => x === 'waiting')); }
await as(SH);
await expectErr('fewer than 4 teams: refused', 'select set_team_count($1,3)', [sid], /at least 4/);
await expectOk('host reduces to 9 teams', 'select set_team_count($1,9)', [sid]);
await same(62, 'reduced to 9');

// ---- withdrawal and rejoin
await as(em(5));
await expectOk('p05 (in) withdraws', 'select leave_season($1)', [sid]);
{ const s = await statuses(); ok('after a withdrawal: 61 active, the first waiting entrant moves in', s.length === 61 && s.slice(0, 54).every(x => x === 'in')); }
await as(em(5));
await expectErr('withdraw twice: refused', 'select leave_season($1)', [sid], /not entered/);
ok('p05 rejoins', (await join(5)) === null);
await as(em(5));
ok('a rejoin goes to the back of the queue', (await q('select pos from my_entry($1)', [sid]))[0].pos === 62);

// ---- export
await as(em(1));
await expectErr('a player cannot export', 'select * from entry_export($1)', [sid], /Only a host/);
await as(SH);
{ const x = await q('select * from entry_export($1)', [sid]);
  ok('season host exports 62 rows with email', x.length === 62 && x[0].email === em(1));
  ok('export columns start name, lichess, email, telegram', JSON.stringify(Object.keys(x[0]).slice(2, 6)) === JSON.stringify(['name', 'lichess', 'email', 'telegram'])); }

// ---- close
await as(SH);
await expectOk('host closes entries', 'select set_entries($1,false)', [sid]);
await same(62, 'closed');
ok('after the close: 54 in, 8 waiting, none pending', (await statuses()).filter(x => x === 'waiting').length === 8 && !(await statuses()).includes('pending'));
ok('join after the close: refused', /not open/.test(await join(63)));
await as(em(6));
await expectOk('withdraw after the close but before the teams: allowed', 'select leave_season($1)', [sid]);

// ---- role split on teams and hosts
await su();
const tid = await one("insert into teams (season_id, name) values ($1,'Team A') returning id", [sid]);
const p1 = await pidOf(1), p2 = await pidOf(2), p70 = await pidOf(70);
for (const [p, pot] of [[p1, 'A'], [p2, 'B'], [p70, 'C']]) await db.query('insert into season_players (season_id, person_id, team_id, pot) values ($1,$2,$3,$4)', [sid, p, tid, pot]);
await as(ORG);
await expectErr('a season host cannot be made captain', 'update teams set captain_id=$2 where id=$1', [tid, p70], /cannot be a captain/);
await expectErr('a season host cannot be made vice-captain', 'update teams set vice_captain_id=$2 where id=$1', [tid, p70], /cannot be a vice-captain/);
await expectOk('a player who is no host can be captain', 'update teams set captain_id=$2 where id=$1', [tid, p1]);
await expectErr('the captain cannot be added as season host', 'insert into hosts (email, season_id) values ($1,$2)', [em(1), sid], /captain cannot be a host/);
await su();
await expectErr('the captain cannot be added as organizer', "insert into hosts (email, permanent) values ($1, true)", [em(1)], /captain cannot be a host/);

// ---- after the teams exist
await as(em(3));
await expectErr('withdraw once players are on teams: refused', 'select leave_season($1)', [sid], /Ask a host/);
await as(SH);
await expectErr('team count fixed once players are on teams', 'select set_team_count($1,8)', [sid], /fixed/);
await expectErr('entries cannot reopen once players are on teams', 'select set_entries($1,true)', [sid], /cannot open again/);

// ---- JS rule on its own
const e = R.entryStatus(56, 8, 6);
ok('R.entryStatus(56, 8, 6): 48 in, 6 pending, 2 waiting, offer 1, 4 to the next block', e.in === 48 && e.pending === 6 && e.waiting === 2 && e.offer === 1 && e.toNext === 4);
ok('R.entryStatus(60, 8, 6): offer 2 teams', R.entryStatus(60, 8, 6).offer === 2);
ok('R.entryStatus(44, 8, 6): 4 short of 8 teams, 7 full teams', R.entryStatus(44, 8, 6).short === 4 && R.entryStatus(44, 8, 6).full === 7);
ok('R.entryStatus(56, 8, 6, closed): no offer, 8 waiting', R.entryStatus(56, 8, 6, null, true).offer === 0 && R.entryStatus(56, 8, 6, null, true).waiting === 8);
ok('R.entryStatus with k = 8: 56 entrants, 6 teams planned → 48 in, 8 pending', R.entryStatus(56, 6, 8).in === 48 && R.entryStatus(56, 6, 8).pending === 8);

// ---- migration runs again
await su();
{ let m = null; try { await db.exec(fs.readFileSync(new URL('../supabase/migrations/014_season_entries.sql', import.meta.url), 'utf8')); } catch (x) { m = x.message; }
  ok('migration 014 runs again without error', m === null, 'got: ' + m); }
ok('entries kept after a second run (62 players + p70)', await one('select count(*)::int from season_entries where season_id=$1', [sid]) === 63);

console.log(`\nTOTAL ${pass + fail}  PASS ${pass}  FAIL ${fail}`);
process.exit(fail ? 1 : 0);
