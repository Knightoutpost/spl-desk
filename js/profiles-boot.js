// Auction Player Profiles deck (profiles.html): loads from Supabase (migration 043) with pre-auction roster & player_stats fallbacks.
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';
import { supabaseStore } from './data.js';
import { esc } from './fmt.js';
import { renderProfileCard, profileFromStats } from './player-profile.js';

const root = document.getElementById('profiles-app');
const params = new URLSearchParams(location.search);
const season = (params.get('season') || 'season1').replace(/[^a-z0-9_-]/gi, '') || 'season1';
const wantPlayer = (params.get('player') || '').trim();
const fromSeasons = params.get('from') === 'seasons';

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtDate = iso => {
  const d = new Date(iso || NaN);
  return Number.isNaN(d.getTime()) ? '' : `${d.getUTCDate()} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
};

// Overlay the selected season's pot, rank, and auction rating onto a stored profile (person_id-keyed).
export function overlaySeasonMeta(prof, meta) {
  if (!prof || !meta) return prof;
  return {
    ...prof,
    name: meta.name || prof.name,
    pot: meta.pot ?? prof.pot,
    rank: meta.rank ?? prof.rank,
    auction_rating: meta.rating ?? null,
  };
}

// Pure helper for resolving initial slide index from ?player=<id>.
export function resolveStartIndex(list, playerId) {
  if (!playerId) return { idx: 0, missing: false };
  const idx = list.findIndex(p => p.person_id === playerId);
  return idx >= 0 ? { idx, missing: false } : { idx: 0, missing: true };
}

async function loadFromSupabase() {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) return null;
  const store = await supabaseStore(SUPABASE_URL, SUPABASE_ANON_KEY);
  const seasons = await store.listSeasons();
  const s = seasons.find(x => x.slug === season || x.id === season);
  if (!s) return null;

  // Roster source: auctionBoard when auction exists, else seasonPlayers / seedTable for pre-auction seasons.
  const byId = new Map();
  const board = await store.auctionBoard(s.id).catch(() => null);
  if (board) {
    const all = [...(board.sales || []), ...(board.unsold || []), ...(board.teams || []).flatMap(t => t.players || [])];
    for (const p of all) byId.set(p.person_id, { ...byId.get(p.person_id), ...p });
  } else {
    const roster = store.seasonPlayers
      ? await store.seasonPlayers(s.id).catch(() => [])
      : await store.seedTable(s.id).catch(() => []);
    for (const r of roster || []) {
      byId.set(r.person_id, {
        person_id: r.person_id, name: r.name, pot: r.pot || null, rank: r.rank ?? null,
        rating: r.rating ?? r.eff_rating ?? null, lichess: r.lichess || '', chesscom: r.chesscom || '',
      });
    }
  }

  const ids = [...byId.keys()];
  if (!ids.length) return null;

  const [profRows, statRows] = await Promise.all([
    store.playerProfiles ? store.playerProfiles(ids).catch(() => []) : [],
    store.playerStats ? store.playerStats(ids).catch(() => []) : [],
  ]);
  const profMap = new Map((profRows || []).map(r => [r.person_id, r]));
  const statMap = new Map((statRows || []).map(r => [r.person_id, r]));
  if (!profMap.size && !statMap.size) return null;

  // Merge per player: saved profile -> live player_stats -> limited placeholder (never drop players).
  return ids.map(id => {
    const meta = byId.get(id);
    const pr = profMap.get(id);
    if (pr?.profile) return { ...overlaySeasonMeta(pr.profile, meta), updated_at: pr.updated_at || null };
    const sr = statMap.get(id);
    if (sr) return { ...overlaySeasonMeta(profileFromStats(meta, sr), meta), updated_at: sr.fetched_at || null };
    return {
      person_id: id, name: meta.name || 'Player', pot: meta.pot, rank: meta.rank, auction_rating: meta.rating ?? null,
      lichess: meta.lichess || '', chesscom: meta.chesscom || '', ratings: {}, provisional: true,
      provisional_note: 'No profile generated yet for this player.', sample_games: 0, limited: true,
      archetype: { title: 'Profile Pending', badge: 'No Profile Yet', crest: 'compass', bio: 'No chess profile has been generated for this player yet.', pills: ['Pending Profile'] },
    };
  });
}

async function init() {
  const backHref = fromSeasons ? `./#/${encodeURIComponent(season)}/seasons` : `board.html?season=${encodeURIComponent(season)}`;
  const backLabel = fromSeasons ? '← Players by season' : '← Auction board';
  try {
    let list = await loadFromSupabase();
    if (!list || !list.length) {
      const res = await fetch(`data/${season}-profiles.json`);
      if (!res.ok) throw new Error(`No player profiles found yet for ${season}.`);
      const payload = await res.json();
      list = Object.values(payload.profiles || {});
    }
    list.sort((a, b) => (a.rank ?? 999) - (b.rank ?? 999) || String(a.name).localeCompare(String(b.name)));
    mount(list, backHref, backLabel);
  } catch (e) {
    root.innerHTML = `<header class="pbar"><a class="back" href="${esc(backHref)}">${esc(backLabel)}</a><h1>Auction Player Profiles</h1></header>
      <p class="notice">${esc(e.message || e)}</p>`;
  }
}

function syncUrl(playerId) {
  if (!playerId || !window.history?.replaceState) return;
  const u = new URL(location.href);
  u.searchParams.set('player', playerId);
  history.replaceState(null, '', u);
}

function mount(all, backHref, backLabel) {
  const start = resolveStartIndex(all, wantPlayer);
  const st = { q: '', pot: '', provOnly: false, mode: 'deck', idx: start.idx, missingPlayer: start.missing };

  const filtered = () => {
    const q = st.q.trim().toLowerCase();
    return all.filter(p =>
      (!st.pot || p.pot === st.pot)
      && (!st.provOnly || p.provisional)
      && (!q || `${p.name} ${p.lichess} ${p.chesscom} ${p.archetype?.title || ''}`.toLowerCase().includes(q))
    );
  };

  function draw(updateUrl = false) {
    const rows = filtered();
    if (st.idx >= rows.length) st.idx = Math.max(0, rows.length - 1);
    const cur = rows[st.idx];
    if (updateUrl && st.mode === 'deck' && cur?.person_id) syncUrl(cur.person_id);
    const potBadge = p => (p?.pot ? `<span class="pot pot${esc(p.pot)}">Pot ${esc(p.pot)}</span>` : '');
    const upd = p => (p?.updated_at && fmtDate(p.updated_at) ? `<span class="upd">Updated ${esc(fmtDate(p.updated_at))}</span>` : '');
    const missNote = st.missingPlayer ? `<p class="notice">That player was not found in ${esc(season.toUpperCase())}. Showing all ${all.length} players instead.</p>` : '';

    const body = !rows.length
      ? `${missNote}<p class="notice">No player matches these filters.</p>`
      : st.mode === 'deck'
        ? `${missNote}<div class="deck-nav">
            <button type="button" data-act="prev"${st.idx <= 0 ? ' disabled' : ''}>← Previous</button>
            <div class="deck-meta">
              <span>Slide ${st.idx + 1} of ${rows.length}</span>
              ${potBadge(cur)}
              ${cur.rank != null ? `<span>Rank ${esc(cur.rank)}</span>` : ''}
              ${cur.auction_rating != null ? `<span>Auction ${esc(cur.auction_rating)}</span>` : ''}
              ${upd(cur)}
            </div>
            <button type="button" data-act="next"${st.idx >= rows.length - 1 ? ' disabled' : ''}>Next →</button>
          </div>
          <div class="slide-shell">${renderProfileCard(cur)}</div>`
        : `${missNote}<div class="grid-list">${rows.map(p => `<section class="grid-item">
            <div class="grid-item-meta">${potBadge(p)}${p.rank != null ? `<span>Rank ${esc(p.rank)}</span>` : ''}${p.auction_rating != null ? `<span>Auction Rating ${esc(p.auction_rating)}</span>` : ''}${upd(p)}</div>
            ${renderProfileCard(p)}
          </section>`).join('')}</div>`;

    const bodyEl = root.querySelector('#pbody');
    if (bodyEl) bodyEl.innerHTML = body;
  }

  root.innerHTML = `
    <header class="pbar">
      <a class="back" href="${esc(backHref)}">${esc(backLabel)}</a>
      <h1>${esc(season.toUpperCase())} Auction Player Profiles (${all.length})</h1>
      <div class="pcontrols">
        <input type="search" id="pq" placeholder="Search player, handle, style…" aria-label="Search players">
        <select id="ppot" aria-label="Filter by pot">
          <option value="">All pots</option>
          <option value="A">Pot A</option><option value="B">Pot B</option>
          <option value="C">Pot C</option><option value="D">Pot D</option>
        </select>
        <button type="button" id="pprov">Provisional only</button>
        <button type="button" id="pmode" class="active">Slide view</button>
      </div>
    </header>
    <div id="pbody"></div>`;

  root.querySelector('#pq').addEventListener('input', e => { st.q = e.target.value; st.idx = 0; st.missingPlayer = false; draw(); });
  root.querySelector('#ppot').addEventListener('change', e => { st.pot = e.target.value; st.idx = 0; st.missingPlayer = false; draw(); });
  root.querySelector('#pprov').addEventListener('click', e => {
    st.provOnly = !st.provOnly;
    e.currentTarget.classList.toggle('active', st.provOnly);
    st.idx = 0; st.missingPlayer = false;
    draw();
  });
  root.querySelector('#pmode').addEventListener('click', e => {
    st.mode = st.mode === 'deck' ? 'list' : 'deck';
    e.currentTarget.textContent = st.mode === 'deck' ? 'Slide view' : 'All slides';
    e.currentTarget.classList.toggle('active', st.mode === 'deck');
    draw();
  });
  root.addEventListener('click', e => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const rows = filtered();
    st.missingPlayer = false;
    if (btn.dataset.act === 'prev' && st.idx > 0) { st.idx--; draw(true); }
    if (btn.dataset.act === 'next' && st.idx < rows.length - 1) { st.idx++; draw(true); }
  });
  window.addEventListener('keydown', e => {
    if (st.mode !== 'deck' || /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName || '')) return;
    const rows = filtered();
    if (e.key === 'ArrowLeft' && st.idx > 0) { st.idx--; st.missingPlayer = false; draw(true); }
    if (e.key === 'ArrowRight' && st.idx < rows.length - 1) { st.idx++; st.missingPlayer = false; draw(true); }
  });

  draw();
}

if (root) init();
