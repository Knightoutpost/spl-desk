// Playoff board points screen (PO-4, migration 020, 15 Dec 2026): value check and lock at the first playoff match,
// in PGlite (database) and in the demo store; form patch of the Setup screen.
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
import { webcrypto } from 'crypto';
globalThis.crypto ??= webcrypto;
import * as R from '../js/rules.js';
let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };

// ---------------------------------------------------------------- database
{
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
  await db.exec("insert into seasons (name, slug, board_min, n_teams) values ('S1','s1',0,4)");
  const s1 = (await q("select id from seasons where slug='s1'"))[0].id;
  const pts = async () => (await q('select playoff_board_points p from seasons where id=$1', [s1]))[0].p.map(Number).join();
  const set = p => err('update seasons set playoff_board_points=$2 where id=$1', [s1, p]);

  ok('db: a new 6-player season has the default points', await pts() === R.defaultPlayoffPoints(6).join());
  ok('db: a host sets other points before the playoffs', await set([8, 7, 6, 5, 4, 3]) === null && await pts() === '8,7,6,5,4,3');
  ok('db: half points are allowed', await set([6, 5.5, 5, 4.5, 4, 0]) === null);
  ok('db: a negative point is refused', /from 0 to 20, in steps of 0.5/.test(await set([6, 5, 4, 3, 2, -1])));
  ok('db: a point above 20 is refused', /from 0 to 20/.test(await set([21, 5, 4, 3, 2, 1])));
  ok('db: a quarter point is refused', /steps of 0.5/.test(await set([6, 5.25, 4, 3, 2, 1])));
  ok('db: the wrong number of points is still refused', (await set([6, 5, 4])) !== null);
  ok('db: a bad point on insert is refused', /from 0 to 20/.test(await err("insert into seasons (name, slug, playoff_board_points) values ('S2','s2','{6,5,4,3,2,-1}')")));
  // A team size change in setup still resets the points to the defaults of that size (migration 009 trigger runs first).
  ok('db: a new team size still sets its default points', await err('update seasons set team_size=8 where id=$1', [s1]) === null && await pts() === R.defaultPlayoffPoints(8).join());
  await db.query('update seasons set team_size=6 where id=$1', [s1]);
  await db.query('update seasons set playoff_board_points=$2 where id=$1', [s1, [8, 7, 6, 5, 4, 3]]);

  // A league fixture does not lock the points; the first playoff match (round >= 100) does.
  const teams = [];
  for (let t = 1; t <= 2; t++) teams.push((await q('insert into teams (season_id, name) values ($1,$2) returning id', [s1, 'T' + t]))[0].id);
  await db.query('insert into fixtures (season_id, round, slot, home_team, away_team) values ($1,0,0,$2,$3)', [s1, teams[0], teams[1]]);
  ok('db: league fixtures do not lock the points', await set([7, 6, 5, 4, 3, 2]) === null);
  await db.query('insert into fixtures (season_id, round, slot, home_team, away_team) values ($1,100,0,$2,$3)', [s1, teams[0], teams[1]]);
  ok('db: after the first playoff match a change is refused', /playoffs have started, so the playoff board points are fixed/.test(await set([8, 7, 6, 5, 4, 3])));
  ok('db: the points stay as they were', await pts() === '7,6,5,4,3,2');
  ok('db: the same points may be saved again (Save rules with other changes)', await set([7, 6, 5, 4, 3, 2]) === null);
  ok('db: other settings still save after the lock', await err("update seasons set name='S1 renamed' where id=$1", [s1]) === null);
}

// ---------------------------------------------------------------- demo store
{
  const mem = new Map();
  globalThis.localStorage = { getItem: k => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k) };
  const { demoStore } = await import('../js/data.js');
  const msg = async f => { try { await f(); return null; } catch (e) { return e.message; } };
  let store = demoStore();
  const s = await store.createSeason({ name: 'P', slug: 'p-pts', n_teams: 4 });
  const get = async () => (await store.listSeasons()).find(x => x.id === s.id).playoff_board_points.join();
  ok('demo: a host sets other points before the playoffs', await msg(() => store.updateSeason(s.id, { playoff_board_points: [8, 7, 6, 5, 4, 3] })) === null && await get() === '8,7,6,5,4,3');
  ok('demo: a quarter point is refused', /steps of 0.5/.test(await msg(() => store.updateSeason(s.id, { playoff_board_points: [8, 7.25, 6, 5, 4, 3] }))));
  ok('demo: a negative point is refused', /from 0 to 20/.test(await msg(() => store.updateSeason(s.id, { playoff_board_points: [8, 7, 6, 5, 4, -1] }))));
  // Add a playoff fixture to the saved demo data, then load the store again.
  const key = [...mem.keys()].find(k => !k.endsWith('-as'));
  const data = JSON.parse(mem.get(key));
  data.fixtures.push({ id: 'po-x', season_id: s.id, round: R.PLAYOFF_BASE, slot: 0, home_team: 'a', away_team: 'b', colour: 1 });
  mem.set(key, JSON.stringify(data));
  store = demoStore();
  ok('demo: after the first playoff match a change is refused', /points are fixed/.test(await msg(() => store.updateSeason(s.id, { playoff_board_points: [6, 5, 4, 3, 2, 1] }))));
  ok('demo: the same points may be saved again', await msg(() => store.updateSeason(s.id, { name: 'P2', playoff_board_points: [8, 7, 6, 5, 4, 3] })) === null);
}

// ---------------------------------------------------------------- Setup form patch
{
  globalThis.document ??= { addEventListener() {}, querySelector: () => null };
  let poPointsPatch;
  try { ({ poPointsPatch } = await import('../js/modules/playoffs.js')); } catch (e) { console.log('skip form tests (module needs a browser): ' + e.message); }
  if (poPointsPatch) {
    const v = { pbp0: '6', pbp1: '5.5', pbp2: '5', pbp3: '4.5', pbp4: '4', pbp5: '3.5' };
    ok('form: six fields give six numbers', JSON.stringify(poPointsPatch(v, 6)) === '{"playoff_board_points":[6,5.5,5,4.5,4,3.5]}');
    ok('form: locked (disabled) fields send nothing', JSON.stringify(poPointsPatch({}, 6)) === '{}');
    ok('form: a new team size sends no points (the database sets the default)', JSON.stringify(poPointsPatch({ ...v, team_size: '8' }, 6)) === '{}');
    ok('form: the same team size sends the points', poPointsPatch({ ...v, team_size: '6' }, 6).playoff_board_points.length === 6);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
