// Auction Player Profiles deck (profiles.html): loads profiles from Supabase (migration 043) with local JSON fallback.
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';
import { supabaseStore } from './data.js';
import { esc } from './fmt.js';
import { renderProfileCard, profileFromStats } from './player-profile.js';

const root = document.getElementById('profiles-app');
const params = new URLSearchParams(location.search);
const season = (params.get('season') || 'season1').replace(/[^a-z0-9_-]/gi, '') || 'season1';

async function loadFromSupabase() {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) return null;
  const store = await supabaseStore(SUPABASE_URL, SUPABASE_ANON_KEY);
  const seasons = await store.listSeasons();
  const s = seasons.find(x => x.slug === season || x.id === season);
  if (!s) return null;
  const board = await store.auctionBoard(s.id);
  if (!board) return null;
  const allPlayers = [...(board.sales || []), ...(board.unsold || []), ...(board.teams || []).flatMap(t => t.players || [])];
  const byId = new Map();
  for (const p of allPlayers) byId.set(p.person_id, { ...byId.get(p.person_id), ...p });
  const ids = [...byId.keys()];
  if (!ids.length) return null;

  const rows = store.playerProfiles ? await store.playerProfiles(ids) : [];
  if (rows?.length) return rows.map(r => r.profile).filter(Boolean);

  // Fallback to live player_stats if player_profiles hasn't been populated yet
  const stats = store.playerStats ? await store.playerStats(ids) : [];
  if (stats?.length) return stats.map(r => profileFromStats(byId.get(r.person_id), r)).filter(Boolean);
  return null;
}

async function init() {
  try {
    let list = await loadFromSupabase();
    if (!list || !list.length) {
      const res = await fetch(`data/${season}-profiles.json`);
      if (!res.ok) throw new Error(`No player profiles found yet for ${season}.`);
      const payload = await res.json();
      list = Object.values(payload.profiles || {});
    }
    list.sort((a, b) => (a.rank ?? 999) - (b.rank ?? 999) || String(a.name).localeCompare(String(b.name)));
    mount(list);
  } catch (e) {
    root.innerHTML = `<header class="pbar"><a class="back" href="board.html?season=${encodeURIComponent(season)}">← Auction board</a><h1>Auction Player Profiles</h1></header>
      <p class="notice">${esc(e.message || e)}</p>`;
  }
}

function mount(all) {
  const st = { q: '', pot: '', provOnly: false, mode: 'deck', idx: 0 };
  const boardHref = `board.html?season=${encodeURIComponent(season)}`;

  const filtered = () => {
    const q = st.q.trim().toLowerCase();
    return all.filter(p =>
      (!st.pot || p.pot === st.pot)
      && (!st.provOnly || p.provisional)
      && (!q || `${p.name} ${p.lichess} ${p.chesscom} ${p.archetype?.title || ''}`.toLowerCase().includes(q))
    );
  };

  function draw() {
    const rows = filtered();
    if (st.idx >= rows.length) st.idx = Math.max(0, rows.length - 1);
    const cur = rows[st.idx];
    const potBadge = p => (p?.pot ? `<span class="pot pot${esc(p.pot)}">Pot ${esc(p.pot)}</span>` : '');

    const body = !rows.length
      ? `<p class="notice">No player matches these filters.</p>`
      : st.mode === 'deck'
        ? `<div class="deck-nav">
            <button type="button" data-act="prev"${st.idx <= 0 ? ' disabled' : ''}>← Previous</button>
            <div class="deck-meta">
              <span>Slide ${st.idx + 1} of ${rows.length}</span>
              ${potBadge(cur)}
              ${cur.rank != null ? `<span>Rank ${esc(cur.rank)}</span>` : ''}
              ${cur.auction_rating != null ? `<span>Auction ${esc(cur.auction_rating)}</span>` : ''}
            </div>
            <button type="button" data-act="next"${st.idx >= rows.length - 1 ? ' disabled' : ''}>Next →</button>
          </div>
          <div class="slide-shell">${renderProfileCard(cur)}</div>`
        : `<div class="grid-list">${rows.map(p => `<section class="grid-item">
            <div class="grid-item-meta">${potBadge(p)}${p.rank != null ? `<span>Rank ${esc(p.rank)}</span>` : ''}${p.auction_rating != null ? `<span>Auction Rating ${esc(p.auction_rating)}</span>` : ''}</div>
            ${renderProfileCard(p)}
          </section>`).join('')}</div>`;

    const bodyEl = root.querySelector('#pbody');
    if (bodyEl) bodyEl.innerHTML = body;
  }

  root.innerHTML = `
    <header class="pbar">
      <a class="back" href="${esc(boardHref)}">← Auction board</a>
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

  root.querySelector('#pq').addEventListener('input', e => { st.q = e.target.value; st.idx = 0; draw(); });
  root.querySelector('#ppot').addEventListener('change', e => { st.pot = e.target.value; st.idx = 0; draw(); });
  root.querySelector('#pprov').addEventListener('click', e => {
    st.provOnly = !st.provOnly;
    e.currentTarget.classList.toggle('active', st.provOnly);
    st.idx = 0;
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
    if (btn.dataset.act === 'prev' && st.idx > 0) { st.idx--; draw(); }
    if (btn.dataset.act === 'next' && st.idx < rows.length - 1) { st.idx++; draw(); }
  });
  window.addEventListener('keydown', e => {
    if (st.mode !== 'deck' || /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName || '')) return;
    const rows = filtered();
    if (e.key === 'ArrowLeft' && st.idx > 0) { st.idx--; draw(); }
    if (e.key === 'ArrowRight' && st.idx < rows.length - 1) { st.idx++; draw(); }
  });

  draw();
}

init();
