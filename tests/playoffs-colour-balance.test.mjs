// Playoff colour balance by board points (PO-6, migration 024, 17 Dec 2026).
// Tests: defaults 4/6/8/10/12, exact splits & whiteBoards, tie-break rule, forfeit score = 29 for 6 defaults,
// league colours unchanged, Setup form refusal, demo store refusal, report-core & bot playoff colours,
// and SQL migration 024 (including idempotency and migrating setup rows holding old 6/10 defaults).
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
import { webcrypto } from 'crypto';
globalThis.crypto ??= webcrypto;
import * as R from '../js/rules.js';
import { buildBoard } from '../supabase/functions/_shared/report-core.js';
import { buildPairings } from '../bot/bot.mjs';
import { guideHtml } from '../js/guide.js';

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };
const sum = a => a.reduce((x, y) => x + y, 0);

// ---------------------------------------------------------------- 1. defaults & exact splits
const EXPECT_DEFAULTS = {
  4: { pts: [4, 3.5, 3, 2.5], total: 13, white: [0, 3], text: '1 and 4' },
  6: { pts: [6, 5.5, 5, 4.5, 4, 4], total: 29, white: [0, 3, 5], text: '1, 4 and 6' },
  8: { pts: [8, 7.5, 7, 6.5, 6, 5.5, 5, 4.5], total: 50, white: [0, 1, 6, 7], text: '1, 2, 7 and 8' },
  10: { pts: [10, 9.5, 9, 8.5, 8, 7.5, 7, 6.5, 6, 6], total: 78, white: [0, 1, 5, 8, 9], text: '1, 2, 6, 9 and 10' },
  12: { pts: [12, 11.5, 11, 10.5, 10, 9.5, 9, 8.5, 8, 7.5, 7, 6.5], total: 111, white: [0, 1, 2, 9, 10, 11], text: '1, 2, 3, 10, 11 and 12' },
};

for (const [sz, exp] of Object.entries(EXPECT_DEFAULTS)) {
  const n = +sz, pts = R.defaultPlayoffPoints(n);
  ok(`defaults(${n}): exact values (${pts.join(',')})`, pts.join() === exp.pts.join());
  ok(`defaults(${n}): sum = ${exp.total}`, sum(pts) === exp.total);
  const sp = R.playoffColourSplit(pts);
  const wSum = sp.white ? sum(sp.white.map(b => pts[b])) : -1;
  const bSum = sum(pts) - wSum;
  ok(`defaults(${n}): splits equally (${wSum} vs ${bSum})`, sp.ok && wSum === bSum && wSum === exp.total / 2 && R.playoffSplitError(pts) === null);
  ok(`defaults(${n}): chosen White set = [${exp.white.map(b => b + 1).join(',')}]`, sp.white.join() === exp.white.join(), sp.white?.join());
  // Colour code 1 vs 2 reverses every board, and both sides still sum to half.
  const c1 = pts.map((_, b) => R.homeWhite({ col: 1 }, b, pts));
  const c2 = pts.map((_, b) => R.homeWhite({ col: 2 }, b, pts));
  ok(`defaults(${n}): colour 1 & 2 are exact reverses`, c1.every((w, b) => w !== c2[b]) && c1.every((w, b) => w === exp.white.includes(b)));
  ok(`defaults(${n}): boardHomeIsWhite matches homeWhite`, pts.every((_, b) => R.boardHomeIsWhite(1, b, pts) === c1[b] && R.boardHomeIsWhite(2, b, pts) === c2[b]));
}

// Tie-break: custom points where existing pattern balances vs does not balance.
{
  const customBal = [4, 3.5, 3, 2.5, 2, 2]; // legacy 6-board: {1,4,6} = 4+2.5+2 = 8.5 = {2,3,5}
  ok('tie-break: existing pattern preferred when balanced ([4,3.5,3,2.5,2,2] -> 1,4,6)', R.playoffWhiteBoards(customBal).join() === '0,3,5');
  const customNonOld = [5, 5, 3, 2, 3, 2]; // existing {1,4,6}=9 != 10; exact splits: {1,2} (2 bds), {1,3,4} (3 bds), {1,3,6}, {1,4,5}, {1,5,6}
  ok('tie-break: prefers equal board count then lexicographically smallest ([5,5,3,2,3,2] -> 1,3,4)', R.playoffWhiteBoards(customNonOld).join() === '0,2,3', R.playoffWhiteBoards(customNonOld).join());
  const customUneven = [8, 2, 2, 2, 2, 0]; // sum 16, half 8; only splits with board 1 are {1} (1 bd) and {1,6} (2 bds) -> closest to 3 is {1,6}
  ok('tie-break: unequal board counts allowed when needed ([8,2,2,2,2,0] -> 1,6)', R.playoffWhiteBoards(customUneven).join() === '0,5', R.playoffWhiteBoards(customUneven).join());
  ok('all-zero points split cleanly (0 vs 0, existing pattern)', R.playoffSplitError([0, 0, 0, 0, 0, 0]) === null && R.playoffWhiteBoards([0, 0, 0, 0, 0, 0]).join() === '0,3,5');
}

// Unsplittable points error messages (JS).
for (const [pts, want] of [
  [[6, 5.5, 5, 4.5, 4, 3.5], 'No equal White/Black split: closest is 14 vs 14.5.'],
  [[10, 9.5, 9, 8.5, 8, 7.5, 7, 6.5, 6, 5.5], 'No equal White/Black split: closest is 38.5 vs 39.'],
  [[8, 7, 6, 5, 4, 3], 'No equal White/Black split: closest is 16 vs 17.'],
  [[10, 1, 1, 1, 1, 1], 'No equal White/Black split: closest is 5 vs 10.'],
  [[5, 0, 0, 0, 0, 0], 'No equal White/Black split: closest is 0 vs 5.'],
]) {
  const got = R.playoffSplitError(pts);
  ok(`unsplittable [${pts.join(',')}]: "${want}"`, got === want, got);
}

// ---------------------------------------------------------------- 2. forfeit score & league unchanged
{
  const P6 = {
    isMock: false, isPlayoff: true,
    season: { status: 'active', bp: R.defaultPlayoffPoints(6), pbp: R.defaultPlayoffPoints(6), teamSize: 6 },
    rounds: [{ day1: '2026-12-01', day2: '2026-12-02', closed: false }],
    fixtures: [[{ id: 'f', h: 0, a: 1, col: 1, ff: 'h' }]],
    lineups: {}, submitted: new Set(), results: {},
  };
  ok('forfeit score: 6-board playoff default = 29', R.matchScore(P6, 0, 0).a === 29 && R.matchScore(P6, 0, 0).h === 0);
  const P10 = { ...P6, season: { ...P6.season, bp: R.defaultPlayoffPoints(10), pbp: R.defaultPlayoffPoints(10), teamSize: 10 } };
  ok('forfeit score: 10-board playoff default = 78', R.matchScore(P10, 0, 0).a === 78);
  // League defaults and league colours stay unchanged!
  ok('league defaults unchanged: 6 boards = 6..3.5 (sum 28.5), 10 boards = 10..5.5 (sum 77.5)',
    R.defaultLeaguePoints(6).join() === '6,5.5,5,4.5,4,3.5' && sum(R.defaultLeaguePoints(6)) === 28.5
    && R.defaultLeaguePoints(10).join() === '10,9.5,9,8.5,8,7.5,7,6.5,6,5.5' && sum(R.defaultLeaguePoints(10)) === 77.5);
  ok('league colours unchanged for 4, 6, 8, 10 boards',
    [0, 1, 2, 3].map(b => R.homeWhite({ col: 1 }, b)).join() === 'true,false,false,true'
    && [0, 1, 2, 3, 4, 5].map(b => R.homeWhite({ col: 1 }, b)).join() === 'true,false,false,true,false,true'
    && [0, 1, 2, 3, 4, 5, 6, 7].map(b => R.homeWhite({ col: 1 }, b)).join() === 'true,false,false,true,false,true,false,true'
    && [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(b => R.homeWhite({ col: 1 }, b)).join() === 'true,false,false,true,false,true,false,true,false,true');
}

// ---------------------------------------------------------------- 3. buildBoard (Edge Function) & bot buildPairings
{
  const p8 = R.defaultPlayoffPoints(8); // White set {1, 2, 7, 8} = [0, 1, 6, 7]
  const people = [...Array(8).keys()].flatMap(b => [{ id: 'h' + b, name: 'H' + b, lichess: 'uh' + b }, { id: 'a' + b, name: 'A' + b, lichess: 'ua' + b }]);
  const lineups = [{ fixture_id: 'f1', team_id: 'th', boards: [...Array(8).keys()].map(b => 'h' + b) },
    { fixture_id: 'f1', team_id: 'ta', boards: [...Array(8).keys()].map(b => 'a' + b) }];
  const season = { time_control: '10+5', team_size: 8, league_boards: 6, playoff_board_points: p8 };
  const round = { round: 100, day1: '2026-12-20', day2: '2026-12-21' };
  const poFix = { id: 'f1', round: 100, colour: 1, home_team: 'th', away_team: 'ta' };
  const lgFix = { id: 'f1', round: 0, colour: 1, home_team: 'th', away_team: 'ta' };
  const poHw = [...Array(8).keys()].map(b => buildBoard({ fixture: poFix, season, round, lineups, people }, b).homeIsWhite);
  ok('report-core buildBoard: 8-board playoff uses balanced colours (1,2,7,8)', poHw.join() === 'true,true,false,false,false,false,true,true', poHw.join());
  const lgHw = [...Array(6).keys()].map(b => buildBoard({ fixture: lgFix, season, round: { ...round, round: 0 }, lineups, people }, b).homeIsWhite);
  ok('report-core buildBoard: 6-board league keeps league colours (1,4,6)', lgHw.join() === 'true,false,false,true,false,true', lgHw.join());
  const botPo = buildPairings({ fixtures: [poFix], teams: [{ id: 'th', name: 'H' }, { id: 'ta', name: 'A' }], lineups, people, contacts: [], season, round });
  ok('bot buildPairings: 8-board playoff uses balanced colours (1,2,7,8)', botPo.map(p => p.homeWhite).join() === 'true,true,false,false,false,false,true,true');
  const botLg = buildPairings({ fixtures: [lgFix], teams: [{ id: 'th', name: 'H' }, { id: 'ta', name: 'A' }], lineups, people, contacts: [], season, round: { ...round, round: 0 } });
  ok('bot buildPairings: league match keeps league colours', botLg.slice(0, 6).map(p => p.homeWhite).join() === 'true,false,false,true,false,true');
}

// ---------------------------------------------------------------- 4. whiteBoards, Setup form refusal, guide text
{
  globalThis.document ??= { addEventListener() {}, querySelector: () => null };
  const { whiteBoards } = await import('../js/modules/lineups-jokers.js');
  const { poPointsRefuse, poPointsNote } = await import('../js/modules/playoffs.js');
  for (const [sz, exp] of Object.entries(EXPECT_DEFAULTS)) {
    ok(`whiteBoards(defaultPlayoffPoints(${sz})) === "${exp.text}"`, whiteBoards(exp.pts) === exp.text, whiteBoards(exp.pts));
  }
  ok('whiteBoards(6) for league unchanged: "1, 4 and 6"', whiteBoards(6) === '1, 4 and 6');
  ok('whiteBoards(8) for league unchanged: "1, 4, 6 and 8"', whiteBoards(8) === '1, 4, 6 and 8');
  ok('whiteBoards(10) for league unchanged: "1, 4, 6, 8 and 10"', whiteBoards(10) === '1, 4, 6, 8 and 10');

  const mkForm = (vals, extra = {}) => {
    let note = { outerHTML: '' };
    const elements = { ...extra };
    vals.forEach((v, i) => { elements['pbp' + i] = { value: String(v), disabled: false, focus() {} }; });
    return { elements, querySelector: sel => (sel === '[data-pbpnote]' ? note : null), getNote: () => note.outerHTML };
  };
  const badForm = mkForm([6, 5.5, 5, 4.5, 4, 3.5]);
  ok('Setup form: refuses unsplittable points and names closest split (14 vs 14.5)', poPointsRefuse(badForm, 6) === true && /closest is 14 vs 14\.5/.test(badForm.getNote()), badForm.getNote());
  const goodForm = mkForm([6, 5.5, 5, 4.5, 4, 4]);
  ok('Setup form: accepts splittable points and shows White boards', poPointsRefuse(goodForm, 6) === false && /1, 4 and 6/.test(goodForm.getNote()) && /14\.5 pts/.test(goodForm.getNote()), goodForm.getNote());
  const sizeChangeForm = mkForm([6, 5.5, 5, 4.5, 4, 3.5], { team_size: { value: '10' } });
  ok('Setup form: team_size change skips old inputs (resets to new size defaults)', poPointsRefuse(sizeChangeForm, 6) === false);
  ok('poPointsNote: names closest split for unsplittable input', /closest is 16 vs 17/.test(poPointsNote([8, 7, 6, 5, 4, 3])));
  ok('guide text mentions equal White/Black playoff board points and 29 forfeit',
    /White boards equal the board points of its Black boards/.test(guideHtml('captain'))
    && /29/.test(guideHtml('captain'))
    && /no exact White\/Black split is refused/.test(guideHtml('host')));
}

// ---------------------------------------------------------------- 5. demo store
{
  const mem = new Map();
  globalThis.localStorage = { getItem: k => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k) };
  const { demoStore } = await import('../js/data.js');
  const msg = async f => { try { await f(); return null; } catch (e) { return e.message; } };
  const store = demoStore();

  const s6 = await store.createSeason({ name: 'PO6-6', slug: 'po6-6', n_teams: 4, team_size: 6 });
  ok('demo: 6-player default = 6,5.5,5,4.5,4,4', s6.playoff_board_points.join() === '6,5.5,5,4.5,4,4');
  const s10 = await store.createSeason({ name: 'PO6-10', slug: 'po6-10', n_teams: 4, team_size: 10 });
  ok('demo: 10-player default = 10..6,6', s10.playoff_board_points.join() === '10,9.5,9,8.5,8,7.5,7,6.5,6,6');
  const e1 = await msg(() => store.createSeason({ name: 'Bad', slug: 'po6-bad', n_teams: 4, team_size: 6, playoff_board_points: [6, 5.5, 5, 4.5, 4, 3.5] }));
  ok('demo: createSeason refuses unsplittable points with closest split', /No equal White\/Black split: closest is 14 vs 14\.5/.test(e1 || ''), String(e1));
  const e2 = await msg(() => store.updateSeason(s6.id, { playoff_board_points: [8, 7, 6, 5, 4, 3] }));
  ok('demo: updateSeason refuses unsplittable points (16 vs 17)', /No equal White\/Black split: closest is 16 vs 17/.test(e2 || ''), String(e2));
  ok('demo: updateSeason accepts splittable custom points', (await msg(() => store.updateSeason(s6.id, { playoff_board_points: [8, 7, 6, 5, 4, 4] }))) === null);
  await store.updateSeason(s6.id, { team_size: 10 });
  ok('demo: team_size 6 -> 10 resets to splittable 10-player default', (await store.listSeasons()).find(x => x.id === s6.id).playoff_board_points.join() === '10,9.5,9,8.5,8,7.5,7,6.5,6,6');
  await store.updateSeason(s6.id, { team_size: 6 });
  ok('demo: team_size 10 -> 6 resets to splittable 6-player default', (await store.listSeasons()).find(x => x.id === s6.id).playoff_board_points.join() === '6,5.5,5,4.5,4,4');
}

// ---------------------------------------------------------------- 6. SQL (PGlite): schema.sql + migration 024
{
  const db = new PGlite();
  const q = async (sql, p) => (await db.query(sql, p)).rows;
  const err = async (sql, p) => { try { if (p) await db.query(sql, p); else await db.exec(sql); return null; } catch (e) { return e.message; } };
  await db.exec(`
  create role anon nologin; create role authenticated nologin; create role service_role nologin;
  grant usage on schema public to anon, authenticated, service_role;
  alter default privileges in schema public grant select,insert,update,delete on tables to anon, authenticated;
  alter default privileges in schema public grant usage,select on sequences to anon, authenticated;
  create schema auth;
  create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
  grant usage on schema auth to anon, authenticated, service_role;
  grant execute on function auth.jwt() to anon, authenticated, service_role;
  `);
  const schema = fs.readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8');
  const mig024 = fs.readFileSync(new URL('../supabase/migrations/024_playoff_colour_balance.sql', import.meta.url), 'utf8');
  ok('db: schema.sql loads cleanly', await err(schema) === null);
  ok('db: migration 024 is idempotent (runs a second time)', await err(mig024) === null);

  // Verify default_playoff_points() for 4, 6, 8, 10, 12.
  for (const [sz, exp] of Object.entries(EXPECT_DEFAULTS)) {
    const r = (await q('select default_playoff_points($1) p, playoff_points_split_error(default_playoff_points($1)) e', [+sz]))[0];
    ok(`db: default_playoff_points(${sz}) matches JS and splits`, r.p.map(Number).join() === exp.pts.join() && r.e === null);
  }

  // Verify playoff_points_split_error() matches JS on unsplittable inputs.
  for (const [pts, want] of [
    [[6, 5.5, 5, 4.5, 4, 3.5], 'No equal White/Black split: closest is 14 vs 14.5.'],
    [[10, 9.5, 9, 8.5, 8, 7.5, 7, 6.5, 6, 5.5], 'No equal White/Black split: closest is 38.5 vs 39.'],
    [[8, 7, 6, 5, 4, 3], 'No equal White/Black split: closest is 16 vs 17.'],
    [[10, 1, 1, 1, 1, 1], 'No equal White/Black split: closest is 5 vs 10.'],
    [[5, 0, 0, 0, 0, 0], 'No equal White/Black split: closest is 0 vs 5.'],
  ]) {
    const got = (await q('select playoff_points_split_error($1) e', [pts]))[0].e;
    ok(`db: split_error([${pts.join(',')}]) === "${want}"`, got === want, got);
  }

  // INSERT defaults for 6 and 10, and team_size change resets.
  await db.exec("insert into seasons (name, slug) values ('S6','s6')");
  await db.exec("insert into seasons (name, slug, team_size) values ('S10','s10',10)");
  ok('db: new 6-player season defaults to 6,5.5,5,4.5,4,4', (await q("select playoff_board_points p from seasons where slug='s6'"))[0].p.map(Number).join() === '6,5.5,5,4.5,4,4');
  ok('db: new 10-player season defaults to 10..6,6', (await q("select playoff_board_points p from seasons where slug='s10'"))[0].p.map(Number).join() === '10,9.5,9,8.5,8,7.5,7,6.5,6,6');
  await db.exec("update seasons set team_size = 10 where slug = 's6'");
  ok('db: team_size 6 -> 10 resets to 10..6,6', (await q("select playoff_board_points p from seasons where slug='s6'"))[0].p.map(Number).join() === '10,9.5,9,8.5,8,7.5,7,6.5,6,6');
  await db.exec("update seasons set team_size = 6 where slug = 's6'");
  ok('db: team_size 10 -> 6 resets to 6,5.5,5,4.5,4,4', (await q("select playoff_board_points p from seasons where slug='s6'"))[0].p.map(Number).join() === '6,5.5,5,4.5,4,4');

  // INSERT & UPDATE refusal for unsplittable points.
  const insErr = await err("insert into seasons (name, slug, playoff_board_points) values ('Bad','bad','{6,5.5,5,4.5,4,3.5}')");
  ok('db: INSERT unsplittable refused with closest split (14 vs 14.5)', /No equal White\/Black split: closest is 14 vs 14\.5/.test(insErr || ''), String(insErr));
  const updErr = await err("update seasons set playoff_board_points = '{8,7,6,5,4,3}' where slug = 's6'");
  ok('db: UPDATE unsplittable refused with closest split (16 vs 17)', /No equal White\/Black split: closest is 16 vs 17/.test(updErr || ''), String(updErr));
  ok('db: UPDATE splittable custom points accepted', await err("update seasons set playoff_board_points = '{8,7,6,5,4,4}' where slug = 's6'") === null);
}

// ---------------------------------------------------------------- 7. Migration 024 upgrade path on pre-024 rows
{
  const db = new PGlite();
  const q = async (sql, p) => (await db.query(sql, p)).rows;
  await db.exec(`
  create role anon nologin; create role authenticated nologin; create role service_role nologin;
  grant usage on schema public to anon, authenticated, service_role;
  alter default privileges in schema public grant select,insert,update,delete on tables to anon, authenticated;
  alter default privileges in schema public grant usage,select on sequences to anon, authenticated;
  create schema auth;
  create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
  grant usage on schema auth to anon, authenticated, service_role;
  grant execute on function auth.jwt() to anon, authenticated, service_role;
  `);
  // Load schema up to before migration 024, seed pre-024 rows, then apply migration 024.
  const fullSchema = fs.readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8');
  const pre024 = fullSchema.split('-- 024: playoff colour balance')[0];
  const mig024 = fs.readFileSync(new URL('../supabase/migrations/024_playoff_colour_balance.sql', import.meta.url), 'utf8');
  await db.exec(pre024);

  // 1) setup 6-player old default -> MUST migrate to 6..4,4
  await db.exec("insert into seasons (name, slug, status, team_size, playoff_board_points) values ('Setup6','su6','setup',6,'{6,5.5,5,4.5,4,3.5}')");
  // 2) setup 10-player old default -> MUST migrate to 10..6,6
  await db.exec("insert into seasons (name, slug, status, team_size, playoff_board_points) values ('Setup10','su10','setup',10,'{10,9.5,9,8.5,8,7.5,7,6.5,6,5.5}')");
  // 3) active 6-player old default -> MUST NOT be modified by 024, and still allows updating status = 'completed'
  await db.exec("insert into seasons (name, slug, status, team_size, playoff_board_points) values ('Act6','act6','active',6,'{6,5.5,5,4.5,4,3.5}')");
  // 4) setup 6-player with playoff fixture -> MUST NOT be modified by 024
  await db.exec("insert into seasons (name, slug, status, team_size, playoff_board_points) values ('Po6','po6','setup',6,'{6,5.5,5,4.5,4,3.5}')");
  const poId = (await q("select id from seasons where slug='po6'"))[0].id;
  const t1 = (await q('insert into teams (season_id, name) values ($1,$2) returning id', [poId, 'T1']))[0].id;
  const t2 = (await q('insert into teams (season_id, name) values ($1,$2) returning id', [poId, 'T2']))[0].id;
  await db.query('insert into fixtures (season_id, round, slot, home_team, away_team) values ($1,100,0,$2,$3)', [poId, t1, t2]);

  await db.exec(mig024);
  const bySlug = async slug => (await q('select playoff_board_points p from seasons where slug=$1', [slug]))[0].p.map(Number).join();
  ok('upgrade 024: setup 6-player old default updated to 6,5.5,5,4.5,4,4', await bySlug('su6') === '6,5.5,5,4.5,4,4');
  ok('upgrade 024: setup 10-player old default updated to 10..6,6', await bySlug('su10') === '10,9.5,9,8.5,8,7.5,7,6.5,6,6');
  ok('upgrade 024: active 6-player old default left untouched', await bySlug('act6') === '6,5.5,5,4.5,4,3.5');
  ok('upgrade 024: setup season with existing playoff match left untouched', await bySlug('po6') === '6,5.5,5,4.5,4,3.5');
  // Existing active season with legacy unsplittable points can still be completed without changing playoff_board_points.
  await db.exec("insert into hosts (email, permanent) values ('org@x.com', true)");
  await db.exec("set role authenticated");
  await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ email: 'org@x.com' })]);
  let compErr = null;
  try { await db.exec("update seasons set status = 'completed' where slug = 'act6'"); } catch (e) { compErr = e.message; }
  ok('upgrade 024: legacy active season can still be completed', compErr === null, String(compErr));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
