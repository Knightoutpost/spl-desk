// Time control per season (migration 015), in PGlite.
// Default 10+5, 15+10 allowed, others refused, fixed once the season starts.
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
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

const ORG = 'org@x.com';
await db.exec(`insert into hosts (email, permanent) values ('${ORG}', true)`);
await as(ORG);
await db.exec("insert into seasons (name, slug, n_teams) values ('A','a',8)");
await expectOk('a season can start at 15+10', "insert into seasons (name, slug, n_teams, time_control) values ('B','b',8,'15+10')");
const a = await one("select id from seasons where slug='a'");
ok('default time control is 10+5', await one('select time_control from seasons where id=$1', [a]) === '10+5');
await expectErr('20+0 is refused', "insert into seasons (name, slug, time_control) values ('C','c','20+0')", [], /time_control/);
await expectOk('a host changes it before the start', "update seasons set time_control='15+10' where id=$1", [a]);
await db.query("update seasons set status='active' where id=$1", [a]);
await expectErr('fixed once the season starts', "update seasons set time_control='10+5' where id=$1", [a], /fixed once the season starts/);
await expectOk('other settings still change after the start', 'update seasons set late_penalty=1 where id=$1', [a]);
await su();
{ let m = null; try { await db.exec(fs.readFileSync(new URL('../supabase/migrations/015_time_control.sql', import.meta.url), 'utf8')); } catch (x) { m = x.message; }
  ok('migration 015 runs again without error', m === null, 'got: ' + m); }
ok('time control kept after a second run', await one('select time_control from seasons where id=$1', [a]) === '15+10');

console.log(`\nTOTAL ${pass + fail}  PASS ${pass}  FAIL ${fail}`);
process.exit(fail ? 1 : 0);
