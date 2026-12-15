// Team rename (migration 019, AU-2, auction phase 5, 15 Dec 2026), in PGlite.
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
const t3 = (await q("select id from teams where season_id=$1 and name='Team 3'", [s1]))[0].id;
await su();
await db.query('update teams set vice_captain_id=$2 where id=$1', [t1, P['1_2']]);
const nameOf = async t => (await q('select name from teams where id=$1', [t]))[0].name;
const log = async t => await q('select old_name, new_name, by_name, by_captain from team_renames where team_id=$1 order by id', [t]);
const ren = (t, n) => ['select rename_team($1,$2)', [t, n]];

// ---- window: closed while an auction is ready, live or paused
await db.query("insert into auctions (season_id, status, seed_hash) values ($1, 'live', 'x')", [s1]);
await as('a1_1@x.com');
await expectErr('the captain cannot rename during the auction', ...ren(t1, 'Knights'), /auction is not finished/);
await as(ORG);
await expectErr('a host cannot rename during the auction', ...ren(t1, 'Knights'), /auction is not finished/);
await su();
await db.query("update auctions set status='done' where season_id=$1", [s1]);

// ---- who may rename
await as('a1_2@x.com');
await expectErr('the vice-captain cannot rename', ...ren(t1, 'Knights'), /Only the captain or a host/);
await as('a1_4@x.com');
await expectErr('a player cannot rename', ...ren(t1, 'Knights'), /Only the captain or a host/);
await as('a2_1@x.com');
await expectErr('another captain cannot rename', ...ren(t1, 'Knights'), /Only the captain or a host/);
await anon();
await expectErr('anonymous cannot rename', ...ren(t1, 'Knights'));
await as('nobody@x.com');
await expectErr('a person without a player record cannot rename', ...ren(t1, 'Knights'), /Register as a player/);

// ---- name checks
await as('a1_1@x.com');
await expectErr('a name of 2 characters is refused', ...ren(t1, ' Kn '), /3 to 25/);
await expectErr('a name of 26 characters is refused', ...ren(t1, 'x'.repeat(26)), /3 to 25/);
await expectErr('an emoji is refused', ...ren(t1, 'Rooks ♜'), /only letters, digits/);
await expectErr('a symbol is refused', ...ren(t1, 'Rooks <b>'), /only letters, digits/);
await expectErr('a non-ASCII letter is refused', ...ren(t1, 'Rooké'), /only letters, digits/);
await expectErr('the same name is refused', ...ren(t1, 'Team 1'), /already has this name/);
await expectErr('a name of another team is refused (case ignored)', ...ren(t1, 'team 2'), /Another team/);
ok('refusals do not use the rename', (await log(t1)).length === 0);

// ---- captain renames once
await expectOk('the captain renames', ...ren(t1, '  Rook   Raiders '));
ok('spaces trimmed and collapsed', await nameOf(t1) === 'Rook Raiders', await nameOf(t1));
let L = await log(t1);
ok('rename logged as the captain', L.length === 1 && L[0].old_name === 'Team 1' && L[0].new_name === 'Rook Raiders' && L[0].by_captain && L[0].by_name === 'a1_1', JSON.stringify(L));
await expectErr('the captain cannot rename twice', ...ren(t1, 'Rook Raiders 2'), /already renamed this team once/);

// ---- host renames many times; the host rename does not use the captain's one
await as(ORG);
await expectOk('a host renames', ...ren(t1, 'Raiders'));
await expectOk('a host renames again with allowed symbols', ...ren(t1, "Rook's & Co. - 25"));
await expectOk('a name of exactly 25 characters is allowed', ...ren(t1, 'x'.repeat(25)));
await expectOk('a name of exactly 3 characters is allowed', ...ren(t1, 'Rks'));
await as('a1_3@x.com');
await expectOk('a season host renames', ...ren(t1, 'Rook Raiders'));
L = await log(t1);
ok('host renames logged, not as captain', L.length === 6 && L.slice(1).every(r => !r.by_captain), JSON.stringify(L));
await as('a2_1@x.com');
ok('captain 2 not affected by team 1', (await err(...ren(t2, 'Bishops'))) === null);
await as(ORG);
await expectOk('a host renames team 3 before its captain', ...ren(t3, 'Pawns'));
await as('a3_1@x.com');
await expectOk('captain 3 still has his one rename', ...ren(t3, 'Pawn Storm'));

// ---- direct host update is logged too
await as(ORG);
await expectOk('a host updates the name directly', "update teams set name='Direct' where id=$1", [t2]);
L = await log(t2);
ok('direct update logged', L.length === 2 && L[1].old_name === 'Bishops' && L[1].new_name === 'Direct' && !L[1].by_captain && L[1].by_name === 'a2_6', JSON.stringify(L));
await as('a1_1@x.com');
await err("update teams set name='Hack' where id=$1", [t1]);
ok('a captain cannot update the name directly (RLS)', await nameOf(t1) === 'Rook Raiders');

// ---- log is public, read only
await anon();
ok('anonymous reads the rename log', (await q('select count(*)::int n from team_renames'))[0].n === 10);
await expectErr('nobody writes the log directly', "insert into team_renames (team_id, season_id, old_name, new_name, by_name) values ($1,$2,'a','b','x')", [t1, s1]);
await as('a1_1@x.com');
await expectErr('a player cannot delete the log', 'delete from team_renames returning id');

// ---- completed season: host only
await as(ORG);
await db.query("update seasons set status='completed' where id=$1", [s1]);
await as('a4_1@x.com');
const t4 = (await q("select id from teams where season_id=$1 and name='Team 4'", [s1]))[0].id;
await expectErr('the captain cannot rename in a completed season', ...ren(t4, 'Late'), /season is completed/);
await as(ORG);
await expectOk('a host renames in a completed season', ...ren(t4, 'Late'));

console.log(`\nTOTAL ${pass + fail}  PASS ${pass}  FAIL ${fail}`);
process.exit(fail ? 1 : 0);
