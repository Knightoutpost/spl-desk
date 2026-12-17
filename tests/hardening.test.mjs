// Pre-launch hardening pass tests:
//   1. createLichessFetcher + bot.mjs lichessFetcher (timeout AbortController, 429 Retry-After retry, 404/5xx, reportCore/reportTiebreakCore)
//   2. buildState p.cc + supabaseStore.loadSeason chesscom select + copyRoster() 8-col round-trip via parseRoster & demoStore
//   3. Migration 026_playoff_format_lock.sql (PGlite, idempotent, re-running 024 doesn't overwrite) + demoStore.updateSeason parity
//   4. Updated Guide, defaultRules(), and README.md copy checks (preserving All games are rated + # SPL Desk)
import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { JSDOM } from 'jsdom';
import * as R from '../js/rules.js';
import { demoStore, buildState } from '../js/data.js';
import { guideHtml } from '../js/guide.js';
import { createLichessFetcher, reportCore, reportTiebreakCore } from '../supabase/functions/_shared/report-core.js';
import { lichessFetcher } from '../bot/bot.mjs';

globalThis.crypto ??= (await import('node:crypto')).webcrypto;

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + (d ? ' :: ' + d : '')); } };
const msg = async fn => { try { await fn(); return null; } catch (e) { return e.message; } };

// ---------------------------------------------------------------- 1. createLichessFetcher + bot lichessFetcher
{
  // 200 returns parsed JSON with Accept header and AbortSignal
  let seen = null;
  const okFetch = async (url, opt) => {
    seen = { url, accept: opt?.headers?.Accept, hasSignal: opt?.signal instanceof AbortSignal };
    return { ok: true, status: 200, headers: new Headers(), json: async () => ({ id: 'AbCd1234', status: 'mate' }) };
  };
  const g200 = await createLichessFetcher({ fetchImpl: okFetch })('AbCd1234');
  ok('fetcher: 200 returns game JSON with Accept header and AbortSignal',
    g200?.id === 'AbCd1234' && seen?.url === 'https://lichess.org/game/export/AbCd1234'
    && seen?.accept === 'application/json' && seen?.hasSignal === true,
    JSON.stringify(seen));

  // 404 returns null with 1 call (no retry)
  let calls404 = 0;
  const f404 = createLichessFetcher({
    fetchImpl: async () => { calls404++; return { ok: false, status: 404, headers: new Headers(), json: async () => ({}) }; },
  });
  ok('fetcher: 404 returns null with single call', (await f404('Miss1234')) === null && calls404 === 1);

  // 429 without Retry-After sleeps retryDelayMs, retries once, succeeds
  const waits = [];
  let calls429 = 0;
  const f429Default = createLichessFetcher({
    retryDelayMs: 1234,
    sleep: async ms => { waits.push(ms); },
    fetchImpl: async () => {
      calls429++;
      if (calls429 === 1) return { ok: false, status: 429, headers: new Headers(), json: async () => ({}) };
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({ id: 'Ok429abc' }) };
    },
  });
  const g429 = await f429Default('Ok429abc');
  ok('fetcher: 429 without Retry-After sleeps retryDelayMs and succeeds on retry',
    g429?.id === 'Ok429abc' && calls429 === 2 && waits.length === 1 && waits[0] === 1234,
    `calls=${calls429} waits=${JSON.stringify(waits)}`);

  // 429 with numeric Retry-After: 2 sleeps 2000ms; Retry-After: 99 caps at 5000ms
  for (const [hdr, expectMs] of [['2', 2000], ['99', 5000]]) {
    const w = [];
    let n = 0;
    const f = createLichessFetcher({
      retryDelayMs: 1500,
      sleep: async ms => { w.push(ms); },
      fetchImpl: async () => {
        n++;
        if (n === 1) return { ok: false, status: 429, headers: new Headers({ 'Retry-After': hdr }), json: async () => ({}) };
        return { ok: true, status: 200, headers: new Headers(), json: async () => ({ id: 'RaOk1234' }) };
      },
    });
    const out = await f('RaOk1234');
    ok(`fetcher: Retry-After=${hdr} sleeps ${expectMs}ms`, out?.id === 'RaOk1234' && n === 2 && w[0] === expectMs, JSON.stringify(w));
  }

  // Double 429 throws Lichess 429 after 2 calls
  let callsDouble429 = 0;
  const fDouble429 = createLichessFetcher({
    sleep: async () => {},
    fetchImpl: async () => { callsDouble429++; return { ok: false, status: 429, headers: new Headers(), json: async () => ({}) }; },
  });
  const e429 = await msg(() => fDouble429('Fail429x'));
  ok('fetcher: double 429 throws Lichess 429 after 2 calls', /Lichess 429/.test(e429 || '') && callsDouble429 === 2, `${callsDouble429} :: ${e429}`);

  // 503 throws Lichess 503 without retry
  let calls503 = 0;
  const f503 = createLichessFetcher({
    sleep: async () => {},
    fetchImpl: async () => { calls503++; return { ok: false, status: 503, headers: new Headers(), json: async () => ({}) }; },
  });
  const e503 = await msg(() => f503('Down503x'));
  ok('fetcher: 503 throws Lichess 503 with 1 call', /Lichess 503/.test(e503 || '') && calls503 === 1, `${calls503} :: ${e503}`);

  // Timeout abort rejects and reportCore / reportTiebreakCore map it cleanly
  const slowFetch = (_url, opt) => new Promise((_resolve, reject) => {
    opt.signal.addEventListener('abort', () => reject(opt.signal.reason || new Error('Aborted')), { once: true });
  });
  const fTimeout = createLichessFetcher({ fetchImpl: slowFetch, timeoutMs: 25 });
  const eTo = await msg(() => fTimeout('Slow1234'));
  ok('fetcher: aborts on timeoutMs', /Lichess timeout/i.test(eTo || ''), String(eTo));

  const rcTimeout = await reportCore(
    { fixtureId: 'f1', board: 0, url: 'https://lichess.org/Slow1234' },
    {
      personId: 'p1',
      loadBoard: async () => ({ white: 'alice', black: 'bob', homeIsWhite: true, timeControl: '10+5', from: 0, to: 9e15 }),
      fetchGame: createLichessFetcher({ fetchImpl: slowFetch, timeoutMs: 25 }),
      record: async () => ({}),
    },
  );
  ok('reportCore: timeout maps to retry message', rcTimeout.ok === false && /Lichess did not answer/.test(rcTimeout.reason), JSON.stringify(rcTimeout));

  const tbTimeout = await reportTiebreakCore(
    { fixtureId: 'f1', game: 0, url: 'https://lichess.org/Slow1234' },
    {
      personId: 'p1',
      loadTiebreak: async () => ({ home: 'alice', away: 'bob', from: 0, prevAt: null }),
      fetchGame: createLichessFetcher({ fetchImpl: slowFetch, timeoutMs: 25 }),
      record: async () => ({}),
    },
  );
  ok('reportTiebreakCore: timeout maps to retry message', tbTimeout.ok === false && /Lichess did not answer/.test(tbTimeout.reason), JSON.stringify(tbTimeout));

  // bot.mjs lichessFetcher forwards retryDelayMs/sleep opts and retries 429 once
  let botCalls = 0;
  const botFetch = lichessFetcher(async () => {
    botCalls++;
    if (botCalls === 1) return { ok: false, status: 429, headers: new Headers(), json: async () => ({}) };
    return { ok: true, status: 200, headers: new Headers(), json: async () => ({ id: 'Bot429Ok' }) };
  }, { retryDelayMs: 1, sleep: async () => {} });
  const bg = await botFetch('Bot429Ok');
  ok('bot: lichessFetcher retries 429 once and succeeds', bg?.id === 'Bot429Ok' && botCalls === 2);
}

// ---------------------------------------------------------------- 2. buildState p.cc + copyRoster 8-col round-trip + Guide/Rules/README checks
{
  const bs = buildState({
    season: { id: 's0', name: 'S0', slug: 's0', status: 'setup', board_points: [4, 3.5, 3, 2.5], bonus_places: [4, 2] },
    teams: [{ id: 't0', name: 'Alpha', captain_id: 'p1', vice_captain_id: 'p2' }],
    players: [
      { team_id: 't0', pot: 'A', person: { id: 'p1', name: 'P1', lichess: 'li_p1', chesscom: 'cc_p1' } },
      { team_id: 't0', pot: 'C', person: { id: 'p2', name: 'P2', lichess: 'li_p2' } },
    ],
    fixtures: [], rounds: [], submitted: [], lineups: [], substitutions: [], results: [], slots: [], bonus: [], tiebreaks: [], destiny: [], replacements: [],
  });
  ok('buildState: p.cc set from person.chesscom and defaults to ""',
    bs.teams[0].players.find(p => p.id === 'p1')?.cc === 'cc_p1' && bs.teams[0].players.find(p => p.id === 'p2')?.cc === '');

  const dataSrc = fs.readFileSync(new URL('../js/data.js', import.meta.url), 'utf8');
  ok('supabaseStore.loadSeason selects chesscom on people', dataSrc.includes('person:people(id,name,lichess,chesscom)'));

  // DOM setup for copyRoster() + ui-shell defaultRules()
  const prevGlobals = { window: globalThis.window, document: globalThis.document, location: globalThis.location, history: globalThis.history };
  const dom = new JSDOM('<!doctype html><html><body><div id="top"></div><nav id="nav"></nav><main id="app"><select id="copyfrom"></select></main><footer id="foot"></footer></body></html>', { url: 'https://example.org/#/s1/setup' });
  try {
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.location = dom.window.location;
    globalThis.history = dom.window.history;

    const { setStore, setLG, setS, setMe, setHosts } = await import('../js/modules/state.js');
    const { ui } = await import('../js/modules/core.js');
    const { defaultRules } = await import('../js/modules/ui-shell.js');
    const { copyRoster, ROSTER_HEAD } = await import('../js/modules/seasons-setup.js');

    const st = demoStore();
    st.setActAs('admin');
    setStore(st);
    setHosts([]);

    const sA = await st.createSeason({ name: 'Season Alpha', slug: 'season-alpha', n_teams: 4, team_size: 6, board_min: 0 });
    const sB = await st.createSeason({ name: 'Season Beta', slug: 'season-beta', n_teams: 4, team_size: 6, board_min: 0 });
    const pots6 = ['A', 'B', 'A', 'C', 'D', 'C'];
    const srcRows = [];
    for (let t = 1; t <= 4; t++) {
      for (let k = 0; k < 6; k++) {
        const idx = `${t}_${k}`;
        srcRows.push({
          team: `Squad ${t}`,
          name: `Player ${idx}`,
          lichess: `li_h_${idx}`,
          pot: pots6[k],
          email: `h_${idx}@example.com`,
          captain: k === 0,
          vice: k === 1,
          host: false,
          telegram: `@tg_${idx}`,
          chesscom: k % 2 === 0 ? `cc_h_${idx}` : '',
        });
      }
    }
    await st.importRoster(sA.id, srcRows);

    const sel = document.getElementById('copyfrom');
    const opt = document.createElement('option');
    opt.value = sA.id; opt.selected = true;
    sel.appendChild(opt);

    await copyRoster();
    const lines = ui.csv.split('\n');
    ok('copyRoster: header matches 8-col ROSTER_HEAD', lines[0] === ROSTER_HEAD && ROSTER_HEAD.split(',').length === 8, lines[0]);
    ok('copyRoster: emitted 24 data rows with 8 columns each', lines.length === 25 && lines.slice(1).every(l => l.split(',').length === 8), String(lines.length));

    const parsed = R.parseRoster(ui.csv, { teamSize: 6, nTeams: 4, requireEmail: true });
    ok('copyRoster -> parseRoster: zero errors', parsed.error === null && parsed.rows.length === 24, parsed.error || '');

    const byLi = Object.fromEntries(parsed.rows.map(r => [r.lichess, r]));
    ok('copyRoster -> parseRoster: preserves non-blank Chess.com IDs, blanks stay blank, Telegram col empty, C/VC preserved',
      byLi.li_h_1_0.chesscom === 'cc_h_1_0'
      && byLi.li_h_1_1.chesscom === ''
      && byLi.li_h_4_4.chesscom === 'cc_h_4_4'
      && byLi.li_h_1_0.telegram === ''
      && byLi.li_h_1_0.captain === true
      && byLi.li_h_1_1.vice === true,
      JSON.stringify(byLi.li_h_1_0));

    await st.importRoster(sB.id, parsed.rows);
    const LB = await st.loadSeason(sB.id);
    const pB0 = LB.teams[0].players.find(p => p.li === 'li_h_1_0');
    const pB1 = LB.teams[0].players.find(p => p.li === 'li_h_1_1');
    ok('copyRoster -> importRoster: round-trips Chess.com IDs into new season', pB0?.cc === 'cc_h_1_0' && pB1?.cc === '');

    // Check defaultRules() + guideHtml() + README.md copy
    setLG(LB); setS(LB); setMe({ personId: null, isAdmin: true, captainOf: [] });
    const rulesText = defaultRules();
    ok('defaultRules: Format still keeps All games are rated', rulesText.includes('All games are rated 10+5 on Lichess'));
    ok('defaultRules: Results updated to Lichess game link verification',
      rulesText.includes('Lichess game link') && !rulesText.includes('aarav10 1-0 neha22'));

    const gHtml = guideHtml('player', '10+5');
    ok('guideHtml: updated to Lichess links, 8-col Roster, round 3 Hot form, playoff format lock; preserves PO-6 checks',
      gHtml.includes('paste the Lichess game link')
      && !gHtml.includes('Choose Won, Draw, Lost')
      && !gHtml.includes('aarav10 1-0 neha22')
      && /White boards equal the board points of its Black boards/.test(gHtml)
      && /29/.test(gHtml)
      && /no exact White\/Black split is refused/.test(gHtml)
      && gHtml.includes('Chess.com (Telegram and Chess.com are optional)')
      && gHtml.includes('shown from round 3 onwards')
      && gHtml.includes('Playoff format, team count, Destiny Swap limit and playoff board points can be edited'));

    const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    const firstLine = readme.split(/\r?\n/)[0];
    ok('README: keeps # SPL Desk header, removes Not built yet, documents 026 + supabase/functions + Lichess links',
      firstLine === '# SPL Desk'
      && !readme.includes('## Not built yet')
      && readme.includes('026 locks playoff format settings')
      && readme.includes('supabase/functions/')
      && readme.includes('for Lichess game links'));
  } finally {
    dom.window.close();
    for (const [k, v] of Object.entries(prevGlobals)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
}

// ---------------------------------------------------------------- 3. SQL (PGlite): migration 026 + demoStore.updateSeason parity
const db = new PGlite();
const q = async (sql, p) => (await db.query(sql, p)).rows;
const err = async (sql, p) => { try { if (p) await db.query(sql, p); else await db.exec(sql); return null; } catch (e) { return e.message; } };
const expectOk = async (n, sql, p) => { const m = await err(sql, p); ok(n, m === null, 'got: ' + m); };
const expectErr = async (n, sql, p, re) => { const m = await err(sql, p); ok(n, m !== null && (!re || re.test(m)), 'got: ' + m); };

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
const mig024 = fs.readFileSync(new URL('../supabase/migrations/024_playoff_colour_balance.sql', import.meta.url), 'utf8');
const mig026 = fs.readFileSync(new URL('../supabase/migrations/026_playoff_format_lock.sql', import.meta.url), 'utf8');
await expectOk('db: migration 026 is idempotent (runs twice)', mig026 + '\n' + mig026);
await expectOk('db: re-running migration 024 keeps trigger seasons_playoff_format_lock intact', mig024);
ok('db: trigger seasons_playoff_format_lock present',
  (await q("select tgname from pg_trigger where tgname = 'seasons_playoff_format_lock'")).length === 1);

await db.exec("insert into hosts (email, permanent) values ('org@example.com', true)");
await db.exec('set role authenticated');
await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ email: 'org@example.com' })]);
await db.exec("insert into seasons (name, slug, board_min, n_teams, playoff_format, playoff_teams, destiny_swaps) values ('S1', 's1', 0, 4, 'page', 4, 2)");
const s1 = (await q("select id from seasons where slug='s1'"))[0].id;
const tIdsSql = [];
for (let t = 1; t <= 4; t++) tIdsSql.push((await q('insert into teams (season_id, name) values ($1, $2) returning id', [s1, 'T' + t]))[0].id);

// Pre-playoff changes allowed (setup)
await expectOk('db: setup season allows updating playoff_format, playoff_teams, destiny_swaps',
  "update seasons set playoff_format='stepladder', playoff_teams=3, destiny_swaps=1 where id=$1", [s1]);

// League fixture + active season without playoff fixture still allows updating format
await db.exec(`reset role; update seasons set status='active' where id='${s1}'; set role authenticated;`);
await db.query('insert into fixtures (season_id, round, slot, home_team, away_team) values ($1, 0, 0, $2, $3)', [s1, tIdsSql[0], tIdsSql[1]]);
await expectOk('db: active season with league fixtures allows updating playoff format',
  "update seasons set playoff_format='knockout', playoff_teams=4, destiny_swaps=2 where id=$1", [s1]);

// Add playoff fixture (round >= 100) -> lock engages
await db.query('insert into fixtures (season_id, round, slot, home_team, away_team) values ($1, 100, 0, $2, $3)', [s1, tIdsSql[0], tIdsSql[1]]);
const lockRe = /The playoffs have started, so the playoff format is fixed\./;
await expectErr('db: refuses playoff_format change after playoff match', 'update seasons set playoff_format=$2 where id=$1', [s1, 'page'], lockRe);
await expectErr('db: refuses playoff_teams change after playoff match', 'update seasons set playoff_teams=$2 where id=$1', [s1, 2], lockRe);
await expectErr('db: refuses destiny_swaps change after playoff match', 'update seasons set destiny_swaps=$2 where id=$1', [s1, 4], lockRe);
await expectOk('db: allows updating unchanged values, notes, and status=completed after playoff match',
  "update seasons set playoff_format='knockout', playoff_teams=4, destiny_swaps=2, notes='done', status='completed' where id=$1", [s1]);

// 021 + copyRoster Postgres Telegram preservation check
const rSql = [];
for (let t = 1; t <= 4; t++) for (let k = 0; k < 6; k++) {
  rSql.push({
    team: 'Team ' + t, name: `Pg${t}_${k}`, lichess: `pg_${t}_${k}`, pot: ['A', 'B', 'A', 'C', 'D', 'C'][k],
    email: `pg_${t}_${k}@example.com`, captain: k === 0, telegram: '@pg_tg_' + t + '_' + k, chesscom: k === 0 ? 'pg_cc_' + t : '',
  });
}
await db.exec("insert into seasons (name, slug, board_min, n_teams, team_size) values ('S2', 's2', 0, 4, 6)");
const s2 = (await q("select id from seasons where slug='s2'"))[0].id;
await expectOk('db: import initial roster with telegram + chesscom', 'select import_roster($1, $2::jsonb)', [s2, JSON.stringify(rSql)]);

await db.exec("insert into seasons (name, slug, board_min, n_teams, team_size) values ('S3', 's3', 0, 4, 6)");
const s3 = (await q("select id from seasons where slug='s3'"))[0].id;
const csvPg = 'Team,Player,Lichess,Pot,Email,Role,Telegram,Chess.com\n' + rSql.map(r => [r.team, r.name, r.lichess, r.pot, r.email, r.captain ? 'c' : '', '', r.chesscom].join(', ')).join('\n');
const parsedPg = R.parseRoster(csvPg, { teamSize: 6, nTeams: 4, requireEmail: true });
await expectOk('db: import parsed 8-col copied roster into S3 preserves S2 telegram & chesscom',
  'select import_roster($1, $2::jsonb)', [s3, JSON.stringify(parsedPg.rows)]);
const pCheck = (await q("select p.chesscom, c.telegram from people p join person_contacts c on c.person_id=p.id where p.lichess='pg_1_0'"))[0];
ok('db: person_contacts.telegram and people.chesscom preserved after 8-col empty-telegram re-import',
  pCheck?.chesscom === 'pg_cc_1' && pCheck?.telegram === 'pg_tg_1_0', JSON.stringify(pCheck));

// DemoStore.updateSeason parity
{
  const st = demoStore();
  st.setActAs('admin');
  const s = await st.createSeason({ name: 'Demo PO Lock', slug: 'demo-po-lock', n_teams: 4, team_size: 6, board_min: 0 });
  const rows = [];
  for (let t = 1; t <= 4; t++) for (let k = 0; k < 6; k++)
    rows.push({ team: 'D' + t, name: `DP${t}_${k}`, lichess: `dp_${t}_${k}`, pot: ['A', 'B', 'A', 'C', 'D', 'C'][k], email: `dp_${t}_${k}@example.com`, captain: k === 0 });
  await st.importRoster(s.id, rows);
  const Ld = await st.loadSeason(s.id);
  const dt = Ld.teams.map(t => t.id);

  ok('demo: setup allows changing playoff_format, playoff_teams, destiny_swaps',
    (await msg(() => st.updateSeason(s.id, { playoff_format: 'stepladder', playoff_teams: 3, destiny_swaps: 1 }))) === null);

  // Full 3-round league + startSeason + close rounds + bonus + addPlayoffMatch
  const rr = R.roundRobin(4, 1);
  const fxRows = [], rdRows = [];
  rr.forEach((pairings, r) => {
    rdRows.push({ season_id: s.id, round: r, day1: '2026-12-10', day2: '2026-12-11', closed: false });
    pairings.forEach((m, i) => fxRows.push({ season_id: s.id, round: r, slot: i, home_team: dt[m.h], away_team: dt[m.a], colour: 1 }));
  });
  await st.createFixtures(fxRows, rdRows);
  await st.startSeason(s.id);

  ok('demo: active season before playoff fixture allows changing format',
    (await msg(() => st.updateSeason(s.id, { playoff_format: 'knockout', playoff_teams: 4, destiny_swaps: 2 }))) === null);

  for (let r = 0; r < rr.length; r++) await st.updateRound(s.id, r, { closed: true });
  for (let t = 0; t < 4; t++) { await st.setBonus(s.id, dt[t], 1, t + 1); await st.setBonus(s.id, dt[t], 2, t + 1); }
  await st.addPlayoffMatch(s.id, 0, 0, dt[0], dt[1]);

  ok('demo: refuses playoff_format change after playoff match', lockRe.test(await msg(() => st.updateSeason(s.id, { playoff_format: 'page' })) || ''));
  ok('demo: refuses playoff_teams change after playoff match', lockRe.test(await msg(() => st.updateSeason(s.id, { playoff_teams: 2 })) || ''));
  ok('demo: refuses destiny_swaps change after playoff match', lockRe.test(await msg(() => st.updateSeason(s.id, { destiny_swaps: 5 })) || ''));
  ok('demo: allows unchanged format + notes + completed after playoff match',
    (await msg(() => st.updateSeason(s.id, { playoff_format: 'knockout', playoff_teams: 4, destiny_swaps: 2, notes: 'ok', status: 'completed' }))) === null);
}

await db.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
