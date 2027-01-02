// Module player-stats (migration 040): the stats card for bidders and the host's "Fetch player stats" run.
import { fetchPlayerStats } from '../chess-stats.js';
import { store, LG, SD, EN, AU } from './state.js';
import { $, esc, ui } from './core.js';
import { render } from './ui-shell.js';

// Loaded once per season and kept: the auction poll and a new lot never ask again. asked = IDs already requested.
export const PS = { sid: null, rows: new Map(), asked: new Set(), missing: false };

const reset = sid => Object.assign(PS, { sid, rows: new Map(), asked: new Set(), missing: false });

export async function statsLoad() {
  if (!store?.playerStats || !LG) return;
  const sid = LG.season.id;
  if (PS.sid !== sid) reset(sid);
  const st = AU.sid === sid ? AU.st : null;
  const ids = [...new Set([...Object.keys(LG.pm || {}), ...[...SD.table, ...(EN.pool || []), ...(EN.list || []),
    ...(st ? [...st.teams.flatMap(t => t.players), ...st.unsold, ...(st.lot ? [st.lot] : [])] : [])].map(x => x.person_id)])].filter(id => id && !PS.asked.has(id));
  if (PS.missing || !ids.length) return;
  ids.forEach(id => PS.asked.add(id));
  try {
    const rows = await store.playerStats(ids);
    if (PS.sid !== sid) return;
    PS.missing = !!rows.missing;
    rows.forEach(r => PS.rows.set(r.person_id, r));
    const el = document.activeElement, typing = !!el?.closest?.('#app') && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
    // Only the screens that show stats. At start-up this can answer before the route is read: a render then would
    // put the default screen into the address and lose the one the person opened.
    if ((rows.length || PS.missing) && ['auction', 'setup'].includes(ui.view) && !typing && !ui.formDirty) render();
  } catch { ids.forEach(id => PS.asked.delete(id)); /* bidding goes on without stats; the next reload tries again */ }
}

// ------------------------------------------------------------------ card

// Stored values come from a host's browser: numbers are shown only when they are numbers, text always through esc().
const num = v => (typeof v === 'number' && Number.isFinite(v) ? String(v) : '–');
const pct = v => (typeof v === 'number' && Number.isFinite(v) ? v + '%' : '–');
const list = v => (Array.isArray(v) ? v : []);
const SITE = { lichess: 'Lichess', chesscom: 'Chess.com' };
const RES = { w: ['W', 'Win', 'ok'], d: ['D', 'Draw', ''], l: ['L', 'Loss', 'bad'] };
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = t => { const d = new Date(t || NaN); return Number.isNaN(d.getTime()) ? '' : `${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
const safeUrl = u => (/^https:\/\/(lichess\.org|www\.chess\.com)\//.test(u || '') ? u : null);

const ratingList = r => ['lichess', 'chesscom'].flatMap(site => ['rapid', 'blitz'].map(k => {
  const x = r?.[site]?.[k];
  return x ? `<span>${SITE[site]} ${k} <b>${num(x.r)}${x.prov ? '?' : ''}</b></span>` : '';
})).join('');

export const hasStats = id => {
  const x = PS.sid === LG?.season.id ? PS.rows.get(id) : null;
  return !!x && (x.summary?.total_games > 0 || !!ratingList(x.ratings));
};

function allStats(x) {
  const s = x.summary || {}, c = s.castling || {}, pr = s.my_promotions || {}, sh = s.piece_share_pct || {}, ph = s.phases || {};
  const group = (title, rows) => `<h5>${title}</h5><dl>${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>`;
  const phase = k => { const p = ph[k] || {}; return `${num(p.g)} games · W ${num(p.w)} D ${num(p.d)} L ${num(p.l)} · score ${pct(p.score_pct)} · ${pct(p.share_pct)} of games`; };
  const records = ['rapid', 'blitz'].map(k => { const y = x.ratings?.chesscom?.[k]; return y ? [`Chess.com ${k}`, `best ${num(y.best)} · all time W ${num(y.w)} D ${num(y.d)} L ${num(y.l)}`] : null; }).filter(Boolean);
  const lich = ['rapid', 'blitz'].map(k => { const y = x.ratings?.lichess?.[k]; return y ? [`Lichess ${k}`, `${num(y.games)} rated games${y.prov ? ' · provisional' : ''}`] : null; }).filter(Boolean);
  return group('Game length (moves)', [['Average', num(s.avg_moves)], ['Median', num(s.median_moves)], ['20 or fewer', phase('short_le20')], ['21 to 40', phase('mid_21_40')], ['41 or more', phase('end_41_plus')], ['50 or more', phase('deep_50_plus')], ['King moves after move 40', `${num(s.king_moves_per_endgame)} per long game`]])
    + group('Castling', [['Short (O-O)', `${num(c.oo)} games · move ${num(s.avg_castle_oo_move)}`], ['Long (O-O-O)', `${num(c.ooo)} games · move ${num(s.avg_castle_ooo_move)}`], ['Not castled', `${num(c.none)} games`], ['Opposite sides', `${num(s.opp_side_castling)} games · wins ${pct(s.opp_side_win_pct)}`]])
    + group('Pieces (share of own moves)', ['pawn', 'knight', 'bishop', 'rook', 'queen', 'king'].map(k => [k[0].toUpperCase() + k.slice(1), pct(sh[k])]))
    + group('Openings (first 10 moves)', [['Flank pawn moves (a b c f g h)', `${num(s.opening_flank_pawns)} · ${pct(s.opening_flank_pawn_pct)}`], ['Center pawn moves (d e)', num(s.opening_center_pawns)], ['Queenside pushes (a b)', num(s.queenside_pushes_early)], ['Kingside pushes (g h)', num(s.kingside_pushes_early)], ['Fianchetto as White', pct(s.fianchetto_white_pct)], ['Fianchetto as Black', pct(s.fianchetto_black_pct)]])
    + group('Checks and captures (per game)', [['Checks given', num(s.checks_per_game_my)], ['Checks faced', num(s.checks_per_game_opp)], ['Captures made', num(s.captures_per_game_my)], ['Captures by opponents', num(s.captures_per_game_opp)]])
    + group('Promotions', [['Own', `${num(s.my_promotions_total)}${['Q', 'R', 'B', 'N'].filter(k => pr[k]).map(k => ` · ${k} ${num(pr[k])}`).join('')}`], ['Opponents', num(s.opp_promotions_total)]])
    + group('Mates', [['Mate given', `${num(s.mates_given)} games`], ['Mated', `${num(s.mates_taken)} games`]])
    + (records.length || lich.length ? group('Ratings', [...lich, ...records]) : '');
}

// name: shown in the heading when the card is not under the player's own name. close: adds a Close button.
export function statsCard(id, name = '', close = false) {
  if (!hasStats(id)) return '';
  // The toggle event of <details> comes later than the click: a poll that renders in between would close it again.
  // So the element on screen, when there is one, is the truth.
  const live = globalThis.document?.querySelector('.psall');
  if (live) ui.open.pstats = live.open;
  const x = PS.rows.get(id), s = x.summary || {}, n = s.total_games || 0, recent = list(x.recent).filter(g => RES[g?.result]);
  const form = recent.slice(0, 10).map(g => { const [t, label, cls] = RES[g.result]; return `<span class="pill ${cls}" title="${label}">${t}<span class="vh"> ${label}</span></span>`; }).join(' ');
  const games = recent.slice(0, 5).map(g => {
    const [t, label] = RES[g.result], url = safeUrl(g.url);
    const text = `<b>${t}<span class="vh"> ${label}</span></b> vs ${esc(g.opp)}${g.opp_rating ? ` (${num(g.opp_rating)})` : ''}<small>${esc([g.colour === 'w' ? 'White' : 'Black', g.time_class, g.how, day(g.at), g.opening].filter(Boolean).join(' · '))}</small>`;
    return `<li>${url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${text}</a>` : `<span>${text}</span>`}</li>`;
  }).join('');
  const src = list(x.sources).map(a => `${SITE[a?.site] || ''} ${esc(a?.username)}: ${num(a?.games)}`).join(' · ');
  return `<div class="card pstats">
    <div class="row sp"><div class="k">Player stats${name ? ` · ${esc(name)}` : ''}</div>${close ? '<button type="button" class="ghost sm" data-act="psclose">Close</button>' : ''}</div>
    <div class="psr">${ratingList(x.ratings)}</div>
    ${n ? `<p class="psform"><span class="sub">Last ${Math.min(recent.length, 10)}, newest first</span> ${form}</p>
    <p><b>W ${num(s.score?.w)} · D ${num(s.score?.d)} · L ${num(s.score?.l)}</b> · score ${pct(s.score?.score_pct)} <span class="sub">(${num(n)} rated rapid and blitz games)</span></p>
    ${list(x.tags).length ? `<ul class="pstags">${list(x.tags).map(t => `<li class="${t?.good ? 'good' : 'weak'}"><span aria-hidden="true">${t?.good ? '▲' : '▼'}</span><span class="vh">${t?.good ? 'Strength' : 'Weakness'}: </span>${esc(t?.text)}</li>`).join('')}</ul>` : ''}
    <ul class="psgames">${games}</ul>
    <details class="psall" data-k="pstats"${ui.open.pstats ? ' open' : ''}><summary>All stats</summary>${allStats(x)}</details>` : '<p class="note">No rated rapid or blitz games found.</p>'}
    <p class="note">${src}${day(x.fetched_at) ? ` · fetched ${day(x.fetched_at)}` : ''}</p></div>`;
}

// A player's name in the Teams and Pots tabs: a button that opens the card when there are stats.
export const statsName = (id, name) => (hasStats(id) ? `<button type="button" class="ghost pslink" data-act="psopen" data-id="${esc(id)}" title="Player stats">${esc(name)}</button>` : esc(name));
export const statsPicked = () => {
  const id = ui.statsP;
  if (!id) return '';
  const st = AU.st, p = st && [...st.teams.flatMap(t => t.players), ...st.unsold].find(x => x.person_id === id);
  return statsCard(id, p?.name || '', true);
};

// ------------------------------------------------------------------ host: fetch

export const FRESH_MS = 24 * 3600e3;
export let JOB = { sid: null, running: false, done: 0, total: 0, now: '', skipped: 0, none: [], problems: [], end: '', ctl: null };

function buttons() {
  const n = (EN.pool?.length ? EN.pool : SD.table).length;
  if (JOB.running) return '<button type="button" class="ghost" data-act="psstop">Stop fetching stats</button>';
  return `<button type="button" class="ghost" data-act="psfetch"${n ? '' : ' disabled'}>Fetch player stats</button><button type="button" class="ghost" data-act="psfetchall"${n ? '' : ' disabled'} title="Also players fetched in the last 24 hours">Fetch again</button>`;
}
function progress() {
  if (JOB.sid !== LG.season.id) return '';
  const head = JOB.running ? `Player stats: ${JOB.done} of ${JOB.total}${JOB.now ? ` · reading ${esc(JOB.now)}` : ''}` : JOB.end;
  if (!head) return '';
  return `<div class="notice info"><p><b>${head}</b>${JOB.skipped ? ` · ${JOB.skipped} skipped (fetched in the last 24 hours)` : ''}</p>
    ${JOB.none.length ? `<p class="sub">No games found: ${JOB.none.map(esc).join(', ')}.</p>` : ''}
    ${JOB.problems.length ? `<ul class="sub">${JOB.problems.map(p => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}</div>`;
}
export const statsButtons = () => (!store.playerStats || PS.missing ? '' : `<span id="ps-btns">${buttons()}</span>`);
export const statsProgress = () => (!store.playerStats || PS.missing ? '' : `<div id="ps-job" role="status">${progress()}</div>`);

// Updates the two places in place, so typed values on Setup stay. The screen may be gone: then nothing happens.
function paint() {
  if (!LG) return;
  const b = $('#ps-btns'), p = $('#ps-job');
  if (b) b.innerHTML = buttons();
  if (p) p.innerHTML = progress();
}

export async function statsFetch(again) {
  if (JOB.running || !LG) return;
  const sid = LG.season.id, st = store;
  const players = (EN.pool?.length ? EN.pool : SD.table).map(r => ({ person_id: r.person_id, name: r.name, lichess: r.lichess, chesscom: r.chesscom, rating: r.rating }));
  const job = JOB = { sid, running: true, done: 0, total: 0, now: '', skipped: 0, none: [], problems: [], end: '', ctl: new AbortController() };
  paint();
  try {
    const have = await st.playerStats(players.map(p => p.person_id));
    if (have.missing) throw new Error('The database has no player stats table yet (migration 040).');
    const old = new Map(have.map(r => [r.person_id, r]));
    // Fresh = read in the last 24 hours from every site the player has an ID on. A row that misses a site is read again.
    const covers = (row, p) => ['lichess', 'chesscom'].every(k => !p[k] || list(row?.sources).some(x => x.site === k));
    const fresh = new Set(again ? [] : players.filter(p => old.has(p.person_id) && covers(old.get(p.person_id), p)
      && Date.now() - Date.parse(old.get(p.person_id).fetched_at) < FRESH_MS).map(p => p.person_id));
    const todo = players.filter(p => !fresh.has(p.person_id));
    job.total = todo.length;
    job.skipped = players.length - todo.length;
    for (const p of todo) {
      if (job.ctl.signal.aborted) break;
      job.now = p.name;
      paint();
      const got = st.demo ? await st.demoPlayerStats(p) : await fetchPlayerStats(p, undefined, { signal: job.ctl.signal });
      if (got.row && got.partial && list(old.get(p.person_id)?.sources).length > list(got.row.sources).length) {
        job.problems.push(`${p.name}: kept the earlier stats.`);   // a failed site never replaces a complete row
      } else if (got.row) {
        await st.savePlayerStats(sid, [got.row]);
        if (PS.sid === sid) { PS.asked.add(p.person_id); PS.rows.set(p.person_id, { ...got.row, fetched_at: new Date().toISOString() }); }
        if (!got.games) job.none.push(p.name);
      } else if (!got.problems.length) job.none.push(p.name);
      job.problems.push(...got.problems.map(x => `${p.name}: ${x}`));
      job.done++;
    }
    job.end = job.ctl.signal.aborted ? `Stopped after ${job.done} of ${job.total} players.` : `Done: ${job.done} of ${job.total} players read.`;
  } catch (e) {
    job.end = e.name === 'Stopped' ? `Stopped after ${job.done} of ${job.total} players.` : `Stopped after ${job.done} of ${job.total} players: ${esc(e.message || e)}`;
  }
  job.running = false;
  job.now = '';
  paint();
}

export function click(a, el) {
  if (a === 'psfetch' || a === 'psfetchall') return statsFetch(a === 'psfetchall');
  if (a === 'psstop') { JOB.ctl?.abort(); el.disabled = true; return; }
  if (a === 'psopen' || a === 'psclose') {
    ui.statsP = a === 'psopen' ? el.dataset.id : null;
    render();
    if (ui.statsP) $('.pstats')?.scrollIntoView?.({ block: 'nearest' });
  }
}
