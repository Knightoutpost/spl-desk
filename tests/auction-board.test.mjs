// The public auction board (migration 041, board.html): auction_board in PGlite against auction_state through whole
// auctions, the demo store, the live controller with fake time, and the page in jsdom.
import { PGlite } from '@electric-sql/pglite';
import { JSDOM } from 'jsdom';
import fs from 'fs';
import { webcrypto } from 'crypto';
import * as R from '../js/rules.js';
import { createLive, clockOf } from '../js/board-live.js';
import { mountBoard, pickSeason } from '../js/board.js';
import { model, eventOf } from '../js/board-view.js';
globalThis.crypto ??= webcrypto;   // Node 18
globalThis.localStorage ??= { getItem: () => null, setItem: () => {} };
const { demoAuction } = await import('../js/board-demo.js');

const db = new PGlite();
let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };
const q = async (sql, p) => (await db.query(sql, p)).rows;
const one = async (sql, p) => Object.values((await q(sql, p))[0])[0];
const su = async () => { await db.exec('reset role'); await db.exec("select set_config('request.jwt.claims','',false)"); };
const as = async email => { await db.exec('reset role'); await db.exec('set role authenticated'); await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ email })]); };
const anon = async () => { await su(); await db.exec('set role anon'); };
const sortKeys = v => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sortKeys(v[k])])) : v);
const same = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
// The fields both answers have. auction_state adds reserves, takers and bases; auction_board adds season, sales and total_spend.
const shared = s => ({ auction: { ...s.auction, seed: s.auction.seed ?? null }, lot: s.lot, bids: s.bids, teams: s.teams?.map(({ reserve_ab, reserve_cd, ...t }) => t) ?? [],
  pots: s.pots.map(({ bases, ...p }) => p), unsold: s.unsold.map(({ takers, ...u }) => u) });
const diff = (a, b) => Object.keys(a).filter(k => !same(a[k], b[k])).join(',');

// ---------------- database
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
const mig = fs.readFileSync(new URL('../supabase/migrations/041_auction_board.sql', import.meta.url), 'utf8');
await db.exec(mig); await db.exec(mig);
ok('schema.sql loads and migration 041 runs twice more', true);
const fn = (await q("select provolatile, prosecdef, prosrc, proconfig from pg_proc where proname='auction_board'"))[0];
ok('auction_board is STABLE, security definer, with search_path set', fn.provolatile === 's' && fn.prosecdef && String(fn.proconfig).includes('search_path=public'));
ok('auction_board calls no tick, no auction_state and takes no lock', !/auction_tick|auction_state|for update|advisory|insert |update |delete /i.test(fn.prosrc));

const ORG = 'org@x.com', SH = 'sh@x.com', H = 'abcdef0123456789', EVIL = '<img src=x onerror=alert(1)>';
const em = i => `p${String(i).padStart(2, '0')}@x.com`;
await db.exec(`insert into hosts (email, permanent) values ('${ORG}', true)`);
const pid = {}, emOf = {};
for (let i = 1; i <= 48; i++) {
  pid[i] = await one('insert into people (name, lichess) values ($1,$2) returning id', [i % 3 ? 'Player ' + i : `${EVIL} ${i}`, 'p' + i]);
  emOf[pid[i]] = em(i);
  await db.query('insert into person_contacts (person_id, email) values ($1,$2)', [pid[i], em(i)]);
}
await as(ORG);
await db.exec("insert into seasons (name, slug, n_teams, team_size, board_min) values ('S9 <b>','s9',8,6,0)");
const sid = await one("select id from seasons where slug='s9'");
await db.query('insert into hosts (email, season_id) values ($1,$2)', [SH, sid]);
await as(SH); await db.query('select set_entries($1,true)', [sid]);
const CAPS = [3, 9, 15, 21, 27, 33, 39, 45];
for (let i = 1; i <= 48; i++) { await as(em(i)); await db.query('select join_season($1,$2,false,$3)', [sid, CAPS.includes(i), H]); }
await as(SH);
await db.query('select seed_save_ratings($1,$2)', [sid, JSON.stringify(Array.from({ length: 48 }, (_, k) => ({ person_id: pid[k + 1], li_rapid: 2200 - k * 15 })))]);
await db.query('select set_entries($1,false)', [sid]);
await db.query('select seed_freeze($1,true)', [sid]);
await db.query('select seed_settings($1,null,$2,6500000,3500000)', [sid, JSON.stringify(R.DEFAULT_BANDS)]);
for (const c of CAPS) await db.query('select seed_pick_captain($1,$2,true)', [sid, pid[c]]);

const board = async () => { await anon(); return one('select auction_board($1)', [sid]); };
const state = async () => { await anon(); return one('select auction_state($1)', [sid]); };
ok('no auction yet: auction_board gives null', await board() === null);
await as(SH); await db.query('select auction_create_teams($1)', [sid]);
await su();
await db.exec("select set_config('spl.auction','1',false)");
await db.query("update teams set name=$2 where id=(select team_id from auction_teams where season_id=$1 and idx=1)", [sid, '<script>x</script>']);
await db.exec("select set_config('spl.auction','0',false)");
const T = await q('select t.id, t.captain_id from teams t where t.season_id=$1', [sid]);
const capEm = Object.fromEntries(T.map(t => [t.id, emOf[t.captain_id]]));

const captured = {};   // one board answer per screen state, for the page tests
const seen = new Set();
let compared = 0; const mismatches = [], seedLeaks = [], salesBad = [], writes = [];
const snapshot = async () => { await su(); return JSON.stringify([await q('select * from auctions where season_id=$1', [sid]), await q('select * from auction_teams order by team_id'),
  await q('select * from auction_players order by person_id'), await one('select count(*)::int from auction_log'), await one('select count(*)::int from auction_bids'), await one('select count(*)::int from season_players')]); };
async function check() {
  const s = await state(), b = await board();
  compared++;
  if (!same(shared(s), shared(b))) mismatches.push(diff(shared(s), shared(b)));
  if (b.auction.status !== 'done' && 'seed' in b.auction) seedLeaks.push(b.auction.status);
  const sum = b.sales.reduce((t, x) => t + x.price, 0), spent = b.teams.reduce((t, x) => t + x.start_ab + x.start_cd - x.wallet_ab - x.wallet_cd, 0);
  if (b.total_spend !== sum || sum !== spent || b.sales.length + b.unsold.length !== 40) salesBad.push(`${b.total_spend}/${sum}/${spent}/${b.sales.length}`);
  const a = b.auction, key = a.status === 'done' ? 'done' : a.status === 'ready' ? 'ready' : a.status === 'paused' ? 'paused' : a.phase === 'pick' ? 'pick'
    : a.lot_state === 'bidding' ? (a.phase === 'r2' ? 'round2' : 'bidding') : a.lot_state === 'closed' ? (a.lot_result === 'nobid' ? 'unsold' : 'sold') : 'between';
  seen.add(key); captured[key] = b;
  return s;
}
// The clock ends: the board must change nothing, however often it is read; then auction_state closes the lot.
async function expire() {
  await su(); await db.query(`update auctions set lot_ends_at = least(lot_ends_at, clock_timestamp() - interval '1 ms'), pick_ends_at = least(pick_ends_at, clock_timestamp() - interval '1 ms') where season_id=$1`, [sid]);
  const before = await snapshot();
  const b1 = await board(); await board();
  await db.exec('reset role; begin; set transaction read only');
  try { await db.query('select auction_board($1)', [sid]); } catch (e) { writes.push(e.message); }
  await db.exec('rollback');
  if (await snapshot() !== before) writes.push('changed');
  if (b1.auction.status === 'live' && b1.auction.phase !== 'pick' && b1.auction.lot_state !== 'bidding') writes.push('the lot closed by reading');
}

await check();
await as(SH); await db.query('select auction_start($1)', [sid]);
await check();
let rs = 4242; const rr = n => { rs = (rs * 1103515245 + 12345) % 2147483648; return Math.floor(rs / 2147483648 * n); };
let S = await check(), steps = 0, pausedOnce = false, timing = null;
while (S.auction.status !== 'done' && steps++ < 1200) {
  const A = S.auction;
  if (A.phase !== 'pick' && A.lot_state === 'bidding') {
    let n = rr(10) < (A.phase === 'r1' ? 4 : 9) ? 0 : 1 + rr(5);
    while (n-- > 0) {
      const can = S.teams.filter(t => t.team_id !== S.auction.lot_leader && t.max_bid != null && t.max_bid >= S.lot.next_bid);
      if (!can.length) break;
      const t = can[rr(can.length)];
      await as(capEm[t.team_id]); await db.query('select auction_bid($1,$2,$3)', [sid, t.team_id, S.lot.next_bid]);
      S = await check();
    }
    if (!timing && A.lot_no >= 6 && S.bids.length) {
      const time = async f => { await anon(); const t0 = performance.now(); for (let i = 0; i < 40; i++) await db.query(`select ${f}($1)`, [sid]); return (performance.now() - t0) / 40; };
      await time('auction_board');   // warm up
      timing = { board: await time('auction_board'), state: await time('auction_state') };
      console.log(`INFO timing, 8 teams, open lot, mean of 40: auction_board ${timing.board.toFixed(1)} ms, auction_state ${timing.state.toFixed(1)} ms`);
    }
    if (!pausedOnce && S.auction.lot_no >= 3) { pausedOnce = true; await as(SH); await db.query('select auction_pause($1,true)', [sid]); await check(); await as(SH); await db.query('select auction_pause($1,false)', [sid]); }
    await expire();
  } else if (A.phase === 'pick' && A.pick_turn != null) {
    const tid = A.pick_order[A.pick_turn - 1], t = S.teams.find(x => x.team_id === tid), legal = S.unsold.filter(p => (p.takers || []).includes(t.idx));
    if (rr(2) && legal.length) { await as(capEm[tid]); await db.query('select auction_pick($1,$2,$3)', [sid, tid, legal[rr(legal.length)].person_id]); }
    else await expire();
  } else if (A.phase !== 'pick') { await as(SH); await db.query('select auction_next($1,$2)', [sid, A.lot_no]); }
  else await expire();
  S = await check();
}
ok(`the simulated auction ends (${steps} steps)`, S.auction.status === 'done', S.auction.status);
ok(`auction_board equals auction_state on the shared fields (${compared} states)`, !mismatches.length, [...new Set(mismatches)].join(' | '));
ok('the board changes nothing, also after the clock expired, and runs in a read-only transaction', !writes.length, writes.slice(0, 3).join(' | '));
ok('sales, total spend and wallets agree in every state', !salesBad.length, salesBad.slice(0, 3).join(' | '));
ok('the seed is hidden until the auction is done', !seedLeaks.length && !!captured.done.auction.seed, seedLeaks.join());
const want = ['ready', 'between', 'bidding', 'sold', 'unsold', 'round2', 'pick', 'paused', 'done'];
ok('every screen state happened', want.every(k => seen.has(k)), want.filter(k => !seen.has(k)).join());
ok('anon can call auction_board', (await board())?.auction.status === 'done');
ok('sales are in the order of the sales', captured.done.sales.every((x, i, a) => !i || Date.parse(a[i - 1].at) <= Date.parse(x.at)));

// ---------------- demo store
{
  const d = await demoAuction(4);
  let n = 0, bad = [], wrote = 0, k = 7;
  const rnd = () => (k = (k * 75 + 74) % 65537) / 65537;
  const cmp = async () => {
    const before = JSON.stringify(d.db), b = await d.store.auctionBoard(d.sid);
    if (JSON.stringify(d.db) !== before) wrote++;
    const s = await d.state(); n++;
    if (!same(shared(s), shared(b))) bad.push(diff(shared(s), shared(b)));
    return s;
  };
  await cmp(); await d.start();
  for (let i = 0; i < 300 && d.A().status !== 'done'; i++) {
    const a = d.A();
    if (a.phase === 'pick') await d.pick();
    else if (a.lot_state === 'bidding') {
      let bids = rnd() < 0.4 ? 0 : 3; while (bids-- > 0 && await d.bid(rnd)) await cmp();
      a.lot_ends_at = Date.now() - 1;
      const v = a.version; await d.store.auctionBoard(d.sid);
      if (a.lot_state !== 'bidding' || a.version !== v) wrote++;
      await d.expire();
    } else await d.next();
    await cmp();
  }
  ok(`demo store: auctionBoard equals auctionState on the shared fields (${n} states)`, !bad.length && d.A().status === 'done', `${d.A().status} ${[...new Set(bad)]}`);
  ok('demo store: auctionBoard writes nothing', wrote === 0, String(wrote));
}

// ---------------- live controller with fake time
function fakeTime() {
  let t = 1_000_000, id = 0; const q_ = new Map();
  const timers = { setTimeout: (f, ms) => { q_.set(++id, { f, at: t + ms }); return id; }, clearTimeout: i => q_.delete(i) };
  const flush = async () => { for (let i = 0; i < 20; i++) await null; };
  return { timers, now: () => t, pending: () => q_.size, flush,
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        await flush();
        const next = [...q_].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        q_.delete(next[0]); t = next[1].at; next[1].f();
      }
      t = end; await flush();
    } };
}
{
  const f = fakeTime();
  let calls = 0, release = null, changed = null, status = null, unsubbed = 0, data = null, errors = 0, broken = false;
  const live = createLive({
    fetch: () => { calls++; if (broken) return Promise.reject(new Error('offline')); return release === 'hold' ? new Promise(r => { release = () => r(data); }) : Promise.resolve(data); },
    listen: (c, s) => { changed = c; status = s; return () => { unsubbed++; }; },
    change: s => { if (s.failing) errors++; }, now: f.now, timers: f.timers,
  });
  live.start(); await f.flush();
  ok('live: one request at start', calls === 1, calls);
  await f.advance(3000);
  ok('live: without Realtime the poll is every 3 s', calls === 2, calls);
  status(true); await f.flush(); calls = 0;
  await f.advance(9999); const early = calls; await f.advance(2);
  ok('live: with Realtime the fallback poll is every 10 s', early === 0 && calls === 1, `${early} ${calls}`);
  calls = 0; release = 'hold'; changed(); changed(); changed(); changed(); await f.flush();
  ok('live: a burst gives one request in flight', calls === 1, calls);
  const done = release; release = null; done(); await f.flush();
  ok('live: and one more after it', calls === 2, calls);
  release = 'hold'; calls = 0; changed(); await f.advance(8001);
  ok('live: a request without an answer is given up', live.state.failing && errors === 1);
  release = null; await f.advance(3001);
  ok('live: and the next one recovers', !live.state.failing && calls === 2, calls);
  status(false); await f.flush(); calls = 0; await f.advance(3000);
  ok('live: a lost channel brings the 3 s poll back', calls === 1, calls);
  await live.kick(); await f.flush();
  ok('live: after sleep or lost network the dead channel is replaced', unsubbed === 1);
  status(true); await f.flush();
  broken = true; await live.refresh(); broken = false;
  ok('live: a failed request keeps the last data and marks it', live.state.failing);

  // server clock: offset, then zero shows "closing" and the board asks again
  const server = () => f.now() + 5000;
  data = { get now() { return new Date(server()).toISOString(); }, auction: { status: 'live', phase: 'r1', lot_state: 'bidding', lot_ends_at: new Date(server() + 15000).toISOString() } };
  await live.refresh();
  ok('clock: the offset comes from the server time', Math.abs(live.state.offset - 5000) < 5, live.state.offset);
  ok('clock: 15 s left, then 4 s after 11 s', clockOf(data, live.srvNow()).left === 15 && clockOf(data, live.srvNow() + 11000).left === 4);
  calls = 0; await f.advance(15000 + 600);
  ok('clock: one extra look when it ends', calls >= 1, calls);
  ok('clock: at zero it is closing', clockOf(data, live.srvNow()).closing && clockOf(data, live.srvNow()).left === 0);
  calls = 0; await f.advance(9000);
  ok('clock: while closing the poll is fast', calls === 3, calls);
  ok('clock: a paused clock stands still', clockOf({ auction: { status: 'paused', phase: 'pick', pick_ends_at: new Date(60000).toISOString(), paused_at: new Date(10000).toISOString() } }, 1e12).left === 50);
  calls = 0; live.stop(); await f.advance(600000);
  ok('live: stop leaves no timer and no subscription', f.pending() === 0 && calls === 0 && unsubbed === 2, `${f.pending()} ${calls} ${unsubbed}`);
}

// ---------------- season choice and events
{
  const seasons = [{ id: 'a', slug: 's1' }, { id: 'b', slug: 's2' }, { id: 'c', slug: 's3' }];
  const au = (season_id, status, created_at, ended_at = null) => ({ season_id, status, created_at, ended_at });
  ok('season: ?season= takes a slug or an id', pickSeason(seasons, [], 's2') === 'b' && pickSeason(seasons, [], 'c') === 'c' && pickSeason(seasons, [], 'zz') === null);
  ok('season: a running auction first, then a ready one, then the latest done', pickSeason(seasons, [au('a', 'ready', '3'), au('b', 'paused', '1'), au('c', 'done', '2', '9')]) === 'b'
    && pickSeason(seasons, [au('a', 'ready', '3'), au('c', 'done', '2', '9')]) === 'a' && pickSeason(seasons, [au('a', 'done', '1', '5'), au('c', 'done', '0', '9')]) === 'c');
  const b = captured.sold;
  ok('events: a new sale and a new no-bid are moments; the same data is not', eventOf({ ...b, sales: b.sales.slice(0, -1) }, b, 0)?.kind === 'sale' && eventOf(b, b, 0) === null
    && eventOf(captured.bidding, { ...captured.unsold, sales: captured.bidding.sales }, 0)?.kind === 'unsold' && eventOf(null, b, Date.parse(b.auction.lot_closed_at) + 60000) === null);
}

// ---------------- the page
function page(store, query) {
  const dom = new JSDOM('<!DOCTYPE html><div id="board"></div>', { url: 'http://localhost/board.html' + query, pretendToBeVisual: true });
  const win = dom.window, active = new Set(), errors = [];
  for (const [set, clear] of [['setTimeout', 'clearTimeout'], ['setInterval', 'clearInterval']]) {
    const s = win[set].bind(win), c = win[clear].bind(win);
    win[set] = (f, ms) => { const id = s((...a) => { if (set === 'setTimeout') active.delete(id); f(...a); }, ms); active.add(id); return id; };
    win[clear] = id => { active.delete(id); c(id); };
  }
  win.addEventListener('error', e => errors.push(e.message));
  const root = win.document.getElementById('board');
  const app = mountBoard(root, { store, params: new win.URLSearchParams(query), win });
  return { win, root, app, active, errors, $: s => root.querySelector(s), all: s => [...root.querySelectorAll(s)],
    async show(d) { store.data = d; await app.live.refresh(); await new Promise(r => setTimeout(r, 5)); } };
}
const stub = extra => ({ data: null, listeners: 0,
  async listSeasons() { return [{ id: sid, slug: 's9' }]; },
  async auctionList() { return [{ season_id: sid, status: 'live', created_at: '1' }]; },
  async auctionBoard() { return this.data && structuredClone(this.data); },
  auctionListen(s, f, st) { this.listeners++; st(true); return () => { this.listeners--; }; },
  ...extra });
const statsRow = { person_id: captured.bidding.lot.person_id, ratings: { lichess: { rapid: { r: 1987 } }, chesscom: { rapid: { r: 1500, best: 1600 } } },
  summary: { total_games: 10, score: { w: 5, d: 1, l: 4, score_pct: 55 }, phases: { short_le20: { g: 2, score_pct: 50 } } },
  recent: [{ result: 'w', opp: EVIL, colour: 'white' }], tags: [{ k: 'x', text: EVIL, good: true }] };
for (const mode of ['', '?mode=tv']) {
  const errs = [];
  const realError = console.error; console.error = (...a) => errs.push(a.join(' '));
  let statCalls = 0;
  const store = stub({ async playerStats(ids) { statCalls++; return ids.includes(statsRow.person_id) ? [statsRow] : []; } });
  store.data = captured.ready;
  const p = page(store, mode);
  await p.app.ready;
  const bad = [];
  for (const k of want) {
    await p.show(captured[k]);
    const text = p.root.textContent;
    if (p.$('#main').hidden || !p.all('#teams .team').length || /undefined|NaN|\[object/.test(text)) bad.push(k);
    if (p.root.querySelector('script, img[onerror]')) bad.push(k + ' unescaped');
  }
  const name = mode || 'desk';
  ok(`page ${name}: every state renders without errors and names stay text`, !bad.length && !errs.length && !p.errors.length && p.root.textContent.includes('<script>x</script>'), `${bad} ${errs[0] || ''} ${p.errors[0] || ''}`);
  await p.show(captured.bidding);
  ok(`page ${name}: the stats panel shows for the player on the block, loaded once per season`, !!p.$('#stage .pstats') && p.$('#stage .pstats').textContent.includes('1987') && statCalls === 1, String(statCalls));
  ok(`page ${name}: the clock runs locally`, /^\d+$|Closing/.test(p.$('[data-digits]').textContent) && p.all('.squares i').length === 15);
  await p.show(captured.pick);
  ok(`page ${name}: the pick round shows the turn and the players left`, p.$('#stage .order [aria-current]') != null && p.all('#stage .left li').length > 0);
  await p.show(captured.done);
  ok(`page ${name}: done shows final squads and records`, p.all('.records li').length === 6 && p.all('#teams .squad li').length === 48);
  ok(`page ${name}: no bid or host action`, !p.all('button').some(x => /\bbid\b|start|pause|resume|next player|undo|^pick$/i.test(x.textContent)));
  if (!mode) {
    p.$('#teams .tbtn').click();
    ok('page desk: a team opens its squad and wallets', p.$('#detail-body').textContent.includes('Captain') && p.all('#detail-body tbody tr').length === 6);
    p.$('#detail-body .plink').click();
    ok('page desk: a player opens the detail', p.$('#detail-body h2') != null && p.$('#detail-body').textContent.includes('Team'));
    const sel = p.$('#filters select[name=pot]'); sel.value = 'A'; sel.dispatchEvent(new p.win.Event('change', { bubbles: true }));
    const rows = p.all('#table tbody tr').length;
    ok('page desk: the sales table filters by pot', rows === captured.done.sales.filter(x => x.pot === 'A').length, String(rows));
    p.$('#table [data-sort=price]').click();
    ok('page desk: and sorts', p.$('#table th[aria-sort=descending]').textContent.startsWith('Price'));
    ok('page desk: a link opens the TV view', p.$('.tvlink')?.getAttribute('href').includes('mode=tv'));
  } else ok('page tv: the document is marked as TV', p.win.document.documentElement.classList.contains('tv'));
  await p.show({ ...captured.sold, sales: captured.sold.sales.slice(0, -1) });
  await p.show(captured.sold);
  ok(`page ${name}: a sale shows the sold moment`, !p.$('#moment').hidden && /Sold|Picked/.test(p.$('#moment').textContent));
  p.app.stop();
  ok(`page ${name}: teardown leaves no timer and no subscription`, p.active.size === 0 && store.listeners === 0, `${p.active.size} ${store.listeners}`);
  console.error = realError;
}
{
  const p = page(stub({ data: captured.bidding }), '');
  await p.app.ready;
  ok('page: without store.playerStats there is no stats panel', !p.$('.pstats'));
  p.app.stop();
  const missing = page(stub({ async auctionBoard() { throw Object.assign(new Error('Could not find the function'), { unavailable: true }); } }), '');
  await missing.app.ready;
  ok('page: a missing RPC gives a clear message', !missing.$('#notice').hidden && /not available yet/.test(missing.$('#notice').textContent) && missing.$('#main').hidden);
  missing.app.stop();
  const none = page(stub({ async auctionList() { return []; } }), '');
  await none.app.ready;
  ok('page: no auction gives a clear message', /No auction yet/.test(none.$('#notice').textContent));
  none.app.stop();
  const store = stub({ data: captured.bidding });
  const lost = page(store, '');
  await lost.app.ready; await new Promise(r => setTimeout(r, 20));
  store.auctionBoard = async () => { throw new Error('offline'); };
  await lost.app.live.refresh();
  ok('page: a lost network shows Reconnecting with the age of the data', !lost.$('#conn').hidden && /Reconnecting, data \d+ s old/.test(lost.$('#conn').textContent) && !lost.$('#main').hidden);
  lost.app.stop();
}

// Real stats are fuller than a stub: long prices and long tags must have their own size and a part the TV view hides.
{
  const V = await import('../js/board-view.js'), full = { ratings: {}, summary: { total_games: 9, score: { w: 5, d: 1, l: 3, score_pct: 61.1 } }, recent: [],
    tags: [{ k: 'a', text: 'Strong in quick fights: 71% in games of 20 moves or fewer', good: true }, { k: 'b', text: '<b>9%</b> x', good: false }] };
  const html = V.statsPanel(full);
  ok('stats: the end of a tag can be hidden on TV', html.includes('Strong in quick fights: 71%<span class="tail"> in games of 20 moves or fewer</span>'));
  ok('stats: a split tag stays escaped', !html.includes('<b>9%') && html.includes('&lt;b&gt;9%<span class="tail">&lt;/b&gt; x</span>'));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
