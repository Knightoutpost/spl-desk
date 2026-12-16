// SS-6 (15 Dec 2026): optional Chess.com ID column in the roster import (migration 021). Synthetic players only.
// Database (PGlite) and demo store must give the same results; the text parser reads the column.
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
import * as R from '../js/rules.js';
import { demoStore } from '../js/data.js';
globalThis.crypto ??= (await import('node:crypto')).webcrypto;

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };
const nn = x => String(x).padStart(2, '0');
const rows = (tag, extra = () => {}) => {
  const out = [];
  for (let t = 1; t <= 4; t++) for (let k = 0; k < 4; k++) {
    const r = { team: 'Team ' + nn(t), name: `${tag}-T${t}P${k + 1}`, lichess: `${tag}_t${t}_p${k + 1}`, pot: 'ABCD'[k],
      email: `${tag}-t${t}p${k + 1}@example.test`, captain: k === 0, telegram: '' };
    extra(r, t, k); out.push(r);
  }
  return out;
};

// ---------------------------------------------------------------- parser
{
  const head = 'Team,Player,Lichess,Pot,Email,Role,Telegram,Chess.com';
  let p = R.parseRoster(`${head}\nTeam 01, N1, li_one, A, one@example.test, c, , CC_One\nTeam 01, N2, li_two, C, two@example.test, , , `);
  ok('parser: Chess.com column read, lower case', p.rows && p.rows[0].chesscom === 'cc_one');
  ok('parser: empty Chess.com column gives empty string', p.rows[1].chesscom === '');
  p = R.parseRoster('Team 01, N1, li_one, A, one@example.test, c, @tg');
  ok('parser: line without the column still reads', p.rows && p.rows[0].chesscom === '' && p.rows[0].telegram === 'tg');
  p = R.parseRoster('Team,Player,Lichess,Pot,Email,Role,Telegram,ChessCom\nTeam 01, N1, li_one, A, one@example.test, c, , cc_one');
  ok('parser: header ChessCom accepted', p.rows && p.rows[0].chesscom === 'cc_one' && p.rows[0].captain === true, JSON.stringify(p));
  p = R.parseRoster('Team 01, N1, li_one, A, one@example.test, , , x!');
  ok('parser: bad Chess.com username named', /bad Chess\.com username "x!"/.test(p.error || ''), p.error);
  // Review of PR #41, 2026-12-16: a header without a Chess.com column turns column 8 off.
  p = R.parseRoster('Team,Player,Lichess,Pot,Email,Role,Telegram,Note\nTeam 01, N1, li_one, A, one@example.test, c, , note');
  ok('parser: header without Chess.com: column 8 not read', p.rows && p.rows[0].chesscom === '', JSON.stringify(p.rows));
  p = R.parseRoster(`${head}\nTeam 01, N1, li_one, A, one@example.test, c, , CC_X\nTeam 01, N2, li_two, C, two@example.test, , , cc_x`);
  ok('parser: same Chess.com ID twice in one paste refused', (p.problems || []).some(x => /Chess\.com ID cc_x is used twice/.test(x)), JSON.stringify(p.problems));
}

// ---------------------------------------------------------------- database
const db = new PGlite();
const q = async (sql, p) => (await db.query(sql, p)).rows;
const err = async (sql, p) => { try { await db.query(sql, p); return null; } catch (e) { return e.message; } };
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
// The migration file runs twice without error (safe to repeat).
const mig = fs.readFileSync(new URL('../supabase/migrations/021_roster_chesscom.sql', import.meta.url), 'utf8');
ok('migration 021 runs again on top of the schema', (await err(mig)) === null && (await err(mig)) === null);
await db.exec("insert into hosts (email, permanent) values ('org@example.test', true)");
await db.exec('set role authenticated');
await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ email: 'org@example.test' })]);
await db.exec("insert into seasons (name, slug, board_min, n_teams, team_size) values ('S1','s1',0,4,4)");
const sid = (await q("select id from seasons where slug='s1'"))[0].id;
const imp = r => err('select import_roster($1,$2::jsonb)', [sid, JSON.stringify(r)]);
const cc = async li => (await q('select chesscom c from people where lichess=$1', [li]))[0]?.c ?? null;

ok('db: import without the column works', (await imp(rows('d'))) === null);
ok('db: no column leaves chesscom empty', (await cc('d_t1_p1')) === null);
ok('db: ID saved trimmed and lower case', (await imp(rows('d', (r, t, k) => { if (t === 1 && k === 0) r.chesscom = '  CC_Alpha '; }))) === null && (await cc('d_t1_p1')) === 'cc_alpha');
ok('db: empty value keeps the old ID', (await imp(rows('d', (r, t, k) => { if (t === 1 && k === 0) r.chesscom = ''; }))) === null && (await cc('d_t1_p1')) === 'cc_alpha');
ok('db: missing column keeps the old ID', (await imp(rows('d'))) === null && (await cc('d_t1_p1')) === 'cc_alpha');
const before = (await q('select count(*)::int n from season_players where season_id=$1', [sid]))[0].n;
const m = await imp(rows('d', (r, t, k) => { if (t === 2 && k === 1) r.chesscom = 'cc_alpha'; }));
ok('db: ID of another person refused, names the ID', m !== null && /Chess\.com ID cc_alpha already belongs to Lichess ID d_t1_p1/.test(m), m);
ok('db: old roster kept after the refusal', (await q('select count(*)::int n from season_players where season_id=$1', [sid]))[0].n === before && before === 16);
ok('db: bad ID refused', /not valid/.test((await imp(rows('d', (r, t, k) => { if (t === 3 && k === 0) r.chesscom = 'x!'; }))) || ''));

// ---------------------------------------------------------------- demo store
{
  const store = demoStore(), msg = async f => { try { await f(); return null; } catch (e) { return e.message; } };
  const s = await store.createSeason({ name: 'DC', slug: 'dc', team_size: 4, n_teams: 4, board_min: 0 });
  const people = async () => (await store.people ? await store.people() : []);
  const chess = async li => { const st = await store.loadSeason(s.id); return st.teams.flatMap(t => t.players).find(p => p.li === li)?.chesscom ?? (await store.people()).find(p => p.lichess === li)?.chesscom ?? null; };
  ok('demo: import without the column works', (await msg(() => store.importRoster(s.id, rows('e')))) === null);
  ok('demo: ID saved trimmed and lower case', (await msg(() => store.importRoster(s.id, rows('e', (r, t, k) => { if (t === 1 && k === 0) r.chesscom = '  CC_Beta '; })))) === null && (await chess('e_t1_p1')) === 'cc_beta');
  ok('demo: empty value keeps the old ID', (await msg(() => store.importRoster(s.id, rows('e', (r, t, k) => { if (t === 1 && k === 0) r.chesscom = ''; })))) === null && (await chess('e_t1_p1')) === 'cc_beta');
  const dm = await msg(() => store.importRoster(s.id, rows('e', (r, t, k) => { if (t === 2 && k === 1) r.chesscom = 'cc_beta'; })));
  ok('demo: ID of another person refused, names the ID', /Chess\.com ID cc_beta already belongs to Lichess ID e_t1_p1/.test(dm || ''), dm);
  const st = await store.loadSeason(s.id);
  ok('demo: old roster kept after the refusal', st.teams.length === 4 && st.teams.every(t => t.players.length === 4));
  const dd = await msg(() => store.importRoster(s.id, rows('e', (r, t, k) => { if (t === 3 && k <= 1) r.chesscom = k ? 'CC_Dup' : 'cc_dup'; })));
  ok('demo: same ID twice in one roster refused', /cc_dup is used twice/.test(dd || ''), dd);
  ok('demo: bad ID refused', /not valid/.test((await msg(() => store.importRoster(s.id, rows('e', (r, t, k) => { if (t === 3 && k === 0) r.chesscom = 'x!'; })))) || ''));
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
