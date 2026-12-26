// Migration 035: per-season scoring_mode ('board' vs 'match') lock and defaults, in PGlite.
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';

const db = new PGlite();
let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };
const q = async (sql, p) => (await db.query(sql, p)).rows;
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
for (let i = 0; i < 2; i++) await db.exec(fs.readFileSync(new URL('../supabase/migrations/035_scoring_mode.sql', import.meta.url), 'utf8'));
ok('migration 035 runs twice cleanly', true);

const ORG = 'org@x.com';
await db.exec(`insert into hosts (email, permanent) values ('${ORG}', true)`);
await as(ORG);

await db.exec("insert into seasons (name, slug) values ('Legacy','legacy')");
const sLegacy = await one("select id from seasons where slug='legacy'");
ok('default scoring_mode is board', await one('select scoring_mode from seasons where id=$1', [sLegacy]) === 'board');

await expectErr('invalid scoring_mode refused', "insert into seasons (name, slug, scoring_mode) values ('Bad','bad','elo')", [], /scoring_mode/);

await expectOk('insert season with match scoring_mode', "insert into seasons (name, slug, scoring_mode, late_penalty, bonus_places) values ('MatchS','matchs','match',1,'{8,6,4,2,0,0,0,0}')");
const sMatch = await one("select id from seasons where slug='matchs'");
ok('match season stored with scoring_mode=match and bonus 8/6/4/2',
  await one('select scoring_mode from seasons where id=$1', [sMatch]) === 'match'
  && JSON.stringify(await one('select bonus_places from seasons where id=$1', [sMatch])) === '[8,6,4,2,0,0,0,0]');

await expectOk('scoring_mode editable while in setup', "update seasons set scoring_mode='board' where id=$1", [sMatch]);
await expectOk('scoring_mode switchable back to match in setup', "update seasons set scoring_mode='match' where id=$1", [sMatch]);

// Simulate started season (status = active) and verify scoring_mode is locked
await db.exec('reset role');
await db.query("update seasons set status='active' where id=$1", [sMatch]);
await as(ORG);
await expectErr('scoring_mode locked once active', "update seasons set scoring_mode='board' where id=$1", [sMatch], /scoring mode is fixed/);
await expectOk('same scoring_mode no-op update still allowed when active', "update seasons set scoring_mode='match', name='MatchS Renamed' where id=$1", [sMatch]);

await db.exec('reset role');
await db.query("update seasons set status='completed' where id=$1", [sMatch]);
await as(ORG);
await expectErr('scoring_mode locked when completed', "update seasons set scoring_mode='board' where id=$1", [sMatch], /scoring mode is fixed/);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
