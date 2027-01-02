// Tests for captains-call changes:
// 1. Back button present and working on every screen/page (signed-in, signed-out, register, reset-password, auction board).
// 2. Every signed-in registrant sees participating players' Lichess ID and base price in a season-by-season structure (mobile-friendly).
import { JSDOM } from 'jsdom';

let pass = 0, failed = 0;
const ok = (name, c, info = '') => { if (c) { pass++; console.log('PASS ' + name); } else { failed++; console.log('FAIL ' + name, info); } };

const w = new JSDOM('<!doctype html><body><header id="top"></header><nav id="nav"></nav><main id="app"></main><footer id="foot"></footer></body>', { url: 'http://localhost/#/season-4/home', pretendToBeVisual: true }).window;
for (const k of ['document', 'location', 'history', 'localStorage', 'Node', 'DOMParser', 'FormData', 'HTMLElement', 'Event']) Object.defineProperty(globalThis, k, { value: w[k], configurable: true, writable: true });
Object.assign(globalThis, { window: w, scrollY: 0, CSS: { escape: s => s } });
w.scrollTo = () => {};
w.HTMLElement.prototype.scrollIntoView = () => {};

const st = await import('../js/modules/state.js');
const { ui, $ } = await import('../js/modules/core.js');
const shell = await import('../js/modules/ui-shell.js');
const seeding = await import('../js/modules/entries-seeding.js');
const { demoStore } = await import('../js/data.js');
const boardView = await import('../js/board-view.js');

const demo = demoStore();
st.setStore(demo);
const nav = h => { history.replaceState(null, '', h); return shell.route(); };

// ---- 1. Back button on signed-out screens (Home, Rules, Gate, Register, Reset password)
demo.setActAs('guest');
await shell.boot();
ok('back: signed-out Home has a back button', !!$('#app button.back[data-act="back"]'));
await nav('#/rules');
ok('back: signed-out Rules has a back button', !!$('#app button.back[data-act="back"]'));
await nav('#/season-4/fixtures');
ok('back: signed-out visitor gate has a back button', !!$('#app button.back[data-act="back"]'));

ui.reg = true;
shell.render();
ok('back: Register screen has a back button', !!$('#app button.back[data-act="back"]'));
await shell.click('back');
ok('back: clicking Back on Register closes Register form', !ui.reg);

ui.resetPw = true;
shell.render();
ok('back: Reset password screen has a back button', !!$('#app button.back[data-act="back"]'));
await shell.click('back');
ok('back: clicking Back on Reset password closes Reset password form', !ui.resetPw);

// ---- 2. Back button on every signed-in screen & navigation history
const pDemo1 = demo.people().find(p => p.name === 'Demo Player 1');
demo.setActAs(pDemo1.id);
await shell.boot();

const playerViews = ['home', 'team', 'fixtures', 'table', 'players', 'boards', 'more', 'rules', 'guide', 'seasons'];
for (const v of playerViews) {
  await nav(`#/season-4/${v}`);
  ok(`back: signed-in player ${v} screen has a back button`, !!$('#app button.back[data-act="back"]'), v);
}

// Back navigation returns to previous screen in navStack
await nav('#/season-4/home');
await nav('#/season-4/fixtures');
await nav('#/season-4/seasons');
await shell.goBack();
ok('back: goBack from Seasons returns to Fixtures', location.hash.startsWith('#/season-4/fixtures'), location.hash);

// Admin setup screen also has a back button
demo.setActAs('admin');
await shell.boot();
await nav('#/season-4/setup');
ok('back: admin Setup screen has a back button', !!$('#app button.back[data-act="back"]'));

// Auction board (board.html) header includes a back link
const fakeBoard = {
  season: { name: 'Season 4', slug: 'season-4', team_size: 6, s_tier_count: 0 },
  auction: { status: 'ready', phase: 'r1', lot_no: 0, lot_state: 'idle', lot_leader: null, lot_price: null },
  teams: [], sales: [], unsold: [], bids: [], total_spend: 0, lot: null,
};
const bh = boardView.header(boardView.model(fakeBoard));
ok('back: auction board header has a back link to season auction', bh.includes('class="back"') && bh.includes('./#/season-4/auction'), bh);

// ---- 3. Season-by-season Lichess ID and base price for every signed-in registrant
demo.setActAs(pDemo1.id);
await shell.boot();
await nav('#/season-4/seasons');

const seasonsHtml = $('#app').innerHTML;
ok('players-by-season: section heading rendered for non-host registrant', seasonsHtml.includes('Players by season'));
ok('players-by-season: every season has its own expandable block',
  st.seasons.every(s => seasonsHtml.includes(`data-sp="${s.id}"`)),
  `seasons=${st.seasons.length}`);

// Current season (Season 4, upcoming/seeded) is open and shows Lichess ID + Base price
ok('players-by-season: mobile-friendly 3-col table headers present',
  seasonsHtml.includes('<th>Player</th><th>Lichess ID</th><th class="sp-bp">Base price</th>'));
const s4Rows = st.SP[st.LG.season.id]?.rows || [];
ok('players-by-season: Season 4 shows player Lichess IDs with lichess.org links',
  s4Rows.length > 0 && s4Rows.every(r => r.lichess) && seasonsHtml.includes(`https://lichess.org/@/${encodeURIComponent(s4Rows[0].lichess)}`) && seasonsHtml.includes(s4Rows[0].lichess),
  s4Rows[0]?.lichess);
ok('players-by-season: Season 4 shows base prices in lakh',
  /8L|6L|4\.5L|4L/.test(seasonsHtml));

// Seeding table also includes Lichess ID column
ok('seeding-table: seedTableHtml includes Lichess ID column',
  seasonsHtml.includes('<th>Lichess ID</th>'));

// Expanding another season (completed Season 2 / active Season 3) loads its participating players too
const s3 = st.seasons.find(s => s.slug === 'season-3');
await seeding.onSeasonPlayersToggle(s3.id);
const afterToggle = $('#app').innerHTML;
const s3Rows = st.SP[s3.id]?.rows || [];
ok('players-by-season: expanding another season loads its participating players with Lichess IDs',
  s3Rows.length > 0 && s3Rows.every(r => r.name && r.lichess) && afterToggle.includes(s3Rows[0].lichess),
  `s3Rows=${s3Rows.length}`);

// Signed-out visitor does NOT see Players by season
demo.setActAs('guest');
await shell.boot();
ok('players-by-season: hidden for signed-out visitors', seeding.seasonPlayersSection() === '');

// ---- 4. Regression tests for review findings
const { mountBoard } = await import('../js/board.js');

// 4a. Board with no auction keeps its Back link
{
  const root = document.createElement('div');
  document.body.append(root);
  const noAucStore = { listSeasons: async () => [], auctionList: async () => [], auctionBoard: async () => null };
  const b = mountBoard(root, { store: noAucStore, params: new URLSearchParams(), win: w });
  await new Promise(r => setTimeout(r, 30));
  ok('regression: board with no auction keeps Back link in #hdr',
    !!root.querySelector('#hdr a.back') && /No auction yet/.test(root.querySelector('#notice')?.textContent || ''));
  b.stop();
  root.remove();
}

// 4b. Toggling another season does not erase a half-typed form on Seasons
demo.setActAs('admin');
await shell.boot();
await nav('#/season-4/seasons');
const nameInput = $('#newname');
nameInput.value = 'Season 99 Draft';
const s2 = st.seasons.find(s => s.slug === 'season-2');
await seeding.onSeasonPlayersToggle(s2.id);
ok('regression: opening a season keeps half-typed new-season form intact',
  $('#newname')?.value === 'Season 99 Draft' && (st.SP[s2.id]?.rows?.length || 0) > 0 && document.querySelector(`details.sp-sec[data-sp="${s2.id}"] .sp-tbl`) !== null);

// 4c. Leaving and returning to Seasons while a load is in flight awaits the promise and renders rows (not stuck on Loading)
{
  let release;
  const orig = demo.seasonPlayers.bind(demo);
  st.setStore(new Proxy(demo, {
    get: (t, k) => (k === 'seasonPlayers' ? async sid => { await new Promise(r => (release = r)); return orig(sid); } : typeof t[k] === 'function' ? t[k].bind(t) : t[k]),
  }));
  st.setSP({});
  const firstNav = nav('#/season-4/seasons');
  await new Promise(r => setTimeout(r, 10));
  const secondNav = nav('#/season-4/home').then(() => nav('#/season-4/seasons'));
  await new Promise(r => setTimeout(r, 10));
  release?.();
  await Promise.all([firstNav, secondNav]);
  const s4Det = document.querySelector(`details.sp-sec[data-sp="${st.LG.season.id}"]`);
  ok('regression: returning to Seasons awaits in-flight load and renders players',
    !!s4Det && !s4Det.innerHTML.includes('Loading players') && !!s4Det.querySelector('table.sp-tbl'));
  st.setStore(demo);
}

// 4d. seasonPlayers error shows notice bad and retries cleanly on next load
{
  let failOnce = true;
  const orig = demo.seasonPlayers.bind(demo);
  st.setStore(new Proxy(demo, {
    get: (t, k) => (k === 'seasonPlayers' ? async sid => { if (failOnce) { failOnce = false; throw new Error('network down'); } return orig(sid); } : typeof t[k] === 'function' ? t[k].bind(t) : t[k]),
  }));
  st.setSP({});
  await nav('#/season-4/seasons');
  ok('regression: seasonPlayers error shows error notice', $('#app').innerHTML.includes('network down') && $('#app').innerHTML.includes('notice bad'));
  await seeding.loadSeasonPlayers(st.LG.season.id);
  ok('regression: seasonPlayers retries after error and loads rows', (st.SP[st.LG.season.id]?.rows?.length || 0) > 0);
  st.setStore(demo);
}

// 4e. Blocked Back (open dialog) clears navGoingBack so next navigation pushes normally
{
  shell.navStack.length = 0;
  await nav('#/season-4/home');
  await nav('#/season-4/fixtures');
  const dlg = document.createElement('dialog');
  dlg.setAttribute('open', '');
  document.body.append(dlg);
  await shell.goBack();
  await shell.route(); // blocked by open dialog, must clear navGoingBack
  dlg.remove();
  await nav('#/season-4/table');
  const bases = shell.navStack.map(h => h.split('?')[0]);
  ok('regression: blocked Back preserves full navStack and pushes next navigation',
    bases.length === 3 && bases[0] === '#/season-4/home' && bases[1] === '#/season-4/fixtures' && bases[2] === '#/season-4/table',
    bases.join(' -> '));
}

// 4f. reload() + render() (focus refresh) and act() on Seasons keep Players by season loaded
{
  await nav('#/season-4/seasons');
  await shell.reload();
  shell.render();
  const det1 = document.querySelector(`details.sp-sec[data-sp="${st.LG.season.id}"]`);
  ok('regression: reload() + render() on Seasons keeps players loaded (not stuck on Loading)',
    !!det1 && !det1.innerHTML.includes('Loading players') && (st.SP[st.LG.season.id]?.rows?.length || 0) > 0 && !!det1.querySelector('table.sp-tbl'));
  await shell.act(async () => {});
  const det2 = document.querySelector(`details.sp-sec[data-sp="${st.LG.season.id}"]`);
  ok('regression: act() on Seasons keeps players loaded (not stuck on Loading)',
    !!det2 && !det2.innerHTML.includes('Loading players') && (st.SP[st.LG.season.id]?.rows?.length || 0) > 0 && !!det2.querySelector('table.sp-tbl'));
}

// ---- 5. Signed-out Home "Need help signing in?" block
{
  demo.setActAs('guest');
  await shell.boot();
  await nav('#/home');
  const helpDet = $('details.signin-help');
  ok('signin-help: signed-out Home shows Need help signing in? block closed by default',
    !!helpDet && !helpDet.open && /Need help signing in\?/.test(helpDet.textContent) && /Telegram group/.test(helpDet.textContent));

  demo.setActAs(pDemo1.id);
  await shell.boot();
  await nav('#/season-4/home');
  ok('signin-help: signed-in Home does not show Need help signing in? block', !$('details.signin-help'));
}

console.log(`\nTOTAL ${pass + failed}  PASS ${pass}  FAIL ${failed}`);
if (failed) process.exit(1);
