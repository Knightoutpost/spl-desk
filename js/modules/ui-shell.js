// Module ui-shell (see .claude/MODULES.md). Split out of js/app.js on 2026-12-15 (issue #29).
import * as R from '../rules.js';
import { sanitizeHtml, isHtmlRules } from '../sanitize.js';
import { guideHtml } from '../guide.js';
import { store, me, seasons, LG, S, hosts, AU, noAuction, setMe, setSeasons, setLG, setS, setLoadedAt, setHosts, setEN, setSD, setVV, setSP, setAU } from './state.js';
import { $, esc, VIEWS, ui, active, ROUND_VIEWS, hasMock, pick, rl, dayLabel, deadline, roundDays, teamId, myTeam, emptySl, nextOpen, firstOpen, say, selOf, plural, teamDot, rankBadge } from './core.js';
import { loadVice, vRegister, vResetPassword, finishRegistration } from './identity-hosts.js';
import { tcText, tcMismatch, vSeasons, vSetup } from './seasons-setup.js';
import { loadEntries, entriesCard, benchCard, captainCard, loadSeasonPlayers } from './entries-seeding.js';
import { auctionHtml, auctionLoad, auctionRun, vAuction, auctionCard, auStatus, auOpen, auPill } from './auction.js';
import { statusNote, restsNote, penaltyText, vFixtures, vMock, slotTimes } from './fixtures-rounds.js';
import { statsLoad } from './player-stats.js';
import { resFor, vTeam, whiteBoards, legsText, coverageRule, vBoards } from './lineups-jokers.js';
import { vTable, vPlayers } from './results-standings.js';
import { vPlayoffs, playoffRules } from './playoffs.js';

// While a save runs: buttons and the player checkboxes (each one saves at once) are disabled, #app is aria-busy and the Save changes button says "Saving...".
export function busyState(on) {
  $('#app').setAttribute('aria-busy', on);
  for (const b of document.querySelectorAll('button[data-act]:not([data-act="toastx"]), input[data-act="enttoggle"]')) b.disabled = on;
  const sv = $('#pendbar [data-act="psave"]');
  if (sv && on) sv.textContent = 'Saving…';
}

export async function act(fn, okMsg) {
  if (ui.busy) return;
  ui.busy = true;
  // Read the focus before busyState disables the focused button: a disabled button drops focus to <body> (#18).
  const fk = focusKey();
  busyState(true);
  try { await fn(); if (okMsg) say(okMsg); ui.draft = {}; ui.formDirty = false; await reload(); }
  catch (e) { say(e.message || String(e), true); }
  ui.busy = false;
  busyState(false);
  render(fk);
}

// Season loads run one at a time, so a slow load can never overwrite a newer one. A call during a load starts one more
// pass after it, and every caller waits for the last pass. reload(slug) opens another season: ui.slug, LG and the data
// that belongs to it change together, and only when that season has loaded. After a failure the old season stays.
let wantSlug = null, again = false, running = null;
export const switching = () => (wantSlug ? running : null);
export function reload(slug = '') {
  if (slug) wantSlug = slug;
  again = true;
  running ||= loadPasses();
  return running;
}
async function loadPasses() {
  try {
    do {
      again = false;
      try { await loadPass(); } catch (e) { if (!again) throw e; }
    } while (again);
  } catch (e) {
    if (LG) ui.slug = LG.season.slug;
    throw e;
  } finally { running = null; wantSlug = null; }
}

// Shows season L (null = none). What belongs to another season goes at the same moment.
function setSeason(L) {
  if (!L || LG?.season.id !== L.season.id) {
    ui.r = -1; ui.draft = {};
    ui.rc = null; ui.rcDone = false; ui.impRows = null; ui.bpVals = null; ui.bpWarn = null; ui.seedMsg = ''; ui.ratingMsg = '';
    setEN({});
    setSD({ table: [], teams: [], check: [], offsets: null, log: [] });
    setVV({});
    setAU(noAuction());
  }
  ui.slug = L?.season.slug || '';
  setLG(L);
  if (!L) setS(null);
}

async function loadPass() {
  if (!me) {
    if (wantSlug || ui.slug) ui.wantedSlug = wantSlug || ui.slug;
    setSeasons([]);
    setSeason(null);
    return;
  }
  const list = await store.listSeasons();
  if (again) return;
  setSeasons(list);
  const targetSlug = wantSlug || ui.slug || ui.wantedSlug || '';
  if (ui.wantedSlug) ui.wantedSlug = '';
  const s = seasons.find(x => x.slug === targetSlug) || seasons.find(x => x.status === 'active') || seasons[0];
  if (!s) {
    setSeason(null);
    me.isAdmin = !!me.allSeasons;
    return;
  }
  const L = await store.loadSeason(s.id);
  if (again) return;
  setSeason(L);
  setLoadedAt(Date.now());
  // Organizers (hosts.permanent) are hosts of every season; a season host only of his own season.
  if (me) me.isAdmin = !!me.allSeasons || (me.hostSeasons || []).includes(LG.season.id);
  if (ui.t >= LG.teams.length) ui.t = 0;
  // An upcoming season opens on its open mock round; otherwise on the league round in progress.
  if (ui.r < 0) {
    const m = LG.mock.fixtures.findIndex((_, k) => R.roundStatus(LG.mock, k) === 'active');
    ui.mock = (LG.season.status === 'setup' && m >= 0) || (!LG.fixtures.length && hasMock());
    ui.r = ui.mock ? Math.max(0, m) : -1;
  }
  if (ui.mock && !hasMock()) { ui.mock = false; ui.r = -1; }
  pick();
  if (ui.r < 0 || ui.r >= S.fixtures.length) ui.r = S.fixtures.length ? firstOpen() : 0;
  await loadEntries();
  if (again) return;
  if (LG.season.status === 'setup' || ui.view === 'auction') await auctionLoad().catch(() => {}); else setAU({ ...AU, st: null, sig: '' });
  if (again) return;
  await loadVice();
  statsLoad();   // not awaited: stats never hold up the screen or a bid
}

// ------------------------------------------------------------------ header

const DEMO_BAR_KEY = 'spl-demo-bar';
let demoBarOpen = null;
let booted = false;
export function isDemoBarOpen() {
  if (demoBarOpen == null) {
    try { demoBarOpen = localStorage.getItem(DEMO_BAR_KEY) === '1'; } catch { demoBarOpen = false; }
  }
  return demoBarOpen;
}
export function setDemoBarOpen(on) {
  demoBarOpen = !!on;
  try { localStorage.setItem(DEMO_BAR_KEY, demoBarOpen ? '1' : '0'); } catch { /* private mode */ }
}

export function header() {
  if (me) ui.signinOpen = false;
  const live = !!me && auStatus() === 'live';
  const open = store.demo && isDemoBarOpen();
  const authBtn = store.demo
    ? `<button type="button" class="ghost sm hd-btn" data-act="demotoggle" aria-expanded="${open}" aria-controls="demo-bar">Demo ${open ? '▴' : '▾'}</button>`
    : me
      ? `<button type="button" class="ghost sm hd-btn" data-act="signout">Sign out</button>`
      : `<button type="button" class="sm hd-btn" data-act="signintoggle" aria-expanded="${!!ui.signinOpen}" aria-controls="signin-bar">Sign in</button>`;
  const demoBar = open
    ? `<div class="hd-sub-wrap"><div id="demo-bar" class="band hd-sub"><label class="hd-actas"><span>Act as</span><select data-act="actas"><option value="guest">Visitor (not signed in)</option><option value="admin"${store.actAs === 'admin' ? ' selected' : ''}>Host</option>${store.people()[0] ? `<option value="host:${store.people()[0].id}"${store.actAs.startsWith('host:') ? ' selected' : ''}>Host who plays (${esc(store.people()[0].name)})</option>` : ''}${
        store.people().map(p => `<option value="${p.id}"${store.actAs === p.id ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>${store.actAs === 'guest' ? '<button type="button" class="ghost sm hd-btn" data-act="register">Register</button>' : ''}</div></div>`
    : '';
  const signinBar = !store.demo && !me && ui.signinOpen
    ? `<div class="hd-sub-wrap"><div id="signin-bar" class="band hd-sub">${ui.forgotPw
      ? `<form class="who hd-signin" data-form="forgotpw"><input type="email" name="email" required placeholder="Your email" aria-label="Email" autocomplete="email"><button class="sm">Send password reset link</button><button type="button" class="ghost sm" data-act="forgottoggle">Back to sign in</button><span class="note">Reset works only for a registered email. Hosts list entry is not an account: register first.</span></form>`
      : `<form class="who hd-signin" data-form="signin"><input type="email" name="email" required placeholder="Email" aria-label="Email" autocomplete="email"><input type="password" name="password" required placeholder="Password" aria-label="Password" autocomplete="current-password"><button class="sm">Sign in</button><button type="button" class="ghost sm" data-act="forgottoggle">Forgot password?</button><button type="button" class="ghost sm" data-act="register">New player? Register</button></form>`}</div></div>`
    : '';
  const liveBar = live && ui.view !== 'auction'   // the auction page itself needs no live link (mobile review: space above the lot)
    ? `<div class="hd-sub-wrap"><div class="band hd-live-bar"><a class="hd-live" href="${href('auction')}"${ui.view === 'auction' ? ' aria-current="page"' : ''}><span class="hd-dot" aria-hidden="true"></span>Live auction</a></div></div>`
    : '';
  const sel = me && seasons.length
    ? `<select class="hd-sel" data-act="season" aria-label="Season">${seasons.map(s => `<option value="${esc(s.slug)}"${s.slug === ui.slug ? ' selected' : ''}>${esc(s.name)}${s.status === 'completed' ? ' (completed)' : s.status === 'setup' ? ' (upcoming)' : ' (in progress)'}</option>`).join('')}</select>`
    : '';
  // Compact app bar (UI-8, UI-9): brand + role, season select, auth/demo toggle on one line; demo act-as bar collapses.
  const mt = me && S ? myTeam() : null, capT = me && S ? S.teams.find(T => me.captainOf.includes(T.id)) : null;
  const role = !me ? 'Visitor' : me.allSeasons ? 'Organizer' : me.isAdmin ? 'Host' : capT ? (capT.captainId === me.personId ? 'Captain' : 'Vice-captain') : me.personId ? 'Player' : '';
  const subParts = [me ? me.name || me.email : null, mt != null ? S.teams[mt].name : capT?.name].filter(Boolean).map(esc);
  const sub = [...subParts, role ? `<span class="role-pill">${esc(role)}</span>` : ''].filter(Boolean).join(' · ');
  const brandLogo = `<img class="hd-logo-img" src="img/spl-logo.svg" alt="" width="34" height="34" aria-hidden="true">`;
  $('#top').innerHTML = `<div class="band hd"><div class="hd-id"><a class="hd-brand" href="${href('home')}">${brandLogo}<span>SPL Desk</span></a><p class="who-line">${sub}</p></div><div class="bar hd-bar">${sel}${authBtn}</div></div>${liveBar}${demoBar}${signinBar}`;
  if (!me) {
    const pubTabs = [
      ['home', 'Home', '<path d="M3 10.5L12 3l9 7.5"/><path d="M5 9.5V20h14V9.5"/>'],
      ['rules', 'Rules', MORE_SVG.rules],
    ];
    $('#nav').innerHTML = pubTabs.map(([v, label, svg]) => {
      const on = ui.view === v && !ui.reg && !ui.resetPw;
      return `<a href="#/${v}" class="${on ? 'on' : ''}"${on ? ' aria-current="page"' : ''}><svg class="nav-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${svg}</svg><span>${label}</span></a>`;
    }).join('');
    closeMoreMenu(false);
    return;
  }
  $('#nav').innerHTML = GROUPS.map(g => {
    const on = g.views.includes(ui.view);
    const dot = g.k === 'more' && live ? '<span class="nav-live" aria-hidden="true"></span><span class="vh"> (Live auction)</span>' : '';
    const moreAttr = g.k === 'more' ? ` id="nav-more" aria-haspopup="menu" aria-expanded="${!!ui.moreOpen}" aria-controls="more-menu"` : '';
    const chev = g.k === 'more' ? '<svg class="nav-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>' : '';
    return `<a href="${href(g.views[0])}"${moreAttr} class="${on ? 'on' : ''}"${on ? ' aria-current="page"' : ''}><i aria-hidden="true">${g.ic}</i><span>${g.label}</span>${chev}${dot}</a>`;
  }).join('');
  if (ui.moreOpen) syncMoreMenu(); else closeMoreMenu(false);
}

const MORE_SVG = {
  rules: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/>',
  guide: '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  seasons: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  auction: '<path d="M12 3v18"/><path d="M5 7l7-4 7 4"/><path d="M5 7l-2 7h4l-2-7z"/><path d="M19 7l-2 7h4l-2-7z"/>',
  setup: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  boards: '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/>',
  players: '<path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/>',
};
const mmIcon = v => `<span class="mm-ic" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${MORE_SVG[v] || MORE_SVG.rules}</svg></span>`;

export function closeMoreMenu(refocus = false) {
  ui.moreOpen = false;
  document.getElementById('more-menu')?.remove();
  const trig = document.getElementById('nav-more');
  if (trig) { trig.setAttribute('aria-expanded', 'false'); if (refocus) trig.focus(); }
}

export function syncMoreMenu() {
  if (typeof window === 'undefined' || !window.matchMedia?.('(min-width: 900px)').matches) return closeMoreMenu(false);
  const trig = document.getElementById('nav-more');
  if (!trig) return closeMoreMenu(false);
  const live = auStatus() === 'live';
  const moreItems = [
    ['rules', 'Rules', 'Tournament rules and season settings'],
    ['guide', 'Guide', 'How the app works for players and hosts'],
    ['seasons', 'Seasons', 'Every season, past and upcoming'],
    ...(AU.st ? [['auction', 'Auction', 'Live board, teams, pots and log']] : []),
    ...(me?.isAdmin ? [['setup', 'Setup', 'Season rules, entries, seeding, fixtures']] : []),
  ];
  const tableItems = [
    ['boards', 'Board coverage', 'Games per board for every player'],
    ['players', 'Player leaderboard', 'Board points and Hot form'],
  ];
  const row = ([v, t, d]) => `<a role="menuitem" class="mm-item${v === ui.view ? ' on' : ''}" href="${href(v)}"${v === ui.view ? ' aria-current="page"' : ''}>${mmIcon(v)}<span class="mm-tx"><b>${t}${v === 'auction' && live ? ` ${auPill('live')}` : ''}</b><span>${d}</span></span></a>`;
  let el = document.getElementById('more-menu');
  if (!el) { el = document.createElement('div'); el.id = 'more-menu'; el.setAttribute('role', 'menu'); el.setAttribute('aria-label', 'More menu'); document.body.append(el); }
  el.innerHTML = `<div class="mm-grp">More</div>${moreItems.map(row).join('')}<div class="mm-sep" role="separator"></div><div class="mm-grp">Table</div>${tableItems.map(row).join('')}`;
  const r = trig.getBoundingClientRect();
  const w = Math.min(310, window.innerWidth - 24);
  const left = Math.max(12, Math.min(r.right - w, window.innerWidth - w - 12));
  el.style.top = `${Math.round(r.bottom + 6)}px`;
  el.style.left = `${Math.round(left)}px`;
  trig.setAttribute('aria-expanded', 'true');
}

export function toggleMoreMenu() {
  if (ui.moreOpen) closeMoreMenu(false);
  else { ui.moreOpen = true; syncMoreMenu(); }
}

// ------------------------------------------------------------------ views

// Five buttons. Each button holds a group of views; a switch at the top of a group view picks one of them.
export const GROUPS = [
  { k: 'home', label: 'Home', ic: '⌂', views: ['home'] },
  { k: 'team', label: 'My team', ic: '♜', views: ['team'] },
  { k: 'fixtures', label: 'Fixtures', ic: '▦', views: ['fixtures', 'mock', 'playoffs'] },
  { k: 'table', label: 'Table', ic: '☰', views: ['table', 'players', 'boards'] },
  { k: 'more', label: 'More', ic: '⋯', views: ['more', 'rules', 'guide', 'seasons', 'auction', 'setup'] },
];
export const SHORT = { fixtures: 'League', mock: 'Mock rounds', playoffs: 'Playoffs', table: 'Teams', players: 'Players', boards: 'Board coverage', rules: 'Rules', guide: 'Guide', seasons: 'Seasons', auction: 'Auction', setup: 'Setup' };
export const groupOf = v => GROUPS.find(g => g.views.includes(v)) || GROUPS[0];
export const viewShown = v => (v !== 'setup' || !!me?.isAdmin) && (v !== 'mock' || hasMock()) && (v !== 'auction' || !!AU.st);
export const href = v => (!me ? `#/${v}` : `#/${esc(ui.slug)}/${v}`);
export function screenTitle(view = ui.view) {
  if (!me) return view === 'rules' ? 'Rules' : 'Home';
  const g = groupOf(view);
  return view === g.views[0] ? g.label : `${g.label} › ${SHORT[view] || VIEWS[view]}`;
}
// In-app navigation stack so the Back button on every screen returns to the previous screen reliably.
export const navStack = [];
let navGoingBack = false;
export function backFallback(view = ui.view) {
  if (!me) return '#/home';
  const g = groupOf(view);
  if (g.k === 'more' && view !== 'more') return href('more');
  if (g.k === 'fixtures' && view !== 'fixtures') return href('fixtures');
  if (g.k === 'table' && view !== 'table') return href('table');
  return href('home');
}
export function backBtn(label = '← Back') {
  return `<button type="button" class="back" data-act="back">${esc(label)}</button>`;
}
export function screenHead(view = ui.view) {
  const g = groupOf(view), moreSub = !!me && g.k === 'more' && view !== 'more';
  const label = navStack.length > 1 ? '← Back' : moreSub ? '← Back to More' : '← Back';
  return `<div class="band scr-head">${backBtn(label)}<h1 id="screen-title" tabindex="-1">${esc(screenTitle(view))}</h1></div>`;
}
export async function goBack() {
  if (ui.resetPw) { ui.resetPw = false; render(); return; }
  if (ui.reg) { ui.reg = false; render(); return; }
  if (me && !me.personId && !me.isAdmin) { if (history.length > 1) history.back(); return; }
  if (ui.view === 'rules' && ui.editRules) { ui.editRules = false; ui.rulesDraft = null; render(); return; }
  if (navStack.length > 1) {
    const target = navStack[navStack.length - 2];
    navGoingBack = true;
    if (location.hash === target) { navGoingBack = false; navStack.pop(); await route(); }
    else location.hash = target;
    return;
  }
  const fb = backFallback(ui.view);
  const curBase = (location.hash || '').split('?')[0];
  if (fb && fb !== curBase) {
    location.hash = fb;
  } else if (history.length > 1) {
    history.back();
  } else {
    window.scrollTo?.(0, 0);
  }
}
export function groupSwitch() {
  const vs = groupOf(ui.view).views.filter(v => v !== 'more' && viewShown(v));
  return vs.length > 1 && ui.view !== 'more' ? `<nav class="seg band" aria-label="${esc(groupOf(ui.view).label)}">${vs.map(v => `<a href="${href(v)}" class="${v === ui.view ? 'on' : ''}"${v === ui.view ? ' aria-current="page"' : ''}>${SHORT[v]}</a>`).join('')}</nav>` : '';
}

// Hours and minutes until a time, for deadlines: "2 h 26 min", or a date when it is days away.
export const until = t => { const m = Math.round((t - Date.now()) / 60000); return m < 0 ? null : m < 60 ? `${m} min` : m < 48 * 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : null; };
export const pill = (cls, txt) => `<span class="pill ${cls}">${esc(txt)}</span>`;
export const todo = (ic, title, sub, p, to, icCls = '') => `<a class="todo" href="${to}"><span class="ic${icCls ? ' ' + icCls : ''}" aria-hidden="true">${ic}</span><span class="tx"><b>${esc(title)}</b>${sub ? `<span>${esc(sub)}</span>` : ''}</span>${p}</a>`;
// The league round a person should look at: the first round that is not completed.
export const homeRound = () => { const k = LG.fixtures.findIndex((_, r) => R.roundStatus(LG, r) !== 'done'); return k < 0 ? LG.fixtures.length - 1 : k; };

export const aboutCard = () => `<article class="card about" aria-labelledby="about-spl-title">
  <div class="about-banner">
    <div class="about-hd">
      <img class="about-crest" src="img/spl-logo.svg" alt="" width="54" height="54" aria-hidden="true">
      <h3 id="about-spl-title">About SPL</h3>
    </div>
  </div>
  <div class="checker checker-card" aria-hidden="true"></div>
  <div class="about-body">
    <div class="about-story">
      <p>During the pandemic lockdowns, a group of friends in Mumbai started playing online chess and staying connected over a WhatsApp group. Word spread quickly and more players joined in — but chess is a game of skill, and before long individual results began to feel predictable.</p>
      <p>To spark fresh excitement, <strong>Krishna Kumar Parthasarthy</strong> proposed turning chess into a team event. Borrowing the spirit of the Indian Premier League (IPL), the tournament became the <strong>Shatranj Premier League (SPL)</strong>. Every new player brought friends along, and the community soon crossed 50 players — growing into full seasons with auctions and team matches fought over variable board points.</p>
      <p>Inspired by the Netflix series <em>The Queen&#39;s Gambit</em>, players began diving deeper into openings, tactics, and strategy. With every season, the games grew sharper and more fiercely contested — yet never lost the warmth, camaraderie, and friendship that started it all.</p>
      <p>Today, SPL brings together players of all age groups from cities across India and Sri Lanka, including a talented contingent from the <strong>Bangalore Chess Club</strong> who play regularly. As multi-team seasons outgrew what a WhatsApp group could comfortably host, we built <strong>SPL Desk</strong> to give the league a dedicated home on the web.</p>
    </div>
  </div>
</article>`;

export const visitorJoinCard = () => `<section class="card visitor-cta" aria-labelledby="visitor-join-title">
  <div class="vcta-content">
    <div class="vcta-body">
      <h3 id="visitor-join-title">Join the league or sign in</h3>
      <p class="vcta-copy">Sign in to view seasons, teams, fixtures and standings. New to SPL? Register to create your player account — you will get email and Telegram alerts when a new season opens, and if an ongoing season has closed registration you can join the replacement bench.</p>
    </div>
    <div class="row vcta-actions">
      <button type="button" data-act="register">Register as a player</button>
      ${store.demo ? '' : '<button type="button" class="ghost" data-act="signintoggle">Sign in</button>'}
      <a class="more" href="#/rules">Read tournament &amp; auction rules</a>
    </div>
    <details class="signin-help">
      <summary>Need help signing in?</summary>
      <ul>
        <li><b>New to SPL?</b> Select <b>Register as a player</b>. You need your name, email, a password of at least 8 characters, and your Lichess ID.</li>
        <li><b>Registered, but cannot sign in?</b> Open the confirmation link in your email first. Check the spam folder too.</li>
        <li><b>Forgot your password?</b> Select <b>Sign in</b>, then <b>Forgot password?</b>. This works only for an email that is already registered.</li>
        <li><b>Still stuck?</b> Ask a host in the league&#39;s Telegram group.</li>
      </ul>
    </details>
  </div>
  <div class="vcta-media" aria-hidden="true">
    <img src="img/spl-clubhouse.jpg" alt="" loading="lazy">
  </div>
</section>`;

export const vVisitorGate = () => `<section class="band home">
  <section class="card visitor-gate" aria-labelledby="visitor-gate-title">
    <h2 id="visitor-gate-title">Sign in to view league details</h2>
    <p class="sub">Season schedules, teams, standings and live auctions are visible only to registered members. Before signing in, you can read the SPL story and the tournament &amp; auction rules.</p>
    <div class="row">
      <button type="button" data-act="register">Register as a player</button>
      ${store.demo ? '' : '<button type="button" class="ghost" data-act="signintoggle">Sign in</button>'}
      <a class="more" href="#/home">Back to Home</a>
      <a class="more" href="#/rules">Read rules</a>
    </div>
  </section>
</section>`;

export const anyEntriesOpen = () => seasons.some(x => R.entriesOpenNow(x));
export const regClosedCard = (hasEntryCard = false) => (!hasEntryCard && !anyEntriesOpen()
  ? `<div class="card reg-closed"><h3>Registration closed</h3><p class="sub">No season is open for registration right now. Keep checking periodically for the next season.</p><div class="row"><button type="button" disabled aria-disabled="true">Registration closed</button></div></div>`
  : '');

export function postAuctionHomeCards() {
  if (!S || !S.teams.length || LG.fixtures.length || !me || auOpen()) return '';
  let out = '';
  const caps = S.teams.filter(T => me.captainOf.includes(T.id));
  if (caps.length) out += `<a class="card entry" href="${href('team')}"><h3>Rename your team &amp; appoint a vice-captain</h3><p class="sub">The auction is done. Open My team to name your team for this season and pick a vice-captain.</p></a>`;
  if (me.isAdmin) out += `<a class="card entry" href="${href('setup')}"><h3>Optional: run mock rounds</h3><p class="sub">The auction is complete. Decide whether to schedule optional mock practice rounds — preferred when there are many new entrants (no hard cap).</p></a>`;
  return out;
}

// Home of any other season: a link to each upcoming season with open entries.
export const otherEntriesCard = () => seasons.filter(x => x.slug !== ui.slug && R.entriesOpenNow(x))
  .map(x => `<a class="card entry" href="#/${esc(x.slug)}/home"><h3>Entries are open for ${esc(x.name)}</h3><p class="sub">Read the rules and join.</p></a>`).join('');

export function vHome() {
  if (!me) return `<section class="band home">${aboutCard()}${visitorJoinCard()}</section>`;
  const ec = entriesCard(), bc = benchCard();
  if (!LG.fixtures.length) return `<section class="band home">${aboutCard()}${statusNote()}<h2>${esc(LG.season.name)}</h2><p class="sub">No league fixtures yet.${hasMock() ? ' Mock rounds are open: see Fixtures.' : ''}</p>${otherEntriesCard()}${regClosedCard(!!ec || !!bc)}${bc}${auctionCard()}${ec}${captainCard()}${postAuctionHomeCards()}${S.teams.length ? miniTable(null) : ''}</section>`;
  const t = myTeam() ?? (me ? S.teams.findIndex(T => me.captainOf.includes(T.id)) : -1), mine = t != null && t >= 0 ? t : null;
  const r = homeRound();
  return `<section class="band home">${aboutCard()}${statusNote()}${otherEntriesCard()}${regClosedCard(!!ec || !!bc)}${bc}${auctionCard()}${ec}${captainCard()}${mine != null ? nextMatch(mine, r) : ''}${me ? todoCard(mine) : `<div class="card"><h3>Your tasks</h3><p class="sub">Sign in with your account email and password. Then this page lists your lineup, time windows and results, with deadlines.</p></div>`}
  ${roundList(r)}${miniTable(mine)}</section>`;
}

export function nextMatch(t, r) {
  const i = R.fixIdx(S, t, r), T = S.teams[t], days = roundDays(r);
  if (i < 0) return `<div class="card"><div class="k">${rl(r)}${days ? ' · ' + esc(days) : ''}</div><div class="big">${esc(T.name)} rests</div><p class="sub">No match, no lineup, no points this round.</p></div>`;
  const f = S.fixtures[r][i], o = f.h === t ? f.a : f.h, inn = S.submitted.has(t + '|' + r), rev = R.revealed(S, r), left = until(R.revealAt(S, r));
  const p = inn ? pill('ok', 'Lineup in') : rev ? pill('bad', 'Lineup late') : left ? pill('warn', `Lineup due in ${left}`) : pill('pri', `Lineup due ${deadline(r)}`);
  return `<a class="card next" href="${href('team')}"><div class="k">${rl(r)}${days ? ' · ' + esc(days) : ''}</div><div class="big">${teamDot(t)}${esc(T.name)} v ${teamDot(o)}${esc(S.teams[o].name)}</div><div class="row">${p}${pill('pri', 'Deadline 23:30 IST')}</div></a>`;
}

export function todoCard(mine) {
  const out = [], done = [];
  // Captain and vice-captain: the next lineup.
  S.teams.forEach((T, t) => {
    if (!me.captainOf.includes(T.id)) return;
    const r = nextOpen(t);
    if (r == null || R.roundStatus(S, r) === 'done') return;
    const i = R.fixIdx(S, t, r);
    if (i < 0) return;
    const rev = R.revealed(S, r), left = until(R.revealAt(S, r));
    out.push(todo('♜', `Submit the ${rl(r)} lineup${me.captainOf.length > 1 ? ` for ${T.name}` : ''}`, rev ? `The deadline has passed. ${penaltyText()}` : `Due by ${deadline(r)}.`,
      rev ? pill('bad', 'Late') : left ? pill('warn', `Due in ${left}`) : pill('pri', 'Open'), href('team'), rev ? 'ic-bad' : 'ic-warn'));
  });
  // Player: windows, game and result in the rounds being played.
  if (mine != null) LG.fixtures.forEach((_, r) => {
    if (R.roundStatus(S, r) === 'done') return;
    const i = R.fixIdx(S, mine, r), L = S.lineups[mine + '|' + r];
    if (i < 0 || !L) return;
    const b = L.b.indexOf(me.personId);
    if (b < 0) return;
    const f = S.fixtures[r][i], home = f.h === mine, oL = S.lineups[(home ? f.a : f.h) + '|' + r], oid = oL?.b[b], res = (S.results[r + '|' + i] || [])[b];
    const sl = S.slots[r + '|' + i + '|' + b] || emptySl(), n = sl[home ? 'h' : 'a'].filter(Boolean).length, ag = R.agree(sl);
    if (res) { done.push(todo('✓', `${rl(r)} result`, `Board ${b + 1}: ${resFor(res, home)}`, pill('ok', 'Done'), href('team'), 'ic-ok')); return; }
    if (!oid) { if (!n) out.push(todo('⏱', 'Give your time windows', `${rl(r)}, board ${b + 1}: ${n} of 3 saved`, pill('warn', 'Open'), href('team'), 'ic-info')); return; }
    if (ag.ok) out.push(todo('♞', `Play ${S.pm[oid]?.name}`, `${rl(r)}, board ${b + 1}: agreed ${dayLabel(r, ag.day)} at ${ag.at}`, pill('ok', 'Agreed'), href('team'), 'ic-ok'));
    else out.push(todo('⏱', 'Agree a start time', `${rl(r)}, board ${b + 1} v ${S.pm[oid]?.name}: ${n} of 3 windows saved. ${ag.t}`, pill('warn', 'Open'), href('team'), 'ic-info'));
    if (R.resultsOpen(S, r) && R.roundStatus(S, r) === 'active') out.push(todo('✎', `Record the ${rl(r)} result`, `Board ${b + 1} v ${S.pm[oid]?.name}. Results close at 23:00 IST on playing day 2.`, pill('vio', 'Open'), href('team'), 'ic-vio'));
  });
  // Hosts: missing lineups, missing results, round to close.
  if (me.isAdmin && active()) {
    const r = homeRound();
    if (R.roundStatus(S, r) === 'active') {
      const noL = S.fixtures[r].flatMap(f => [f.h, f.a]).filter(t => !S.submitted.has(t + '|' + r));
      const missing = S.fixtures[r].reduce((a, f, i) => { const Lh = S.lineups[f.h + '|' + r], La = S.lineups[f.a + '|' + r], res = S.results[r + '|' + i] || [];
        return a + (Lh && La ? S.season.bp.filter((_, b) => Lh.b[b] && La.b[b] && !res[b]).length : 0); }, 0);
      if (noL.length && R.revealed(S, r)) out.push(todo('!', `${noL.length} team${noL.length === 1 ? '' : 's'} without a ${rl(r)} lineup`, noL.map(t => S.teams[t].name).join(', '), pill('bad', 'Host'), href('fixtures'), 'ic-bad'));
      out.push(missing ? todo('✎', `${rl(r)}: ${missing} result${missing === 1 ? '' : 's'} missing`, 'Check the Fixtures page.', pill('vio', 'Host'), href('fixtures'), 'ic-vio')
        : todo('✓', `Close ${rl(r)}`, 'All results are in.', pill('ok', 'Host'), href('fixtures'), 'ic-ok'));
    }
  }
  const list = [...out, ...done.slice(-1)];
  return `<div class="card"><h3>To do</h3>${list.length ? list.join('') : '<p class="sub">Nothing to do now.</p>'}</div>`;
}

// The matches of one round, short.
export function roundList(r) {
  return `<div class="card"><div class="row sp"><h3>${rl(r)} matches</h3><a href="${href('fixtures')}" class="more">All fixtures</a></div>${S.fixtures[r].map((f, i) => { const s = R.matchScore(S, r, i);
    return `<div class="mrow"><span>${teamDot(f.h)}${esc(S.teams[f.h].name)}</span><b>${R.fmt(s.h)} – ${R.fmt(s.a)}</b><span>${esc(S.teams[f.a].name)}${teamDot(f.a, true)}</span></div>`; }).join('')}${restsNote(S, r)}</div>`;
}

// The top of the league table; the person's own team is always shown.
export function miniTable(mine) {
  const rows = R.standings(S), k = rows.findIndex(x => x.name === S.teams[mine]?.name), show = rows.map((x, n) => ({ x, n })).filter(({ n }) => n < 5 || n === k);
  const po = S.season.poFormat !== 'none' ? S.season.poTeams : 0;
  return `<div class="card"><div class="row sp"><h3>League table</h3><a href="${href('table')}" class="more">Full table</a></div><table class="mini lt"><thead><tr><th>#</th><th>Team</th><th>P</th><th>Pts</th></tr></thead><tbody>${show.map(({ x, n }) => {
    const cls = [n < po && 'q', po > 0 && n === po - 1 && 'q-cut', n === k && 'mine'].filter(Boolean).join(' ');
    return `<tr${cls ? ` class="${cls}"` : ''}><td>${rankBadge(n + 1)}</td><td>${teamDot(x.i)}${esc(x.name)}</td><td>${x.P}</td><td><b>${R.fmt(x.Pts)}</b></td></tr>`;
  }).join('')}</tbody></table></div>`;
}

export function vMore() {
  const live = auStatus() === 'live';
  const items = [['rules', '§', 'Rules', 'Tournament rules and this season’s settings.'], ['guide', '✦', 'Guide', 'How the app works for players, captains and hosts.'],
    ['boards', '▦', 'Board coverage', 'Games per board for every player of a team.'], ['players', '★', 'Player leaderboard', 'Board points of every player.'],
    ['seasons', '◷', 'Seasons', 'Every season, past and upcoming.'], ...(AU.st ? [['auction', '⚖', 'Auction', 'Live board: lot, teams, pots and the public log.']] : []), ...(me?.isAdmin ? [['setup', '⚙', 'Setup', 'Hosts: season rules, roster, captains, fixtures, hosts.']] : [])];
  return `<section class="band"><div class="menu">${items.map(([v, ic, t, d]) => `<a class="card mc-${v}" href="${href(v)}"><span class="m-ic" aria-hidden="true">${ic}</span><span class="m-tx"><b>${t}${v === 'auction' && live ? ` ${auPill('live')}` : ''}</b><span>${d}</span></span></a>`).join('')}</div></section>`;
}

// Default template used for the public (signed-out) Rules page so no active season details leak.
const PUBLIC_RULES_TEMPLATE = {
  timeControl: '10+5',
  cfg: { jokers: 1, cdSwaps: 1, subs: 2 },
  nTeams: 8,
  bp: [5, 4, 2.5, 1.5],
  pbp: [6, 5, 4, 3, 2, 1],
  legs: 1,
  teamSize: 6,
  leagueBoards: 4,
  latePenalty: 1,
  boardMin: 1,
  scoringMode: 'match',
  bonusPlaces: [8, 8, 6, 6, 4, 4, 2, 2],
  poFormat: 'page',
  poTeams: 4,
  destinySwaps: 2,
};

// The standard tournament rules, with this season's settings filled in. Lines: "## heading", "- rule".
export function defaultRules(seasonOverride) {
  const s = seasonOverride || S?.season || PUBLIC_RULES_TEMPLATE, c = s.cfg, N = (!seasonOverride && S?.teams?.length) || s.nTeams || 8, bp = s.bp, pl = n => (n === 1 ? '' : 's'), M = R.leagueMatches(N, s.legs), size = s.teamSize,
    RN = R.leagueRounds(N, s.legs), B = s.leagueBoards, h = B / 2, four = size === 4, noJk = B >= size;
  const sec = (h, items) => `## ${h}\n${items.map(x => '- ' + x).join('\n')}\n\n`;
  return `  ${sec('Format', [
    `All games are rated ${s.timeControl} on Lichess (${tcText(s.timeControl)}). Each player keeps the same Lichess account for the whole tournament.`,
    'Every game follows the FIDE Laws of Chess, unless these rules name a special format for the season (for example, no castling, or opposite-side castling required). Where these rules and the FIDE Laws differ, these rules apply.',
    `Each team has ${size} players: ${size / 2} from Pools A/B and ${size / 2} from Pools C/D.`,
    `With ${N} teams there are ${RN} league rounds. ${legsText(s.legs)}${s.legs === 2 ? ' The second leg repeats the first leg with home and away swapped.' : ''}`,
    ...(N % 2 ? [`With an odd number of teams, one team rests in each round (a bye). Each team rests once in each leg and plays ${M} league matches. A rest scores nothing: no match points, no board points, no change in the table. A rest counts as no lineup, so a lineup owed after the Joker carries to the team's next match.`] : []),
    `Each round has two playing days. Each league match has ${B} boards. The playoffs use one board for each player (${size} boards).`])}
  ${sec('Lineups', [
    four ? 'A team fields all 4 players: 2 A/B and 2 C/D. In a 4-player season there is no Joker, no 3 C/D option and no substitution. A replacement for a player who leaves still works.'
      : noJk ? `A team fields all ${size} players (${h} A/B and ${h} C/D) on ${B} boards. Since every player plays, there is no Joker, no 3 C/D option and no substitution.`
      : `Normally a team fields ${h} A/B and ${h} C/D players on ${B} boards. The other ${size - B} players rest.`,
    'The captain sends the lineup by 23:30 IST on the day before the first playing day.',
    'Before the deadline, only your own team and the hosts can see your lineup.',
    'After the deadline, a team sees the other lineups of the round only after it has sent its own.',
    'A lineup is shown to other teams only when both lineups of that match are in. If your opponent is late, your lineup stays hidden from every other team until the opponent sends theirs.',
    'Once every lineup of the round is in, everyone can see all of them.',
    `Late submissions (23:30 IST to 13:00 IST on playing day 1): captains can still submit a lineup after the 23:30 IST deadline, with a clear disclaimer that submitting late deducts ${R.fmt(s.latePenalty)} team point${pl(s.latePenalty)} (as configured for this season at season setup). Until the team submits, it cannot see any other lineup of the round. A host or organizer can waive the late-lineup penalty for a genuine reason.`,
    'After the deadline, a lineup changes only by substitution.',
    'Only the team captain or a host can send or change a team’s lineup.',
    `Forfeit cutoff (13:00 IST on playing day 1): a team that still has no lineup at 13:00 IST on playing day 1 automatically forfeits the match. The opponent scores every board point (${R.fmt(bp.reduce((a, b) => a + b, 0))}), minus its own late penalty if its lineup was late. The forfeiting team scores 0. If neither team has a lineup, both score 0. A host or organizer can undo a forfeit for a genuine reason.`])}
  ${sec('Joker and 3 C/D option', noJk ? [four ? 'This season has 4 players per team, so the Joker and the 3 C/D option are off.' : `This season uses ${B} boards for ${size}-player teams, so every player plays and the Joker and 3 C/D option are off.`, coverageRule(s.boardMin ?? 1, B)] : [
    `Joker: field ${h + 1} A/B + ${h - 1} C/D. The very next match must then be ${h - 1} A/B + ${h + 1} C/D. ${c.jokers} Joker${pl(c.jokers)} per team.`,
    N % 2 ? `The Joker must be used by match ${M - 1} of the team's ${M} league matches (the second-last match), so that the ${h - 1} A/B + ${h + 1} C/D match fits.`
      : `The Joker must be used by round ${M - 1} (the second-last round), so that the ${h - 1} A/B + ${h + 1} C/D match fits.`,
    `3 C/D option: field ${h - 1} A/B + ${h + 1} C/D by choice. This earns one ${h + 1} A/B + ${h - 1} C/D lineup in any later match of your choice, without using the Joker. ${c.cdSwaps} option${pl(c.cdSwaps)} per team.`,
    'In short: a strong lineup first forces a weak lineup in the next match. A weak lineup first earns a strong lineup later.',
    coverageRule(s.boardMin ?? 1, B)])}
  ${sec('Colours', [
    `Colour code 1: the first-listed team plays White on Boards ${whiteBoards(bp)} and Black on the other boards (equal White and Black board points).`,
    'Colour code 2: the reverse.'])}
  ${sec('Substitutions', noJk ? [four ? 'This season has 4 players per team, so there are no substitutions. A replacement for a player who leaves still works.' : 'Since every player plays in the league rounds, there are no substitutions. A replacement for a player who leaves still works.'] : [
    `${c.subs} substitution${pl(c.subs)} per team in the league phase, after the lineup deadline.`,
    `A substitute comes from the same pool group: A for B or C for D. A/B for C/D is allowed only when the lineup becomes ${h + 1} A/B + ${h - 1} C/D, with the Joker or with an earned ${h + 1} A/B option.`])}
  ${sec('Time slots and match day', [
    'Each player on a board gives up to 3 start windows of 40 minutes, on either playing day, all before 23:00.',
    'The app shows the earliest overlap as the agreed start time.',
    'Scheduling happens in the app and in the league Telegram group.',
    'Games must start before 23:00 IST on a playing day.',
    'If one player is absent, the opponent wins. If both are absent, the game is abandoned and both get 0.',
    `Each team has at most ${R.DISRUPTION_LIMIT} disruption claims in the tournament (app crash, phone hanging, internet drop, etc.). Claims are settled manually by the hosts in the league Telegram group.`,
    `Disruption under ${R.DISRUPTION_MIN_MOVES} full moves played: new game (replay).`,
    `Disruption after ${R.DISRUPTION_MIN_MOVES} or more full moves played: hosts check the engine evaluation at the time of disruption. If the claiming player is at more than a 3-point (−3.0) disadvantage, they forfeit the board game. If the evaluation is within ±3.0 or the claiming player is ahead by more than +3.0, the game is replayed.`])}
  ${sec('Results', [
    'Any signed-in league member can submit a finished game by pasting its Lichess game link in the app (My team or Fixtures) or in the league Telegram group. The app and bot verify the players, colours, time control and playing-day window on Lichess before saving. For forfeits, swapped colours, both absent, or disrupted games, a host records the result.',
    'Results close at 23:00 IST on the second playing day. After that only a host can record a result, for a genuine reason.',
    'When the hosts close the round, a board without a result is discarded: 0 points for both players, unless the hosts make an exception for a genuine reason.'])}
  ${sec('Scoring', s.scoringMode === 'match' ? [
    `Board points for a win: ${bp.map((x, k) => `Board ${k + 1} = ${x}`).join(', ')}. A draw earns half. A forfeit gives the opponent the sum of all board points (${R.fmt(bp.reduce((a, b) => a + b, 0))}) and a match win.`,
    'The team with more board points wins the match.',
    'Team points = match points (4 for a win, 2 for a draw, 0 for a loss) + team-battle bonus − late-lineup penalties.',
    `Team-battle bonus points are added to team points. By place: ${s.bonusPlaces.map((p, k) => `${k + 1}: ${p}`).join(', ')}.`,
    'Late-lineup penalties are taken off team points.',
    'Standings order: team points, then board points, then head-to-head board points, then matches won. If still tied, the teams play a tiebreak match.'] : [
    `Board points for a win: ${bp.map((x, k) => `Board ${k + 1} = ${x}`).join(', ')}. A draw earns half. A forfeit gives the opponent the sum of all board points (${R.fmt(bp.reduce((a, b) => a + b, 0))}).`,
    'The team with more board points wins the match.',
    'Team points = the board points the team scores in its matches. Winning or drawing a match adds nothing extra.',
    `Team-battle bonus points are added to team points. By place: ${s.bonusPlaces.map((p, k) => `${k + 1}: ${p}`).join(', ')}.`,
    'Late-lineup penalties are taken off team points.',
    'Standings order: team points, then head-to-head board points, then matches won. If still tied, the teams play a tiebreak match.'])}
  ${sec('Mock rounds', [
    'Before the league starts, the hosts may organize optional practice rounds (no hard cap, often used when many new entrants join). Taking part is optional for teams and players.',
    `A team may field 1 to ${B} players from any pots. A board with no player on either side has no game. With an odd number of teams, one team rests in each mock round.`,
    'The lineup deadline, reveal, time slots, results cutoff and round close work as in the league, so everyone can practise them.',
    'Mock results have their own table on Fixtures → Mock rounds. They never count in the league table, board coverage, the Joker and 3 C/D sequence, late penalties or substitutions.'])}
  ${playoffRules(s)}
`;
}

// Renders rules. HTML rules (rich editor) are cleaned by sanitizeHtml before display.
// Older text rules: "## " heading, "- " list item, other lines paragraphs. All text is escaped.
export function rulesHtml(md) {
  if (isHtmlRules(md)) return sanitizeHtml(md);
  let out = '', list = false;
  for (const raw of md.split(/\r?\n/)) {
    const l = raw.trim();
    if (l.startsWith('- ')) { if (!list) { out += '<ul class="rules">'; list = true; } out += `<li>${esc(l.slice(2))}</li>`; continue; }
    if (list) { out += '</ul>'; list = false; }
    if (l) out += l.startsWith('## ') ? `<h3>${esc(l.slice(3))}</h3>` : `<p>${esc(l)}</p>`;
  }
  return out + (list ? '</ul>' : '');
}

// ------------------------------------------------------------------ season entries (migration 014, auction phase 1)

// Everyone reads the rules. Signed-out visitors see standard tournament & auction rules without active-season details.
export function vRules() {
  if (!me || !S) {
    const md = defaultRules(PUBLIC_RULES_TEMPLATE);
    return `<section class="band rulesdoc"><h2>Tournament &amp; auction rules</h2><p class="sub">Standard Shatranj Premier League format and auction rules. Individual seasons may configure board points, team sizes, or time controls — sign in or register to see the active season&#39;s exact settings.</p><div class="rulesbody">${rulesHtml(md)}</div><div class="rulesbody">${auctionHtml()}</div></section>`;
  }
  const s = S.season, custom = !!(s.rules && s.rules.trim()), md = custom ? s.rules : defaultRules(), host = !!me?.isAdmin;
  if (host && ui.editRules) {
    const html = ui.rulesDraft ?? rulesHtml(md);
    const tb = [['bold', '<b>B</b>', 'Bold'], ['italic', '<i>I</i>', 'Italic'], ['underline', '<u>U</u>', 'Underline'], ['h3', 'Heading', 'Heading'], ['p', 'Text', 'Normal text'],
      ['insertUnorderedList', '• List', 'Bulleted list'], ['insertOrderedList', '1. List', 'Numbered list'], ['undo', 'Undo', 'Undo']];
    return `<section class="band rulesdoc"><h2>Edit rules · ${esc(s.name)}</h2><p class="sub">Copy the rules from Word or Google Docs and paste them below. Headings, paragraphs, bulleted and numbered lists, bold, italic, underline, links and tables are kept. Fonts, sizes and colours are not, so the rules read well on phones and in dark mode. You can also type here and use the buttons. Only hosts can edit the rules.</p>
    <div class="rtb" role="toolbar" aria-label="Formatting">${tb.map(([c, l, t]) => `<button type="button" class="ghost sm" data-act="fmt" data-cmd="${c}" title="${t}" aria-label="${t}">${l}</button>`).join('')}</div>
    <div id="rulesed" class="rulesed rich" contenteditable="true" role="textbox" aria-multiline="true" aria-label="Rules text">${html}</div>
    <div class="row"><button type="button" data-act="rulessave">Save rules</button><button type="button" class="ghost" data-act="rulescancel">Cancel</button>${custom ? '<button type="button" class="ghost" data-act="rulesreset">Use the standard rules again</button>' : ''}<button type="button" class="ghost danger" data-act="rulesclear">Clear all</button></div>
    ${custom ? '' : '<p class="note">Until you save, the rules follow this season&#39;s settings (Jokers, substitutions, late penalty). After you save, change the numbers in the text yourself when you change a setting.</p>'}</section>`;
  }
  return `<section class="band rulesdoc"><h2>Tournament rules · ${esc(s.name)}</h2><p class="sub">${custom ? 'Rules set by the hosts for this season.' : 'Shatranj Premier League, Armageddon team format. The numbers are the settings of this season.'} Only hosts can change these rules. The organizers' rulebook is the master copy: if this page and the rulebook differ, the rulebook applies.</p>${host ? '<div class="row"><button class="ghost" data-act="rulesedit">Edit rules</button></div>' : ''}${host && custom && tcMismatch(md, s.timeControl).length ? `<p class="notice warn">The rules text names ${tcMismatch(md, s.timeControl).join(' and ')}, but this season plays ${esc(s.timeControl)}. Edit the rules.</p>` : ''}<div class="rulesbody">${rulesHtml(md)}</div><div class="rulesbody">${auctionHtml()}</div></section>`;
}

export function vGuide() {
  const role = !me ? null : me.isAdmin || me.allSeasons || me.hostSeasons?.length ? 'host' : me.captainOf?.length ? 'captain' : 'player';
  return `<section class="band guide">${guideHtml(role, S?.season?.timeControl)}</section>`;
}

// Shows ui.msg as a toast that stays on screen wherever the page is scrolled (user request, 13 Dec 2026).
// A success message hides after 5 seconds; an error stays until it is closed.
export let toastTimer = 0;
// The live region is created once and only its text changes, so screen readers announce every message.
export function toastNode() {
  let t = $('#toast');
  if (!t) {
    t = Object.assign(document.createElement('div'), { id: 'toast', hidden: true });
    t.setAttribute('role', 'status'); t.setAttribute('aria-atomic', 'true');
    t.innerHTML = '<span aria-hidden="true"></span><p></p><button class="ghost sm" data-act="toastx" aria-label="Close message">✕</button>';
    document.body.append(t);
  }
  return t;
}
export function toast() {
  if (!ui.msg) return;
  const t = toastNode(), msg = ui.msg, err = ui.err;
  t.className = err ? 'err' : 'good';
  t.setAttribute('aria-live', err ? 'assertive' : 'polite');
  t.firstElementChild.textContent = err ? '!' : '✓';
  t.hidden = false;
  t.querySelector('p').textContent = '';
  setTimeout(() => { t.querySelector('p').textContent = msg; }, 50);
  clearTimeout(toastTimer);
  if (!err) toastTimer = setTimeout(() => { t.hidden = true; }, 5000);
  ui.msg = '';
}
// Unsaved changes (build step 2, 13 Dec 2026). These controls saved on every change before; now they wait for
// Save changes in a sticky bar. pend.ops: one store call per change key; pend.vals: control selector -> typed value.
export const PEND_ACTS = new Set(['res', 'dis', 'disteam', 'slot', 'bonus', 'colour', 'rday', 'tbpick', 'tbres', 'tbdis', 'tbdisteam']);
export const pend = { ops: new Map(), vals: new Map() };
// The saved value is the one the page was drawn with.
export const savedOf = el => (el.type === 'checkbox' ? el.defaultChecked : el.tagName === 'SELECT' ? ([...el.options].find(o => o.defaultSelected) || el.options[0])?.value ?? '' : el.defaultValue);
export const valOf = el => (el.type === 'checkbox' ? el.checked : el.value);
export const pendN = () => pend.ops.size;

const disParts = el => {
  const d = el.dataset, isTb = d.act.startsWith('tb'), k = isTb ? 'g' : 'b', idx = +d[k];
  const q = a => document.querySelector(`[data-act="${a}"][data-r="${d.r}"][data-i="${d.i}"][data-${k}="${idx}"]`);
  return { isTb, idx, f: S.fixtures[+d.r][+d.i], resEl: q(isTb ? 'tbres' : 'res'), chkEl: q(isTb ? 'tbdis' : 'dis'), teamEl: q(isTb ? 'tbdisteam' : 'disteam'),
    box: document.querySelector(`[data-disbox="${isTb ? 'tiebreak' : 'board'}|${d.r}|${d.i}|${idx}"]`) };
};

export function syncDisGroup(el, fromReapply = false) {
  if (!/^(tb)?(res|dis|disteam)$/.test(el.dataset.act || '')) return;
  const { isTb, idx, f, resEl, chkEl, teamEl, box } = disParts(el);
  if (!box || !resEl || !chkEl || !teamEl) return;
  if (fromReapply) { box.hidden = !resEl.value; teamEl.hidden = !chkEl.checked; return; }
  const a = el.dataset.act, key = `${isTb ? 'tbres' : 'res'}|${f.id}|${idx}`;
  const drop = x => { pend.vals.delete(selOf(x)); x.classList.remove('dirty'); };
  if (a === 'res' || a === 'tbres') {
    if (!resEl.value) {
      box.hidden = true;
      chkEl.checked = savedOf(chkEl);
      teamEl.value = savedOf(teamEl);
      teamEl.hidden = !chkEl.checked;
      drop(chkEl); drop(teamEl);
    } else {
      box.hidden = false;
      teamEl.hidden = !chkEl.checked;
    }
  } else if (a === 'dis' || a === 'tbdis') {
    if (chkEl.checked) {
      teamEl.hidden = false;
      if (!teamEl.value) {
        teamEl.value = resEl.value === 'H' ? String(f.a) : String(f.h);
        if (teamEl.value === savedOf(teamEl)) drop(teamEl);
        else { pend.vals.set(selOf(teamEl), { v: teamEl.value, key }); teamEl.classList.add('dirty'); }
      }
    } else {
      teamEl.hidden = true;
      teamEl.value = savedOf(teamEl);
      drop(teamEl);
    }
  }
}

// Returns [change key, label, store call] for a changed control. Ids are read now, so Save works from any tab.
export function pendOp(el) {
  const d = el.dataset, f = () => S.fixtures[+d.r][+d.i];
  switch (d.act) {
    case 'res': case 'dis': case 'disteam': {
      const { f: fx, resEl, chkEl, teamEl } = disParts(el), id = fx.id, b = +d.b, v = resEl ? resEl.value : el.value;
      const outcomeChanged = !resEl || v !== savedOf(resEl);
      const disTeamId = v && chkEl?.checked && teamEl?.value !== '' ? teamId(+teamEl.value) : null;
      const wasDis = chkEl ? savedOf(chkEl) : false;
      const disArg = (disTeamId || wasDis) ? disTeamId : undefined;
      return [`res|${id}|${b}`, outcomeChanged ? 'result' : 'disruption claim',
        outcomeChanged ? () => store.reportResult(id, b, v, null, disArg) : () => store.setResultDisruption(id, b, disTeamId)];
    }
    case 'slot': { const id = f().id, tid = teamId(+d.t), b = +d.b, v = slotTimes(el); return [`slot|${id}|${tid}|${b}`, 'time slots', () => store.setSlots(id, tid, b, v)]; }
    case 'bonus': { const sid = S.season.id, tid = teamId(+d.t), j = +d.j + 1, v = el.value ? +el.value : null; return [`bonus|${tid}|${j}`, 'team-battle bonus', () => store.setBonus(sid, tid, j, v)]; }
    case 'colour': { const id = d.id, v = +el.value; return [`colour|${id}`, 'colour code', () => store.updateFixture(id, { colour: v })]; }
    case 'rday': { const sid = S.season.id, r = +d.r, k = 'day' + d.n, v = el.value || null; return [`rday|${sid}|${r}|${d.n}`, 'playing day', () => store.updateRound(sid, r, { [k]: v })]; }
    case 'tbpick': { const id = f().id, tid = teamId(+d.t), g = +d.g, v = el.value; return [`tbpick|${id}|${tid}|${g}`, 'tiebreak player', () => store.setTiebreakPlayer(id, tid, g, v)]; }
    case 'tbres': case 'tbdis': case 'tbdisteam': {
      const { f: fx, resEl, chkEl, teamEl } = disParts(el), id = fx.id, g = +d.g, v = resEl ? resEl.value : el.value;
      const outcomeChanged = !resEl || v !== savedOf(resEl);
      const disTeamId = v && chkEl?.checked && teamEl?.value !== '' ? teamId(+teamEl.value) : null;
      const wasDis = chkEl ? savedOf(chkEl) : false;
      const disArg = (disTeamId || wasDis) ? disTeamId : undefined;
      return [`tbres|${id}|${g}`, outcomeChanged ? 'tiebreak result' : 'tiebreak disruption claim',
        outcomeChanged ? () => store.reportTiebreak(id, g, v, disArg) : () => store.setTiebreakDisruption(id, g, disTeamId)];
    }
  }
}

export function markPending(el) {
  syncDisGroup(el);
  const s = selOf(el), [key, label, run] = pendOp(el), v = valOf(el);
  if (v === savedOf(el)) pend.vals.delete(s); else pend.vals.set(s, { v, key });
  // A change key stays pending while one of its controls differs from the saved value (a slot has 6 controls).
  if ([...pend.vals.values()].some(x => x.key === key)) pend.ops.set(key, { label, run }); else pend.ops.delete(key);
  el.classList.toggle('dirty', pend.vals.has(s));
  pendBar();
}

export function clearPend() { pend.ops.clear(); pend.vals.clear(); pendBar(); }

// After each render: put the typed values back into the controls on screen.
export function reapplyPend() {
  for (const [s, x] of pend.vals) {
    const el = document.querySelector(s);
    if (el) { if (el.type === 'checkbox') el.checked = x.v; else el.value = x.v; el.classList.add('dirty'); }
  }
  document.querySelectorAll('[data-act="res"], [data-act="tbres"]').forEach(el => syncDisGroup(el, true));
  pendBar();
}

export function pendBar() {
  const n = pendN();
  let b = $('#pendbar');
  document.body.classList.toggle('has-pend', n > 0);
  if (!n) { if (b) b.hidden = true; return; }
  if (!b) { b = Object.assign(document.createElement('div'), { id: 'pendbar' }); b.setAttribute('role', 'region'); b.setAttribute('aria-label', 'Unsaved changes'); document.body.append(b); }
  const what = [...new Set([...pend.ops.values()].map(x => x.label))].join(', ');
  b.innerHTML = `<p><b>${plural(n, 'unsaved change')}</b><span>${esc(what)}</span></p><button class="ghost" data-act="pdiscard">Discard</button><button data-act="psave">Save changes</button>`;
  b.hidden = false;
}

// Saves in order. A failed change and every change after it stay pending; the saved ones leave the bar.
export function savePending() {
  const n = pendN();
  return act(async () => {
    for (const [k, op] of [...pend.ops]) {
      try { await op.run(); }
      catch (e) { await reload().catch(() => {}); throw new Error(`Not saved (${op.label}): ${e.message || e}`); }
      pend.ops.delete(k);
      for (const [s, x] of [...pend.vals]) if (x.key === k) pend.vals.delete(s);
    }
  }, `${plural(n, 'change')} saved.`);
}

// Asks before an action that would lose unsaved changes. True = go on.
export const leavePend = async () => !pendN() || (await askConfirm(`You have ${plural(pendN(), 'unsaved change')}. Discard them?`) && (clearPend(), true));

// A render rebuilds #top and #app, which drops focus. Remember the focused control by id, data- keys or name, and refocus it after.
export function focusKey() {
  const el = document.activeElement;
  if (!el || !el.closest('#top, #nav, #app')) return null;
  const q = el.id ? '#' + CSS.escape(el.id) : Object.keys(el.dataset).length ? selOf(el) : el.name ? `${el.tagName.toLowerCase()}[name="${el.name}"]` : '';
  return q ? { q, a: el.selectionStart, b: el.selectionEnd } : null;
}
export function restoreFocus(k) {
  const el = k && document.querySelector(k.q);
  if (!el || el === document.activeElement) return;
  el.focus({ preventScroll: true });
  if (k.a != null) try { el.setSelectionRange(k.a, k.b); } catch {}
}

// fkIn: a focus key read earlier (act reads it before the buttons are disabled).
export function render(fkIn) {
  const fk = fkIn || focusKey();
  pick();
  header();
  if (ui.resetPw) {
    $('#app').innerHTML = vResetPassword();
    document.title = 'Set a new password · SPL Desk';
    restoreFocus(fk); toast(); return;
  }
  const needReg = !!me && !me.personId && !me.isAdmin;
  if (ui.reg || needReg) {
    $('#app').innerHTML = vRegister();
    document.title = `${me ? 'Complete your registration' : 'Register as a player'} · SPL Desk`;
    restoreFocus(fk); toast(); return;
  }
  if (!me) {
    const pubView = ui.view === 'rules' ? 'rules' : ui.view === 'home' ? 'home' : 'gate';
    const body = pubView === 'rules' ? vRules() : pubView === 'home' ? vHome() : vVisitorGate();
    $('#app').innerHTML = screenHead(pubView === 'gate' ? 'home' : pubView) + body;
    document.title = `${screenTitle(pubView === 'gate' ? 'home' : pubView)} · SPL Desk`;
    restoreFocus(fk);
    toast();
    auctionRun();
    syncHash();
    return;
  }
  const emptyHome = () => `<section class="band home">${aboutCard()}${regClosedCard()}<h2>No seasons yet</h2><p class="sub">${me?.isAdmin ? `Create the first season on <a href="${href('seasons')}">More → Seasons</a>.` : 'A host has not created a season yet.'}</p></section>`;
  const body = !S
    ? (ui.view === 'seasons' ? vSeasons()
      : ui.view === 'guide' ? vGuide()
      : ui.view === 'more' ? `<section class="band"><div class="menu"><a class="card mc-guide" href="${href('guide')}"><span class="m-ic" aria-hidden="true">✦</span><span class="m-tx"><b>Guide</b><span>How the app works.</span></span></a>${me?.isAdmin ? `<a class="card mc-seasons" href="${href('seasons')}"><span class="m-ic" aria-hidden="true">◷</span><span class="m-tx"><b>Seasons</b><span>Create the first season.</span></span></a>` : ''}</div></section>`
      : emptyHome())
    : ({ home: vHome, more: vMore, fixtures: vFixtures, team: vTeam, boards: vBoards, table: vTable, players: vPlayers, playoffs: vPlayoffs, mock: vMock, rules: vRules, guide: vGuide, seasons: vSeasons, auction: vAuction, setup: vSetup }[ui.view] || vFixtures)();
  $('#app').innerHTML = screenHead() + (S ? groupSwitch() : '') + body;
  document.title = `${screenTitle()} · SPL Desk`;
  reapplyPend();
  restoreFocus(fk);
  toast();
  auctionRun();
  syncHash();
}

// Keeps the selected round, team and auction tab in the URL, so a reload or Back returns to the same screen.
export function syncHash() {
  if (ui.resetPw) return;
  if (!me) {
    const h = ui.view === 'rules' ? '#/rules' : '#/home';
    if (ui.view === 'home' || ui.view === 'rules') {
      if (h !== location.hash) history.replaceState(null, '', h);
    }
    return;
  }
  if (!ui.slug || !S) return;
  const sel = ui.view === 'auction' ? { tab: ui.atab } : ROUND_VIEWS.includes(ui.view) ? { r: ui.r, mock: ui.mock, t: ui.view === 'fixtures' ? null : ui.t } : {};
  const h = `#/${encodeURIComponent(ui.slug)}/${ui.view}${R.buildSel(sel)}`;
  if (h !== location.hash) history.replaceState(null, '', h);
}

// ------------------------------------------------------------------ actions

// One confirmation for every destructive action: a modal <dialog> (focus stays inside, Esc cancels).
// confirmTwice opens it, and on Confirm clicks the same button again with data-armed set; that second pass returns true.
export function askConfirm(text) {
  return new Promise(done => {
    const d = document.createElement('dialog'), opener = document.activeElement;
    d.setAttribute('aria-label', 'Please confirm');
    d.innerHTML = `<p>${esc(text)}</p><div class="row"><button class="ghost" value="no">Cancel</button><button value="yes">Confirm</button></div>`;
    d.addEventListener('click', e => { const b = e.target.closest('button'); if (b) d.close(b.value); });
    d.addEventListener('close', () => { const yes = d.returnValue === 'yes'; d.remove(); if (!yes) opener?.focus?.(); done(yes); });
    document.body.append(d);
    d.showModal();
  });
}
export function confirmTwice(el, text) {
  if (el.dataset.armed) { delete el.dataset.armed; return true; }
  const q = selOf(el), label = el.textContent, ask = /[.?!]$/.test(text) ? text : text + '.';
  askConfirm(ask).then(yes => {
    if (!yes) return;
    // A render may replace the button while the dialog is open. Click only the same button: same data- keys and
    // same label, exactly one match, not disabled. Else do nothing and say so (a reload can shift "Delete mock round 3").
    const same = el.isConnected ? [el] : [...document.querySelectorAll(q)].filter(x => x.textContent === label);
    const b = same.length === 1 && !same[0].disabled ? same[0] : null;
    if (!b) { say('The page changed while the question was open. Nothing was done. Please try again.', true); render(); return; }
    b.dataset.armed = '1'; b.click();
  });
  return false;
}

// ------------------------------------------------------------------ routing and start

export function parseHash() {
  const parts = location.hash.split('/');
  const norm = v => (v === 'player' || v === 'captain' ? 'team' : v);
  if (parts.length === 2) {
    const [raw1, q1 = ''] = (parts[1] || '').split('?');
    const v1 = norm(raw1);
    if (VIEWS[v1]) return { slug: '', view: v1, sel: R.parseSel(q1) };
  }
  const [, slug = '', rest = 'home'] = parts, [raw, q = ''] = rest.split('?');
  const view = norm(raw);
  return { slug: decodeURIComponent(slug), view: VIEWS[view] ? view : 'home', sel: R.parseSel(q) };
}

let routeNo = 0;
export async function route() {
  const wasBack = navGoingBack;
  navGoingBack = false;
  // A second Back while the discard dialog is open would stack a second dialog. One question at a time.
  if (document.querySelector('dialog[open]')) return;
  // changed = not the season that is loaded, or that is loading now.
  const h = parseHash(), changed = h.slug && h.slug !== ((switching() && wantSlug) || LG?.season.slug), no = ++routeNo;
  // Another season: its controls differ, so unsaved changes of this season are saved or dropped first.
  if (changed && !await leavePend()) { history.replaceState(null, '', `#/${encodeURIComponent(ui.slug)}/${ui.view}`); return; }
  const newView = h.view !== ui.view;
  closeMoreMenu(false);
  if (newView || changed) ui.formDirty = false;
  ui.view = h.view;
  ui.reg = false;   // Any tab closes the register form. A signed-in person without a player record still sees it (render).
  if (h.view !== 'rules') { ui.editRules = false; ui.rulesDraft = null; }
  try { await (changed ? reload(h.slug) : switching()); }
  catch (e) { say(e.message, true); h.sel = R.parseSel(''); }   // the old season stays: a round or team of the other one does not apply
  if (no !== routeNo) return;   // a newer route() draws the screen
  // Before auctionLoad: it fetches the log only when the Log tab is the open tab.
  if (h.sel.tab) ui.atab = h.sel.tab;
  if (newView && ui.view === 'auction' && LG) { try { await auctionLoad(); } catch (e) { say(e.message, true); } if (no !== routeNo) return; }
  if (ui.view === 'seasons' && me && seasons.length) {
    const need = seasons.filter(s => (ui.open['sp:' + s.id] ?? (s.id === LG?.season?.id)));
    if (need.length) { await Promise.all(need.map(s => loadSeasonPlayers(s.id))); if (no !== routeNo) return; }
  }
  pick();
  // My team games opens on the person's own team; a captain sees the next round that needs a lineup.
  if (ui.view === 'team' && newView && S && me) {
    const own = myTeam(), cap = S.teams.findIndex(T => me.captainOf.includes(T.id));
    if (own != null) ui.t = own; else if (cap >= 0) ui.t = cap;
    if (!ui.mock && S.fixtures.length && me.captainOf.includes(teamId(ui.t)) && nextOpen(ui.t) != null) ui.r = nextOpen(ui.t);
  }
  // Round, team and auction tab from the URL (reload, Back, shared link).
  if (S && h.sel.r != null && (h.sel.mock ? LG.mock : LG).fixtures[h.sel.r]) { ui.r = h.sel.r; ui.mock = h.sel.mock; pick(); }
  if (S && h.sel.t != null && h.sel.t < S.teams.length) ui.t = h.sel.t;
  const curHash = location.hash || (me && ui.slug ? `#/${encodeURIComponent(ui.slug)}/${ui.view}` : `#/${ui.view}`);
  if (wasBack) {
    if (navStack.length > 1) navStack.pop();
  } else {
    const topBase = (navStack[navStack.length - 1] || '').split('?')[0];
    const curBase = curHash.split('?')[0];
    if (!navStack.length || topBase !== curBase) {
      navStack.push(curHash);
      if (navStack.length > 50) navStack.shift();
    } else {
      navStack[navStack.length - 1] = curHash;
    }
  }
  render();
  // A new tab starts at its top, below the sticky tab bar. Bring the selected tab into view in the bar, and move focus to the screen title.
  if (newView) {
    window.scrollTo(0, Math.min(scrollY, $('#top').offsetHeight));
    $('#nav a.on')?.scrollIntoView({ block: 'nearest', inline: 'center' });
    if (booted) $('#screen-title')?.focus({ preventScroll: true });
  }
}

export async function boot() {
  setSP({});
  navStack.length = 0;
  navGoingBack = false;
  try {
    setMe(await store.me());
    await finishRegistration();
    setHosts(me?.allSeasons || me?.hostSeasons?.length ? await store.listHosts().catch(() => []) : []);
    await reload(parseHash().slug);
  } catch (e) { say(e.message, true); }
  await route();
  booted = true;
}

// Click actions of this module (one "if" per data-act).
export async function click(a, el, e) {
  if (a === 'back') return goBack();
  if (a === 'demotoggle') { setDemoBarOpen(!isDemoBarOpen()); render(); return; }
  if (a === 'signintoggle') { ui.signinOpen = !ui.signinOpen; if (!ui.signinOpen) ui.forgotPw = false; render(); if (ui.signinOpen) $('#signin-bar input[name="email"]')?.focus(); return; }
  if (a === 'forgottoggle') { ui.forgotPw = !ui.forgotPw; ui.signinOpen = true; render(); $('#signin-bar input[name="email"]')?.focus(); return; }
  if (a === 'psave') return savePending();
  if (a === 'pdiscard') { if (!confirmTwice(el, 'Do you want to discard?')) return; clearPend(); say('Changes discarded.'); render(); return; }
  if (a === 'toastx') { $('#toast').hidden = true; return; }
  if (a === 'rulesedit' || a === 'rulescancel') { ui.editRules = a === 'rulesedit'; ui.rulesDraft = null; render(); return; }
  if (a === 'rulesreset') {
    if (!confirmTwice(el, 'Replaces your text with the standard rules.')) return;
    return act(async () => { await store.updateSeason(S.season.id, { rules: null }); ui.editRules = false; ui.rulesDraft = null; }, 'The standard rules are back.');
  }
  if (a === 'rulesclear') {
    if (!confirmTwice(el, 'Do you want to empty the editor?')) return;
    const ed = $('#rulesed'); ed.innerHTML = '<p><br></p>'; ui.rulesDraft = ed.innerHTML; ed.focus(); el.textContent = 'Clear all'; delete el.dataset.armed; return;
  }
  if (a === 'fmt') {
    const c = el.dataset.cmd, ed = $('#rulesed');
    ed.focus();
    if (c === 'h3' || c === 'p') document.execCommand('formatBlock', false, c);
    else document.execCommand(c, false, null);
    ui.rulesDraft = ed.innerHTML;
    return;
  }
  if (a === 'rulessave') {
    const html = sanitizeHtml($('#rulesed').innerHTML), empty = !new DOMParser().parseFromString(html, 'text/html').body.textContent.trim();
    return act(async () => { await store.updateSeason(S.season.id, { rules: empty ? null : html }); ui.editRules = false; ui.rulesDraft = null; },
      empty ? 'The rules were empty, so the standard rules are shown.' : 'Rules saved. Players and captains see the new rules.');
  }
  if (a === 'jump') {
    const target = document.getElementById(el.dataset.id);
    if (!target) return;
    const det = target.matches('details') ? target : target.closest('details');
    if (det) { det.open = true; if (det.dataset.k) ui.open[det.dataset.k] = true; }
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  if (a === 'demoreset') { if (!await leavePend()) return; store.reset(); boot(); }
}
