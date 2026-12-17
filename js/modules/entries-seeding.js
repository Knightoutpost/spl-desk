// Module entries-seeding (see .claude/MODULES.md). Split out of js/app.js on 2026-12-15 (issue #29).
import * as R from '../rules.js';
import { fetchSeedRatings } from '../data.js';
import { store, me, seasons, LG, S, hosts, EN, SD, setS, setEN, setSD } from './state.js';
import { $, esc, ui, pick, say } from './core.js';
import { act, href, until, pill, defaultRules, rulesHtml, render, confirmTwice } from './ui-shell.js';
import { auctionMd, auctionHtml, auctionSetup, readBands } from './auction.js';

// The season rules text the player sees: the host's own rules (HTML) or the standard rules of this season.
export function seasonRulesMd() {
  const keep = S;
  setS(LG);
  try { return LG.season.rules && LG.season.rules.trim() ? LG.season.rules : defaultRules(); } finally { setS(keep); }
}
export async function sha256Hex(text) {
  const b = new TextEncoder().encode(text);
  if (globalThis.crypto?.subtle) return [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map(x => x.toString(16).padStart(2, '0')).join('');
  let h = 0x811c9dc5;   // No secure context (no crypto.subtle): a 32-bit hash still fits the 8 to 64 hex digits that the server accepts.
  for (const x of b) { h ^= x; h = Math.imul(h, 16777619) >>> 0; }
  return h.toString(16).padStart(8, '0');
}
// Hash of the rules text the player sees: season rules, a line break, auction rules. The server stores it with the entry.
export const rulesHash = () => sha256Hex(seasonRulesMd() + '\n' + auctionMd());

export async function loadEntries() {
  setEN({ list: [], mine: null, hash: '' });
  setSD({ table: [], teams: [], check: [], offsets: null, log: [] });
  const s = LG.season;
  if (s.status === 'completed') return;
  try {
    EN.hash = await rulesHash();
    if (me) EN.list = await store.entryList(s.id);
    if (me?.personId && s.status === 'setup') EN.mine = await store.myEntry(s.id);
  } catch { /* migration 014 is not applied yet: no entries to show */ }
  if (s.status !== 'setup') return;
  try {
    const [table, teams, check, offsets, log] = await Promise.all([store.seedTable(s.id), store.seedTeams(s.id), store.seedCheck(s.id), store.seedOffsets(s.id), store.seedLog(s.id)]);
    setSD({ table, teams, check, offsets, log });
  } catch { /* migration 016 is not applied yet: no seeding to show */ }
}

export const WAIT_MSG = 'You are on the waitlist. You get a place if enough players join to fill one more team, or a host may pick you as a mid-season replacement.';
export const PEND_MSG = 'You are in line for one more team. A host decides.';
export const ENT_PILL = { in: ['ok', 'In'], pending: ['warn', 'Pending'], waiting: ['', 'Waiting'] };
export const entryText = (st, pos) => (st === 'in' ? `You are in. Your place is ${pos}.` : st === 'pending' ? PEND_MSG : WAIT_MSG);
export const teamsSet = () => LG.teams.some(T => T.players.length);
export const entryCounts = () => { const s = LG.season; return R.entryStatus(EN.list.length, s.nTeams ?? 0, s.teamSize, s.declinedTeams, !!s.entriesClosedAt); };
export const entriesOpen = () => !!LG.season.entriesOpen && !LG.season.entriesClosedAt;

// The join or edit form. A new entry, and an entry made under other rules, needs the rules read and accepted.
export function entryForm(mine) {
  const s = LG.season, stale = !!mine && mine.rules_hash !== EN.hash, need = !mine || stale;
  const rulesBox = need ? `<details class="entrules" open><summary><b>Season rules</b></summary><div class="rulesbody">${rulesHtml(seasonRulesMd())}</div></details>
    <details class="entrules" open><summary><b>Auction rules</b></summary><div class="rulesbody">${auctionHtml()}</div></details>
    <label class="fld chk"><input type="checkbox" name="accept" required> I have read and accept the rules</label>` : '';
  return `<form data-form="join" class="cfg entform">
    ${stale ? '<p class="notice warn">The rules changed. Read them and accept again.</p>' : ''}${rulesBox}
    ${me.isAdmin ? '<p class="note">You are a host of this season. A host or organizer cannot volunteer as captain.</p>' : `<label class="fld chk"><input type="checkbox" name="captain" data-act="tick"${mine?.captain_volunteer ? ' checked' : ''}> Volunteer as captain</label>`}
    <label class="fld chk"><input type="checkbox" name="host" data-act="tick"${mine?.host_volunteer ? ' checked' : ''}> Volunteer as host</label>
    <p class="note">Pick captain or host, not both.</p>
    <div class="row"><button>${!mine ? `Join ${esc(s.name)}` : stale ? 'Accept the rules again' : 'Save'}</button>${!mine ? '<button type="button" class="ghost" data-act="joincancel">Cancel</button>' : ''}</div></form>`;
}

// Home card: join while entries are open; own place and status afterwards.
export function entriesCard() {
  const s = LG.season;
  if (s.status !== 'setup') return '';
  const open = entriesOpen(), mine = EN.mine && !EN.mine.withdrawn ? EN.mine : null;
  if (!open && !mine) return s.entriesClosedAt
    ? `<div class="card entry reg-closed"><h3>${esc(s.name)} entries</h3><p class="sub">Entries are closed. Keep checking periodically for the next season.</p><div class="row"><button type="button" disabled aria-disabled="true">Registration closed</button></div></div>`
    : '';
  const link = me ? `<p class="note"><a href="${href('seasons')}">See all entrants</a></p>` : '';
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

// Entrant list: hidden when signed out. Signed-in non-hosts see Name and registration date/time (IST) only; hosts see all columns.
export function entrantList() {
  if (!me || !EN.list.length) return '';
  const s = LG.season;
  if (!me.isAdmin) {
    return `<details data-k="entrants"${ui.open.entrants ? ' open' : ''}><summary><b>Entrants · ${esc(s.name)} (${EN.list.length})</b></summary>
      <div class="scroll"><table class="tg"><thead><tr><th>Name</th><th>Registered (IST)</th></tr></thead><tbody>${EN.list.map(x =>
        `<tr${x.is_me ? ' class="mine"' : ''}><td class="wrap">${esc(x.name)}${x.is_me ? ' (you)' : ''}</td><td>${esc(istTime(x.entered_at))}</td></tr>`).join('')}</tbody></table></div></details>`;
  }
  return `<details data-k="entrants"${ui.open.entrants ? ' open' : ''}><summary><b>Entrants · ${esc(s.name)} (${EN.list.length})</b></summary>
    <div class="scroll"><table class="tg"><thead><tr><th>#</th><th>Name</th><th>Lichess</th><th>Volunteer</th><th>Status</th><th>Registered (IST)</th></tr></thead><tbody>${EN.list.map(x => {
      const [cls, lab] = ENT_PILL[x.status] || ['', x.status];
      return `<tr${x.is_me ? ' class="mine"' : ''}><td>${x.pos}</td><td class="wrap">${esc(x.name)}${x.is_me ? ' (you)' : ''}</td><td>${esc(x.lichess)}</td><td>${x.captain_volunteer ? 'Captain' : x.host_volunteer ? 'Host' : ''}</td><td><span class="pill ${cls}">${lab}</span></td><td>${esc(istTime(x.entered_at))}</td></tr>`; }).join('')}</tbody></table></div></details>`;
}

// Setup → Entries (hosts of the season).
export function entriesBox() {
  const s = LG.season, t = s.nTeams ?? 0, k = s.teamSize, n = EN.list.length, e = entryCounts(), open = entriesOpen(), closed = !!s.entriesClosedAt, set = teamsSet();
  const dis = set ? ' disabled' : '';
  const line = `${e.in} in · ${e.pending} pending · ${e.waiting} waiting · ${e.short ? `${e.short} short of ${t} teams` : `${e.toNext} more for one more team`}`;
  const lower = Array.from({ length: Math.max(t - 4, 0) }, (_, i) => 4 + i), pre = Math.min(Math.max(Math.floor(n / k), 4), t - 1);
  return `<h3 id="su-entries">Entries</h3>
  <p class="sub">Players join this season here while entries are open. The first ${t} × ${k} = ${t * k} entrants are in. Closing entries fixes the team count and the players.</p>
  <div class="stats"><span>Entries: ${open ? 'open' : closed ? 'closed' : 'not open yet'}</span><span>Planned teams: ${t || 'not set'}</span><span>${k} players per team</span></div>
  <p class="big">${esc(line)}</p>
  ${set ? '<p class="notice info">The teams are set. The number of teams and the entries are fixed.</p>' : ''}
  ${open && e.offer > 0 ? `<div class="card entry"><p><b>${e.pending} more players can make ${e.offer === 1 ? `team ${t + 1}` : `${e.offer} more teams`}.</b></p><div class="row"><button data-act="entapprove"${dis}>Approve one more team</button><button class="ghost" data-act="entdecline"${dis}>Decline</button></div></div>` : ''}
  ${e.short && lower.length && !set ? `<form class="row" data-form="reduceteams"><label class="fld">Reduce teams to<select name="n">${lower.map(x => `<option value="${x}"${x === pre ? ' selected' : ''}>${x} teams</option>`).join('')}</select></label><button>Reduce teams</button></form>` : ''}
  <div class="row">${open ? `<button class="ghost" data-act="entclose"${dis}>Close entries</button>` : `<button data-act="entopen"${dis}${t ? '' : ' disabled'}>${closed ? 'Open entries again' : 'Open entries'}</button>`}<button class="ghost" data-act="entexport">Download entries (TSV)</button></div>
  <p class="note">The TSV lists every entrant with contacts, for your records. The auction puts the players into teams. Only for a season without the in-app auction: fill team and pot, then paste the rows into the roster import (the first 7 columns follow its order).</p>
  ${entrantList()}`;
}

// Waitlisted entrants of the loaded season, in entry order, who are not on a team yet. n = place on the waitlist.
export const waitlist = () => EN.list.filter(x => x.status === 'waiting').map((x, i) => ({ ...x, n: i + 1 })).filter(x => !LG.pm[x.person_id]);

// Entry list as a TSV for hosts. The first 7 columns follow the roster import order. Joined at in IST (UTC + 5:30).
export function entriesTsv(rows) {
  const clean = v => String(v ?? '').replace(/[\t\r\n]+/g, ' ').trim();
  const ist = t => new Date(new Date(t).getTime() + 5.5 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
  const head = ['Team', 'Player', 'Lichess', 'Pot', 'Email', 'Role', 'Telegram', 'Chess.com', 'Joined (IST)', 'Position', 'Status', 'Captain volunteer', 'Host volunteer'];
  return [head, ...rows.map(r => ['', r.name, r.lichess, '', r.email, '', (r.telegram || '').replace(/^@/, ''), r.chesscom, ist(r.entered_at), r.pos, r.status, r.captain_volunteer ? 'yes' : '', r.host_volunteer ? 'yes' : ''])]
    .map(r => r.map(clean).join('\t')).join('\n') + '\n';
}
export async function downloadEntries() {
  const rows = await store.entryExport(LG.season.id);
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([entriesTsv(rows)], { type: 'text/tab-separated-values' })), download: `spl-entries-${LG.season.slug}.tsv` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ------------------------------------------------------------------ seeding (migration 016, auction phase 2)

export const lakh = v => (v == null ? '–' : `${+(v / 1e5).toFixed(2)}L`);   // 800000 = 8L, 725000 = 7.25L
export const istTime = t => new Date(new Date(t).getTime() + 5.5 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
export const SEED_OFF = [['cc_rapid', 'Chess.com rapid'], ['li_blitz', 'Lichess blitz'], ['cc_blitz', 'Chess.com blitz']];
export const seedFrozen = () => !!LG.season.seedFrozenAt;
export const seedLocked = () => teamsSet();

// "Chess.com rapid +250 (12 pairs, measured)": frozen offsets after the freeze, else the ones measured now.
export function offsetsLine() {
  const o = seedFrozen() && LG.season.seedOffsets ? LG.season.seedOffsets : SD.offsets;
  if (!o) return '';
  return `<p class="sub"><b>${seedFrozen() ? 'Offsets (frozen)' : 'Offsets (measured now, not frozen)'}:</b> ${SEED_OFF.map(([k, t]) => o[k] ? `${t} +${o[k].offset} (${o[k].pairs} pairs, ${o[k].measured ? 'measured' : 'default'})` : '').filter(Boolean).join('; ')}. Rule: the median of (Lichess rapid − other rating) over entrants with both ratings not provisional, rounded to 10. Fewer than ${R.OFFSET_MIN_PAIRS} pairs: the default.</p>`;
}

export const pv = '<b class="pv" title="Provisional">P</b>';
// Raw rapid / blitz of one site. Lichess: P from the flag; Chess.com: P when the rating deviation is 110 or more.
export const rawCell = (r, a, b, aP, bP) => [[r[a], aP], [r[b], bP]].map(([v, p]) => (v == null ? '–' : `${v}${p ? pv : ''}`)).join(' / ');
export const potPill = (r, sTier = null) => {
  const pot = typeof r === 'string' ? r : r?.pot;
  const isS = pot === 'A' && (sTier ?? !!r?.s_tier);
  if (!pot) return '–';
  return `<span class="pill">${esc(pot)}</span>${isS ? ' <span class="pill stier" title="S tier">S</span>' : ''}`;
};
export const capCell = r => (r.captain_pick === 'yes' ? '<span class="pill ok">Captain</span>' : r.captain_pick === 'asked' ? '<span class="pill warn">Asked</span>'
  : r.captain_pick === 'no' ? '<span class="pill bad">Declined</span>' : r.captain_volunteer ? '<small>Volunteer</small>' : '');

// The seeding table. host = true adds the action column (override, pick or remove captain).
export function seedTableHtml(host) {
  if (!SD.table.length) return '<p class="note">No players are in yet.</p>';
  const lock = seedLocked() ? ' disabled' : '', cols = host ? 10 : 9;
  const rows = SD.table.map(r => {
    const src = r.source ? esc(R.SEED_SOURCES[r.source] || r.source) : '<span class="pill bad">None</span>';
    const act = !host ? '' : `<td class="acts"><button class="ghost sm" data-act="seedov" data-id="${esc(r.person_id)}"${lock}>Override</button> ${['asked', 'yes'].includes(r.captain_pick)
      ? `<button class="ghost sm" data-act="seedcap" data-id="${esc(r.person_id)}" data-pick="0"${lock}>Remove captain</button>` : `<button class="ghost sm" data-act="seedcap" data-id="${esc(r.person_id)}" data-pick="1"${lock}>Pick captain</button>`}</td>`;
    const bpLakh = r.base_price_override != null ? +(r.base_price_override / 1e5).toFixed(2) : '';
    const form = host && ui.seedOv === r.person_id ? `<tr class="ovrow"><td colspan="${cols}"><form class="cfg" data-form="seedov" data-id="${esc(r.person_id)}">
      <label class="fld">True rating for ${esc(r.name)} (100 to 3500)<input name="rating" type="number" min="100" max="3500" step="1" inputmode="numeric" value="${r.override ?? ''}"></label>
      <label class="fld">Reason (public, at least 5 characters)<input name="reason" required minlength="5" maxlength="200" autocomplete="off" value="${esc(r.override_reason || '')}"></label>
      <div class="row"><button data-do="set">Set rating override</button>${r.override != null ? '<button class="ghost" data-do="clear" formnovalidate>Clear rating</button>' : ''}<button type="button" class="ghost" data-act="seedovx">Cancel</button></div></form>
      <form class="cfg" data-form="seedbp" data-id="${esc(r.person_id)}">
      <label class="fld">Base price override in lakh (empty resets to rank band)<input name="bp" type="number" min="0.05" step="0.05" inputmode="decimal" value="${bpLakh}" placeholder="${r.band_price != null ? +(r.band_price / 1e5).toFixed(2) : ''}"></label>
      <label class="fld">Reason (optional)<input name="reason" maxlength="200" autocomplete="off" value="${esc(r.base_price_override_reason || '')}"></label>
      <label class="fld chk"><input type="checkbox" name="log" checked> Log in public seeding log</label>
      <div class="row"><button data-do="set">Set base price</button>${r.base_price_override != null ? '<button class="ghost" data-do="clear" formnovalidate>Reset to band</button>' : ''}</div></form></td></tr>` : '';
    const bpNote = r.base_price_override != null ? `<small title="${esc(r.base_price_override_reason || 'Host override')}">override</small>` : '';
    return `<tr${r.is_me ? ' class="mine"' : ''}><td>${r.rank}</td><td class="wrap">${esc(r.name)}${r.is_me ? ' (you)' : ''}</td><td>${rawCell(r, 'li_rapid', 'li_blitz', r.li_rapid_prov, r.li_blitz_prov)}</td>
      <td>${rawCell(r, 'cc_rapid', 'cc_blitz', r.cc_rapid_rd >= 110, r.cc_blitz_rd >= 110)}</td><td><b>${r.rating ?? '–'}</b>${r.provisional ? pv : ''}</td>
      <td>${src}${r.override_reason ? `<small>${esc(r.override_reason)}</small>` : ''}</td><td>${potPill(r)}</td><td>${lakh(r.base_price)}${bpNote}</td><td>${capCell(r)}</td>${act}</tr>${form}`;
  }).join('');
  return `<div class="scroll"><table class="tg"><thead><tr><th>#</th><th>Name</th><th>Lichess rapid / blitz</th><th>Chess.com rapid / blitz</th><th>True rating</th><th>Source</th><th>Pot</th><th>Base</th><th>Captain</th>${host ? '<th></th>' : ''}</tr></thead><tbody>${rows}</tbody></table></div>
  <p class="note">P = provisional (Lichess flag; Chess.com rating deviation 110 or more). Base price in lakh: 8L = 8,00,000. S = top Pot A tier.</p>`;
}

export function seedTeamsHtml() {
  if (!SD.teams.length) return '<p class="note">No captain has accepted yet. A team exists for each accepted captain.</p>';
  const cell = (w, r) => { const bad = w != null && (r == null || w < r); return `<td${bad ? ' class="neg"' : ''}>${lakh(w)}</td><td>${r == null ? 'none' : lakh(r)}</td>`; };
  return `<div class="scroll"><table class="tg"><thead><tr><th>Team</th><th>Captain</th><th>Pot</th><th>Base</th><th>Wallet A/B</th><th>Reserve A/B</th><th>Wallet C/D</th><th>Reserve C/D</th></tr></thead><tbody>${SD.teams.map(t =>
    `<tr><td>${t.team}</td><td>${esc(t.name)}</td><td>${esc(t.pot)}</td><td>${lakh(t.base_price)}</td>${cell(t.wallet_ab, t.reserve_ab)}${cell(t.wallet_cd, t.reserve_cd)}</tr>`).join('')}</tbody></table></div>
  <p class="note">Wallets are after the captain's base price. Reserve = the money the team must keep for its open slots at the start (the max bid rule). Red = the wallet is below the reserve.</p>`;
}

export function seedCheckHtml() {
  if (!SD.check.length) return '';
  return `<ul class="seedchk">${SD.check.map(c => `<li><span class="pill ${c.ok ? 'ok' : 'bad'}">${c.ok ? 'Pass' : 'Fail'}</span> <b>${esc(c.label)}</b><br><span class="sub">${esc(c.detail)}</span></li>`).join('')}</ul>`;
}

export function seedLogHtml() {
  if (!SD.log.length) return '<p class="note">No actions yet.</p>';
  return `<div class="scroll"><table class="tg"><thead><tr><th>Time (IST)</th><th>By</th><th>Action</th><th>Detail</th><th>Reason</th></tr></thead><tbody>${SD.log.map(l =>
    `<tr><td>${esc(istTime(l.at))}</td><td>${esc(l.by_name)}</td><td>${esc(l.action)}</td><td class="wrap">${esc(l.detail)}</td><td class="wrap">${esc(l.reason || '')}</td></tr>`).join('')}</tbody></table></div>`;
}

// More → Seasons: read only for everyone, also signed out.
export function seedPublic() {
  if (LG.season.status !== 'setup' || !SD.table.length) return '';
  const s = LG.season;
  return `<details data-k="seeding"${ui.open.seeding ? ' open' : ''}><summary><b>Seeding · ${esc(s.name)}</b></summary>
    <p class="sub">${seedFrozen() ? `Ratings frozen ${esc(istTime(s.seedFrozenAt))} IST.` : 'Ratings are not frozen yet: the numbers can still change.'}</p>${offsetsLine()}${seedTableHtml(false)}
    <h4>Teams at the auction start</h4>${seedTeamsHtml()}<h4>Start check</h4>${seedCheckHtml()}<h4>Seeding log</h4>${seedLogHtml()}</details>`;
}

// Home: a player who is asked to captain answers here.
export function captainCard() {
  const r = LG.season.status === 'setup' ? SD.table.find(x => x.is_me) : null, s = LG.season;
  if (!r || !['asked', 'yes'].includes(r.captain_pick)) return '';
  const info = `Your rank is ${r.rank}, pot ${r.pot}, base price ${lakh(r.base_price)}. A captain's base price comes out of his wallet.`;
  if (r.captain_pick === 'asked') return `<div class="card entry"><h3>You are asked to captain ${esc(s.name)}</h3><p class="sub">${esc(info)}</p>
    <div class="row"><button data-act="capyes">Accept</button><button class="ghost" data-act="capno">Decline</button></div></div>`;
  return `<div class="card entry"><h3>You are a captain of ${esc(s.name)}</h3><p class="sub">${esc(info)} You can still decline until the teams are set.</p>
    <div class="row"><button class="ghost" data-act="capno">Decline</button></div></div>`;
}

// Setup → Seeding (hosts).
export function seedBox() {
  const s = LG.season, n = SD.table.length, closed = !!s.entriesClosedAt, set = seedLocked(), fr = seedFrozen(), dis = set ? ' disabled' : '';
  const def = R.defaultPots(n), ps = s.potSizes || [];
  if (ui.bandsFor !== s.id) { ui.bands = null; ui.bandsFor = s.id; }
  const bands = ui.bands || s.priceBands.map(([to, p]) => [to, p / 1e5]);
  const bandRows = bands.map(([to, p], i) => `<div class="row bandrow">${i < bands.length - 1
    ? `<label class="fld">Up to rank<input name="bto${i}" type="number" min="1" step="1" inputmode="numeric" value="${to ?? ''}" required${dis}></label>`
    : '<span class="fld">All other ranks</span>'}<label class="fld">Base price (lakh)<input name="bpr${i}" type="number" min="0.05" step="0.05" value="${p}" required${dis}></label></div>`).join('');
  const w = v => (v == null ? '' : +(v / 1e5).toFixed(2));
  const bulkHtml = !set && ui.seedBulk && n ? `<form class="card bulk-ov" data-form="seedbulkov"><h4>Bulk rating override</h4>
    <p class="sub">Enter new ratings for the players you want to override. Provide a row reason or a shared default reason (at least 5 characters).</p>
    <label class="fld">Shared default reason (public, at least 5 characters if row reason left blank)<input name="shared_reason" maxlength="200" autocomplete="off"></label>
    <div class="scroll"><table class="tg"><thead><tr><th>#</th><th>Name</th><th>Current</th><th>New rating (100–3500)</th><th>Reason (optional if shared given)</th></tr></thead><tbody>${SD.table.map(r =>
      `<tr><td>${r.rank}</td><td class="wrap">${esc(r.name)}</td><td>${r.rating ?? '–'}</td><td><input name="rat:${esc(r.person_id)}" type="number" min="100" max="3500" step="1" inputmode="numeric" placeholder="${r.override ?? ''}" aria-label="Rating for ${esc(r.name)}"></td><td><input name="rsn:${esc(r.person_id)}" maxlength="200" autocomplete="off" placeholder="Optional reason" aria-label="Reason for ${esc(r.name)}"></td></tr>`).join('')}</tbody></table></div>
    <div class="row"><button>Apply bulk overrides</button><button type="button" class="ghost" data-act="seedbulkovx">Cancel</button></div></form>` : '';
  return `<h3 id="su-seeding">Seeding</h3>
  <p class="sub">Seeding gives each player who is in the season a true rating on the Lichess rapid scale, then a rank, a pot and a base price. Fetch the ratings, close the entries, then freeze the ratings. Pick the captains and set the wallets. Host rating actions are logged in the public seeding log.</p>
  ${set ? '<p class="notice info">The teams are set. Seeding is fixed.</p>' : ''}
  <div class="stats"><span>${n} players in</span><span>Ratings: ${fr ? `frozen ${esc(istTime(s.seedFrozenAt))} IST` : 'not frozen'}</span><span>Entries: ${closed ? 'closed' : 'not closed'}</span></div>
  <div class="row"><button class="ghost" data-act="seedfetch"${dis}${fr || !n ? ' disabled' : ''}>Fetch ratings</button>${fr ? '' : `<button data-act="seedfreeze"${dis}${closed && n ? '' : ' disabled'}>Freeze ratings</button>`}${!set && n ? `<button type="button" class="ghost" data-act="seedbulkov">${ui.seedBulk ? 'Hide bulk override' : 'Bulk rating override'}</button>` : ''}</div>
  ${bulkHtml}
  ${!fr && !closed ? '<p class="note">Close the entries first. Then you can freeze the ratings.</p>' : ''}${ui.seedMsg ? `<p class="notice info">${esc(ui.seedMsg)}</p>` : ''}
  ${fr ? `<form class="row" data-form="seedunfreeze"><label class="fld">Reason to unfreeze (public)<input name="reason" required minlength="5" maxlength="200" autocomplete="off"></label><button class="ghost"${dis}>Unfreeze</button></form>` : ''}
  ${offsetsLine()}${seedTableHtml(true)}
  <h4>Pots, base prices and wallets</h4>
  <form class="cfg" data-form="seedset">
    ${'ABCD'.split('').map((c, i) => `<label class="fld">Pot ${c} size (empty = ${def[i]})<input name="pot${c}" type="number" min="0" step="1" inputmode="numeric" value="${ps[i] ?? ''}" placeholder="${def[i]}"${dis}></label>`).join('')}
    <label class="fld">S-tier players in Pot A (count, 0 = none)<input name="stier" type="number" min="0" step="1" inputmode="numeric" value="${s.sTierCount ?? 0}"${dis}></label>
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

// Click actions of this module (one "if" per data-act).
export async function click(a, el, e) {
  if (a === 'joinopen' || a === 'joincancel') { ui.joining = a === 'joinopen'; render(); return; }
  if (a === 'withdraw') {
    if (!confirmTwice(el, `Withdraw from ${LG.season.name}?`)) return;
    return act(() => store.leaveSeason(LG.season.id), 'You withdrew. You can join again while entries are open: you go to the back of the line.');
  }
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
    if (!confirmTwice(el, 'Freezes the ratings and the offsets.')) return;
    return act(() => store.seedFreeze(LG.season.id, true), 'Ratings frozen.');
  }
  if (a === 'seedov' || a === 'seedovx') { ui.seedOv = a === 'seedov' ? el.dataset.id : null; render(); return; }
  if (a === 'seedbulkov' || a === 'seedbulkovx') { ui.seedBulk = a === 'seedbulkov' ? !ui.seedBulk : false; render(); return; }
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
    if (!confirmTwice(el, 'Closing fixes the team count and the players.')) return;
    return act(() => store.setEntries(LG.season.id, false), 'Entries are closed. Pending entrants now wait.');
  }
  if (a === 'entapprove') return act(() => store.setTeamCount(LG.season.id, (LG.season.nTeams ?? 0) + 1), `Team ${(LG.season.nTeams ?? 0) + 1} is approved.`);
  if (a === 'entdecline') return act(() => store.declineTeam(LG.season.id), 'The extra team is declined. Those entrants wait.');
  if (a === 'entexport') return act(downloadEntries);
}

// Form submits of this module (one "if" per data-form).
export function submit(k, form, v, e) {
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
  if (k === 'seedbp') {
    const clear = e.submitter?.dataset.do === 'clear', price = clear || v.bp === '' ? null : Math.round(+v.bp * 1e5);
    if (!clear && price != null && !(price > 0 && Number.isInteger(price))) { say('Base price override must be above 0 in rupees.', true); return render(); }
    return act(async () => { await store.seedBasePriceOverride(LG.season.id, form.dataset.id, price, v.reason || null, !!v.log); ui.seedOv = null; },
      price == null ? 'Base price reset to rank band.' : 'Base price override saved.');
  }
  if (k === 'seedbulkov') {
    const shared = (v.shared_reason || '').trim(), rows = [];
    for (const r of SD.table) {
      const rv = (v['rat:' + r.person_id] || '').trim();
      if (!rv) continue;
      const rating = +rv, reason = (v['rsn:' + r.person_id] || '').trim() || shared;
      if (!(Number.isInteger(rating) && rating >= 100 && rating <= 3500)) { say(`${r.name}: a rating must be between 100 and 3500.`, true); return render(); }
      if (reason.length < 5) { say(`${r.name}: give a reason of at least 5 characters.`, true); return render(); }
      rows.push({ person_id: r.person_id, rating, reason });
    }
    if (!rows.length) { say('Enter at least one rating to override.', true); return render(); }
    return act(async () => { const n = await store.seedOverrideBulk(LG.season.id, rows); ui.seedBulk = false; say(`${n} player override${n === 1 ? '' : 's'} saved.`); });
  }
  if (k === 'seedunfreeze') return act(() => store.seedFreeze(LG.season.id, false, v.reason), 'Ratings unfrozen.');
  if (k === 'seedset') {
    const def = R.defaultPots(SD.table.length), raw = 'ABCD'.split('').map(c => v['pot' + c]);
    const pots = raw.every(x => x === '' || x == null) ? null : raw.map((x, i) => (x === '' ? def[i] : +x));
    const bands = readBands(form);
    if (bands.some(([to, p]) => (to !== null && !Number.isFinite(to)) || !Number.isFinite(p))) { say('Fill in every rank and price of the bands.', true); return render(); }
    const wal = x => (x === '' || x == null ? null : Math.round(+x * 1e5));
    const sTier = v.stier === '' || v.stier == null ? null : Math.max(0, Math.round(+v.stier));
    return act(async () => { await store.seedSettings(LG.season.id, pots, bands.map(([to, p]) => [to, Math.round(p * 1e5)]), wal(v.wab), wal(v.wcd), sTier); ui.bands = null; }, 'Pots, prices and wallets saved.');
  }
}
