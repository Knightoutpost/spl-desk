// The auction board (board.html): a read-only screen of the live auction. It never bids and never runs a host action.
import { esc } from './fmt.js';
import { createLive, clockOf } from './board-live.js';
import * as V from './board-view.js';

const UNAVAILABLE = 'The live board is not available yet. The database update for it (migration 041) has not run.';
export const MOMENT_MS = 4000, TICK_MS = 250, IDLE_MS = 3000;

// The season to show: ?season= (slug or id); else the newest auction that is ready, live or paused; else the latest finished one.
export function pickSeason(seasons, auctions, want) {
  if (want) return seasons.find(s => s.slug === want || s.id === want)?.id || null;
  const newest = (list, k) => [...list].sort((a, b) => String(b[k] || '').localeCompare(String(a[k] || '')))[0]?.season_id || null;
  const open = auctions.filter(a => a.status !== 'done');
  const running = open.filter(a => a.status !== 'ready');
  return newest(running.length ? running : open, 'created_at') || newest(auctions, 'ended_at');
}

const SHELL = `
  <a class="skip" href="#stage">Skip to the player on the block</a>
  <header class="top" id="hdr"><a class="back" href="./">← Back</a></header>
  <p class="conn" id="conn" role="status" hidden></p>
  <div class="notice" id="notice" role="alert" hidden></div>
  <main id="main" hidden>
    <section class="stage" id="stage" aria-label="Player on the block"></section>
    <section class="panel chart" id="chart" aria-label="Bids of this lot"></section>
    <section class="panel bids" id="feed" aria-label="Feed"></section>
    <section class="panel profile-band" id="profile" aria-label="Player profile"></section>
    <section class="panel buys" id="buys" aria-label="Top buys"></section>
    <section class="panel pots" id="pots" aria-label="Pots"></section>
    <section class="records-wrap" id="records" aria-label="Records"></section>
    <section class="teams" id="teams" aria-label="Teams"></section>
    <section class="panel spend desk" id="spend" aria-label="Spend by team"></section>
    <section class="panel sales desk" aria-label="All sales">
      <h3>All sales</h3>
      <form class="filters" id="filters">
        <label>Search<input type="search" name="text" autocomplete="off" placeholder="Player or team"></label>
        <label>Team<select name="team"></select></label>
        <label>Pot<select name="pot"></select></label>
      </form>
      <div class="scroll" id="table"></div>
    </section>
  </main>
  <div class="moment" id="moment" role="status" hidden></div>
  <dialog id="detail" aria-label="Details"><form method="dialog"><button class="close">Close</button></form><div id="detail-body"></div></dialog>
  <button type="button" class="fs" id="fs" hidden>Full screen</button>
  <p class="vh" id="say" role="status"></p>`;

export function mountBoard(root, { store, params, win = window }) {
  const doc = root.ownerDocument, tv = params.get('mode') === 'tv', want = params.get('season');
  const ac = new win.AbortController(), on = (t, ev, fn) => t.addEventListener(ev, fn, { signal: ac.signal });
  doc.documentElement.classList.toggle('tv', tv);
  root.innerHTML = SHELL;
  const $ = id => root.querySelector('#' + id);
  const html = new Map();
  const ui = { q: { sort: 'lot', dir: -1, text: '', team: '', pot: '' }, open: null };
  let sid = null, M = null, stats = new Map(), statsFor = null, profiles = new Map(), profilesFor = null, tickTimer = null, momentTimer = null, idleTimer = null, wake = null, prev = null, said = '', live = null;

  // Writes a region only when its content changes, and keeps the keyboard focus on the same control.
  const put = (id, s) => {
    if (html.get(id) === s) return;
    const el = $(id), f = el.contains(doc.activeElement) ? doc.activeElement.dataset.k : null;
    html.set(id, s); el.innerHTML = s;
    if (f) [...el.querySelectorAll('[data-k]')].find(x => x.dataset.k === f)?.focus();
  };

  async function fetchBoard() {
    if (!sid) {
      const [seasons, auctions] = await Promise.all([store.listSeasons(), store.auctionList()]);
      sid = pickSeason(seasons, auctions, want);
      if (!sid) return null;
      live?.resubscribe();
    }
    const d = await store.auctionBoard(sid);
    if (!d) sid = null;   // the auction was removed: choose again
    return d;
  }

  // Player stats load once per season. Without the method or a row, the panel stays hidden.
  async function loadStats(d) {
    if (!store.playerStats || statsFor === d.season.id) return;
    statsFor = d.season.id; stats = new Map();
    const ids = [...new Set([...d.sales, ...d.unsold, ...d.teams.flatMap(t => t.players)].map(x => x.person_id).concat(d.lot?.person_id || []))];
    try {
      const rows = await store.playerStats(ids);
      stats = new Map((rows || []).map(r => [r.person_id, r]));
      if (live && M) draw();
    } catch { /* no stats: the panel stays hidden */ }
  }

  // Graphical player profiles load once per season (desk mode only): Supabase player_profiles first, local JSON fallback.
  async function loadProfiles(d) {
    const slug = d.season?.slug;
    if (tv || profilesFor === d.season.id) return;
    profilesFor = d.season.id; profiles = new Map();
    const ids = [...new Set([...d.sales, ...d.unsold, ...d.teams.flatMap(t => t.players)].map(x => x.person_id).concat(d.lot?.person_id || []))];
    try {
      if (store.playerProfiles && ids.length) {
        const rows = await store.playerProfiles(ids);
        if (rows?.length) {
          profiles = new Map(rows.map(r => [r.person_id, r.profile]));
          if (live && M) draw();
          return;
        }
      }
      if (slug && typeof win.fetch === 'function') {
        const r = await win.fetch(`data/${encodeURIComponent(slug)}-profiles.json`);
        if (!r?.ok) return;
        const j = await r.json();
        profiles = new Map(Object.entries(j?.profiles || {}));
        if (live && M) draw();
      }
    } catch { /* no profiles available for this season */ }
  }

  function draw() {
    const d = M.d, root_ = doc.documentElement;
    for (const s of ['ready', 'bidding', 'between', 'unsold', 'pick', 'paused', 'done']) root_.classList.toggle('st-' + s, M.state === s);
    root_.classList.toggle('r2', d.auction.phase === 'r2' && M.state !== 'done');
    root_.classList.toggle('many', d.teams.length > 6);
    root_.classList.toggle('big', M.half * 2 > 6);
    root.style.setProperty('--cols', d.teams.length > 6 ? Math.ceil(d.teams.length / 2) : d.teams.length || 1);
    root.style.setProperty('--squad', M.half * 2);
    put('hdr', V.header(M) + (tv ? '' : `<a class="proflink" href="profiles.html?season=${esc(encodeURIComponent(d.season.slug))}">Player profiles</a><a class="tvlink" href="?${esc(new win.URLSearchParams({ season: d.season.slug, mode: 'tv', ...(params.get('demo') ? { demo: params.get('demo') } : {}) }).toString())}">TV view</a>`));
    put('stage', M.state === 'done' ? '' : V.stage(M, d.lot && stats.get(d.lot.person_id)));
    put('chart', M.state === 'done' || M.state === 'ready' ? '' : V.chart(M));
    put('feed', M.state === 'done' ? '' : V.feed(M, !tv ? 50 : M.state === 'pick' ? 9 : d.teams.length > 6 ? 4 : 5));
    put('profile', tv || M.state === 'done' || M.state === 'ready' || M.a.phase === 'pick' || !d.lot ? '' : V.profileStage(profiles.get(d.lot.person_id)));
    put('buys', V.topBuys(M, M.state === 'done' ? 8 : 5));
    put('pots', M.state === 'done' ? '' : V.pots(M));
    put('records', M.state === 'done' ? V.records(M) : '');
    put('teams', V.teams(M));
    if (!tv) {
      const o = V.filterOptions(M), f = $('filters');
      for (const k of ['team', 'pot']) {
        const sel = f.elements[k];
        if (html.get('f-' + k) !== o[k]) { html.set('f-' + k, o[k]); sel.innerHTML = o[k]; sel.value = ui.q[k]; }
      }
      put('spend', V.spend(M));
      put('table', V.salesTable(M, ui.q));
      if (ui.open && $('detail').open) paintDetail();
    }
    tick();
  }

  const detail = o => (o.team ? V.teamDetail(M, o.team) : V.playerDetail(M, o.player, stats.get(o.player), profiles.get(o.player)));
  function paintDetail() {
    if (!ui.open) return;
    const s = detail(ui.open);
    if (!s) return;
    put('detail-body', s);
    $('detail').classList.toggle('wide-profile', Boolean(ui.open.player && (profiles.has(ui.open.player) || stats.has(ui.open.player))));
  }

  function showMoment(ev) {
    const el = $('moment');
    win.clearTimeout(momentTimer);
    el.innerHTML = V.moment(M, ev); el.hidden = false;
    momentTimer = win.setTimeout(hideMoment, MOMENT_MS);
  }
  function hideMoment() { win.clearTimeout(momentTimer); momentTimer = null; const el = $('moment'); el.hidden = true; el.innerHTML = ''; }

  // Screen readers: price, leader and lot, never the clock.
  function speak() {
    const d = M.d, a = d.auction;
    const msg = M.state === 'bidding' || M.state === 'between' || M.state === 'unsold'
      ? d.lot ? `Lot ${a.lot_no}, ${d.lot.name}. ${a.lot_state === 'closed' ? (a.lot_result === 'nobid' ? 'No bid.' : 'Sold.') : a.lot_price == null ? 'No bid yet.' : `${M.name(a.lot_leader)} leads at ${a.lot_price / 1e5} lakh.`}` : ''
      : M.state === 'pick' ? `${M.name(a.pick_order?.[a.pick_turn - 1])} picks.` : M.state === 'paused' ? 'Auction paused.' : M.state === 'done' ? 'Auction complete.' : '';
    if (msg !== said) { said = msg; $('say').textContent = msg; }
  }

  function change(s) {
    const notice = $('notice');
    let text = '';
    if (s.error?.unavailable) text = UNAVAILABLE;
    else if (s.loaded && !s.data) text = want && !s.failing ? 'There is no auction for this season.' : 'No auction yet. This page updates by itself.';
    else if (!s.loaded && s.failing) text = 'The auction data does not load. Retrying.';
    notice.textContent = text; notice.hidden = !text;
    $('main').hidden = !s.data || !!s.error?.unavailable;
    if (!s.data) { M = null; prev = null; if (s.loaded) { put('hdr', '<a class="back" href="./">← Back</a>'); hideMoment(); } status(); return; }
    if (s.failing) { status(); return; }
    M = V.model(s.data);
    const sameSeason = prev && prev.season.id === s.data.season.id;
    const ev = V.eventOf(sameSeason ? prev : null, s.data, live.srvNow());
    // A new lot with a bid ends the moment of the lot before it.
    if (!ev && momentTimer && s.data.auction.lot_state === 'bidding' && s.data.bids.length) hideMoment();
    prev = s.data;
    draw();
    if (ev) showMoment(ev);
    speak();
    loadStats(s.data);
    loadProfiles(s.data);
  }

  // "Reconnecting", with the age of the data, when a request fails or Realtime is down.
  function status() {
    const s = live?.state, el = $('conn');
    if (!s) return;
    const age = Math.round((Date.now() - s.okAt) / 1000), bad = s.loaded && (s.failing || !s.connected);
    const text = bad ? `Reconnecting, data ${age < 90 ? age + ' s' : Math.round(age / 60) + ' min'} old` : '';
    if (el.textContent !== text) el.textContent = text;
    el.hidden = !bad;
  }

  // Every 250 ms: only the clock and the connection line.
  function tick() {
    status();
    const box = root.querySelector('[data-clock]');
    if (!box || !M) return;
    const c = clockOf(M.d, live.srvNow());
    if (!c) return;
    const digits = box.querySelector('[data-digits]');
    const text = c.closing ? 'Closing…' : String(Math.ceil(c.left));
    if (digits.textContent !== text) digits.textContent = text;
    const urgent = !c.paused && !c.closing && c.left <= 5;
    box.classList.toggle('urgent', urgent);
    box.classList.toggle('closing', c.closing);
    const lit = Math.ceil(c.left / c.total * 15);
    box.querySelectorAll('.squares i').forEach((el, i) => el.classList.toggle('on', i < lit));
  }

  function openDetail(o) {
    const s = detail(o);
    if (!s) return;
    ui.open = o; html.delete('detail-body');
    paintDetail();
    const dlg = $('detail');
    if (!dlg.open) { if (dlg.showModal) dlg.showModal(); else dlg.open = true; }
  }

  on(root, 'click', e => {
    if (e.target.closest('#fs')) { doc.documentElement.requestFullscreen?.().catch(() => {}); return; }
    if (e.target.id === 'detail') { $('detail').close?.(); return; }
    if (tv || !M) return;
    const b = e.target.closest('[data-player], [data-team], [data-sort]');
    if (!b) return;
    if (b.dataset.sort) {
      ui.q.dir = ui.q.sort === b.dataset.sort ? -ui.q.dir : ['name', 'team', 'pot', 'how'].includes(b.dataset.sort) ? 1 : -1;
      ui.q.sort = b.dataset.sort;
      put('table', V.salesTable(M, ui.q));
    } else openDetail(b.dataset.player ? { player: b.dataset.player } : { team: b.dataset.team });
  });
  const filter = e => {
    const el = e.target;
    if (!el.closest('#filters') || !M) return;
    ui.q[el.name] = el.value;
    put('table', V.salesTable(M, ui.q));
  };
  on(root, 'input', filter);
  on(root, 'change', filter);
  on(root, 'submit', e => { if (e.target.id === 'filters') e.preventDefault(); });

  async function keepAwake() {
    if (!tv || doc.visibilityState === 'hidden' || (wake && !wake.released)) return;
    try { wake = await win.navigator.wakeLock?.request('screen'); } catch { wake = null; }
  }
  // TV: the full screen button and the cursor hide together.
  function stir() {
    win.clearTimeout(idleTimer);
    doc.documentElement.classList.remove('idle');
    idleTimer = win.setTimeout(() => doc.documentElement.classList.add('idle'), IDLE_MS);
  }
  if (tv) {
    $('fs').hidden = !doc.documentElement.requestFullscreen;
    on(doc, 'mousemove', stir); on(doc, 'keydown', stir); on(doc, 'touchstart', stir);
    on(doc, 'fullscreenchange', () => { $('fs').hidden = !!doc.fullscreenElement; });
    stir();
  }

  live = createLive({
    fetch: fetchBoard,
    listen: store.auctionListen ? (changed, ok) => (sid ? store.auctionListen(sid, changed, ok) : null) : null,
    change,
    timers: win,
  });
  on(doc, 'visibilitychange', () => { if (doc.visibilityState === 'visible') { live.kick(); keepAwake(); } });
  on(win, 'online', () => live.kick());
  on(win, 'pageshow', e => { if (e.persisted) live.kick(); });
  tickTimer = win.setInterval(tick, TICK_MS);
  keepAwake();
  const ready = live.start();

  return {
    ready, live,
    stop() {
      live.stop(); ac.abort();
      win.clearInterval(tickTimer); win.clearTimeout(momentTimer); win.clearTimeout(idleTimer);
      wake?.release?.().catch(() => {});
    },
  };
}
