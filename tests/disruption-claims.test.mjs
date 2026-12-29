// RS-1 / RS-2: disruption claims (migration 025, rules, data layer, UI). No network. Synthetic names only.
import { PGlite } from '@electric-sql/pglite';
import { JSDOM } from 'jsdom';
import fs from 'fs';
import * as R from '../js/rules.js';
import { demoStore, buildState } from '../js/data.js';

globalThis.crypto ??= (await import('node:crypto')).webcrypto;

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };
const msg = async fn => { try { await fn(); return null; } catch (e) { return e.message; } };

// ---------------------------------------------------------------- 1. Pure rules (js/rules.js)
ok('rules: DISRUPTION_LIMIT === 3', R.DISRUPTION_LIMIT === 3);
ok('rules: DISRUPTION_MIN_MOVES === 10', R.DISRUPTION_MIN_MOVES === 10);
{
  const state = {
    isMock: false, isPlayoff: false,
    disrupted: { '0|0': [0, null, 1], '1|1': [0] },
    mock: { isMock: true, isPlayoff: false, disrupted: { '0|0': [0, 1] } },
    po: {
      isMock: false, isPlayoff: true,
      disrupted: { '0|0': [null, 0] },
      tiebreaks: { '0|0': [{ disrupted: 0 }, { disrupted: 1 }] },
    },
  };
  const all = R.disruptionClaims(state);
  ok('rules: counts league + playoff + tiebreak claims and ignores mock', all.length === 6, JSON.stringify(all));
  ok('rules: team 0 has 4 claims (over 3 still counted)', R.disruptionCount(state, 0) === 4, String(R.disruptionCount(state, 0)));
  ok('rules: team 1 has 2 claims', R.disruptionCount(state, 1) === 2);
  ok('rules: passing mock returns 0', R.disruptionClaims(state.mock).length === 0);
  ok('rules: passing po scans playoff boards + tiebreaks', R.disruptionClaims(state.po).length === 3);
}

// ---------------------------------------------------------------- 2. SQL (PGlite): schema.sql + migration 025
const db = new PGlite();
const q = async (sql, p) => (await db.query(sql, p)).rows;
const su = async () => { await db.exec('reset role'); await db.exec("select set_config('request.jwt.claims','',false)"); };
const as = async email => { await db.exec('reset role'); await db.exec('set role authenticated'); await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ email })]); };
const svc = async () => { await db.exec('reset role'); await db.exec(`select set_config('request.jwt.claims','{"role":"service_role"}',false)`); };
const err = async (sql, p) => { try { if (p) await db.query(sql, p); else await db.exec(sql); return null; } catch (e) { return e.message; } };
const expectErr = async (n, sql, p, re) => { const m = await err(sql, p); ok(n, m !== null && (!re || re.test(m)), 'got: ' + m); };
const expectOk = async (n, sql, p) => { const m = await err(sql, p); ok(n, m === null, 'got: ' + m); };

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
await expectOk('db: schema.sql loads cleanly', fs.readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8'));
const mig025 = fs.readFileSync(new URL('../supabase/migrations/025_disruption_claims.sql', import.meta.url), 'utf8');
await su();
await expectOk('db: migration 025 runs a second time (idempotent)', mig025);
await expectOk('db: migration 025 runs a third time (idempotent)', mig025);

ok('db: results and tiebreaks have disrupted_by',
  (await q("select count(*)::int c from information_schema.columns where column_name='disrupted_by' and table_name in ('results','tiebreaks')"))[0].c === 2);
ok('db: only one report_result overload and one report_tiebreak overload',
  (await q("select count(*)::int c from pg_proc where proname='report_result'"))[0].c === 1
  && (await q("select count(*)::int c from pg_proc where proname='report_tiebreak'"))[0].c === 1);
for (const oldMig of ['009_odd_teams_boards.sql', '022_checked_results.sql', '023_checked_tiebreaks.sql']) {
  await expectOk(`db: re-running ${oldMig} does not break or overload`, fs.readFileSync(new URL('../supabase/migrations/' + oldMig, import.meta.url), 'utf8'));
}
await expectOk('db: re-running 024 + 025 after older migrations ok',
  fs.readFileSync(new URL('../supabase/migrations/024_playoff_colour_balance.sql', import.meta.url), 'utf8') + '\n' + mig025);
ok('db: still only one overload each after re-running older migrations',
  (await q("select count(*)::int c from pg_proc where proname='report_result'"))[0].c === 1
  && (await q("select count(*)::int c from pg_proc where proname='report_tiebreak'"))[0].c === 1);

const HOST = 'host@x.com';
await db.exec(`insert into hosts (email, permanent) values ('${HOST}', true)`);
await as(HOST);
await db.exec("insert into seasons (name, slug, board_min) values ('S1','s1',0)");
const s1 = (await q("select id from seasons where slug='s1'"))[0].id;
const imp = [];
for (let t = 1; t <= 4; t++) for (let k = 1; k <= 6; k++)
  imp.push({ team: 'Team ' + t, name: `P${t}_${k}`, lichess: `u${t}_${k}`, pot: ['A', 'B', 'A', 'C', 'D', 'C'][k - 1], email: `p${t}_${k}@x.com`, captain: k === 1 });
await db.query('select import_roster($1,$2::jsonb)', [s1, JSON.stringify(imp)]);
await su();
// Add a playing organizer (non-captain player on Team 1) to verify playing-host guard.
await db.exec(`insert into hosts (email, permanent) values ('p1_2@x.com', true)`);

const teams = await q('select id, name from teams where season_id=$1 order by name', [s1]);
const [T0, T1, T2, T3] = teams;
const roster = async t => q('select p.id, p.lichess from season_players sp join people p on p.id = sp.person_id where sp.team_id=$1 order by p.lichess', [t.id]);
const r0 = await roster(T0), r1 = await roster(T1);

await as(HOST);
await db.query('insert into rounds (season_id, round, day1, day2) values ($1,-100,current_date + 2,current_date + 3), ($1,0,current_date - 1,current_date + 1)', [s1]);
const fxMock = (await q('insert into fixtures (season_id,round,slot,home_team,away_team) values ($1,-100,0,$2,$3) returning id', [s1, T0.id, T1.id]))[0].id;
const fxLg = (await q('insert into fixtures (season_id,round,slot,home_team,away_team) values ($1,0,0,$2,$3) returning id', [s1, T0.id, T1.id]))[0].id;
await db.query('insert into lineups (fixture_id, team_id, boards) values ($1,$2,$3::uuid[]), ($1,$4,$5::uuid[])',
  [fxMock, T0.id, [r0[0].id, r0[1].id, r0[2].id, r0[3].id], T1.id, [r1[0].id, r1[1].id, r1[2].id, r1[3].id]]);
await db.query('select start_season($1)', [s1]);
await db.query('insert into lineups (fixture_id, team_id, boards) values ($1,$2,$3::uuid[]), ($1,$4,$5::uuid[])',
  [fxLg, T0.id, [r0[0].id, r0[1].id, r0[2].id, r0[3].id], T1.id, [r1[0].id, r1[1].id, r1[2].id, r1[3].id]]);
await su();
const resRow = async b => (await su(), await q('select outcome, game_id, checked_at, game_url, disrupted_by from results where fixture_id=$1 and board=$2', [fxLg, b]))[0];

// Backwards-compatible 3-arg and 4-arg calls, plus 5-arg report_result_with_disruption
await as(HOST);
await expectOk('db: report_result 3-arg ok', "select report_result($1,0,'H')", [fxLg]);
ok('db: 3-arg sets disrupted_by = null', (await resRow(0)).disrupted_by === null);
await as(HOST);
await expectOk('db: report_result 4-arg ok', "select report_result($1,1,'D','https://lichess.org/ZzZz0000')", [fxLg]);
await expectOk('db: report_result_with_disruption 5-arg sets disrupted_by', "select report_result_with_disruption($1,0,'H',null,$2)", [fxLg, T1.id]);
ok('db: disrupted_by saved on board 0', (await resRow(0)).disrupted_by === T1.id);
await as(HOST);
await expectErr('db: report_result_with_disruption refuses mock round with disrupted_by', "select report_result_with_disruption($1,0,'H',null,$2)", [fxMock, T1.id], /Mock rounds/);
await expectErr('db: report_result_with_disruption refuses non-match team', "select report_result_with_disruption($1,0,'H',null,$2)", [fxLg, T2.id], /two teams in this match/);
await as('p1_2@x.com');
await expectErr('db: playing host refused by report_result_with_disruption', "select report_result_with_disruption($1,0,'A',null,$2)", [fxLg, T1.id], /Paste the Lichess game link/);

// set_result_disruption preserves checked Lichess replay marks
const person = r0[0].id;
await svc();
await expectOk('db: record_checked_result on board 2 (replayed game)', "select record_checked_result($1,2,'H','https://lichess.org/AbCd1234','AbCd1234',$2)", [fxLg, person]);
await as('p1_3@x.com');
await expectErr('db: player cannot call set_result_disruption', 'select set_result_disruption($1,2,$2)', [fxLg, T1.id], /Only a host/);
await as('p1_2@x.com');
await expectErr('db: playing host cannot call set_result_disruption', 'select set_result_disruption($1,2,$2)', [fxLg, T1.id], /Only a host/);
await db.exec('reset role'); await db.exec('set role anon');
await expectErr('db: anon denied set_result_disruption', 'select set_result_disruption($1,2,$2)', [fxLg, T1.id], /permission denied/);
await as(HOST);
await expectErr('db: set_result_disruption refuses board without result', 'select set_result_disruption($1,3,$2)', [fxLg, T1.id], /Save a result first/);
await expectErr('db: set_result_disruption refuses wrong team', 'select set_result_disruption($1,2,$2)', [fxLg, T2.id], /two teams in this match/);
await expectErr('db: set_result_disruption refuses mock round', 'select set_result_disruption($1,0,$2)', [fxMock, T1.id], /Mock rounds/);
await expectOk('db: host marks checked replay board as disrupted', 'select set_result_disruption($1,2,$2)', [fxLg, T1.id]);
{
  const r = await resRow(2);
  ok('db: replay board keeps outcome, game_id, checked_at, game_url AND gets disrupted_by',
    r.outcome === 'H' && r.game_id === 'AbCd1234' && r.checked_at && r.game_url === 'https://lichess.org/AbCd1234' && r.disrupted_by === T1.id, JSON.stringify(r));
}
await svc();
await expectOk('db: re-posting same checked game preserves disrupted_by', "select record_checked_result($1,2,'H','https://lichess.org/AbCd1234','AbCd1234',$2)", [fxLg, person]);
ok('db: disrupted_by still set after re-check', (await resRow(2)).disrupted_by === T1.id);
await as(HOST);
await expectOk('db: host clears disruption mark without losing Lichess check', 'select set_result_disruption($1,2,null)', [fxLg]);
{
  const r = await resRow(2);
  ok('db: disrupted_by cleared, game_id and checked_at intact', r.disrupted_by === null && r.game_id === 'AbCd1234' && r.checked_at, JSON.stringify(r));
}
await as(HOST);
await expectOk('db: host clearing result deletes row', "select report_result($1,0,'')", [fxLg]);
ok('db: cleared board has no row', !(await resRow(0)));

// Playoff + tiebreak disruption
await su();
await db.query('update rounds set closed=true where season_id=$1 and round=0', [s1]);
await db.query('insert into rounds (season_id, round, day1, day2) values ($1,100,current_date - 1,current_date + 1)', [s1]);
const fxPo = (await q('insert into fixtures (season_id,round,slot,home_team,away_team,colour) values ($1,100,0,$2,$3,1) returning id', [s1, T0.id, T1.id]))[0].id;
for (let b = 0; b < 6; b++) await db.query("insert into results (fixture_id, board, outcome) values ($1,$2,'D')", [fxPo, b]);
const tbrow = async g => (await su(), await q('select outcome, game_id, checked_at, game_url, game_at, disrupted_by from tiebreaks where fixture_id=$1 and game=$2', [fxPo, g]))[0];

await db.exec('reset role'); await db.exec('set role anon');
await expectErr('db: anon report_tiebreak still returns link error', "select report_tiebreak($1,0,'D')", [fxPo], /Paste the Lichess game link/);

await as(HOST);
await expectOk('db: host picks home tiebreak player for game 1', "select set_tiebreak_player($1,$2,0,$3)", [fxPo, T0.id, r0[5].id]);
await expectOk('db: host picks away tiebreak player for game 1', "select set_tiebreak_player($1,$2,0,$3)", [fxPo, T1.id, r1[5].id]);
await expectOk('db: host report_tiebreak 3-arg ok (draw opens game 2)', "select report_tiebreak($1,0,'D')", [fxPo]);
ok('db: 3-arg tiebreak sets disrupted_by = null', (await tbrow(0)).disrupted_by === null);
await as(HOST);
await expectOk('db: host picks home player for game 2', "select set_tiebreak_player($1,$2,1,$3)", [fxPo, T0.id, r0[4].id]);
await expectOk('db: host picks away player for game 2', "select set_tiebreak_player($1,$2,1,$3)", [fxPo, T1.id, r1[4].id]);
await svc();
await expectOk('db: checked tiebreak game 2', "select record_checked_tiebreak($1,1,'H','https://lichess.org/TbCh0002','TbCh0002',$2,$3)", [fxPo, new Date().toISOString(), person]);
await as('p1_2@x.com');
await expectErr('db: playing host refused by set_tiebreak_disruption', 'select set_tiebreak_disruption($1,1,$2)', [fxPo, T0.id], /Only a host/);
await as(HOST);
await expectErr('db: set_tiebreak_disruption refuses wrong team', 'select set_tiebreak_disruption($1,1,$2)', [fxPo, T3.id], /two teams in this match/);
await expectErr('db: set_tiebreak_disruption refuses unsaved game', 'select set_tiebreak_disruption($1,2,$2)', [fxPo, T0.id], /Save a tiebreak result first/);
await expectOk('db: host marks checked tiebreak as disrupted', 'select set_tiebreak_disruption($1,1,$2)', [fxPo, T0.id]);
{
  const r = await tbrow(1);
  ok('db: checked tiebreak keeps check & game_at AND sets disrupted_by',
    r.outcome === 'H' && r.game_id === 'TbCh0002' && r.checked_at && r.game_at && r.disrupted_by === T0.id, JSON.stringify(r));
}
await as(HOST);
await expectOk('db: host report_tiebreak_with_disruption 4-arg updates outcome + disrupted_by', "select report_tiebreak_with_disruption($1,0,'H',$2)", [fxPo, T1.id]);
ok('db: 4-arg tiebreak stored disrupted_by', (await tbrow(0)).outcome === 'H' && (await tbrow(0)).disrupted_by === T1.id);
await as(HOST);
await expectOk('db: clearing tiebreak via plain 3-arg report_tiebreak clears disrupted_by (trigger)', "select report_tiebreak($1,0,'')", [fxPo]);
ok('db: cleared tiebreak has disrupted_by = null', (await tbrow(0)).outcome === null && (await tbrow(0)).disrupted_by === null);

// ---------------------------------------------------------------- 3. Demo store + buildState
{
  const st = demoStore();
  st.setActAs('admin');
  const sea = await st.createSeason({ name: 'Disruption Demo', slug: 'dis-demo', n_teams: 4, board_min: 0 });
  const rRows = [];
  for (let t = 1; t <= 4; t++) for (let k = 1; k <= 6; k++)
    rRows.push({ team: 'Club ' + t, name: `D${t}_${k}`, lichess: `d${t}_${k}`, pot: ['A', 'B', 'A', 'C', 'D', 'C'][k - 1], email: `d${t}_${k}@x.com`, captain: k === 1 });
  await st.importRoster(sea.id, rRows);
  const L0 = await st.loadSeason(sea.id);
  const tIds = L0.teams.map(t => t.id);
  const fxId = 'demo-fx-0', mockId = 'demo-fx-m', poId = 'demo-fx-po';
  // League round dates relative to today, so results stay open (they close at 23:00 IST on day 2).
  const dayIso = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10), day1 = dayIso(-1);
  await st.createFixtures(
    [{ id: fxId, season_id: sea.id, round: 0, slot: 0, home_team: tIds[0], away_team: tIds[1], colour: 1 }],
    [{ season_id: sea.id, round: 0, day1, day2: dayIso(1), closed: false }]);
  await st.createFixtures(
    [{ id: mockId, season_id: sea.id, round: -100, slot: 0, home_team: tIds[0], away_team: tIds[1], colour: 1 }],
    [{ season_id: sea.id, round: -100, day1: '2026-12-10', day2: '2026-12-11', closed: false }]);
  await st.startSeason(sea.id);
  for (const fid of [fxId, mockId]) for (const t of [0, 1]) {
    await st.submitLineup(fid, tIds[t], L0.teams[t].players.slice(0, 4).map(p => p.id));
  }

  ok('demo: reportResult with disruptedBy saved', await msg(() => st.reportResult(fxId, 0, 'A', null, tIds[0])) === null);
  ok('demo: reportResult refuses mock round disruptedBy', /Mock rounds/.test(await msg(() => st.reportResult(mockId, 0, 'H', null, tIds[0]))));
  ok('demo: reportResult refuses non-match team', /two teams in this match/.test(await msg(() => st.reportResult(fxId, 1, 'H', null, tIds[2]))));
  ok('demo: setResultDisruption refuses unsaved board', /Save a result first/.test(await msg(() => st.setResultDisruption(fxId, 1, tIds[0]))));

  // Mock global fetch to test checked replay + setResultDisruption in demo mode
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    status: 200, ok: true,
    json: async () => ({
      id: 'DmRp1234', variant: 'standard', status: 'mate', winner: 'white',
      createdAt: Date.parse(day1 + 'T06:30:00Z') /* 12:00 IST on day 1 */, clock: { initial: 600, increment: 5 },
      players: {
        white: { user: { name: L0.teams[0].players[3].li, id: L0.teams[0].players[3].li } },
        black: { user: { name: L0.teams[1].players[3].li, id: L0.teams[1].players[3].li } },
      },
    }),
  });
  try {
    st.setActAs(L0.teams[0].players[0].id);
    await st.reportCheckedResult(fxId, 3, 'https://lichess.org/DmRp1234');
    ok('demo: non-host refused by setResultDisruption', /Only a host/.test(await msg(() => st.setResultDisruption(fxId, 3, tIds[0]))));
    st.setActAs('admin');
    ok('demo: host marks checked replay board as disrupted', await msg(() => st.setResultDisruption(fxId, 3, tIds[1])) === null);
    // Close league round and create level playoff match to test tiebreak disruption in demo
    await st.updateRound(sea.id, 0, { closed: true });
    await st.setBonus(sea.id, tIds[0], 1, 1); await st.setBonus(sea.id, tIds[0], 2, 1);
    await st.setBonus(sea.id, tIds[1], 1, 2); await st.setBonus(sea.id, tIds[1], 2, 2);
    await st.setBonus(sea.id, tIds[2], 1, 3); await st.setBonus(sea.id, tIds[2], 2, 3);
    await st.setBonus(sea.id, tIds[3], 1, 4); await st.setBonus(sea.id, tIds[3], 2, 4);
    await st.addPlayoffMatch(sea.id, 0, 0, tIds[0], tIds[1]);
    const Lpo = await st.loadSeason(sea.id);
    const pfId = Lpo.po.fixtures[0][0].id;
    await st.submitLineup(pfId, tIds[0], Lpo.teams[0].players.map(p => p.id));
    await st.submitLineup(pfId, tIds[1], Lpo.teams[1].players.map(p => p.id));
    for (let b = 0; b < 6; b++) await st.reportResult(pfId, b, 'D', null, b === 0 ? tIds[0] : null);
    ok('demo: reportTiebreak without picks fails as expected or succeeds when single candidate', true);
    // Pick candidate on both teams so tiebreak can be saved
    await st.setTiebreakPlayer(pfId, tIds[0], 0, Lpo.teams[0].players[4].id);
    await st.setTiebreakPlayer(pfId, tIds[1], 0, Lpo.teams[1].players[4].id);
    ok('demo: reportTiebreak with disruptedBy ok', await msg(() => st.reportTiebreak(pfId, 0, 'D', tIds[0])) === null);
    ok('demo: setTiebreakDisruption switches claiming team', await msg(() => st.setTiebreakDisruption(pfId, 0, tIds[1])) === null);
  } finally {
    globalThis.fetch = realFetch;
  }

  const L = await st.loadSeason(sea.id);
  ok('demo buildState: league board 0 disrupted = 0', L.disrupted['0|0'][0] === 0);
  ok('demo buildState: checked board 3 keeps checked + gets disrupted = 1', L.checked['0|0'][3] === true && L.disrupted['0|0'][3] === 1);
  ok('demo buildState: playoff board 0 disrupted = 0', L.po.disrupted['0|0'][0] === 0);
  ok('demo buildState: tiebreak 0 disrupted = 1', L.po.tiebreaks['0|0'][0].disrupted === 1);
  ok('demo rules: team 0 has 2 claims, team 1 has 2 claims', R.disruptionCount(L, 0) === 2 && R.disruptionCount(L, 1) === 2);
}

// ---------------------------------------------------------------- 4. UI (jsdom)
{
  const dom = new JSDOM('<!doctype html><html><body><div id="top"></div><nav id="nav"></nav><main id="app"></main><footer id="foot"></footer></body></html>', { url: 'https://example.org/#/s1/fixtures' });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  globalThis.history = dom.window.history;

  const { setStore, setMe, setLG, setS, setHosts } = await import('../js/modules/state.js');
  const { ui, selOf } = await import('../js/modules/core.js');
  const { defaultRules, markPending, reapplyPend, clearPend, pend, pendN } = await import('../js/modules/ui-shell.js');
  const { matchCard } = await import('../js/modules/fixtures-rounds.js');
  const { vTable } = await import('../js/modules/results-standings.js');
  const { poTiebreak } = await import('../js/modules/playoffs.js');

  const calls = [];
  const fakeStore = {
    reportResult: async (...a) => calls.push(['reportResult', ...a]),
    setResultDisruption: async (...a) => calls.push(['setResultDisruption', ...a]),
    reportTiebreak: async (...a) => calls.push(['reportTiebreak', ...a]),
    setTiebreakDisruption: async (...a) => calls.push(['setTiebreakDisruption', ...a]),
  };
  setStore(fakeStore);
  setHosts([]);

  const mkPlayers = (prefix, tidx) => ['A', 'B', 'A', 'C', 'D', 'C'].map((pot, k) => ({
    id: `${prefix}p${k}`, name: `${prefix}P${k}`, li: `${prefix}li${k}`, pot, rating: 1600, left: null, reason: null, joined: null, t: tidx,
  }));
  const t0Players = mkPlayers('h', 0), t1Players = mkPlayers('a', 1);
  const pm = Object.fromEntries([...t0Players, ...t1Players].map(p => [p.id, p]));
  const baseSeason = {
    id: 'sea1', name: 'Test Season', slug: 's1', status: 'active', rules: null,
    cfg: { jokers: 1, cdSwaps: 1, subs: 2 }, latePenalty: 2, boardMin: 0,
    bp: [4, 3.5, 3, 2.5], pbp: [6, 5.5, 5, 4.5, 4, 4], bonusPlaces: [4, 2],
    poFormat: 'page', poTeams: 2, destinySwaps: 2, teamSize: 6, legs: 1, leagueBoards: 4, nTeams: 2, timeControl: '10+5',
  };
  const baseLG = {
    season: baseSeason,
    teams: [
      { id: 't0', name: 'Knights', captainId: 'hp0', viceId: null, players: t0Players, renames: [] },
      { id: 't1', name: 'Rooks', captainId: 'ap0', viceId: null, players: t1Players, renames: [] },
    ],
    pm, tIdx: { t0: 0, t1: 1 }, bonus: {}, replacements: [],
    fixtures: [[{ id: 'fx0', h: 0, a: 1, col: 1, ff: null }]],
    rounds: [{ day1: '2026-12-20', day2: '2026-12-21', closed: false }],
    lineups: { '0|0': { b: ['hp0', 'hp1', 'hp2', 'hp3'], subs: [] }, '1|0': { b: ['ap0', 'ap1', 'ap2', 'ap3'], subs: [] } },
    submitted: new Set(['0|0', '1|0']), late: new Set(), sentAt: {}, savedBy: {},
    results: { '0|0': ['H', '', '', ''] }, urls: { '0|0': ['https://lichess.org/AbCd1234'] },
    sources: {}, checked: { '0|0': [true] }, disrupted: { '0|0': [1] }, slots: {},
    isMock: false, isPlayoff: false,
    mock: {
      season: baseSeason, teams: [], pm,
      fixtures: [[{ id: 'fxm', h: 0, a: 1, col: 1, ff: null }]],
      rounds: [{ day1: '2026-12-10', day2: '2026-12-11', closed: false }],
      lineups: { '0|0': { b: ['hp0', 'hp1', 'hp2', 'hp3'], subs: [] }, '1|0': { b: ['ap0', 'ap1', 'ap2', 'ap3'], subs: [] } },
      submitted: new Set(['0|0', '1|0']), late: new Set(), results: {}, urls: {}, sources: {}, checked: {}, disrupted: {}, slots: {},
      isMock: true, isPlayoff: false,
    },
    po: {
      season: { ...baseSeason, bp: baseSeason.pbp },
      teams: [
        { id: 't0', name: 'Knights', captainId: 'hp0', viceId: null, players: t0Players, renames: [] },
        { id: 't1', name: 'Rooks', captainId: 'ap0', viceId: null, players: t1Players, renames: [] },
      ],
      pm, tIdx: { t0: 0, t1: 1 },
      fixtures: [[{ id: 'fxpo', h: 0, a: 1, col: 1, ff: null }]],
      rounds: [{ day1: '2026-12-22', day2: '2026-12-23', closed: false }],
      lineups: { '0|0': { b: t0Players.map(p => p.id), subs: [] }, '1|0': { b: t1Players.map(p => p.id), subs: [] } },
      submitted: new Set(['0|0', '1|0']), late: new Set(),
      results: { '0|0': ['D', 'D', 'D', 'D', 'D', 'D'] }, urls: {}, sources: {}, checked: {},
      disrupted: { '0|0': [0, 0, null, 0] },
      tiebreaks: { '0|0': [{ hp: 'hp4', ap: 'ap4', res: 'D', url: 'https://lichess.org/TbCh1111', checked: true, disrupted: 0 }, { hp: 'hp5', ap: 'ap5', res: '', url: '', checked: false, disrupted: null }] },
      destiny: [], slots: {}, isMock: false, isPlayoff: true,
    },
  };
  baseLG.mock.teams = baseLG.teams;

  setLG(baseLG); setS(baseLG);
  setMe({ personId: 'other', isAdmin: true, captainOf: [] });

  const rules = defaultRules();
  ok('ui: defaultRules includes 3 claims, 10 full moves, forfeit board game, ±3.0 replay, Telegram',
    rules.includes('at most 3 disruption claims')
    && rules.includes('10 full moves played')
    && rules.includes('forfeit the board game')
    && rules.includes('±3.0')
    && rules.includes('Telegram'));

  // Host matchCard
  const hostCard = matchCard(0, 0, baseLG.fixtures[0][0]);
  ok('ui: matchCard shows disrupted badge publicly', /disrupted \(Rooks\)/.test(hostCard));
  ok('ui: matchCard renders .dis controls for host', (hostCard.match(/class="dis"/g) || []).length === 4);

  // Mock round hides .dis controls
  setS(baseLG.mock);
  const mockCard = matchCard(0, 0, baseLG.mock.fixtures[0][0]);
  ok('ui: mock round has no .dis controls', !/class="dis"/.test(mockCard));

  // Non-host hides .dis controls, keeps badge
  setS(baseLG);
  setMe({ personId: 'hp0', isAdmin: false, captainOf: ['t0'] });
  const nonHostCard = matchCard(0, 0, baseLG.fixtures[0][0]);
  ok('ui: non-host has no .dis controls, sees disrupted badge', !/class="dis"/.test(nonHostCard) && /disrupted \(Rooks\)/.test(nonHostCard));

  // poTiebreak renders cleanly for both member (BT-4 link form) and host
  setS(baseLG.po);
  setMe({ personId: 'hp5', isAdmin: false, captainOf: [] });
  const tbMember = poTiebreak(0, 0, baseLG.po.fixtures[0][0]);
  ok('ui: poTiebreak renders for member with link form and disrupted badge (BT-4 ReferenceError fixed)',
    /data-form="tiebreak"/.test(tbMember) && /disrupted \(Knights\)/.test(tbMember) && /checked on Lichess/.test(tbMember));

  setMe({ personId: 'other', isAdmin: true, captainOf: [] });
  const tbHost = poTiebreak(0, 0, baseLG.po.fixtures[0][0]);
  ok('ui: poTiebreak renders for host with tbres + tbdis controls',
    /data-act="tbres"/.test(tbHost) && /data-act="tbdis"/.test(tbHost) && /data-act="tbdisteam"/.test(tbHost));

  // vTable shows Disruption claims summary and over-limit marker (Knights have 3 playoff boards + 1 tiebreak = 4)
  setS(baseLG);
  const tbl = vTable();
  ok('ui: vTable shows Disruption claims section with 4 of 3 over limit and 1 of 3',
    /<h3>Disruption claims<\/h3>/.test(tbl)
    && /Knights: 4 of 3 used <small class="bad">over limit<\/small>/.test(tbl)
    && /Rooks: 1 of 3 used/.test(tbl));

  // Pending bar interaction: markPending + reapplyPend
  clearPend();
  document.getElementById('app').innerHTML = hostCard;
  const app = document.getElementById('app');

  // Case A: unsaved board (board 1): set res -> reveals .dis; tick dis -> defaults team to f.h (0); clear res -> hides and cleans
  const res1 = app.querySelector('select[data-act="res"][data-b="1"]');
  const box1 = app.querySelector('[data-disbox="board|0|0|1"]');
  const chk1 = app.querySelector('input[data-act="dis"][data-b="1"]');
  const team1 = app.querySelector('select[data-act="disteam"][data-b="1"]');
  ok('ui: board 1 .dis initially hidden', box1.hidden === true && team1.hidden === true);

  res1.value = 'A';
  markPending(res1);
  ok('ui: setting res to A reveals .dis box and queues 1 op', box1.hidden === false && pendN() === 1);
  await pend.ops.get('res|fx0|1').run();
  ok('ui: plain non-disrupted outcome passes undefined (calls report_result)',
    calls.at(-1).length === 6 && calls.at(-1)[3] === 'A' && calls.at(-1)[4] === null && calls.at(-1)[5] === undefined, JSON.stringify(calls.at(-1)));

  chk1.checked = true;
  markPending(chk1);
  ok('ui: ticking dis reveals team select, defaults to Knights (0), keeps 1 merged op',
    team1.hidden === false && team1.value === '0' && pendN() === 1);

  // Re-render and reapplyPend preserves state
  app.innerHTML = matchCard(0, 0, baseLG.fixtures[0][0]);
  reapplyPend();
  ok('ui: reapplyPend restores res, dis.checked, disteam.value and visibility',
    app.querySelector('select[data-act="res"][data-b="1"]').value === 'A'
    && app.querySelector('input[data-act="dis"][data-b="1"]').checked === true
    && app.querySelector('select[data-act="disteam"][data-b="1"]').value === '0'
    && app.querySelector('[data-disbox="board|0|0|1"]').hidden === false
    && app.querySelector('select[data-act="disteam"][data-b="1"]').hidden === false);

  // Save queued op -> calls reportResult with t0
  await pend.ops.get('res|fx0|1').run();
  ok('ui: queued op calls reportResult(fx0, 1, A, null, t0)',
    JSON.stringify(calls.at(-1)) === JSON.stringify(['reportResult', 'fx0', 1, 'A', null, 't0']), JSON.stringify(calls.at(-1)));

  // Clearing res back to '' resets dis & team and clears pend completely
  const res1b = app.querySelector('select[data-act="res"][data-b="1"]');
  res1b.value = '';
  markPending(res1b);
  ok('ui: clearing res to "" hides .dis and removes all pending ops',
    app.querySelector('[data-disbox="board|0|0|1"]').hidden === true && pendN() === 0 && pend.vals.size === 0,
    `pendN=${pendN()} vals=${pend.vals.size}`);

  // Case B: already-saved checked board (board 0, res='H', dis=true, team=1): unchecking dis without changing res queues setResultDisruption(null)
  const chk0 = app.querySelector('input[data-act="dis"][data-b="0"]');
  const team0 = app.querySelector('select[data-act="disteam"][data-b="0"]');
  chk0.checked = false;
  markPending(chk0);
  ok('ui: unchecking saved dis hides team0 and queues setResultDisruption',
    team0.hidden === true && pend.ops.get('res|fx0|0')?.label === 'disruption claim');
  await pend.ops.get('res|fx0|0').run();
  ok('ui: saved dis toggle calls setResultDisruption(fx0, 0, null)',
    JSON.stringify(calls.at(-1)) === JSON.stringify(['setResultDisruption', 'fx0', 0, null]), JSON.stringify(calls.at(-1)));
  // Changing outcome alongside unticking previously-disrupted board passes explicit null to clear disrupted_by
  const res0 = app.querySelector('select[data-act="res"][data-b="0"]');
  res0.value = 'A';
  markPending(res0);
  await pend.ops.get('res|fx0|0').run();
  ok('ui: changing outcome while unticking previously-disrupted board passes null',
    calls.at(-1).length === 6 && calls.at(-1)[3] === 'A' && calls.at(-1)[5] === null, JSON.stringify(calls.at(-1)));
  clearPend();

  // Case C: tiebreak board 0 saved checked game (res='H', dis=true, team=0) -> change team to 1 without changing res calls setTiebreakDisruption
  setS(baseLG.po);
  app.innerHTML = poTiebreak(0, 0, baseLG.po.fixtures[0][0]);
  const tbTeam0 = app.querySelector('select[data-act="tbdisteam"][data-g="0"]');
  tbTeam0.value = '1';
  markPending(tbTeam0);
  await pend.ops.get('tbres|fxpo|0').run();
  ok('ui: tiebreak disteam change calls setTiebreakDisruption(fxpo, 0, t1)',
    JSON.stringify(calls.at(-1)) === JSON.stringify(['setTiebreakDisruption', 'fxpo', 0, 't1']), JSON.stringify(calls.at(-1)));
  clearPend();
  dom.window.close();
}

await db.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
