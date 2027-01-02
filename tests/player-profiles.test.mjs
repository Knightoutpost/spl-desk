// Graphical auction player profiles (js/player-profile.js + migration 043 RLS + liveboard stage/modal):
import fs from 'fs';
import { PGlite } from '@electric-sql/pglite';
import { JSDOM } from 'jsdom';
import { renderProfileCard, profileFromStats, renderMiniBoardSvg } from '../js/player-profile.js';

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };

const dataPath = new URL('../data/season1-profiles.json', import.meta.url);
const hasData = fs.existsSync(dataPath);
const list = hasData ? Object.values(JSON.parse(fs.readFileSync(dataPath, 'utf8')).profiles || {}) : [];
if (hasData) {
  ok('contains all 48 Season 1 auction players', list.length === 48, `got ${list.length}`);
  let badRender = [], provChecked = 0, provMissing = [];
  for (const p of list) {
    const html = renderProfileCard(p);
    if (!html || /undefined|NaN|\[object/.test(html)) badRender.push(p.name);
    if (p.provisional) {
      provChecked++;
      if (!/provisional/i.test(html)) provMissing.push(p.name);
    }
  }
  ok('all 48 Season 1 profiles render with no NaN/undefined', !badRender.length, badRender.join(', '));
  ok(`provisional players (${provChecked}) display provisional notice`, provChecked > 0 && !provMissing.length, provMissing.join(', '));
} else {
  console.log('SKIP season1-profiles.json checks (git-ignored local file not present)');
}

// XSS safety
const EVIL = '<img src=x onerror=alert(1)><script>x</script>';
const sampleBase = list[0] || {
  person_id: 'p0', name: 'Sample', lichess: 'sample', ratings: {}, sample_games: 20,
  archetype: { title: 'Fighter', badge: 'Test', crest: 'compass', bio: 'Bio', pills: ['A'] },
  radar: [{ label: 'Flank', val: 50 }, { label: 'Decisive', val: 80 }, { label: 'Endgame', val: 60 }, { label: 'King Safety', val: 80 }, { label: 'Initiative', val: 60 }, { label: 'Tempo', val: 70 }],
  style: { spectrum: 60, label: 'Balanced', checks_my: 2, checks_opp: 1.5, mates_given: 4, mates_taken: 2, mate_ratio: 2 },
  endgame: { phases: {}, king_moves: 4, badge: 'Endgame' },
  pawns: { pawn_share_pct: 28, q_k_ratio: 2, my_promotions_total: 2, opp_promotions_total: 1, my_promotions: { Q: 2 } },
  castling: { oo_pct: 80, ooo_pct: 5, none_pct: 15, oo: 16, ooo: 1, none: 3 },
  rhythm: { avg_moves: 34, median_moves: 32, draw_pct: 5, short_pct: 20, mid_pct: 50, end_pct: 30, primary_speed: 'rapid' },
  wing: { fianchetto_white_pct: 40, fianchetto_black_pct: 20, flank_pawn_pct: 45 },
  openings: { white: [], black: [] },
};
const evilHtml = renderProfileCard({
  ...sampleBase,
  name: EVIL,
  lichess: EVIL,
  provisional: true,
  provisional_note: EVIL,
  archetype: { ...sampleBase.archetype, title: EVIL, bio: EVIL, pills: [EVIL] },
});
const dom = new JSDOM(`<!DOCTYPE html>${evilHtml}`);
ok('renderProfileCard escapes all untrusted text (no script or img[onerror])', !dom.window.document.querySelector('script, img[onerror]') && dom.window.document.body.textContent.includes(EVIL));

// Live stats adapter (provisional + 0 games + full stats)
const zeroProf = profileFromStats({ person_id: 'x', name: 'Newcomer', rating: 1500 }, {
  person_id: 'x',
  ratings: { lichess: { rapid: { r: 1500, prov: true, games: 2 } } },
  summary: { total_games: 0 },
  sources: [{ site: 'lichess', username: 'newcomer', games: 0 }],
});
const zeroHtml = renderProfileCard(zeroProf);
ok('profileFromStats handles 0-game provisional player cleanly', zeroProf.provisional && /provisional/i.test(zeroHtml) && !/NaN|undefined/.test(zeroHtml));

const richProf = profileFromStats({ person_id: 'y', name: 'Vet', rating: 1900 }, {
  person_id: 'y',
  ratings: { lichess: { rapid: { r: 1900, prov: false, games: 200 } } },
  summary: {
    total_games: 50, avg_moves: 38, median_moves: 35,
    checks_per_game_my: 2.4, checks_per_game_opp: 1.6, captures_per_game_my: 7.5, captures_per_game_opp: 7.0,
    pawn_move_share_pct: 28, opening_flank_pawn_pct: 62, queenside_pushes_early: 40, kingside_pushes_early: 10,
    my_promotions: { Q: 4 }, my_promotions_total: 4, opp_promotions_total: 2,
    castling: { oo: 44, ooo: 2, none: 4 }, avg_castle_oo_move: 8.5, avg_castle_ooo_move: 12,
    fianchetto_white_pct: 80, fianchetto_black_pct: 40, king_moves_per_endgame: 6.2,
    mates_given: 8, mates_taken: 3, score: { w: 28, d: 2, l: 20, score_pct: 58 },
    phases: { short_le20: { g: 8, score_pct: 40, share_pct: 16 }, mid_21_40: { g: 24, score_pct: 55, share_pct: 48 }, end_41_plus: { g: 18, score_pct: 68, share_pct: 36 }, deep_50_plus: { g: 8, score_pct: 70, share_pct: 16 } },
  },
  sources: [{ site: 'lichess', username: 'vet', games: 50 }],
});
const richHtml = renderProfileCard(richProf);
ok('profileFromStats builds full radar + DNA slide from live stats', richHtml.includes('pp-radar') && richHtml.includes('pp-eg-svg') && !/NaN|undefined/.test(richHtml));

// Mini board presets
const presets = ['english', 'catalan', 'larsen', 'sicilian', 'dragon', 'italian', 'ruy', 'london', 'qg', 'carokann', 'french', 'kid', 'benoni', 'owen', 'unknown_fallback'];
ok('renderMiniBoardSvg renders all presets cleanly', presets.every(k => renderMiniBoardSvg(k, 'white').startsWith('<svg') && renderMiniBoardSvg(k, 'black').endsWith('</svg>')));

// Deterministic SVG IDs (prevents DOM rebuild on unchanged board polls)
ok('renderProfileCard output is deterministic across renders', renderProfileCard(sampleBase) === renderProfileCard(sampleBase));

// Numeric style-attribute clamping / injection protection
const crafted = { ...richProf, castling: { oo_pct: '50%" onload="alert(1)', ooo_pct: 'bad', none_pct: 10 }, openings: { white: [{ name: 'Test', moves: '1.e4', desc: 'x', board: 'italian', share_pct: undefined }], black: [] } };
const craftedHtml = renderProfileCard(crafted);
ok('crafted numeric style values are clamped safely', !craftedHtml.includes('onload=') && !craftedHtml.includes('NaN'));

// Partial data resilience + <5 game limited sample
const partial = { person_id: 'z', name: 'Partial', sample_games: 10, style: { spectrum: 50, label: 'Balanced' } };
ok('partial profile object does not throw', renderProfileCard(partial).includes('Partial'));
const oneGame = { ...richProf, sample_games: 1, limited: true };
ok('1-game sample renders limited card with sample notice', renderProfileCard(oneGame).includes('pp-limited') && /Limited sample/i.test(renderProfileCard(oneGame)));

// board-view.js preserves statsPanel alongside graphical profile card AND renders profile automatically on #stage
const V = await import('../js/board-view.js');
const mockM = {
  d: {
    sales: [],
    unsold: [{ person_id: 'y', name: 'Vet', pot: 'A', rank: 1, rating: 1900, base: 500000 }],
    lot: { person_id: 'y', name: 'Vet', pot: 'A', rank: 1, rating: 1900, base: 500000 },
    teams: [{ team_id: 't1', name: 'Knights', captain: 'Arjun', players: [] }],
    bids: [{ team_id: 't1', amount: 700000, by: 'Organizer' }],
    season: { team_size: 6, s_tier_count: 0 },
  },
  a: { status: 'live', phase: 'r1', lot_no: 1, lot_state: 'bidding', lot_price: 700000, lot_leader: 't1' },
  state: 'bidding',
  byId: new Map([['t1', { team_id: 't1', name: 'Knights', captain: 'Arjun' }]]),
  ci: () => 0,
  name: id => (id === 't1' ? 'Knights' : ''),
};
const detailHtml = V.playerDetail(mockM, 'y', { person_id: 'y', ratings: { lichess: { rapid: { r: 1900 } } }, summary: { total_games: 20, score: { w: 10, d: 2, l: 8, score_pct: 55 } }, recent: [{ result: 'w', opp: 'Opp1', colour: 'white' }], tags: [{ k: 'x', text: 'Strong in long games: 65% after move 40', good: true }] });
ok('board-view playerDetail keeps both graphical profile and statsPanel (recent + tags)', detailHtml.includes('pp-slide') && detailHtml.includes('pstats') && detailHtml.includes('Strong in long games'));

const stageHtml = V.stage(mockM, null);
const profStageHtml = V.profileStage(richProf);
const feedHtml = V.feed(mockM, 50);
ok('board-view stage + full-width profileStage + live bids with lot & captain name', stageHtml.includes('Leading') && stageHtml.includes('Knights') && profStageHtml.includes('pp-slide') && feedHtml.includes('Lot 1') && feedHtml.includes('Arjun') && feedHtml.includes('feed-scroll'));

// Supabase migration 043 RLS tests in PGlite
{
  const db = new PGlite();
  const q = async (sql, p) => (await db.query(sql, p)).rows;
  const one = async (sql, p) => Object.values((await q(sql, p))[0])[0];
  const su = async () => { await db.exec('reset role'); await db.exec("select set_config('request.jwt.claims','',false)"); };
  const as = async email => { await db.exec('reset role'); await db.exec('set role authenticated'); await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ email })]); };
  const anon = async () => { await su(); await db.exec('set role anon'); };

  await db.exec(`
    create role anon nologin; create role authenticated nologin;
    grant usage on schema public to anon, authenticated;
    alter default privileges in schema public grant select,insert,update,delete on tables to anon, authenticated;
    alter default privileges in schema public grant usage,select on sequences to anon, authenticated;
    create schema auth;
    create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
    grant usage on schema auth to anon, authenticated;
    grant execute on function auth.jwt() to anon, authenticated;
  `);
  await db.exec(fs.readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8'));
  const mig = fs.readFileSync(new URL('../supabase/migrations/043_player_profiles.sql', import.meta.url), 'utf8');
  await db.exec(mig); await db.exec(mig);
  ok('migration 043 loads and is idempotent', true);

  await db.exec("insert into hosts (email, permanent) values ('org@x.com', true)");
  const p1 = await one("insert into people (name, lichess) values ('P1', 'p1') returning id");
  const pOut = await one("insert into people (name, lichess) values ('Out', 'pout') returning id");
  await db.query("insert into person_contacts (person_id, email) values ($1,'p1@x.com'),($2,'out@x.com')", [p1, pOut]);
  await as('org@x.com');
  await db.exec("insert into seasons (name, slug, n_teams, team_size, board_min) values ('S1','s1',4,6,0)");
  const sid = await one("select id from seasons where slug='s1'");
  await db.query('select set_entries($1,true)', [sid]);
  await as('p1@x.com');
  await db.query("select join_season($1,false,false,'abcdef0123456789')", [sid]);

  const mustFail = async (name, fn) => {
    try { await fn(); ok(name, false, 'succeeded unexpectedly'); }
    catch { ok(name, true); }
  };

  await anon();
  await mustFail('RLS: anon cannot call save_player_profiles', () => db.query('select save_player_profiles($1,$2)', [sid, JSON.stringify([{ person_id: p1, profile: { name: 'P1' } }])]));
  await mustFail('RLS: anon cannot insert directly into player_profiles', () => db.query("insert into player_profiles (person_id, profile) values ($1,'{}'::jsonb)", [p1]));

  await as('p1@x.com');
  await mustFail('RLS: non-host authenticated user cannot call save_player_profiles', () => db.query('select save_player_profiles($1,$2)', [sid, JSON.stringify([{ person_id: p1, profile: { name: 'P1' } }])]));

  await as('org@x.com');
  await mustFail('RLS: host cannot save profile for player outside season', () => db.query('select save_player_profiles($1,$2)', [sid, JSON.stringify([{ person_id: pOut, profile: { name: 'Out' } }])]));
  const saved = await one('select save_player_profiles($1,$2)', [sid, JSON.stringify([{ person_id: p1, profile: { person_id: p1, name: 'P1' } }])]);
  ok('RLS: season host saves player profile via RPC', saved === 1);

  await anon();
  const rows = await q('select person_id, profile from player_profiles where person_id=$1', [p1]);
  ok('RLS: anon can read saved player_profiles', rows.length === 1 && rows[0].profile.name === 'P1');
}

// profiles-boot helpers: deep-link resolution, cross-season pot/rank overlay, and mobile vertical CSS
{
  globalThis.document ??= { getElementById: () => null };
  globalThis.location ??= { search: '', href: 'http://localhost/profiles.html' };
  const { overlaySeasonMeta, resolveStartIndex } = await import('../js/profiles-boot.js');
  const overlaid = overlaySeasonMeta({ person_id: 'p1', name: 'Old', pot: 'A', rank: 1, auction_rating: 2100 }, { name: 'New', pot: 'B', rank: 14, rating: null });
  ok('overlaySeasonMeta updates pot/rank and clears stale auction_rating', overlaid.pot === 'B' && overlaid.rank === 14 && overlaid.auction_rating === null && overlaid.name === 'New');
  const items = [{ person_id: 'a' }, { person_id: 'b' }, { person_id: 'c' }];
  const found = resolveStartIndex(items, 'b');
  const miss = resolveStartIndex(items, 'unknown-id');
  ok('resolveStartIndex jumps to requested player and flags unknown IDs', found.idx === 1 && !found.missing && miss.idx === 0 && miss.missing);
  const css = fs.readFileSync(new URL('../css/player-profile.css', import.meta.url), 'utf8');
  ok('mobile CSS stacks player profile vertically at <=640px', /@media\s*\(max-width:\s*640px\)[\s\S]*\.pp-canvas\s*\{\s*grid-template-columns:\s*1fr/.test(css));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
