// Module entries-seeding (see .claude/MODULES.md). Split out of js/app.js on 2026-12-15 (issue #29).
import * as R from '../rules.js';
import { fetchSeedRatings } from '../data.js';
import { parseTable, readPlayers, sheetCsvUrl, lichessStatus, lichessProblem, priceInversions } from '../import.js';
import { store, me, seasons, LG, S, hosts, EN, SD, SP, setS, setEN, setSD, setSP } from './state.js';
import { $, esc, ui, pick, say, myTeam } from './core.js';
import { act, href, until, pill, defaultRules, rulesHtml, render, confirmTwice, toast } from './ui-shell.js';
import { suSection, suCard } from './seasons-setup.js';
import { statsButtons, statsProgress } from './player-stats.js';
import { auctionMd, auctionHtml, auctionSetup, readBands } from './auction.js';
import { lakh } from '../fmt.js';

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

export function loadSeasonPlayers(sid, force = false) {
  if (!me || !sid) return Promise.resolve();
  if (!force && SP[sid]?.loading && SP[sid].promise) return SP[sid].promise;
  if (!force && SP[sid]?.rows) return Promise.resolve();
  const promise = (async () => {
    try {
      const rows = store.seasonPlayers
        ? await store.seasonPlayers(sid)
        : (await store.seedTable(sid).catch(() => [])).map(r => ({
            person_id: r.person_id, rank: r.rank ?? null, name: r.name, lichess: r.lichess || '',
            pot: r.pot || '', s_tier: !!r.s_tier, base_price: r.base_price ?? null, team: '', is_me: !!r.is_me,
          }));
      let profileIds = new Set();
      if (store.playerProfileIds && rows.length) {
        try {
          const ids = await store.playerProfileIds(rows.map(r => r.person_id).filter(Boolean));
          if (Array.isArray(ids)) profileIds = new Set(ids);
        } catch { /* a failed profile check never blocks the players table */ }
      }
      SP[sid] = { rows, profileIds };
    } catch (e) {
      SP[sid] = { err: e.message || String(e) };
    }
  })();
  SP[sid] = { loading: true, promise };
  return promise;
}

function seasonPlayersBody(entry, season) {
  if (!entry || entry.loading) return '<p class="note">Loading players…</p>';
  if (entry.err) return `<p class="notice bad">${esc(entry.err)}</p>`;
  if (!entry.rows?.length) return '<p class="note">No participating players yet.</p>';
  const canLink = Boolean(season?.slug && season.status !== 'completed' && entry.profileIds?.size);
  const slug = canLink ? encodeURIComponent(season.slug) : '';
  const allLink = canLink
    ? `<p class="sp-allprof"><a class="more" href="profiles.html?season=${slug}&amp;from=seasons" target="_blank" rel="noopener">View all player profiles →</a></p>`
    : '';
  const rows = entry.rows.map(p => {
    const isMe = !!(p.is_me || (me?.personId && p.person_id === me.personId));
    const sub = [p.rank != null ? `#${p.rank}` : '', p.team].filter(Boolean).join(' · ');
    const li = p.lichess ? `<a href="https://lichess.org/@/${encodeURIComponent(p.lichess)}" target="_blank" rel="noopener">${esc(p.lichess)}</a>` : '–';
    const bp = p.base_price != null ? esc(lakh(p.base_price)) : '–';
    const hasProf = canLink && entry.profileIds.has(p.person_id);
    const nameHtml = hasProf
      ? `<a class="sp-prof-link" href="profiles.html?season=${slug}&amp;player=${encodeURIComponent(p.person_id)}&amp;from=seasons" target="_blank" rel="noopener" title="Player profile">${esc(p.name)}</a>`
      : `<b>${esc(p.name)}</b>`;
    return `<tr${isMe ? ' class="mine"' : ''}>
      <td class="sp-name">${nameHtml}${isMe ? ' (you)' : ''} ${potPill(p)}${sub ? `<small>${esc(sub)}</small>` : ''}</td>
      <td class="sp-li">${li}</td>
      <td class="sp-bp"><b>${bp}</b></td>
    </tr>`;
  }).join('');
  return `${allLink}<table class="tg sp-tbl"><thead><tr><th>Player</th><th>Lichess ID</th><th class="sp-bp">Base price</th></tr></thead><tbody>${rows}</tbody></table>`;
}

export async function onSeasonPlayersToggle(sid) {
  if (!me || !sid) return;
  await loadSeasonPlayers(sid);
  // Patch only this <details> so any half-typed form on the Seasons page stays intact.
  const det = document.querySelector(`details.sp-sec[data-sp="${CSS.escape(sid)}"]`);
  if (!det) return;
  const entry = SP[sid];
  const seasonObj = seasons.find(x => x.id === sid) || LG?.season;
  const body = det.querySelector('.sp-body');
  if (body) body.innerHTML = seasonPlayersBody(entry, seasonObj);
  const sum = det.querySelector('summary');
  if (sum && entry?.rows) {
    let pillEl = sum.querySelector('.sp-cnt');
    if (!pillEl) { pillEl = document.createElement('span'); pillEl.className = 'pill sp-cnt'; sum.append(pillEl); }
    pillEl.textContent = `${entry.rows.length} player${entry.rows.length === 1 ? '' : 's'}`;
  }
}

export async function loadEntries() {
  setEN({ list: [], mine: null, hash: '', pool: [], unentered: [] });
  setSD({ table: [], teams: [], check: [], offsets: null, log: [] });
  if (!LG) return;
  const s = LG.season;
  delete SP[s.id];
  if (ui.view === 'seasons' && me) await loadSeasonPlayers(s.id);
  if (s.status === 'completed') return;
  try {
    EN.hash = await rulesHash();
    if (me) EN.list = await store.entryList(s.id);
    if (me?.personId && s.status !== 'completed') EN.mine = await store.myEntry(s.id);
  } catch { /* migration 014 is not applied yet: no entries to show */ }
  if (s.status !== 'setup') return;
  try {
    const [table, teams, check, offsets, log] = await Promise.all([store.seedTable(s.id), store.seedTeams(s.id), store.seedCheck(s.id), store.seedOffsets(s.id), store.seedLog(s.id)]);
    setSD({ table, teams, check, offsets, log });
  } catch { /* migration 016 is not applied yet: no seeding to show */ }
  if (me?.isAdmin && store.hostEntryPool) {
    try {
      const [pool, unentered] = await Promise.all([store.hostEntryPool(s.id), store.hostUnenteredPeople(s.id)]);
      EN.pool = pool || [];
      EN.unentered = unentered || [];
    } catch { /* migration 028 is not applied yet */ }
  }
}

export const istDateTimeParts = iso => {
  if (!iso) return { date: '', time: '23:59' };
  const s = new Date(new Date(iso).getTime() + 5.5 * 3600e3).toISOString();
  return { date: s.slice(0, 10), time: s.slice(11, 16) };
};
export const istToIso = (date, time = '23:59') => {
  if (!date) return null;
  const t = /^\d{2}:\d{2}$/.test(time || '') ? time : '23:59';
  const d = new Date(`${date}T${t}:00+05:30`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

export const WAIT_MSG = 'You are on the waitlist. You get a place if enough players join to fill one more team, or a host may pick you as a mid-season replacement.';
export const PEND_MSG = 'You are in line for one more team. A host decides.';
export const ENT_PILL = { in: ['ok', 'In'], pending: ['warn', 'Pending'], waiting: ['', 'Waiting'] };
export const entryText = (st, pos) => (st === 'in' ? `You are in. Your place is ${pos}.` : st === 'pending' ? PEND_MSG : WAIT_MSG);
export const teamsSet = () => LG.teams.some(T => T.players.length);
export const entriesClosedNow = () => R.entriesClosed(LG.season);
export const entryCounts = () => { const s = LG.season; return R.entryStatus(EN.list.length, s.nTeams ?? 0, s.teamSize, s.declinedTeams, entriesClosedNow()); };
export const entriesOpen = () => R.entriesOpenNow(LG.season);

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
  if (!LG) return '';
  const s = LG.season;
  if (s.status !== 'setup') return '';
  const open = entriesOpen(), closed = entriesClosedNow(), mine = EN.mine && !EN.mine.withdrawn && (open || !EN.mine.is_bench) ? EN.mine : null;
  const dl = s.entriesCloseAt ? istTime(s.entriesCloseAt) : '';
  const left = open && s.entriesCloseAt ? until(new Date(s.entriesCloseAt).getTime()) : null;
  if (!open && !mine) return closed
    ? `<div class="card entry reg-closed"><h3>${esc(s.name)} entries</h3><p class="sub">${dl ? `Entries closed on ${esc(dl)} IST.` : 'Entries are closed.'} Ask a host/organizer if you need to be added, or keep checking periodically for the next season.</p><div class="row"><button type="button" disabled aria-disabled="true">Registration closed</button></div></div>`
    : '';
  const link = me ? `<p class="note"><a href="${href('seasons')}">See all entrants</a></p>` : '';
  const dlNote = dl ? `<p class="note">${open ? `Registration closes ${esc(dl)} IST${left ? ` (in ${esc(left)})` : ''}.` : `Registration closed ${esc(dl)} IST.`}</p>` : '';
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
  return `<div class="card entry"><h3>${esc(s.name)} entries</h3>${dlNote}${body}${link}</div>`;
}

// Bench / replacement pool card for signed-in players when main registration is closed on an ongoing or closed-entry season.
export function benchCard() {
  if (!me || !LG) return '';
  const s = LG.season;
  if (s.status === 'completed') return '';
  // Main registration is currently open for this season — entriesCard() handles it.
  if (entriesOpen()) return '';
  // In setup, only offer the replacement bench once entries have closed or teams are set (not before registration has ever opened).
  if (s.status === 'setup' && !entriesClosedNow() && !teamsSet()) return '';
  // Already playing on a team in this season.
  if (myTeam() != null) return '';
  const mine = EN.mine && !EN.mine.withdrawn ? EN.mine : null;
  // Already selected / in the main pool for this season.
  if (mine && !mine.is_bench && mine.status === 'in') return '';
  if (!me.personId) return '';
  if (mine && mine.is_bench) {
    return `<div class="card bench-card">
      <div class="row sp"><h3>Replacement bench · ${esc(s.name)}</h3>${pill('info', 'On bench')}</div>
      <p class="sub">You are registered as a bench / replacement player for ${esc(s.name)}. If a player has to withdraw due to an emergency, a host can bring you into a team from this pool.</p>
      <div class="row"><button type="button" class="ghost danger" data-act="benchwithdraw">Leave replacement bench</button></div>
    </div>`;
  }
  const formHtml = ui.benchJoining
    ? `<form data-form="benchjoin" class="cfg entform">
        <details class="entrules"><summary><b>Season rules</b></summary><div class="rulesbody">${rulesHtml(seasonRulesMd())}</div></details>
        <details class="entrules"><summary><b>Auction rules</b></summary><div class="rulesbody">${auctionHtml()}</div></details>
        <label class="fld chk"><input type="checkbox" name="accept" required> I have read and accept the rules</label>
        <div class="row"><button>Join replacement bench</button><button type="button" class="ghost" data-act="benchcancel">Cancel</button></div>
      </form>`
    : `<div class="row"><button type="button" data-act="benchopen">Register as bench / replacement player</button></div>`;
  return `<div class="card bench-card">
    <div class="row sp"><h3>Replacement bench · ${esc(s.name)}</h3>${pill('warn', 'Registration closed')}</div>
    <p class="sub">Main registration for ${esc(s.name)} is closed, but you can still sign up as a bench / replacement player. Players on the bench often get a chance to step in if someone has to withdraw due to an emergency.</p>
    ${formHtml}
  </div>`;
}

// Entrant list: hidden when signed out. Signed-in non-hosts see Name and registration date/time (IST) only; hosts see all columns.
export function entrantList() {
  if (!me || !LG || !EN.list.length) return '';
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

// Pre-auction registered-players pool table for hosts: checkbox, Reg #, Name, SPL rating, Seeding/Pot, Lichess, Chess.com, Telegram, Email.
export function hostPoolTableHtml(pool) {
  if (!pool.length) return '<p class="note">No players have registered for this season yet.</p>';
  const lock = seedFrozen() || teamsSet() ? ' disabled' : '';
  const sortBy = ui.poolSort || 'pos';
  const sorted = [...pool].sort((a, b) => {
    if (sortBy === 'rating') return (a.rating == null) - (b.rating == null) || (b.rating ?? 0) - (a.rating ?? 0) || a.pos - b.pos;
    if (sortBy === 'selected') return (b.selected ? 1 : 0) - (a.selected ? 1 : 0) || a.pos - b.pos;
    return a.pos - b.pos;
  });
  const rows = sorted.map(r => {
    const src = r.source ? esc(R.SEED_SOURCES[r.source] || r.source) : 'None';
    const vol = r.captain_pick === 'yes' ? 'Captain' : r.captain_pick === 'asked' ? 'Captain (asked)'
      : r.captain_volunteer ? 'Captain vol.' : r.host_volunteer ? 'Host vol.' : '';
    const sub = [vol, r.selected_override === true ? 'Manually checked' : r.selected_override === false ? 'Manually unchecked' : ''].filter(Boolean).join(' · ');
    const seedCell = r.selected
      ? `#${r.rank ?? '–'} ${potPill(r)}${r.base_price != null ? `<small>${lakh(r.base_price)}</small>` : ''}`
      : '<span class="pill">Waitlist</span>';
    const trCls = [r.is_me && 'mine', !r.selected && 'waitrow'].filter(Boolean).join(' ');
    return `<tr${trCls ? ` class="${trCls}"` : ''}>
      <td><label class="chk-cell"><input type="checkbox" data-act="enttoggle" data-id="${esc(r.person_id)}"${r.selected ? ' checked' : ''}${lock} aria-label="Include ${esc(r.name)}"></label></td>
      <td>${r.pos}</td>
      <td class="wrap">${esc(r.name)}${r.is_me ? ' (you)' : ''}${sub ? `<small>${esc(sub)}</small>` : ''}</td>
      <td><b>${r.rating ?? '–'}</b>${r.provisional ? pv : ''}<small>${src}</small></td>
      <td>${seedCell}</td>
      <td>${esc(r.lichess)}</td>
      <td>${esc(r.chesscom || '–')}</td>
      <td>${r.telegram ? '@' + esc(r.telegram.replace(/^@/, '')) : '–'}</td>
      <td class="wrap">${esc(r.email || '–')}</td>
    </tr>`;
  }).join('');
  return `<div class="row pool-bar"><span class="sub">Sort:</span>
    ${[['pos', 'Reg #'], ['rating', 'SPL rating'], ['selected', 'Checked first']].map(([k, lab]) =>
      `<button type="button" class="ghost sm${sortBy === k ? ' on' : ''}" data-act="poolsort" data-sort="${k}">${lab}</button>`).join('')}
  </div>
  <div class="scroll"><table class="tg"><thead><tr>
    <th>In</th><th>Reg #</th><th>Name</th><th>SPL rating</th><th>Seeding</th><th>Lichess</th><th>Chess.com</th><th>Telegram</th><th>Email</th>
  </tr></thead><tbody>${rows}</tbody></table></div>`;
}

// Setup → Entries & player pool (hosts of the season).
export function entriesBox() {
  const s = LG.season, t = s.nTeams ?? 0, k = s.teamSize, set = teamsSet(), fr = seedFrozen();
  const open = entriesOpen(), closed = entriesClosedNow(), dis = set ? ' disabled' : '', shapeDis = set || fr ? ' disabled' : '';
  const pool = EN.pool || [], unentered = EN.unentered || [], list = EN.list || [], n = pool.length || list.length;
  const checkedCount = pool.length ? pool.filter(r => r.selected).length : list.filter(r => r.status === 'in').length;
  const anyOverride = pool.some(r => r.selected_override != null);
  const plan = R.teamExpansionPlan(n, checkedCount, t, k, s.declinedTeams);
  const dlParts = istDateTimeParts(s.entriesCloseAt);
  const dlText = s.entriesCloseAt ? `${dlParts.date} ${dlParts.time} IST` : 'Not set';
  const e = entryCounts();
  const statusLabel = open ? (s.entriesCloseAt ? `open until ${dlText}` : 'open')
    : closed ? (s.entriesCloseAt && !s.entriesClosedAt ? `closed automatically (${dlText})` : 'closed') : 'not open yet';

  const capCls = t > 0 && checkedCount === plan.cap ? 'st-ok' : (plan.expandOptions.length || plan.matchCheckedTeams) ? 'st-warn' : (t > 0 && checkedCount !== plan.cap ? 'st-bad' : 'st-info');
  const capBar = t > 0
    ? `<div class="stats capbar">
        <span class="${capCls}">Checked: ${checkedCount} / ${plan.cap} (${t} teams × ${k})</span>
        <span class="st-info">Registered: ${n}</span>
        <span>Waitlist: ${Math.max(n - checkedCount, 0)}</span>
      </div>`
    : `<div class="stats capbar"><span class="st-info">Registered: ${n}</span><span>Planned teams: not set</span></div>`;

  let banner = '';
  if (!set && t > 0) {
    if (plan.matchCheckedTeams) {
      const m = plan.matchCheckedTeams;
      banner = `<div class="notice info"><p><b>${checkedCount} players checked</b> — fits <b>${m} teams</b> (${m} × ${k})${m % 2 ? ' · odd team count: 1 bye/round' : ''}.</p>
        <div class="row"><button type="button" data-act="entsetteams" data-n="${m}"${shapeDis}>Set to ${m} teams (${checkedCount} players)</button></div></div>`;
    } else if (plan.expandOptions.length && !plan.dismissed) {
      const shown = plan.expandOptions.slice(0, 3);
      const last = plan.expandOptions[plan.expandOptions.length - 1];
      if (!shown.some(o => o.teams === last.teams)) shown.push(last);
      banner = `<div class="notice info"><p><b>${n} players registered</b> — enough for <b>up to ${plan.maxTeams} teams</b> (currently ${t} teams / ${plan.cap} players; +${plan.extra} extra).</p>
        <div class="row">${shown.map(o => `<button type="button" data-act="entsetteams" data-n="${o.teams}"${shapeDis}>Expand to ${o.teams} teams (+${o.added}, ${o.players} players${o.odd ? ', odd: 1 bye/round' : ''})</button>`).join('')}${open ? `<button type="button" class="ghost" data-act="entdecline"${dis}>Keep ${t} teams</button>` : ''}</div></div>`;
    } else if (plan.nearNext) {
      banner = `<div class="notice info"><p><b>${n} players registered</b> — just <b>${plan.toNextTeam} more</b> needed to form <b>${t + 1} teams</b> (${(t + 1) * k} players).</p></div>`;
    }
  }

  const lower = Array.from({ length: Math.max(t - 4, 0) }, (_, i) => 4 + i), pre = Math.min(Math.max(Math.floor(n / k), 4), t - 1);
  const picked = ui.hostAddPid ? unentered.find(x => x.person_id === ui.hostAddPid) : null;
  const addFormHtml = ui.hostAdd && !set ? `<form class="card cfg" data-form="hostaddentry">
    <h4>Add player as host</h4>
    <p class="sub">${closed ? 'Entries are closed for self-registration, so hosts add late players here.' : 'Add a player directly to this season.'}</p>
    ${unentered.length ? `<label class="fld">Pick already registered account (optional)<select name="existing_person" data-act="hostaddpick"><option value="">— Enter new player below —</option>${unentered.map(p => `<option value="${esc(p.person_id)}"${ui.hostAddPid === p.person_id ? ' selected' : ''}>${esc(p.name)} (${esc(p.lichess)}${p.email ? ' · ' + esc(p.email) : ''})</option>`).join('')}</select></label>` : ''}
    ${picked ? `<p class="notice info">Selected: <b>${esc(picked.name)}</b> · Lichess <code>${esc(picked.lichess)}</code> · Chess.com <code>${esc(picked.chesscom || '–')}</code> · Email ${esc(picked.email || '–')}</p>` : `
    <label class="fld">Name<input name="name" required autocomplete="off"></label>
    <label class="fld">Email<input name="email" type="email" required autocomplete="off" autocapitalize="none"></label>
    <label class="fld">Lichess ID<input name="lichess" required pattern="[A-Za-z0-9_\\-]{2,30}" autocomplete="off" autocapitalize="none" spellcheck="false"></label>
    <label class="fld">Chess.com ID (optional)<input name="chesscom" pattern="[A-Za-z0-9_\\-]{3,25}" autocomplete="off" autocapitalize="none" spellcheck="false"></label>
    <label class="fld">Telegram username (optional)<input name="telegram" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="@username"></label>`}
    <label class="fld chk"><input type="checkbox" name="captain" data-act="tick"> Volunteer as captain</label>
    <label class="fld chk"><input type="checkbox" name="host" data-act="tick"> Volunteer as host</label>
    <div class="row"><button${shapeDis}>Add player</button><button type="button" class="ghost" data-act="hostaddtoggle">Cancel</button></div></form>` : '';

  const entBadge = t > 0 ? [checkedCount === plan.cap ? 'ok' : 'warn', `${checkedCount} / ${plan.cap}`] : ['info', `${n} registered`];
  const entBody = `<p class="sub">Players self-register until the closing date (or manual close). Checked players (default: first ${t} × ${k} = ${t * k}) enter seeding and the auction; unchecked players stay on the waitlist.</p>
  <div class="stats"><span class="${open ? 'st-ok' : closed ? 'st-info' : 'st-warn'}">Entries: ${esc(statusLabel)}</span><span class="st-pri">Planned teams: ${t || 'not set'}</span><span>${k} players per team</span><span>Closing date: ${esc(dlText)}</span></div>
  ${capBar}
  ${fr && !set ? '<p class="notice warn">Ratings are frozen. Unfreeze ratings in Seeding before toggling player checkboxes, changing team count, or adding players.</p>' : ''}
  ${set ? '<p class="notice info">The teams are set. The number of teams and the entries are fixed.</p>' : ''}
  ${banner}
  ${e.short && lower.length && !set ? `<form class="row" data-form="reduceteams"><label class="fld">Reduce teams to<select name="n"${shapeDis}>${lower.map(x => `<option value="${x}"${x === pre ? ' selected' : ''}>${x} teams</option>`).join('')}</select></label><button${shapeDis}>Reduce teams</button></form>` : ''}
  <form class="row" data-form="entdeadline">
    <label class="fld">Closing date (IST)<input type="date" name="close_date" value="${esc(dlParts.date)}"${dis}></label>
    <label class="fld">Closing time (IST)<input type="time" name="close_time" value="${esc(dlParts.time)}"${dis}></label>
    <button class="ghost"${dis}>${s.entriesCloseAt ? 'Extend / save closing date' : 'Set closing date'}</button>
    ${s.entriesCloseAt ? `<button type="button" class="ghost" data-act="entdeadclear"${dis}>Clear date</button>` : ''}
  </form>
  <div class="row">
    ${open ? `<button class="ghost" data-act="entclose"${dis}>Close entries</button>` : `<button data-act="entopen"${dis}${t ? '' : ' disabled'}>${closed ? 'Open entries again' : 'Open entries'}</button>`}
    ${!set ? `<button type="button" class="ghost" data-act="hostaddtoggle"${shapeDis}>${ui.hostAdd ? 'Hide add player' : '+ Add player (host)'}</button>` : ''}
    ${!set ? `<button type="button" class="ghost" data-act="imptoggle"${shapeDis}>${ui.imp ? 'Hide import' : 'Import players (CSV or sheet)'}</button>` : ''}
    ${n && !fr && !set ? `<button type="button" class="ghost" data-act="seedfetch">Fetch ratings (all entrants)</button>` : ''}
    ${anyOverride && !fr && !set ? `<button type="button" class="ghost" data-act="entreset">Reset checkboxes to first ${plan.cap}</button>` : ''}
    <button class="ghost" data-act="entexport">Download entries (TSV)</button>
  </div>
  ${addFormHtml}
  ${ui.imp && !set ? importHtml(shapeDis) : ''}
  ${pool.length ? hostPoolTableHtml(pool) : entrantList()}`;
  return suSection('su-entries', 'su-entries', 'su-entries', 'entries', 'Entries &amp; player pool', entBadge, !fr && !set, !!(ui.imp || ui.hostAdd), entBody);
}

// Bulk import of players (host). Paste, file or Google Sheet -> Check rows (format, duplicates, Lichess) -> Import.
// Each valid row goes through host_add_entry, the same server check as the single Add player form.
const IMP_DUP = ['This email is in the season already.', 'This Lichess ID is in the season already.'];
export function importHtml(dis) {
  const rows = ui.impRows, good = rows ? rows.filter(p => !p.errors.length && !p.result) : [];
  const st = p => p.result ? (p.result === 'Added' ? '<span class="ok">Added</span>' : `<span class="bad">${esc(p.result)}</span>`)
    : p.errors.length ? `<span class="bad">${p.errors.map(esc).join(' ')}</span>` : '<span class="ok">Ready</span>';
  const dup = p => p.errors.length > 0 && p.errors.every(x => IMP_DUP.includes(x)), already = rows ? rows.filter(dup) : [], bad = rows ? rows.filter(p => p.errors.length && !dup(p)) : [];
  const why = {}; bad.forEach(p => p.errors.forEach(x => { why[x] = (why[x] || 0) + 1; }));
  const prev = rows ? `<div class="stats"><span>${rows.length} rows</span><span>${good.length} ready</span>${already.length ? `<span>${already.length} already in the season</span>` : ''}<span>${bad.length} with errors</span>${rows.some(p => p.result) ? `<span>${rows.filter(p => p.result === 'Added').length} added</span>` : ''}</div>
    ${rows.length && already.length === rows.length ? '<p class="notice info">All rows are in the season already. Nothing new to import.</p>' : ''}
    ${bad.length ? `<p class="sub">Errors: ${Object.entries(why).map(([x, n]) => `${esc(x.replace(/\.$/, ''))} (${n})`).join(', ')}.</p>` : ''}
    ${ui.impLiErr ? `<p class="notice warn">Lichess did not answer (${esc(ui.impLiErr)}). The Lichess IDs are not checked.</p>` : ''}
    ${ui.impStale ? '<p class="notice warn">The rows changed. Select Check rows again.</p>' : ''}
    <div class="scroll"><table class="tg"><thead><tr><th>Line</th><th>Name</th><th>Email</th><th>Lichess</th><th>Chess.com</th><th>Volunteer</th><th>Check</th></tr></thead><tbody>${rows.map(p =>
      `<tr><td>${p.line}</td><td class="wrap">${esc(p.name)}</td><td class="wrap">${esc(p.email || '–')}</td><td>${esc(p.lichess)}</td><td>${esc(p.chesscom || '–')}</td><td>${p.captain ? 'Captain' : p.host ? 'Host' : '–'}</td><td class="wrap">${st(p)}</td></tr>`).join('')}</tbody></table></div>
    <p class="note">Rows with errors are left out. Fix them in the source and select Check rows again.</p>
    <div class="row"><button type="button" data-act="impgo"${dis}${good.length && !ui.impStale ? '' : ' disabled'}>Import ${good.length} player${good.length === 1 ? '' : 's'}</button></div>` : '';
  return `<div class="card imp"><h4>Import players</h4>
    <p class="sub">Paste rows from a sheet, pick a CSV or TSV file, or load a Google Sheet. Columns: Name, Email, Lichess, Chess.com, Telegram, Captain, Host. With a header row that uses these names, the columns can be in any order. Without a header row, use this order. Name and Lichess are required. Email is optional: a player without one registers later with the same Lichess ID, and the app links the account then. Captain and Host take yes or stay empty. The entries download (TSV) imports as it is.</p>
    <form class="row" data-form="impsheet"><label class="fld">Google Sheet link (share it as Anyone with the link can view)<input name="url" type="url" value="${esc(ui.impUrl || '')}" autocomplete="off" placeholder="https://docs.google.com/spreadsheets/d/…"></label><button class="ghost">Load sheet</button></form>
    <label class="fld">CSV or TSV file<input type="file" accept=".csv,.tsv,.txt,text/csv,text/plain,text/tab-separated-values" data-act="impfile"></label>
    <form data-form="impcheck"><label class="fld">Rows<textarea id="imptext" name="text" rows="8" spellcheck="false" placeholder="Name, Email, Lichess, Chess.com, Telegram, Captain, Host">${esc(ui.impText || '')}</textarea></label>
      <div class="row"><button>Check rows</button><button type="button" class="ghost" data-act="impx">Cancel</button></div></form>
    ${prev}</div>`;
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

export { lakh };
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
  return `<span class="pill p${esc(pot)}">${esc(pot)}</span>${isS ? ' <span class="pill stier" title="S tier">S</span>' : ''}`;
};
export const capCell = r => (r.captain_pick === 'yes' ? '<span class="pill ok">Captain</span>' : r.captain_pick === 'asked' ? '<span class="pill warn">Asked</span>'
  : r.captain_pick === 'no' ? '<span class="pill bad">Declined</span>' : r.captain_volunteer ? '<small>Volunteer</small>' : '');

// The seeding table. host = true adds the action column (override, pick or remove captain).
export function seedTableHtml(host) {
  if (!SD.table.length) return '<p class="note">No players are in yet.</p>';
  const lock = seedLocked() ? ' disabled' : '', cols = host ? 11 : 10;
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
    const liCell = r.lichess ? `<a href="https://lichess.org/@/${encodeURIComponent(r.lichess)}" target="_blank" rel="noopener">${esc(r.lichess)}</a>` : '–';
    return `<tr${r.is_me ? ' class="mine"' : ''}><td>${r.rank}</td><td class="wrap">${esc(r.name)}${r.is_me ? ' (you)' : ''}</td><td>${liCell}</td><td>${rawCell(r, 'li_rapid', 'li_blitz', r.li_rapid_prov, r.li_blitz_prov)}</td>
      <td>${rawCell(r, 'cc_rapid', 'cc_blitz', r.cc_rapid_rd >= 110, r.cc_blitz_rd >= 110)}</td><td><b>${r.rating ?? '–'}</b>${r.provisional ? pv : ''}</td>
      <td>${src}${r.override_reason ? `<small>${esc(r.override_reason)}</small>` : ''}</td><td>${potPill(r)}</td><td>${lakh(r.base_price)}${bpNote}</td><td>${capCell(r)}</td>${act}</tr>${form}`;
  }).join('');
  return `<div class="scroll"><table class="tg"><thead><tr><th>#</th><th>Name</th><th>Lichess ID</th><th>Lichess rapid / blitz</th><th>Chess.com rapid / blitz</th><th>True rating</th><th>Source</th><th>Pot</th><th>Base</th><th>Captain</th>${host ? '<th></th>' : ''}</tr></thead><tbody>${rows}</tbody></table></div>
  <p class="note">P = provisional (Lichess flag; Chess.com rating deviation 110 or more). Base price in lakh: 8L = 8,00,000. S = top Pot A tier.</p>`;
}

// Season-by-season participating players list (Name, Lichess ID, Base price) for every signed-in registrant, phone-friendly.
export function seasonPlayersSection() {
  if (!me || !seasons.length) return '';
  const st = { setup: '<span class="pill warn">Upcoming</span>', active: '<span class="pill ok">In progress</span>', completed: '<span class="pill info">Completed</span>' };
  const blocks = seasons.map(s => {
    const entry = SP[s.id];
    const key = 'sp:' + s.id;
    const defOpen = s.id === LG?.season?.id;
    const open = ui.open[key] ?? defOpen;
    const body = seasonPlayersBody(entry, s);
    const cnt = entry?.rows ? `<span class="pill sp-cnt">${entry.rows.length} player${entry.rows.length === 1 ? '' : 's'}</span>` : '';
    return `<details class="sp-sec" data-k="${esc(key)}" data-sp="${esc(s.id)}"${open ? ' open data-init="1"' : ''}><summary><span class="sp-title"><b>${esc(s.name)}</b> ${st[s.status] || ''}</span>${cnt}</summary><div class="sp-body">${body}</div></details>`;
  }).join('');
  return `<h3>Players by season</h3><p class="sub">Participating players, Lichess IDs and base prices for each season. Select a season to view its players.</p>${blocks}`;
}

// Captain charge = season wallet − team wallet of the captain's group (seed_teams, migration 037).
const chargeOf = t => { const s = LG?.season || {}, ab = 'AB'.includes(t.pot), w = ab ? s.walletAb : s.walletCd, tw = ab ? t.wallet_ab : t.wallet_cd;
  return w == null || tw == null ? null : w - tw; };

export function seedTeamsHtml() {
  if (!SD.teams.length) return '<p class="note">No captain has accepted yet. A team exists for each accepted captain.</p>';
  const cell = (w, r) => { const bad = w != null && (r == null || w < r); return `<td${bad ? ' class="neg"' : ''}>${lakh(w)}</td><td>${r == null ? 'none' : lakh(r)}</td>`; };
  return `<div class="scroll"><table class="tg"><thead><tr><th>Team</th><th>Captain</th><th>Pot</th><th>Base</th><th>Charge</th><th>Wallet A/B</th><th>Reserve A/B</th><th>Wallet C/D</th><th>Reserve C/D</th></tr></thead><tbody>${SD.teams.map(t =>
    `<tr><td>${t.team}</td><td>${esc(t.name)}</td><td>${esc(t.pot)}</td><td>${lakh(t.base_price)}</td><td>${lakh(chargeOf(t))}</td>${cell(t.wallet_ab, t.reserve_ab)}${cell(t.wallet_cd, t.reserve_cd)}</tr>`).join('')}</tbody></table></div>
  <p class="note">Charge = the captain's base price × the market multiplier of his group (teams × group wallet ÷ base-price total of the group), rounded to a bid step, and capped so the wallet still covers the start reserve (never below his base price). It comes out of his group's wallet. Reserve = the money the team must keep for its open slots at the start (the max bid rule). Red = the wallet is below the reserve.</p>`;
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
  if (!LG || LG.season.status !== 'setup' || !SD.table.length) return '';
  const s = LG.season;
  return `<details data-k="seeding"${ui.open.seeding ? ' open' : ''}><summary><b>Seeding · ${esc(s.name)}</b></summary>
    <p class="sub">${seedFrozen() ? `Ratings frozen ${esc(istTime(s.seedFrozenAt))} IST.` : 'Ratings are not frozen yet: the numbers can still change.'}</p>${offsetsLine()}${seedTableHtml(false)}
    <h4>Teams at the auction start</h4>${seedTeamsHtml()}<h4>Start check</h4>${seedCheckHtml()}<h4>Seeding log</h4>${seedLogHtml()}</details>`;
}

// Home: a player who is asked to captain answers here.
export function captainCard() {
  if (!LG) return '';
  const r = LG.season.status === 'setup' ? SD.table.find(x => x.is_me) : null, s = LG.season;
  if (!r || !['asked', 'yes'].includes(r.captain_pick)) return '';
  const info = `Your rank is ${r.rank}, pot ${r.pot}, base price ${lakh(r.base_price)}. A captain pays his base price × the market multiplier of his group, out of that group's wallet.`;
  if (r.captain_pick === 'asked') return `<div class="card entry"><h3>You are asked to captain ${esc(s.name)}</h3><p class="sub">${esc(info)}</p>
    <div class="row"><button data-act="capyes">Accept</button><button class="ghost" data-act="capno">Decline</button></div></div>`;
  return `<div class="card entry"><h3>You are a captain of ${esc(s.name)}</h3><p class="sub">${esc(info)} You can still decline until the teams are set.</p>
    <div class="row"><button class="ghost" data-act="capno">Decline</button></div></div>`;
}

// Setup → Seeding (hosts).
export function seedBox() {
  const s = LG.season, n = SD.table.length, closed = entriesClosedNow(), set = seedLocked(), fr = seedFrozen(), dis = set ? ' disabled' : '';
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
  const bv = ui.bpVals || {}, warn = ui.bpWarn;
  const bpHtml = !set && ui.bpBulk && n ? `<form class="card bulk-ov" data-form="seedbulkbp"><h4>Bulk base price</h4>
    <p class="sub">Type a new base price in lakh for each player you want to change (4.5 = 4,50,000). Leave a row empty to keep its price. Tick Band to go back to the rank band. Rank and pot come from the seeding, with the rating overrides.</p>
    <label class="fld">Reason for all changes (optional, public in the seeding log)<input name="reason" maxlength="200" autocomplete="off" value="${esc(ui.bpReason || '')}"></label>
    <div class="scroll"><table class="tg"><thead><tr><th>#</th><th>Name</th><th>Pot</th><th>Band</th><th>Now</th><th>New (lakh)</th><th>Band</th></tr></thead><tbody>${SD.table.map(r =>
      `<tr><td>${r.rank}</td><td class="wrap">${esc(r.name)}</td><td>${esc(r.pot || '–')}</td><td>${lakh(r.band_price)}</td><td>${lakh(r.base_price)}${r.base_price_override != null ? ' *' : ''}</td><td><input name="bp:${esc(r.person_id)}" type="number" min="0.05" step="0.05" inputmode="decimal" value="${esc(bv[r.person_id]?.v ?? '')}" aria-label="New base price for ${esc(r.name)}"></td><td><input type="checkbox" name="bb:${esc(r.person_id)}"${bv[r.person_id]?.band ? ' checked' : ''}${r.base_price_override == null ? ' disabled' : ''} aria-label="Band price for ${esc(r.name)}"></td></tr>`).join('')}</tbody></table></div>
    <p class="note">* = an override is set now.</p>
    ${warn ? `<div class="notice warn" role="alert"><p><b>A lower seed costs more than a higher seed.</b> Check these prices:</p><ul>${warn.map(x =>
      `<li>Rank ${x.rank} ${esc(x.name)} (${lakh(x.price)}) costs more than rank ${x.above.rank} ${esc(x.above.name)} (${lakh(x.above.price)}).</li>`).join('')}</ul><p>Select Apply anyway to keep these prices, or change them.</p></div>` : ''}
    <div class="row"><button>${warn ? 'Check again' : 'Apply base prices'}</button>${warn ? '<button data-do="anyway">Apply anyway</button>' : ''}<button type="button" class="ghost" data-act="seedbulkbpx">Cancel</button></div></form>` : '';
  const seedBadge = [fr ? 'ok' : 'warn', fr ? `Frozen · ${n}` : `${n} in`];
  const seedBody = `<p class="sub">Seeding gives each player who is in the season a true rating on the Lichess rapid scale, then a rank, a pot and a base price. Fetch the ratings, close the entries, then freeze the ratings. Pick the captains and set the wallets. Host rating actions are logged in the public seeding log.</p>
  ${set ? '<p class="notice info">The teams are set. Seeding is fixed.</p>' : ''}
  <div class="stats"><span class="st-vio">${n} players in</span><span class="${fr ? 'st-ok' : 'st-warn'}">Ratings: ${fr ? `frozen ${esc(istTime(s.seedFrozenAt))} IST` : 'not frozen'}</span><span class="${closed ? 'st-info' : 'st-warn'}">Entries: ${closed ? 'closed' : 'not closed'}</span></div>
  <div class="row"><button class="ghost" data-act="seedfetch"${dis}${fr || !n ? ' disabled' : ''}>Fetch ratings</button>${statsButtons()}${fr ? '' : `<button data-act="seedfreeze"${dis}${closed && n ? '' : ' disabled'}>Freeze ratings</button>`}${!set && n ? `<button type="button" class="ghost" data-act="seedbulkov">${ui.seedBulk ? 'Hide bulk override' : 'Bulk rating override'}</button><button type="button" class="ghost" data-act="seedbulkbp">${ui.bpBulk ? 'Hide bulk base price' : 'Bulk base price'}</button>` : ''}</div>
  ${statsProgress()}${bulkHtml}${bpHtml}
  ${!fr && !closed ? '<p class="note">Close the entries first. Then you can freeze the ratings.</p>' : ''}${ui.seedMsg ? `<p class="notice info">${esc(ui.seedMsg)}</p>` : ''}
  ${fr ? `<form class="row" data-form="seedunfreeze"><label class="fld">Reason to unfreeze (public)<input name="reason" required minlength="5" maxlength="200" autocomplete="off"></label><button class="ghost"${dis}>Unfreeze</button></form>` : ''}
  ${offsetsLine()}${seedTableHtml(true)}`;
  const walletsSet = s.walletAb != null && s.walletCd != null;
  const walletBadge = walletsSet ? ['ok', `${w(s.walletAb + s.walletCd)}L · ${w(s.walletAb)}L/${w(s.walletCd)}L`] : ['warn', 'Not set'];
  const walletsBody = `<form class="cfg" data-form="seedset">
    ${'ABCD'.split('').map((c, i) => `<label class="fld">Pot ${c} size (empty = ${def[i]})<input name="pot${c}" type="number" min="0" step="1" inputmode="numeric" value="${ps[i] ?? ''}" placeholder="${def[i]}"${dis}></label>`).join('')}
    <label class="fld">S-tier players in Pot A (count, 0 = none)<input name="stier" type="number" min="0" step="1" inputmode="numeric" value="${s.sTierCount ?? 0}"${dis}></label>
    <div class="bands"><p class="sub">Base price by rank. The last row covers every rank that is left. Prices in lakh (8 = 8,00,000).</p>${bandRows}
      <div class="row"><button type="button" class="ghost sm" data-act="seedbandadd"${dis}>Add band</button><button type="button" class="ghost sm" data-act="seedbanddel"${dis}${bands.length < 2 ? ' disabled' : ''}>Remove band</button></div></div>
    <label class="fld">Purse per team (lakh)<input name="purse" type="number" min="0" step="0.25" inputmode="decimal" value="${!walletsSet ? '' : w(s.walletAb + s.walletCd)}"${dis}></label>
    <label class="fld">Wallet A/B (lakh)<input name="wab" type="number" min="0" step="0.25" inputmode="decimal" value="${w(s.walletAb)}"${dis}></label>
    <label class="fld">Wallet C/D (lakh) = purse − wallet A/B<input name="wcd" type="number" readonly tabindex="-1" value="${w(s.walletCd)}"></label>
    <div class="row"><button type="button" class="ghost sm" data-act="seedsuggest"${dis}>Suggest split</button></div>
    <p class="note">You choose the purse and the split. The two wallets always add up to the purse. Suggest split divides the purse in proportion to the base prices of each group.</p>
    <div class="row"><button${dis}>Save pots, prices and wallets</button></div></form>`;
  const passN = SD.check.filter(c => c.ok).length, totN = SD.check.length;
  const readyPill = totN ? `<span class="pill ${passN === totN ? 'ok' : 'warn'}">${passN}/${totN} Pass</span>` : '';
  const readyCard = suCard('su-ready', 'su-ready', 'ready', 'Auction readiness', readyPill,
    `<h4>Teams at the auction start</h4>${seedTeamsHtml()}<h4>Start check</h4>${seedCheckHtml()}${auctionSetup()}`);
  const logBadge = ['', `${SD.log.length} ${SD.log.length === 1 ? 'entry' : 'entries'}`];
  return suSection('su-seeding', 'su-seeding', 'su-seeding', 'seeding', 'Seedings', seedBadge, closed && !set, !!(ui.seedBulk || ui.bpBulk || ui.seedOv || ui.seedMsg), seedBody)
    + suSection('su-wallets', 'su-wallets', 'su-wallets', 'wallets', 'Pot, base prices and wallets', walletBadge, fr && !set && !walletsSet, !!ui.bands, walletsBody)
    + readyCard
    + suSection('su-seedlog', 'su-seedlog', 'su-log', 'log', 'Seeding logs', logBadge, false, false, seedLogHtml());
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
    const src = EN.pool?.length ? EN.pool : SD.table;
    const ps = src.map(r => ({ person_id: r.person_id, lichess: r.lichess, chesscom: r.chesscom })), sid = LG.season.id;
    el.textContent = 'Fetching… (Chess.com is read one player at a time)'; el.disabled = true;
    return act(async () => {
      const got = store.demo ? await store.demoRatings(ps) : await fetchSeedRatings(ps);
      const n = await store.seedSaveRatings(sid, got.rows);
      if (LG.season.id !== sid) return;   // the season changed during the fetch: the message is not for this one
      ui.seedMsg = `${n} players saved.${got.missing.length ? ` No rating on Lichess or Chess.com: ${got.missing.join(', ')}. Enter an override with a reason.` : ''}`;
    }, 'Ratings fetched.');
  }
  if (a === 'seedfreeze') {
    if (!confirmTwice(el, 'Freezes the ratings and the offsets.')) return;
    return act(() => store.seedFreeze(LG.season.id, true), 'Ratings frozen.');
  }
  if (a === 'seedov' || a === 'seedovx') { ui.seedOv = a === 'seedov' ? el.dataset.id : null; render(); return; }
  if (a === 'seedbulkov' || a === 'seedbulkovx') { ui.seedBulk = a === 'seedbulkov' ? !ui.seedBulk : false; render(); return; }
  if (a === 'seedbulkbp' || a === 'seedbulkbpx') { ui.bpBulk = a === 'seedbulkbp' ? !ui.bpBulk : false; ui.bpVals = null; ui.bpWarn = null; ui.bpReason = ''; render(); return; }
  if (a === 'imptoggle' || a === 'impx') { ui.imp = a === 'imptoggle' ? !ui.imp : false; if (!ui.imp) { ui.impText = ''; ui.impRows = null; ui.impUrl = ''; } render(); return; }
  if (a === 'impgo') {
    const rows = (ui.impRows || []).filter(p => !p.errors.length && !p.result);
    if (ui.impStale) { say('The rows changed. Select Check rows again.', true); render(); return; }
    if (!rows.length || !confirmTwice(el, `Adds ${rows.length} player${rows.length === 1 ? '' : 's'} to the season entries.`)) return;
    // The season can change while a long action runs: every step uses the season it started in.
    const sid = LG.season.id, sname = LG.season.name, rulesHash = EN.hash;
    return act(async () => {
      for (const p of rows) {
        try { await store.hostAddEntry(sid, { ...p, rulesHash }); p.result = 'Added'; }
        catch (x) { p.result = x.message || String(x); }
      }
      const ok = rows.filter(p => p.result === 'Added').length;
      // The season can change during the import: then the message names the season it was for.
      const where = LG.season.id === sid ? '' : ` to ${sname}`;
      say(ok === rows.length ? `${ok} player${ok === 1 ? '' : 's'} added${where}.` : `${ok} of ${rows.length} players added${where}. See the Check column for the others.`, ok !== rows.length);
    });
  }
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
  if (a === 'benchopen' || a === 'benchcancel') { ui.benchJoining = a === 'benchopen'; render(); return; }
  if (a === 'benchwithdraw') {
    if (!confirmTwice(el, `Leave the replacement bench for ${LG.season.name}?`)) return;
    return act(() => store.withdrawBench(LG.season.id), `You left the replacement bench for ${LG.season.name}.`);
  }
  if (a === 'entopen') return act(async () => {
    const sid = LG.season.id;
    await store.setEntries(sid, true);
    const note = store.notifySeasonOpen ? await store.notifySeasonOpen(sid) : null;
    if (note?.ok) {
      const parts = [];
      if (note.emailsSent > 0) parts.push(`${note.emailsSent} email${note.emailsSent === 1 ? '' : 's'}`);
      if (note.telegramSent) parts.push('Telegram');
      say(parts.length ? `Entries are open. Notification sent (${parts.join(' + ')}).` : 'Entries are open.');
    } else if (note?.reason) {
      say(`Entries are open. (Notification not sent: ${note.reason})`);
    } else {
      say('Entries are open.');
    }
  });
  if (a === 'entclose') {
    if (!confirmTwice(el, 'Closing fixes the team count and the players.')) return;
    return act(() => store.setEntries(LG.season.id, false), 'Entries are closed. Pending entrants now wait.');
  }
  if (a === 'entapprove') return act(() => store.setTeamCount(LG.season.id, (LG.season.nTeams ?? 0) + 1), `Team ${(LG.season.nTeams ?? 0) + 1} is approved.`);
  if (a === 'entsetteams') return act(() => store.setTeamCount(LG.season.id, +el.dataset.n), `Season set to ${el.dataset.n} teams.`);
  if (a === 'entdecline') return act(() => store.declineTeam(LG.season.id), 'The extra team is declined. Those entrants wait.');
  if (a === 'entreset') return act(() => store.resetEntrySelection(LG.season.id), 'Checkboxes reset to registration order.');
  if (a === 'entdeadclear') return act(() => store.setEntriesDeadline(LG.season.id, null, false), 'Closing date cleared.');
  if (a === 'hostaddtoggle') { ui.hostAdd = !ui.hostAdd; if (!ui.hostAdd) ui.hostAddPid = ''; render(); return; }
  if (a === 'poolsort') { ui.poolSort = el.dataset.sort || 'pos'; render(); return; }
  if (a === 'entexport') return act(downloadEntries);
}

export function change(a, el) {
  if (a === 'enttoggle') {
    return act(() => store.setEntrySelected(LG.season.id, el.dataset.id, !!el.checked),
      el.checked ? 'Player checked in pool.' : 'Player moved to waitlist.');
  }
  if (a === 'hostaddpick') {
    ui.hostAddPid = el.value || '';
    render();
  }
  if (a === 'impfile') {
    const f = el.files?.[0];
    if (!f) return;
    if (f.size > 1e6) { say('The file is larger than 1 MB. Import at most a few hundred rows at a time.', true); render(); return; }
    return f.text().then(t => { ui.impText = t; ui.impRows = null; ui.impStale = false; say(`Read ${f.name}. Select Check rows.`); render(); });
  }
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
  if (k === 'impsheet') {
    ui.impUrl = (v.url || '').trim();
    const url = sheetCsvUrl(ui.impUrl);
    if (!url) { say('Paste the link of a Google Sheet (https://docs.google.com/spreadsheets/d/…).', true); return render(); }
    return act(async () => {
      let t;
      try { const res = await fetch(url); if (!res.ok) throw new Error(); t = await res.text(); } catch { t = null; }
      if (t == null || /^\s*</.test(t)) throw new Error('Could not read the sheet. Share it as Anyone with the link can view, or download it as CSV and pick the file.');
      ui.impText = t; ui.impRows = null; ui.impStale = false;
    }, 'Sheet loaded. Select Check rows.');
  }
  if (k === 'impcheck') {
    ui.impText = v.text || '';
    const src = EN.pool?.length ? EN.pool : EN.list || [];
    const known = { emails: new Set(src.map(r => (r.email || '').toLowerCase()).filter(Boolean)), lichess: new Set(src.map(r => (r.lichess || '').toLowerCase()).filter(Boolean)) };
    const rows = readPlayers(parseTable(ui.impText), known);
    if (!rows.length) { say('Paste at least one row, pick a file or load a sheet.', true); return render(); }
    ui.impRows = rows; ui.impStale = false; ui.impLiErr = '';
    return act(async () => {
      try {
        const { missing, closed } = await lichessStatus(rows.filter(p => !p.errors.length).map(p => p.lichess));
        rows.forEach(p => {
          if (missing.has(p.lichess)) p.errors.push('Lichess has no account with this ID.');
          else if (closed.has(p.lichess)) p.errors.push('This Lichess account is closed.');
        });
      } catch (x) { ui.impLiErr = x.message || String(x); }
    }, `${rows.filter(p => !p.errors.length).length} of ${rows.length} rows are ready.${rows.some(p => p.errors.length && p.errors.every(x => IMP_DUP.includes(x))) ? ` ${rows.filter(p => p.errors.length && p.errors.every(x => IMP_DUP.includes(x))).length} already in the season.` : ''}`);
  }
  if (k === 'seedbulkbp') {
    const vals = {}, changes = [];
    for (const r of SD.table) {
      const raw = (v['bp:' + r.person_id] || '').trim(), band = !!v['bb:' + r.person_id];
      if (raw || band) vals[r.person_id] = { v: raw, band };
      if (band) { if (r.base_price_override != null) changes.push({ r, price: null }); continue; }
      if (!raw) continue;
      const price = Math.round(+raw * 1e5);
      if (!(price > 0)) { say(`${r.name}: a base price must be above 0.`, true); return render(); }
      if (price !== r.base_price || r.base_price_override == null) changes.push({ r, price });
    }
    ui.bpVals = vals; ui.bpReason = (v.reason || '').trim();
    if (!changes.length) { ui.bpWarn = null; say('No base price changes to save.', true); return render(); }
    const ch = new Map(changes.map(c => [c.r.person_id, c.price ?? c.r.band_price]));
    const inv = priceInversions(SD.table.map(r => ({ rank: r.rank, name: r.name, price: ch.has(r.person_id) ? ch.get(r.person_id) : r.base_price })));
    const same = JSON.stringify(inv) === JSON.stringify(ui.bpWarn);
    if (inv.length && !(e?.submitter?.dataset.do === 'anyway' && same)) { ui.bpWarn = inv; say('Check the seed order of the prices.', true); return render(); }
    const sid = LG.season.id, why = ui.bpReason || null;
    return act(async () => {
      for (const c of changes) await store.seedBasePriceOverride(sid, c.r.person_id, c.price, why, true);
      ui.bpBulk = false; ui.bpVals = null; ui.bpWarn = null; ui.bpReason = '';
    }, `${changes.length} base price${changes.length === 1 ? '' : 's'} saved.`);
  }
  if (k === 'benchjoin') {
    if (form.elements.accept && !v.accept) { say('Tick "I have read and accept the rules" first.', true); return render(); }
    return act(async () => { await store.joinBench(LG.season.id, EN.hash); ui.benchJoining = false; },
      `You are now on the replacement bench for ${LG.season.name}.`);
  }
  if (k === 'entdeadline') {
    const iso = istToIso(v.close_date, v.close_time || '23:59');
    if (!iso) { say('Pick a closing date.', true); return render(); }
    const wasOpen = entriesOpen(), openNow = new Date(iso).getTime() > Date.now();
    const sid = LG.season.id;
    return act(async () => {
      await store.setEntriesDeadline(sid, iso, openNow);
      if (openNow && !wasOpen && store.notifySeasonOpen) {
        const note = await store.notifySeasonOpen(sid);
        if (note?.ok) {
          const parts = [];
          if (note.emailsSent > 0) parts.push(`${note.emailsSent} email${note.emailsSent === 1 ? '' : 's'}`);
          if (note.telegramSent) parts.push('Telegram');
          say(parts.length ? `Closing date saved and entries opened. Notification sent (${parts.join(' + ')}).` : 'Closing date saved and entries opened.');
          return;
        }
        if (note?.reason) { say(`Closing date saved and entries opened. (Notification not sent: ${note.reason})`); return; }
      }
      say(openNow ? 'Closing date saved and entries opened.' : 'Closing date saved.');
    });
  }
  if (k === 'hostaddentry') {
    const pid = (v.existing_person || ui.hostAddPid || '').trim();
    if (!pid && !store.demo && !e?.lichessOk) {   // a new player: the Lichess ID must be an open account
      return lichessProblem(v.lichess).then(p => { if (p) { say(p, true); toast(); return; } submit(k, form, v, Object.assign(e || {}, { lichessOk: true })); });
    }
    return act(async () => {
      await store.hostAddEntry(LG.season.id, pid
        ? { personId: pid, captain: !!v.captain, host: !!v.host, rulesHash: EN.hash }
        : { name: v.name, email: v.email, lichess: v.lichess, chesscom: v.chesscom, telegram: v.telegram, captain: !!v.captain, host: !!v.host, rulesHash: EN.hash });
      ui.hostAdd = false; ui.hostAddPid = '';
    }, 'Player added to season entries.');
  }
  if (k === 'seedunfreeze') return act(() => store.seedFreeze(LG.season.id, false, v.reason), 'Ratings unfrozen.');
  if (k === 'seedset') {
    const def = R.defaultPots(SD.table.length), raw = 'ABCD'.split('').map(c => v['pot' + c]);
    const pots = raw.every(x => x === '' || x == null) ? null : raw.map((x, i) => (x === '' ? def[i] : +x));
    const bands = readBands(form);
    if (bands.some(([to, p]) => (to !== null && !Number.isFinite(to)) || !Number.isFinite(p))) { say('Fill in every rank and price of the bands.', true); return render(); }
    const wal = x => (x === '' || x == null ? null : Math.round(+x * 1e5));
    const purse = wal(v.purse), wab = wal(v.wab);
    if ((purse == null) !== (wab == null)) { say('Enter both the purse and wallet A/B, or leave both empty.', true); return render(); }
    if (purse != null && wab > purse) { say('Wallet A/B cannot be more than the purse.', true); return render(); }
    const wcd = purse == null ? null : purse - wab;   // the wallets always add up to the purse
    const sTier = v.stier === '' || v.stier == null ? null : Math.max(0, Math.round(+v.stier));
    return act(async () => { await store.seedSettings(LG.season.id, pots, bands.map(([to, p]) => [to, Math.round(p * 1e5)]), wab, wcd, sTier); ui.bands = null; }, 'Pots, prices and wallets saved.');
  }
}
