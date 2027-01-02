// Module auction (see .claude/MODULES.md). Split out of js/app.js on 2026-12-15 (issue #29).
import * as R from '../rules.js';
import { store, me, LG, S, hosts, SD, AU, noAuction, setAU } from './state.js';
import { $, esc, ui, pick, say, teamColorIdx } from './core.js';
import { act, reload, href, until, pill, rulesHtml, render, askConfirm } from './ui-shell.js';
import { lakh, seedLocked, potPill } from './entries-seeding.js';
import { statsCard, statsName, statsPicked } from './player-stats.js';

// Auction rules for players (user decisions 13 Dec 2026). A player reads them, with the season rules, before he joins.
export const AUCTION = [
  'One lot is one player. Captains are not lots.',
  'Each team has two wallets: one for pots A/B and one for pots C/D. The hosts set both wallets.',
  'A captain costs his base price × the market multiplier of his group, rounded to a bid step. Multiplier = teams × group wallet ÷ the base-price total of every player in the group. The charge is capped so the team can still fill its open slots, and is never below his base price. It comes out of the wallet of his group.',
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
  'A host opens each lot with Next player. The clock starts when the player comes up.',
  'A host can pause the auction and undo the last sale before the next lot. The app logs the reason.',
  'Every bid is in a public log.',
  'A note on going unsold: SPL is a team event. Captains build balanced squads within two wallets, so a strong player can go without a bid in the early rounds. It says nothing about the player. Every player who is in the auction joins a team by the end, in Round 2 or the pick round.',
];
export const auctionMd = () => '## Auction\n' + AUCTION.map(x => '- ' + x).join('\n');
export const auctionHtml = () => rulesHtml(auctionMd());
// Poll every AUCTION_POLL_ACTIVE_MS for hosts and for captains of a team in this auction; every AUCTION_POLL_OTHER_MS for everyone else
// (signed out or a plain player; Realtime also triggers a poll). Each own action polls once at once. auction_state is heavy on the free plan.
export const AUCTION_POLL_ACTIVE_MS = 2000;
export const AUCTION_POLL_OTHER_MS = 5000;
export const AUCTION_CLOCK_MS = 250;
export const AUT = { sid: null, poll: null, clock: null, unsub: null, busy: false, last: 0 };
export const AU_TABS = [['lot', 'Lot'], ['teams', 'Teams'], ['pots', 'Pots'], ['log', 'Log']];
export const AU_HOW = { captain: 'captain', bid: 'bid', auto: 'auto-sale', pick: 'pick', timeout: 'pick (time out)' };
export const srvNow = () => Date.now() + AU.offset;
export const auStatus = () => AU.st?.auction.status || null;
export const auOpen = () => ['ready', 'live', 'paused'].includes(auStatus());
export const auTeam = id => AU.st?.teams.find(t => t.team_id === id);
export const auName = id => auTeam(id)?.name || '?';
export const auMine = () => (me && AU.st ? AU.st.teams.filter(t => me.captainOf.includes(t.team_id)) : []);
export const auActive = () => !!me && (!!me.isAdmin || auMine().length > 0);
export const auPhase = a => (a.status === 'done' ? 'Auction complete' : a.phase === 'r1' ? 'Round 1' : a.phase === 'r2' ? 'Round 2' : 'Pick round');
export const auPill = s => ({ ready: pill('warn', 'Ready'), live: pill('ok', 'Live'), paused: pill('warn', 'Paused'), done: pill('', 'Done') }[s] || '');
export const istSec = t => new Date(new Date(t).getTime() + 5.5 * 3600e3).toISOString().slice(0, 19).replace('T', ' ');
// A select keeps the focus after a choice, so it counts as typing only while its list is open (an old browser cannot tell: then it always counts).
const listOpen = el => { try { return el.matches(':open'); } catch { return true; } };
export const auTyping = () => { const el = document.activeElement; return !!el && !!el.closest?.('#app') && (/^(INPUT|TEXTAREA)$/.test(el.tagName) || (el.tagName === 'SELECT' && listOpen(el))); };

// Screen readers (#12): one hidden status region, written when lot, price, leader, result or status changes, never on a clock tick.
export function auSpeak(prev, a) {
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

// An error that a retry cannot fix: the function is missing, no permission, or the store says unavailable.
export const auPermanent = e => !!e && (e.unavailable === true || ['PGRST202', '42883', '42501'].includes(e.code) || [401, 403].includes(e.status));

// Loads the state. Returns true when it changed. A store without the auction (migration 017 missing) gives no auction.
// Only the newest load of the loaded season counts: a late reply is dropped.
let auLoadNo = 0;
export async function auctionLoad() {
  if (!store.auctionState || !LG) return false;
  const sid = LG.season.id;
  if (AU.sid !== sid) setAU({ ...noAuction(), sid });
  const au = AU, no = ++auLoadNo, late = () => au !== AU || no !== auLoadNo;
  let st = null;
  try { st = await store.auctionState(sid); if (late()) return false; AU.fail = false; AU.perm = null; AU.okAt = Date.now(); }
  catch (e) { if (late()) return false; AU.fail = true; if (AU.st) throw e; AU.perm = auPermanent(e) ? e.message || String(e) : null; }
  const sig = AU.fail ? 'fail' + (AU.perm || '') : JSON.stringify(st, (k, v) => (k === 'now' ? undefined : v)), changed = sig !== AU.sig;
  const prevA = AU.st?.auction;
  if (st?.auction.status !== 'done') AU.settle = false; else if (prevA && prevA.status !== 'done') AU.settle = true;
  if (!st || st.auction.seed_hash !== prevA?.seed_hash) { AU.check = null; AU.log = []; AU.logV = -1; }
  AU.sig = sig; AU.st = st;
  auSpeak(prevA, st?.auction);
  if (st) AU.offset = Date.parse(st.now) - Date.now();
  if (st && ui.atab === 'log' && AU.logV !== st.auction.version) { const log = await store.auctionLog(sid); if (!late()) { AU.log = log; AU.logV = st.auction.version; } }
  return changed;
}

// After a load: when the auction ended, the teams changed, so load the season again. AU.settle stays set until that works.
export async function auctionSettled() { if (AU.settle) { await reload(); AU.settle = false; AU.drawn = null; } }

// One own action (bid, pick, pause, undo, start): run it, then poll once at once.
export async function aact(fn, okMsg) {
  if (ui.busy) return;
  ui.busy = true;
  try { await fn(); if (okMsg) say(okMsg); await auctionLoad(); await auctionSettled(); }
  catch (e) { say(e.message || String(e), true); try { await auctionLoad(); } catch { /* keep the old screen */ } }
  ui.busy = false;
  render();
}

export async function auctionPoll() {
  if (AUT.busy || !AUT.sid || ui.busy) return;
  AUT.busy = true; AUT.last = Date.now();
  try {
    await auctionLoad();
    await auctionSettled();
  } catch { /* offline for a moment: the next poll tries again */ }
  // Compare with what the screen shows, not with the last poll: a change that came while someone typed is drawn later.
  if (AU.perm) auctionStop();
  else if (AUT.sid && AU.drawn !== AU.sig && !auTyping()) { render(); AU.drawn = AU.sig; }
  else if (AUT.sid && AU.drawn !== AU.sig) auLiveSync();
  auOffSync();
  AUT.busy = false;
}

// Offline banner (#13). Updated in place, not by a render, so it also shows while someone types a bid.
export const auOffText = () => `<b>Offline, retrying.</b> The price and clock below may be old. Last updated ${new Date(AU.okAt).toLocaleTimeString()}.`;
export function auOffSync() {
  const el = $('#au-off');
  if (!el || el.hidden === !AU.fail) return;
  el.innerHTML = AU.fail ? auOffText() : '';
  el.hidden = !AU.fail;
}

export function auctionStop() {
  clearTimeout(AUT.poll); clearInterval(AUT.clock);
  try { AUT.unsub?.(); } catch { /* ignore */ }
  Object.assign(AUT, { sid: null, poll: null, clock: null, unsub: null, busy: false });
}

// Timers and subscription run only while the Auction view is open and the auction is ready, live or paused,
// or while something still has to load (the first state, or the teams after the end).
export function auctionRun() {
  const want = ui.view === 'auction' && LG && (auOpen() || AU.settle || (AU.fail && !AU.st && !AU.perm)) ? LG.season.id : null;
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
export function clockTick() {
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

export const cd = t => `<span class="cd" data-cd="${Date.parse(t)}">…</span>`;

export function auHost() {
  if (!me?.isAdmin) return '';
  const a = AU.st.auction, canUndo = ['live', 'paused'].includes(a.status) && a.phase !== 'pick' && a.lot_state === 'closed' && a.lot_result === 'sold';
  const btns = (auCanNext(a) ? `<button class="nextb" data-act="aucnext" data-lot="${a.lot_no}">Next player</button>` : '')
    + (a.status === 'ready' ? '<button data-act="aucstart">Start auction</button>' : a.status === 'live' ? '<button class="ghost" data-act="aucpause" data-on="1">Pause</button>'
      : a.status === 'paused' ? '<button data-act="aucpause" data-on="0">Resume</button>' : '');
  if (!btns && !canUndo) return '';
  return `<div class="card"><div class="k">Host controls</div><div class="row">${btns}</div>
    ${auCanNext(a) ? `<p class="note">${a.lot_no ? 'The result stays on screen until you select Next player.' : 'The auction is live.'} The next player comes up with a 15 s clock.</p>` : ''}
    ${canUndo ? `<form class="cfg" data-form="aucundo"><label class="fld">Undo the last sale: reason (public, at least 5 characters)<input name="reason" required minlength="5" maxlength="200" autocomplete="off" value="${esc(ui.undoReason || '')}"></label>
      <div class="row"><button class="ghost danger">Undo last sale</button></div><p class="note">Undo before you select Next player. The same player comes up again at his base price.</p></form>` : ''}</div>`;
}

export function auDone() {
  const a = AU.st.auction;
  if (a.status !== 'done') return '';
  const c = AU.check;
  const canReset = !!me?.isAdmin && LG.season.status === 'setup' && !LG.fixtures.length && !LG.mock.fixtures.length;
  return `<div class="card"><h3>Auction complete</h3><p class="sub">The seed is revealed. Anyone can recompute every lot from it.</p><div class="row"><button data-act="auccheck">Check draw</button></div>
    ${c ? `<div class="notice ${c.ok ? 'ok' : 'bad'}"><b>${c.ok ? 'Draw check OK' : `Draw check failed: ${c.bad} line${c.bad === 1 ? '' : 's'}`}</b><div class="chkbox"><ul>${c.lines.map(l => `<li>${esc(l)}</li>`).join('')}</ul></div></div>` : ''}
    ${canReset ? `<form class="cfg" data-form="aucreset"><label class="fld">Delete this auction and start fresh (for example after a mock auction): reason (public, at least 5 characters)<input name="reason" required minlength="5" maxlength="200" autocomplete="off"></label><div class="row"><button class="ghost danger">Delete auction and reset</button></div></form>` : ''}</div>`;
}

// A host can open the next lot: live, not the pick round, and no lot open (migration 031).
export const auCanNext = a => a.status === 'live' && a.phase !== 'pick' && a.lot_state !== 'bidding';
const auWaitNext = a => (a.status !== 'live' ? '' : me?.isAdmin ? '<p class="sub">Select Next player above to open the next lot.</p>' : '<p class="sub">Waiting for the host to open the next lot.</p>');

// The result of a closed lot. It stays until a host opens the next lot.
export function auResult(a, lot) {
  const who = a.lot_result === 'sold' ? auTeam(a.lot_leader) : AU.st.teams.find(t => t.players.some(p => p.person_id === lot.person_id));
  const txt = a.lot_result === 'sold' ? `Sold to ${who?.name || '?'} for ${lakh(a.lot_price)}`
    : a.lot_result === 'auto' ? `Auto-sale to ${who?.name || '?'} at ${lakh(lot.base)}: only this team can take him`
      : a.phase === 'r1' ? 'Round 2: no bid. He comes up again at his base price.' : 'No bid. He goes to the pick round.';
  return `<div class="result${a.lot_result === 'nobid' ? ' r2' : ''}">${esc(txt)}</div>${auWaitNext(a)}`;
}

// The team the signed-in person bids or picks for: own team(s); a host can use any team.
export function auChoice() {
  const list = me?.isAdmin ? AU.st.teams : auMine();
  const sel = list.find(t => t.team_id === ui.abid) || list[0] || null;
  const pickSel = list.length > 1 ? `<label class="fld">For team<select data-act="aubidteam">${list.map(t => `<option value="${esc(t.team_id)}"${t === sel ? ' selected' : ''}>${esc(t.name)}</option>`).join('')}</select></label>` : '';
  return { list, sel, pickSel, host: !!me?.isAdmin };
}

// What a team still needs to complete its squad: open slots per group and the pots it has none of yet.
export function auNeeds(t) {
  const half = Math.max(1, Math.floor((LG.season.teamSize || 6) / 2)), c = t.cnt || [0, 0, 0, 0];
  const part = (g, x, y) => {
    const open = half - c[x] - c[y], miss = [c[x] ? '' : 'ABCD'[x], c[y] ? '' : 'ABCD'[y]].filter(Boolean);
    return open <= 0 ? `${g} full` : `${g} <b>${open}</b>${miss.length ? ` (needs ${miss.join(', ')})` : ''}`;
  };
  return `${part('A/B', 0, 1)} · ${part('C/D', 2, 3)}`;
}

// Why a team cannot take the player on the block, in words a captain can act on.
export function auBlocker(t, lot) {
  const half = Math.max(1, Math.floor((LG.season.teamSize || 6) / 2)), c = t.cnt || [0, 0, 0, 0], p = 'ABCD'.indexOf(lot.pot);
  const x = p < 2 ? 0 : 2, oth = p === x ? x + 1 : x, g = p < 2 ? 'A/B' : 'C/D', open = half - c[x] - c[x + 1];
  if (open < 1) return `${t.name}: ${g} is full.`;
  if (open === 1 && !c[oth]) return `${t.name}: the last ${g} slot must go to a pot ${'ABCD'[oth]} player.`;
  if (c[p]) return `Pot ${lot.pot}: the players left are needed by teams with no pot ${lot.pot} player yet.`;
  return `${t.name} cannot keep enough money for its open slots after this player.`;
}

// The next bid and the reason a team cannot take it ('' when it can).
function auBidWhy(a, lot, sel) {
  const next = lot.next_bid;
  return a.status !== 'live' ? 'The auction is paused.' : a.lot_state !== 'bidding' ? 'This lot is closed.' : a.lot_leader === sel.team_id ? `${sel.name} leads.`
    : sel.max_bid == null ? auBlocker(sel, lot) : next > sel.max_bid ? `The next price ${lakh(next)} is above the max bid ${lakh(sel.max_bid)}.` : '';
}

export function auBidBox(a, lot) {
  const { list, sel, pickSel, host } = auChoice();
  if (!list.length) return `<p class="note">${me ? 'You are not a captain in this auction. You can watch.' : 'Read only. Captains sign in to bid.'}</p>`;
  const next = lot.next_bid, why = auBidWhy(a, lot, sel);
  return `${pickSel}${host ? '<p class="notice warn">You are a host. You bid on behalf of the team. The log shows your name.</p>' : ''}
    <button class="bidb" data-act="aubid" data-team="${esc(sel.team_id)}" data-amount="${next}"${why ? ' disabled' : ''}>Bid ${lakh(next)}</button>${why ? `<p class="note">${esc(why)}</p>` : ''}
    <div class="aume"><p><b>${esc(sel.name)}</b> · max bid <b class="mx">${sel.max_bid == null ? 'none' : lakh(sel.max_bid)}</b></p>
    <p class="sub">Open slots: ${auNeeds(sel)}</p>
    <p class="sub">Left A/B ${lakh(sel.wallet_ab)} · C/D ${lakh(sel.wallet_cd)} · kept back A/B ${sel.reserve_ab == null ? '–' : lakh(sel.reserve_ab)} · C/D ${sel.reserve_cd == null ? '–' : lakh(sel.reserve_cd)}</p></div>`;
}

// While someone types, the page is not redrawn. The price, the leader and the bid button still change in place,
// so the focused field keeps its value, caret and focus. The full redraw comes after the typing ends.
export function auLiveSync() {
  const a = AU.st?.auction, lot = AU.st?.lot, root = $('#app');
  if (!a || !lot || !root || a.status === 'done' || a.phase === 'pick' || a.lot_state !== 'bidding') return;
  const price = root.querySelector('.st-price'), lead = root.querySelector('.st-lead');
  if (price) price.textContent = `Price ${a.lot_price == null ? '–' : lakh(a.lot_price)}`;
  if (lead) lead.textContent = `Leads ${a.lot_leader ? auName(a.lot_leader) : '–'}`;
  const btn = root.querySelector('.bidb'), { sel } = auChoice();
  if (!btn || !sel) return;
  const why = auBidWhy(a, lot, sel);
  btn.textContent = `Bid ${lakh(lot.next_bid)}`; btn.dataset.amount = lot.next_bid; btn.dataset.team = sel.team_id; btn.disabled = !!why;
  let note = btn.nextElementSibling;
  if (note && !note.classList.contains('note')) note = null;
  if (why && !note) { note = document.createElement('p'); note.className = 'note'; btn.after(note); }
  if (note) { if (why) note.textContent = why; else note.remove(); }
}

export const auSTier = p => p?.pot === 'A' && (
  (LG?.season?.sTierCount > 0 && p?.rank != null && Number(p.rank) <= Number(LG.season.sTierCount))
  || !!SD.table.find(x => x.person_id === p.person_id)?.s_tier
);

export function auPickBox(a) {
  const st = AU.st, tid = a.pick_order?.[a.pick_turn - 1], team = auTeam(tid);
  const order = (a.pick_order || []).map(id => (id === tid ? `<b>${esc(auName(id))}</b>` : esc(auName(id)))).join(', ');
  if (!team) {
    const stuck = a.status === 'paused' && st.unsold.length > 0;
    let rec = '';
    if (stuck && me?.isAdmin) {
      const half = Math.max(1, Math.floor((LG.season.teamSize || 6) / 2));
      const cnt = st.teams.map(t => t.cnt || [0, 0, 0, 0]);
      const leftByPot = [0, 1, 2, 3].map(i => st.unsold.filter(u => u.pot === 'ABCD'[i]).length);
      const pairs = st.unsold.flatMap(u => {
        const pi = 'ABCD'.indexOf(u.pot);
        return st.teams.filter((t, k) => R.auctionCanTakeShape(cnt, k, pi, half, leftByPot[pi])).map(t => ({
          u, t, pay: Math.min(u.base, pi < 2 ? t.wallet_ab : t.wallet_cd),
        }));
      });
      rec = pairs.length
        ? `<div class="notice warn"><b>Host recovery</b><p class="sub">Assign an unsold player to a team with a legal slot at min(base price, remaining wallet). This is logged publicly and resumes the pick round.</p>
          <form class="cfg" data-form="aucresolve">
            <label class="fld">Assignment<select name="pair">${pairs.map(x => `<option value="${esc(x.t.team_id)}|${esc(x.u.person_id)}">${esc(x.u.name)} (Pot ${esc(x.u.pot)}, base ${lakh(x.u.base)}) → ${esc(x.t.name)} for ${lakh(x.pay)}</option>`).join('')}</select></label>
            <label class="fld">Reason (public, at least 5 characters)<input name="reason" required minlength="5" maxlength="200" autocomplete="off"></label>
            <div class="row"><button class="danger">Assign player (recovery)</button></div>
          </form></div>`
        : '<p class="notice bad">No team has a shape-legal slot for the remaining players. Reset the auction from Setup.</p>';
    }
    return `<div class="card"><div class="k">Pick round</div><p class="sub">No team can pick now.${a.status === 'paused' ? ' The auction is paused. A host checks the pots and the wallets.' : ''}</p>${rec}<p class="note">Order: ${order}</p></div>`;
  }
  const legal = st.unsold.filter(u => (u.takers || []).includes(team.idx));
  const can = a.status === 'live' && !!me && (me.isAdmin || me.captainOf.includes(tid));
  return `<div class="card"><div class="k">Pick round · pick ${a.pick_no}</div><div class="big">${esc(team.name)} picks</div>
    <div class="clock" data-cd="${Date.parse(a.pick_ends_at)}">…</div>
    <p class="sub">The team picks one player at his base price. When the 60 seconds end, the app picks the cheapest legal player. Order: ${order}. ${st.unsold.length} players are left.</p>
    ${can && me.isAdmin && !me.captainOf.includes(tid) ? '<p class="notice warn">You are a host. You pick on behalf of the team. The log shows your name.</p>' : ''}
    <div class="scroll"><table class="tg"><thead><tr>${can ? '<th></th>' : ''}<th>Player</th><th>Pot</th><th>Rank</th><th>Rating</th><th>Base</th></tr></thead><tbody>${legal.map(u =>
      `<tr>${can ? `<td><button class="sm" data-act="aupick" data-team="${esc(tid)}" data-id="${esc(u.person_id)}">Pick</button></td>` : ''}<td>${esc(u.name)}</td><td>${potPill(u, auSTier(u))}</td><td>${u.rank}</td><td>${u.rating ?? '–'}</td><td>${lakh(u.base)}</td></tr>`).join('')}</tbody></table></div>
    ${legal.length ? '' : '<p class="note">This team has no legal pick.</p>'}</div>`;
}

export function auLot() {
  const st = AU.st, a = st.auction, lot = st.lot;
  if (a.status === 'ready') return `<div class="card"><p class="sub">The auction has not started. ${me?.isAdmin ? 'Select Start auction above.' : 'A host starts it. This page updates by itself.'}</p></div>`;
  if (a.status === 'done') return '<div class="card"><p class="sub">The auction is complete. Teams shows the squads. Log shows every step.</p></div>';
  if (a.phase === 'pick') return auPickBox(a);
  if (!lot) return `<div class="card">${auWaitNext(a) || '<p class="sub">The auction is paused.</p>'}</div>`;
  const closed = a.lot_state === 'closed';
  return `<div class="card lotc"><div class="lothd p${esc(lot.pot)}"><div><div class="k">Lot ${a.lot_no} · ${auPhase(a)}</div><div class="big">${esc(lot.name)}</div></div>
      ${closed ? '' : `<div class="clock" data-cd="${Date.parse(a.lot_ends_at)}">…</div>`}</div>
    <div class="row">${potPill(lot, auSTier(lot))}<span class="sub">Rank ${lot.rank} · Rating ${lot.rating ?? '–'}${lot.lichess ? ` · ${esc(lot.lichess)}` : ''}</span></div>
    <div class="stats lots"><span>Base ${lakh(lot.base)}</span><span class="st-price">Price ${a.lot_price == null ? '–' : lakh(a.lot_price)}</span><span class="st-lead">Leads ${a.lot_leader ? esc(auName(a.lot_leader)) : '–'}</span></div>
    ${closed ? auResult(a, lot) : auBidBox(a, lot)}
    ${st.bids.length ? `<h4>Bids</h4><div class="scroll"><table class="tg"><tbody>${st.bids.slice(0, 6).map(b => `<tr><td>${esc(auName(b.team_id))}</td><td>${lakh(b.amount)}</td><td class="sub">${esc(b.by)}</td></tr>`).join('')}</tbody></table></div>` : ''}</div>${statsCard(lot.person_id, lot.name)}`;
}

// Team board: one card per team, as in the organizers' sheet. Slots fill as players are sold; everyone sees it.
export function auBoard() {
  const st = AU.st, a = st.auction, mine = new Set(auMine().map(t => t.team_id));
  const half = Math.max(1, Math.floor((LG.season.teamSize || 6) / 2));
  const fresh = a.phase !== 'pick' && a.lot_state === 'closed' && ['sold', 'auto'].includes(a.lot_result) ? a.lot_person : null;
  const lead = a.phase !== 'pick' && a.lot_state === 'bidding' ? a.lot_leader : null;
  const purse = (LG.season.walletAb ?? 0) + (LG.season.walletCd ?? 0);
  const row = (n, p) => `<li class="p${esc(p.pot)}${p.person_id === fresh ? ' new' : ''}"><span class="n">${esc(p.pot)}</span><span class="nm" title="${esc(p.name)}">${statsName(p.person_id, p.name)}${auSTier(p) ? ' <span class="pill stier" title="S tier">S</span>' : ''}</span>`
    + `<span class="pr">${p.how === 'captain' ? 'Captain' : lakh(p.price)}</span></li>`;
  const open = (n, g) => `<li class="open"><span class="n">–</span><span class="nm">Open ${g}</span><span class="pr"></span></li>`;
  const teamIds = st.teams.map(x => x.team_id);
  const card = t => {
    const grp = g => t.players.filter(p => (g === 1 ? 'AB' : 'CD').includes(p.pot)).sort((x, y) => x.pot.localeCompare(y.pot));
    const ab = grp(1), cd = grp(2);
    let n = 0;
    const lines = [...ab.map(p => row(++n, p)), ...Array.from({ length: Math.max(0, half - ab.length) }, () => open(++n, 'A/B')),
      ...cd.map(p => row(++n, p)), ...Array.from({ length: Math.max(0, half - cd.length) }, () => open(++n, 'C/D'))];
    const spent = purse ? purse - t.wallet_ab - t.wallet_cd : t.players.reduce((s, p) => s + (+p.price || 0), 0);   // includes the captain charge
    return `<div class="tc tc-${teamColorIdx(t.team_id, teamIds)}${mine.has(t.team_id) ? ' mine' : ''}${t.team_id === lead ? ' lead' : ''}"><div class="th"><b>${esc(t.name)}</b><small>${t.team_id === lead ? 'Leading · ' : ''}${t.players.length}/${half * 2}</small></div>
      <ol>${lines.join('')}</ol><div class="tf"><span>Spent <b>${lakh(spent)}</b></span><span>Left A/B <b>${lakh(t.wallet_ab)}</b> · C/D <b>${lakh(t.wallet_cd)}</b></span></div></div>`;
  };
  return `<div class="aublg"><span class="pa">Pot A</span><span class="pb">Pot B</span><span class="pc">Pot C</span><span class="pd">Pot D</span></div>
    <div class="aub">${st.teams.map(card).join('')}</div>`;
}

// Lot tab: one short row per team (tap to see its players), so the bid box stays the focus on a phone.
export function auBoardCompact() {
  const st = AU.st, a = st.auction, mine = new Set(auMine().map(t => t.team_id));
  const half = Math.max(1, Math.floor((LG.season.teamSize || 6) / 2)), lead = a.phase !== 'pick' && a.lot_state === 'bidding' ? a.lot_leader : null;
  return `<div class="aubc">${st.teams.map(t => `<details data-k="aubc-${esc(t.team_id)}"${ui.open['aubc-' + t.team_id] ? ' open' : ''} class="${mine.has(t.team_id) ? 'mine' : ''}${t.team_id === lead ? ' lead' : ''}">
    <summary><b>${esc(t.name)}</b><span class="cnt">${t.players.length}/${half * 2}</span>${t.team_id === lead ? '<span class="pill ok">Leads</span>' : ''}<span class="lft">A/B ${lakh(t.wallet_ab)} · C/D ${lakh(t.wallet_cd)}</span></summary>
    <ul>${t.players.map(p => `<li class="p${esc(p.pot)}"><span class="n">${esc(p.pot)}</span><span class="nm">${esc(p.name)}</span><span class="pr">${p.how === 'captain' ? 'Captain' : lakh(p.price)}</span></li>`).join('')}</ul></details>`).join('')}</div>`;
}

export function auTeams() {
  const st = AU.st, a = st.auction, bidding = a.lot_state === 'bidding' && a.phase !== 'pick' && a.status !== 'done';
  const mine = new Set(auMine().map(t => t.team_id));
  return `${statsPicked()}${auBoard()}<h4>Wallets and limits</h4><div class="scroll"><table class="tg auwal"><thead><tr><th>Team</th><th>A·B·C·D</th><th>Wallet A/B</th><th>Wallet C/D</th><th>Reserve A/B</th><th>Reserve C/D</th><th>Max bid now</th><th>Avg rating</th></tr></thead><tbody>${st.teams.map(t =>
    `<tr${mine.has(t.team_id) ? ' class="mine"' : ''}><td>${esc(t.name)}</td><td>${t.cnt.join('·')}</td><td>${lakh(t.wallet_ab)}</td><td>${lakh(t.wallet_cd)}</td><td>${t.reserve_ab == null ? 'none' : lakh(t.reserve_ab)}</td><td>${t.reserve_cd == null ? 'none' : lakh(t.reserve_cd)}</td>
    <td>${bidding ? (t.max_bid == null ? 'cannot' : lakh(t.max_bid)) : '–'}</td><td>${t.avg_rating ?? '–'}</td></tr>`).join('')}</tbody></table></div>
  <p class="note">Wallets are what is left. Reserve = money the team must keep for its open slots. Max bid = wallet minus the reserve after this purchase.</p>`;
}

export function auPots() {
  const st = AU.st;
  return `${statsPicked()}<div class="scroll"><table class="tg"><thead><tr><th>Pot</th><th>Left</th><th>Need</th><th>Spare</th><th>Bases left</th></tr></thead><tbody>${st.pots.map(p =>
    `<tr><td>${esc(p.pot)}</td><td>${p.left}</td><td>${p.need}</td><td class="${p.spare < 0 ? 'bad' : ''}">${p.spare}</td><td class="wrap">${auBases(p.bases)}</td></tr>`).join('')}</tbody></table></div>
  ${auPlayers()}
  <details class="note"><summary>What these columns mean</summary>Left = players still to be sold in the pot. Need = teams with no player in the pot yet. Spare = left minus need. A team reserves, for each open slot, the highest unsold base prices left in that pot, plus one bid step during bidding.</details>`;
}
// Base prices left, grouped: 4×4L, 2×3.5L.
const auBases = b => { if (!b.length) return '–'; const m = new Map(); b.forEach(v => m.set(v, (m.get(v) || 0) + 1)); return [...m].map(([v, n]) => (n > 1 ? `${n}×${lakh(v)}` : lakh(v))).join(', '); };

// Every player in the auction, as in the organizers' sheet: sold ones show the price and the team.
export function auPlayers() {
  const st = AU.st, a = st.auction, seed = new Map(SD.table.map(r => [r.person_id, r]));
  const rows = [
    ...st.teams.flatMap(t => t.players.map(p => ({ ...p, team: t.name, rank: seed.get(p.person_id)?.rank ?? null, base: seed.get(p.person_id)?.base_price ?? null }))),
    ...st.unsold.map(u => ({ ...u, team: null, price: null, how: null })),
  ].sort((x, y) => (x.rank ?? 1e9) - (y.rank ?? 1e9) || (y.rating ?? 0) - (x.rating ?? 0));
  const now = a.phase !== 'pick' && a.lot_state === 'bidding' ? a.lot_person : null;
  const sold = rows.filter(r => r.team && r.how !== 'captain').length, open = rows.filter(r => !r.team).length;
  return `<h4>Players</h4><p class="sub">${rows.length} players · ${sold} sold · ${open} left${rows.some(r => r.how === 'captain') ? ` · ${rows.filter(r => r.how === 'captain').length} captains` : ''}</p>
  <div class="scroll"><table class="tg aupl"><thead><tr><th>#</th><th>Player</th><th>Pot</th><th>Rating</th><th>Base</th><th>Status</th><th>Team</th></tr></thead><tbody>${rows.map((r, i) =>
    `<tr class="p${esc(r.pot)}${r.how === 'captain' ? ' cap' : r.team ? ' sold' : ''}${r.person_id === now ? ' now' : ''}"><td>${r.rank ?? i + 1}</td><td class="nm">${statsName(r.person_id, r.name)}<small class="mrt">${r.rating ?? ''}</small></td><td>${potPill(r, auSTier(r))}</td><td>${r.rating ?? '–'}</td><td>${lakh(r.base)}</td>`
    + `<td>${r.how === 'captain' ? 'Captain' : r.team ? `Sold <b>${lakh(r.price)}</b>${r.how && r.how !== 'bid' ? ` <small>(${esc(AU_HOW[r.how] || r.how)})</small>` : ''}` : r.person_id === now ? '<b>On the block</b>' : '–'}</td>`
    + `<td>${r.team ? esc(r.team) : '–'}</td></tr>`).join('')}</tbody></table></div>`;
}

export function auLogTsv(rows) {
  const clean = v => String(v ?? '').replace(/[\t\r\n]+/g, ' ').trim();
  const head = ['Id', 'Time (IST)', 'Kind', 'Lot', 'Phase', 'Pot', 'Team', 'Price', 'By', 'Detail', 'Reason', 'Candidates', 'Index', 'Previous close ms', 'Close ms'];
  return [head, ...rows.map(r => [r.id, istSec(r.at), r.kind, r.lot_no, r.phase, r.pot, r.team_id ? auName(r.team_id) : '', r.price, r.by_name, r.detail, r.reason, r.n, r.idx, r.prev_ms, r.close_ms])]
    .map(r => r.map(clean).join('\t')).join('\n') + '\n';
}

export function auLog() {
  const rows = [...AU.log].reverse(), shown = rows.slice(0, 150);
  return `<div class="row"><button class="ghost sm" data-act="auclogdl">Download log (TSV)</button></div>
  <div class="scroll"><table class="tg"><thead><tr><th>Lot</th><th>Time (IST)</th><th>By</th><th>Detail</th><th>Reason</th></tr></thead><tbody>${shown.map(l =>
    `<tr><td>${l.lot_no ?? ''}</td><td>${esc(istSec(l.at).slice(5))}</td><td>${esc(l.by_name)}</td><td class="wrap">${esc(l.detail)}</td><td class="wrap">${esc(l.reason || '')}</td></tr>`).join('')}</tbody></table></div>
  <p class="note">${rows.length > shown.length ? `Showing the newest ${shown.length} of ${rows.length} steps. The download has all of them.` : `${rows.length} steps.`}</p>`;
}

export function vAuction() {
  AU.drawn = AU.sig;
  if (!AU.st && AU.perm) return `<section class="band"><p class="notice bad" role="alert">The auction could not be loaded: ${esc(AU.perm)}. Reload the page after a host fixes it.</p></section>`;
  if (!AU.st && AU.fail) return '<section class="band"><p class="notice bad" role="alert">The auction could not be loaded. Trying again.</p></section>';
  if (!AU.st) return `<section class="band"><p class="sub">The auction teams are not created yet. ${me?.isAdmin ? 'Hosts: Setup → Seeding → Create teams.' : 'Hosts create the teams after every captain has accepted.'}</p></section>`;
  const a = AU.st.auction, tab = AU_TABS.some(([k]) => k === ui.atab) ? ui.atab : 'lot';
  return `<section class="band auc"><div class="row sp"><h2>${esc(LG.season.name)}</h2>${auPill(a.status)}</div>
  <p class="sub"><a class="more" href="board.html?season=${encodeURIComponent(LG.season.slug)}" target="_blank" rel="noopener">Open live board</a> · <a class="more" href="profiles.html?season=${encodeURIComponent(LG.season.slug)}" target="_blank" rel="noopener">Player profiles</a></p>
  <div id="au-off" class="notice bad" role="alert"${AU.fail ? '' : ' hidden'}>${AU.fail ? auOffText() : ''}</div>
  ${tab === 'lot' && a.status !== 'ready' ? '' : `<p class="sub">${esc(auPhase(a))}${a.lot_no ? ` · lot ${a.lot_no}` : ''}</p>`}
  <details class="hash" data-k="auhash"${(ui.open.auhash ?? a.status === 'ready') ? ' open' : ''}><summary>Seed hash${a.seed ? ' and seed' : ''} (for Check draw)</summary><code>${esc(a.seed_hash)}</code>${a.seed ? `<br><b>Seed</b> <code>${esc(a.seed)}</code>` : ''}</details>
  ${auHost()}${auDone()}
  <nav class="seg auct" aria-label="Auction">${AU_TABS.map(([k, t]) => `<button class="ghost${k === tab ? ' on' : ''}" data-act="auctab" data-tab="${k}" aria-pressed="${k === tab}">${t}</button>`).join('')}</nav>
  ${{ lot: () => auLot() + (a.status === 'ready' ? '' : `<h4>Teams</h4>${auBoardCompact()}`), teams: auTeams, pots: auPots, log: auLog }[tab]()}</section>`;
}

// Home: a card while the auction is ready, live or paused.
export const auctionCard = () => (AU.st && auOpen() ? `<a class="card entry${auStatus() === 'live' ? ' live-entry' : ''}" href="${href('auction')}"><h3>The auction is ${{ ready: 'ready', live: 'live', paused: 'paused' }[auStatus()]} ${auPill(auStatus())}</h3>
  <p class="sub">${auStatus() === 'ready' ? 'The teams are set. Watch the auction here when it starts.' : `${esc(auPhase(AU.st.auction))}${AU.st.auction.lot_no ? `, lot ${AU.st.auction.lot_no}` : ''}. Open to watch or bid.`}</p></a>` : '');

// Setup → Seeding: create the teams, then start the auction.
export function auctionSetup() {
  const a = AU.st?.auction;
  if (!a) {
    const bad = SD.check.filter(c => !c.ok), ok = !!SD.check.length && !bad.length && !seedLocked();
    return `<h4>Create teams</h4><p class="sub">One team per accepted captain: Team A, Team B and so on, in captain rank order. Each team gets its two wallets. The server makes a secret seed and shows its hash. Seeding is then fixed. You can undo the teams until the auction starts.</p>
      <div class="row"><button data-act="auccreate"${ok ? '' : ' disabled'}>Create teams</button></div>
      ${ok ? '' : `<p class="note">${seedLocked() ? 'Teams already exist from a roster import, so the auction cannot create teams.' : bad.length ? `Not yet. ${bad.map(c => `${c.label}: ${c.detail}`).join(' ')}` : 'The start check has no result yet.'}</p>`}`;
  }
  const canReset = LG.season.status === 'setup' && !LG.fixtures.length && !LG.mock.fixtures.length;
  return `<h4>Auction</h4><p class="sub">Teams created. Status: ${esc(a.status)}. Seed hash <code>${esc(a.seed_hash)}</code></p>
    <div class="row">${a.status === 'ready' ? '<button data-act="aucstart">Start auction</button>' : ''}<a class="more" href="${href('auction')}">Open the auction</a></div>
    ${a.status === 'ready' ? `<form class="cfg" data-form="aucundoteams"><label class="fld">Reason to undo the teams (public, at least 5 characters)<input name="reason" required minlength="5" maxlength="200" autocomplete="off"></label>
      <div class="row"><button class="ghost danger">Undo teams</button></div></form>` : canReset ? `<form class="cfg" data-form="aucreset"><label class="fld">Delete this auction and start fresh (discards all bids and squads): reason (public, at least 5 characters)<input name="reason" required minlength="5" maxlength="200" autocomplete="off"></label>
      <div class="row"><button class="ghost danger">Delete auction and reset</button></div></form>` : ''}`;
}

// Bands from the form: [[to, lakh], ..., [null, lakh]]. The last row has no rank field.
export function readBands(f) {
  const out = [];
  for (let i = 0; f.elements['bpr' + i]; i++) out.push([f.elements['bto' + i] ? f.elements['bto' + i].value === '' ? NaN : +f.elements['bto' + i].value : null, +f.elements['bpr' + i].value]);
  return out;
}

// Click actions of this module (one "if" per data-act).
// Phase 5, team rename (migration 019): the captain renames his team once, a host any number of times; the vice-captain cannot.
// Every rename is public: the box lists them for everyone who sees the team page.
export function renameBox(t) {
  const T = S.teams[t];
  if (!T) return '';
  const host = !!me && (me.isAdmin || (me.hostSeasons || []).includes(LG.season.id));
  const isCap = !!me?.personId && T.captainId === me.personId, used = T.renames.some(x => x.byCaptain);
  const log = T.renames.length ? `<ul class="sub">${T.renames.map(x => `<li>${esc(x.from)} → <b>${esc(x.to)}</b>, by ${esc(x.by)}${x.byCaptain ? ' (captain)' : ''}, ${esc(new Date(x.at).toLocaleDateString())}</li>`).join('')}</ul>` : '';
  if (!host && !isCap) return log ? `<div class="card rename"><h3>Team name</h3><p class="sub">Name changes:</p>${log}</div>` : '';
  let b = '<p class="sub">The captain can rename the team once, after the auction. A host can rename it any number of times. Every change is public.</p>';
  if (['ready', 'live', 'paused'].includes(auStatus())) b += '<p class="note">The auction is not finished. Rename the team after the auction.</p>';
  else if (!host && LG.season.status === 'completed') b += '<p class="note">This season is completed. Only a host can rename the team.</p>';
  else if (!host && used) b += '<p class="note">You have used your one rename. Ask a host for another change.</p>';
  else b += `<form class="cfg" data-form="teamrename" data-team="${esc(T.id)}"><label class="fld">New team name: 3 to 25 characters; letters, digits, spaces and - ' . &amp;<input name="name" required minlength="3" maxlength="25" pattern="[A-Za-z0-9 .&'\\-]+" autocomplete="off" value="${esc(T.name)}"></label>
    <div class="row"><button>Rename team</button></div>${host ? '' : '<p class="note">You can rename the team only once. Check the name before you save.</p>'}</form>`;
  return `<div class="card rename"><h3>Team name</h3>${b}${log ? '<p class="sub">Name changes:</p>' + log : ''}</div>`;
}

export async function click(a, el, e) {
  if (a === 'auccreate') return act(() => store.auctionCreateTeams(LG.season.id), 'Teams created. Check the seed hash below, then start the auction.');
  if (a === 'aucstart') return aact(() => store.auctionStart(LG.season.id), 'The auction has started.').then(() => { if (ui.view !== 'auction' && !ui.err) location.hash = href('auction'); });
  if (a === 'aucnext') { el.disabled = true; return aact(() => store.auctionNext(LG.season.id, +el.dataset.lot)); }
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
}

// Form submits of this module (one "if" per data-form).
export function submit(k, form, v, e) {
  if (k === 'aucundo') return aact(async () => { await store.auctionUndo(LG.season.id, v.reason); ui.undoReason = ''; }, 'Last sale undone. The same player comes up again at his base price.');
  if (k === 'teamrename') {
    const T = S.teams.find(x => x.id === form.dataset.team);
    if ((v.name || '').trim().replace(/\s+/g, ' ') === T?.name) { say('The team already has this name.', true); return; }
    // Teams are sorted by name, so the team index can move: keep the renamed team selected.
    return act(async () => { const id = form.dataset.team; await store.renameTeam(id, v.name); await reload();
      const i = S.teams.findIndex(x => x.id === id); if (i >= 0) ui.t = i; }, 'Team renamed.');
  }
  if (k === 'aucundoteams') return act(() => store.auctionUndoTeams(LG.season.id, v.reason), 'Teams undone. Seeding is open again.');
  if (k === 'aucresolve') {
    const [tid, pid] = (v.pair || '').split('|');
    if (!tid || !pid) return;
    return aact(() => store.auctionResolveStuck(LG.season.id, tid, pid, v.reason), 'Player assigned via host recovery.');
  }
  if (k === 'aucreset') {
    const sid = LG.season.id, reason = v.reason;
    return askConfirm('Deletes the auction, its log and all auction teams so you can run a fresh auction.').then(yes => {
      if (yes) return act(() => store.auctionReset(sid, reason), 'Auction deleted and reset. Seeding is open again.');
    });
  }
}
