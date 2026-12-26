// Tests for visitor privacy gating, bench/replacement registration (migration 036),
// and season-open notifications (Edge Function contract + Telegram bot announcement).
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { JSDOM } from 'jsdom';
import { announceOpenEntries } from '../bot/bot.mjs';

let pass = 0, fail = 0;
function ok(name, cond, detail = '') {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.error('FAIL', name, detail); }
}

const schema = readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8');
const mig036 = readFileSync(new URL('../supabase/migrations/036_bench_and_notifications.sql', import.meta.url), 'utf8');

const db = new PGlite();
await db.exec(`
  create schema if not exists auth;
  create or replace function auth.jwt() returns jsonb language sql stable as $$
    select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb;
  $$;
  do $$ begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon; end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
  end $$;
`);
await db.exec(schema);
ok('db: schema.sql loads cleanly', true);
await db.exec(mig036);
await db.exec(mig036);
ok('db: migration 036 runs twice cleanly (idempotent)', true);

const asUser = async (email, fn) => {
  await db.exec(`set local role authenticated; select set_config('request.jwt.claims', '${JSON.stringify({ email, role: 'authenticated' })}', true);`);
  return fn();
};
const asAnon = async fn => {
  await db.exec(`set local role anon; select set_config('request.jwt.claims', '{}', true);`);
  return fn();
};
const tx = async fn => {
  await db.exec('begin');
  try { return await fn(); } finally { await db.exec('rollback'); }
};
const throws = async (name, fn, match) => {
  try { await fn(); ok(name, false, 'did not throw'); }
  catch (e) { ok(name, !match || String(e.message).includes(match), e.message); }
};

// Seed organizer, season (active + setup), and two players (one on a team, one free).
await db.exec(`
  insert into hosts (email, season_id) values ('org@spl.test', null);
  insert into people (id, name, lichess) values
    ('11111111-1111-1111-1111-111111111111', 'Team Player', 'teampl1'),
    ('22222222-2222-2222-2222-222222222222', 'Bench Applicant', 'benchpl1'),
    ('33333333-3333-3333-3333-333333333333', 'Main Entrant', 'mainpl1');
  insert into person_contacts (person_id, email) values
    ('11111111-1111-1111-1111-111111111111', 'team@spl.test'),
    ('22222222-2222-2222-2222-222222222222', 'bench@spl.test'),
    ('33333333-3333-3333-3333-333333333333', 'main@spl.test');
  insert into seasons (id, slug, name, status, entries_open, entries_closed_at, n_teams, team_size) values
    ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 's-active', 'Season Active', 'active', false, now(), 4, 6),
    ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 's-open', 'Season Open', 'setup', true, null, 4, 6),
    ('cccccccc-cccc-cccc-cccc-cccccccccccc', 's-done', 'Season Done', 'completed', false, now(), 4, 6),
    ('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', 's-unopened', 'Season Unopened', 'setup', false, null, 4, 6),
    ('ffffffff-ffff-ffff-ffff-ffffffffffff', 's-closed-setup', 'Season Closed Setup', 'setup', false, now(), 4, 6);
  insert into teams (id, season_id, name) values
    ('dddddddd-dddd-dddd-dddd-dddddddddddd', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Kings');
  insert into season_players (season_id, team_id, person_id, pot) values
    ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'dddddddd-dddd-dddd-dddd-dddddddddddd', '11111111-1111-1111-1111-111111111111', 'A');
`);

const HASH = 'deadbeef12345678';

await tx(() => throws('db: anon cannot call join_bench', () => asAnon(() => db.query(`select join_bench('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '${HASH}')`)), 'permission denied'));
await tx(() => throws('db: team player cannot join_bench for own active season', () => asUser('team@spl.test', () => db.query(`select join_bench('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '${HASH}')`)), 'already playing'));
await tx(() => throws('db: join_bench refused when main entries are open', () => asUser('bench@spl.test', () => db.query(`select join_bench('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', '${HASH}')`)), 'Main registration'));
await tx(() => throws('db: join_bench refused on completed season', () => asUser('bench@spl.test', () => db.query(`select join_bench('cccccccc-cccc-cccc-cccc-cccccccccccc', '${HASH}')`)), 'already completed'));
await tx(() => throws('db: join_bench refused in setup when registration never opened (H2)', () => asUser('bench@spl.test', () => db.query(`select join_bench('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', '${HASH}')`)), 'has not opened yet'));

// Free player joins bench on active season
await db.exec('begin');
await asUser('bench@spl.test', async () => {
  await db.query(`select join_bench('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '${HASH}')`);
  const my = (await db.query(`select * from my_entry('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')`)).rows[0];
  const isBench = (await db.query(`select my_bench('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') as b`)).rows[0].b;
  ok('db: bench player has status=waiting in my_entry and my_bench=true', my && my.status === 'waiting' && isBench === true && my.withdrawn === false, JSON.stringify({ my, isBench }));
});
await asUser('org@spl.test', async () => {
  const list = (await db.query(`select * from entry_list('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')`)).rows;
  ok('db: bench player appears in host entry_list as waiting (for replacement picker)', list.length === 1 && list[0].name === 'Bench Applicant' && list[0].status === 'waiting', JSON.stringify(list));
});
await asUser('bench@spl.test', async () => {
  await db.query(`select withdraw_bench('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')`);
  const my = (await db.query(`select * from my_entry('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')`)).rows[0];
  const isBench = (await db.query(`select my_bench('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') as b`)).rows[0].b;
  ok('db: withdraw_bench marks entry withdrawn and clears is_bench', my && my.withdrawn === true && isBench === false, JSON.stringify({ my, isBench }));
});
await db.exec('commit');

// H2 / H3 / M1 / M2: closed-setup bench player ordered after main entrants, promoted cleanly when entries reopen or host selects
await tx(async () => {
  // Bench joins closed setup season first
  await asUser('bench@spl.test', () => db.query(`select join_bench('ffffffff-ffff-ffff-ffff-ffffffffffff', '${HASH}')`));
  // Reopen entries and main entrant joins later
  await asUser('org@spl.test', () => db.query(`select set_entries('ffffffff-ffff-ffff-ffff-ffffffffffff', true)`));
  await asUser('main@spl.test', () => db.query(`select join_season('ffffffff-ffff-ffff-ffff-ffffffffffff', false, false, '${HASH}')`));
  const posRows = (await db.query(`select person_id, pos, status from entry_positions('ffffffff-ffff-ffff-ffff-ffffffffffff') order by pos`)).rows;
  ok('db: bench row ranks after main entrant and does not take main-pool slot (H3)',
    posRows.length === 2 && posRows[0].person_id === '33333333-3333-3333-3333-333333333333' && posRows[0].status === 'in' && posRows[1].person_id === '22222222-2222-2222-2222-222222222222' && posRows[1].status === 'waiting',
    JSON.stringify(posRows));
  // M2: default 'in' main entrant cannot demote themselves via join_bench
  await asUser('org@spl.test', () => db.query(`select set_entries('ffffffff-ffff-ffff-ffff-ffffffffffff', false)`));
  await db.exec('savepoint sp_m2');
  await throws('db: default in-pool player refused by join_bench (M2)', () => asUser('main@spl.test', () => db.query(`select join_bench('ffffffff-ffff-ffff-ffff-ffffffffffff', '${HASH}')`)), 'already entered');
  await db.exec('rollback to savepoint sp_m2');
  // M1: host selecting bench player clears is_bench and blocks withdraw_bench
  await asUser('org@spl.test', () => db.query(`select set_entry_selected('ffffffff-ffff-ffff-ffff-ffffffffffff', '22222222-2222-2222-2222-222222222222', true)`));
  const isBenchAfterSel = (await asUser('bench@spl.test', () => db.query(`select my_bench('ffffffff-ffff-ffff-ffff-ffffffffffff') as b`))).rows[0].b;
  ok('db: set_entry_selected(true) clears is_bench (M1)', isBenchAfterSel === false);
  await db.exec('savepoint sp_m1');
  await throws('db: withdraw_bench refused for in-pool player (M1)', () => asUser('bench@spl.test', () => db.query(`select withdraw_bench('ffffffff-ffff-ffff-ffff-ffffffffffff')`)), 'main pool');
  await db.exec('rollback to savepoint sp_m1');
});

// H2: bench player promotes cleanly to main pool via join_season when entries reopen
await tx(async () => {
  await asUser('bench@spl.test', () => db.query(`select join_bench('ffffffff-ffff-ffff-ffff-ffffffffffff', '${HASH}')`));
  await asUser('org@spl.test', () => db.query(`select set_entries('ffffffff-ffff-ffff-ffff-ffffffffffff', true)`));
  await asUser('bench@spl.test', async () => {
    await db.query(`select join_season('ffffffff-ffff-ffff-ffff-ffffffffffff', false, false, '${HASH}')`);
    const my = (await db.query(`select * from my_entry('ffffffff-ffff-ffff-ffff-ffffffffffff')`)).rows[0];
    const isBench = (await db.query(`select my_bench('ffffffff-ffff-ffff-ffff-ffffffffffff') as b`)).rows[0].b;
    ok('db: join_season promotes bench player into main pool (H2)', my.status === 'in' && isBench === false, JSON.stringify({ my, isBench }));
  });
});

// R1 & R2: leave_season clears is_bench, host_add_entry promotes bench player, and set_team_count ignores bench rows
await tx(async () => {
  await asUser('bench@spl.test', () => db.query(`select join_bench('ffffffff-ffff-ffff-ffff-ffffffffffff', '${HASH}')`));
  await asUser('org@spl.test', () => db.query(`select host_add_entry('ffffffff-ffff-ffff-ffff-ffffffffffff', null, null, null, null, null, false, false, '${HASH}', '22222222-2222-2222-2222-222222222222')`));
  const my = (await asUser('bench@spl.test', () => db.query(`select * from my_entry('ffffffff-ffff-ffff-ffff-ffffffffffff')`))).rows[0];
  const isBench = (await asUser('bench@spl.test', () => db.query(`select my_bench('ffffffff-ffff-ffff-ffff-ffffffffffff') as b`))).rows[0].b;
  ok('db: host_add_entry promotes bench player into main pool (R2)', my.status === 'in' && isBench === false, JSON.stringify({ my, isBench }));
});

// B1: supabaseStore.myEntry uses Promise.resolve(...).then(...) so supabase-js 2.x thenable RPC builders (no .catch) never throw
{
  const dataSrc = readFileSync(new URL('../js/data.js', import.meta.url), 'utf8');
  ok('sbStore: myEntry does not call .catch() directly on sb.rpc() (B1)',
    dataSrc.includes("Promise.resolve(sb.rpc('my_bench', { p_season: seasonId })).then(") && !dataSrc.includes("sb.rpc('my_bench', { p_season: seasonId }).catch("));
  const thenable = val => ({ then(res) { return Promise.resolve(val).then(res); } });
  const r = await Promise.resolve(thenable({ data: true, error: null })).then(x => x, () => ({ data: false }));
  ok('sbStore: Promise.resolve(thenable).then(...) resolves cleanly without .catch() (B1)', r && r.data === true);
}

// ---- Bot: announceOpenEntries ----
{
  const now = Date.parse('2026-12-26T10:00:00Z');
  const seasons = [
    { id: 's1', name: 'Season 5', slug: 'season-5', status: 'setup', entries_open: true, entries_closed_at: null, entries_close_at: '2026-12-30T18:29:00Z', time_control: '10+5', team_size: 6 },
    { id: 's2', name: 'Season 4', slug: 'season-4', status: 'active', entries_open: false, entries_closed_at: '2026-12-01T00:00:00Z', entries_close_at: null },
    { id: 's3', name: 'Season Expired', slug: 's-exp', status: 'setup', entries_open: true, entries_closed_at: null, entries_close_at: '2026-12-20T00:00:00Z' },
    { id: 's4', name: 'Season Already Sent', slug: 's-sent', status: 'setup', entries_open: true, entries_closed_at: null, entries_close_at: null },
  ];
  const acts = announceOpenEntries({ seasons, sent: ['entries_open_tg:s4'], now });
  ok('bot: announceOpenEntries emits 1 message for newly opened season only', acts.length === 1, JSON.stringify(acts));
  ok('bot: announcement mentions season name, format, link, and logKey',
    acts[0].text.includes('Season 5') && acts[0].text.includes('10+5') && acts[0].text.includes('#/season-5/home') && acts[0].logKeys[0] === 'entries_open_tg:s1',
    acts[0].text);
}

// ---- UI & demoStore tests ----
const dom = new JSDOM('<!doctype html><html><body><header><div id="top"></div></header><nav id="nav"></nav><main id="app"></main></body></html>', { url: 'http://localhost/' });
const prev = { window: globalThis.window, document: globalThis.document, location: globalThis.location, history: globalThis.history, localStorage: globalThis.localStorage, CSS: globalThis.CSS };
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.location = dom.window.location;
globalThis.history = dom.window.history;
globalThis.localStorage = dom.window.localStorage;
globalThis.CSS = { escape: s => String(s).replace(/([^a-zA-Z0-9_-])/g, '\\$1') };

try {
  const { demoStore } = await import('../js/data.js');
  const { setStore, setMe, setSeasons, setLG, setS } = await import('../js/modules/state.js');
  const { ui } = await import('../js/modules/core.js');
  const { render, reload } = await import('../js/modules/ui-shell.js');
  const { loadEntries, benchCard } = await import('../js/modules/entries-seeding.js');

  const st = demoStore();
  st.reset();
  setStore(st);

  // 1. Visitor (signed out) arriving via a deep link to season-4 preserves wantedSlug across sign-in (M6)
  st.setActAs('guest');
  setMe(null);
  ui.slug = 'season-4';
  ui.view = 'home';
  await reload();
  render();
  const topHtml = document.getElementById('top').innerHTML;
  const navHtml = document.getElementById('nav').innerHTML;
  const appHtml = document.getElementById('app').innerHTML;
  ok('ui: visitor header hides season selector', !topHtml.includes('data-act="season"'));
  ok('ui: visitor nav shows ONLY Home and Rules', navHtml.includes('#/home') && navHtml.includes('#/rules') && !navHtml.includes('Fixtures') && !navHtml.includes('Table') && !navHtml.includes('My team'));
  ok('ui: visitor Home shows About SPL story and Register CTA without leaking season names',
    appHtml.includes('About SPL') && appHtml.includes('Krishna Kumar Parthasarthy') && appHtml.includes('Bangalore Chess Club') && appHtml.includes('Register as a player') && !appHtml.includes('Season 1') && !appHtml.includes('Season 2'));
  ok('ui: visitor deep link preserves wantedSlug for post-sign-in redirect (M6)', ui.wantedSlug === 'season-4' && ui.slug === '');

  // 2. Visitor Rules page
  ui.view = 'rules';
  render();
  const rulesHtmlOut = document.getElementById('app').innerHTML;
  ok('ui: visitor Rules renders Tournament & auction rules without leaking active season',
    rulesHtmlOut.includes('Tournament &amp; auction rules') && rulesHtmlOut.includes('Auction') && !rulesHtmlOut.includes('Season 1') && !rulesHtmlOut.includes('Season 2'));

  // 3. Visitor trying to access Fixtures directly gets Sign-in gate
  ui.view = 'fixtures';
  render();
  const gateHtml = document.getElementById('app').innerHTML;
  ok('ui: visitor accessing Fixtures sees Sign-in gate, not fixtures',
    gateHtml.includes('Sign in to view league details') && !gateHtml.includes('Round 1'));

  // 4. Signed-in new player registers and joins bench on active season
  await st.register({ name: 'New Bench Player', email: 'newbench@example.com', lichess: 'newbench123', chesscom: '', telegram: '' });
  setMe(await st.me());
  ui.view = 'home';
  const sAll = await st.listSeasons();
  const activeSeason = sAll.find(s => s.status === 'active');
  ui.slug = activeSeason.slug;
  setSeasons(sAll);
  const L = await st.loadSeason(activeSeason.id);
  setLG(L); setS(L);
  await loadEntries();
  const bcBefore = benchCard();
  ok('ui: signed-in non-team player sees Replacement bench card on ongoing season',
    bcBefore.includes('Replacement bench') && bcBefore.includes('Register as bench / replacement player'));

  await st.joinBench(activeSeason.id, 'deadbeef12345678');
  await loadEntries();
  const bcAfter = benchCard();
  ok('ui: after joinBench, player sees On bench status and Leave button',
    bcAfter.includes('On bench') && bcAfter.includes('Leave replacement bench'));

  await st.withdrawBench(activeSeason.id);
  await loadEntries();
  ok('ui: after withdrawBench, player can register for bench again',
    benchCard().includes('Register as bench / replacement player'));

  // 5. Demo notifySeasonOpen
  const nRes = await st.notifySeasonOpen(activeSeason.id);
  ok('demoStore: notifySeasonOpen returns recipient count and telegram flag', nRes.ok && nRes.emailsSent > 0 && nRes.telegramSent === true, JSON.stringify(nRes));
} finally {
  Object.assign(globalThis, prev);
  await db.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
