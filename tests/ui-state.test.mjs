// Screen state that must change together: the loaded season, long host actions and the auction screen.
// Each case once left the screen and the loaded data on different states (2027-01-01).
import { JSDOM } from 'jsdom';

let pass = 0, failed = 0;
const ok = (name, c, info = '') => { if (c) { pass++; console.log('PASS ' + name); } else { failed++; console.log('FAIL ' + name, info); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const w = new JSDOM('<!doctype html><body><header id="top"></header><nav id="nav"></nav><main id="app"></main><footer id="foot"></footer></body>', { url: 'http://localhost/#/season-4/setup', pretendToBeVisual: true }).window;
for (const k of ['document', 'location', 'history', 'localStorage', 'Node', 'DOMParser', 'FormData', 'HTMLElement', 'Event']) Object.defineProperty(globalThis, k, { value: w[k], configurable: true, writable: true });
Object.assign(globalThis, { window: w, scrollY: 0, CSS: { escape: s => s } });
w.scrollTo = () => {};
w.HTMLElement.prototype.scrollIntoView = () => {};

const st = await import('../js/modules/state.js'), { ui, $ } = await import('../js/modules/core.js'), shell = await import('../js/modules/ui-shell.js');
const au = await import('../js/modules/auction.js'), seeding = await import('../js/modules/entries-seeding.js'), { demoStore } = await import('../js/data.js');

// The demo store; hook[name] = async (original, ...args) replaces one call.
const demo = demoStore(), hook = {};
st.setStore(new Proxy(demo, { get: (t, k) => (typeof t[k] !== 'function' ? t[k] : (...a) => (hook[k] ? hook[k]((...b) => t[k](...b), ...a) : t[k](...a))) }));
demo.setActAs('admin');
const ids = Object.fromEntries((await demo.listSeasons()).map(s => [s.slug, s.id]));
const nav = h => { history.replaceState(null, '', h); return shell.route(); };
const offline = async () => { throw new Error('offline'); };
const loaded = () => st.LG.season.slug, shown = () => $('select[data-act="season"]').value;
await shell.boot();
ok('start: Season 4 is loaded', loaded() === 'season-4' && shown() === 'season-4');

// ---- the loaded season
hook.loadSeason = offline;
await nav('#/season-2/setup');
delete hook.loadSeason;
ok('season: a failed load keeps the old season in the menu, the address and the data', loaded() === 'season-4' && shown() === 'season-4' && location.hash.startsWith('#/season-4/'), location.hash);
await nav('#/season-2/setup');
ok('season: the next try loads it', loaded() === 'season-2' && shown() === 'season-2');

await nav('#/season-4/home');
hook.loadSeason = async (o, id) => { if (id === ids['season-2']) await sleep(60); return o(id); };
await Promise.all([nav('#/season-2/home'), sleep(10).then(() => nav('#/season-3/home'))]);
ok('season: a slow load does not replace the newer choice', loaded() === 'season-3' && shown() === 'season-3' && location.hash.startsWith('#/season-3/'), loaded() + location.hash);
await Promise.all([nav('#/season-2/home'), sleep(10).then(() => nav('#/season-3/home'))]);
ok('season: going back during a load returns to the first season', loaded() === 'season-3' && shown() === 'season-3', loaded());
await Promise.all([nav('#/season-2/home'), sleep(10).then(() => shell.reload())]);
ok('season: a refresh during a load does not cancel the choice', loaded() === 'season-2' && shown() === 'season-2', loaded());
await Promise.all([nav('#/season-4/home'), nav('#/season-4/rules')]);
ok('season: another tab during a load shows that tab when the season is there', loaded() === 'season-4' && ui.view === 'rules' && /Rules/.test($('#app').textContent));
delete hook.loadSeason;

ui.rc = { rows: [], summary: { teams: 8, players: 48 } }; ui.rcDone = true;
await nav('#/season-3/setup');
ok('season: a roster check of one season is not shown in another', !ui.rc && !ui.rcDone);

// ---- a long action and a season change
await nav('#/season-4/setup');
const calls = [], btn = document.createElement('button');
btn.dataset.armed = '1';
ui.impStale = false;
ui.impRows = ['impx1', 'impx2', 'impx3'].map(x => ({ name: x, lichess: x, email: '', errors: [] }));
hook.hostAddEntry = async (o, sid) => { calls.push(sid); await sleep(20); };
await Promise.all([seeding.click('impgo', btn), sleep(5).then(() => nav('#/season-3/setup'))]);
delete hook.hostAddEntry;
ok('import: every player goes to the season where the import started', calls.length === 3 && calls.every(x => x === ids['season-4']), calls.join());
await sleep(80);
ok('import: the message after a season change names the season it was for', /^3 players added to Season 4\.$/.test($('#toast p')?.textContent || ''), $('#toast p')?.textContent);

// A rating fetch that ends after a season change does not write its message for the new season.
await nav('#/season-4/setup');
hook.seedSaveRatings = async (o, ...a) => { await sleep(20); return o(...a); };
ui.seedMsg = '';
await Promise.all([seeding.click('seedfetch', document.createElement('button')), sleep(5).then(() => nav('#/season-3/setup'))]);
delete hook.seedSaveRatings;
ok('import: a rating message does not land on another season', !ui.seedMsg, ui.seedMsg);

await nav('#/season-4/setup');
let release;
hook.setEntrySelected = () => new Promise(r => (release = r));
const box = $('input[data-act="enttoggle"]:not([disabled])'), saving = seeding.change('enttoggle', box);
ok('pool: the checkboxes are disabled while one of them saves', [...document.querySelectorAll('input[data-act="enttoggle"]')].every(x => x.disabled));
release(); await saving;
delete hook.setEntrySelected;
ok('pool: the checkboxes work again after the save', !$('input[data-act="enttoggle"]').disabled);

// ---- the auction screen
const team = i => ({ team_id: 't' + i, idx: i, name: 'T' + i, captain_id: 'c' + i, captain: 'c', wallet_ab: 2e6, wallet_cd: 1e6, start_ab: 2e6, start_cd: 1e6, cnt: [1, 0, 0, 0], reserve_ab: 0, reserve_cd: 0, max_bid: 2e6, avg_rating: null, players: [] });
const auction = (price, o = {}) => ({
  auction: { status: 'live', phase: 'r1', lot_no: 1, lot_state: 'bidding', lot_price: price, lot_leader: price ? 't1' : null, lot_ends_at: new Date(Date.now() + 15000).toISOString(), seed_hash: 'h', version: price || 0, pick_no: 0, ...o },
  now: new Date().toISOString(), lot: o.status === 'done' ? null : { person_id: 'p', name: 'Lot player', lichess: 'x', rank: 1, rating: 1, pot: 'A', base: 800000, next_bid: price ? price + 25000 : 800000 },
  bids: [], teams: [team(1), team(2)], pots: [...'ABCD'].map(pot => ({ pot, left: 1, need: 0, spare: 1, bases: [1] })), unsold: [],
});
const live = (o, sid) => Promise.resolve(sid === ids['season-4'] ? cur : null), bid = () => $('.bidb')?.textContent;
let cur = auction(null);
hook.auctionState = live;
await nav('#/season-4/auction');
ok('auction: the bid button shows the base price', /8L/.test(bid()), bid());

// A price that arrives while someone types is drawn when the typing ends.
const field = document.createElement('input');
$('#app').append(field); field.focus();
cur = auction(900000);
await au.auctionPoll();
ok('auction: no redraw while someone types, the price still shows', /9\.25L/.test(bid()) && field.isConnected, bid());
field.blur();
await au.auctionPoll();
ok('auction: the missed price is drawn after the typing ends', /9\.25L/.test(bid()), bid());

// Late replies.
let late;
hook.auctionState = () => new Promise(r => (late = r));
const slow = au.auctionLoad();
hook.auctionState = live; cur = auction(950000);
await au.auctionLoad();
late(auction(900000)); await slow;
ok('auction: a late reply does not bring the old price back', st.AU.st.auction.lot_price === 950000);

hook.auctionState = (o, sid) => (sid === ids['season-4'] ? new Promise(r => (late = r)) : Promise.resolve(null));
const other = au.auctionLoad();
await nav('#/season-3/home');
late(auction(900000)); await other;
ok('auction: a late reply of another season is dropped', st.AU.sid === ids['season-3'] && !st.AU.st);

// The end of the auction: the season loads again, also when the first try fails.
hook.auctionState = live; cur = auction(900000);
await nav('#/season-4/auction');
cur = auction(null, { status: 'done', lot_state: null, seed: 'x' });
let loads = 0;
hook.loadSeason = offline;
await au.auctionPoll();
ok('auction: the end shows at once, also when the teams cannot be loaded', /Auction complete/.test($('#app').textContent) && !bid());
hook.loadSeason = (o, id) => { loads++; return o(id); };
await au.auctionPoll();
ok('auction: the next poll loads the teams', loads === 1, loads);
ok('auction: then the polling stops', au.AUT.sid === null);
delete hook.loadSeason;

// The first load fails: that is not "no teams yet".
await nav('#/season-3/home');
hook.auctionState = offline;
await nav('#/season-4/auction');
ok('auction: a failed first load says so', /could not be loaded/.test($('#app').textContent) && !/not created yet/.test($('#app').textContent));
hook.auctionState = live; cur = auction(900000);
await au.auctionPoll();
ok('auction: it recovers by itself', /9\.25L/.test(bid() || ''), bid());
au.auctionStop();

// A permanent error stops the polling and says why. A passing error keeps trying.
await nav('#/season-3/home');
let tries = 0;
hook.auctionState = async () => { tries++; throw Object.assign(new Error('Could not find the function auction_state'), { code: 'PGRST202' }); };
await nav('#/season-4/auction');
const n0 = tries;
ok('auction: a permanent error shows the reason and tells to reload', /could not be loaded: Could not find the function auction_state\. Reload the page/.test($('#app').textContent) && !/Trying again/.test($('#app').textContent), $('#app').textContent);
ok('auction: a permanent error stops the polling', au.AUT.sid === null);
await au.auctionPoll(); await au.auctionPoll();
ok('auction: no further load after a permanent error', tries === n0, tries + ' vs ' + n0);
for (const [name, e] of [['42501', { code: '42501' }], ['HTTP 403', { status: 403 }], ['unavailable', { unavailable: true }]]) ok('auction: permanent error kind ' + name, au.auPermanent(Object.assign(new Error('x'), e)));
ok('auction: a network error or a 503 is not permanent', !au.auPermanent(new Error('offline')) && !au.auPermanent(Object.assign(new Error('x'), { status: 503 })));
await nav('#/season-3/home');
hook.auctionState = async () => { throw Object.assign(new Error('busy'), { status: 503 }); };
await nav('#/season-4/auction');
ok('auction: a passing error keeps the polling running', au.AUT.sid === ids['season-4'] && /Trying again/.test($('#app').textContent));
au.auctionStop();

// A new price while an input has focus: price, leader and bid button change in place. The input stays.
hook.auctionState = live; cur = auction(null);
await nav('#/season-3/home');
await nav('#/season-4/auction');
const fld = document.createElement('input');
$('#app').append(fld); fld.value = 'my reason'; fld.focus(); fld.setSelectionRange(3, 5);
const btn0 = $('.bidb');
cur = auction(900000);
await au.auctionPoll();
ok('auction: a price that arrives during typing shows at once', /9\.25L/.test(bid()) && /Price 9L/.test($('.st-price').textContent), bid() + ' ' + $('.st-price')?.textContent);
ok('auction: the bid button carries the new amount', $('.bidb').dataset.amount === '925000');
ok('auction: the input, its value, caret and focus stay', fld.isConnected && document.activeElement === fld && fld.value === 'my reason' && fld.selectionStart === 3 && fld.selectionEnd === 5 && $('.bidb') === btn0);
fld.blur();
await au.auctionPoll();
ok('auction: the full redraw comes after the typing ends', $('.bidb') !== btn0 && /9\.25L/.test(bid()));
au.auctionStop();

console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
