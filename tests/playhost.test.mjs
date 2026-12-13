// Playing hosts (migration 012, build step 4, 13 Dec 2026), in PGlite.
// A host on a team: player rule and no host rights in his own match; full host rights in other matches.
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
const db = new PGlite();
let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };
const q = async (sql, p) => (await db.query(sql, p)).rows;
const su = async () => { await db.exec('reset role'); await db.exec("select set_config('request.jwt.claims','',false)"); };
const as = async (email) => { await db.exec('reset role'); await db.exec('set role authenticated'); await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ email })]); };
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

// Organizer ORG plays on no team. Team 1 player 3 (a1_3) is a season host; Team 2 player 2 is an organizer who plays
// (not captain: a host or organizer can never be captain or vice-captain, migration 014).
const ORG = 'org@x.com', PH = 'a1_3@x.com', PORG = 'a2_2@x.com';
await db.exec(`insert into hosts (email, permanent) values ('${ORG}', true), ('${PORG}', true)`);
const roster = []; for (let t = 1; t <= 4; t++) for (let k = 1; k <= 6; k++)
  roster.push({ team: 'Team ' + t, name: `a${t}_${k}`, lichess: `a${t}_${k}`, pot: ['A', 'B', 'A', 'C', 'D', 'C'][k - 1], email: `a${t}_${k}@x.com`, captain: k === 1, vice: false, host: t === 1 && k === 3 });
await as(ORG);
await db.exec("insert into seasons (name, slug, board_min, n_teams) values ('S1','s1',0,4)");
const s1 = await one("select id from seasons where slug='s1'");
await expectOk('organizer imports the roster with a season host on Team 1', 'select import_roster($1,$2::jsonb)', [s1, JSON.stringify(roster)]);
await su();
const T = {}; for (let t = 1; t <= 4; t++) T[t] = await one("select id from teams where season_id=$1 and name=$2", [s1, 'Team ' + t]);
const lineup = async t => (await q("select id from people where lichess = any($1) order by lichess", [[1, 2, 4, 5].map(k => `a${t}_${k}`)])).map(x => x.id);
// Round 0: lineups not shown yet (day 1 in 10 days). Round 1: lineups shown (day 1 was yesterday).
await db.query('insert into rounds (season_id, round, day1, day2) values ($1,0,current_date + 10,current_date + 11), ($1,1,current_date - 1,current_date)', [s1]);
await db.query('insert into fixtures (season_id,round,slot,home_team,away_team) values ($1,0,0,$2,$3), ($1,0,1,$4,$5), ($1,1,0,$2,$4), ($1,1,1,$3,$5)', [s1, T[1], T[2], T[3], T[4]]);
await as(ORG);
await db.query('update seasons set status=$2 where id=$1', [s1, 'active']);
await su();
const F = async (r, slot) => one('select id from fixtures where season_id=$1 and round=$2 and slot=$3', [s1, r, slot]);
const own0 = await F(0, 0), other0 = await F(0, 1), own1 = await F(1, 0), other1 = await F(1, 1);
// Round 0: Team 2 and Team 3 have lineups. Round 1: Team 3 (opponent of Team 1), Team 2 and Team 4 have lineups; Team 1 has none.
for (const [f, t] of [[own0, 2], [other0, 3], [own1, 3], [other1, 2], [other1, 4]])
  await db.query('insert into lineups (fixture_id, team_id, boards) values ($1,$2,$3::uuid[])', [f, T[t], await lineup(t)]);

// ---- host_of_fixture
await as(PH);
ok('playing host: plays_fixture in own match', await one('select plays_fixture($1)', [own0]) === true);
ok('playing host: no host rights in own match', await one('select host_of_fixture($1)', [own0]) === false);
ok('playing host: host rights in another match', await one('select host_of_fixture($1)', [other0]) === true);

// ---- lineup visibility
ok('own match before the deadline: opponent lineup hidden', await one('select count(*)::int from lineups where fixture_id=$1 and team_id=$2', [own0, T[2]]) === 0);
ok('other match before the deadline: lineup visible to the host', await one('select count(*)::int from lineups where fixture_id=$1 and team_id=$2', [other0, T[3]]) === 1);
ok('own match after the deadline, own lineup missing: opponent hidden', await one('select count(*)::int from lineups where fixture_id=$1', [own1]) === 0);
ok('other match after the deadline: visible to the host', await one('select count(*)::int from lineups where fixture_id=$1', [other1]) === 2);
await su();
await db.query('insert into lineups (fixture_id, team_id, boards) values ($1,$2,$3::uuid[])', [own1, T[1], await lineup(1)]);
await as(PH);
ok('own match after the deadline, both lineups in: opponent visible (player rule)', await one('select count(*)::int from lineups where fixture_id=$1', [own1]) === 2);
await as(ORG);
ok('non-playing organizer sees the opponent lineup in that match', await one('select count(*)::int from lineups where fixture_id=$1', [own0]) === 1);

// ---- no host corrections in own match
await as(PH);
await expectErr('playing host cannot set Team 2 lineup in own match', 'select submit_lineup($1,$2,$3::uuid[])', [own0, T[2], await lineup(2)]);
await expectErr('playing host (not captain) cannot set Team 1 lineup', 'select submit_lineup($1,$2,$3::uuid[])', [own0, T[1], await lineup(1)]);
await expectOk('playing host sets a lineup in another match', 'select submit_lineup($1,$2,$3::uuid[])', [other0, T[4], await lineup(4)]);
await expectErr('playing host cannot change the forfeit of own match', 'update fixtures set forfeit=$2 where id=$1', [own1, 'none'], /another host/);
await expectOk('playing host changes the forfeit of another match', 'update fixtures set forfeit=$2 where id=$1', [other1, 'none']);
await db.query('update lineups set late = true where fixture_id=$1 and team_id=$2', [own0, T[2]]);
await su();
ok('playing host cannot mark a lineup in own match late (no rows)', (await one('select late from lineups where fixture_id=$1 and team_id=$2', [own0, T[2]])) !== true);
await as(PH);
await expectErr('playing host cannot write a result row in own match', 'insert into results (fixture_id, board, outcome) values ($1,0,$2)', [own0, 'H']);

// ---- organizer who plays: same rule
await as(PORG);
ok('playing organizer: no host rights in own match', await one('select host_of_fixture($1)', [own0]) === false);
ok('playing organizer: host rights elsewhere', await one('select host_of_fixture($1)', [other0]) === true);
await expectErr('playing organizer (not captain) cannot submit own team lineup', 'select submit_lineup($1,$2,$3::uuid[])', [own0, T[2], await lineup(2)]);
await as('a2_1@x.com');
await expectOk('Team 2 captain submits the lineup', 'select submit_lineup($1,$2,$3::uuid[])', [own0, T[2], await lineup(2)]);
await as(PORG);
ok('playing organizer: Team 1 lineup in own match hidden', await one('select count(*)::int from lineups where fixture_id=$1 and team_id=$2', [own0, T[1]]) === 0);

// ---- migration runs again
await su();
{ let m = null; try { await db.exec(fs.readFileSync(new URL('../supabase/migrations/012_playing_hosts.sql', import.meta.url), 'utf8')); } catch (e) { m = e.message; }
  ok('migration 012 runs again without error', m === null, 'got: ' + m); }
await as(PH);
ok('after a second run: still no host rights in own match', await one('select host_of_fixture($1)', [own0]) === false);

console.log(`\nTOTAL ${pass + fail}  PASS ${pass}  FAIL ${fail}`);
process.exit(fail ? 1 : 0);
