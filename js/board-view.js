// HTML of the auction board. Pure functions of the auction_board answer; every text from outside goes through esc().
import { esc, lakh, colorIdx } from './fmt.js';
import { renderProfileCard, profileFromStats } from './player-profile.js';

const POTS = ['A', 'B', 'C', 'D'];
const HOW = { captain: 'Captain', bid: 'Bid', auto: 'Auto-sale', pick: 'Pick', timeout: 'Pick (time out)' };

export function model(d) {
  const a = d.auction, ids = d.teams.map(t => t.team_id);
  const byId = new Map(d.teams.map(t => [t.team_id, t]));
  const half = Math.max(1, Math.floor((d.season.team_size || 6) / 2));
  const total = d.sales.length + d.unsold.length;
  const state = a.status === 'done' ? 'done' : a.status === 'ready' ? 'ready' : a.status === 'paused' ? 'paused'
    : a.phase === 'pick' ? 'pick' : a.lot_state === 'bidding' ? 'bidding' : a.lot_state === 'closed' && a.lot_result === 'nobid' ? 'unsold' : 'between';
  const leader = a.phase !== 'pick' && a.lot_state === 'bidding' ? a.lot_leader : null;
  return { d, a, byId, half, total, state, leader, ci: id => colorIdx(id, ids), name: id => byId.get(id)?.name || '?' };
}

export const phaseName = a => (a.status === 'done' ? 'Auction complete' : a.phase === 'r1' ? 'Round 1' : a.phase === 'r2' ? 'Round 2' : 'Pick round');
const STATE_NAME = { ready: 'Waiting to start', bidding: 'Bidding open', between: 'Between lots', unsold: 'No bid', pick: 'Picking', paused: 'Paused', done: 'Final' };

// The team badge: the initials of the name, so colour is never the only signal.
export const initials = name => {
  const w = String(name || '?').replace(/^Team\s+/i, '').split(/\s+/).filter(Boolean);
  return (w.length > 1 ? w[0][0] + w[w.length - 1][0] : (w[0] || '?').slice(0, 2)).toUpperCase();
};
const badge = (M, id) => `<i class="bdg c${M.ci(id)}" aria-hidden="true">${esc(initials(M.name(id)))}</i>`;
const potTag = (M, p) => {
  const s = p.pot === 'A' && M.d.season.s_tier_count > 0 && p.rank != null && p.rank <= M.d.season.s_tier_count;
  return `<span class="pot pot${esc(p.pot)}">Pot ${esc(p.pot)}</span>${s ? '<span class="pot stier">S tier</span>' : ''}`;
};
const player = (M, id, name, cls = '') => `<button type="button" class="plink ${cls}" data-player="${esc(id)}" data-k="p-${esc(id)}">${esc(name)}</button>`;
// Long prices (18.75L) get a smaller size, so they stay in their box.
const fit = v => ({ 4: ' len4', 5: ' len5' }[lakh(v).length - 1] || (lakh(v).length > 6 ? ' len6' : ''));
const money = v => (v == null ? '–' : `${esc(lakh(v).slice(0, -1))}<small>L</small>`);

export function header(M) {
  const { a, d } = M, sold = d.sales.length;
  const backHref = d.season?.slug ? `./#/${encodeURIComponent(d.season.slug)}/auction` : './';
  return `<a class="back" href="${backHref}">← Back</a><div class="brand"><img src="img/spl-logo.svg" alt="" width="40" height="40"><div><h1>${esc(d.season.name)} auction</h1>
    <p>${esc(phaseName(a))}${a.status !== 'done' && a.phase !== 'pick' && a.lot_no ? `, lot ${a.lot_no}` : ''}</p></div></div>
    <p class="status s-${M.state}"><i aria-hidden="true"></i>${esc(STATE_NAME[M.state])}</p>
    <div class="prog"><p><b>${sold}</b> of ${M.total} sold, ${esc(lakh(d.total_spend))} spent</p>
    <div class="meter" role="progressbar" aria-label="Players sold" aria-valuemin="0" aria-valuemax="${M.total}" aria-valuenow="${sold}"><i style="width:${M.total ? (100 * sold / M.total).toFixed(1) : 0}%"></i></div></div>`;
}

// The clock: digits and a rank of 15 squares that empties. tick() in board.js fills them.
const clock = label => `<div class="clock" data-clock><p class="lbl">${label}</p><p class="digits" data-digits>–</p>
  <div class="squares" aria-hidden="true">${'<i></i>'.repeat(15)}</div></div>`;

// "Strong in long games: 61% after move 40": the TV view shows it up to the number.
const tagText = s => { const m = /^(.*?\d+%)(.+)$/s.exec(String(s ?? '')); return m ? `${esc(m[1])}<span class="tail">${esc(m[2])}</span>` : esc(s); };

export function statsPanel(row) {
  if (!row) return '';
  const r = row.ratings || {}, s = row.summary || {}, sc = s.score;
  const rt = [['Lichess rapid', r.lichess?.rapid], ['Lichess blitz', r.lichess?.blitz], ['Chess.com rapid', r.chesscom?.rapid], ['Chess.com blitz', r.chesscom?.blitz]]
    .filter(x => x[1]?.r != null)
    .map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v.r)}${v.best != null ? `<small>best ${esc(v.best)}</small>` : ''}</dd></div>`).join('');
  const ph = [['By move 20', s.phases?.short_le20], ['Moves 21–40', s.phases?.mid_21_40], ['Move 41 on', s.phases?.end_41_plus]]
    .filter(x => x[1]?.g).map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(Math.round(v.score_pct))}%<small>${esc(v.g)} games</small></dd></div>`).join('');
  const recent = (row.recent || []).slice(0, 8).map(g => {
    const res = ['w', 'd', 'l'].includes(g.result) ? g.result : 'd', tip = `${{ w: 'Win', d: 'Draw', l: 'Loss' }[res]} with ${g.colour || '?'} against ${g.opp || '?'}${g.opp_rating ? ` (${g.opp_rating})` : ''}${g.opening ? `, ${g.opening}` : ''}`;
    return `<li class="r-${res}" tabindex="0" data-tip="${esc(tip)}" aria-label="${esc(tip)}">${res.toUpperCase()}</li>`;
  }).join('');
  const tags = (row.tags || []).slice(0, 4).map(t => `<li class="${t.good ? 'good' : 'bad'}"><span aria-hidden="true">${t.good ? '▲' : '▼'}</span><span class="vh">${t.good ? 'Strength' : 'Weakness'}: </span><span>${tagText(t.text)}</span></li>`).join('');
  return `<div class="pstats">${rt ? `<dl class="ratings">${rt}</dl>` : ''}
    ${sc ? `<div class="score"><p>${esc(s.total_games ?? sc.w + sc.d + sc.l)} games, ${esc(Math.round(sc.score_pct))}% score<span class="tail">: ${esc(sc.w)} won, ${esc(sc.d)} drawn, ${esc(sc.l)} lost</span></p>
      <div class="wdl" aria-hidden="true"><i class="r-w" style="flex:${+sc.w || 0}"></i><i class="r-d" style="flex:${+sc.d || 0}"></i><i class="r-l" style="flex:${+sc.l || 0}"></i></div></div>` : ''}
    ${ph ? `<dl class="phases">${ph}</dl>` : ''}${recent || tags ? `<div class="form">${recent ? `<ul class="recent" aria-label="Recent games, newest first">${recent}</ul>` : ''}${tags ? `<ul class="tags">${tags}</ul>` : ''}</div>` : ''}</div>`;
}

const lastSale = M => M.d.sales[M.d.sales.length - 1];

export function stage(M, stats) {
  const { a, d } = M, lot = d.lot;
  if (M.state === 'ready') {
    return `<div class="waiting"><p class="huge">The auction starts soon</p><p class="sub">${d.teams.length} teams, ${d.unsold.length} players in the pool. The host opens the first lot.</p>
      <ul class="potrow">${potCells(M)}</ul></div>`;
  }
  if (a.phase === 'pick' && M.state !== 'done') return pickStage(M);
  if (!lot) return `<div class="waiting"><p class="huge">${M.state === 'paused' ? 'Auction paused' : 'Waiting for the first lot'}</p><p class="sub">The host opens the next player.</p></div>`;
  const closed = a.lot_state === 'closed', sold = closed && a.lot_result !== 'nobid';
  const owner = sold ? d.sales.find(x => x.person_id === lot.person_id) : null;
  const tid = sold ? owner?.team_id : a.lot_leader, price = sold ? owner?.price : a.lot_price;
  const priceLabel = sold ? (a.lot_result === 'auto' ? 'Auto-sale at base price' : 'Sold for') : closed ? 'Not sold' : price == null ? 'Opening price' : 'Current bid';
  const who = tid ? `<p class="leader">${badge(M, tid)}<span><small>${sold ? 'Bought by' : 'Leading'}</small>${esc(M.name(tid))}</span></p>`
    : `<p class="leader none"><span><small>${closed ? (a.phase === 'r1' ? 'Comes back in Round 2' : 'Goes to the pick round') : 'No bid yet'}</small>${closed ? 'No bid' : 'Who opens?'}</span></p>`;
  return `${a.phase === 'r2' ? '<p class="banner r2">Round 2: players who had no bid</p>' : ''}${M.state === 'paused' ? '<p class="banner paused">Paused by the host</p>' : ''}
    <div class="onblock"><p class="lbl">${closed ? 'Last lot' : 'On the block'}</p><h2>${player(M, lot.person_id, lot.name)}</h2>
      <p class="meta">${potTag(M, lot)}<span>Rank ${esc(lot.rank)}</span><span>Rating ${esc(lot.rating ?? '–')}</span><span>Base ${esc(lakh(lot.base))}</span></p></div>
    <div class="board-row"><div class="pricebox${tid ? ' c' + M.ci(tid) : ''}"><p class="lbl">${priceLabel}</p>
        <p class="price${fit(closed && !sold ? lot.base : price ?? lot.base)}">${money(closed && !sold ? lot.base : price ?? lot.base)}</p>${who}</div>
      ${closed ? `<div class="clock idle"><p class="lbl">Next player</p><p class="wait">Waiting for the host</p></div>` : clock(M.state === 'paused' ? 'Clock stopped' : 'Seconds left')}</div>
    ${stats ? statsPanel(stats) : ''}`;
}

export function profileStage(profile) {
  return profile ? renderProfileCard(profile) : '';
}

function pickStage(M) {
  const { a, d } = M, tid = a.pick_order?.[a.pick_turn - 1], order = a.pick_order || [];
  const last = lastSale(M);
  return `${M.state === 'paused' ? '<p class="banner paused">Paused</p>' : '<p class="banner pick">Pick round: teams take players at base price</p>'}
    <div class="board-row"><div class="pricebox${tid ? ' c' + M.ci(tid) : ''}"><p class="lbl">${tid ? `Pick ${a.pick_no}, on the clock` : 'No team can pick'}</p>
      <p class="picker">${tid ? badge(M, tid) + esc(M.name(tid)) : 'The host checks the wallets'}</p>
      ${last ? `<p class="sub">Last: ${esc(last.name)} to ${esc(M.name(last.team_id))}, ${esc(lakh(last.price))}</p>` : ''}</div>
      ${tid ? clock(M.state === 'paused' ? 'Clock stopped' : 'Seconds to pick') : ''}</div>
    <ol class="order" aria-label="Pick order">${order.map(id => `<li class="${id === tid ? 'now' : ''}"${id === tid ? ' aria-current="step"' : ''}>${badge(M, id)}<span>${esc(M.name(id))}</span></li>`).join('')}</ol>
    <div class="left"><h3>${d.unsold.length} players left</h3><ul>${d.unsold.slice(0, 18).map(u => `<li><i class="pdot pot${esc(u.pot)}">${esc(u.pot)}</i>${player(M, u.person_id, u.name)}<b>${esc(lakh(u.base))}</b></li>`).join('')}
      ${d.unsold.length > 18 ? `<li class="more">and ${d.unsold.length - 18} more</li>` : ''}</ul></div>`;
}

// Bid by bid: one column per bid, in the colour of the team, with its initials and the price.
export function chart(M) {
  const bids = [...M.d.bids].reverse(), lot = M.d.lot, max = 14;
  if (M.a.phase === 'pick' || !lot) return '';
  if (!bids.length) return `<h3>Bidding, lot ${M.a.lot_no}</h3><p class="empty">No bid yet. Opening price ${esc(lakh(lot.base))}.</p>`;
  const shown = bids.slice(-max), top = shown[shown.length - 1].amount;
  const floor = Math.max(0, shown[0].amount - Math.max((top - shown[0].amount) * 0.35, 25000));
  const h = v => (18 + 82 * (v - floor) / (top - floor || 1)).toFixed(1);
  return `<h3>Bidding, lot ${M.a.lot_no}<small>${bids.length} bid${bids.length === 1 ? '' : 's'}${bids.length > max ? `, last ${max} shown` : ''}</small></h3>
    <ol class="steps">${shown.map((b, i) => {
      const n = bids.length - shown.length + i + 1, tip = `Bid ${n}: ${M.name(b.team_id)}, ${lakh(b.amount)}`;
      return `<li class="c${M.ci(b.team_id)}${i === shown.length - 1 ? ' hi' : ''}" tabindex="0" data-k="bid-${n}" data-tip="${esc(tip)}" aria-label="${esc(tip)}">
        <span class="col"><span class="v">${esc(lakh(b.amount))}</span><span class="bar" style="height:${h(b.amount)}%"></span></span><span class="who">${esc(initials(M.name(b.team_id)))}</span></li>`;
    }).join('')}</ol>`;
}

export function feed(M, n = 8) {
  if (M.a.phase === 'pick' || M.state === 'ready' || M.state === 'done') {
    const rows = M.d.sales.slice(-n).reverse();
    if (M.state === 'ready') {
      const top = [...M.d.unsold].sort((a, b) => a.rank - b.rank).slice(0, Math.max(n, 8));
      return `<h3>Top of the pool</h3><ol class="feed">${top.map(u => `<li><i class="pdot pot${esc(u.pot)}">${esc(u.pot)}</i><span class="nm">${player(M, u.person_id, u.name)}</span><small>${esc(u.rating ?? '–')}</small><b>${esc(lakh(u.base))}</b></li>`).join('')}</ol>`;
    }
    return `<h3>Latest sales</h3><ol class="feed">${rows.map(s => `<li>${badge(M, s.team_id)}<span class="nm">${player(M, s.person_id, s.name)}</span><b>${esc(lakh(s.price))}</b></li>`).join('') || '<li class="empty">No sale yet.</li>'}</ol>`;
  }
  const bids = M.d.bids.slice(0, n);
  const lotHead = M.a.lot_no ? ` · Lot ${esc(M.a.lot_no)}` : '';
  const bidCount = `<small>${M.d.bids.length} bid${M.d.bids.length === 1 ? '' : 's'}</small>`;
  return `<h3><span>Live bids${lotHead}</span>${bidCount}</h3><ol class="feed feed-scroll">${bids.map((b, i) => {
    const cap = M.byId.get(b.team_id)?.captain;
    const who = cap ? `${esc(cap)}` : esc(b.by || '');
    return `<li class="${i ? '' : 'first'}">${badge(M, b.team_id)}<span class="nm">${esc(M.name(b.team_id))}${who ? `<small class="cap">${who}</small>` : ''}</span><small class="by">${esc(b.by)}</small><b>${esc(lakh(b.amount))}</b></li>`;
  }).join('') || '<li class="empty">Waiting for the first bid.</li>'}</ol>`;
}

const slots = (M, t) => [['A/B', 0], ['C/D', 2]].map(([g, i]) => {
  const n = (t.cnt[i] || 0) + (t.cnt[i + 1] || 0);
  return `<span class="slots" role="img" aria-label="${g} ${n} of ${M.half} filled">${g}<span class="pips">${Array.from({ length: M.half }, (_, k) => `<i class="${k < n ? 'on' : ''}"></i>`).join('')}</span><b>${n}/${M.half}</b></span>`;
}).join('');

export function teams(M) {
  const bidding = M.a.lot_state === 'bidding' && M.a.phase !== 'pick' && M.state !== 'done';
  const pickId = M.a.phase === 'pick' ? M.a.pick_order?.[M.a.pick_turn - 1] : null;
  return M.d.teams.map(t => {
    const spent = t.start_ab + t.start_cd - t.wallet_ab - t.wallet_cd, purse = t.start_ab + t.start_cd;
    const lead = t.team_id === M.leader, turn = t.team_id === pickId;
    return `<article class="team c${M.ci(t.team_id)}${lead || turn ? ' lead' : ''}"><button type="button" class="tbtn" data-team="${esc(t.team_id)}" data-k="t-${esc(t.team_id)}" aria-label="${esc(t.name)}: squad and wallets"></button>
      <header>${badge(M, t.team_id)}<h4>${esc(t.name)}</h4>${lead ? '<em>Leads</em>' : turn ? '<em>Picks</em>' : ''}</header>
      <p class="wallets"><span><small>A/B left</small><strong>${money(t.wallet_ab)}</strong></span><span><small>C/D left</small><strong>${money(t.wallet_cd)}</strong></span>
        ${bidding ? `<span class="max${t.max_bid == null ? ' no' : ''}"><small>Max bid</small><strong>${t.max_bid == null ? 'Out' : money(t.max_bid)}</strong></span>` : `<span><small>Spent</small><strong>${money(spent)}</strong></span>`}</p>
      <p class="slotrow">${slots(M, t)}</p>
      <div class="meter" title="Spent ${esc(lakh(spent))}"><i style="width:${purse ? (100 * spent / purse).toFixed(1) : 0}%"></i></div>
      <ul class="squad">${t.players.map(p => `<li><i class="pdot pot${esc(p.pot)}">${esc(p.pot)}</i><span>${esc(p.name)}</span><b>${p.how === 'captain' ? 'C' : esc(lakh(p.price))}</b></li>`).join('')}</ul></article>`;
  }).join('');
}

const topSales = (M, n) => [...M.d.sales].sort((a, b) => b.price - a.price).slice(0, n);
export function topBuys(M, n = 5) {
  return `<h3>Top buys</h3><ol class="feed">${topSales(M, n).map((s, i) => `<li><span class="rk">${i + 1}</span>${badge(M, s.team_id)}<span class="nm">${player(M, s.person_id, s.name)}</span><b>${esc(lakh(s.price))}</b></li>`).join('') || '<li class="empty">No sale yet.</li>'}</ol>`;
}

const potCells = M => M.d.pots.map(p => `<li class="pot${esc(p.pot)}"><span>Pot ${esc(p.pot)}</span><b>${p.left}</b><small>left</small></li>`).join('');
export const pots = M => `<h3>Players left</h3><ul class="potrow">${potCells(M)}</ul>`;

const spentOf = t => t.start_ab + t.start_cd - t.wallet_ab - t.wallet_cd;
export function spend(M) {
  const rows = [...M.d.teams].sort((a, b) => spentOf(b) - spentOf(a) || a.idx - b.idx), max = Math.max(1, ...M.d.teams.map(t => t.start_ab + t.start_cd));
  return `<h3>Spend by team</h3><ul class="hbars">${rows.map(t => `<li class="c${M.ci(t.team_id)}" tabindex="0" data-k="sp-${esc(t.team_id)}" data-tip="${esc(`${t.name}: ${lakh(spentOf(t))} spent, ${lakh(t.wallet_ab + t.wallet_cd)} left`)}">
    <span class="nm">${esc(t.name)}</span><span class="track"><i style="width:${(100 * spentOf(t) / max).toFixed(1)}%"></i></span><b>${esc(lakh(spentOf(t)))}</b></li>`).join('')}</ul>`;
}

export function records(M) {
  const s = M.d.sales;
  if (!s.length) return '';
  const best = (list, f) => list.reduce((m, x) => (f(x) > f(m) ? x : m));
  const dear = best(s, x => x.price), jump = best(s, x => x.price - x.base), rated = best(s, x => x.rating ?? 0);
  const spender = best(M.d.teams, spentOf), saver = best(M.d.teams, t => t.wallet_ab + t.wallet_cd);
  const card = (k, v, sub) => `<li><p class="lbl">${k}</p><b>${v}</b><span>${sub}</span></li>`;
  const sale = x => `${esc(x.name)}, ${esc(M.name(x.team_id))}`;
  return `<ul class="records">${card('Costliest buy', money(dear.price), sale(dear))}${card('Biggest jump over base', money(jump.price - jump.base), sale(jump))}
    ${card('Highest rated buy', esc(rated.rating ?? '–'), sale(rated))}${card('Biggest spender', money(spentOf(spender)), esc(spender.name))}
    ${card('Most money left', money(saver.wallet_ab + saver.wallet_cd), esc(saver.name))}${card('Total spent', money(M.d.total_spend), `${s.length} players`)}</ul>`;
}

export const SORTS = { lot: ['Lot', x => x.lot_no ?? 1e9], name: ['Player', x => x.name.toLowerCase()], pot: ['Pot', x => x.pot], rating: ['Rating', x => x.rating ?? 0],
  base: ['Base', x => x.base], price: ['Price', x => x.price], team: ['Team', x => x.team.toLowerCase()], how: ['How', x => x.how] };
export function salesTable(M, q) {
  const all = M.d.sales.map(s => ({ ...s, team: M.name(s.team_id) }));
  const text = (q.text || '').trim().toLowerCase(), val = SORTS[q.sort][1];
  const rows = all.filter(s => (!q.team || s.team_id === q.team) && (!q.pot || s.pot === q.pot) && (!text || `${s.name} ${s.team}`.toLowerCase().includes(text)))
    .sort((a, b) => { const x = val(a), y = val(b); return (x < y ? -1 : x > y ? 1 : 0) * q.dir; });
  const head = Object.entries(SORTS).map(([k, [t]]) => `<th aria-sort="${k === q.sort ? (q.dir > 0 ? 'ascending' : 'descending') : 'none'}"><button type="button" data-sort="${k}" data-k="s-${k}">${t}${k === q.sort ? (q.dir > 0 ? ' ↑' : ' ↓') : ''}</button></th>`).join('');
  return `<table><thead><tr>${head}</tr></thead><tbody>${rows.map(s => `<tr><td>${['pick', 'timeout'].includes(s.how) ? '–' : s.lot_no ?? '–'}</td><td>${player(M, s.person_id, s.name)}</td><td><i class="pdot pot${esc(s.pot)}">${esc(s.pot)}</i></td><td>${esc(s.rating ?? '–')}</td><td>${esc(lakh(s.base))}</td>
    <td><b>${esc(lakh(s.price))}</b></td><td>${badge(M, s.team_id)}<span class="tname">${esc(s.team)}</span></td><td>${esc(HOW[s.how] || s.how)}</td></tr>`).join('') || `<tr><td colspan="8" class="empty">${all.length ? 'No sale matches these filters.' : 'No sale yet.'}</td></tr>`}</tbody></table>
    <p class="sub">${rows.length} of ${all.length} sales</p>`;
}
export const filterOptions = M => ({
  team: `<option value="">All teams</option>${M.d.teams.map(t => `<option value="${esc(t.team_id)}">${esc(t.name)}</option>`).join('')}`,
  pot: `<option value="">All pots</option>${POTS.map(p => `<option value="${p}">Pot ${p}</option>`).join('')}`,
});

export function teamDetail(M, id) {
  const t = M.byId.get(id);
  if (!t) return '';
  const open = [['A/B', 0], ['C/D', 2]].map(([g, i]) => `${g}: ${Math.max(0, M.half - t.cnt[i] - t.cnt[i + 1])} open`).join(', ');
  return `<h2>${badge(M, id)}${esc(t.name)}</h2><p class="sub">Captain ${esc(t.captain)}. ${open}.</p>
    <dl class="facts"><div><dt>A/B left</dt><dd>${esc(lakh(t.wallet_ab))} of ${esc(lakh(t.start_ab))}</dd></div><div><dt>C/D left</dt><dd>${esc(lakh(t.wallet_cd))} of ${esc(lakh(t.start_cd))}</dd></div>
    <div><dt>Spent</dt><dd>${esc(lakh(spentOf(t)))}</dd></div><div><dt>Max bid now</dt><dd>${t.max_bid == null ? (M.a.lot_state === 'bidding' ? 'Cannot bid' : '–') : esc(lakh(t.max_bid))}</dd></div><div><dt>Average rating</dt><dd>${esc(t.avg_rating ?? '–')}</dd></div></dl>
    <table><thead><tr><th>Player</th><th>Pot</th><th>Rating</th><th>Price</th></tr></thead><tbody>${t.players.map(p => `<tr><td>${player(M, p.person_id, p.name)}</td><td><i class="pdot pot${esc(p.pot)}">${esc(p.pot)}</i></td><td>${esc(p.rating ?? '–')}</td><td>${p.how === 'captain' ? 'Captain' : esc(lakh(p.price))}</td></tr>`).join('')}</tbody></table>`;
}

export function playerDetail(M, id, stats, profile = null) {
  const d = M.d, sale = d.sales.find(x => x.person_id === id), un = d.unsold.find(x => x.person_id === id), lot = d.lot?.person_id === id ? d.lot : null;
  const cap = d.teams.find(t => t.captain_id === id), inTeam = d.teams.find(t => t.players.some(p => p.person_id === id));
  const p = sale || un || lot || inTeam?.players.find(x => x.person_id === id);
  if (!p) return '';
  const facts = [['Pot', p.pot], ['Rank', p.rank], ['Rating', p.rating], ['Base price', p.base != null ? lakh(p.base) : null],
    ['Price', sale ? lakh(sale.price) : null], ['Team', sale ? M.name(sale.team_id) : inTeam?.name], ['How', sale ? HOW[sale.how] || sale.how : cap ? 'Captain' : lot && M.a.lot_state === 'bidding' ? 'On the block' : un ? 'Not sold yet' : null]]
    .filter(x => x[1] != null).map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join('');
  const card = profile ? renderProfileCard(profile) : stats ? renderProfileCard(profileFromStats(p, stats)) : '';
  return `<h2>${esc(p.name)}</h2><dl class="facts">${facts}</dl>${card}${statsPanel(stats)}`;
}

// The sold / no bid / picked moment.
export function moment(M, ev) {
  if (ev.kind === 'unsold') return `<div class="mbox unsold"><p class="word">No bid</p><p class="mname">${esc(ev.name)}</p><p class="sub">${M.a.phase === 'r1' ? 'Comes back in Round 2.' : 'Goes to the pick round.'}</p></div>`;
  const s = ev.sale, word = s.how === 'pick' || s.how === 'timeout' ? 'Picked' : 'Sold';
  return `<div class="mbox c${M.ci(s.team_id)}"><p class="word">${word}</p><p class="mname">${esc(s.name)}</p>
    <p class="mteam">${badge(M, s.team_id)}${esc(M.name(s.team_id))}</p><p class="mprice">${money(s.price)}</p>${s.how === 'auto' ? '<p class="sub">Auto-sale: only this team could take the player.</p>' : ''}</div>`;
}

// What happened between two answers that deserves a moment. prev = null on the first load.
export function eventOf(prev, d, serverNow) {
  const a = d.auction, fresh = a.lot_closed_at && serverNow - Date.parse(a.lot_closed_at) < 4000;
  const nobid = a.lot_state === 'closed' && a.lot_result === 'nobid' && d.lot;
  if (prev) {
    const had = new Set(prev.sales.map(x => x.person_id)), added = d.sales.filter(x => !had.has(x.person_id));
    if (added.length) return { kind: 'sale', sale: added[added.length - 1] };
    const p = prev.auction;
    return nobid && (p.lot_no !== a.lot_no || p.lot_state !== 'closed') ? { kind: 'unsold', name: d.lot.name } : null;
  }
  if (!fresh) return null;
  if (nobid) return { kind: 'unsold', name: d.lot.name };
  const sale = d.sales.find(x => x.person_id === a.lot_person);
  return sale && a.lot_state === 'closed' ? { kind: 'sale', sale } : null;
}
