import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';
import * as R from './rules.js';
import { supabaseStore, demoStore, fetchLichessRatings, fetchSeedRatings } from './data.js';
import { sanitizeHtml, textToHtml, isHtmlRules } from './sanitize.js';
import { guideHtml } from './guide.js';

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const VIEWS = { home: 'Home', more: 'More', fixtures: 'Fixtures', team: 'My team games', boards: 'Board coverage', table: 'League table', players: 'Player leaderboard', playoffs: 'Playoffs', mock: 'Mock rounds', rules: 'Rules', guide: 'Guide', seasons: 'Seasons', auction: 'Auction', setup: 'Setup' };
const RES = [['', 'Result'], ['H', '1–0'], ['D', '½–½'], ['A', '0–1'], ['X', 'Both absent']];
const RES_TXT = { H: '1–0', D: '½–½', A: '0–1', X: 'Both absent', Z: 'Discarded' };

// LG = the loaded season (league rounds, with LG.mock = mock rounds).
// S  = the part the current screen shows: LG, or LG.mock when a mock round is selected on a round screen.
let store, me = null, seasons = [], LG = null, S = null, loadedAt = 0, hosts = [];
// EN = season entries of the loaded season (migration 014): list = entrants in order, mine = own entry, hash = hash of the rules text the player sees.
let EN = { list: [], mine: null, hash: '' };
// SD = seeding of the loaded season (migration 016): table = "in" entrants with true rating, rank, pot, base price; teams, check, offsets (measured now), log.
let SD = { table: [], teams: [], check: [], offsets: null, log: [] };
const ui = { view: 'fixtures', slug: '', t: 0, r: 0, pr: 0, mock: false, p: '', draft: {}, msg: '', err: false, open: {}, subb: '', subp: '', busy: false };

// ------------------------------------------------------------------ helpers

// Mock rounds are played while the season is upcoming. League rounds only while it is in progress.
const active = () => !!S && (S.season.status === 'active' || (!!S.isMock && S.season.status === 'setup'));
const ROUND_VIEWS = ['fixtures', 'team'];
const hasMock = () => !!LG?.mock.fixtures.length;
// Picks the part of the season that the current screen shows.
const pick = () => { S = LG && ui.view === 'playoffs' ? LG.po : LG && ui.mock && hasMock() && ROUND_VIEWS.includes(ui.view) ? LG.mock : LG; };
const rl = r => R.roundLabel(S, r);
const anyFixtures = () => !!(LG && (LG.fixtures.length || hasMock()));
// Players and captains may change a round only while the season is played and the round is not closed.
// Hosts may change any round of any season.
const editable = r => !!me && (me.isAdmin || (active() && R.roundStatus(S, r) !== 'done'));
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtDate = d => { if (!d) return ''; const x = new Date(d + 'T00:00:00'); return `${DOW[x.getDay()]} ${x.getDate()} ${MON[x.getMonth()]}`; };
const dayLabel = (r, day) => fmtDate(S.rounds[r]?.['day' + day]) || 'Day ' + day;
const fmtSlot = (r, v) => { const p = R.parseSlot(v); return p ? `${dayLabel(r, p.day)} ${v.slice(-5)}` : ''; };
const agreeText = (r, ag) => (ag.ok ? `Agreed start: ${dayLabel(r, ag.day)} at ${ag.at}.` : ag.t);
// "23:30 on Wed 10 Dec": the lineup deadline, which is also the time all lineups are revealed.
const deadline = r => { const t = R.revealAt(S, r); return t ? `23:30 on ${fmtDate(t.toISOString().slice(0, 10))}` : '23:30 on the day before the round (date not set yet)'; };
const roundDays = r => { const x = S.rounds[r]; return x?.day1 ? `${fmtDate(x.day1)}${x.day2 ? ' and ' + fmtDate(x.day2) : ''}` : ''; };
const teamId = t => S.teams[t]?.id;
const canCaptain = t => !!me && (me.isAdmin || me.captainOf.includes(teamId(t)));
const myTeam = () => (me?.personId && S.pm[me.personId] ? S.pm[me.personId].t : null);
const captainTeams = () => S.teams.map((_, i) => i).filter(canCaptain);
// Playing host (build step 4, user decision 13 Dec 2026; migration 012): a host on a team has no host rights in
// a match of his own team. There he is a player, or a captain if he is one. Other matches: full host rights.
const playsIn = f => { const t = myTeam(); return t != null && (f.h === t || f.a === t); };
const hostIn = f => !!me?.isAdmin && !playsIn(f);
const captainIn = (t, f) => !!me && (hostIn(f) || me.captainOf.includes(teamId(t)));
const editableIn = (r, f) => !!me && (hostIn(f) || (active() && R.roundStatus(S, r) !== 'done'));
const canReport = (f, r, b) => {
  if (!editableIn(r, f)) return false;
  if (!hostIn(f) && !R.resultsOpen(S, r)) return false; // results close at 23:00 IST on playing day 2
  if (captainIn(f.h, f) || captainIn(f.a, f)) return true;
  const Lh = S.lineups[f.h + '|' + r], La = S.lineups[f.a + '|' + r];
  return !!me.personId && (Lh?.b[b] === me.personId || La?.b[b] === me.personId);
};
// sr = false where visible text already says the colour (the Fixtures key), so screen readers do not read it twice.
const dot = (w, sr = true) => `<i class="c ${w ? 'w' : 'k'}" title="${w ? 'White' : 'Black'}"${sr ? '' : ' aria-hidden="true"'}>${sr ? `<span class="vh">${w ? 'White' : 'Black'}</span>` : ''}</i>`;
const emptySl = () => ({ h: ['', '', ''], a: ['', '', ''] });
const nextOpen = t => { for (let r = 0; r < S.fixtures.length; r++) if (!S.lineups[t + '|' + r]) return r; return null; };
const firstOpen = () => R.activeRound(S);
const say = (m, err = false) => { ui.msg = m; ui.err = err; };
// Brings the roster check result into view after a render.
const showCheck = () => { const b = $('#rcheck'); if (b && b.firstElementChild) b.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
const REASON = { disqualified: 'disqualified', withdrew: 'withdrew' };
// "left from Round 3 (disqualified)" / "replacement from Round 3", for player lists.
const dbLabel = d => (d < 0 ? R.roundLabel(LG.mock, d - R.MOCK_BASE) : d >= R.PLAYOFF_BASE ? R.roundLabel(LG.po, d - R.PLAYOFF_BASE) : R.roundLabel(LG, d));
const leftNote = p => (p.left != null ? ` (left from ${dbLabel(p.left)}: ${REASON[p.reason] || 'left'})` : p.joined != null ? ` (replacement from ${dbLabel(p.joined)})` : '');

// While a save runs: buttons are disabled, #app is aria-busy and the Save changes button says "Saving...".
function busyState(on) {
  $('#app').setAttribute('aria-busy', on);
  for (const b of document.querySelectorAll('button[data-act]:not([data-act="toastx"])')) b.disabled = on;
  const sv = $('#pendbar [data-act="psave"]');
  if (sv && on) sv.textContent = 'Saving…';
}

async function act(fn, okMsg) {
  if (ui.busy) return;
  ui.busy = true;
  // Read the focus before busyState disables the focused button: a disabled button drops focus to <body> (#18).
  const fk = focusKey();
  busyState(true);
  try { await fn(); if (okMsg) say(okMsg); ui.draft = {}; await reload(); }
  catch (e) { say(e.message || String(e), true); }
  ui.busy = false;
  busyState(false);
  render(fk);
}

async function reload() {
  seasons = await store.listSeasons();
  let s = seasons.find(x => x.slug === ui.slug) || seasons.find(x => x.status === 'active') || seasons[0];
  if (!s) { S = null; if (me) me.isAdmin = !!me.allSeasons; return; }
  if (LG?.season.id !== s.id) { ui.r = -1; ui.draft = {}; }
  ui.slug = s.slug;
  LG = await store.loadSeason(s.id);
  loadedAt = Date.now();
  await loadEntries();
  if (LG.season.status === 'setup' || ui.view === 'auction') await auctionLoad().catch(() => {}); else AU = { ...AU, st: null, sig: '' };
  // Organizers (hosts.permanent) are hosts of every season; a season host only of his own season.
  if (me) me.isAdmin = !!me.allSeasons || (me.hostSeasons || []).includes(LG.season.id);
  await loadVice();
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
}

// ------------------------------------------------------------------ header

function header() {
  const auth = store.demo
    ? `<label class="who">Demo: act as<select data-act="actas"><option value="guest">Visitor (not signed in)</option><option value="admin"${store.actAs === 'admin' ? ' selected' : ''}>Host</option>${store.people()[0] ? `<option value="host:${store.people()[0].id}"${store.actAs.startsWith('host:') ? ' selected' : ''}>Host who plays (${esc(store.people()[0].name)})</option>` : ''}${
        store.people().map(p => `<option value="${p.id}"${store.actAs === p.id ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>${store.actAs === 'guest' ? '<button class="ghost sm" data-act="register">New player? Register</button>' : ''}`
    : me
      ? `<span class="who">${esc(me.name || me.email)}${me.allSeasons ? ' · organizer' : me.isAdmin ? ' · host' : ''} <button class="ghost sm" data-act="signout">Sign out</button></span>`
      : `<form class="who" data-form="signin"><input type="email" name="email" required placeholder="Your email" aria-label="Email"><button class="sm">Email me a sign-in link</button><button type="button" class="ghost sm" data-act="register">New player? Register</button></form>`;
  const sel = seasons.length
    ? `<label class="who">Season<select data-act="season">${seasons.map(s => `<option value="${esc(s.slug)}"${s.slug === ui.slug ? ' selected' : ''}>${esc(s.name)}${s.status === 'completed' ? ' (completed)' : s.status === 'setup' ? ' (upcoming)' : ' (in progress)'}</option>`).join('')}</select></label>`
    : '';
  // App bar (build step 6): title, who is signed in with team and role, season, sign-in. Five buttons below or at the bottom.
  const mt = me && S ? myTeam() : null, capT = me && S ? S.teams.find(T => me.captainOf.includes(T.id)) : null;
  const role = !me ? 'Visitor' : me.allSeasons ? 'Organizer' : me.isAdmin ? 'Host' : capT ? (capT.captainId === me.personId ? 'Captain' : 'Vice-captain') : me.personId ? 'Player' : '';
  const sub = [me ? me.name || me.email : null, mt != null ? S.teams[mt].name : capT?.name, role].filter(Boolean).map(esc).join(' · ');
  $('#top').innerHTML = `<div class="band hd"><div><h1>SPL League Desk</h1><p class="who-line">${sub}</p></div><div class="bar">${sel}${auth}</div></div>`;
  $('#nav').innerHTML = GROUPS.map(g => `<a href="${href(g.views[0])}" class="${g.views.includes(ui.view) ? 'on' : ''}"${g.views.includes(ui.view) ? ' aria-current="page"' : ''}><i aria-hidden="true">${g.ic}</i><span>${g.label}</span></a>`).join('');
}

// ------------------------------------------------------------------ views

const RS_TXT = { done: 'completed', active: 'in progress', upcoming: 'upcoming' };
// Mock round chips (M1, M2) come first, then league rounds (R1 ...).
const chip = (P, r) => { const st = R.roundStatus(P, r), on = r === ui.r && !!P.isMock === ui.mock;
  return `<button data-act="round" data-r="${r}"${P.isMock ? ' data-m="1"' : ''} class="rs-${st}${on ? ' on' : ''}${P.isMock ? ' mock' : ''}" title="${R.roundLabel(P, r)}: ${RS_TXT[st]}" aria-pressed="${on}">${R.roundShort(P, r)}</button>`; };
const roundChips = () => `<div class="chips scroll">${LG.mock.fixtures.map((_, r) => chip(LG.mock, r)).join('')}${LG.fixtures.map((_, r) => chip(LG, r)).join('')}</div>
  <p class="legend"><span class="rs-done">Completed</span><span class="rs-active">In progress</span><span class="rs-upcoming">Upcoming</span><span class="sel">Selected</span></p>`;
const teamSel = list => `<label class="fld">Team<select data-act="team">${(list || S.teams.map((_, i) => i)).map(i => `<option value="${i}"${i === ui.t ? ' selected' : ''}>${esc(S.teams[i].name)}</option>`).join('')}</select></label>`;
const statusNote = () => S.season.status === 'completed'
  ? `<p class="msg">${esc(S.season.name)} is completed. This is the kept record: only a host can change it.</p>`
  : S.season.status === 'setup' ? `<p class="msg">${esc(S.season.name)} is upcoming.${hasMock() ? ' Mock rounds are open for practice: see M1, M2 above the rounds.' : ''} The host adds the roster and fixtures on More → Setup, then starts the season.</p>` : '';
const roundNote = r => (R.roundStatus(S, r) === 'done' && active()
  ? `<p class="note">${rl(r)} is completed. Only a host can change its lineups and results.</p>` : '')
  + (S.isMock ? `<p class="note mocknote">${rl(r)} is a practice round. Taking part is optional for teams and players. A team may field 1 to ${R.leagueBoards(S)} players from any pots. With an odd number of teams one team rests in a mock round. Mock results show on Fixtures → Mock rounds and never count in the league table.</p>` : '');
// "Rests: Team X" for a round in which a team has no match (an odd number of teams).
const restsNote = (P, r) => { const x = R.resting(P, r); return x.length ? `<p class="note">Rests: ${x.map(t => esc(P.teams[t].name)).join(', ')}. A rest scores nothing: no match points, no board points.</p>` : ''; };
const penaltyText = () => (S.isMock ? 'A late mock lineup has no penalty.' : `A late lineup costs ${R.fmt(S.season.latePenalty)} team point${S.season.latePenalty === 1 ? '' : 's'}.`);

function noFixtures() {
  if (S !== LG) return `<section class="band"><h2>${esc(LG.season.name)}</h2>${statusNote()}<p class="sub">No fixtures yet.</p>${roundChips()}</section>`; return `<section class="band"><h2>${esc(S.season.name)}</h2>${statusNote()}<p class="sub">No fixtures yet.</p></section>`; }

function vFixtures() {
  if (!anyFixtures()) return noFixtures();
  if (!S.fixtures.length) return `<section class="band">${statusNote()}<p class="sub">No league fixtures yet.</p>${roundChips()}</section>`;
  const r = ui.r, d = roundDays(r), st = R.roundStatus(S, r);
  const allIn = S.fixtures[r].every((_, i) => R.matchScore(S, r, i).done);
  const close = me?.isAdmin && active() && st === 'active'
    ? `<div class="row"><button class="ghost" data-act="closeround" data-r="${r}">Close ${rl(r)}</button></div><p class="note">${allIn ? 'All results are in.' : 'Some results are missing. When you close the round, each board without a result is discarded: 0 points for both players. Enter any exception first.'} Closing locks the round for captains and players.</p>`
    : me?.isAdmin && active() && st === 'done' ? `<div class="row"><button class="ghost" data-act="openround" data-r="${r}">Reopen ${rl(r)}</button></div>` : '';
  const mt = myTeam(), hidden = mt != null && R.revealed(S, r) && st !== 'done' && !S.submitted.has(mt + '|' + r)
    ? `<p class="msg err">${esc(S.teams[mt].name)} has not sent its ${rl(r)} lineup. ${me?.isAdmin ? 'The opponent\'s lineup in your own match stays hidden until it does; as a host you see the other matches.' : 'Other lineups of this round stay hidden until it does.'} ${penaltyText()}</p>` : '';
  return `<section class="band">${statusNote()}${hidden}<h2>${rl(r)} fixtures${d ? ` · ${esc(d)}` : ''}</h2><p class="sub">Games start before 23:00 on match day. Board points for a win: ${S.season.bp.join(', ')}; half for a draw. ${dot(1, false)} White ${dot(0, false)} Black.</p>${roundChips()}${roundNote(r)}${close}${restsNote(S, r)}<div class="grid">${S.fixtures[r].map((f, i) => matchCard(r, i, f)).join('')}</div></section>`;
}

function matchCard(r, i, f) {
  const Lh = S.lineups[f.h + '|' + r], La = S.lineups[f.a + '|' + r], H = S.teams[f.h], A = S.teams[f.a], s = R.matchScore(S, r, i);
  let body;
  const lateTxt = t => (S.late.has(t + '|' + r) ? ' (late)' : '');
  const st = t => (S.submitted.has(t + '|' + r) ? 'submitted' + lateTxt(t) : 'pending');
  if (!(Lh && La)) body = `<p class="wait">Lineups: ${esc(H.name)} ${st(f.h)}, ${esc(A.name)} ${st(f.a)}. ${!R.revealed(S, r) ? `Lineups of ${rl(r)} are shown at ${esc(deadline(r))}.` : S.submitted.has(f.h + '|' + r) && S.submitted.has(f.a + '|' + r) ? 'Hidden until your team sends its own lineup.' : 'Shown when both lineups of this match are in.'}</p>`;
  else {
    const res = S.results[r + '|' + i] || [], urls = S.urls[r + '|' + i] || [];
    body = S.season.bp.map((pt, b) => {
      const hp = S.pm[Lh.b[b]], ap = S.pm[La.b[b]], hw = R.homeWhite(f, b);
      if (!hp || !ap) return `<div class="bd"><span class="bn">B${b + 1}<small>${pt}</small></span><span class="pl">${esc(hp?.name || '–')}</span><span class="rs">No game</span><span class="pl r">${esc(ap?.name || '–')}</span></div>`;
      const cell = canReport(f, r, b)
        ? `<select data-act="res" data-r="${r}" data-i="${i}" data-b="${b}" aria-label="Board ${b + 1} result">${RES.map(([v, l]) => `<option value="${v}"${(res[b] || '') === v ? ' selected' : ''}>${l}</option>`).join('')}</select>`
        : `<span class="rs">${res[b] ? RES_TXT[res[b]] : R.roundClosed(S, r) ? RES_TXT.Z : '–'}</span>`;
      const tg = (S.sources[r + '|' + i] || [])[b] === 'telegram' ? '<em class="tg">from Telegram</em>' : '';
      return `<div class="bd"><span class="bn">B${b + 1}<small>${pt}</small></span><span class="pl">${dot(hw)}${esc(hp?.name)} <em>${esc(hp?.pot)}</em></span>${cell}<span class="pl r">${esc(ap?.name)} <em>${esc(ap?.pot)}</em>${dot(!hw)}</span>${tg}${R.safeGameUrl(urls[b]) ? `<a class="gl" href="${esc(R.safeGameUrl(urls[b]))}" target="_blank" rel="noopener">Game ${b + 1} on Lichess</a>` : ''}</div>`;
    }).join('') + slotsBlock(r, i, Lh, La);
  }
  return `<article class="card"><header><b>${esc(H.name)}${lateTxt(f.h) ? ' <small class="bad">late</small>' : ''}</b><span class="sc">${R.fmt(s.h)} – ${R.fmt(s.a)}</span><b class="r">${esc(A.name)}${lateTxt(f.a) ? ' <small class="bad">late</small>' : ''}</b></header>${forfeitBlock(r, i, f)}${body}</article>`;
}

// Forfeit. League: automatic at 13:00 IST on playing day 1 for a missing lineup; a host can undo it (user rule, 13 Dec 2026).
// Playoffs: a host confirms it (decision of 11 Dec 2026).
const ffName = (f, side) => (side === 'both' ? `${S.teams[f.h].name} and ${S.teams[f.a].name}` : S.teams[side === 'h' ? f.h : f.a].name);
const ffAtText = r => { const d = S.rounds[r]?.day1; return d ? `13:00 IST on ${fmtDate(d)}` : '13:00 IST on playing day 1'; };
function forfeitBlock(r, i, f) {
  if (S.isMock) return '';
  const all = R.fmt(S.season.bp.reduce((x, y) => x + y, 0)), ff = R.forfeit(S, r, i);
  const win = side => (side === 'both' ? 'Both teams score 0.' : `${esc(S.teams[side === 'h' ? f.a : f.h].name)} wins every board (${all} board points); ${esc(ffName(f, side))} scores 0.`);
  if (!S.isPlayoff) {
    if (f.ff === 'none') return `<p class="note">A host cancelled the automatic forfeit of this match.${hostIn(f) && R.autoForfeit(S, r, i) ? ` <button class="ghost sm" data-act="forfeit" data-id="${f.id}" data-side="">Restore the forfeit</button>` : ''}</p>`;
    if (ff) return `<p class="msg err">Forfeit: ${esc(ffName(f, ff))} had no lineup at ${esc(ffAtText(r))}. ${win(ff)}${hostIn(f) ? ` <button class="ghost sm" data-act="forfeit" data-id="${f.id}" data-side="none">Undo forfeit</button>` : ''}</p>`;
    if (!R.revealed(S, r)) return '';
    const miss = [f.h, f.a].filter(t => !S.submitted.has(t + '|' + r));
    return miss.length ? `<p class="note">${esc(miss.map(t => S.teams[t].name).join(' and '))} ${miss.length > 1 ? 'have' : 'has'} no lineup yet. A lineup sent now is late. With no lineup at ${esc(ffAtText(r))}, the match is a forfeit.</p>` : '';
  }
  if (f.ff) return `<p class="msg err">Forfeit confirmed by a host: ${esc(ffName(f, f.ff))} ${f.ff === 'both' ? 'both lose' : 'loses'}${f.ff === 'both' ? '' : `; ${esc(S.teams[f.ff === 'h' ? f.a : f.h].name)} wins every board`}.${hostIn(f) ? ` <button class="ghost sm" data-act="forfeit" data-id="${f.id}" data-side="">Undo forfeit</button>` : ''}</p>`;
  const due = R.forfeitDue(S, r, i);
  if (!due) return '';
  return hostIn(f)
    ? `<p class="note">${esc(ffName(f, due))} ${due === 'both' ? 'have' : 'has'} no lineup after the deadline. <button class="ghost sm danger" data-act="forfeit" data-id="${f.id}" data-side="${due}">Confirm forfeit: ${esc(ffName(f, due))}</button></p>`
    : `<p class="note">${esc(ffName(f, due))} ${due === 'both' ? 'have' : 'has'} no lineup after the deadline. A host decides whether the match is forfeited.</p>`;
}

function slotsBlock(r, i, Lh, La) {
  if (!me) return `<p class="note">Sign in to see time slots.</p>`;
  const key = r + '|' + i;
  return `<details class="slots" data-k="${key}"${ui.open[key] ? ' open' : ''}><summary>Time slots and agreed times</summary>${S.season.bp.map((_, b) => {
    if (!Lh.b[b] || !La.b[b]) return '';
    const sl = S.slots[key + '|' + b] || emptySl(), ag = R.agree(sl), ls = x => x.filter(Boolean).map(v => fmtSlot(r, v)).join(', ') || 'no slots yet';
    return `<div class="sl"><b>Board ${b + 1}</b><p class="note">${esc(S.pm[Lh.b[b]]?.name)}: ${esc(ls(sl.h))} · ${esc(S.pm[La.b[b]]?.name)}: ${esc(ls(sl.a))}</p><p class="${ag.ok ? 'ok' : 'bad'}">${esc(agreeText(r, ag))}</p></div>`;
  }).join('')}</details>`;
}

function slotRow(r, i, b, t, side, pid, oppPid, canEdit) {
  const sl = S.slots[r + '|' + i + '|' + b] || emptySl(), os = side === 'h' ? 'a' : 'h', ag = R.agree(sl);
  const d = `data-r="${r}" data-i="${i}" data-b="${b}" data-t="${t}"`;
  const inputs = canEdit
    ? `<div class="tm">${sl[side].map((v, j) => { const p = R.parseSlot(v);
        return `<div class="slot"><select data-act="slot" ${d} data-j="${j}" data-k="day" aria-label="${esc(S.pm[pid]?.name)} slot ${j + 1} day">${[1, 2].map(n => `<option value="${n}"${(p?.day || 1) === n ? ' selected' : ''}>${esc(dayLabel(r, n))}</option>`).join('')}</select><input type="time" value="${p ? v.slice(-5) : ''}" max="22:59" data-act="slot" ${d} data-j="${j}" data-k="time" aria-label="${esc(S.pm[pid]?.name)} slot ${j + 1} time"></div>`; }).join('')}</div>`
    : `<p class="note">${esc(sl[side].filter(Boolean).map(v => fmtSlot(r, v)).join(', ') || 'No slots yet')}</p>`;
  return `<div class="sl"><b>Board ${b + 1}: ${esc(S.pm[pid]?.name)}</b>${inputs}${oppPid ? `<p class="note">Opponent ${esc(S.pm[oppPid]?.name)}: ${esc(sl[os].filter(Boolean).map(v => fmtSlot(r, v)).join(', ') || 'no slots yet')}</p><p class="${ag.ok ? 'ok' : 'bad'}">${esc(agreeText(r, ag))}</p>` : '<p class="note">The opponent and the agreed time appear after the lineup deadline (23:30), once both lineups are in.</p>'}</div>`;
}

// ------------------------------------------------------------------ navigation, Home, More (build step 6, 13 Dec 2026)

// Five buttons. Each button holds a group of views; a switch at the top of a group view picks one of them.
const GROUPS = [
  { k: 'home', label: 'Home', ic: '⌂', views: ['home'] },
  { k: 'team', label: 'My team', ic: '♜', views: ['team'] },
  { k: 'fixtures', label: 'Fixtures', ic: '▦', views: ['fixtures', 'mock', 'playoffs'] },
  { k: 'table', label: 'Table', ic: '☰', views: ['table', 'players', 'boards'] },
  { k: 'more', label: 'More', ic: '⋯', views: ['more', 'rules', 'guide', 'seasons', 'auction', 'setup'] },
];
const SHORT = { fixtures: 'League', mock: 'Mock rounds', playoffs: 'Playoffs', table: 'Teams', players: 'Players', boards: 'Board coverage', rules: 'Rules', guide: 'Guide', seasons: 'Seasons', auction: 'Auction', setup: 'Setup' };
const groupOf = v => GROUPS.find(g => g.views.includes(v)) || GROUPS[0];
const viewShown = v => (v !== 'setup' || !!me?.isAdmin) && (v !== 'mock' || hasMock()) && (v !== 'auction' || !!AU.st);
const href = v => `#/${esc(ui.slug)}/${v}`;
function groupSwitch() {
  const vs = groupOf(ui.view).views.filter(v => v !== 'more' && viewShown(v));
  return vs.length > 1 && ui.view !== 'more' ? `<nav class="seg band" aria-label="${esc(groupOf(ui.view).label)}">${vs.map(v => `<a href="${href(v)}" class="${v === ui.view ? 'on' : ''}"${v === ui.view ? ' aria-current="page"' : ''}>${SHORT[v]}</a>`).join('')}</nav>` : '';
}

// Hours and minutes until a time, for deadlines: "2 h 26 min", or a date when it is days away.
const until = t => { const m = Math.round((t - Date.now()) / 60000); return m < 0 ? null : m < 60 ? `${m} min` : m < 48 * 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : null; };
const pill = (cls, txt) => `<span class="pill ${cls}">${esc(txt)}</span>`;
const todo = (ic, title, sub, p, to) => `<a class="todo" href="${to}"><span class="ic" aria-hidden="true">${ic}</span><span class="tx"><b>${esc(title)}</b>${sub ? `<span>${esc(sub)}</span>` : ''}</span>${p}</a>`;
// The league round a person should look at: the first round that is not completed.
const homeRound = () => { const k = LG.fixtures.findIndex((_, r) => R.roundStatus(LG, r) !== 'done'); return k < 0 ? LG.fixtures.length - 1 : k; };

// Home of any other season: a link to each upcoming season with open entries.
const otherEntriesCard = () => seasons.filter(x => x.slug !== ui.slug && x.status === 'setup' && x.entries_open && !x.entries_closed_at)
  .map(x => `<a class="card entry" href="#/${esc(x.slug)}/home"><h3>Entries are open for ${esc(x.name)}</h3><p class="sub">Read the rules and join.</p></a>`).join('');

function vHome() {
  if (!LG.fixtures.length) return `<section class="band">${statusNote()}<h2>${esc(LG.season.name)}</h2><p class="sub">No league fixtures yet.${hasMock() ? ' Mock rounds are open: see Fixtures.' : ''}</p>${otherEntriesCard()}${auctionCard()}${entriesCard()}${captainCard()}${S.teams.length ? miniTable(null) : ''}</section>`;
  const t = myTeam() ?? (me ? S.teams.findIndex(T => me.captainOf.includes(T.id)) : -1), mine = t != null && t >= 0 ? t : null;
  const r = homeRound();
  return `<section class="band home">${statusNote()}${otherEntriesCard()}${auctionCard()}${entriesCard()}${captainCard()}${mine != null ? nextMatch(mine, r) : ''}${me ? todoCard(mine) : `<div class="card"><h3>Your tasks</h3><p class="sub">Sign in with the email the hosts have for you. Then this page lists your lineup, time windows and results, with deadlines.</p></div>`}
  ${roundList(r)}${miniTable(mine)}</section>`;
}

function nextMatch(t, r) {
  const i = R.fixIdx(S, t, r), T = S.teams[t], days = roundDays(r);
  if (i < 0) return `<div class="card"><div class="k">${rl(r)}${days ? ' · ' + esc(days) : ''}</div><div class="big">${esc(T.name)} rests</div><p class="sub">No match, no lineup, no points this round.</p></div>`;
  const f = S.fixtures[r][i], o = f.h === t ? f.a : f.h, inn = S.submitted.has(t + '|' + r), rev = R.revealed(S, r), left = until(R.revealAt(S, r));
  const p = inn ? pill('ok', 'Lineup in') : rev ? pill('bad', 'Lineup late') : left ? pill('warn', `Lineup due in ${left}`) : pill('', `Lineup due ${deadline(r)}`);
  return `<a class="card next" href="${href('team')}"><div class="k">${rl(r)}${days ? ' · ' + esc(days) : ''}</div><div class="big">${esc(T.name)} v ${esc(S.teams[o].name)}</div><div class="row">${p}${pill('', 'Deadline 23:30 IST')}</div></a>`;
}

function todoCard(mine) {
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
      rev ? pill('bad', 'Late') : left ? pill('warn', `Due in ${left}`) : pill('', 'Open'), href('team')));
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
    if (res) { done.push(todo('✓', `${rl(r)} result`, `Board ${b + 1}: ${resFor(res, home)}`, pill('ok', 'Done'), href('team'))); return; }
    if (!oid) { if (!n) out.push(todo('⏱', 'Give your time windows', `${rl(r)}, board ${b + 1}: ${n} of 3 saved`, pill('warn', 'Open'), href('team'))); return; }
    if (ag.ok) out.push(todo('♞', `Play ${S.pm[oid]?.name}`, `${rl(r)}, board ${b + 1}: agreed ${dayLabel(r, ag.day)} at ${ag.at}`, pill('ok', 'Agreed'), href('team')));
    else out.push(todo('⏱', 'Agree a start time', `${rl(r)}, board ${b + 1} v ${S.pm[oid]?.name}: ${n} of 3 windows saved. ${ag.t}`, pill('warn', 'Open'), href('team')));
    if (R.resultsOpen(S, r) && R.roundStatus(S, r) === 'active') out.push(todo('✎', `Record the ${rl(r)} result`, `Board ${b + 1} v ${S.pm[oid]?.name}. Results close at 23:00 IST on playing day 2.`, pill('', 'Open'), href('team')));
  });
  // Hosts: missing lineups, missing results, round to close.
  if (me.isAdmin && active()) {
    const r = homeRound();
    if (R.roundStatus(S, r) === 'active') {
      const noL = S.fixtures[r].flatMap(f => [f.h, f.a]).filter(t => !S.submitted.has(t + '|' + r));
      const missing = S.fixtures[r].reduce((a, f, i) => { const Lh = S.lineups[f.h + '|' + r], La = S.lineups[f.a + '|' + r], res = S.results[r + '|' + i] || [];
        return a + (Lh && La ? S.season.bp.filter((_, b) => Lh.b[b] && La.b[b] && !res[b]).length : 0); }, 0);
      if (noL.length && R.revealed(S, r)) out.push(todo('!', `${noL.length} team${noL.length === 1 ? '' : 's'} without a ${rl(r)} lineup`, noL.map(t => S.teams[t].name).join(', '), pill('bad', 'Host'), href('fixtures')));
      out.push(missing ? todo('✎', `${rl(r)}: ${missing} result${missing === 1 ? '' : 's'} missing`, 'Check the Fixtures page.', pill('', 'Host'), href('fixtures'))
        : todo('✓', `Close ${rl(r)}`, 'All results are in.', pill('ok', 'Host'), href('fixtures')));
    }
  }
  const list = [...out, ...done.slice(-1)];
  return `<div class="card"><h3>To do</h3>${list.length ? list.join('') : '<p class="sub">Nothing to do now.</p>'}</div>`;
}

// The matches of one round, short.
function roundList(r) {
  return `<div class="card"><div class="row sp"><h3>${rl(r)} matches</h3><a href="${href('fixtures')}" class="more">All fixtures</a></div>${S.fixtures[r].map((f, i) => { const s = R.matchScore(S, r, i);
    return `<div class="mrow"><span>${esc(S.teams[f.h].name)}</span><b>${R.fmt(s.h)} – ${R.fmt(s.a)}</b><span>${esc(S.teams[f.a].name)}</span></div>`; }).join('')}${restsNote(S, r)}</div>`;
}

// The top of the league table; the person's own team is always shown.
function miniTable(mine) {
  const rows = R.standings(S), k = rows.findIndex(x => x.name === S.teams[mine]?.name), show = rows.map((x, n) => ({ x, n })).filter(({ n }) => n < 5 || n === k);
  return `<div class="card"><div class="row sp"><h3>League table</h3><a href="${href('table')}" class="more">Full table</a></div><table class="mini"><thead><tr><th>#</th><th>Team</th><th>P</th><th>Pts</th></tr></thead><tbody>${show.map(({ x, n }) => `<tr${n === k ? ' class="mine"' : ''}><td>${n + 1}</td><td>${esc(x.name)}</td><td>${x.P}</td><td><b>${R.fmt(x.Pts)}</b></td></tr>`).join('')}</tbody></table></div>`;
}

function vMore() {
  const items = [['rules', 'Rules', 'Tournament rules and this season’s settings.'], ['guide', 'Guide', 'How the app works for players, captains and hosts.'],
    ['boards', 'Board coverage', 'Games per board for every player of a team.'], ['players', 'Player leaderboard', 'Board points of every player.'],
    ['seasons', 'Seasons', 'Every season, past and upcoming.'], ...(AU.st ? [['auction', 'Auction', 'Live board: lot, teams, pots and the public log.']] : []), ...(me?.isAdmin ? [['setup', 'Setup', 'Hosts: season rules, roster, captains, fixtures, hosts.']] : [])];
  return `<section class="band"><h2>More</h2><div class="menu">${items.map(([v, t, d]) => `<a class="card" href="${href(v)}"><b>${t}</b><span>${d}</span></a>`).join('')}</div></section>`;
}

// My team games (build step 5, user decision 13 Dec 2026). Replaces My games and Captain.
// One team: the previous and the selected round side by side, both lineups with every player's time windows and the
// agreed time (the opponent side follows the lineup visibility rule); your own game (windows, result);
// captain tools (lineup, substitution, everyone's windows) for the captain, the vice-captain and hosts with rights in the match.
const lsWin = (r, x) => x.filter(Boolean).map(v => fmtSlot(r, v)).join(', ');
// A result from one team's side: 1–0 = that team won the board.
const resFor = (v, home) => (!v ? '' : home || v === 'D' || v === 'X' || v === 'Z' ? RES_TXT[v] : RES_TXT[v === 'H' ? 'A' : 'H']);

function vTeam() {
  if (!anyFixtures()) return noFixtures();
  if (!me) return `<section class="band"><h2>My team games</h2><p class="sub">Sign in with the email the hosts have for you to see your team's games, lineups and time windows.</p></section>`;
  const mine = myTeam();
  const list = me.isAdmin ? S.teams.map((_, i) => i) : [...new Set([...(mine != null ? [mine] : []), ...captainTeams()])];
  if (!list.length) return `<section class="band"><h2>My team games</h2><p class="sub">You are not on a team in ${esc(S.season.name)}. If this is wrong, ask a host to check your email in the roster.</p></section>`;
  if (!list.includes(ui.t)) ui.t = mine ?? list[0];
  if (!S.fixtures.length) return `<section class="band">${statusNote()}<p class="sub">No league fixtures yet.</p>${roundChips()}</section>`;
  // The selected round can belong to another set of rounds (league or mock) after a switch: fall back to the current round.
  if (!S.fixtures[ui.r]) ui.r = firstOpen();
  const t = ui.t, r = ui.r, T = S.teams[t];
  return `<section class="band lineup">${statusNote()}<h2>My team games: ${esc(T.name)}</h2>${list.length > 1 ? teamSel(list) : ''}${roundChips()}${roundNote(r)}
  <div class="tgrid">${r > 0 ? teamRound(t, r - 1, R.roundStatus(S, r - 1) === 'active' ? 'In progress' : 'Previous') : ''}${teamRound(t, r, r > 0 ? 'Selected' : 'This round')}</div>${captainPanel(t, r)}${viceBox(t)}</section>`;
}

// Vice-captain volunteering (migration 018, IH-4). VV = volunteers by team id, for the teams this person may see.
let VV = {};
async function loadVice() {
  VV = {};
  if (!me || LG.season.status === 'completed') return;
  const mine = LG.teams.filter(T => me.isAdmin || T.captainId === me.personId || T.viceId === me.personId || T.players.some(p => p.id === me.personId && p.left == null));
  try { await Promise.all(mine.map(async T => { VV[T.id] = await store.viceVolunteers(T.id); })); } catch { /* migration 018 is not applied yet: no box */ }
}
function viceBox(t) {
  const T = S.teams[t], vv = VV[T?.id];
  if (!me || !vv) return '';
  const isCap = !!me.personId && T.captainId === me.personId, isVice = !!me.personId && T.viceId === me.personId;
  const mem = T.players.some(p => p.id === me.personId && p.left == null), vp = T.players.find(p => p.id === T.viceId), tm = ` data-team="${esc(T.id)}"`;
  let b = `<p class="sub">Vice-captain: <b>${vp ? esc(vp.name) : 'none'}</b>. A player on the team can volunteer. The captain or a host confirms one volunteer, or names a player.</p>`;
  if (mem && !isCap && !isVice && !me.isAdmin) { const on = vv.some(v => v.is_me); b += `<div class="row"><button class="ghost"${tm} data-act="vicevol" data-on="${on ? '' : '1'}">${on ? 'Withdraw' : 'Volunteer as vice-captain'}</button></div>${on ? '<p class="note">You volunteered. The captain or a host can confirm you.</p>' : ''}`; }
  if (isVice) b += (vv.length ? `<p class="sub">Volunteers: ${vv.map(v => esc(v.name)).join(', ')}</p>` : '<p class="note">No volunteers.</p>') + `<div class="row"><button class="ghost"${tm} data-act="vicestep">Step down</button></div>`;
  if (isCap || me.isAdmin) {
    b += vv.length ? `<ul>${vv.map(v => `<li>${esc(v.name)} <button class="ghost sm"${tm} data-act="vicego" data-id="${esc(v.person_id)}">Confirm</button></li>`).join('')}</ul>` : '<p class="note">No volunteers.</p>';
    b += `<div class="row"><select aria-label="Name vice-captain"><option value="">Choose player</option>${T.players.filter(p => p.left == null && p.id !== T.captainId && p.id !== T.viceId).map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</select><button${tm} data-act="vicename">Name vice-captain</button>${vp ? `<button class="ghost"${tm} data-act="viceclear">Clear</button>` : ''}</div>`;
  }
  return `<div class="card vice"><h3>Vice-captain</h3>${b}</div>`;
}

function teamRound(t, r, label) {
  if (!S.fixtures[r]) return '';
  const T = S.teams[t], i = R.fixIdx(S, t, r), head = `<header><b>${label} · ${rl(r)}</b><span class="sc">${esc(roundDays(r))}</span></header>`;
  if (i < 0) return `<article class="card">${head}<p class="wait">${esc(T.name)} rests in ${rl(r)}: no match, no lineup, no points.</p></article>`;
  const f = S.fixtures[r][i], home = f.h === t, o = home ? f.a : f.h, O = S.teams[o], L = S.lineups[t + '|' + r], oL = S.lineups[o + '|' + r];
  const s = R.matchScore(S, r, i), st = x => (S.submitted.has(x + '|' + r) ? (S.late.has(x + '|' + r) ? 'in (late)' : 'in') : 'not in');
  const res = S.results[r + '|' + i] || [], key = r + '|' + i, side = home ? 'h' : 'a', os = home ? 'a' : 'h';
  const hidden = !R.revealed(S, r) ? `shown at ${deadline(r)}` : S.submitted.has(o + '|' + r) ? 'hidden until your team’s lineup is in' : 'no lineup yet';
  const sum = `<p class="sub"><b>${esc(T.name)}</b> ${R.fmt(home ? s.h : s.a)} – ${R.fmt(home ? s.a : s.h)} <b>${esc(O.name)}</b> · lineups: ${esc(T.name)} ${st(t)}, ${esc(O.name)} ${st(o)}</p>`;
  let rows = '';
  if (L) rows = `<div class="scroll"><table class="tg"><thead><tr><th>Bd</th><th>${esc(T.name)}</th><th>${esc(O.name)}</th><th>Result</th></tr></thead><tbody>${S.season.bp.map((pt, b) => {
    const pid = L.b[b], oid = oL ? oL.b[b] : null, sl = S.slots[key + '|' + b] || emptySl(), ag = R.agree(sl), w = home ? R.homeWhite(f, b) : !R.homeWhite(f, b);
    const tag = pid === T.captainId ? ' <em>(C)</em>' : pid === T.viceId ? ' <em>(VC)</em>' : '';
    const me1 = pid ? `${dot(w)}${esc(S.pm[pid]?.name)}${tag}<small>${esc(lsWin(r, sl[side]) || 'no windows yet')}</small>` : '–';
    const op = !oL ? `<small>${esc(hidden)}</small>` : oid ? `${dot(!w)}${esc(S.pm[oid]?.name)}<small>${esc(lsWin(r, sl[os]) || 'no windows yet')}</small>` : '–';
    const agree = pid && oid && !res[b] ? `<tr class="ag"><td></td><td colspan="3" class="${ag.ok ? 'ok' : 'bad'}">${ag.ok ? '✓ ' : '! '}${esc(agreeText(r, ag))}</td></tr>` : '';
    return `<tr${pid && pid === me.personId ? ' class="mine"' : ''}><td>${b + 1}<small>${pt}</small></td><td>${me1}</td><td>${op}</td><td>${esc(resFor(res[b], home) || (pid && oid ? '–' : ''))}</td></tr>${agree}`;
  }).join('')}</tbody></table></div>`;
  else rows = `<p class="wait">${esc(T.name)} has no ${rl(r)} lineup yet.${oL ? '' : ` ${esc(O.name)}: ${esc(hidden)}.`}</p>`;
  const note = playsIn(f) && me.isAdmin && !captainIn(t, f) ? `<p class="note">You play in this match, so another host makes corrections in it.</p>` : '';
  return `<article class="card">${head}${sum}${forfeitBlock(r, i, f)}${note}${rows}${myGame(t, r, i, f, L, oL)}</article>`;
}

// The signed-in player's own game in this round: windows and result.
function myGame(t, r, i, f, L, oL) {
  const b = L ? L.b.indexOf(me.personId) : -1;
  if (b < 0) return '';
  const home = f.h === t, oid = oL ? oL.b[b] || null : null, cur = (S.results[r + '|' + i] || [])[b] || '', W = home ? 'H' : 'A', Lo = home ? 'A' : 'H';
  const url = R.safeGameUrl((S.urls[r + '|' + i] || [])[b]), edit = editableIn(r, f);
  return `<details class="mygame" data-k="my${r}|${i}"${ui.open['my' + r + '|' + i] ?? (edit && !cur) ? ' open' : ''}><summary>Your game: board ${b + 1}${oid ? ' v ' + esc(S.pm[oid].name) : ''}</summary>
    ${oid ? `<p class="note">Opponent's Lichess username: <a href="https://lichess.org/@/${esc(S.pm[oid].li)}" target="_blank" rel="noopener">${esc(S.pm[oid].li)}</a>. Play a rated ${esc(S.season.timeControl)} game.</p>` : ''}
    <p class="sub">Give up to 3 start windows of 40 minutes, on either playing day, all before 23:00. Then tap Save changes.</p>${slotRow(r, i, b, t, home ? 'h' : 'a', me.personId, oid, edit && active())}
    ${oid ? (edit ? `<form class="row" data-form="result" data-r="${r}" data-i="${i}" data-b="${b}"><select name="outcome" aria-label="Result">${[['', 'Not played yet'], [W, 'Won'], ['D', 'Draw'], [Lo, 'Lost'], ['X', 'Neither played']].map(([v, l]) => `<option value="${v}"${cur === v ? ' selected' : ''}>${l}</option>`).join('')}</select><input name="url" type="url" placeholder="https://lichess.org/… (game link)" value="${esc(url)}" aria-label="Lichess game link"><button>Save result</button></form>` : `<p>Result: ${cur ? esc(resFor(cur, home)) : 'not played yet'}</p>`) : ''}</details>`;
}

// "Last saved by Neha (VC) at 21:14 on Sat 20 Dec." (mockup 4, migration 013). Empty when unknown.
function savedLine(t, r) {
  const k = t + '|' + r, w = S.savedBy?.[k], at = S.sentAt?.[k];
  if (!w || !at) return '';
  const d = new Date(at), when = `${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' })} IST on ${fmtDate(d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }))}`;
  const who = w.name ? esc(w.name) + (w.role && w.role !== 'host' ? ` (${w.role})` : w.role === 'host' ? ' (host)' : '') : 'a host';
  return `Last saved by ${who} at ${when}. `;
}

// Captain tools for the selected round: lineup, substitution and everyone's windows. Captain, vice-captain, host with rights.
function captainPanel(t, r) {
  if (!S.fixtures[r]) return '';
  const i = R.fixIdx(S, t, r);
  if (i < 0) return '';
  const f = S.fixtures[r][i];
  if (!captainIn(t, f)) return '';
  const key = (S.isMock ? 'm' : '') + t + '|' + r, T = S.teams[t], L = S.lineups[t + '|' + r];
  const home = f.h === t, opp = S.teams[home ? f.a : f.h], oppL = S.lineups[(home ? f.a : f.h) + '|' + r], rev = R.revealed(S, r), pub = !!(L && rev);
  const B = R.leagueBoards(S), h = B / 2, noJk = R.jokersOff(S), d = ui.draft[key] || (ui.draft[key] = L ? [...L.b] : Array(B).fill('')), cur = pub ? L.b : d;
  const ro = !editableIn(r, f), hostFix = pub && hostIn(f);
  const v = R.validateLineup(S, t, r, hostFix ? d : cur), hs = R.history(LG, t, LG.fixtures.length), ab = R.abCount(S, cur), cd = cur.filter(Boolean).length - ab, cfg = S.season.cfg;
  const lab = { normal: `${h}+${h}`, joker: `Joker ${h + 1}+${h - 1}`, comp: `${h - 1}+${h + 1} owed`, cdfirst: `${h + 1} C/D`, reward: `${h + 1}+${h - 1} earned`, bad: 'Invalid' };
  const opts = sel => `<option value="">${S.isMock ? 'No player (no game)' : 'Choose player'}</option>` + R.roster(S, t, r).map(p => `<option value="${p.id}"${sel === p.id ? ' selected' : ''}>${esc(p.name)} · Pot ${p.pot}</option>`).join('');
  const rows = S.season.bp.map((pt, b) => {
    const w = home ? R.homeWhite(f, b) : !R.homeWhite(f, b);
    return `<div class="lr"><span class="bn">Board ${b + 1}<small>${pt} pts</small></span>${dot(w)}${(pub && !hostFix) || ro ? `<span class="pl">${esc(S.pm[cur[b]]?.name || '–')} <em>${cur[b] ? 'Pot ' + esc(S.pm[cur[b]]?.pot) : ''}</em></span>` : `<select data-act="pick" data-b="${b}" aria-label="Board ${b + 1}">${opts(d[b])}</select>`}</div>`;
  }).join('');
  const rest = pub ? R.roster(S, t, r).filter(p => !L.b.includes(p.id)) : [];
  const gone = L ? L.b.filter(id => id && S.pm[id] && !R.plays(S, S.pm[id], r)) : [];
  const leftMsg = gone.length ? `<p class="msg err">${gone.map(id => esc(S.pm[id].name) + esc(leftNote(S.pm[id]))).join(', ')} no longer plays for the team. ${hostIn(f) ? 'Add the replacement on Setup → Replace a player, or correct this lineup.' : 'A host adds the replacement. Before the deadline you can change the lineup yourself.'}</p>` : '';
  const nx = nextOpen(t), open = ui.open['cap'] ?? (!L || !pub);
  return `<details class="captools" data-k="cap"${open ? ' open' : ''}><summary>Captain tools: ${rl(r)} lineup${pub && !noJk ? ' and substitution' : ''}</summary>
  <p class="sub">${esc(T.name)} vs ${esc(opp.name)}${roundDays(r) ? ' on ' + esc(roundDays(r)) : ''}. Lineup due by ${esc(deadline(r))}. Until then only your team and the hosts can see it. At that time every team sees every lineup of the round.</p>
  ${S.isMock ? '' : noJk ? `<p class="note">4-player season: every lineup is 2 A/B + 2 C/D. There is no Joker, no 3 C/D option and no substitution.</p>` : `<p class="sub">Season path (A/B + C/D)</p><div class="path">${S.fixtures.map((_, k) => `<span class="${k === r ? 'on' : ''} ${hs.kinds[k] === 'bad' ? 'x' : ''}">R${k + 1}<b>${hs.kinds[k] ? lab[hs.kinds[k]] : '–'}</b></span>`).join('')}</div>
  ${noJk ? '' : `<div class="stats"><span>A/B ${ab} · C/D ${cd}</span><span>Jokers left ${Math.max(0, cfg.jokers - hs.jk)}</span><span>3 C/D options left ${Math.max(0, cfg.cdSwaps - hs.cd)}</span>${hs.credit > 0 ? `<span>Earned ${h + 1} A/B lineups ${hs.credit}</span>` : ''}${hs.forced ? `<span>Next lineup: ${h - 1} A/B + ${h + 1} C/D</span>` : ''}<span>Substitutions left ${Math.max(0, cfg.subs - R.subsUsed(S, t))}</span></div>`}`}
  ${leftMsg}<h3>Who plays on which board</h3>${pub ? `<p class="note">${savedLine(t, r)}The deadline has passed, so boards are locked.${noJk ? '' : ' Use a substitution if someone cannot play.'}</p>${nx != null && nx !== r ? `<div class="row"><button class="ghost" data-act="round" data-r="${nx}">Set the next lineup: ${rl(nx)}</button></div>` : ''}` : ro ? '' : `<p class="note">${rev ? `The deadline has passed. A lineup sent now is late. ${penaltyText()} Until you send it, your team sees no other lineup of this round.` : `You can change the lineup until ${esc(deadline(r))}. After that a lineup is late. ${penaltyText()}`}</p>`}
  ${rows}
  ${hostFix && !ro ? `${v.e.length ? `<ul class="bad">${v.e.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}<div class="row"><button data-act="submit"${v.ok ? '' : ' disabled'}>Save correction (host)</button></div><p class="note">Host correction: changes the lineup after the deadline without using a substitution.</p>` : ''}
  ${!pub && !ro ? `${v.e.length ? `<ul class="bad">${v.e.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}${v.n.length ? `<ul class="ok">${v.n.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
    <div class="row"><button data-act="submit"${v.ok ? '' : ' disabled'}>${L ? 'Update lineup' : 'Submit lineup'}</button></div><p class="note">${L ? 'Submitted. ' + savedLine(t, r) : ''}${S.submitted.has((home ? f.a : f.h) + '|' + r) ? esc(opp.name) + ' has submitted.' : esc(opp.name) + ' has not submitted yet.'}</p>` : ''}
  ${pub && !ro && active() && !noJk ? `<h3>Substitution</h3><p class="sub">${S.isMock ? 'Mock round: any player of your team, also on an empty board. It does not use a league substitution.' : `Same pool group (A/B or C/D), unless the lineup becomes ${h + 1} A/B + ${h - 1} C/D with the Joker or an earned ${h + 1} A/B option.`}</p><div class="row"><select data-act="subb" aria-label="Board"><option value="">Board</option>${S.season.bp.map((_, b) => `<option value="${b}"${ui.subb === String(b) ? ' selected' : ''}>Board ${b + 1}: ${esc(S.pm[L.b[b]]?.name || 'empty')}</option>`).join('')}</select><select data-act="subp" aria-label="Replacement"><option value="">Replacement</option>${rest.map(p => `<option value="${p.id}"${ui.subp === p.id ? ' selected' : ''}>${esc(p.name)} · Pot ${p.pot}</option>`).join('')}</select><button data-act="sub">Substitute</button></div>` : ''}
  ${L && L.subs.length ? `<p class="note">Substitutions this round: ${L.subs.map(s => `${esc(S.pm[s.in]?.name)} for ${esc(S.pm[s.out]?.name)} on board ${s.b + 1}`).join(', ')}.</p>` : ''}
  ${L ? `<h3>Time windows for your players</h3><p class="sub">Fill in up to 3 windows of 40 minutes for any player who told you when they can play. Then tap Save changes.</p>${S.season.bp.map((_, b) => (L.b[b] ? slotRow(r, i, b, t, home ? 'h' : 'a', L.b[b], oppL ? oppL.b[b] : null, !ro && active()) : '')).join('')}` : ''}
  </details>`;
}

// Boards where colour code 1 gives the first-listed team White: "1, 4, 6 and 8".
const whiteBoards = n => { const w = [...Array(n).keys()].filter(b => R.homeWhite({ col: 1 }, b)).map(b => b + 1); return w.length > 1 ? `${w.slice(0, -1).join(', ')} and ${w.at(-1)}` : String(w[0]); };
const legsText = legs => (legs === 2 ? 'Each team plays every other team twice, once at home and once away.' : 'Each team plays every other team once.');
const coverageRule = (m, B = 4) => (m ? `Every player must play each of the ${B} boards at least ${m === 1 ? 'once' : m + ' times'} in the league phase. A replacement takes over the boards that the player he replaced already played.` : 'This season has no minimum games per board.');

function vBoards() {
  if (!S.teams.length) return noFixtures();
  const t = ui.t, T = S.teams[t], cv = R.coverage(S, t);
  return `<section class="band">${statusNote()}<h2>Board coverage</h2><p class="sub">${coverageRule(cv.min, R.leagueBoards(S))} ${cv.R} match${cv.R === 1 ? '' : 'es'} still without a lineup you can see.</p>${teamSel()}
  <div class="scroll"><table class="cov"><thead><tr><th>Player</th><th>Pot</th>${S.season.bp.map((_, b) => `<th>B${b + 1}</th>`).join('')}<th>Games</th><th>Still needs</th></tr></thead><tbody>${T.players.map(p => { const c = cv.c[p.id], h = cv.inh[p.id], gone = p.left != null;
    return `<tr><td>${esc(p.name)}${p.id === T.captainId ? ' <em>(C)</em>' : p.id === T.viceId ? ' <em>(VC)</em>' : ''}${leftNote(p) ? ` <small>${esc(leftNote(p).trim())}</small>` : ''}</td><td>${p.pot}</td>${c.map((x, i) => `<td class="${gone ? '' : cv.eff[p.id][i] >= Math.max(cv.min, 1) ? 'y' : 'n'}">${x || '·'}${h[i] ? `<small title="Taken over from the player he replaced"> +${h[i]}</small>` : ''}</td>`).join('')}<td>${c.reduce((a, b) => a + b, 0)}</td><td>${gone ? '–' : esc(R.needText(cv.need[p.id]) || 'Done')}</td></tr>`; }).join('')}</tbody></table></div>
  ${T.players.some(p => cv.inh[p.id].some(Boolean)) ? '<p class="note">+n = games on that board taken over from the player he replaced. Each player keeps his own games.</p>' : ''}
  ${cv.warn.length ? `<ul class="bad">${cv.warn.map(w => `<li>${esc(w)}</li>`).join('')}</ul>` : `<p class="ok">On track: the remaining matches can still cover every board.</p>`}</section>`;
}

function vTable() {
  if (!S.teams.length) return noFixtures();
  const rows = R.standings(S), N = S.teams.length, edit = !!me?.isAdmin;
  return `<section class="band">${statusNote()}<h2>League table · ${esc(S.season.name)}</h2><p class="sub">Team points = board points + team-battle bonus − late-lineup penalties. Tiebreaks: head-to-head board points, then matches won.</p>
  <div class="scroll"><table class="lt"><thead><tr><th>#</th><th>Team</th><th>P</th><th>W</th><th>D</th><th>L</th><th>Board pts</th><th>Bonus</th><th>Late</th><th>Pts</th></tr></thead><tbody>${rows.map((x, k) => `<tr class="${S.season.poFormat !== 'none' && k < S.season.poTeams ? 'q' : ''}"><td>${k + 1}</td><td>${esc(x.name)}${x.tie ? ' <small class="bad">tiebreak match</small>' : ''}</td><td>${x.P}</td><td>${x.W}</td><td>${x.D}</td><td>${x.L}</td><td>${R.fmt(x.BP)}</td><td>${x.bonus}</td><td>${x.pen ? '−' + R.fmt(x.pen) : ''}</td><td><b>${R.fmt(x.Pts)}</b></td></tr>`).join('')}</tbody></table></div>
  ${S.late.size ? `<h3>Late lineups</h3><p class="sub">Each late lineup costs ${R.fmt(S.season.latePenalty)} team point${S.season.latePenalty === 1 ? '' : 's'}.${edit ? ' A host can waive a penalty for a genuine reason.' : ''}</p><ul>${[...S.late].map(k => { const [t, r] = k.split('|').map(Number), f = S.fixtures[r][R.fixIdx(S, t, r)];
    return `<li>${esc(S.teams[t].name)}, ${rl(r)}${hostIn(f) ? ` <button class="ghost sm" data-act="waive" data-f="${f.id}" data-t="${t}">Waive penalty</button>` : ''}</li>`; }).join('')}</ul>` : ''}
  <p class="note">${S.season.poFormat === 'none' ? 'This season has no playoffs.' : `The top ${S.season.poTeams} (shaded) qualify for the playoffs.`}</p><div class="row"><button data-act="copy" class="ghost">Copy table for WhatsApp</button></div>
  <h3>Team battle bonus</h3><p class="sub">Bonus points by place: ${S.season.bonusPlaces.map((p, k) => `${k + 1}: ${p}`).join(' · ')}.</p>
  <div class="scroll"><table><thead><tr><th>Team</th><th>Battle 1</th><th>Battle 2</th></tr></thead><tbody>${S.teams.map((t, i) => `<tr><td>${esc(t.name)}</td>${[0, 1].map(j => {
    const cur = (S.bonus[i] || [])[j] || '';
    return `<td>${edit ? `<select data-act="bonus" data-t="${i}" data-j="${j}" aria-label="Battle ${j + 1} place"><option value="">–</option>${[...Array(N).keys()].map(k => k + 1).map(pl => `<option value="${pl}"${String(cur) === String(pl) ? ' selected' : ''}>Place ${pl} (+${R.bonusPts(S, pl)})</option>`).join('')}</select>` : cur ? `Place ${cur} (+${R.bonusPts(S, +cur)})` : '–'}</td>`;
  }).join('')}</tr>`).join('')}</tbody></table></div></section>`;
}

// Player leaderboard: board points per player in league games (user request, 13 Dec 2026).
function vPlayers() {
  if (!S.teams.length) return noFixtures();
  const rows = R.playerBoard(S), mine = me?.personId, hot = R.hotForm(S), hotIds = new Set(hot.map(x => x.id)), rated = S.teams.some(T => T.players.some(p => p.rating));
  return `<section class="band">${statusNote()}<h2>Player leaderboard · ${esc(S.season.name)}</h2>${hotBox(hot, rated, mine)}<p class="sub">Board points each player scored in league games: the board's points for a win, half for a draw. Forfeits and games nobody played do not count. Order: board points, then score %, then wins.</p>
  ${rows.length ? `<div class="scroll"><table class="lt"><thead><tr><th>#</th><th>Player</th><th>Team</th><th>G</th><th>W</th><th>D</th><th>L</th><th>Score %</th><th>Board pts</th></tr></thead><tbody>${rows.map((x, k) => `<tr${x.id === mine ? ' class="q"' : ''}><td>${k + 1}</td><td>${esc(x.name)} <em>${esc(x.pot)}</em>${hotIds.has(x.id) ? ' <span class="pill hot">Hot</span>' : ''}</td><td>${esc(x.team)}</td><td>${x.G}</td><td>${x.W}</td><td>${x.D}</td><td>${x.L}</td><td>${Math.round(x.pct * 100)}%</td><td><b>${R.fmt(x.BP)}</b></td></tr>`).join('')}</tbody></table></div>` : '<p class="note">No league games with a result yet.</p>'}</section>`;
}

// Hot form (user decision, 13 Dec 2026): players above the board points their Lichess rating predicts. No marker below.
function hotBox(hot, rated, mine) {
  if (!rated) return '';
  return `<h3>Hot form</h3><p class="sub">Players who score more board points than their Lichess rapid rating predicts (rating stored at the season start). Expected = board points × the Elo expected score against each opponent. Top ${hot.length || 10}.</p>
  ${hot.length ? `<div class="scroll"><table class="lt hotf"><thead><tr><th>#</th><th>Player</th><th>Team</th><th>Rating</th><th>Opp. avg</th><th>G</th><th>Board pts</th><th>Expected</th><th>Above</th></tr></thead><tbody>${hot.map((x, k) => `<tr${x.id === mine ? ' class="q"' : ''}><td>${k + 1}</td><td>${esc(x.name)} <em>${esc(x.pot)}</em></td><td>${esc(x.team)}</td><td>${x.rating}</td><td>${x.oppAvg}</td><td>${x.G}</td><td>${R.fmt(x.BP)}</td><td>${R.fmt(Math.round(x.xBP * 100) / 100)}</td><td><b>+${R.fmt(Math.round(x.plus * 100) / 100)}</b></td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Nobody is above the rating yet.</p>'}
  <h3>All players</h3>`;
}

// ------------------------------------------------------------------ playoffs

// The playoff part of the season (LG.po). Stage r = round 100 + r. Seeds come from the league table.
function vPlayoffs() {
  const s = LG.season, P = LG.po, plan = R.playoffPlan(s.poFormat, s.poTeams);
  if (!plan.length) return `<section class="band"><h2>Playoffs · ${esc(s.name)}</h2><p class="sub">This season has no playoffs. A host sets the playoff format on More → Setup.</p></section>`;
  const table = R.standings(LG), seeds = table.slice(0, s.poTeams).map(x => x.i), fin = R.leagueFinished(LG);
  const br = R.playoffBracket(LG, seeds), host = !!me?.isAdmin;
  const tieAtCut = table[s.poTeams - 1]?.tie && table[s.poTeams]?.tie;
  const src = x => (x.seed ? `${x.seed}${['st', 'nd', 'rd'][x.seed - 1] || 'th'} place` : `${x.win ? 'Winner' : 'Loser'} of ${plan.find(m => m.key === (x.win || x.lose)).name}`);
  const tn = (t, x) => (t != null && fin.ok ? esc(LG.teams[t].name) : esc(src(x)));
  const gate = fin.ok ? '' : `<p class="msg">The playoffs start after ${!fin.rounds ? 'every league round is closed' : ''}${!fin.rounds && !fin.battles ? ' and ' : ''}${!fin.battles ? 'both team-battle places are in for every team (Table)' : ''}. Until then the bracket shows places, not teams.</p>`;
  const rows = br.matches.map(m => {
    const f = m.fixture, sc = f && R.matchScore(P, m.stage, m.slot), w = m.winner != null ? LG.teams[m.winner].name : '';
    const status = !f ? (m.ht != null && m.at != null && fin.ok ? 'Ready to create' : 'Waiting') : w ? `${esc(w)} wins` : sc.forfeit ? 'Forfeit' : R.playoffTied(P, m.stage, m.slot) ? 'Level: tiebreak' : sc.done ? 'Finished' : 'In play';
    const add = host && !f && fin.ok && m.ht != null && m.at != null && s.status === 'active'
      ? ` <button class="sm" data-act="poadd" data-stage="${m.stage}" data-slot="${m.slot}" data-h="${m.ht}" data-a="${m.at}">Create match</button>` : '';
    return `<tr${f && m.stage === ui.pr ? ' class="q"' : ''}><td>${esc(m.name)}</td><td>${tn(m.ht, m.h)} v ${tn(m.at, m.a)}</td><td>${f ? `${R.fmt(sc.h)} – ${R.fmt(sc.a)}` : '–'}</td><td>${status}${add}</td></tr>`;
  }).join('');
  const champ = br.champion != null ? `<p class="msg ok">Champion: ${esc(LG.teams[br.champion].name)}</p>` : '';
  const head = `<section class="band"><h2>Playoffs · ${esc(s.name)}</h2>${statusNote()}
    <p class="sub">${esc(R.PLAYOFF_FORMATS[s.poFormat])}. Top ${s.poTeams} teams, ${plan.length} match${plan.length === 1 ? '' : 'es'}. All ${s.teamSize} players play; board points ${s.pbp.join(', ')}. Destiny Swaps per team: ${s.destinySwaps}.</p>
    ${gate}${tieAtCut ? `<p class="msg err">Places ${s.poTeams} and ${s.poTeams + 1} are level on every tiebreak: a tiebreak match decides who qualifies. Settle it before you create the playoff matches.</p>` : ''}${champ}
    <div class="scroll"><table><thead><tr><th>Match</th><th>Teams</th><th>Score</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
  if (!P.fixtures.length) return head;
  if (ui.pr >= P.fixtures.length) ui.pr = P.fixtures.length - 1;
  const r = ui.pr, st = R.roundStatus(P, r);
  const chips = `<div class="chips scroll">${P.fixtures.map((_, k) => `<button data-act="postage" data-r="${k}" class="rs-${R.roundStatus(P, k)}${k === r ? ' on' : ''}" aria-pressed="${k === r}">${esc(plan.filter(m => m.stage === k).map(m => m.name).join(', '))}</button>`).join('')}</div>`;
  const days = host && s.status === 'active' ? `<div class="fxr">${[1, 2].map(n => `<label class="fxm day">Day ${n}<input type="date" value="${esc(P.rounds[r]?.['day' + n] || '')}" data-act="rday" data-r="${R.dbRound(P, r)}" data-n="${n}" aria-label="Playoff day ${n}"></label>`).join('')}${P.fixtures[r].map(f => `<label class="fxm">${esc(LG.teams[f.h].name)} v ${esc(LG.teams[f.a].name)}<select data-act="colour" data-id="${f.id}" aria-label="Colour code"><option value="1"${f.col === 1 ? ' selected' : ''}>1</option><option value="2"${f.col === 2 ? ' selected' : ''}>2</option></select></label>`).join('')}</div>
    <div class="row">${st === 'done' ? `<button class="ghost" data-act="poopen" data-r="${r}">Reopen this stage</button>` : `<button class="ghost" data-act="poclose" data-r="${r}">Close this stage</button>`}</div>` : '';
  const matches = P.fixtures[r].map((f, i) => {
    const m = br.matches.find(x => x.stage === r && x.slot === i);
    return `<h3>${esc(m?.name || 'Match')}${roundDays(r) ? ` · ${esc(roundDays(r))}` : ''}</h3><p class="sub">Lineups due by ${esc(deadline(r))}. Colour 1: the first team is White on boards ${whiteBoards(s.teamSize)}.</p>
      <div class="grid">${matchCard(r, i, f)}</div>${poLineup(r, i, f)}${poDestiny(r, i, f)}${poTiebreak(r, i, f)}${poSlots(r, i, f)}`;
  }).join('');
  return head + `<section class="band"><h2>Playoff matches</h2>${chips}${days}${matches}</section>`;
}

// Playoff lineup: the captain puts all players (one per board) on boards before the deadline. Hosts may correct it later.
function poLineup(r, i, f) {
  const mine = [f.h, f.a].filter(t => captainIn(t, f));
  if (!mine.length || !editableIn(r, f)) return '';
  return mine.map(t => {
    const T = S.teams[t], L = S.lineups[t + '|' + r], rev = R.revealed(S, r), key = 'p' + t + '|' + r;
    if (L && rev && !hostIn(f)) return '';
    const d = ui.draft[key] || (ui.draft[key] = L ? [...L.b] : S.season.bp.map(() => '')), v = R.validateLineup(S, t, r, d.map(x => x || null));
    const home = f.h === t;
    const fix = L && rev;   // host correction after the deadline: folded away
    return `<${fix ? 'details' : 'div'} class="lineup">${fix ? `<summary>${esc(T.name)}: correct the playoff lineup (host)</summary>` : `<h3>${esc(T.name)}: playoff lineup</h3>`}<p class="note">${rev ? (L ? 'Host correction after the deadline. It does not use a Destiny Swap.' : 'The deadline has passed: send the lineup now. A host may confirm a forfeit for a missing lineup.') : `All ${S.season.teamSize} players, one per board. You can change it until ${esc(deadline(r))}.`}</p>
      ${S.season.bp.map((pt, b) => `<div class="lr"><span class="bn">Board ${b + 1}<small>${pt} pts</small></span>${dot(home ? R.homeWhite(f, b) : !R.homeWhite(f, b))}<select data-act="popick" data-k="${key}" data-b="${b}" aria-label="Board ${b + 1}"><option value="">Choose player</option>${T.players.map(p => `<option value="${p.id}"${d[b] === p.id ? ' selected' : ''}>${esc(p.name)} · Pot ${p.pot}</option>`).join('')}</select></div>`).join('')}
      ${v.e.length ? `<ul class="bad">${v.e.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
      <div class="row"><button data-act="posubmit" data-k="${key}" data-t="${t}" data-r="${r}" data-i="${i}"${v.ok ? '' : ' disabled'}>${L ? 'Update lineup' : 'Submit lineup'}</button></div></${fix ? 'details' : 'div'}>`;
  }).join('');
}

// Destiny Swap: swap the boards of two own players within 2 hours after the lineups are shown.
function poDestiny(r, i, f) {
  const mine = [f.h, f.a].filter(t => captainIn(t, f)), L = t => S.lineups[t + '|' + r];
  if (!mine.length || !editableIn(r, f) || !(L(f.h) && L(f.a))) return '';
  const w = R.destinyWindow(S, r, i), hhmm = x => new Date(x).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
  return mine.map(t => {
    const left = S.season.destinySwaps - R.destinyUsed(S, t), b = L(t).b;
    const done = S.destiny.filter(x => x.t === t && x.r === r && x.i === i).map(x => `boards ${x.a + 1} and ${x.b + 1}`);
    const can = left > 0 && (w.open || hostIn(f));
    return `<div class="lineup"><h3>${esc(S.teams[t].name)}: Destiny Swap</h3><p class="sub">${left} of ${S.season.destinySwaps} left this season. ${w.open ? `Open until ${hhmm(w.end)} IST.` : esc(w.why || '')}${hostIn(f) && !w.open ? ' Hosts may still swap to correct a mistake.' : ''}${done.length ? ` Used in this match: ${done.join(', ')}.` : ''}</p>
      ${can ? `<div class="row">${['a', 'b'].map(k => `<select data-act="dsb" data-k="${k}" aria-label="Board to swap"><option value="">Board</option>${b.map((pid, n) => `<option value="${n}"${ui['ds' + k] === String(n) ? ' selected' : ''}>Board ${n + 1}: ${esc(S.pm[pid]?.name)}</option>`).join('')}</select>`).join('')}<button data-act="dswap" data-t="${t}" data-r="${r}" data-i="${i}">Swap boards</button></div>` : ''}</div>`;
  }).join('');
}

// Tiebreak games of a level playoff match.
function poTiebreak(r, i, f) {
  if (!R.playoffTied(S, r, i)) return '';
  const games = S.tiebreaks[r + '|' + i] || [], out = [];
  for (let g = 0; g <= games.length && g < R.teamSize(S); g++) {
    const x = games[g] || {}, side = (t, k) => {
      const c = R.tiebreakCandidates(LG, r, i, t, g), cur = x[k] || (c.length === 1 ? c[0].id : '');
      if (captainIn(t, f) && editableIn(r, f) && c.length > 1 && !x.res)
        return `<select data-act="tbpick" data-t="${t}" data-r="${r}" data-i="${i}" data-g="${g}" aria-label="Tiebreak player for ${esc(S.teams[t].name)}"><option value="">Captain picks</option>${c.map(p => `<option value="${p.id}"${cur === p.id ? ' selected' : ''}>${esc(p.name)} · ${p.games} league games</option>`).join('')}</select>`;
      return cur ? `${esc(S.pm[cur]?.name)} <em>(${R.leagueGames(LG, cur)} league games)</em>` : `<em>captain of ${esc(S.teams[t].name)} picks: ${esc(c.map(p => p.name).join(' or '))}</em>`;
    };
    const hp = x.hp || (R.tiebreakCandidates(LG, r, i, f.h, g).length === 1 && R.tiebreakCandidates(LG, r, i, f.h, g)[0].id);
    const ap = x.ap || (R.tiebreakCandidates(LG, r, i, f.a, g).length === 1 && R.tiebreakCandidates(LG, r, i, f.a, g)[0].id);
    const can = editableIn(r, f) && hp && ap && (captainIn(f.h, f) || captainIn(f.a, f) || [hp, ap].includes(me?.personId));
    const res = can ? `<select data-act="tbres" data-r="${r}" data-i="${i}" data-g="${g}" aria-label="Tiebreak ${g + 1} result">${[['', 'Result'], ['H', '1–0'], ['D', '½–½'], ['A', '0–1']].map(([v, l]) => `<option value="${v}"${(x.res || '') === v ? ' selected' : ''}>${l}</option>`).join('')}</select>` : `<span class="rs">${x.res ? RES_TXT[x.res] : '–'}</span>`;
    const chooser = hp && ap ? (R.leagueGames(LG, hp) > R.leagueGames(LG, ap) ? S.pm[hp].name : R.leagueGames(LG, ap) > R.leagueGames(LG, hp) ? S.pm[ap].name : '') : '';
    out.push(`<div class="bd"><span class="bn">TB${g + 1}<small>5+5</small></span><span class="pl">${side(f.h, 'hp')}</span>${res}<span class="pl r">${side(f.a, 'ap')}</span>${chooser ? `<em class="tg">${esc(chooser)} chooses colours</em>` : ''}</div>`);
    if (x.res !== 'D') break;
  }
  return `<div class="lineup"><h3>Tiebreak</h3><p class="sub">The match is level. The player with the fewest league games plays a 5+5 game. After a draw, the next fewest plays. When players share the fewest, the captain picks. The player with more league games chooses colours.</p>${out.join('')}</div>`;
}

// Time slots: each player sets their own; captains and hosts set them for their players.
function poSlots(r, i, f) {
  if (!me) return '';
  const rows = [f.h, f.a].flatMap(t => {
    const L = S.lineups[t + '|' + r], oL = S.lineups[(t === f.h ? f.a : f.h) + '|' + r];
    if (!L) return [];
    return L.b.map((pid, b) => ((captainIn(t, f) || pid === me.personId) && pid ? slotRow(r, i, b, t, t === f.h ? 'h' : 'a', pid, oL ? oL.b[b] : null, editableIn(r, f) && active()) : '')).filter(Boolean);
  });
  return rows.length ? `<details class="slots"><summary>Time slots: ${rows.length} board${rows.length === 1 ? '' : 's'} you can set</summary>${rows.join('')}</details>` : '';
}

// Mock round results and a mock table. Built from mock rounds only: the league table never uses them.
function vMock() {
  const M = LG.mock;
  if (!M.fixtures.length) return `<section class="band"><h2>Mock rounds</h2><p class="sub">${esc(LG.season.name)} has no mock rounds.</p></section>`;
  const rows = R.standings(M, true).sort((x, y) => (!!(y.P || y.live) - !!(x.P || x.live))), bp = M.season.bp;
  const res = (r, i) => M.fixtures[r][i];
  return `<section class="band">${statusNote()}<h2>Mock rounds · ${esc(LG.season.name)}</h2><p class="sub">Practice rounds before the league. Taking part is optional. These scores and positions never count in the league table.</p>
  <h3>Mock table</h3><p class="sub">Same scoring as the league: team points = board points (${bp.join(', ')} for a win, half for a draw). Board points of matches still in play count at once. A team that has not played a mock game is listed last.</p>
  <div class="scroll"><table class="lt"><thead><tr><th>#</th><th>Team</th><th>P</th><th>W</th><th>D</th><th>L</th><th>Board pts</th><th>Pts</th></tr></thead><tbody>${rows.map((x, k) => `<tr><td>${x.P || x.live ? k + 1 : '–'}</td><td>${esc(x.name)}</td><td>${x.P}</td><td>${x.W}</td><td>${x.D}</td><td>${x.L}</td><td>${R.fmt(x.BP)}</td><td><b>${R.fmt(x.Pts)}</b></td></tr>`).join('')}</tbody></table></div>
  ${M.fixtures.map((m, r) => `<h3>${R.roundLabel(M, r)}${M.rounds[r]?.day1 ? ` · ${esc(fmtDate(M.rounds[r].day1))}${M.rounds[r].day2 ? ' and ' + esc(fmtDate(M.rounds[r].day2)) : ''}` : ''} <small>${RS_TXT[R.roundStatus(M, r)]}</small></h3>
  <div class="scroll"><table><thead><tr><th>Match</th><th>Score</th><th>Status</th></tr></thead><tbody>${m.map((f, i) => {
    const sc = R.matchScore(M, r, i), inH = M.submitted.has(f.h + '|' + r), inA = M.submitted.has(f.a + '|' + r);
    const st = !inH && !inA ? 'Neither team took part' : !inH || !inA ? `${esc(M.teams[inH ? f.a : f.h].name)} did not take part` : sc.done ? 'Finished' : 'In play';
    return `<tr><td>${esc(M.teams[f.h].name)} v ${esc(M.teams[f.a].name)}</td><td>${inH && inA ? `${R.fmt(sc.h)} – ${R.fmt(sc.a)}` : '–'}</td><td>${st}</td></tr>`; }).join('')}</tbody></table></div>`).join('')}
  <div class="row"><button data-act="copymock" class="ghost">Copy mock table for WhatsApp</button></div></section>`;
}

// Time controls a season may use (migration 015).
const TCS = ['10+5', '15+10'];
const tcText = tc => { const [m, s] = String(tc).split('+'); return `${m} minutes each, plus ${s} seconds a move`; };
const tcField = (v, dis = '') => `<label class="fld">Time control (fixed once the season starts)<select name="time_control"${dis}>${TCS.map(t => `<option value="${t}"${t === v ? ' selected' : ''}>${t} (${tcText(t)})</option>`).join('')}</select></label>`;
// Custom rules are saved text: warn the hosts when the text names another time control than the season's.
const tcMismatch = (md, tc) => TCS.filter(t => t !== tc && String(md).includes(t));

// The standard tournament rules, with this season's settings filled in. Lines: "## heading", "- rule".
function defaultRules() {
  const s = S.season, c = s.cfg, N = S.teams.length || s.nTeams || 8, bp = s.bp, pl = n => (n === 1 ? '' : 's'), M = R.leagueMatches(N, s.legs), size = s.teamSize,
    RN = R.leagueRounds(N, s.legs), B = s.leagueBoards, h = B / 2, four = size === 4;
  const sec = (h, items) => `## ${h}\n${items.map(x => '- ' + x).join('\n')}\n\n`;
  return `  ${sec('Format', [
    `All games are rated ${s.timeControl} on Lichess (${tcText(s.timeControl)}). Each player keeps the same Lichess account for the whole tournament.`,
    `Each team has ${size} players: ${size / 2} from Pools A/B and ${size / 2} from Pools C/D.`,
    `With ${N} teams there are ${RN} league rounds. ${legsText(s.legs)}${s.legs === 2 ? ' The second leg repeats the first leg with home and away swapped.' : ''}`,
    ...(N % 2 ? [`With an odd number of teams, one team rests in each round (a bye). Each team rests once in each leg and plays ${M} league matches. A rest scores nothing: no match points, no board points, no change in the table. A rest counts as no lineup, so a lineup owed after the Joker carries to the team's next match.`] : []),
    `Each round has two playing days. Each league match has ${B} boards. The playoffs use one board for each player (${size} boards).`])}
  ${sec('Lineups', [
    four ? 'A team fields all 4 players: 2 A/B and 2 C/D. In a 4-player season there is no Joker, no 3 C/D option and no substitution. A replacement for a player who leaves still works.'
      : `Normally a team fields ${h} A/B and ${h} C/D players on ${B} boards. The other ${size - B} players rest.`,
    'The captain sends the lineup by 23:30 IST on the day before the first playing day.',
    'Before the deadline, only your own team and the hosts can see your lineup.',
    'After the deadline, a team sees the other lineups of the round only after it has sent its own.',
    'A lineup is shown to other teams only when both lineups of that match are in. If your opponent is late, your lineup stays hidden from every other team until the opponent sends theirs.',
    'Once every lineup of the round is in, everyone can see all of them.',
    `A late lineup costs the team ${R.fmt(s.latePenalty)} team point${pl(s.latePenalty)}. The hosts can waive the penalty for a genuine reason.`,
    'After the deadline, a lineup changes only by substitution.',
    'Only the team captain or a host can send or change a team’s lineup.',
    `A team with no lineup at 13:00 IST on playing day 1 forfeits the match. The opponent scores every board point (${R.fmt(bp.reduce((a, b) => a + b, 0))}), minus its own late penalty if its lineup was late. The forfeiting team scores 0. If neither team has a lineup, both score 0. A host can undo a forfeit for a genuine reason.`])}
  ${sec('Joker and 3 C/D option', four ? ['This season has 4 players per team, so the Joker and the 3 C/D option are off.', coverageRule(s.boardMin ?? 1, B)] : [
    `Joker: field ${h + 1} A/B + ${h - 1} C/D. The very next match must then be ${h - 1} A/B + ${h + 1} C/D. ${c.jokers} Joker${pl(c.jokers)} per team.`,
    N % 2 ? `The Joker must be used by match ${M - 1} of the team's ${M} league matches (the second-last match), so that the ${h - 1} A/B + ${h + 1} C/D match fits.`
      : `The Joker must be used by round ${M - 1} (the second-last round), so that the ${h - 1} A/B + ${h + 1} C/D match fits.`,
    `3 C/D option: field ${h - 1} A/B + ${h + 1} C/D by choice. This earns one ${h + 1} A/B + ${h - 1} C/D lineup in any later match of your choice, without using the Joker. ${c.cdSwaps} option${pl(c.cdSwaps)} per team.`,
    'In short: a strong lineup first forces a weak lineup in the next match. A weak lineup first earns a strong lineup later.',
    coverageRule(s.boardMin ?? 1, B)])}
  ${sec('Colours', [
    `Colour code 1: the first-listed team plays White on Boards ${whiteBoards(B)} and Black on the other boards.`,
    'Colour code 2: the reverse.'])}
  ${sec('Substitutions', four ? ['This season has 4 players per team, so there are no substitutions. A replacement for a player who leaves still works.'] : [
    `${c.subs} substitution${pl(c.subs)} per team in the league phase, after the lineup deadline.`,
    `A substitute comes from the same pool group: A for B or C for D. A/B for C/D is allowed only when the lineup becomes ${h + 1} A/B + ${h - 1} C/D, with the Joker or with an earned ${h + 1} A/B option.`])}
  ${sec('Time slots and match day', [
    'Each player on a board gives up to 3 start windows of 40 minutes, on either playing day, all before 23:00.',
    'The app shows the earliest overlap as the agreed start time.',
    'Scheduling happens in the app and in the league Telegram group.',
    'Games must start before 23:00 IST on a playing day.',
    'If one player is absent, the opponent wins. If both are absent, the game is abandoned and both get 0.',
    'Each team has at most 3 disruption claims in the tournament. The hosts decide each claim.'])}
  ${sec('Results', [
    'Either player or either captain records the result in the app, or posts it in the Telegram group, for example: aarav10 1-0 neha22.',
    'Results close at 23:00 IST on the second playing day. After that only a host can record a result, for a genuine reason.',
    'When the hosts close the round, a board without a result is discarded: 0 points for both players, unless the hosts make an exception for a genuine reason.'])}
  ${sec('Scoring', [
    `Board points for a win: ${bp.map((x, k) => `Board ${k + 1} = ${x}`).join(', ')}. A draw earns half. A forfeit gives the opponent the sum of all board points (${R.fmt(bp.reduce((a, b) => a + b, 0))}).`,
    'The team with more board points wins the match.',
    'Team points = the board points the team scores in its matches. Winning or drawing a match adds nothing extra.',
    `Team-battle bonus points are added to team points. By place: ${s.bonusPlaces.map((p, k) => `${k + 1}: ${p}`).join(', ')}.`,
    'Late-lineup penalties are taken off team points.',
    'Standings order: team points, then head-to-head board points, then matches won. If still tied, the teams play a tiebreak match.'])}
  ${sec('Mock rounds', [
    'Before the league starts, the hosts organize practice rounds, normally 2. Taking part is optional for teams and players.',
    `A team may field 1 to ${B} players from any pots. A board with no player on either side has no game. With an odd number of teams, one team rests in each mock round.`,
    'The lineup deadline, reveal, time slots, results cutoff and round close work as in the league, so everyone can practise them.',
    'Mock results have their own table on Fixtures → Mock rounds. They never count in the league table, board coverage, the Joker and 3 C/D sequence, late penalties or substitutions.'])}
  ${playoffRules()}
`;
}

// Playoff rules from this season's settings.
function playoffRules() {
  const s = S.season, pl = n => (n === 1 ? '' : 's'), plan = R.playoffPlan(s.poFormat, s.poTeams);
  const sec = (h, items) => `## ${h}\n${items.map(x => '- ' + x).join('\n')}\n\n`;
  if (!plan.length) return sec('Playoffs', ['This season has no playoffs.']);
  const src = x => (x.seed ? `${x.seed}${['st', 'nd', 'rd'][x.seed - 1] || 'th'}` : `${x.win ? 'winner' : 'loser'} of ${plan.find(m => m.key === (x.win || x.lose)).name}`);
  return sec('Playoffs', [
    `The top ${s.poTeams} teams of the league table qualify. ${plan.length} playoff match${plan.length === 1 ? '' : 'es'}.`,
    ...plan.map(m => `${m.name}: ${src(m.h)} v ${src(m.a)}.`),
    'The playoffs start after every league round and both team battles are completed.',
    `All ${s.teamSize} players of each team play, on ${s.teamSize} boards. Board points for a win: ${s.pbp.join(', ')}. A draw earns half.`,
    `Colour code 1: the first-listed team plays White on Boards ${whiteBoards(s.teamSize)} and Black on the other boards. Colour code 2: the reverse.`,
    `Destiny Swap: ${s.destinySwaps} per team in the season. The captain swaps the boards of two of the team's players within 2 hours after the playoff lineups are shown.`,
    'A team that does not send its lineup forfeits, once a host confirms it. The opponent wins every board.',
    'A level playoff match goes to a 5+5 tiebreak game. The player with the fewest league games plays it. If the tiebreak game is drawn, the player with the next fewest league games plays the next one, and so on.',
    'When two or more players share the fewest league games, the captain picks which of them plays.',
    'In each tiebreak game, the player with more league games chooses colours.']);
}

// Renders rules. HTML rules (rich editor) are cleaned by sanitizeHtml before display.
// Older text rules: "## " heading, "- " list item, other lines paragraphs. All text is escaped.
function rulesHtml(md) {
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

// Auction rules for players (user decisions 13 Dec 2026). A player reads them, with the season rules, before he joins.
const AUCTION = [
  'One lot is one player. Captains are not lots.',
  'Each team has two wallets: one for pots A/B and one for pots C/D. The hosts set both wallets.',
  'The base price of a captain comes out of the wallet of his group.',
  'Rank, pot and base price follow the true rating on the Lichess rapid scale: Lichess rapid; else Chess.com rapid, Lichess blitz or Chess.com blitz plus a measured offset. A rating that is not provisional comes first. A host can override a rating with a public reason.',
  'A team is half A/B players and half C/D players, with at least 1 player of each pot.',
  'Lots come in batches of 5: A/B first, then C/D. Inside a group, the pot with the larger share left comes first.',
  'The draw is random. The app shows the hash of the seed before lot 1 and reveals the seed after the auction. Anyone can check it.',
  'Bidding is open and starts at the base price. Each bid adds 25,000 (A/B) or 20,000 (C/D).',
  'A 15-second clock runs. Each bid resets it. The server sells the lot when the clock ends.',
  'Your maximum bid is your wallet minus the money reserved for every open slot. The app shows it live.',
  'No lot sells below its base price.',
  'Spill-over: when a group is full, the rest of that wallet moves to the other wallet.',
  'Round 2 offers the lots that had no bid.',
  'Then a pick round runs: 60 seconds per pick. After that the app picks the cheapest legal player. When only one team can take a player, the app sells him to that team.',
  'A host can pause the auction and undo the last sale before the next lot. The app logs the reason.',
  'Every bid is in a public log.',
];
const auctionMd = () => '## Auction\n' + AUCTION.map(x => '- ' + x).join('\n');
const auctionHtml = () => rulesHtml(auctionMd());
// The season rules text the player sees: the host's own rules (HTML) or the standard rules of this season.
function seasonRulesMd() {
  const keep = S;
  S = LG;
  try { return LG.season.rules && LG.season.rules.trim() ? LG.season.rules : defaultRules(); } finally { S = keep; }
}
async function sha256Hex(text) {
  const b = new TextEncoder().encode(text);
  if (globalThis.crypto?.subtle) return [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map(x => x.toString(16).padStart(2, '0')).join('');
  let h = 0x811c9dc5;   // No secure context (no crypto.subtle): a 32-bit hash still fits the 8 to 64 hex digits that the server accepts.
  for (const x of b) { h ^= x; h = Math.imul(h, 16777619) >>> 0; }
  return h.toString(16).padStart(8, '0');
}
// Hash of the rules text the player sees: season rules, a line break, auction rules. The server stores it with the entry.
const rulesHash = () => sha256Hex(seasonRulesMd() + '\n' + auctionMd());

async function loadEntries() {
  EN = { list: [], mine: null, hash: '' };
  SD = { table: [], teams: [], check: [], offsets: null, log: [] };
  const s = LG.season;
  if (s.status === 'completed') return;
  try {
    EN.hash = await rulesHash();
    EN.list = await store.entryList(s.id);
    if (me?.personId && s.status === 'setup') EN.mine = await store.myEntry(s.id);
  } catch { /* migration 014 is not applied yet: no entries to show */ }
  if (s.status !== 'setup') return;
  try {
    const [table, teams, check, offsets, log] = await Promise.all([store.seedTable(s.id), store.seedTeams(s.id), store.seedCheck(s.id), store.seedOffsets(s.id), store.seedLog(s.id)]);
    SD = { table, teams, check, offsets, log };
  } catch { /* migration 016 is not applied yet: no seeding to show */ }
}

const WAIT_MSG = 'You are on the waitlist. You get a place if enough players join to fill one more team, or a host may pick you as a mid-season replacement.';
const PEND_MSG = 'You are in line for one more team. A host decides.';
const ENT_PILL = { in: ['ok', 'In'], pending: ['warn', 'Pending'], waiting: ['', 'Waiting'] };
const entryText = (st, pos) => (st === 'in' ? `You are in. Your place is ${pos}.` : st === 'pending' ? PEND_MSG : WAIT_MSG);
const teamsSet = () => LG.teams.some(T => T.players.length);
const entryCounts = () => { const s = LG.season; return R.entryStatus(EN.list.length, s.nTeams ?? 0, s.teamSize, s.declinedTeams, !!s.entriesClosedAt); };
const entriesOpen = () => !!LG.season.entriesOpen && !LG.season.entriesClosedAt;

// The join or edit form. A new entry, and an entry made under other rules, needs the rules read and accepted.
function entryForm(mine) {
  const s = LG.season, stale = !!mine && mine.rules_hash !== EN.hash, need = !mine || stale;
  const rulesBox = need ? `<details class="entrules" open><summary><b>Season rules</b></summary><div class="rulesbody">${rulesHtml(seasonRulesMd())}</div></details>
    <details class="entrules" open><summary><b>Auction rules</b></summary><div class="rulesbody">${auctionHtml()}</div></details>
    <label class="fld chk"><input type="checkbox" name="accept" required> I have read and accept the rules</label>` : '';
  return `<form data-form="join" class="cfg entform">
    ${stale ? '<p class="msg err">The rules changed. Read them and accept again.</p>' : ''}${rulesBox}
    ${me.isAdmin ? '<p class="note">You are a host of this season. A host or organizer cannot volunteer as captain.</p>' : `<label class="fld chk"><input type="checkbox" name="captain" data-act="tick"${mine?.captain_volunteer ? ' checked' : ''}> Volunteer as captain</label>`}
    <label class="fld chk"><input type="checkbox" name="host" data-act="tick"${mine?.host_volunteer ? ' checked' : ''}> Volunteer as host</label>
    <p class="note">Pick captain or host, not both.</p>
    <div class="row"><button>${!mine ? `Join ${esc(s.name)}` : stale ? 'Accept the rules again' : 'Save'}</button>${!mine ? '<button type="button" class="ghost" data-act="joincancel">Cancel</button>' : ''}</div></form>`;
}

// Home card: join while entries are open; own place and status afterwards.
function entriesCard() {
  const s = LG.season;
  if (s.status !== 'setup') return '';
  const open = entriesOpen(), mine = EN.mine && !EN.mine.withdrawn ? EN.mine : null;
  if (!open && !mine) return s.entriesClosedAt ? `<div class="card entry"><h3>${esc(s.name)} entries</h3><p class="sub">Entries are closed.</p></div>` : '';
  const link = `<p class="note"><a href="${href('seasons')}">See all entrants</a></p>`;
  let body;
  if (!me) body = `<p class="sub">Sign in to join ${esc(s.name)}. New players register first.</p><div class="row"><button data-act="register">New player? Register</button></div>`;
  else if (!me.personId) body = `<p class="sub">Register as a player to join ${esc(s.name)}.</p><div class="row"><button data-act="register">Register</button></div>`;
  else if (mine) {
    const [cls, lab] = ENT_PILL[mine.status] || ['', mine.status];
    body = `<p class="big">Place ${mine.pos} <span class="pill ${cls}">${lab}</span></p><p class="sub">${esc(entryText(mine.status, mine.pos))}</p>
      ${mine.captain_volunteer ? '<p class="note">You volunteered as captain.</p>' : mine.host_volunteer ? '<p class="note">You volunteered as host.</p>' : ''}
      ${open ? entryForm(mine) : ''}
      ${teamsSet() ? '' : `<div class="row"><button class="ghost danger" data-act="withdraw">Withdraw from ${esc(s.name)}</button></div>`}`;
  } else if (ui.joining) body = entryForm(null);
  else body = `<p class="sub">Entries are open. Read the rules, accept them and join.</p><div class="row"><button data-act="joinopen">Join ${esc(s.name)}</button></div>`;
  return `<div class="card entry"><h3>${esc(s.name)} entries</h3>${body}${link}</div>`;
}

// Entrant list for everyone: place, name, Lichess, volunteer mark, status. The own row is marked.
function entrantList() {
  if (!EN.list.length) return '';
  const s = LG.season;
  return `<details data-k="entrants"${ui.open.entrants ? ' open' : ''}><summary><b>Entrants · ${esc(s.name)} (${EN.list.length})</b></summary>
    <div class="scroll"><table class="tg ent"><thead><tr><th>#</th><th>Name</th><th>Lichess</th><th>Volunteer</th><th>Status</th></tr></thead><tbody>${EN.list.map(x => {
      const [cls, lab] = ENT_PILL[x.status] || ['', x.status];
      return `<tr${x.is_me ? ' class="mine"' : ''}><td>${x.pos}</td><td>${esc(x.name)}${x.is_me ? ' (you)' : ''}</td><td>${esc(x.lichess)}</td><td>${x.captain_volunteer ? 'Captain' : x.host_volunteer ? 'Host' : ''}</td><td><span class="pill ${cls}">${lab}</span></td></tr>`; }).join('')}</tbody></table></div></details>`;
}

// Setup → Entries (hosts of the season).
function entriesBox() {
  const s = LG.season, t = s.nTeams ?? 0, k = s.teamSize, n = EN.list.length, e = entryCounts(), open = entriesOpen(), closed = !!s.entriesClosedAt, set = teamsSet();
  const dis = set ? ' disabled' : '';
  const line = `${e.in} in · ${e.pending} pending · ${e.waiting} waiting · ${e.short ? `${e.short} short of ${t} teams` : `${e.toNext} more for one more team`}`;
  const lower = Array.from({ length: Math.max(t - 4, 0) }, (_, i) => 4 + i), pre = Math.min(Math.max(Math.floor(n / k), 4), t - 1);
  return `<h3 id="su-entries">Entries</h3>
  <p class="sub">Players join this season here while entries are open. The first ${t} × ${k} = ${t * k} entrants are in. Closing entries fixes the team count and the players.</p>
  <div class="stats"><span>Entries: ${open ? 'open' : closed ? 'closed' : 'not open yet'}</span><span>Planned teams: ${t || 'not set'}</span><span>${k} players per team</span></div>
  <p class="big">${esc(line)}</p>
  ${set ? '<p class="note">The teams are set. The number of teams and the entries are fixed.</p>' : ''}
  ${open && e.offer > 0 ? `<div class="card entry"><p><b>${e.pending} more players can make ${e.offer === 1 ? `team ${t + 1}` : `${e.offer} more teams`}.</b></p><div class="row"><button data-act="entapprove"${dis}>Approve one more team</button><button class="ghost" data-act="entdecline"${dis}>Decline</button></div></div>` : ''}
  ${e.short && lower.length && !set ? `<form class="row" data-form="reduceteams"><label class="fld">Reduce teams to<select name="n">${lower.map(x => `<option value="${x}"${x === pre ? ' selected' : ''}>${x} teams</option>`).join('')}</select></label><button>Reduce teams</button></form>` : ''}
  <div class="row">${open ? `<button class="ghost" data-act="entclose"${dis}>Close entries</button>` : `<button data-act="entopen"${dis}${t ? '' : ' disabled'}>${closed ? 'Open entries again' : 'Open entries'}</button>`}<button class="ghost" data-act="entexport">Download entries (TSV)</button></div>
  <p class="note">The TSV lists every entrant with contacts, for your records. The auction puts the players into teams. Only for a season without the in-app auction: fill team and pot, then paste the rows into the roster import (the first 7 columns follow its order).</p>
  ${entrantList()}`;
}

// Waitlisted entrants of the loaded season, in entry order, who are not on a team yet. n = place on the waitlist.
const waitlist = () => EN.list.filter(x => x.status === 'waiting').map((x, i) => ({ ...x, n: i + 1 })).filter(x => !LG.pm[x.person_id]);

// Entry list as a TSV for hosts. The first 7 columns follow the roster import order. Joined at in IST (UTC + 5:30).
function entriesTsv(rows) {
  const clean = v => String(v ?? '').replace(/[\t\r\n]+/g, ' ').trim();
  const ist = t => new Date(new Date(t).getTime() + 5.5 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
  const head = ['Team', 'Player', 'Lichess', 'Pot', 'Email', 'Role', 'Telegram', 'Chess.com', 'Joined (IST)', 'Position', 'Status', 'Captain volunteer', 'Host volunteer'];
  return [head, ...rows.map(r => ['', r.name, r.lichess, '', r.email, '', (r.telegram || '').replace(/^@/, ''), r.chesscom, ist(r.entered_at), r.pos, r.status, r.captain_volunteer ? 'yes' : '', r.host_volunteer ? 'yes' : ''])]
    .map(r => r.map(clean).join('\t')).join('\n') + '\n';
}
async function downloadEntries() {
  const rows = await store.entryExport(LG.season.id);
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([entriesTsv(rows)], { type: 'text/tab-separated-values' })), download: `spl-entries-${LG.season.slug}.tsv` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ------------------------------------------------------------------ seeding (migration 016, auction phase 2)

const lakh = v => (v == null ? '–' : `${+(v / 1e5).toFixed(2)}L`);   // 800000 = 8L, 725000 = 7.25L
const istTime = t => new Date(new Date(t).getTime() + 5.5 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
const SEED_OFF = [['cc_rapid', 'Chess.com rapid'], ['li_blitz', 'Lichess blitz'], ['cc_blitz', 'Chess.com blitz']];
const seedFrozen = () => !!LG.season.seedFrozenAt;
const seedLocked = () => teamsSet();

// "Chess.com rapid +250 (12 pairs, measured)": frozen offsets after the freeze, else the ones measured now.
function offsetsLine() {
  const o = seedFrozen() && LG.season.seedOffsets ? LG.season.seedOffsets : SD.offsets;
  if (!o) return '';
  return `<p class="sub"><b>${seedFrozen() ? 'Offsets (frozen)' : 'Offsets (measured now, not frozen)'}:</b> ${SEED_OFF.map(([k, t]) => o[k] ? `${t} +${o[k].offset} (${o[k].pairs} pairs, ${o[k].measured ? 'measured' : 'default'})` : '').filter(Boolean).join('; ')}. Rule: the median of (Lichess rapid − other rating) over entrants with both ratings not provisional, rounded to 10. Fewer than ${R.OFFSET_MIN_PAIRS} pairs: the default.</p>`;
}

const pv = '<b class="pv" title="Provisional">P</b>';
// Raw rapid / blitz of one site. Lichess: P from the flag; Chess.com: P when the rating deviation is 110 or more.
const rawCell = (r, a, b, aP, bP) => [[r[a], aP], [r[b], bP]].map(([v, p]) => (v == null ? '–' : `${v}${p ? pv : ''}`)).join(' / ');
const potPill = r => (r.pot ? `<span class="pill">${r.pot}</span>` : '–');
const capCell = r => (r.captain_pick === 'yes' ? '<span class="pill ok">Captain</span>' : r.captain_pick === 'asked' ? '<span class="pill warn">Asked</span>'
  : r.captain_pick === 'no' ? '<span class="pill bad">Declined</span>' : r.captain_volunteer ? '<small>Volunteer</small>' : '');

// The seeding table. host = true adds the action column (override, pick or remove captain).
function seedTableHtml(host) {
  if (!SD.table.length) return '<p class="note">No players are in yet.</p>';
  const lock = seedLocked() ? ' disabled' : '', cols = host ? 10 : 9;
  const rows = SD.table.map(r => {
    const src = r.source ? esc(R.SEED_SOURCES[r.source] || r.source) : '<span class="pill bad">None</span>';
    const act = !host ? '' : `<td class="acts"><button class="ghost sm" data-act="seedov" data-id="${esc(r.person_id)}"${lock}>Override</button> ${['asked', 'yes'].includes(r.captain_pick)
      ? `<button class="ghost sm" data-act="seedcap" data-id="${esc(r.person_id)}" data-pick="0"${lock}>Remove captain</button>` : `<button class="ghost sm" data-act="seedcap" data-id="${esc(r.person_id)}" data-pick="1"${lock}>Pick captain</button>`}</td>`;
    const form = host && ui.seedOv === r.person_id ? `<tr class="ovrow"><td colspan="${cols}"><form class="cfg" data-form="seedov" data-id="${esc(r.person_id)}">
      <label class="fld">True rating for ${esc(r.name)} (100 to 3500)<input name="rating" type="number" min="100" max="3500" step="1" inputmode="numeric" value="${r.override ?? ''}"></label>
      <label class="fld">Reason (public, at least 5 characters)<input name="reason" required minlength="5" maxlength="200" autocomplete="off" value="${esc(r.override_reason || '')}"></label>
      <div class="row"><button data-do="set">Set override</button>${r.override != null ? '<button class="ghost" data-do="clear" formnovalidate>Clear override</button>' : ''}<button type="button" class="ghost" data-act="seedovx">Cancel</button></div></form></td></tr>` : '';
    return `<tr${r.is_me ? ' class="mine"' : ''}><td>${r.rank}</td><td>${esc(r.name)}${r.is_me ? ' (you)' : ''}</td><td>${rawCell(r, 'li_rapid', 'li_blitz', r.li_rapid_prov, r.li_blitz_prov)}</td>
      <td>${rawCell(r, 'cc_rapid', 'cc_blitz', r.cc_rapid_rd >= 110, r.cc_blitz_rd >= 110)}</td><td><b>${r.rating ?? '–'}</b>${r.provisional ? pv : ''}</td>
      <td>${src}${r.override_reason ? `<small>${esc(r.override_reason)}</small>` : ''}</td><td>${potPill(r)}</td><td>${lakh(r.base_price)}</td><td>${capCell(r)}</td>${act}</tr>${form}`;
  }).join('');
  return `<div class="scroll"><table class="tg seedt"><thead><tr><th>#</th><th>Name</th><th>Lichess rapid / blitz</th><th>Chess.com rapid / blitz</th><th>True rating</th><th>Source</th><th>Pot</th><th>Base</th><th>Captain</th>${host ? '<th></th>' : ''}</tr></thead><tbody>${rows}</tbody></table></div>
  <p class="note">P = provisional (Lichess flag; Chess.com rating deviation 110 or more). Base price in lakh: 8L = 8,00,000.</p>`;
}

function seedTeamsHtml() {
  if (!SD.teams.length) return '<p class="note">No captain has accepted yet. A team exists for each accepted captain.</p>';
  const cell = (w, r) => { const bad = w != null && (r == null || w < r); return `<td${bad ? ' class="neg"' : ''}>${lakh(w)}</td><td>${r == null ? 'none' : lakh(r)}</td>`; };
  return `<div class="scroll"><table class="tg seedt"><thead><tr><th>Team</th><th>Captain</th><th>Pot</th><th>Base</th><th>Wallet A/B</th><th>Reserve A/B</th><th>Wallet C/D</th><th>Reserve C/D</th></tr></thead><tbody>${SD.teams.map(t =>
    `<tr><td>${t.team}</td><td>${esc(t.name)}</td><td>${esc(t.pot)}</td><td>${lakh(t.base_price)}</td>${cell(t.wallet_ab, t.reserve_ab)}${cell(t.wallet_cd, t.reserve_cd)}</tr>`).join('')}</tbody></table></div>
  <p class="note">Wallets are after the captain's base price. Reserve = the money the team must keep for its open slots at the start (the max bid rule). Red = the wallet is below the reserve.</p>`;
}

function seedCheckHtml() {
  if (!SD.check.length) return '';
  return `<ul class="seedchk">${SD.check.map(c => `<li><span class="pill ${c.ok ? 'ok' : 'bad'}">${c.ok ? 'Pass' : 'Fail'}</span> <b>${esc(c.label)}</b><br><span class="sub">${esc(c.detail)}</span></li>`).join('')}</ul>`;
}

function seedLogHtml() {
  if (!SD.log.length) return '<p class="note">No actions yet.</p>';
  return `<div class="scroll"><table class="tg seedt seedlog"><thead><tr><th>Time (IST)</th><th>By</th><th>Action</th><th>Detail</th><th>Reason</th></tr></thead><tbody>${SD.log.map(l =>
    `<tr><td>${esc(istTime(l.at))}</td><td>${esc(l.by_name)}</td><td>${esc(l.action)}</td><td>${esc(l.detail)}</td><td>${esc(l.reason || '')}</td></tr>`).join('')}</tbody></table></div>`;
}

// More → Seasons: read only for everyone, also signed out.
function seedPublic() {
  if (LG.season.status !== 'setup' || !SD.table.length) return '';
  const s = LG.season;
  return `<details data-k="seeding"${ui.open.seeding ? ' open' : ''}><summary><b>Seeding · ${esc(s.name)}</b></summary>
    <p class="sub">${seedFrozen() ? `Ratings frozen ${esc(istTime(s.seedFrozenAt))} IST.` : 'Ratings are not frozen yet: the numbers can still change.'}</p>${offsetsLine()}${seedTableHtml(false)}
    <h4>Teams at the auction start</h4>${seedTeamsHtml()}<h4>Start check</h4>${seedCheckHtml()}<h4>Seeding log</h4>${seedLogHtml()}</details>`;
}

// Home: a player who is asked to captain answers here.
function captainCard() {
  const r = LG.season.status === 'setup' ? SD.table.find(x => x.is_me) : null, s = LG.season;
  if (!r || !['asked', 'yes'].includes(r.captain_pick)) return '';
  const info = `Your rank is ${r.rank}, pot ${r.pot}, base price ${lakh(r.base_price)}. A captain's base price comes out of his wallet.`;
  if (r.captain_pick === 'asked') return `<div class="card entry"><h3>You are asked to captain ${esc(s.name)}</h3><p class="sub">${esc(info)}</p>
    <div class="row"><button data-act="capyes">Accept</button><button class="ghost" data-act="capno">Decline</button></div></div>`;
  return `<div class="card entry"><h3>You are a captain of ${esc(s.name)}</h3><p class="sub">${esc(info)} You can still decline until the teams are set.</p>
    <div class="row"><button class="ghost" data-act="capno">Decline</button></div></div>`;
}

// Setup → Seeding (hosts).
function seedBox() {
  const s = LG.season, n = SD.table.length, closed = !!s.entriesClosedAt, set = seedLocked(), fr = seedFrozen(), dis = set ? ' disabled' : '';
  const def = R.defaultPots(n), ps = s.potSizes || [];
  if (ui.bandsFor !== s.id) { ui.bands = null; ui.bandsFor = s.id; }
  const bands = ui.bands || s.priceBands.map(([to, p]) => [to, p / 1e5]);
  const bandRows = bands.map(([to, p], i) => `<div class="row bandrow">${i < bands.length - 1
    ? `<label class="fld">Up to rank<input name="bto${i}" type="number" min="1" step="1" inputmode="numeric" value="${to ?? ''}" required${dis}></label>`
    : '<span class="fld">All other ranks</span>'}<label class="fld">Base price (lakh)<input name="bpr${i}" type="number" min="0.05" step="0.05" value="${p}" required${dis}></label></div>`).join('');
  const w = v => (v == null ? '' : +(v / 1e5).toFixed(2));
  return `<h3 id="su-seeding">Seeding</h3>
  <p class="sub">Seeding gives each player who is in the season a true rating on the Lichess rapid scale, then a rank, a pot and a base price. Fetch the ratings, close the entries, then freeze the ratings. Pick the captains and set the wallets. Every action is in the public seeding log.</p>
  ${set ? '<p class="note">The teams are set. Seeding is fixed.</p>' : ''}
  <div class="stats"><span>${n} players in</span><span>Ratings: ${fr ? `frozen ${esc(istTime(s.seedFrozenAt))} IST` : 'not frozen'}</span><span>Entries: ${closed ? 'closed' : 'not closed'}</span></div>
  <div class="row"><button class="ghost" data-act="seedfetch"${dis}${fr || !n ? ' disabled' : ''}>Fetch ratings</button>${fr ? '' : `<button data-act="seedfreeze"${dis}${closed && n ? '' : ' disabled'}>Freeze ratings</button>`}</div>
  ${!fr && !closed ? '<p class="note">Close the entries first. Then you can freeze the ratings.</p>' : ''}${ui.seedMsg ? `<p class="note">${esc(ui.seedMsg)}</p>` : ''}
  ${fr ? `<form class="row" data-form="seedunfreeze"><label class="fld">Reason to unfreeze (public)<input name="reason" required minlength="5" maxlength="200" autocomplete="off"></label><button class="ghost"${dis}>Unfreeze</button></form>` : ''}
  ${offsetsLine()}${seedTableHtml(true)}
  <h4>Pots, base prices and wallets</h4>
  <form class="cfg" data-form="seedset">
    ${'ABCD'.split('').map((c, i) => `<label class="fld">Pot ${c} size (empty = ${def[i]})<input name="pot${c}" type="number" min="0" step="1" inputmode="numeric" value="${ps[i] ?? ''}" placeholder="${def[i]}"${dis}></label>`).join('')}
    <div class="bands"><p class="sub">Base price by rank. The last row covers every rank that is left. Prices in lakh (8 = 8,00,000).</p>${bandRows}
      <div class="row"><button type="button" class="ghost sm" data-act="seedbandadd"${dis}>Add band</button><button type="button" class="ghost sm" data-act="seedbanddel"${dis}${bands.length < 2 ? ' disabled' : ''}>Remove band</button></div></div>
    <label class="fld">Purse per team (lakh; only to suggest a split)<input name="purse" type="number" min="0" step="0.25" inputmode="decimal"${dis}></label>
    <div class="row"><button type="button" class="ghost sm" data-act="seedsuggest"${dis}>Suggest split</button></div>
    <label class="fld">Wallet A/B (lakh)<input name="wab" type="number" min="0" step="0.25" inputmode="decimal" value="${w(s.walletAb)}"${dis}></label>
    <label class="fld">Wallet C/D (lakh)<input name="wcd" type="number" min="0" step="0.25" inputmode="decimal" value="${w(s.walletCd)}"${dis}></label>
    <div class="row"><button${dis}>Save pots, prices and wallets</button></div></form>
  <h4>Teams at the auction start</h4>${seedTeamsHtml()}
  <h4>Start check</h4>${seedCheckHtml()}
  ${auctionSetup()}
  <h4>Seeding log</h4>${seedLogHtml()}`;
}

// ------------------------------------------------------------------ auction (migration 017, phases 3 and 4)

// Poll every AUCTION_POLL_ACTIVE_MS for hosts and for captains of a team in this auction; every AUCTION_POLL_OTHER_MS for everyone else
// (signed out or a plain player; Realtime also triggers a poll). Each own action polls once at once. auction_state is heavy on the free plan.
const AUCTION_POLL_ACTIVE_MS = 2000;
const AUCTION_POLL_OTHER_MS = 5000;
const AUCTION_CLOCK_MS = 250;
// AU = the auction state of the loaded season (null = no teams yet), offset = server clock minus local clock, log = auction_log rows, check = Check draw result.
let AU = { st: null, sid: null, sig: '', offset: 0, log: [], logV: -1, check: null };
const AUT = { sid: null, poll: null, clock: null, unsub: null, busy: false, last: 0 };
const AU_TABS = [['lot', 'Lot'], ['teams', 'Teams'], ['pots', 'Pots'], ['log', 'Log']];
const AU_HOW = { captain: 'captain', bid: 'bid', auto: 'auto-sale', pick: 'pick', timeout: 'pick (time out)' };
const srvNow = () => Date.now() + AU.offset;
const auStatus = () => AU.st?.auction.status || null;
const auOpen = () => ['ready', 'live', 'paused'].includes(auStatus());
const auTeam = id => AU.st?.teams.find(t => t.team_id === id);
const auName = id => auTeam(id)?.name || '?';
const auMine = () => (me && AU.st ? AU.st.teams.filter(t => me.captainOf.includes(t.team_id)) : []);
const auActive = () => !!me && (!!me.isAdmin || auMine().length > 0);
const auPhase = a => (a.status === 'done' ? 'Auction complete' : a.phase === 'r1' ? 'Round 1' : a.phase === 'r2' ? 'Round 2' : 'Pick round');
const auPill = s => ({ ready: pill('warn', 'Ready'), live: pill('ok', 'Live'), paused: pill('warn', 'Paused'), done: pill('', 'Done') }[s] || '');
const istSec = t => new Date(new Date(t).getTime() + 5.5 * 3600e3).toISOString().slice(0, 19).replace('T', ' ');
const auTyping = () => { const el = document.activeElement; return !!el && !!el.closest?.('#app') && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName); };

// Screen readers (#12): one hidden status region, written when lot, price, leader, result or status changes, never on a clock tick.
function auSpeak(prev, a) {
  if (!prev || !a) return;
  const lot = AU.st.lot, parts = [];
  if (prev.status !== a.status) parts.push({ live: 'Auction live', paused: 'Auction paused', done: 'Auction complete' }[a.status]);
  if (a.status === 'live' && (prev.lot_no !== a.lot_no || prev.phase !== a.phase || prev.pick_no !== a.pick_no)) {
    if (a.phase === 'pick') parts.push(`${auName(a.pick_order?.[a.pick_turn - 1])} picks`);
    else if (lot) parts.push(`Lot ${a.lot_no}, ${lot.name}, base ${lakh(lot.base)}`);
  } else if (a.lot_state === 'bidding' && a.lot_price != null && (prev.lot_price !== a.lot_price || prev.lot_leader !== a.lot_leader)) parts.push(`Price ${lakh(a.lot_price)}, ${auName(a.lot_leader)} leads`);
  if (a.phase !== 'pick' && lot && a.lot_state === 'closed' && prev.lot_state !== 'closed') {
    const who = a.lot_result === 'sold' ? auName(a.lot_leader) : '';
    parts.push(a.lot_result === 'sold' ? `${lot.name} sold to ${who} for ${lakh(a.lot_price)}` : a.lot_result === 'auto' ? `${lot.name}: auto-sale at base price` : `${lot.name}: no bid`);
  }
  const msg = parts.filter(Boolean).join('. ');
  if (!msg) return;
  let el = document.getElementById('auc-live');
  if (!el) { el = document.createElement('div'); el.id = 'auc-live'; el.className = 'vh'; el.setAttribute('role', 'status'); document.body.appendChild(el); }
  el.textContent = msg;
}

// Loads the state. Returns true when it changed. A store without the auction (migration 017 missing) gives no auction.
async function auctionLoad() {
  if (!store.auctionState || !LG) return false;
  if (AU.sid !== LG.season.id) AU = { st: null, sid: LG.season.id, sig: '', offset: 0, log: [], logV: -1, check: null };
  let st = null;
  try { st = await store.auctionState(LG.season.id); AU.fail = false; AU.okAt = Date.now(); } catch (e) { AU.fail = true; if (AU.st) throw e; }
  const sig = JSON.stringify(st, (k, v) => (k === 'now' ? undefined : v)), changed = sig !== AU.sig;
  const prevA = AU.st?.auction;
  AU.sig = sig; AU.st = st;
  auSpeak(prevA, st?.auction);
  if (st) AU.offset = Date.parse(st.now) - Date.now();
  if (st && ui.atab === 'log' && AU.logV !== st.auction.version) { AU.log = await store.auctionLog(LG.season.id); AU.logV = st.auction.version; }
  return changed;
}

// After a load: when the auction ended, the teams changed, so load the season again.
async function auctionSettled(prev) { if (prev && prev !== 'done' && auStatus() === 'done') await reload(); }

// One own action (bid, pick, pause, undo, start): run it, then poll once at once.
async function aact(fn, okMsg) {
  if (ui.busy) return;
  ui.busy = true;
  const prev = auStatus();
  try { await fn(); if (okMsg) say(okMsg); await auctionLoad(); await auctionSettled(prev); }
  catch (e) { say(e.message || String(e), true); try { await auctionLoad(); } catch { /* keep the old screen */ } }
  ui.busy = false;
  render();
}

async function auctionPoll() {
  if (AUT.busy || !AUT.sid || ui.busy) return;
  AUT.busy = true; AUT.last = Date.now();
  try {
    const prev = auStatus(), changed = await auctionLoad();
    await auctionSettled(prev);
    if (changed && !auTyping()) render();
  } catch { /* offline for a moment: the next poll tries again */ }
  auOffSync();
  AUT.busy = false;
}

// Offline banner (#13). Updated in place, not by a render, so it also shows while someone types a bid.
const auOffText = () => `<b>Offline, retrying.</b> The price and clock below may be old. Last updated ${new Date(AU.okAt).toLocaleTimeString()}.`;
function auOffSync() {
  const el = $('#au-off');
  if (!el || el.hidden === !AU.fail) return;
  el.innerHTML = AU.fail ? auOffText() : '';
  el.hidden = !AU.fail;
}

function auctionStop() {
  clearTimeout(AUT.poll); clearInterval(AUT.clock);
  try { AUT.unsub?.(); } catch { /* ignore */ }
  Object.assign(AUT, { sid: null, poll: null, clock: null, unsub: null, busy: false });
}

// Timers and subscription run only while the Auction view is open and the auction is ready, live or paused.
function auctionRun() {
  const want = ui.view === 'auction' && LG && AU.st && auOpen() ? LG.season.id : null;
  if (want === AUT.sid) return;
  auctionStop();
  if (!want) return;
  AUT.sid = want;
  AUT.clock = setInterval(clockTick, AUCTION_CLOCK_MS);
  try { AUT.unsub = store.auctionListen ? store.auctionListen(want, () => auctionPoll()) : null; } catch { AUT.unsub = null; }
  const loop = () => { AUT.poll = setTimeout(async () => { await auctionPoll(); if (AUT.sid === want) loop(); }, auActive() ? AUCTION_POLL_ACTIVE_MS : AUCTION_POLL_OTHER_MS); };
  loop();
}

// Every 250 ms: redraw only the countdowns. When a clock reaches zero, poll at once so the result shows without a wait.
function clockTick() {
  const a = AU.st?.auction;
  if (!a) return;
  const ref = a.status === 'paused' && a.paused_at ? Date.parse(a.paused_at) : srvNow();
  document.querySelectorAll('[data-cd]').forEach(el => {
    const s = Math.max(0, (+el.dataset.cd - ref) / 1000);
    el.textContent = Math.ceil(s) + ' s';
    el.classList.toggle('low', s <= 5 && a.status === 'live');
  });
  const end = a.status !== 'live' ? null : a.phase === 'pick' ? a.pick_ends_at : a.lot_state === 'bidding' ? a.lot_ends_at : a.lot_state === 'closed' ? a.next_at : null;
  if (end && srvNow() >= Date.parse(end) + 150 && Date.now() - AUT.last > 800) auctionPoll();
}

const cd = t => `<span class="cd" data-cd="${Date.parse(t)}">…</span>`;

function auHost() {
  if (!me?.isAdmin) return '';
  const a = AU.st.auction, canUndo = ['live', 'paused'].includes(a.status) && a.phase !== 'pick' && a.lot_state === 'closed' && a.lot_result === 'sold';
  const btns = a.status === 'ready' ? '<button data-act="aucstart">Start auction</button>' : a.status === 'live' ? '<button data-act="aucpause" data-on="1">Pause</button>'
    : a.status === 'paused' ? '<button data-act="aucpause" data-on="0">Resume</button>' : '';
  if (!btns && !canUndo) return '';
  return `<div class="card"><div class="k">Host controls</div><div class="row">${btns}</div>
    ${canUndo ? `<form class="cfg" data-form="aucundo"><label class="fld">Undo the last sale: reason (public, at least 5 characters)<input name="reason" required minlength="5" maxlength="200" autocomplete="off" value="${esc(ui.undoReason || '')}"></label>
      <div class="row"><button class="ghost danger">Undo last sale</button></div><p class="note">A sale shows for 5 seconds. Pause first, so this form stays. The same player comes up again at his base price.</p></form>` : ''}</div>`;
}

function auDone() {
  const a = AU.st.auction;
  if (a.status !== 'done') return '';
  const c = AU.check;
  return `<div class="card"><h3>Auction complete</h3><p class="sub">The seed is revealed. Anyone can recompute every lot from it.</p><div class="row"><button data-act="auccheck">Check draw</button></div>
    ${c ? `<div class="alert ${c.ok ? 'good' : 'bad'}"><b>${c.ok ? 'Draw check OK' : `Draw check failed: ${c.bad} line${c.bad === 1 ? '' : 's'}`}</b><div class="chkbox"><ul>${c.lines.map(l => `<li>${esc(l)}</li>`).join('')}</ul></div></div>` : ''}</div>`;
}

// The result of a closed lot, for 5 seconds.
function auResult(a, lot) {
  const who = a.lot_result === 'sold' ? auTeam(a.lot_leader) : AU.st.teams.find(t => t.players.some(p => p.person_id === lot.person_id));
  const txt = a.lot_result === 'sold' ? `Sold to ${who?.name || '?'} for ${lakh(a.lot_price)}`
    : a.lot_result === 'auto' ? `Auto-sale to ${who?.name || '?'} at ${lakh(lot.base)}: only this team can take him`
      : a.phase === 'r1' ? 'Round 2: no bid. He comes up again at his base price.' : 'No bid. He goes to the pick round.';
  return `<div class="result${a.lot_result === 'nobid' ? ' r2' : ''}">${esc(txt)}</div>${a.next_at ? `<p class="sub">Next lot in ${cd(a.next_at)}</p>` : ''}`;
}

// The team the signed-in person bids or picks for: own team(s); a host can use any team.
function auChoice() {
  const list = me?.isAdmin ? AU.st.teams : auMine();
  const sel = list.find(t => t.team_id === ui.abid) || list[0] || null;
  const pickSel = list.length > 1 ? `<label class="fld">For team<select data-act="aubidteam">${list.map(t => `<option value="${esc(t.team_id)}"${t === sel ? ' selected' : ''}>${esc(t.name)}</option>`).join('')}</select></label>` : '';
  return { list, sel, pickSel, host: !!me?.isAdmin };
}

function auBidBox(a, lot) {
  const { list, sel, pickSel, host } = auChoice();
  if (!list.length) return `<p class="note">${me ? 'You are not a captain in this auction. You can watch.' : 'Read only. Captains sign in to bid.'}</p>`;
  const next = lot.next_bid;
  const why = a.status !== 'live' ? 'The auction is paused.' : a.lot_state !== 'bidding' ? 'This lot is closed.' : a.lot_leader === sel.team_id ? `${sel.name} leads.`
    : sel.max_bid == null ? `${sel.name} cannot take this player (team shape or pot rule). See Pots.` : next > sel.max_bid ? `The next price ${lakh(next)} is above the max bid ${lakh(sel.max_bid)}.` : '';
  return `${pickSel}${host ? '<p class="note">You are a host. You bid on behalf of the team. The log shows your name.</p>' : ''}
    <p><b>${esc(sel.name)}</b>: max bid on this lot <b>${sel.max_bid == null ? 'none (cannot take him)' : lakh(sel.max_bid)}</b>. Wallets A/B ${lakh(sel.wallet_ab)}, C/D ${lakh(sel.wallet_cd)}.</p>
    <button class="bidb" data-act="aubid" data-team="${esc(sel.team_id)}" data-amount="${next}"${why ? ' disabled' : ''}>Bid ${lakh(next)}</button>${why ? `<p class="note">${esc(why)}</p>` : ''}`;
}

function auPickBox(a) {
  const st = AU.st, tid = a.pick_order?.[a.pick_turn - 1], team = auTeam(tid);
  const order = (a.pick_order || []).map(id => (id === tid ? `<b>${esc(auName(id))}</b>` : esc(auName(id)))).join(', ');
  if (!team) return `<div class="card"><div class="k">Pick round</div><p class="sub">No team can pick now.${a.status === 'paused' ? ' The auction is paused. A host checks the pots and the wallets.' : ''}</p><p class="note">Order: ${order}</p></div>`;
  const legal = st.unsold.filter(u => (u.takers || []).includes(team.idx));
  const can = a.status === 'live' && !!me && (me.isAdmin || me.captainOf.includes(tid));
  return `<div class="card"><div class="k">Pick round · pick ${a.pick_no}</div><div class="big">${esc(team.name)} picks</div>
    <div class="clock" data-cd="${Date.parse(a.pick_ends_at)}">…</div>
    <p class="sub">The team picks one player at his base price. When the 60 seconds end, the app picks the cheapest legal player. Order: ${order}. ${st.unsold.length} players are left.</p>
    ${can && me.isAdmin && !me.captainOf.includes(tid) ? '<p class="note">You are a host. You pick on behalf of the team. The log shows your name.</p>' : ''}
    <div class="scroll"><table class="tg"><thead><tr>${can ? '<th></th>' : ''}<th>Player</th><th>Pot</th><th>Rank</th><th>Rating</th><th>Base</th></tr></thead><tbody>${legal.map(u =>
      `<tr>${can ? `<td><button class="sm" data-act="aupick" data-team="${esc(tid)}" data-id="${esc(u.person_id)}">Pick</button></td>` : ''}<td>${esc(u.name)}</td><td>${potPill(u)}</td><td>${u.rank}</td><td>${u.rating ?? '–'}</td><td>${lakh(u.base)}</td></tr>`).join('')}</tbody></table></div>
    ${legal.length ? '' : '<p class="note">This team has no legal pick.</p>'}</div>`;
}

function auLot() {
  const st = AU.st, a = st.auction, lot = st.lot;
  if (a.status === 'ready') return `<div class="card"><p class="sub">The auction has not started. ${me?.isAdmin ? 'Tap Start auction above.' : 'A host starts it. This page updates by itself.'}</p></div>`;
  if (a.status === 'done') return '<div class="card"><p class="sub">The auction is complete. Teams shows the squads. Log shows every step.</p></div>';
  if (a.phase === 'pick') return auPickBox(a);
  if (!lot) return '<div class="card"><p class="sub">Waiting for the next lot…</p></div>';
  const closed = a.lot_state === 'closed';
  return `<div class="card"><div class="k">Lot ${a.lot_no} · ${auPhase(a)}</div><div class="big">${esc(lot.name)}</div>
    <div class="row">${potPill(lot)}<span class="sub">Rank ${lot.rank} · Rating ${lot.rating ?? '–'}${lot.lichess ? ` · ${esc(lot.lichess)}` : ''}</span></div>
    <div class="stats"><span>Base ${lakh(lot.base)}</span><span>Price ${a.lot_price == null ? 'no bid yet' : lakh(a.lot_price)}</span><span>Leader ${a.lot_leader ? esc(auName(a.lot_leader)) : '–'}</span></div>
    ${closed ? auResult(a, lot) : `<div class="clock" data-cd="${Date.parse(a.lot_ends_at)}">…</div>${auBidBox(a, lot)}`}
    ${st.bids.length ? `<h4>Bids</h4><div class="scroll"><table class="tg"><tbody>${st.bids.slice(0, 6).map(b => `<tr><td>${esc(auName(b.team_id))}</td><td>${lakh(b.amount)}</td><td class="sub">${esc(b.by)}</td></tr>`).join('')}</tbody></table></div>` : ''}</div>`;
}

function auTeams() {
  const st = AU.st, a = st.auction, bidding = a.lot_state === 'bidding' && a.phase !== 'pick' && a.status !== 'done';
  const mine = new Set(auMine().map(t => t.team_id));
  return `<div class="scroll"><table class="tg"><thead><tr><th>Team</th><th>A</th><th>B</th><th>C</th><th>D</th><th>Wallet A/B</th><th>Wallet C/D</th><th>Reserve A/B</th><th>Reserve C/D</th><th>Max bid now</th><th>Avg rating</th></tr></thead><tbody>${st.teams.map(t =>
    `<tr${mine.has(t.team_id) ? ' class="mine"' : ''}><td>${esc(t.name)}</td>${t.cnt.map(n => `<td>${n}</td>`).join('')}<td>${lakh(t.wallet_ab)}</td><td>${lakh(t.wallet_cd)}</td><td>${t.reserve_ab == null ? 'none' : lakh(t.reserve_ab)}</td><td>${t.reserve_cd == null ? 'none' : lakh(t.reserve_cd)}</td>
    <td>${bidding ? (t.max_bid == null ? 'cannot' : lakh(t.max_bid)) : '–'}</td><td>${t.avg_rating ?? '–'}</td></tr>`).join('')}</tbody></table></div>
  <p class="note">Wallets are what is left. Reserve = money the team must keep for its open slots. Max bid = wallet minus the reserve after this purchase.</p>
  ${st.teams.map(t => `<details data-k="aut-${esc(t.team_id)}"${ui.open['aut-' + t.team_id] ? ' open' : ''}><summary><b>${esc(t.name)}</b> · ${esc(t.captain || '')} · ${t.players.length} players</summary><ul class="plist">${t.players.map(p =>
    `<li>${esc(p.name)} (${esc(p.pot)}) · ${p.how === 'captain' ? 'captain' : `${lakh(p.price)} · ${esc(AU_HOW[p.how] || p.how)}`}</li>`).join('')}</ul></details>`).join('')}`;
}

function auPots() {
  const st = AU.st;
  return `<div class="scroll"><table class="tg"><thead><tr><th>Pot</th><th>Left</th><th>Need</th><th>Spare</th><th>Base prices left (lakh)</th></tr></thead><tbody>${st.pots.map(p =>
    `<tr><td>${esc(p.pot)}</td><td>${p.left}</td><td>${p.need}</td><td class="${p.spare < 0 ? 'bad' : ''}">${p.spare}</td><td class="wrap">${p.bases.map(lakh).join(', ') || '–'}</td></tr>`).join('')}</tbody></table></div>
  <p class="note">Left = players still to be sold in the pot. Need = teams with no player in the pot yet. Spare = left minus need. A team reserves, for each open slot, the base price after the cheaper players that other teams may still take, plus one bid step.</p>`;
}

function auLogTsv(rows) {
  const clean = v => String(v ?? '').replace(/[\t\r\n]+/g, ' ').trim();
  const head = ['Id', 'Time (IST)', 'Kind', 'Lot', 'Phase', 'Pot', 'Team', 'Price', 'By', 'Detail', 'Reason', 'Candidates', 'Index', 'Previous close ms', 'Close ms'];
  return [head, ...rows.map(r => [r.id, istSec(r.at), r.kind, r.lot_no, r.phase, r.pot, r.team_id ? auName(r.team_id) : '', r.price, r.by_name, r.detail, r.reason, r.n, r.idx, r.prev_ms, r.close_ms])]
    .map(r => r.map(clean).join('\t')).join('\n') + '\n';
}

function auLog() {
  const rows = [...AU.log].reverse(), shown = rows.slice(0, 150);
  return `<div class="row"><button class="ghost sm" data-act="auclogdl">Download log (TSV)</button></div>
  <div class="scroll"><table class="tg"><thead><tr><th>Lot</th><th>Time (IST)</th><th>By</th><th>Detail</th><th>Reason</th></tr></thead><tbody>${shown.map(l =>
    `<tr><td>${l.lot_no ?? ''}</td><td>${esc(istSec(l.at).slice(5))}</td><td>${esc(l.by_name)}</td><td class="wrap">${esc(l.detail)}</td><td class="wrap">${esc(l.reason || '')}</td></tr>`).join('')}</tbody></table></div>
  <p class="note">${rows.length > shown.length ? `Showing the newest ${shown.length} of ${rows.length} steps. The download has all of them.` : `${rows.length} steps.`}</p>`;
}

function vAuction() {
  if (!AU.st) return `<section class="band"><h2>Auction</h2><p class="sub">The auction teams are not created yet. ${me?.isAdmin ? 'Hosts: Setup → Seeding → Create teams.' : 'Hosts create the teams after every captain has accepted.'}</p></section>`;
  const a = AU.st.auction, tab = AU_TABS.some(([k]) => k === ui.atab) ? ui.atab : 'lot';
  return `<section class="band auc"><div class="row sp"><h2>Auction · ${esc(LG.season.name)}</h2>${auPill(a.status)}</div>
  <div id="au-off" class="alert bad" role="alert"${AU.fail ? '' : ' hidden'}>${AU.fail ? auOffText() : ''}</div>
  <p class="sub">${esc(auPhase(a))}${a.lot_no ? ` · lot ${a.lot_no}` : ''}</p>
  <p class="hash"><b>Seed hash (SHA-256)</b> <code>${esc(a.seed_hash)}</code>${a.seed ? `<br><b>Seed</b> <code>${esc(a.seed)}</code>` : ''}</p>
  ${auHost()}${auDone()}
  <nav class="seg auct" aria-label="Auction">${AU_TABS.map(([k, t]) => `<button class="ghost${k === tab ? ' on' : ''}" data-act="auctab" data-tab="${k}" aria-pressed="${k === tab}">${t}</button>`).join('')}</nav>
  ${{ lot: auLot, teams: auTeams, pots: auPots, log: auLog }[tab]()}</section>`;
}

// Home: a card while the auction is ready, live or paused.
const auctionCard = () => (AU.st && auOpen() ? `<a class="card entry" href="${href('auction')}"><h3>The auction is ${{ ready: 'ready', live: 'live', paused: 'paused' }[auStatus()]}</h3>
  <p class="sub">${auStatus() === 'ready' ? 'The teams are set. Watch the auction here when it starts.' : `${esc(auPhase(AU.st.auction))}${AU.st.auction.lot_no ? `, lot ${AU.st.auction.lot_no}` : ''}. Tap to watch or bid.`}</p></a>` : '');

// Setup → Seeding: create the teams, then start the auction.
function auctionSetup() {
  const a = AU.st?.auction;
  if (!a) {
    const bad = SD.check.filter(c => !c.ok), ok = !!SD.check.length && !bad.length && !seedLocked();
    return `<h4>Create teams</h4><p class="sub">One team per accepted captain: Team A, Team B and so on, in captain rank order. Each team gets its two wallets. The server makes a secret seed and shows its hash. Seeding is then fixed. You can undo the teams until the auction starts.</p>
      <div class="row"><button data-act="auccreate"${ok ? '' : ' disabled'}>Create teams</button></div>
      ${ok ? '' : `<p class="note">${seedLocked() ? 'Teams already exist from a roster import, so the auction cannot create teams.' : bad.length ? `Not yet. ${bad.map(c => `${c.label}: ${c.detail}`).join(' ')}` : 'The start check has no result yet.'}</p>`}`;
  }
  return `<h4>Auction</h4><p class="sub">Teams created. Status: ${esc(a.status)}. Seed hash <code>${esc(a.seed_hash)}</code></p>
    <div class="row">${a.status === 'ready' ? '<button data-act="aucstart">Start auction</button>' : ''}<a class="more" href="${href('auction')}">Open the auction</a></div>
    ${a.status === 'ready' ? `<form class="cfg" data-form="aucundoteams"><label class="fld">Reason to undo the teams (public, at least 5 characters)<input name="reason" required minlength="5" maxlength="200" autocomplete="off"></label>
      <div class="row"><button class="ghost danger">Undo teams</button></div></form>` : ''}`;
}

// Bands from the form: [[to, lakh], ..., [null, lakh]]. The last row has no rank field.
function readBands(f) {
  const out = [];
  for (let i = 0; f.elements['bpr' + i]; i++) out.push([f.elements['bto' + i] ? f.elements['bto' + i].value === '' ? NaN : +f.elements['bto' + i].value : null, +f.elements['bpr' + i].value]);
  return out;
}

// Everyone reads the rules. Only hosts edit them (the database allows season writes to hosts only).
function vRules() {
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
  return `<section class="band rulesdoc"><h2>Tournament rules · ${esc(s.name)}</h2><p class="sub">${custom ? 'Rules set by the hosts for this season.' : 'Shatranj Premier League, Armageddon team format. The numbers are the settings of this season.'} Only hosts can change these rules. The organizers' rulebook is the master copy: if this page and the rulebook differ, the rulebook applies.</p>${host ? '<div class="row"><button class="ghost" data-act="rulesedit">Edit rules</button></div>' : ''}${host && custom && tcMismatch(md, s.timeControl).length ? `<p class="msg err">The rules text names ${tcMismatch(md, s.timeControl).join(' and ')}, but this season plays ${esc(s.timeControl)}. Edit the rules.</p>` : ''}<div class="rulesbody">${rulesHtml(md)}</div><div class="rulesbody">${auctionHtml()}</div></section>`;
}

// Season shape: number of teams, players per team, league boards, league legs. Fixed once the season starts.
// blank = a "from the roster" option for n_teams (older seasons). The note under the board minimum updates live.
const boardOptions = (size, lb) => R.leagueBoardOptions(size).map(k => `<option value="${k}"${lb === k ? ' selected' : ''}>${k} boards${k === 4 ? ' (default)' : ''}</option>`).join('');
function shapeFields(v, dis = '', blank = false, planned = false) {
  const n = v.n_teams ?? '', size = +(v.team_size ?? 6), legs = +(v.legs ?? 1), lb = +(v.league_boards ?? 4);
  const counts = Array.from({ length: 27 }, (_, k) => 4 + k);
  return `<label class="fld">${planned ? 'Planned teams (required; 4 to 30; the hosts can approve more later; with an odd number one team rests in each round)' : 'Number of teams (4 to 30; with an odd number one team rests in each round)'}<select name="n_teams"${dis}${planned ? ' required' : ''}>${blank ? `<option value=""${n === '' ? ' selected' : ''}>Count the roster</option>` : ''}${counts.map(k => `<option value="${k}"${+n === k ? ' selected' : ''}>${k} teams</option>`).join('')}</select></label>
    <label class="fld">Players per team (half from pots A/B, half from C/D; 4 players: no Joker, no 3 C/D option, no substitutions)<select name="team_size" data-act="tsize"${dis}>${[4, 6, 8, 10, 12].map(k => `<option value="${k}"${size === k ? ' selected' : ''}>${k} players</option>`).join('')}</select></label>
    <label class="fld">Boards in a league match (4, or players − 2 from 8 players)<select name="league_boards"${dis}>${boardOptions(size, lb)}</select></label>
    <label class="fld">League legs<select name="legs"${dis}><option value="1"${legs === 1 ? ' selected' : ''}>1: single round robin</option><option value="2"${legs === 2 ? ' selected' : ''}>2: double round robin (home and away)</option></select></label>`;
}
// Live note under the board minimum: league matches per team and the highest possible minimum.
function shapeNote(N, size, legs, min) {
  if (!N) return '<p class="note" data-bmnote>Set the number of teams to see the highest possible minimum per board.</p>';
  const M = R.leagueMatches(N, legs), top = R.boardMinLimit(N, size, legs), over = min > top;
  return `<p class="${over ? 'msg err' : 'note'}" data-bmnote>${N % 2 ? `${R.leagueRounds(N, legs)} league rounds; each team rests ${legs} time${legs === 1 ? '' : 's'}. ` : ''}Each team plays ${M} league matches. Highest possible minimum per board: ${top}.${over ? ` A minimum of ${min} is not possible: lower it to ${top} or less.` : ''}</p>`;
}
const shapeOf = form => { const g = k => form.elements[k]?.value; return { N: +g('n_teams') || +form.dataset.rosterN || 0, size: +g('team_size') || 6, legs: +g('legs') || 1, min: +(g('board_min') || 0) }; };
// Returns true (and shows the note in red) when the entered minimum is above the highest possible one.
function shapeRefuse(form) {
  const x = shapeOf(form), note = form.querySelector('[data-bmnote]');
  if (note) note.outerHTML = shapeNote(x.N, x.size, x.legs, x.min);
  if (x.N && x.min > R.boardMinLimit(x.N, x.size, x.legs)) { form.elements.board_min?.focus(); return true; }
  return false;
}

// Playoff settings: format, number of teams, Destiny Swaps per team. The host sets them when creating the season.
const poMatches = (fmt, n) => R.playoffPlan(fmt, n).length;
function playoffFields(v, dis = '') {
  const fmt = v.playoff_format ?? 'page', n = +(v.playoff_teams ?? 4);
  return `<label class="fld">Playoff format<select name="playoff_format" data-act="pofmt"${dis}>${Object.entries(R.PLAYOFF_FORMATS).map(([k, t]) => `<option value="${k}"${k === fmt ? ' selected' : ''}>${t}</option>`).join('')}</select></label>
    <label class="fld">Teams in the playoffs<select name="playoff_teams"${dis}>${R.playoffSizes(fmt).map(k => `<option value="${k}"${k === n ? ' selected' : ''}>${k ? `${k} teams: ${poMatches(fmt, k)} playoff match${poMatches(fmt, k) === 1 ? '' : 'es'}` : 'None'}</option>`).join('')}</select></label>
    <label class="fld">Destiny Swaps per team<input name="destiny_swaps" type="number" min="0" max="5" value="${v.destiny_swaps ?? 2}"${dis}></label>`;
}

function vSeasons() {
  const st = { setup: 'Upcoming', active: 'In progress', completed: 'Completed' };
  return `<section class="band"><h2>Seasons</h2><p class="sub">Every season keeps its own teams, lineups, results and table. Completed seasons are locked and stay readable.</p>
  <div class="scroll"><table class="ss"><thead><tr><th>Season</th><th>Status</th><th>Jokers</th><th>3 C/D options</th><th>Subs</th><th>Playoffs</th><th></th></tr></thead><tbody>${seasons.map(s => `<tr><td>${esc(s.name)}</td><td>${st[s.status]}</td><td>${s.jokers}</td><td>${s.cd_swaps}</td><td>${s.subs}</td><td>${s.playoff_format && s.playoff_format !== 'none' ? `${s.playoff_teams} teams, ${poMatches(s.playoff_format, s.playoff_teams)} matches` : 'None'}</td><td><a href="#/${esc(s.slug)}/table">Table</a> · <a href="#/${esc(s.slug)}/fixtures">Fixtures</a></td></tr>`).join('')}</tbody></table></div>
  ${entrantList()}
  ${seedPublic()}
  ${me?.allSeasons ? `<h3>Start a new season</h3><form class="cfg" data-form="newseason" data-roster-n="">
    <label class="fld">Name<input name="name" id="newname" required autocomplete="off" placeholder="Season ${seasons.length + 1}"></label>
    <label class="fld">Short name for links (filled in from the name; a–z, 0–9, -)<input name="slug" id="newslug" required pattern="[a-z0-9\\-]+" autocapitalize="none" autocomplete="off" spellcheck="false" placeholder="season-${seasons.length + 1}"></label>
    <label class="fld">Jokers per team<input name="jokers" type="number" min="0" max="5" value="${seasons[0]?.jokers ?? 1}"></label>
    <label class="fld">3 C/D options per team<input name="cd_swaps" type="number" min="0" max="5" value="${seasons[0]?.cd_swaps ?? 1}"></label>
    <label class="fld">Substitutions per team<input name="subs" type="number" min="0" max="10" value="${seasons[0]?.subs ?? 2}"></label>
    ${shapeFields({ n_teams: seasons[0]?.n_teams ?? 8, team_size: seasons[0]?.team_size ?? 6, league_boards: seasons[0]?.league_boards ?? 4, legs: seasons[0]?.legs ?? 1 }, '', false, true)}
    ${tcField(seasons[0]?.time_control ?? '10+5')}
    <label class="fld">Season host email (optional; the host gets host rights in this season)<input name="host_email" type="email" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="host@example.com"></label>
    <label class="fld">Minimum games on each board for every player (league phase; 0 = none)<input name="board_min" type="number" min="0" max="9" value="${seasons[0]?.board_min ?? 1}"></label>
    ${shapeNote(+(seasons[0]?.n_teams ?? 8), +(seasons[0]?.team_size ?? 6), +(seasons[0]?.legs ?? 1), +(seasons[0]?.board_min ?? 1))}
    <p class="note">The number of teams, the players per team, the league boards, the league legs and the minimum are fixed once the season starts. Board points follow the settings: league board k = boards − 0.5 (k − 1); playoff board k = players − 0.5 (k − 1) from 8 players.</p>
    ${playoffFields(ui.newPo || seasons[0] || {})}
    <div class="row"><button>Create season</button></div></form><p class="note">The new season is upcoming until you start it. Starting it completes the season in progress: only one season is played at a time.</p>` : ''}
  ${me?.allSeasons || me?.hostSeasons?.length ? vHosts() : ''}</section>`;
}

// Organizers work in every season and add or remove season hosts. A season host works in one season only.
function vHosts() {
  const sName = id => seasons.find(x => x.id === id)?.name || 'a deleted season', perm = hosts.filter(h => h.season_id == null), bySeason = hosts.filter(h => h.season_id != null);
  const cur = S?.season.id || seasons[0]?.id;
  return `<h3>Organizers and hosts</h3><p class="sub">The organizers have host rights in every season. Every other host is the host of one season only, and has host rights only in that season. Organizers and hosts sign in with these email addresses.</p>
  <ul class="hosts">${perm.map(h => `<li>${esc(h.email)}${h.email === me.email ? ' <em>(you)</em>' : ''} <em>(organizer: all seasons)</em></li>`).join('')}
  ${bySeason.map(h => `<li>${esc(h.email)}${h.email === me.email ? ' <em>(you)</em>' : ''} · ${esc(sName(h.season_id))}${me.allSeasons ? ` <button class="ghost sm" data-act="rmhost" data-email="${esc(h.email)}" data-season="${esc(h.season_id)}">Remove</button>` : ''}</li>`).join('')}</ul>
  <p class="note">Only the database owner adds or removes an organizer (Supabase SQL Editor).${me.allSeasons ? '' : ' Only an organizer adds or removes season hosts.'}</p>
  ${me.allSeasons && seasons.length ? `<form class="row" data-form="addhost"><input type="email" name="email" required placeholder="new.host@example.com" aria-label="New host email"><select name="season" aria-label="Season of the new host">${seasons.filter(x => x.status !== 'completed').map(x => `<option value="${x.id}"${x.id === cur ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select><button>Add season host</button></form>` : ''}`;
}

// Replace a player who is disqualified or withdraws. The replacement takes the pot, and the board in open lineups.
function vReplace() {
  const waiting = S.replacements.filter(x => !x.in).map(x => x.out);
  const open = [];
  const add = (P, list) => list.forEach((_, r) => { if (R.roundStatus(P, r) !== 'done') open.push([R.dbRound(P, r), R.roundLabel(P, r)]); });
  if (S.season.status === 'setup') add(LG.mock, LG.mock.fixtures);
  add(LG, LG.fixtures);
  add(LG.po, LG.po.fixtures);
  if (S.season.poFormat !== 'none') { const d = R.PLAYOFF_BASE + LG.po.fixtures.length; if (!open.some(([x]) => x === d)) open.push([d, R.roundLabel(LG.po, LG.po.fixtures.length) + ' (not created yet)']); }
  const opt = p => `<option value="${p.id}"${ui.rpOut === p.id ? ' selected' : ''}>${esc(p.name)} · Pot ${p.pot}${waiting.includes(p.id) ? ' (left, needs a replacement)' : ''}</option>`;
  const done = S.replacements.map(x => `<li>${esc(S.pm[x.out]?.name)} (${esc(S.teams[x.t].name)}) ${x.reason === 'disqualified' ? 'was disqualified' : 'withdrew'} from ${esc(dbLabel(x.from))}. ${x.in ? `Replacement: ${esc(S.pm[x.in]?.name)}.` : '<b>No replacement yet.</b>'}</li>`).join('');
  return `<h3 id="su-replace">Replace a player</h3><p class="sub">Use this when a player is disqualified (for example for cheating) or must leave the team in an emergency. The replacement takes the player's pot. In lineups of the chosen round and later, the replacement takes the player's board. Earlier games and results stay. A replacement does not use a substitution. If the player was captain, pick a new captain above.</p>
  <form class="cfg" data-form="replace">
    ${waitlist().length ? `<label class="fld">Waitlisted entrants come first, in entry order<select data-act="rppick"><option value="">Someone else (type below)</option>${waitlist().map(x => `<option value="${x.n}">Waitlist #${x.n} · ${esc(x.name)} · ${esc(x.lichess)}</option>`).join('')}</select></label>` : ''}
    <label class="fld">Player who leaves<select name="out" required><option value="">Choose player</option>${S.teams.map(T => `<optgroup label="${esc(T.name)}">${T.players.filter(p => p.left == null || waiting.includes(p.id)).map(opt).join('')}</optgroup>`).join('')}</select></label>
    <label class="fld">Reason<select name="reason" required><option value="disqualified">Disqualified</option><option value="withdrew">Withdrew (emergency or other reason)</option></select></label>
    <label class="fld">First round the player misses (ignored for a player who already left)<select name="from">${open.map(([d, l]) => `<option value="${d}">${esc(l)}</option>`).join('')}</select></label>
    <label class="fld">Replacement's name (empty = no replacement yet)<input name="name" maxlength="60" autocomplete="off"></label>
    <label class="fld">Replacement's Lichess ID<input name="lichess" pattern="[A-Za-z0-9_\\-]{2,30}" autocapitalize="none" autocomplete="off" spellcheck="false"></label>
    <label class="fld">Replacement's email (optional; else the player registers with this Lichess ID)<input name="email" type="email" autocomplete="off"></label>
    <label class="fld chk"><input type="checkbox" name="sure" required> I checked the player and the round. The app cannot undo this.</label>
    <div class="row"><button>Replace player</button></div></form>
  ${done ? `<p class="sub">Players who left this season:</p><ul>${done}</ul>` : ''}`;
}

function vGuide() {
  const role = !me ? null : me.isAdmin || me.allSeasons || me.hostSeasons?.length ? 'host' : me.captainOf?.length ? 'captain' : 'player';
  return `<section class="band guide"><h2>Guide</h2>${guideHtml(role, S?.season?.timeControl)}</section>`;
}

// Playing days and colour codes of each round of one part (league or mock). data-r is the database round number.
function fixtureRows(P, done) {
  return P.fixtures.map((m, r) => { const st = R.roundStatus(P, r), dr = R.dbRound(P, r);
    return `<div class="fxr rs-${st}-row"><b>${R.roundLabel(P, r)} · ${RS_TXT[st]}</b>${[1, 2].map(n => `<label class="fxm day">Day ${n}<input type="date" value="${esc(P.rounds[r]?.['day' + n] || '')}" data-act="rday" data-r="${dr}" data-n="${n}" aria-label="${R.roundLabel(P, r)} day ${n}"${done ? ' disabled' : ''}></label>`).join('')}${R.resting(P, r).length ? `<span class="fxm">Rests: ${R.resting(P, r).map(t => esc(P.teams[t].name)).join(', ')}</span>` : ''}${m.map(f => `<label class="fxm">${esc(P.teams[f.h].name)} v ${esc(P.teams[f.a].name)}<select data-act="colour" data-id="${f.id}" aria-label="Colour code"${done ? ' disabled' : ''}><option value="1"${f.col === 1 ? ' selected' : ''}>1</option><option value="2"${f.col === 2 ? ' selected' : ''}>2</option></select></label>`).join('')}</div>`; }).join('');
}

function vSetup() {
  if (!me?.isAdmin) return `<section class="band"><h2>Setup</h2><p class="sub">Hosts only.</p></section>`;
  const s = S.season, setup = s.status === 'setup', done = s.status === 'completed', N = S.teams.length;
  const others = seasons.filter(x => x.id !== s.id), current = seasons.find(x => x.status === 'active');
  const stName = { setup: 'upcoming', active: 'in progress', completed: 'completed' }[s.status];
  return `<section class="band"><h2>Setup · ${esc(s.name)}</h2>
  <div class="stats"><span>Status: ${stName}</span><span>${N} teams${s.nTeams ? ` of ${s.nTeams}` : ''}</span><span>${s.teamSize} players per team</span><span>${s.leagueBoards} boards per league match</span><span>${s.legs === 2 ? 'Double' : 'Single'} round robin</span><span>${S.fixtures.length} rounds</span></div>
  <div class="row">${setup ? `<button data-act="start"${S.fixtures.length ? '' : ' disabled'}>Start season</button>` : ''}${s.status === 'active' ? `<button data-act="complete">Complete season</button>` : ''}<button class="ghost" data-act="export">Download season backup (JSON)</button></div>
  ${setup && current ? `<p class="note">Starting this season completes ${esc(current.name)}. Only one season is played at a time.</p>` : ''}
  ${done ? '<p class="note">This season is completed. Captains and players cannot change it. As a host you can still correct lineups and results.</p>' : ''}
  <div class="jump" aria-label="Setup sections">${[['su-rules', 'Season rules'], ...(setup ? [['su-entries', 'Entries'], ['su-seeding', 'Seeding']] : []), ['su-roster', 'Roster'], ...(N ? [['su-captains', 'Captains'], ['su-ratings', 'Ratings'], ['su-fixtures', 'Fixtures']] : []), ...(N && !done ? [['su-mock', 'Mock rounds'], ['su-replace', 'Replace a player']] : []), ...(setup && me.allSeasons ? [['su-danger', 'Danger zone']] : [])]
    .map(([id, t]) => `<button class="ghost sm" data-act="jump" data-id="${id}">${t}</button>`).join('')}</div>
  <h3 id="su-rules">Rules for this season</h3><form class="cfg" data-form="cfg" data-roster-n="${N}">
    <label class="fld">Name<input name="name" value="${esc(s.name)}"${done ? ' disabled' : ''}></label>
    ${s.teamSize === 4 ? `<p class="note">4-player season: no Joker, no 3 C/D option and no substitutions. Every lineup is 2 A/B + 2 C/D.</p>` : ''}
    <label class="fld"${s.teamSize === 4 ? ' style="display:none"' : ''}>Jokers per team<input name="jokers" type="number" min="0" max="5" value="${s.cfg.jokers}"${done ? ' disabled' : ''}></label>
    <label class="fld"${s.teamSize === 4 ? ' style="display:none"' : ''}>3 C/D options per team<input name="cd_swaps" type="number" min="0" max="5" value="${s.cfg.cdSwaps}"${done ? ' disabled' : ''}></label>
    <label class="fld"${s.teamSize === 4 ? ' style="display:none"' : ''}>Substitutions per team<input name="subs" type="number" min="0" max="10" value="${s.cfg.subs}"${done ? ' disabled' : ''}></label>
    ${tcField(s.timeControl, s.status !== 'setup' ? ' disabled' : '')}
    <label class="fld">Team points lost per late lineup<input name="late_penalty" type="number" min="0" max="5" step="0.5" value="${s.latePenalty}"${done ? ' disabled' : ''}></label>
    ${shapeFields({ n_teams: s.nTeams ?? '', team_size: s.teamSize, league_boards: s.leagueBoards, legs: s.legs }, s.status !== 'setup' ? ' disabled' : '', true)}
    <label class="fld">Minimum games on each board for every player (league phase; 0 = none)<input name="board_min" type="number" min="0" max="9" value="${s.boardMin}"${done || s.status !== 'setup' ? ' disabled' : ''}></label>
    ${shapeNote(s.nTeams || N, s.teamSize, s.legs, s.boardMin)}
    ${setup && s.nTeams && N && N !== s.nTeams ? `<p class="msg err">This season has ${s.nTeams} teams, but the roster has ${N}. Import a roster with ${s.nTeams} teams, or change the number of teams.</p>` : ''}
    ${setup && N && S.teams.some(T => T.players.length !== s.teamSize) ? `<p class="msg err">Each team needs exactly ${s.teamSize} players. Import the roster again.</p>` : ''}
    ${playoffFields({ playoff_format: s.poFormat, playoff_teams: s.poTeams, destiny_swaps: s.destinySwaps }, done || LG.po.fixtures.length ? ' disabled' : '')}
    ${LG.po.fixtures.length && !done ? '<p class="note">The playoffs have started, so their format is fixed.</p>' : ''}
    ${done ? '' : '<div class="row"><button>Save rules</button></div>'}</form>
  ${setup ? entriesBox() : ''}
  ${setup ? seedBox() : ''}
  <h3 id="su-roster">Roster</h3>${setup ? rosterBox(s, others) : `<p class="sub">The roster is fixed once the season starts.</p>`}
  ${N ? `<h3 id="su-captains">Captains and vice-captains</h3><p class="sub">The vice-captain has the same rights as the captain: lineups, substitutions and time slots of the team.</p><form class="capt" data-form="captains">${S.teams.map(T => { const opts = sel => T.players.filter(p => p.left == null).map(p => `<option value="${p.id}"${sel === p.id ? ' selected' : ''}>${esc(p.name)}</option>`).join('');
    return `<fieldset class="ct"><legend>${esc(T.name)}</legend><label class="fld">Captain<select name="c:${T.id}"${done ? ' disabled' : ''}><option value="">No captain</option>${opts(T.captainId)}</select></label><label class="fld">Vice-captain<select name="v:${T.id}"${done ? ' disabled' : ''}><option value="">No vice-captain</option>${opts(T.viceId)}</select></label></fieldset>`; }).join('')}
    ${done ? '' : '<div class="row"><button>Save captains</button></div>'}</form>` : ''}
  ${N ? ratingsBox(s, done) : ''}
  ${N ? `<h3 id="su-fixtures">Fixtures</h3>${!S.fixtures.length ? `<p class="sub">Generate a ${s.legs === 2 ? 'double' : 'single'} round robin: ${R.leagueRounds(N, s.legs)} rounds.${N % 2 ? ' With an odd number of teams one team rests in each round.' : ''} ${legsText(s.legs)}${s.legs === 2 ? ' The second leg repeats the first with home and away swapped.' : ''} Then set each round's two playing days and each match's colour code from the colour table.</p><div class="row"><button data-act="genfix">Generate fixtures</button></div>` : `<p class="sub">Colour 1: first-listed team is White on boards ${whiteBoards(s.leagueBoards)}. Colour 2: the reverse. Each round has two playing days. The Telegram bot reads results and sends reminders only on those days.</p>${setup ? '<div class="row"><button class="ghost" data-act="regenfix">Delete and regenerate fixtures</button></div>' : ''}
    ${fixtureRows(S, done)}`}` : ''}
  ${N && !done ? `<h3 id="su-mock">Mock rounds</h3><p class="sub">Practice rounds before the league starts, normally 2. Taking part is optional for teams and players. Teams are paired at random. Mock results show on Fixtures → Mock rounds and never count in the league table. Starting the season closes all mock rounds.</p>
    <div class="row"><button class="ghost" data-act="addmock">Add mock round ${S.mock.fixtures.length + 1}</button>${S.mock.fixtures.length ? `<button class="ghost danger" data-act="delmock">Delete mock round ${S.mock.fixtures.length}</button>` : ''}</div>
    ${fixtureRows(LG.mock, done)}` : ''}
  ${N && !done ? vReplace() : ''}
  ${setup && me.allSeasons ? `<h3 id="su-danger">Danger zone</h3><p class="sub">Deleting a season removes its teams, fixtures and results for good. Download the backup first.</p><div class="row"><button class="ghost danger" data-act="delseason">Delete this season</button></div>` : ''}
  </section>`;
}

// Lichess rapid ratings for Hot form (migration 013). Stored at the season start; after the start only players
// without a rating (replacements) get one, so the start ratings stay.
function ratingsBox(s, done) {
  const ps = S.teams.flatMap(T => T.players), has = ps.filter(p => p.rating).length, miss = ps.filter(p => !p.rating);
  return `<h3 id="su-ratings">Lichess ratings (Hot form)</h3><p class="sub">The app reads each player's Lichess rapid rating and stores it. Player leaderboard → Hot form then lists the players who score more board points than their rating predicts. ${s.status === 'setup' ? 'Fetch the ratings just before you start the season. You can fetch again until the start.' : 'The season has started: a fetch fills only players without a rating, such as replacements.'}</p>
  <div class="stats"><span>${has} of ${ps.length} players have a rating</span></div>
  ${miss.length && has ? `<p class="note">No rating: ${miss.map(p => esc(p.name) + ' (' + esc(p.li) + ')').join(', ')}.</p>` : ''}
  ${done ? '' : `<div class="row"><button class="ghost" data-act="ratings"${s.status !== 'setup' && !miss.length ? ' disabled' : ''}>Fetch Lichess ratings</button></div>`}${ui.ratingMsg ? `<p class="note">${esc(ui.ratingMsg)}</p>` : ''}`;
}

// Roster import in 3 steps: paste, check, import (user request, 13 Dec 2026). Nothing is imported until the check passes.
const ROSTER_HEAD = 'Team,Player,Lichess,Pot,Email,Role,Telegram';
function rosterBox(s, others) {
  const st = ui.rc ? (ui.rc.error ? 2 : 3) : 1;
  const step = (n, t) => `<span class="${n < st || (n === 3 && ui.rcDone) ? 'ok' : n === st ? 'on' : ''}">${n} ${t}</span>`;
  return `<div class="steps" aria-label="Roster import steps">${step(1, 'Paste')}${step(2, 'Check')}${step(3, 'Import')}</div>
  <p class="sub">One player per line: <b>team, player, Lichess username, pot (A–D), email, role, Telegram username</b>. Role: <b>c</b> = captain, <b>vc</b> = vice-captain, <b>host</b> = host of this season (organizers only); combine them as <b>c host</b>. Leave role empty for a player. Every player needs an email: it is the address the sign-in link goes to. Separate columns with commas, or paste rows straight from Google Sheets or Excel.</p>
  <p class="sub">This season: ${s.nTeams ? `<b>${s.nTeams} teams × ${s.teamSize} players = ${s.nTeams * s.teamSize} players</b>` : `at least 4 teams of ${s.teamSize} players`}, each team ${s.teamSize / 2} A/B and ${s.teamSize / 2} C/D. Importing replaces this season's roster and fixtures.</p>
  <textarea id="csv" rows="10" placeholder="Rook Lift, Aarav, aarav10, A, aarav@example.com, c, @aarav">${esc(ui.csv || '')}</textarea>
  <div class="row"><button data-act="rcheck">Check roster</button><button class="ghost" data-act="rtemplate">Download template</button>${others.length ? `<select id="copyfrom" aria-label="Season to copy from">${others.map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select><button class="ghost" data-act="copyroster">Copy roster from that season</button>` : ''}</div>
  <div id="rcheck">${rosterCheck(s)}</div>`;
}

function rosterCheck(s) {
  const c = ui.rc;
  if (!c) return '';
  const sm = c.summary, orgs = new Set(hosts.filter(h => h.season_id == null).map(h => h.email));
  const arith = sm ? `<div class="math"><span>Season setting</span><span>${s.nTeams ? `${s.nTeams} teams × ${s.teamSize} players = <b>${s.nTeams * s.teamSize}</b>` : `${s.teamSize} players per team`}</span><span>Pasted roster</span><span class="${c.error ? 'no' : 'yes'}">${sm.teams} teams · ${sm.players} players</span></div>` : '';
  if (c.error) {
    const fixN = sm && s.nTeams && sm.teams !== s.nTeams && sm.teams >= 4 && sm.players === sm.teams * s.teamSize;
    const list = c.problems.slice(0, 15).map(x => `<li>${esc(x.replace(/ \((Unknown pot|Bad Lichess username) on line: .*\)$/, ''))}</li>`).join('') + (c.problems.length > 15 ? `<li>and ${c.problems.length - 15} more.</li>` : '');
    return `<div class="alert bad" role="alert"><b>${c.server ? 'The import was refused.' : 'The roster does not fit. Nothing was imported.'}</b>${arith}<ul>${list}</ul>
      <div class="row">${fixN ? `<button class="ghost" data-act="rsetn" data-n="${sm.teams}">Set this season to ${sm.teams} teams</button>` : ''}<span class="note">Fix the lines above in the box, then tap Check roster again.</span></div></div>`;
  }
  if (ui.rcDone) return `<div class="alert good" role="status"><b>Roster imported: ${sm.teams} teams, ${sm.players} players.</b> Next: check the captains below, then generate the fixtures.</div>`;
  const pill = r => [r.captain && 'C', r.vice && 'VC', r.host && 'Host', orgs.has(r.email) && 'Organizer'].filter(Boolean).map(x => `<span class="pill">${x}</span>`).join(' ') || '–';
  const n = k => c.rows.filter(r => r[k]).length, noCapt = [...new Set(c.rows.map(r => r.team))].filter(t => !c.rows.some(r => r.team === t && r.captain));
  return `<div class="alert good" role="status"><b>The roster fits.</b>${arith}<p class="note">${n('captain')} captains · ${n('vice')} vice-captains · ${n('host')} hosts${c.rows.some(r => orgs.has(r.email)) ? ` · ${c.rows.filter(r => orgs.has(r.email)).length} organizers play` : ''}.${noCapt.length ? ` No captain yet: ${esc(noCapt.join(', '))} (you can pick one after the import).` : ''}</p>
    <div class="row"><button data-act="import">Import ${sm.players} players</button></div></div>
    <div class="scroll"><table class="rprev"><thead><tr><th>Line</th><th>Team</th><th>Player</th><th>Lichess</th><th>Pot</th><th>Role</th></tr></thead><tbody>${c.rows.map(r => `<tr><td>${r.line}</td><td>${esc(r.team)}</td><td>${esc(r.name)}<small>${esc(r.email)}</small></td><td>${esc(r.lichess)}</td><td>${r.pot}</td><td>${pill(r)}</td></tr>`).join('')}</tbody></table></div>`;
}

// Registration: name, email, Lichess ID, Chess.com ID, Telegram username (optional).
// Each Lichess ID and Chess.com ID can belong to one email address only.
function vRegister() {
  const done = !!me, d = me?.pending || {};
  return `<section class="band"><h2>${done ? 'Complete your registration' : 'Register as a player'}</h2>
  <p class="sub">${done ? 'Your email is confirmed. Check your details and save them.' : 'Fill in your details. We check that your Lichess and Chess.com IDs are free, then email you a sign-in link. Open the link on this device to finish.'} Each Lichess ID and each Chess.com ID can be registered to one email address only.</p>
  <p class="note">Registering creates your player account only. You read and accept the season rules and the auction rules when you join a season. ${S ? `<a href="${href('rules')}">Read the rules now</a>.` : ''}</p>
  <form class="cfg" data-form="register">
    <label class="fld">Your name<input name="name" required maxlength="60" value="${esc(d.name || '')}"></label>
    ${done ? `<label class="fld">Email<input value="${esc(me.email)}" disabled></label>` : '<label class="fld">Email<input name="email" type="email" required></label>'}
    <label class="fld">Lichess ID<input name="lichess" required pattern="[A-Za-z0-9_\\-]{2,30}" value="${esc(d.lichess || '')}"></label>
    <label class="fld">Chess.com ID<input name="chesscom" required pattern="[A-Za-z0-9_\\-]{3,25}" value="${esc(d.chesscom || '')}"></label>
    <label class="fld">Telegram username (for reminders in the group, optional)<input name="telegram" pattern="@?[A-Za-z0-9_]{3,32}" placeholder="@username" value="${esc(d.telegram || '')}"></label>
    <div class="row"><button>${done ? 'Save my registration' : 'Check my IDs and email me the link'}</button>${done ? '' : '<button type="button" class="ghost" data-act="register-cancel">Cancel</button>'}</div>
  </form></section>`;
}

// Finishes a registration started before the sign-in link was opened.
async function finishRegistration() {
  if (!me || me.personId || me.isAdmin || !me.pending) return;
  try { await store.registerMe(me.pending); me = await store.me(); say('Registration complete. Welcome to the league.'); }
  catch (e) { ui.reg = true; say(e.message, true); }
}

// Shows ui.msg as a toast that stays on screen wherever the page is scrolled (user request, 13 Dec 2026).
// A success message hides after 5 seconds; an error stays until it is closed.
let toastTimer = 0;
// The live region is created once and only its text changes, so screen readers announce every message.
function toastNode() {
  let t = $('#toast');
  if (!t) {
    t = Object.assign(document.createElement('div'), { id: 'toast', hidden: true });
    t.setAttribute('role', 'status'); t.setAttribute('aria-atomic', 'true');
    t.innerHTML = '<span aria-hidden="true"></span><p></p><button class="ghost sm" data-act="toastx" aria-label="Close message">✕</button>';
    document.body.append(t);
  }
  return t;
}
function toast() {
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
toastNode();

// Unsaved changes (build step 2, 13 Dec 2026). These controls saved on every change before; now they wait for
// Save changes in a sticky bar. pend.ops: one store call per change key; pend.vals: control selector -> typed value.
const PEND_ACTS = new Set(['res', 'slot', 'bonus', 'colour', 'rday', 'tbpick', 'tbres']);
const pend = { ops: new Map(), vals: new Map() };
const selOf = el => el.tagName.toLowerCase() + Object.entries(el.dataset).map(([k, v]) => `[data-${k}="${v}"]`).join('');
// The saved value is the one the page was drawn with.
const savedOf = el => (el.tagName === 'SELECT' ? ([...el.options].find(o => o.defaultSelected) || el.options[0])?.value ?? '' : el.defaultValue);
const pendN = () => pend.ops.size;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// Returns [change key, label, store call] for a changed control. Ids are read now, so Save works from any tab.
function pendOp(el) {
  const d = el.dataset, f = () => S.fixtures[+d.r][+d.i];
  switch (d.act) {
    case 'res': { const id = f().id, b = +d.b, v = el.value; return [`res|${id}|${b}`, 'result', () => store.reportResult(id, b, v, null)]; }
    case 'slot': { const id = f().id, tid = teamId(+d.t), b = +d.b, v = slotTimes(el); return [`slot|${id}|${tid}|${b}`, 'time slots', () => store.setSlots(id, tid, b, v)]; }
    case 'bonus': { const sid = S.season.id, tid = teamId(+d.t), j = +d.j + 1, v = el.value ? +el.value : null; return [`bonus|${tid}|${j}`, 'team-battle bonus', () => store.setBonus(sid, tid, j, v)]; }
    case 'colour': { const id = d.id, v = +el.value; return [`colour|${id}`, 'colour code', () => store.updateFixture(id, { colour: v })]; }
    case 'rday': { const sid = S.season.id, r = +d.r, k = 'day' + d.n, v = el.value || null; return [`rday|${sid}|${r}|${d.n}`, 'playing day', () => store.updateRound(sid, r, { [k]: v })]; }
    case 'tbpick': { const id = f().id, tid = teamId(+d.t), g = +d.g, v = el.value; return [`tbpick|${id}|${tid}|${g}`, 'tiebreak player', () => store.setTiebreakPlayer(id, tid, g, v)]; }
    case 'tbres': { const id = f().id, g = +d.g, v = el.value; return [`tbres|${id}|${g}`, 'tiebreak result', () => store.reportTiebreak(id, g, v)]; }
  }
}

function markPending(el) {
  const s = selOf(el), [key, label, run] = pendOp(el);
  if (el.value === savedOf(el)) pend.vals.delete(s); else pend.vals.set(s, { v: el.value, key });
  // A change key stays pending while one of its controls differs from the saved value (a slot has 6 controls).
  if ([...pend.vals.values()].some(x => x.key === key)) pend.ops.set(key, { label, run }); else pend.ops.delete(key);
  el.classList.toggle('dirty', pend.vals.has(s));
  pendBar();
}

function clearPend() { pend.ops.clear(); pend.vals.clear(); pendBar(); }

// After each render: put the typed values back into the controls on screen.
function reapplyPend() {
  for (const [s, x] of pend.vals) { const el = document.querySelector(s); if (el) { el.value = x.v; el.classList.add('dirty'); } }
  pendBar();
}

function pendBar() {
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
function savePending() {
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
const leavePend = async () => !pendN() || (await askConfirm(`You have ${plural(pendN(), 'unsaved change')}. Discard them?`) && (clearPend(), true));

// A render rebuilds #top and #app, which drops focus. Remember the focused control by id, data- keys or name, and refocus it after.
function focusKey() {
  const el = document.activeElement;
  if (!el || !el.closest('#top, #app')) return null;
  const q = el.id ? '#' + CSS.escape(el.id) : Object.keys(el.dataset).length ? selOf(el) : el.name ? `${el.tagName.toLowerCase()}[name="${el.name}"]` : '';
  return q ? { q, a: el.selectionStart, b: el.selectionEnd } : null;
}
function restoreFocus(k) {
  const el = k && document.querySelector(k.q);
  if (!el || el === document.activeElement) return;
  el.focus({ preventScroll: true });
  if (k.a != null) try { el.setSelectionRange(k.a, k.b); } catch {}
}

// fkIn: a focus key read earlier (act reads it before the buttons are disabled).
function render(fkIn) {
  const fk = fkIn || focusKey();
  pick();
  header();
  const needReg = !!me && !me.personId && !me.isAdmin;
  if (ui.reg || needReg) { $('#app').innerHTML = vRegister(); restoreFocus(fk); toast(); return; }
  const body = !S
    ? `<section class="band"><h2>No seasons yet</h2><p class="sub">${me?.isAdmin ? 'Create the first season: More → Seasons.' : 'A host has not created a season yet.'}</p></section>${ui.view === 'seasons' ? vSeasons() : ui.view === 'guide' ? vGuide() : ui.view === 'more' ? `<section class="band"><div class="menu"><a class="card" href="${href('guide')}"><b>Guide</b><span>How the app works.</span></a>${me?.isAdmin ? `<a class="card" href="${href('seasons')}"><b>Seasons</b><span>Create the first season.</span></a>` : ''}</div></section>` : ''}`
    : ({ home: vHome, more: vMore, fixtures: vFixtures, team: vTeam, boards: vBoards, table: vTable, players: vPlayers, playoffs: vPlayoffs, mock: vMock, rules: vRules, guide: vGuide, seasons: vSeasons, auction: vAuction, setup: vSetup }[ui.view] || vFixtures)();
  $('#app').innerHTML = (S ? groupSwitch() : '') + body;
  reapplyPend();
  restoreFocus(fk);
  toast();
  auctionRun();
  syncHash();
}

// Keeps the selected round, team and auction tab in the URL, so a reload or Back returns to the same screen.
function syncHash() {
  if (!ui.slug || !S) return;
  const sel = ui.view === 'auction' ? { tab: ui.atab } : ROUND_VIEWS.includes(ui.view) ? { r: ui.r, mock: ui.mock, t: ui.view === 'fixtures' ? null : ui.t } : {};
  const h = `#/${encodeURIComponent(ui.slug)}/${ui.view}${R.buildSel(sel)}`;
  if (h !== location.hash) history.replaceState(null, '', h);
}

// ------------------------------------------------------------------ actions

// Each slot is a day select plus a time input. Returns ["D HH:MM", ...] for slots that have a time.
function slotTimes(el) {
  const { r, i, b } = el.dataset, q = (j, k) => document.querySelector(`[data-act="slot"][data-r="${r}"][data-i="${i}"][data-b="${b}"][data-j="${j}"][data-k="${k}"]`);
  return [0, 1, 2].map(j => R.slotText(q(j, 'day').value, q(j, 'time').value)).filter(Boolean);
}

async function copyRoster() {
  const from = $('#copyfrom').value, P = await store.loadSeason(from), mail = await store.contacts(from);
  ui.csv = ROSTER_HEAD + '\n' + P.teams.flatMap(T => T.players.filter(p => p.left == null).map(p => [T.name, p.name, p.li, p.pot, mail[p.id] || '', T.captainId === p.id ? 'c' : T.viceId === p.id ? 'vc' : ''].join(', '))).join('\n');
  ui.rc = null; ui.rcDone = false;
  say('Roster copied into the box. Edit teams, pots and roles for the new season, then tap Check roster.');
}

function exportSeason() {
  const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), ...LG }, null, 2)], { type: 'application/json' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `spl-${S.season.slug}.json` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

document.addEventListener('change', async e => {
  const el = e.target, a = el.dataset.act;
  if (!a) return;
  if (a === 'season') { if (!await leavePend()) { el.value = ui.slug; return; } location.hash = `#/${el.value}/${ui.view}`; return; }
  if (a === 'actas') { if (!await leavePend()) { render(); return; } store.setActAs(el.value); boot(); return; }
  if (a === 'aubidteam') { ui.abid = el.value; render(); return; }
  if (a === 'tick') { const o = el.form?.elements[el.name === 'captain' ? 'host' : 'captain']; if (el.checked && o) o.checked = false; return; }   // captain and host exclude each other
  if (a === 'rppick') { const x = waitlist().find(w => String(w.n) === el.value), f = el.form; if (x) { f.elements.name.value = x.name; f.elements.lichess.value = x.lichess; } return; }
  if (PEND_ACTS.has(a)) { markPending(el); return; }
  if (a === 'team') { ui.t = +el.value; ui.subb = ui.subp = ''; if (ui.view === 'team' && !S.isMock && captainTeams().includes(ui.t) && nextOpen(ui.t) != null) ui.r = nextOpen(ui.t); }
  else if (a === 'pick') ui.draft[(S.isMock ? 'm' : '') + ui.t + '|' + ui.r][+el.dataset.b] = el.value;
  else if (a === 'subb' || a === 'subp') { ui[a] = el.value; return; }
  else if (a === 'popick') ui.draft[el.dataset.k][+el.dataset.b] = el.value;
  else if (a === 'dsb') { ui['ds' + el.dataset.k] = el.value; return; }
  else if (a === 'tsize') {
    // A new team size has its own league boards: refresh that select only, so other typed values stay.
    const sel = el.form.querySelector('[name="league_boards"]');
    sel.innerHTML = boardOptions(+el.value, 4);
    return;
  }
  else if (a === 'pofmt') {
    // A new format has its own team counts: refresh that select only, so other typed values stay.
    const sel = el.form.querySelector('[name="playoff_teams"]'), sizes = R.playoffSizes(el.value);
    sel.innerHTML = sizes.map(k => `<option value="${k}">${k ? `${k} teams: ${poMatches(el.value, k)} playoff match${poMatches(el.value, k) === 1 ? '' : 'es'}` : 'None'}</option>`).join('');
    sel.value = String(sizes.includes(4) ? 4 : sizes[sizes.length - 1]);
    return;
  }
  else return;
  render();
});

document.addEventListener('input', e => {
  if (e.target.name === 'reason' && e.target.form?.dataset.form === 'aucundo') ui.undoReason = e.target.value;
  if (e.target.id === 'csv') { ui.csv = e.target.value; if (ui.rc) { ui.rc = null; ui.rcDone = false; const b = $('#rcheck'); if (b) b.innerHTML = '<p class="note">The roster changed. Tap Check roster.</p>'; } }
  if (e.target.id === 'rulesed') ui.rulesDraft = e.target.innerHTML;
  // Season shape and board minimum: show the highest possible minimum while the host types.
  const sf = e.target.closest?.('form[data-form="newseason"], form[data-form="cfg"]');
  if (sf && sf.querySelector('[data-bmnote]') && /^(n_teams|team_size|league_boards|legs|board_min)$/.test(e.target.name || '')) {
    const x = shapeOf(sf);
    sf.querySelector('[data-bmnote]').outerHTML = shapeNote(x.N, x.size, x.legs, x.min);
  }
  // New season: the short name follows the name until the host edits the short name.
  if (e.target.id === 'newslug') e.target.dataset.edited = '1';
  if (e.target.id === 'newname') { const sl = $('#newslug'); if (sl && !sl.dataset.edited) sl.value = e.target.value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40); }
});
// Formatting buttons must not take the focus (and the text selection) from the rules editor.
document.addEventListener('mousedown', e => { if (e.target.closest('button[data-act="fmt"]')) e.preventDefault(); });
// Paste into the rules editor: keep the structure of Word or Google Docs text, drop everything unsafe or decorative.
document.addEventListener('paste', e => {
  const ed = e.target.closest?.('#rulesed');
  if (!ed) return;
  e.preventDefault();
  const html = e.clipboardData.getData('text/html'), text = e.clipboardData.getData('text/plain');
  const clean = html ? sanitizeHtml(html) : textToHtml(text), sel = getSelection();
  // Pasting over all of the text (select all, then paste) replaces it directly, so nothing of the old layout stays.
  const all = sel.rangeCount && sel.toString().replace(/\s+/g, '') === ed.textContent.replace(/\s+/g, '');
  if (all || !ed.textContent.trim()) ed.innerHTML = clean;
  else {
    document.execCommand('insertHTML', false, clean);
    // The browser may put pasted blocks inside the heading or paragraph at the cursor: tidy that at once.
    if (ed.querySelector('p p, p ul, p ol, p table, h2 p, h3 p, h4 p, h2 ul, h3 ul, h4 ul, h3 ol, h3 table')) ed.innerHTML = sanitizeHtml(ed.innerHTML);
    // The browser copies its own computed fonts onto pasted text: remove them (the nodes stay, so the cursor stays).
    ed.querySelectorAll('[style]').forEach(x => x.removeAttribute('style'));
  }
  ui.rulesDraft = ed.innerHTML;
});

document.addEventListener('toggle', e => { const d = e.target; if (d.matches && d.matches('details[data-k]')) ui.open[d.dataset.k] = d.open; }, true);

const poPatch = v => { const fmt = v.playoff_format || 'none', n = +v.playoff_teams || 0;
  return { playoff_format: fmt, playoff_teams: R.playoffSizes(fmt).includes(n) ? n : R.playoffSizes(fmt).slice(-1)[0], destiny_swaps: +v.destiny_swaps || 0 }; };

document.addEventListener('submit', e => {
  const form = e.target, k = form.dataset.form;
  if (!k) return;
  e.preventDefault();
  const v = Object.fromEntries(new FormData(form));
  if (k === 'register') {
    const r = { name: v.name.trim(), email: (v.email || me?.email || '').trim().toLowerCase(), lichess: v.lichess.trim(), chesscom: v.chesscom.trim(), telegram: (v.telegram || '').trim() };
    if (me) return act(async () => { await store.registerMe(r); me = await store.me(); ui.reg = false; }, 'Registration saved.');
    return act(async () => { await store.register(r); ui.reg = false; if (store.demo) me = await store.me(); },
      store.demo ? 'Demo: registered, and you now act as the new player.' : 'Your IDs are free. Check your email for the sign-in link and open it on this device.');
  }
  if (k === 'captains') {
    const ch = S.teams.filter(T => (v['c:' + T.id] || null) !== (T.captainId || null) || (v['v:' + T.id] || null) !== (T.viceId || null));
    if (!ch.length) { say('No changes to save.'); render(); return; }
    const same = ch.find(T => v['c:' + T.id] && v['c:' + T.id] === v['v:' + T.id]);
    if (same) { say(`${same.name}: the captain and the vice-captain must be two different players.`, true); render(); return; }
    return act(async () => { for (const T of ch) await store.setCaptains(T.id, v['c:' + T.id] || null, v['v:' + T.id] || null); }, `Captains saved for ${ch.length} team${ch.length === 1 ? '' : 's'}.`);
  }
  if (k === 'addhost') return act(async () => { await store.addHost(v.email, v.season); hosts = await store.listHosts(); }, 'Season host added. They get host rights in that season when they sign in with that email.');
  if (k === 'replace') {
    const r = { name: (v.name || '').trim(), lichess: (v.lichess || '').trim(), email: (v.email || '').trim() };
    if (!!r.name !== !!r.lichess) return (say("Enter both the replacement's name and Lichess ID, or leave both empty.", true), render());
    return act(() => store.replacePlayer(S.season.id, v.out, v.reason, v.from === '' || v.from == null ? null : +v.from, r.lichess ? r : null),
      r.lichess ? `${r.name} replaces ${S.pm[v.out]?.name} on ${S.teams[S.pm[v.out]?.t]?.name}.` : `${S.pm[v.out]?.name} has left the team. Add the replacement with the same form when you know who it is.`);
  }
  if (k === 'join') {
    if (form.elements.accept && !v.accept) { say('Tick "I have read and accept the rules" first.', true); return render(); }
    const mine = EN.mine && !EN.mine.withdrawn;
    return act(async () => { await store.joinSeason(LG.season.id, !!v.captain && !me.isAdmin, !!v.host, EN.hash); ui.joining = false; },
      mine ? 'Your entry is saved.' : `You joined ${LG.season.name}.`);
  }
  if (k === 'seedov') {
    const clear = e.submitter?.dataset.do === 'clear', rating = clear ? null : +v.rating;
    if (!clear && !(rating >= 100 && rating <= 3500)) { say('A rating must be between 100 and 3500.', true); return render(); }
    return act(async () => { await store.seedOverride(LG.season.id, form.dataset.id, rating, v.reason); ui.seedOv = null; }, clear ? 'Override cleared. The formula rating counts again.' : 'Override saved.');
  }
  if (k === 'aucundo') return aact(async () => { await store.auctionUndo(LG.season.id, v.reason); ui.undoReason = ''; }, 'Last sale undone. The same player comes up again at his base price.');
  if (k === 'aucundoteams') return act(() => store.auctionUndoTeams(LG.season.id, v.reason), 'Teams undone. Seeding is open again.');
  if (k === 'seedunfreeze') return act(() => store.seedFreeze(LG.season.id, false, v.reason), 'Ratings unfrozen.');
  if (k === 'seedset') {
    const def = R.defaultPots(SD.table.length), raw = 'ABCD'.split('').map(c => v['pot' + c]);
    const pots = raw.every(x => x === '' || x == null) ? null : raw.map((x, i) => (x === '' ? def[i] : +x));
    const bands = readBands(form);
    if (bands.some(([to, p]) => (to !== null && !Number.isFinite(to)) || !Number.isFinite(p))) { say('Fill in every rank and price of the bands.', true); return render(); }
    const wal = x => (x === '' || x == null ? null : Math.round(+x * 1e5));
    return act(async () => { await store.seedSettings(LG.season.id, pots, bands.map(([to, p]) => [to, Math.round(p * 1e5)]), wal(v.wab), wal(v.wcd)); ui.bands = null; }, 'Pots, prices and wallets saved.');
  }
  if (k === 'reduceteams') return act(() => store.setTeamCount(LG.season.id, +v.n), `Planned teams: ${v.n}.`);
  if (k === 'signin') return act(() => store.signIn(v.email.trim()), 'Check your email for the sign-in link. Open it on this device.');
  if (k === 'result') { const f = S.fixtures[+form.dataset.r][+form.dataset.i]; if (v.url.trim() && !R.safeGameUrl(v.url)) return (say('The game link must start with https://lichess.org/', true), render()); return act(() => store.reportResult(f.id, +form.dataset.b, v.outcome, v.url.trim()), 'Result saved.'); }
  if (k === 'cfg' && shapeRefuse(form)) return;
  if (k === 'newseason' && shapeRefuse(form)) return;
  if (k === 'cfg') return act(() => store.updateSeason(S.season.id, { name: v.name.trim(), jokers: +v.jokers, cd_swaps: +v.cd_swaps, subs: +v.subs, late_penalty: +v.late_penalty, ...(v.board_min != null ? { board_min: +v.board_min } : {}), ...(v.time_control ? { time_control: v.time_control } : {}),
    ...(v.team_size != null ? { n_teams: v.n_teams ? +v.n_teams : null, team_size: +v.team_size, league_boards: +v.league_boards, legs: +v.legs } : {}),
    ...(v.playoff_format ? poPatch(v) : {}) }), 'Rules saved.');
  if (k === 'newseason') return act(async () => {
    const s = await store.createSeason({ name: v.name.trim(), slug: v.slug.trim(), jokers: +v.jokers, cd_swaps: +v.cd_swaps, subs: +v.subs, board_min: +v.board_min,
      n_teams: +v.n_teams, team_size: +v.team_size, league_boards: +v.league_boards, legs: +v.legs, time_control: v.time_control || '10+5', board_points: R.defaultLeaguePoints(+v.league_boards),
      playoff_board_points: R.defaultPlayoffPoints(+v.team_size), ...poPatch(v) });
    // A season host is added after the season exists (organizers only, same store method as the Hosts screen).
    const hostEmail = (v.host_email || '').trim();
    let note = '';
    if (hostEmail) { try { await store.addHost(hostEmail, s.id); hosts = await store.listHosts(); } catch (x) { note = ` The season host was not added: ${x.message}`; } }
    ui.newPo = null;
    ui.slug = s.slug; location.hash = `#/${s.slug}/setup`;
    say('Season created.' + (hostEmail && !note ? ' The season host is added.' : '') + (note || ' Open entries or add the roster next.'), !!note);
  });
});

document.addEventListener('click', async e => {
  // A link to the screen already open (the hash may add "?r=..."): no new history entry. It still leaves the register form.
  const ln = e.target.closest('a[href^="#"]');
  if (ln && ln.getAttribute('href') === location.hash.split('?')[0]) { e.preventDefault(); if (ui.reg) { ui.reg = false; render(); } }
  else if (ln && ui.reg) ui.reg = false;
  const el = e.target.closest('button[data-act]');
  if (!el) return;
  const a = el.dataset.act;
  if (a === 'round') { ui.r = +el.dataset.r; ui.mock = !!el.dataset.m; ui.subb = ui.subp = ''; render(); return; }
  if (a === 'vicevol') return act(() => store.volunteerVice(el.dataset.team, !!el.dataset.on), el.dataset.on ? 'You volunteered as vice-captain.' : 'Volunteer flag withdrawn.');
  if (a === 'vicego' || a === 'vicename') {
    const id = a === 'vicego' ? el.dataset.id : el.closest('.vice').querySelector('select').value;
    if (!id) { say('Choose a player first.', true); render(); return; }
    return act(async () => { await store.setVice(el.dataset.team, id); me = await store.me(); }, 'Vice-captain saved.');
  }
  if (a === 'viceclear' || a === 'vicestep') {
    if (!confirmTwice(el, a === 'vicestep' ? 'Tap again to step down' : 'Tap again to clear the vice-captain')) return;
    return act(async () => { await store.setVice(el.dataset.team, null); me = await store.me(); }, a === 'vicestep' ? 'You stepped down as vice-captain.' : 'Vice-captain cleared.');
  }
  if (a === 'psave') return savePending();
  if (a === 'pdiscard') { if (!confirmTwice(el, 'Tap again to discard')) return; clearPend(); say('Changes discarded.'); render(); return; }
  if (a === 'signout') { if (!await leavePend()) return; return act(() => store.signOut(), 'Signed out.'); }
  if (a === 'submit') {
    const key = (S.isMock ? 'm' : '') + ui.t + '|' + ui.r, b = ui.draft[key].map(x => x || null), v = R.validateLineup(S, ui.t, ui.r, b);
    if (!v.ok) { say(v.e[0], true); render(); return; }
    const f = S.fixtures[ui.r][R.fixIdx(S, ui.t, ui.r)];
    return act(() => store.submitLineup(f.id, teamId(ui.t), b), 'Lineup saved.');
  }
  if (a === 'sub') {
    const b = ui.subb === '' ? null : +ui.subb, err = R.checkSubstitution(S, ui.t, ui.r, b, ui.subp);
    if (err) { say(err, true); render(); return; }
    const f = S.fixtures[ui.r][R.fixIdx(S, ui.t, ui.r)];
    const inId = ui.subp;
    ui.subb = ui.subp = '';
    return act(() => store.substitute(f.id, teamId(ui.t), b, inId), 'Substitution made.');
  }
  if (a === 'copy') {
    const txt = `SPL ${S.season.name} table\n` + R.standings(S).map((x, k) => `${k + 1}. ${x.name}: ${R.fmt(x.Pts)} pts (W${x.W} D${x.D} L${x.L}, board pts ${R.fmt(x.BP)})`).join('\n');
    navigator.clipboard?.writeText(txt).then(() => (el.textContent = 'Copied'), () => (el.textContent = 'Copy blocked by this browser'));
    return;
  }
  if (a === 'copymock') {
    const txt = `SPL ${LG.season.name} mock rounds (practice, not in the league table)\n` + R.standings(LG.mock, true).filter(x => x.P || x.live).map((x, k) => `${k + 1}. ${x.name}: ${R.fmt(x.Pts)} pts (W${x.W} D${x.D} L${x.L}, board pts ${R.fmt(x.BP)})`).join('\n');
    navigator.clipboard?.writeText(txt).then(() => (el.textContent = 'Copied'), () => (el.textContent = 'Copy blocked by this browser'));
    return;
  }
  if (a === 'addmock') {
    const m = LG.mock.fixtures.length, round = m + R.MOCK_BASE, order = R.mockPairs(LG.teams.length);
    const rows = order.map((f, i) => ({ season_id: LG.season.id, round, slot: i, home_team: teamId(f.h), away_team: teamId(f.a), colour: i % 2 ? 2 : 1 }));
    return act(async () => { await store.createFixtures(rows, [{ season_id: LG.season.id, round }]); ui.mock = true; ui.r = m; }, `Mock round ${m + 1} added. Set its two playing days and colours below.`);
  }
  if (a === 'delmock') {
    const m = LG.mock.fixtures.length - 1;
    if (!confirmTwice(el, `Tap again: deletes Mock round ${m + 1} with its lineups and results`)) return;
    return act(async () => { await store.deleteRound(LG.season.id, m + R.MOCK_BASE); ui.mock = false; ui.r = -1; }, `Mock round ${m + 1} deleted.`);
  }
  if (a === 'toastx') { $('#toast').hidden = true; return; }
  if (a === 'rcheck' || a === 'import') {
    ui.csv = $('#csv').value; ui.rcDone = false;
    ui.rc = R.parseRoster(ui.csv, { teamSize: S.season.teamSize, nTeams: S.season.nTeams, requireEmail: true });
    if (a === 'rcheck' || ui.rc.error) { render(); showCheck(); return; }
    const c = ui.rc;
    if (ui.busy) return;
    ui.busy = true;
    (async () => {
      try { await store.importRoster(S.season.id, c.rows); ui.csv = ''; ui.rcDone = true; await reload(); say(`Roster imported: ${c.summary.teams} teams, ${c.summary.players} players.`); }
      catch (e) { ui.rc = { ...c, error: e.message || String(e), problems: [e.message || String(e)], server: true }; }
      ui.busy = false; render(); showCheck();
    })();
    return;
  }
  if (a === 'rsetn') return act(async () => { await store.updateSeason(S.season.id, { n_teams: +el.dataset.n }); ui.rc = null; }, `This season now has ${el.dataset.n} teams. Tap Check roster again.`);
  if (a === 'rtemplate') {
    const ex = ['Rook Lift, Aarav, aarav10, A, aarav@example.com, c, @aarav', 'Rook Lift, Neha, neha22, C, neha@example.com, vc, ', 'Rook Lift, Ravi, ravi7, B, ravi@example.com, host, '];
    const a2 = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([ROSTER_HEAD + '\n' + ex.join('\n') + '\n'], { type: 'text/csv' })), download: 'spl-roster-template.csv' });
    a2.click(); URL.revokeObjectURL(a2.href); return;
  }
  if (a === 'copyroster') return act(copyRoster);
  if (a === 'ratings') return act(async () => {
    const ps = S.teams.flatMap(T => T.players).filter(p => S.season.status === 'setup' || !p.rating);
    const got = await fetchLichessRatings(ps.map(p => p.li));
    const n = Object.keys(got.ratings).length ? await store.setRatings(S.season.id, got.ratings) : 0;
    ui.ratingMsg = `${n} ratings stored.${got.missing.length ? ` Not found or no rapid games on Lichess: ${got.missing.join(', ')}.` : ''}${got.prov.length ? ` Provisional (few rapid games): ${got.prov.join(', ')}.` : ''}`;
  }, 'Lichess ratings fetched.');
  if (a === 'genfix' || a === 'regenfix') {
    if (a === 'regenfix' && !confirmTwice(el, 'Tap again: deletes all fixtures and lineups of this season')) return;
    // Shuffle team order so the draw is not alphabetical.
    const order = S.teams.map((_, i) => i).sort(() => Math.random() - 0.5);
    // Leg 2 repeats leg 1 with home and away swapped, so the same colour code gives the other colours.
    const rr = R.roundRobin(S.teams.length, S.season.legs), leg = R.roundsPerLeg(S.teams.length);
    const rows = rr.flatMap((m, r) => m.map((f, i) => ({
      season_id: S.season.id, round: r, slot: i, home_team: teamId(order[f.h]), away_team: teamId(order[f.a]), colour: ((r % leg) + i) % 2 ? 2 : 1 })));
    const rounds = rr.map((_, r) => ({ season_id: S.season.id, round: r }));
    return act(async () => { if (a === 'regenfix') await store.deleteFixtures(S.season.id); await store.createFixtures(rows, rounds); }, 'Fixtures generated. Set the playing days and colours below.');
  }
  if (a === 'start') {
    const cur = seasons.find(x => x.status === 'active');
    if (cur && !confirmTwice(el, `Tap again: completes ${cur.name} and starts this season`)) return;
    return act(async () => { await store.startSeason(LG.season.id); ui.mock = false; ui.r = -1; },
      'The season is in progress. Its mock rounds are closed.' + (cur ? ` ${cur.name} is completed.` : ''));
  }
  if (a === 'complete') {
    if (!confirmTwice(el, 'Tap again to complete the season')) return;
    return act(() => store.updateSeason(S.season.id, { status: 'completed' }), 'The season is completed.');
  }
  if (a === 'closeround' || a === 'openround') {
    const r = +el.dataset.r;
    if (a === 'closeround' && !confirmTwice(el, `Tap again to close ${rl(r)}`)) return;
    const keep = !!S.isMock;
    return act(async () => { await store.updateRound(S.season.id, R.dbRound(S, r), { closed: a === 'closeround' }); ui.r = keep ? r : -1; ui.mock = keep; },
      a === 'closeround' ? `${rl(r)} is completed.` : `${rl(r)} is open again.`);
  }
  if (a === 'export') { exportSeason(); return; }
  if (a === 'joinopen' || a === 'joincancel') { ui.joining = a === 'joinopen'; render(); return; }
  if (a === 'withdraw') {
    if (!confirmTwice(el, `Tap again: withdraw from ${LG.season.name}`)) return;
    return act(() => store.leaveSeason(LG.season.id), 'You withdrew. You can join again while entries are open: you go to the back of the line.');
  }
  if (a === 'auccreate') return act(() => store.auctionCreateTeams(LG.season.id), 'Teams created. Check the seed hash below, then start the auction.');
  if (a === 'aucstart') return aact(() => store.auctionStart(LG.season.id), 'The auction has started.').then(() => { if (ui.view !== 'auction' && !ui.err) location.hash = href('auction'); });
  if (a === 'aucpause') return aact(() => store.auctionPause(LG.season.id, el.dataset.on === '1'), el.dataset.on === '1' ? 'Auction paused.' : 'Auction resumed.');
  if (a === 'aubid') return aact(() => store.auctionBid(LG.season.id, el.dataset.team, +el.dataset.amount));
  if (a === 'aupick') return aact(() => store.auctionPick(LG.season.id, el.dataset.team, el.dataset.id), 'Picked.');
  if (a === 'auctab') {
    ui.atab = el.dataset.tab;
    if (ui.atab === 'log') store.auctionLog(LG.season.id).then(r => { AU.log = r; AU.logV = AU.st?.auction.version; render(); }, e => { say(e.message, true); render(); }); else render();
    return;
  }
  if (a === 'auclogdl') return (async () => {
    try {
      const rows = await store.auctionLog(LG.season.id);
      const x = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([auLogTsv(rows)], { type: 'text/tab-separated-values' })), download: `spl-auction-log-${LG.season.slug}.tsv` });
      x.click(); setTimeout(() => URL.revokeObjectURL(x.href), 1000);
    } catch (e) { say(e.message, true); render(); }
  })();
  if (a === 'auccheck') return (async () => {
    try {
      const x = AU.st.auction, [players, log, teams] = await Promise.all([store.auctionPlayers(LG.season.id), store.auctionLog(LG.season.id), store.auctionTeams(LG.season.id)]);
      AU.check = await R.checkDraw({ seed: x.seed, seedHash: x.seed_hash, players, log, teams });
    } catch (e) { say(e.message, true); }
    render();
  })();
  if (a === 'seedfetch') {
    const ps = SD.table.map(r => ({ person_id: r.person_id, lichess: r.lichess, chesscom: r.chesscom }));
    el.textContent = 'Fetching… (Chess.com is read one player at a time)'; el.disabled = true;
    return act(async () => {
      const got = store.demo ? await store.demoRatings(ps) : await fetchSeedRatings(ps);
      const n = await store.seedSaveRatings(LG.season.id, got.rows);
      ui.seedMsg = `${n} players saved.${got.missing.length ? ` No rating on Lichess or Chess.com: ${got.missing.join(', ')}. Enter an override with a reason.` : ''}`;
    }, 'Ratings fetched.');
  }
  if (a === 'seedfreeze') {
    if (!confirmTwice(el, 'Tap again: freezes the ratings and the offsets')) return;
    return act(() => store.seedFreeze(LG.season.id, true), 'Ratings frozen.');
  }
  if (a === 'seedov' || a === 'seedovx') { ui.seedOv = a === 'seedov' ? el.dataset.id : null; render(); return; }
  if (a === 'seedcap') return act(() => store.seedPickCaptain(LG.season.id, el.dataset.id, el.dataset.pick === '1'), el.dataset.pick === '1' ? 'Captain picked.' : 'Captain removed.');
  if (a === 'capyes' || a === 'capno') return act(() => store.seedAnswerCaptain(LG.season.id, a === 'capyes'), a === 'capyes' ? 'You are a captain.' : 'You declined the captaincy.');
  if (a === 'seedbandadd' || a === 'seedbanddel') {
    const b = readBands(el.closest('form'));
    if (a === 'seedbandadd') { const last = b[b.length - 2]; b.splice(b.length - 1, 0, [(last?.[0] || 0) + 10, b[b.length - 1][1]]); } else if (b.length > 1) b.splice(b.length - 2, 1);
    ui.bands = b.map(([to, p]) => [Number.isFinite(to) ? to : null, Number.isFinite(p) ? p : '']);
    if (ui.bands.length) ui.bands[ui.bands.length - 1][0] = null;
    render(); return;
  }
  if (a === 'seedsuggest') {
    const f = el.closest('form'), purse = Math.round(+f.elements.purse.value * 1e5), sg = R.suggestWallets(SD.table, purse);
    if (!sg) { say('Enter a purse and rate the players first.', true); render(); return; }
    f.elements.wab.value = +(sg.wallet_ab / 1e5).toFixed(2); f.elements.wcd.value = +(sg.wallet_cd / 1e5).toFixed(2);
    return;
  }
  if (a === 'entopen') return act(() => store.setEntries(LG.season.id, true), 'Entries are open.');
  if (a === 'entclose') {
    if (!confirmTwice(el, 'Tap again: closing fixes the team count and the players')) return;
    return act(() => store.setEntries(LG.season.id, false), 'Entries are closed. Pending entrants now wait.');
  }
  if (a === 'entapprove') return act(() => store.setTeamCount(LG.season.id, (LG.season.nTeams ?? 0) + 1), `Team ${(LG.season.nTeams ?? 0) + 1} is approved.`);
  if (a === 'entdecline') return act(() => store.declineTeam(LG.season.id), 'The extra team is declined. Those entrants wait.');
  if (a === 'entexport') return act(downloadEntries);
  if (a === 'register' || a === 'register-cancel') { ui.reg = a === 'register'; render(); return; }
  if (a === 'rmhost') {
    if (!confirmTwice(el, `Tap again to remove ${el.dataset.email} as host`)) return;
    return act(async () => { await store.removeHost(el.dataset.email, el.dataset.season); hosts = await store.listHosts(); }, 'Host removed.');
  }
  if (a === 'rulesedit' || a === 'rulescancel') { ui.editRules = a === 'rulesedit'; ui.rulesDraft = null; render(); return; }
  if (a === 'rulesreset') {
    if (!confirmTwice(el, 'Tap again: replaces your text with the standard rules')) return;
    return act(async () => { await store.updateSeason(S.season.id, { rules: null }); ui.editRules = false; ui.rulesDraft = null; }, 'The standard rules are back.');
  }
  if (a === 'rulesclear') {
    if (!confirmTwice(el, 'Tap again to empty the editor')) return;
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
  if (a === 'jump') { document.getElementById(el.dataset.id)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); return; }
  if (a === 'postage') { ui.pr = +el.dataset.r; render(); return; }
  if (a === 'poadd') {
    const d = el.dataset;
    return act(async () => { await store.addPlayoffMatch(LG.season.id, +d.stage, +d.slot, LG.teams[+d.h].id, LG.teams[+d.a].id); ui.pr = +d.stage; },
      'Playoff match created. Set its two playing days and colour code below.');
  }
  if (a === 'poclose' || a === 'poopen') {
    const r = +el.dataset.r;
    if (a === 'poclose' && !confirmTwice(el, 'Tap again to close this playoff stage')) return;
    return act(() => store.updateRound(LG.season.id, R.PLAYOFF_BASE + r, { closed: a === 'poclose' }), a === 'poclose' ? 'Playoff stage closed.' : 'Playoff stage open again.');
  }
  if (a === 'posubmit') {
    const d = el.dataset, t = +d.t, b = ui.draft[d.k].map(x => x || null), v = R.validateLineup(S, t, +d.r, b);
    if (!v.ok) { say(v.e[0], true); render(); return; }
    return act(() => store.submitLineup(S.fixtures[+d.r][+d.i].id, teamId(t), b), 'Playoff lineup saved.');
  }
  if (a === 'dswap') {
    const d = el.dataset, x = ui.dsa, y = ui.dsb;
    if (x === '' || y === '' || x == null || y == null || x === y) { say('Pick two different boards.', true); render(); return; }
    if (!confirmTwice(el, `Tap again: swaps boards ${+x + 1} and ${+y + 1}`)) return;
    ui.dsa = ui.dsb = '';
    return act(() => store.destinySwap(S.fixtures[+d.r][+d.i].id, teamId(+d.t), +x, +y), 'Destiny Swap made.');
  }
  if (a === 'forfeit') {
    const side = el.dataset.side;
    if (side && side !== 'none' && !confirmTwice(el, 'Tap again to confirm the forfeit')) return;
    if (side === 'none' && !confirmTwice(el, 'Tap again: the match is scored from its results')) return;
    return act(() => store.updateFixture(el.dataset.id, { forfeit: side || null }), side === 'none' ? 'Forfeit undone. The match is scored from its results.' : side ? 'Forfeit confirmed.' : 'Forfeit restored.');
  }
  if (a === 'waive') return act(() => store.setLate(el.dataset.f, teamId(+el.dataset.t), false), 'Late penalty waived.');
  if (a === 'delseason') {
    if (!confirmTwice(el, 'Tap again to delete this season')) return;
    return act(async () => { await store.deleteSeason(S.season.id); ui.slug = ''; location.hash = '#/'; }, 'Season deleted.');
  }
  if (a === 'demoreset') { if (!await leavePend()) return; store.reset(); boot(); }
});

// One confirmation for every destructive action: a modal <dialog> (focus stays inside, Esc cancels).
// confirmTwice opens it, and on Confirm clicks the same button again with data-armed set; that second pass returns true.
function askConfirm(text) {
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
function confirmTwice(el, text) {
  if (el.dataset.armed) { delete el.dataset.armed; return true; }
  const q = selOf(el), label = el.textContent, t = text.replace(/^Tap again:?\s*/, ''), ask = /^to /.test(t) ? `Do you want ${t}?` : t.charAt(0).toUpperCase() + t.slice(1) + '.';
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

function parseHash() {
  const [, slug = '', rest = 'home'] = location.hash.split('/'), [raw, q = ''] = rest.split('?');
  // My games and Captain became My team games (13 Dec 2026): old links still work.
  const view = raw === 'player' || raw === 'captain' ? 'team' : raw;
  return { slug: decodeURIComponent(slug), view: VIEWS[view] ? view : 'home', sel: R.parseSel(q) };
}

async function route() {
  // A second Back while the discard dialog is open would stack a second dialog. One question at a time.
  if (document.querySelector('dialog[open]')) return;
  const h = parseHash(), changed = h.slug && h.slug !== ui.slug;
  // Another season: its controls differ, so unsaved changes of this season are saved or dropped first.
  if (changed && !await leavePend()) { history.replaceState(null, '', `#/${encodeURIComponent(ui.slug)}/${ui.view}`); return; }
  const newView = h.view !== ui.view;
  ui.view = h.view;
  ui.reg = false;   // Any tab closes the register form. A signed-in person without a player record still sees it (render).
  if (h.view !== 'rules') { ui.editRules = false; ui.rulesDraft = null; }
  if (h.slug) ui.slug = h.slug;
  if (changed) { try { await reload(); } catch (e) { say(e.message, true); } }
  // Before auctionLoad: it fetches the log only when the Log tab is the open tab.
  if (h.sel.tab) ui.atab = h.sel.tab;
  if (newView && ui.view === 'auction' && LG) { try { await auctionLoad(); } catch (e) { say(e.message, true); } }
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
  render();
  // A new tab starts at its top, below the sticky tab bar. Bring the selected tab into view in the bar.
  if (newView) { window.scrollTo(0, Math.min(scrollY, $('#top').offsetHeight)); $('#nav a.on')?.scrollIntoView({ block: 'nearest', inline: 'center' }); }
}

async function boot() {
  try {
    me = await store.me();
    await finishRegistration();
    hosts = me?.allSeasons || me?.hostSeasons?.length ? await store.listHosts().catch(() => []) : [];
    ui.slug = parseHash().slug || ui.slug;
    await reload();
  } catch (e) { say(e.message, true); }
  route();
}

(async () => {
  try {
    store = SUPABASE_URL && SUPABASE_ANON_KEY ? await supabaseStore(SUPABASE_URL, SUPABASE_ANON_KEY) : demoStore();
  } catch (e) {
    $('#app').innerHTML = `<p class="msg err">Could not connect: ${esc(e.message)}</p>`;
    return;
  }
  if (store.demo) $('#foot').innerHTML = `Demo mode: sample data in this browser only. Add the Supabase keys in js/config.js to use the shared league database. <button class="ghost sm" data-act="demoreset">Reset demo data</button>`;
  store.onAuth(boot);
  addEventListener('hashchange', route);
  // Refresh after 30 s away, but never while a host is editing the rules (it would move the cursor) or has unsaved changes.
  // Unsaved changes also block the refresh, so the saved values under them stay the ones on screen.
  addEventListener('beforeunload', e => { if (pendN()) { e.preventDefault(); e.returnValue = ''; } });
  addEventListener('focus', () => { if (S && !ui.editRules && !pendN() && Date.now() - loadedAt > 30000) reload().then(render).catch(() => {}); });
  boot();
})();
