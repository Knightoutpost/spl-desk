// Vice-captain and roster roles (migration 010, 13 Dec 2026), in PGlite.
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

const ORG = 'org@x.com', SH = 'sh@x.com';
await db.exec(`insert into hosts (email, permanent) values ('${ORG}', true)`);
// 4 teams of 6. Player 1 captain, player 2 vice-captain. Team 1 player 3 is also a season host.
const roster = (tag, extra = {}) => { const rows = []; for (let t = 1; t <= 4; t++) for (let k = 1; k <= 6; k++)
  rows.push({ team: 'Team ' + t, name: `${tag}${t}_${k}`, lichess: `${tag}${t}_${k}`, pot: ['A', 'B', 'A', 'C', 'D', 'C'][k - 1], email: `${tag}${t}_${k}@x.com`,
    captain: k === 1, vice: k === 2, host: t === 1 && k === 3, ...(extra[`${t}_${k}`] || {}) }); return rows; };
await as(ORG);
await db.exec("insert into seasons (name, slug, board_min, n_teams) values ('S1','s1',0,4), ('S2','s2',0,4)");
const [s1, s2] = [(await q("select id from seasons where slug='s1'"))[0].id, (await q("select id from seasons where slug='s2'"))[0].id];

// ---- roster roles
await expectOk('organizer imports roster with c, vc and host', 'select import_roster($1,$2::jsonb)', [s1, JSON.stringify(roster('a'))]);
await su();
{ const t = (await q("select t.name, c.lichess c, v.lichess v from teams t join people c on c.id=t.captain_id join people v on v.id=t.vice_captain_id where t.season_id=$1 order by t.name", [s1]));
  ok('4 teams have captain and vice-captain', t.length === 4 && t[0].c === 'a1_1' && t[0].v === 'a1_2', JSON.stringify(t)); }
ok('roster host became a season host of S1', (await q('select count(*)::int c from hosts where email=$1 and season_id=$2', ['a1_3@x.com', s1]))[0].c === 1);

await as(ORG);
await expectErr('captain and vice-captain on one row refused', 'select import_roster($1,$2::jsonb)', [s2, JSON.stringify(roster('b', { '1_1': { vice: true } }))], /captain and vice-captain/);
await expectErr('host without email refused', 'select import_roster($1,$2::jsonb)', [s2, JSON.stringify(roster('b', { '1_3': { email: '' } }))], /host but has no email/);
await expectErr('email of another player refused with names', 'select import_roster($1,$2::jsonb)', [s2, JSON.stringify(roster('b', { '2_2': { email: 'a1_1@x.com' } }))], /a1_1@x\.com already belongs to Lichess ID a1_1/);
await expectErr('wrong team count shows the arithmetic', 'select import_roster($1,$2::jsonb)', [s2, JSON.stringify([...roster('b'), ...roster('z').map(r => ({ ...r, team: r.team + 'z', host: false }))])], /4 teams × 6 players = 24 players; the roster has 48 players in 8 teams/);

// A season host cannot make hosts through the roster.
await expectOk('organizer adds season host for S2', 'insert into hosts (email, season_id) values ($1,$2)', [SH, s2]);
await as(SH);
await expectErr('season host cannot import host roles', 'select import_roster($1,$2::jsonb)', [s2, JSON.stringify(roster('b'))], /Only an organizer/);
await expectOk('season host imports without host roles', 'select import_roster($1,$2::jsonb)', [s2, JSON.stringify(roster('b').map(r => ({ ...r, host: false })))]);

// ---- vice-captain rights
await as(ORG);
const t1 = (await q("select id from teams where season_id=$1 and name='Team 1'", [s1]))[0].id;
const t2 = (await q("select id from teams where season_id=$1 and name='Team 2'", [s1]))[0].id;
await db.query('insert into rounds (season_id, round, day1, day2) values ($1,0,current_date + 10,current_date + 11)', [s1]);
await db.query('insert into fixtures (season_id,round,slot,home_team,away_team) values ($1,0,0,$2,$3)', [s1, t1, t2]);
const fx = (await q('select id from fixtures where season_id=$1', [s1]))[0].id;
await db.query('update seasons set status=$2 where id=$1', [s1, 'active']);
const ids = async (tag, t) => (await q("select id from people where lichess = any($1) order by lichess", [[1, 2, 4, 5].map(k => `${tag}${t}_${k}`)])).map(x => x.id);
const L1 = await ids('a', 1);

await as('a1_2@x.com');
ok('whoami: vice-captain is in captain_of', JSON.stringify((await q('select whoami() w'))[0].w.captain_of) === JSON.stringify([t1]));
ok('is_captain true for the vice-captain', (await q('select is_captain($1) c', [t1]))[0].c === true);
await expectOk('vice-captain submits the lineup', 'select submit_lineup($1,$2,$3::uuid[])', [fx, t1, L1]);
ok('vice-captain is not captain of team 2', (await q('select is_captain($1) c', [t2]))[0].c === false);
await expectErr('vice-captain cannot submit for team 2', 'select submit_lineup($1,$2,$3::uuid[])', [fx, t2, await ids('a', 2)]);
await as('a1_4@x.com');
ok('a plain player is not captain', (await q('select is_captain($1) c', [t1]))[0].c === false);

// ---- guard: vice-captain must be a current player, not the captain
await as(ORG);
const p11 = (await q("select id from people where lichess='a1_1'"))[0].id, p21 = (await q("select id from people where lichess='a2_1'"))[0].id;
await expectErr('vice-captain = captain refused', 'update teams set vice_captain_id=$2 where id=$1', [t1, p11], /two different players|teams_vice_not_captain/);
await expectErr('vice-captain from another team refused', 'update teams set vice_captain_id=$2 where id=$1', [t1, p21], /vice-captain must be a player on the team/);
await su();
const p12 = (await q("select id from people where lichess='a1_2'"))[0].id;
await db.query('update season_players set left_round = 1 where person_id=$1 and season_id=$2', [p12, s1]);
ok('a vice-captain who leaves stops being vice-captain', (await q('select vice_captain_id v from teams where id=$1', [t1]))[0].v === null);

console.log(`\nTOTAL ${pass + fail}  PASS ${pass}  FAIL ${fail}`);
process.exit(fail ? 1 : 0);
