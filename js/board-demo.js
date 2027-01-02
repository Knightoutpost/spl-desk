// board.html?demo=play (demo mode only): a made-up league and a scripted auction with real clocks, to watch the board
// without real users. It lives in memory, so the saved demo data stays as it is.
// ?teams=4..12, ?size=4..12 (players per team, even), ?auto=0 (no script; drive it from the console with window.boardDemo).
import * as R from './rules.js';
import { demoStore } from './data.js';

const FIRST = ['Aarav', 'Vihaan', 'Ishaan', 'Kabir', 'Rohan', 'Arjun', 'Meera', 'Ananya', 'Diya', 'Kavya', 'Nikhil', 'Pranav'];
const LAST = ['Iyer', 'Kulkarni', 'Menon', 'Sharma', 'Deshpande', 'Rao'];
const TEAMS = ['Fianchetto Five', 'Rook Lift', 'Zugzwang Club', 'Sicilian Storm', 'Gambit Guild', 'Endgame Edge', 'Pawn Storm', 'Castle Crew', 'Knight Riders', 'Bishop Pair', 'Open File', 'Passed Pawns'];

export function demoLeague(nTeams, size = 6) {
  const n = nTeams * size, now = new Date().toISOString();
  const db = { hosts: [], people: [], contacts: [], teams: [], season_players: [], rounds: [], fixtures: [], lineups: [], substitutions: [], slots: [], results: [], bonus: [], entries: [], season_seeds: [], seed_log: [],
    seasons: [{ id: 'board-demo', name: 'Demo League', slug: 'board-demo', status: 'setup', created_at: now, n_teams: nTeams, team_size: size, s_tier_count: 2, entries_open: false, entries_closed_at: now,
      entries_close_at: null, declined_teams: null, seed_frozen_at: now, seed_offsets: null, pot_sizes: null, price_bands: R.DEFAULT_BANDS, wallet_ab: 2800000 * size / 6, wallet_cd: 1200000 * size / 6 }] };
  // Captains: every pot gives one captain in four, so both wallets pay for some.
  const caps = new Set(Array.from({ length: nTeams }, (_, i) => Math.floor(i * n / nTeams) + 3));
  for (let i = 1; i <= n; i++) {
    const id = 'demo-p' + i, name = `${FIRST[(i - 1) % 12]} ${LAST[Math.floor((i - 1) / 12) % 6]}`;
    db.people.push({ id, name, lichess: name.toLowerCase().replace(/\W/g, '') });
    db.entries.push({ season_id: 'board-demo', person_id: id, entered_at: new Date(Date.parse(now) + i).toISOString(), selected: true, captain_volunteer: caps.has(i), captain_pick: caps.has(i) ? 'yes' : null, withdrawn_at: null });
    db.season_seeds.push({ season_id: 'board-demo', person_id: id, li_rapid: 2200 - Math.round(i * 900 / n) });
  }
  return db;
}

// Sample numbers for the stats panel. Made up, like every player here.
const sampleStats = ids => ids.map((person_id, i) => {
  const r = 2100 - (i * 37) % 700, w = 40 + (i * 7) % 60, d = 5 + i % 9, l = 30 + (i * 11) % 50, pct = k => 40 + (i * k) % 30;
  return { person_id, ratings: { lichess: { rapid: { r }, blitz: { r: r - 90 } }, chesscom: { rapid: { r: r - 240, best: r - 160 }, blitz: { r: r - 330, best: r - 250 } } },
    summary: { total_games: w + d + l, score: { w, d, l, score_pct: 100 * (w + d / 2) / (w + d + l) },
      phases: { short_le20: { g: 20, score_pct: pct(3) }, mid_21_40: { g: 80, score_pct: pct(7) }, end_41_plus: { g: 35, score_pct: pct(13) } } },
    recent: ['w', 'w', 'd', 'l', 'w', 'l'].map((result, k) => ({ result, colour: k % 2 ? 'black' : 'white', opp: 'opponent' + k, opp_rating: r - 40 + k * 15, opening: 'Sicilian Defence' })),
    tags: [{ k: 'end', text: 'Strong in long games: 62% after move 40', good: true }, { k: 'mates', text: 'Finishes with mate: 24% of wins', good: true }, { k: 'opposite', text: 'Struggles with opposite castling: wins 38%', good: false }] };
});

export async function demoAuction(nTeams, size = 6) {
  const db = demoLeague(nTeams, size), mem = new Map();
  const store = demoStore({ db, storage: { getItem: k => mem.get(k) ?? null, setItem: () => {} } });
  const sid = 'board-demo', subs = new Set();
  store.setActAs('admin');
  // Fewer teams share a dearer pool, so their wallets are larger: raise them until the start check passes.
  for (let tries = 0; ; tries++) {
    try { await store.auctionCreateTeams(sid); break; } catch (e) {
      if (tries > 8 || !/wallet/i.test(e.message)) throw e;
      db.seasons[0].wallet_ab += 400000; db.seasons[0].wallet_cd += 200000;
    }
  }
  db.teams.forEach((t, i) => { t.name = TEAMS[i]; });
  store.playerStats = async ids => sampleStats(ids);
  store.auctionListen = (s, fn, status) => { subs.add(fn); status?.(true); return () => subs.delete(fn); };
  const changed = () => subs.forEach(fn => fn());
  const A = () => db.auctions[0];
  const state = () => store.auctionState(sid);
  const act = async fn => { await fn(); changed(); };
  // End the running clock now, then let the server tick.
  const expire = () => act(async () => { const a = A(); if (a.lot_ends_at) a.lot_ends_at = Date.now() - 1; if (a.pick_ends_at) a.pick_ends_at = Date.now() - 1; await state(); });
  const next = () => act(() => store.auctionNext(sid, A().lot_no));
  // One bid by a random team that can pay the next price. false = nobody can.
  const bid = async (rnd = Math.random) => {
    const s = await state();
    if (s.auction.lot_state !== 'bidding' || s.auction.phase === 'pick') return false;
    const can = s.teams.filter(t => t.team_id !== s.auction.lot_leader && t.max_bid != null && t.max_bid >= s.lot.next_bid);
    if (!can.length) return false;
    await act(() => store.auctionBid(sid, can[Math.floor(rnd() * can.length)].team_id, s.lot.next_bid));
    return true;
  };
  return { store, db, sid, A, state, bid, next, expire, changed,
    start: () => act(() => store.auctionStart(sid)),
    pause: on => act(() => store.auctionPause(sid, on)),
    pick: () => act(async () => { const s = await state(), tid = s.auction.pick_order?.[s.auction.pick_turn - 1], t = s.teams.find(x => x.team_id === tid);
      const p = s.unsold.find(u => (u.takers || []).includes(t?.idx)); if (p) await store.auctionPick(sid, tid, p.person_id); }) };
}

export async function playDemo(params, win) {
  const demo = await demoAuction(Math.min(12, Math.max(4, +params.get('teams') || 8)), [4, 6, 8, 10, 12].includes(+params.get('size')) ? +params.get('size') : 6);
  win.boardDemo = demo;
  if (params.get('auto') === '0') return demo.store;
  const wait = ms => new Promise(r => win.setTimeout(r, ms));
  (async () => {
    await wait(6000);
    await demo.start();
    for (let guard = 0; guard < 500; guard++) {
      const s = await demo.state();
      const a = s.auction;
      if (a.status === 'done') break;
      if (a.status !== 'live') { await wait(3000); continue; }
      if (a.phase === 'pick') { await wait(5000); await demo.pick(); continue; }
      if (a.lot_state !== 'bidding') { await wait(6000); await demo.next(); continue; }
      let bids = Math.random() < 0.15 ? 0 : 2 + Math.floor(Math.random() * 9);
      await wait(2500);
      while (bids-- > 0 && await demo.bid()) await wait(900 + Math.random() * 2600);
      while (demo.A().lot_state === 'bidding' && demo.A().status === 'live') { await wait(500); await demo.state(); if (demo.A().lot_state !== 'bidding') demo.changed(); }
    }
  })().catch(e => console.error('Demo auction stopped:', e));
  return demo.store;
}
