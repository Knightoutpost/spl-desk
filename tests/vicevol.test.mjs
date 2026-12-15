// Vice-captain volunteering (migration 018, IH-4, 15 Dec 2026), in PGlite.
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
const db = new PGlite();
let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };
const q = async (sql, p) => (await db.query(sql, p)).rows;
const su = async () => { await db.exec('reset role'); await db.exec("select set_config('request.jwt.claims','',false)"); };
const as = async (email) => { await db.exec('reset role'); await db.exec('set role authenticated'); await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ email })]); };
const anon = async () => { await db.exec('reset role'); await db.exec('set role anon'); await db.query("select set_config('request.jwt.claims',$1,false)", ['{}']); };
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
// 4 teams of 6. Player 1 is captain, no vice-captain. Team 1 player 3 is a season host. Team 2 player 6 is the organizer.
const rows = [];
for (let t = 1; t <= 4; t++) for (let k = 1; k <= 6; k++)
  rows.push({ team: 'Team ' + t, name: `a${t}_${k}`, lichess: `a${t}_${k}`, pot: ['A', 'B', 'A', 'C', 'D', 'C'][k - 1],
    email: t === 2 && k === 6 ? ORG : `a${t}_${k}@x.com`, captain: k === 1, vice: false, host: t === 1 && k === 3 });
await as(ORG);
await db.exec("insert into seasons (name, slug, board_min, n_teams) values ('S1','s1',0,4)");
const s1 = (await q("select id from seasons where slug='s1'"))[0].id;
await expectOk('organizer imports the roster', 'select import_roster($1,$2::jsonb)', [s1, JSON.stringify(rows)]);
await su();
const t1 = (await q("select id from teams where season_id=$1 and name='Team 1'", [s1]))[0].id;
const t2 = (await q("select id from teams where season_id=$1 and name='Team 2'", [s1]))[0].id;
const pid = async li => (await q('select id from people where lichess=$1', [li]))[0].id;
const P = {}; for (const t of [1, 2]) for (let k = 1; k <= 6; k++) P[`${t}_${k}`] = await pid(`a${t}_${k}`);
const vice = async t => (await q('select vice_captain_id v from teams where id=$1', [t]))[0].v;
const list = async t => (await q('select lichess from vice_volunteer_list($1)', [t])).map(r => r.lichess).sort().join(',');
const vol = (t, on = true) => ['select volunteer_vice($1,$2)', [t, on]];
const setv = (t, p) => ['select set_vice($1,$2)', [t, p]];

// ---- volunteering
await as('a1_2@x.com');
await expectOk('player volunteers', ...vol(t1));
await expectOk('volunteering twice is harmless', ...vol(t1));
ok('player sees only himself', await list(t1) === 'a1_2', await list(t1));
await as('a1_4@x.com');
await expectOk('second player volunteers', ...vol(t1));
ok('second player sees only himself', await list(t1) === 'a1_4');
await as('a1_1@x.com');
ok('captain sees all volunteers', await list(t1) === 'a1_2,a1_4', await list(t1));
await as(ORG);
ok('host sees all volunteers', await list(t1) === 'a1_2,a1_4');
await as('a1_3@x.com');
ok('season host (a player on the team) sees all volunteers', await list(t1) === 'a1_2,a1_4');
await as('a2_2@x.com');
ok('a player of another team sees none', await list(t1) === '');
await anon();
await expectErr('anonymous cannot call the list', 'select * from vice_volunteer_list($1)', [t1]);
await expectErr('anonymous cannot volunteer', ...vol(t1));
await expectErr('nobody reads the table directly', 'select * from vice_volunteers');
await su();

// ---- volunteer refusals
await as('a2_2@x.com');
await expectErr('a player of another team cannot volunteer', ...vol(t1), /not a player on this team/);
await as('a1_1@x.com');
await expectErr('the captain cannot volunteer', ...vol(t1), /captain cannot be the vice-captain/);
await as('a1_3@x.com');
await expectErr('a season host cannot volunteer', ...vol(t1), /host or organizer cannot be a vice-captain/);
await as(ORG);
await expectErr('an organizer who plays cannot volunteer', ...vol(t2), /host or organizer cannot be a vice-captain/);
await as('nobody@x.com');
await expectErr('a person without a player record cannot volunteer', ...vol(t1), /Register as a player/);
await as('a1_6@x.com');
await expectOk('a1_6 volunteers (to leave later)', ...vol(t1));

// ---- withdraw
await as('a1_4@x.com');
await expectOk('player withdraws his volunteer flag', ...vol(t1, false));
await as('a1_1@x.com');
ok('withdrawn volunteer is gone from the list', await list(t1) === 'a1_2,a1_6', await list(t1));

// ---- who may name, confirm, replace, clear
await as('a1_4@x.com');
await expectErr('plain player cannot name a vice-captain', ...setv(t1, P['1_4']), /Only the captain or a host/);
await expectErr('plain player cannot clear the vice-captain', ...setv(t1, null), /Only the captain or a host/);
await as('a2_1@x.com');
await expectErr('captain of another team cannot name a vice-captain', ...setv(t1, P['1_4']), /Only the captain or a host/);
await as('a1_1@x.com');
await expectOk('captain confirms a volunteer', ...setv(t1, P['1_2']));
ok('the volunteer is vice-captain', await vice(t1) === P['1_2']);
ok('a confirmed volunteer leaves the list', await list(t1) === 'a1_6', await list(t1));
await su();
ok('confirmed volunteer row is deleted', (await q('select count(*)::int c from vice_volunteers where team_id=$1 and person_id=$2', [t1, P['1_2']]))[0].c === 0);
await as('a1_2@x.com');
ok('is_captain is true for the vice-captain (why the check uses captain_id)', (await q('select is_captain($1) c', [t1]))[0].c === true);
await expectErr('vice-captain cannot name another vice-captain', ...setv(t1, P['1_4']), /Only the captain or a host/);
await expectErr('vice-captain cannot name himself again as replacement', ...setv(t1, P['1_2']), /Only the captain or a host/);
await expectErr('vice-captain cannot volunteer again', ...vol(t1), /already the vice-captain/);
ok('vice-captain still sees the list', await list(t1) === 'a1_6');
await as('a1_1@x.com');
await expectOk('captain replaces the vice-captain', ...setv(t1, P['1_5']));
ok('the replacement is vice-captain (named without a volunteer)', await vice(t1) === P['1_5']);
await expectOk('captain clears the vice-captain', ...setv(t1, null));
ok('vice-captain is cleared', await vice(t1) === null);
await expectOk('captain names a teammate directly', ...setv(t1, P['1_4']));
await as('a1_4@x.com');
await expectOk('vice-captain steps down', ...setv(t1, null));
ok('step down clears the vice-captain', await vice(t1) === null);
await as(ORG);
await expectOk('host names a vice-captain', ...setv(t1, P['1_2']));
await expectOk('host replaces the vice-captain', ...setv(t1, P['1_4']));
await expectOk('host clears the vice-captain', ...setv(t1, null));
await as('a1_3@x.com');
await expectOk('season host (a player on the team) names a vice-captain', ...setv(t1, P['1_5']));
await expectOk('season host clears it again', ...setv(t1, null));

// ---- eligibility refusals (existing triggers)
await as('a1_1@x.com');
await expectErr('captain cannot be vice-captain', ...setv(t1, P['1_1']), /two different players/);
await expectErr('season host cannot be vice-captain', ...setv(t1, P['1_3']), /host or organizer cannot be a vice-captain/);
await expectErr('a player of another team cannot be vice-captain', ...setv(t1, P['2_2']), /must be a player on the team/);
await as('a2_1@x.com');
await expectErr('organizer who plays cannot be vice-captain', ...setv(t2, P['2_6']), /host or organizer cannot be a vice-captain/);
await su();
await db.query('update season_players set left_round = 1 where person_id=$1 and season_id=$2', [P['1_6'], s1]);
await as('a1_1@x.com');
await expectErr('a player who left cannot be vice-captain', ...setv(t1, P['1_6']), /must be a player on the team/);
await as('a1_6@x.com');
await expectErr('a player who left cannot volunteer', ...vol(t1), /not a player on this team/);
await as('a1_1@x.com');
ok('the volunteer who left is ignored in the list', await list(t1) === '', await list(t1));

// ---- window: closed while an auction is ready, live or paused; open again when it is done
await su();
await db.query("insert into auctions (season_id, status, seed_hash) values ($1, 'live', 'x')", [s1]);
await as('a1_5@x.com');
await expectErr('volunteering is refused during the auction', ...vol(t1), /auction is not finished/);
await as('a1_1@x.com');
await expectErr('the captain cannot name during the auction', ...setv(t1, P['1_5']), /auction sets the teams/);
await as(ORG);
await expectErr('a host cannot name during the auction', ...setv(t1, P['1_5']), /auction sets the teams/);
await su();
await db.query("update auctions set status='done' where season_id=$1", [s1]);

// ---- window: active season open, completed season closed
await su();
await as(ORG);
await db.query("update seasons set status='active' where id=$1", [s1]);
await as('a1_5@x.com');
await expectOk('volunteering works in an active season', ...vol(t1));
await as('a1_1@x.com');
await expectOk('naming works in an active season', ...setv(t1, P['1_5']));
await su();
await as(ORG);
await db.query("update seasons set status='completed' where id=$1", [s1]);
await as('a1_4@x.com');
await expectErr('volunteering is refused in a completed season', ...vol(t1), /season is completed/);
await as('a1_1@x.com');
await expectErr('the captain cannot name in a completed season', ...setv(t1, P['1_4']), /season is completed/);
await expectErr('the captain cannot clear in a completed season', ...setv(t1, null), /season is completed/);
await as('a1_5@x.com');
await expectErr('the vice-captain cannot step down in a completed season', ...setv(t1, null), /season is completed/);
await as(ORG);
await expectOk('a host still changes the vice-captain in a completed season', ...setv(t1, P['1_4']));
ok('host change applied', await vice(t1) === P['1_4']);

console.log(`\nTOTAL ${pass + fail}  PASS ${pass}  FAIL ${fail}`);
process.exit(fail ? 1 : 0);
