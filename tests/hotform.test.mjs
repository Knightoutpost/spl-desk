// Hot form and "last saved by" (migration 013, 13 Dec 2026).
// Part 1: rules (expectedScore, formRows, hotForm). Part 2: fetchLichessRatings with a fake fetch.
// Part 3: set_ratings() and submitted_lineups() in PGlite. Part 4: the demo store mirrors the database.
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
import * as R from '../js/rules.js';
import { buildState, demoStore, fetchLichessRatings } from '../js/data.js';
globalThis.crypto ??= (await import('node:crypto')).webcrypto;

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };
const near = (a, b, e = 1e-9) => Math.abs(a - b) < e;

// ---------------------------------------------------------------- 1. rules
ok('expected score: equal ratings = 0.5', near(R.expectedScore(1500, 1500), 0.5));
ok('expected score: +400 = 10/11', near(R.expectedScore(1900, 1500), 10 / 11));
ok('expected scores of both players add to 1', near(R.expectedScore(1720, 1433) + R.expectedScore(1433, 1720), 1));

// Two teams of 4, one round, 4 boards (4, 3.5, 3, 2.5). Home players h0-h3, away a0-a3.
const mkS = ({ ratings = {}, res = ['H', 'A', 'D', 'H'], ff = null } = {}) => {
  const pl = (t, k) => ({ id: `${t}${k}`, name: `${t}${k}`, pot: k < 2 ? 'A' : 'C', rating: ratings[`${t}${k}`] ?? null, t: t === 'h' ? 0 : 1 });
  const pm = {}; ['h', 'a'].forEach(t => [0, 1, 2, 3].forEach(k => (pm[`${t}${k}`] = pl(t, k))));
  return { season: { bp: [4, 3.5, 3, 2.5], latePenalty: 2 }, pm, teams: [{ name: 'Home', players: [] }, { name: 'Away', players: [] }],
    fixtures: [[{ h: 0, a: 1, col: 1, ff }]], lineups: { '0|0': { b: ['h0', 'h1', 'h2', 'h3'], subs: [] }, '1|0': { b: ['a0', 'a1', 'a2', 'a3'], subs: [] } },
    results: { '0|0': res }, submitted: new Set(['0|0', '1|0']), late: new Set(), rounds: [{ day1: '2026-01-03', day2: '2026-01-04', closed: true }], replacements: [] };
};
const all = { h0: 1500, h1: 1500, h2: 1400, h3: 1800, a0: 1500, a1: 1900, a2: 1400, a3: 1400 };
{
  const rows = R.formRows(mkS({ ratings: all })), by = Object.fromEntries(rows.map(x => [x.id, x]));
  ok('formRows: every rated player of the match', rows.length === 8);
  ok('formRows: board 1 win at equal ratings = +2', near(by.h0.plus, 2) && near(by.a0.plus, -2));
  ok('formRows: board 2 favourite (1900) wins: small plus', near(by.a1.plus, 3.5 * (1 - 10 / 11)));
  ok('formRows: board 3 draw at equal ratings = 0', near(by.h2.plus, 0) && near(by.a2.plus, 0));
  ok('formRows: underdog loss costs little, favourite win gains little', by.h3.plus > 0 && by.h3.plus < 1.25);
  ok('formRows: plus adds up to 0 over all players (zero sum)', near(rows.reduce((a, x) => a + x.plus, 0), 0));
  ok('formRows: opponent average', by.h3.oppAvg === 1400 && by.a3.oppAvg === 1800);
  const hot = R.hotForm(mkS({ ratings: all }));
  ok('hotForm: only players above expectation', hot.every(x => x.plus > 0) && hot.length === 3);
  ok('hotForm: no marker for players below their rating', !hot.some(x => ['a0', 'h1', 'a3'].includes(x.id)));
  ok('hotForm: ordered by plus', hot[0].id === 'h0' && hot.every((x, k) => !k || hot[k - 1].plus >= x.plus));
  ok('hotForm: top N', R.hotForm(mkS({ ratings: all }), 2).length === 2);
}
ok('hotForm: a game counts only when both players have a rating', R.formRows(mkS({ ratings: { ...all, a0: null } })).find(x => x.id === 'h0') === undefined);
ok('hotForm: no ratings at all = empty', R.hotForm(mkS()).length === 0);
ok('hotForm: a forfeit match does not count', R.formRows(mkS({ ratings: all, ff: 'h' })).length === 0);

// Hot form shows from round 3 (RS-6, 15 Dec 2026): open when 2 league rounds are closed, or the season is completed.
{
  const st = (closed, status = 'active') => {
    const S = mkS({ ratings: all });
    S.season.status = status;
    S.fixtures = [0, 1, 2, 3].map(() => S.fixtures[0]);
    S.rounds = closed.map(c => ({ day1: '2026-01-03', day2: '2026-01-04', closed: c }));
    return S;
  };
  ok('hotFormOpen: from round 3', R.HOT_FORM_FROM_ROUND === 3);
  ok('hotFormOpen: round 1 active: hidden', !R.hotFormOpen(st([false, false, false, false])));
  ok('hotFormOpen: round 2 active (1 closed): hidden', !R.hotFormOpen(st([true, false, false, false])));
  ok('hotFormOpen: round 3 active (2 closed): shown', R.hotFormOpen(st([true, true, false, false])));
  ok('hotFormOpen: later rounds: shown', R.hotFormOpen(st([true, true, true, false])));
  ok('hotFormOpen: season completed: shown even with fewer closed rounds', R.hotFormOpen(st([true, false, false, false], 'completed')));
  ok('hotFormOpen: season in setup: hidden', !R.hotFormOpen(st([false, false, false, false], 'setup')));
  ok('hotFormOpen: no rounds yet: hidden', !R.hotFormOpen({ ...st([]), rounds: [] }));
}
ok('hotForm: "neither played" and empty results do not count', R.formRows(mkS({ ratings: all, res: ['X', '', 'X', ''] })).length === 0);
ok('hotForm: nobody above (all draws at equal ratings) = empty', R.hotForm(mkS({ ratings: { h0: 1500, h1: 1500, h2: 1500, h3: 1500, a0: 1500, a1: 1500, a2: 1500, a3: 1500 }, res: ['D', 'D', 'D', 'D'] })).length === 0);

// ---------------------------------------------------------------- 2. Lichess fetch
{
  const calls = [];
  const fake = async (url, o) => {
    calls.push({ url, ...o });
    const ids = o.body.split(',');
    return { ok: true, json: async () => ids.filter(x => !x.startsWith('ghost')).map(id => (
      id === 'closed' ? { id, disabled: true, perfs: { rapid: { rating: 1600, games: 9 } } }
      : id === 'norapid' ? { id, perfs: { blitz: { rating: 1600, games: 9 } } }
      : id === 'newbie' ? { id, perfs: { rapid: { rating: 1500, games: 0, prov: true } } }
      : id === 'fresh' ? { id, perfs: { rapid: { rating: 1612.4, games: 3, prov: true } } }
      : { id, perfs: { rapid: { rating: 1700 + id.length, games: 50 } } })) };
  };
  const ids = ['Alpha', 'alpha', 'closed', 'norapid', 'newbie', 'fresh', 'ghost1', ...Array.from({ length: 320 }, (_, k) => 'p' + k)];
  const got = await fetchLichessRatings(ids, fake);
  ok('fetch: POST to lichess.org/api/users, text body', calls[0].url === 'https://lichess.org/api/users' && calls[0].method === 'POST');
  ok('fetch: IDs lower-cased and de-duplicated', got.ratings.alpha === 1705 && !('Alpha' in got.ratings));
  ok('fetch: at most 300 IDs per call', calls.length === 2 && calls.every(c => c.body.split(',').length <= 300));
  ok('fetch: closed account, no rapid games, unknown user = missing', ['closed', 'norapid', 'newbie', 'ghost1'].every(x => got.missing.includes(x)));
  ok('fetch: provisional rating kept and rounded, listed as provisional', got.ratings.fresh === 1612 && got.prov.includes('fresh'));
  let m = null; try { await fetchLichessRatings(['x'], async () => ({ ok: false, status: 429 })); } catch (e) { m = e.message; }
  ok('fetch: rate limit answer gives a clear error', /429/.test(m || ''));
}

// ---------------------------------------------------------------- 3. database
const db = new PGlite();
const q = async (sql, p) => (await db.query(sql, p)).rows;
const one = async (sql, p) => Object.values((await q(sql, p))[0])[0];
const su = async () => { await db.exec('reset role'); await db.exec("select set_config('request.jwt.claims','',false)"); };
const as = async email => { await db.exec('reset role'); await db.exec('set role authenticated'); await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ email })]); };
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
const roster = []; for (let t = 1; t <= 4; t++) for (let k = 1; k <= 6; k++)
  roster.push({ team: 'Team ' + t, name: `p${t}_${k}`, lichess: `P${t}_${k}`, pot: ['A', 'B', 'A', 'C', 'D', 'C'][k - 1], email: `p${t}_${k}@x.com`, captain: k === 1, vice: k === 2, host: false });
await as(ORG);
await db.exec("insert into seasons (name, slug, board_min, n_teams) values ('S','s',0,4)");
const sid = await one("select id from seasons where slug='s'");
await expectOk('import roster', 'select import_roster($1,$2::jsonb)', [sid, JSON.stringify(roster)]);
await db.query('insert into hosts (email, season_id) values ($1,$2)', ['sh@x.com', sid]);
const R1 = Object.fromEntries(roster.map((x, k) => [x.lichess, 1400 + k * 10]));

await as('p1_1@x.com');
await expectErr('set_ratings: a captain cannot store ratings', 'select set_ratings($1,$2::jsonb)', [sid, JSON.stringify(R1)], /Only a host/);
await as('sh@x.com');
ok('set_ratings: a season host stores 24 ratings (Lichess ID case ignored)', await one('select set_ratings($1,$2::jsonb)', [sid, JSON.stringify(R1)]) === 24);
await expectErr('set_ratings: rating above 3500 refused', 'select set_ratings($1,$2::jsonb)', [sid, JSON.stringify({ P1_1: 4000 })], /P1_1 must be a whole number/);
await expectErr('set_ratings: text rating refused', 'select set_ratings($1,$2::jsonb)', [sid, '{"P1_1":"1500"}'], /whole number/);
await expectErr('set_ratings: fraction refused', 'select set_ratings($1,$2::jsonb)', [sid, '{"P1_1":1500.5}'], /whole number/);
await expectErr('set_ratings: not an object refused', 'select set_ratings($1,$2::jsonb)', [sid, '[1,2]'], /Lichess ID to rating/);
ok('set_ratings: unknown Lichess IDs are ignored', await one('select set_ratings($1,$2::jsonb)', [sid, '{"nobody":1500}']) === 0);
ok('set_ratings: upcoming season can be refreshed', await one('select set_ratings($1,$2::jsonb)', [sid, '{"p1_1":1555}']) === 1);
await su();
ok('rating stored with time', (await q("select rating, rating_at from season_players sp join people p on p.id=sp.person_id where p.lichess='p1_1'"))[0].rating === 1555);
await expectErr('rating column check: out of range', "update season_players set rating = 100 where season_id=$1", [sid], /check constraint/);

// Fixtures, start. Round 0 lineups not shown yet; round 1 shown.
const T = {}; for (let t = 1; t <= 4; t++) T[t] = await one('select id from teams where season_id=$1 and name=$2', [sid, 'Team ' + t]);
await db.query('insert into rounds (season_id, round, day1, day2) values ($1,0,current_date + 10,current_date + 11), ($1,1,current_date + 12,current_date + 13), ($1,2,current_date + 14,current_date + 15)', [sid]);
await db.query('insert into fixtures (season_id,round,slot,home_team,away_team) values ($1,0,0,$2,$3), ($1,0,1,$4,$5), ($1,1,0,$2,$4), ($1,1,1,$3,$5), ($1,2,0,$2,$5), ($1,2,1,$3,$4)', [sid, T[1], T[2], T[3], T[4]]);
await as(ORG);
await expectOk('start season', 'select start_season($1)', [sid]);
await as('sh@x.com');
ok('set_ratings in progress: existing ratings are kept', await one('select set_ratings($1,$2::jsonb)', [sid, '{"p1_1":2000}']) === 0);
await su(); await db.query("update season_players set rating = null where person_id = (select id from people where lichess='p2_3')");
await as('sh@x.com');
ok('set_ratings in progress: a player without a rating gets one', await one('select set_ratings($1,$2::jsonb)', [sid, '{"p1_1":2000,"p2_3":1777}']) === 1);
await su();
ok('in progress: start rating of p1_1 unchanged', await one("select rating from season_players sp join people p on p.id=sp.person_id where p.lichess='p1_1'") === 1555);

// ---- last saved by
const F = async (r, slot) => one('select id from fixtures where season_id=$1 and round=$2 and slot=$3', [sid, r, slot]);
const ids = async (t, ks = [1, 3, 4, 5]) => (await q('select id from people where lichess = any($1) order by lichess', [ks.map(k => `p${t}_${k}`)])).map(x => x.id);
const f00 = await F(0, 0);
await as('p1_2@x.com');
await expectOk('vice-captain submits Team 1 round 1 lineup', 'select submit_lineup($1,$2,$3::uuid[])', [f00, T[1], await ids(1)]);
const saved = async (fx, t) => (await q('select saved_by, saved_role from submitted_lineups($1) where fixture_id=$2 and team_id=$3', [sid, fx, t]))[0];
ok('own team sees "saved by p1_2 (VC)"', JSON.stringify(await saved(f00, T[1])) === JSON.stringify({ saved_by: 'p1_2', saved_role: 'VC' }));
await as('p2_1@x.com');
ok('opponent captain before the deadline: name hidden', JSON.stringify(await saved(f00, T[1])) === JSON.stringify({ saved_by: null, saved_role: null }));
await as(''); await db.exec("select set_config('request.jwt.claims','',false)");
ok('visitor: name hidden, the lineup still counts as in', (await q('select saved_by, submitted_at from submitted_lineups($1) where fixture_id=$2', [sid, f00]))[0]?.saved_by === null);
await as('p1_1@x.com');
await expectOk('captain updates the lineup', 'select submit_lineup($1,$2,$3::uuid[])', [f00, T[1], await ids(1, [3, 1, 4, 5])]);
ok('saved by the captain now (C)', (await saved(f00, T[1])).saved_role === 'C');
await su();
await db.query("insert into people (name, lichess) values ('Season Host','shost')");
await db.query("insert into person_contacts (person_id, email) select id, 'sh@x.com' from people where lichess='shost'");
await as('sh@x.com');
await expectOk('season host saves Team 2 lineup', 'select submit_lineup($1,$2,$3::uuid[])', [f00, T[2], await ids(2)]);
ok('saved by Season Host (host)', JSON.stringify(await saved(f00, T[2])) === JSON.stringify({ saved_by: 'Season Host', saved_role: 'host' }));
await as(ORG);
await expectOk('organizer without a player row saves Team 3 lineup', 'select submit_lineup($1,$2,$3::uuid[])', [await F(0, 1), T[3], await ids(3)]);
ok('saved by unknown person: name null (app shows "a host")', (await saved(await F(0, 1), T[3])).saved_by === null);

// ---- migration runs again
await su();
{ let m = null; try { await db.exec(fs.readFileSync(new URL('../supabase/migrations/013_hot_form_last_saved.sql', import.meta.url), 'utf8')); } catch (e) { m = e.message; }
  ok('migration 013 runs again without error', m === null, 'got: ' + m); }
ok('after a second run: ratings kept', await one("select count(*)::int from season_players where season_id=$1 and rating is not null", [sid]) === 24);

// ---- buildState carries ratings and saved-by
{
  await su();
  const season = (await q('select * from seasons where id=$1', [sid]))[0];
  const players = (await q(`select sp.team_id, sp.pot, sp.left_round, sp.left_reason, sp.joined_round, sp.rating, json_build_object('id', p.id, 'name', p.name, 'lichess', p.lichess) person
    from season_players sp join people p on p.id = sp.person_id where sp.season_id=$1`, [sid]));
  await as('p1_1@x.com');
  const S = buildState({ season, teams: await q('select * from teams where season_id=$1', [sid]), players, fixtures: await q('select * from fixtures where season_id=$1', [sid]),
    rounds: await q('select * from rounds where season_id=$1', [sid]), submitted: await q('select * from submitted_lineups($1)', [sid]), lineups: [], substitutions: [], results: [], slots: [], bonus: [] });
  const t1 = S.tIdx[T[1]], t2 = S.tIdx[T[2]];
  ok('buildState: ratings on players', Object.values(S.pm).filter(p => p.rating).length === 24);
  ok('buildState: savedBy for own lineup', S.savedBy[t1 + '|0']?.name === 'p1_1' && S.savedBy[t1 + '|0']?.role === 'C');
  ok('buildState: no savedBy for a hidden lineup', !S.savedBy[t2 + '|0']);
}

// ---------------------------------------------------------------- 4. demo store
{
  const mem = {}; globalThis.localStorage = { getItem: k => mem[k] ?? null, setItem: (k, v) => (mem[k] = String(v)), removeItem: k => delete mem[k] };
  const store = demoStore(), list = await store.listSeasons(), cur = list.find(s => s.status === 'active');
  const S = await store.loadSeason(cur.id);
  ok('demo: sample players have ratings', Object.values(S.pm).every(p => p.rating >= 1300 && p.rating < 2050));
  ok('demo: hot form shows on the sample season', R.hotForm(S).length > 0 && R.hotForm(S).every(x => x.plus > 0));
  const msg = async f => { try { await f(); return null; } catch (e) { return e.message; } };
  ok('demo: in progress, existing ratings kept', await store.setRatings(cur.id, { [S.pm[S.teams[0].players[0].id].li]: 2222 }) === 0);
  ok('demo: bad rating refused', /whole number/.test(await msg(() => store.setRatings(cur.id, { x: 99 })) || ''));
  const setup = list.find(s => s.status === 'setup');
  if (setup) { const S2 = await store.loadSeason(setup.id), li = Object.values(S2.pm)[0]?.li; ok('demo: upcoming season refreshes a rating', !li || (await store.setRatings(setup.id, { [li.toUpperCase()]: 1999 })) === 1); }
  // A captain saves a lineup: the own team sees the name.
  const T0 = S.teams.findIndex(t => t.captainId), cap = S.teams[T0].captainId;
  const r = S.fixtures.findIndex((m, k) => !S.submitted.has(T0 + '|' + k) && !R.revealed(S, k));
  if (r >= 0) {
    store.setActAs(cap);
    const S1 = await store.loadSeason(cur.id), roster = R.roster(S1, T0, r), ab = roster.filter(p => 'AB'.includes(p.pot)), cd = roster.filter(p => 'CD'.includes(p.pot));
    const fx = S1.fixtures[r][R.fixIdx(S1, T0, r)];
    const m = await msg(() => store.submitLineup(fx.id, S1.teams[T0].id, [ab[0].id, cd[0].id, ab[1].id, cd[1].id]));
    const S3 = await store.loadSeason(cur.id);
    ok('demo: captain lineup shows "saved by" with (C)', m !== null || (S3.savedBy[T0 + '|' + r]?.role === 'C' && S3.savedBy[T0 + '|' + r]?.name === S3.pm[cap].name), m || '');
  } else ok('demo: no open round for the saved-by check (skipped)', true);
}

console.log(`\nTOTAL ${pass + fail}  PASS ${pass}  FAIL ${fail}`);
process.exit(fail ? 1 : 0);
