// Player stats (migration 040): the PGN analyzer, the public-API fetchers with a fake fetch, save_player_stats in
// PGlite, and the card and the host run in jsdom. No network.
import { PGlite } from '@electric-sql/pglite';
import { JSDOM } from 'jsdom';
import fs from 'fs';
import * as C from '../js/chess-stats.js';

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };
const eq = (n, got, want) => ok(n, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);

// ---------------------------------------------------------------- analyzer, hand-counted
const pgn = (white, black, result, moves, date = '2026.12.01', extra = '') =>
  `[Event "x"]\n[White "${white}"]\n[Black "${black}"]\n[Result "${result}"]\n[UTCDate "${date}"]\n[UTCTime "10:00:00"]\n[WhiteElo "1500"]\n[BlackElo "1600"]\n${extra}\n${moves} ${result}\n`;
// 4 moves, White wins by mate. Clocks, a comment with brackets, a NAG, a variation and ?? marks.
const g1 = pgn('Tester', 'Opp1', '1-0', '1. e4 {[%clk 0:09:58]} 1... e5 {[%clk 0:09:57]} 2. Bc4 $1 (2. Nf3 {aside (x)} Nc6 (2... d6)) 2... Nc6 3. Qh5 {Qxh9+} Nf6?? 4. Qxf7#!', '2026.12.05');
// 13 moves, the player is Black, castles long, the opponent short.
const g2 = pgn('Opp2', 'TESTER', '1-0', '1. e4 d5 2. exd5 Qxd5 3. Nf3 Bg4 4. Be2 Nc6 5. O-O O-O-O 6. d4 a6 7. c3 h5 8. Re1 g6 9. b4 Bg7 10. Qa4 Kb8 11. b5 axb5 12. Qxb5 Qxb5 13. Bxb5', '2026.12.04');
// 8 moves, draw, two promotions.
const g3 = pgn('tester', 'Opp3', '1/2-1/2', '1. b3 h5 2. Bb2 h4 3. g4 hxg3 4. a4 g2 5. a5 gxh1=Q 6. a6 Qxg1 7. axb7 c6 8. bxa8=N Qc7', '2026.12.03');
// 45 moves, the player is Black and mates; 4 king moves after move 40.
const long = [];
for (let n = 1; n <= 45; n++) long.push(`${n}. ${n % 2 ? 'Nf3' : 'Ng1'} ${n <= 40 ? (n % 2 ? 'Nf6' : 'Ng8') : n === 45 ? 'Qa1#' : n % 2 ? 'Kf8' : 'Kg8'}`);
const g4 = pgn('Opp4', 'Tester', '0-1', long.join(' '), '2026.12.02');
const g5 = pgn('Tester', 'Opp5', '0-1', '1. f3 e5 2. g4 Qh4#', '2026.12.01');
const skipped = [
  pgn('Tester', 'O', '1-0', '1. e4 e5', '2026.12.01', '[Variant "Chess960"]\n'),
  pgn('Tester', 'O', '1-0', '1. e4 e5', '2026.12.01', '[SetUp "1"]\n[FEN "8/8/8/8/8/8/8/8 w - - 0 1"]\n'),
  pgn('Tester', 'O', '*', '1. e4 e5'),
  pgn('Somebody', 'Else', '1-0', '1. e4 e5'),
  pgn('Tester', 'O', '1-0', ''),
  { pgn: pgn('Tester', 'O', '1-0', '1. e4'), rules: 'chess960' },
];
const all = [g1, g2, g3, g4, g5, ...skipped];
eq('movetext: comments, variations, NAGs and marks removed', C.sanMoves(g1), ['e4', 'e5', 'Bc4', 'Nc6', 'Qh5', 'Nf6', 'Qxf7#']);
const s = C.analyzeGames(all, 'Tester');
eq('5 games count; variants, custom positions, unfinished, other players and empty games do not', s.total_games, 5);
eq('average and median moves', [s.avg_moves, s.median_moves], [14.4, 8]);
eq('both colours: record and score', s.score, { w: 2, d: 1, l: 2, score_pct: 50 });
eq('checks per game', [s.checks_per_game_my, s.checks_per_game_opp], [0.4, 0.2]);
eq('captures per game', [s.captures_per_game_my, s.captures_per_game_opp], [1.2, 1.2]);
eq('piece shares (71 own half moves, one of them a castle)', s.piece_share_pct, { pawn: 21.1, knight: 57.7, bishop: 5.6, rook: 0, queen: 7, king: 7 });
eq('pawn move share', s.pawn_move_share_pct, 21.1);
eq('opening pawn moves', [s.opening_flank_pawns, s.opening_center_pawns, s.opening_flank_pawn_pct, s.queenside_pushes_early, s.kingside_pushes_early], [12, 2, 85.7, 7, 4]);
eq('promotions', [s.my_promotions, s.my_promotions_total, s.opp_promotions_total], [{ N: 1 }, 1, 1]);
eq('castling, long and never short', [s.castling, s.avg_castle_oo_move, s.avg_castle_ooo_move], [{ oo: 0, none: 4, ooo: 1 }, null, 5]);
eq('opposite side castling, lost', [s.opp_side_castling, s.opp_side_win_pct], [1, 0]);
eq('fianchetto per colour', [s.fianchetto_white_pct, s.fianchetto_black_pct], [33.3, 50]);
eq('short games', s.phases.short_le20, { g: 4, w: 1, d: 1, l: 2, score_pct: 37.5, share_pct: 80 });
eq('long game, not deep', [s.phases.mid_21_40.g, s.phases.end_41_plus.g, s.phases.end_41_plus.score_pct, s.phases.deep_50_plus.g], [0, 1, 100, 0]);
eq('king moves after move 40', s.king_moves_per_endgame, 4);
eq('mates given and taken', [s.mates_given, s.mates_taken], [2, 1]);
const O_O = C.analyzeGames([pgn('Tester', 'O', '1-0', '1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. O-O Nf6')], 'Tester');
eq('short castle', [O_O.castling, O_O.avg_castle_oo_move], [{ oo: 1, none: 0, ooo: 0 }, 4]);
const zero = C.analyzeGames([], 'Tester');
ok('zero games: every key, no NaN', Object.keys(zero).join() === Object.keys(s).join() && !/NaN|Infinity/.test(JSON.stringify(zero, (k, v) => (Number.isFinite(v) || typeof v !== 'number' ? v : 'NaN'))) && zero.total_games === 0 && zero.median_moves === 0);
const KEYS = ['total_games', 'avg_moves', 'median_moves', 'checks_per_game_my', 'checks_per_game_opp', 'captures_per_game_my', 'captures_per_game_opp', 'pawn_move_share_pct', 'opening_flank_pawn_pct', 'opening_flank_pawns', 'opening_center_pawns', 'queenside_pushes_early', 'kingside_pushes_early', 'my_promotions', 'my_promotions_total', 'opp_promotions_total', 'castling', 'avg_castle_oo_move', 'avg_castle_ooo_move', 'opp_side_castling', 'opp_side_win_pct', 'fianchetto_white_pct', 'fianchetto_black_pct', 'phases', 'king_moves_per_endgame', 'piece_share_pct', 'mates_given', 'mates_taken', 'score'];
eq('summary keys', Object.keys(s), KEYS);

const rec = C.recentGames(all, 'Tester', 3);
eq('recent games newest first, capped', rec.map(x => x.opp), ['Opp1', 'Opp2', 'Opp3']);
eq('recent game shape', rec[1], { at: '2026-12-04T10:00:00.000Z', site: 'lichess', url: null, time_class: null, opp: 'Opp2', opp_rating: 1500, my_rating: 1600, colour: 'b', result: 'l', how: '', opening: '' });
eq('opening name from a chess.com address', C.openingFromUrl('https://www.chess.com/openings/Sicilian-Defense-Open-2...d6-3.d4'), 'Sicilian Defense Open');
eq('opening name: moves glued on with dots', C.openingFromUrl('https://www.chess.com/openings/Benoni-Indian-Defense...4.e4-d6'), 'Benoni Indian Defense');

const base = () => ({ total_games: 100, score: { w: 50, d: 0, l: 50, score_pct: 50 }, castling: { none: 0 }, mates_given: 0, opp_side_castling: 0,
  phases: { end_41_plus: { g: 30, score_pct: 61 }, short_le20: { g: 30, score_pct: 30 }, mid_21_40: { g: 40, score_pct: 51 } } });
eq('tags: strong long games, weak quick games', C.strengthTags(base()), [{ k: 'short', text: 'Loses quick games: 30% in games of 20 moves or fewer', good: false }, { k: 'long', text: 'Strong in long games: 61% after move 40', good: true }]);
const few = base(); Object.values(few.phases).forEach(p => (p.g = C.TAG_MIN.phase - 1)); few.total_games = C.TAG_MIN.games - 1; few.opp_side_castling = C.TAG_MIN.opposite - 1; few.opp_side_win_pct = 100;
eq('tags: none below the minimum number of games', C.strengthTags(few), []);
const many = base(); Object.assign(many, { mates_given: 20, castling: { none: 40 }, opp_side_castling: 12, opp_side_win_pct: 70 });
ok('at most 4 tags', C.strengthTags(many).length === 4);

// ---------------------------------------------------------------- fetchers with a fake fetch
const res = (status, body) => ({ status, ok: status < 300, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
const ccg = (at, over = {}) => ({ url: 'https://www.chess.com/game/live/' + at, end_time: at, time_class: 'rapid', rules: 'chess', rated: true,
  white: { username: 'Tester', rating: 1500, result: 'win' }, black: { username: 'Opp', rating: 1490, result: 'checkmated' }, pgn: pgn('Tester', 'Opp', '1-0', '1. e4 e5 2. Qh5 Ke7 3. Qxe5#'), ...over });
const lig = (id, at, over = {}) => ({ id, createdAt: at * 1000, speed: 'blitz', variant: 'standard', rated: true, status: 'resign', winner: 'black',
  players: { white: { user: { name: 'Opp' }, rating: 1700 }, black: { user: { name: 'Tester' }, rating: 1710 } }, opening: { name: 'French Defense' }, pgn: pgn('Opp', 'Tester', '0-1', '1. e4 e6'), ...over });
let log = [], busy = { lichess: 0, chesscom: 0 }, worst = 0, limit429 = 0;
const site = u => (u.includes('lichess.org') ? 'lichess' : 'chesscom');
const fake = routes => async url => {
  log.push(url);
  const k = site(url);
  worst = Math.max(worst, ++busy[k]);
  await new Promise(r => setTimeout(r, 1));
  busy[k]--;
  if (limit429 && url.includes('/api/games/')) { limit429--; return res(429, ''); }
  const hit = Object.entries(routes).find(([end]) => url.split('?')[0].endsWith(end));
  return hit ? res(200, hit[1]) : res(404, 'no');
};
const routes = {
  '/api/user/tester': { perfs: { rapid: { rating: 1800, games: 20 }, blitz: { rating: 1700.4, games: 5, prov: true } } },
  '/api/games/user/tester': [lig('aaaaaaaa', 500), lig('bbbbbbbb', 100, { variant: 'chess960' })].map(x => JSON.stringify(x)).join('\n') + '\n',
  '/player/tester/stats': { chess_rapid: { last: { rating: 1400 }, best: { rating: 1550 }, record: { win: 3, loss: 2, draw: 1 } } },
  '/player/tester/games/archives': { archives: ['https://api.chess.com/pub/player/tester/games/2026/10', 'https://api.chess.com/pub/player/tester/games/2026/11'] },
  '/games/2026/11': { games: [ccg(400), ccg(450, { time_class: 'bullet' }), ccg(460, { rated: false }), ccg(470, { rules: 'bughouse' })] },
  '/games/2026/10': { games: [ccg(300), ccg(200)] },
};
const who = { person_id: 'p1', lichess: 'Tester', chesscom: 'tester' };
const slept = [], sleep = async ms => { slept.push(ms); };
limit429 = 1;
const got = await C.fetchPlayerStats(who, fake(routes), { sleep });
eq('429: waits 60 s and tries once more', slept, [60000]);
eq('both sites, rated rapid and blitz standard only', [got.games, got.problems, got.row.sources], [4, [], [{ site: 'lichess', username: 'Tester', games: 1 }, { site: 'chesscom', username: 'tester', games: 3 }]]);
eq('ratings', got.row.ratings, { lichess: { rapid: { r: 1800, prov: false, games: 20 }, blitz: { r: 1700, prov: true, games: 5 } }, chesscom: { rapid: { r: 1400, best: 1550, w: 3, d: 1, l: 2 }, blitz: null } });
eq('recent: newest first across sites, with link, how and opening', [got.row.recent[0].url, got.row.recent[0].opening, got.row.recent[0].how, got.row.recent[1].site], ['https://lichess.org/aaaaaaaa', 'French Defense', 'resignation', 'chesscom']);
eq('newest archive month first', log.filter(u => u.includes('/games/2026/')).map(u => u.slice(-2)), ['11', '10']);
ok('one request at a time per site, also with two players at once', (await Promise.all([C.fetchPlayerStats(who, fake(routes)), C.fetchPlayerStats(who, fake(routes))])) && worst === 1, 'worst ' + worst);
log = [];
const capped = await C.fetchPlayerStats(who, fake(routes), { max: 1 });
ok('the cap stops the month loop', !log.some(u => u.endsWith('/2026/10')) && capped.row.sources[1].games === 1);
const big = C.statsRow(Array.from({ length: 700 }, (_, i) => ({ site: i % 2 ? 'lichess' : 'chesscom', at: i, me: 'w', pgn: '1. e4 e5 1-0', result: '1-0' })), [{ site: 'lichess', username: 'a1' }, { site: 'chesscom', username: 'a1' }], {});
eq('500 games in total across both sites', [big.summary.total_games, big.sources[0].games + big.sources[1].games], [500, 500]);
const gone = await C.fetchPlayerStats({ person_id: 'p2', lichess: 'nobody', chesscom: 'tester' }, fake(routes));
eq('404: a message for that site, the other one still counts', [gone.games, gone.problems, gone.row.sources.length], [3, ['Lichess: no account nobody.'], 1]);
const none = await C.fetchPlayerStats({ person_id: 'p3', lichess: 'nobody', chesscom: '' }, fake(routes));
eq('no account at all: nothing to save', [none.row, none.games], [null, 0]);
const empty = await C.fetchPlayerStats(who, fake({ ...routes, '/api/games/user/tester': '', '/player/tester/games/archives': { archives: [] } }));
ok('no games: a row with ratings and zero games', empty.games === 0 && empty.row.summary.total_games === 0 && empty.row.recent.length === 0 && empty.problems.length === 0);
const refused = await C.fetchPlayerStats({ person_id: 'p4', lichess: 'tester' }, fake({ '/api/user/tester': routes['/api/user/tester'] }));
eq('account found but games refused: a failure, nothing saved', [refused.row, refused.problems], [null, ['Lichess did not give the games of tester.']]);
const down = await C.fetchPlayerStats(who, async url => (site(url) === 'lichess' ? res(500, '') : res(404, '')));
eq('a failed site: no row, no throw', [down.row, down.problems.some(x => x === 'Lichess answered 500.')], [null, true]);
const hang = await C.fetchPlayerStats({ person_id: 'p', lichess: 'tester' }, () => new Promise(() => {}), { timeoutMs: 20 });
eq('timeout', hang.problems, ['Lichess did not answer in time.']);
const ctl = new AbortController();
const stopping = C.fetchPlayerStats(who, () => new Promise(() => {}), { signal: ctl.signal });
setTimeout(() => ctl.abort(), 5);
ok('Stop ends a run that waits', await stopping.then(() => false, e => e.name === 'Stopped'));
ok('after timeout and stop the queue still works', (await C.fetchPlayerStats(who, fake(routes))).games === 4);

// sample data
const smp = C.sampleStats(7, 1650), ss = smp.summary;
ok('sampleStats is deterministic and varies', JSON.stringify(smp) === JSON.stringify(C.sampleStats(7, 1650)) && JSON.stringify(smp.summary) !== JSON.stringify(C.sampleStats(8, 1650).summary));
ok('sampleStats is consistent', Array.from({ length: 56 }, (_, i) => C.sampleStats(i + 1, 1200 + i * 10)).every(x => {
  const y = x.summary, P = y.phases;
  return y.total_games > 50 && y.score.w + y.score.d + y.score.l === y.total_games && y.castling.oo + y.castling.ooo + y.castling.none === y.total_games
    && P.short_le20.g + P.mid_21_40.g + P.end_41_plus.g === y.total_games && x.sources.reduce((a, b) => a + b.games, 0) === y.total_games
    && x.recent.length === 10 && x.recent.every(g => /^https:\/\/(lichess\.org|www\.chess\.com)\//.test(g.url)) && JSON.stringify(x).length < 16000;
}), JSON.stringify(ss).slice(0, 100));

// ---------------------------------------------------------------- database
const db = new PGlite();
const q = async (sql, p) => (await db.query(sql, p)).rows;
const su = async () => { await db.exec('reset role'); await db.exec("select set_config('request.jwt.claims','',false)"); };
const as = async email => { await db.exec('reset role'); await db.exec('set role authenticated'); await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ email })]); };
const anon = async () => { await db.exec('reset role'); await db.exec('set role anon'); await db.exec("select set_config('request.jwt.claims','',false)"); };
const err = async (sql, p) => { try { await db.query(sql, p); return null; } catch (e) { return e.message; } };
const expectErr = async (n, sql, p, re) => { const m = await err(sql, p); ok(n, m !== null && (!re || re.test(m)), 'got: ' + m); };
const one = async (sql, p) => Object.values((await q(sql, p))[0])[0];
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
const mig = fs.readFileSync(new URL('../supabase/migrations/040_player_stats.sql', import.meta.url), 'utf8');
await db.exec(mig);
await db.exec(mig);
ok('schema.sql has the migration, and it runs again', fs.readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8').replace(/\r/g, '').includes(mig.replace(/\r/g, '')));

await db.exec("insert into hosts (email, permanent) values ('org@x.com', true)");
const mkPerson = async (name, email) => { const id = await one('insert into people (name, lichess) values ($1,$2) returning id', [name, name.toLowerCase()]); await db.query('insert into person_contacts (person_id, email) values ($1,$2)', [id, email]); return id; };
const p1 = await mkPerson('Ann', 'ann@x.com'), p2 = await mkPerson('Bob', 'bob@x.com');
await as('org@x.com');
await db.exec("insert into seasons (name, slug, n_teams, team_size, board_min) values ('S1','s1',4,4,0), ('S2','s2',4,4,0)");
const sid = await one("select id from seasons where slug='s1'"), other = await one("select id from seasons where slug='s2'");
await db.query("insert into hosts (email, season_id) values ('h1@x.com',$1), ('h2@x.com',$2)", [sid, other]);
await db.query('select set_entries($1,true)', [sid]);
await as('ann@x.com'); await db.query('select join_season($1,false,false,$2)', [sid, 'abcdef01']);

const good = { person_id: p1, ...smp };
const save = 'select save_player_stats($1,$2)', J = x => JSON.stringify(x);
await anon(); await expectErr('anon cannot save', save, [sid, J([good])], /permission denied/);
await as('ann@x.com'); await expectErr('a player cannot save', save, [sid, J([good])], /Only a host/);
await as('h2@x.com');
await expectErr('the host of another season cannot save', save, [sid, J([good])], /Only a host/);
await expectErr('a person who is not in the host\'s season', save, [other, J([good])], /not in this season/);
await as('h1@x.com');
await expectErr('a person who has not entered', save, [sid, J([{ ...good, person_id: p2 }])], /not in this season/);
await expectErr('bad game link', save, [sid, J([{ ...good, recent: [{ ...smp.recent[0], url: 'javascript:alert(1)' }] }])], /must start with/);
await expectErr('look-alike host name', save, [sid, J([{ ...good, recent: [{ ...smp.recent[0], url: 'https://lichess.org.evil.example/x' }] }])], /must start with/);
await expectErr('oversized row', save, [sid, J([{ ...good, summary: { pad: 'x'.repeat(33000) } }])], /too large/);
await expectErr('wrong type', save, [sid, J([{ ...good, tags: {} }])], /not valid/);
await expectErr('not a list', save, [sid, J(good)], /not valid/);
await expectErr('bad person id', save, [sid, J([{ ...good, person_id: 'x' }])], /not valid/);
await expectErr('bad username', save, [sid, J([{ ...good, sources: [{ site: 'lichess', username: '<b>', games: 1 }] }])], /not valid/);
ok('the season host saves real fetched and sample rows', await one(save, [sid, J([{ ...got.row, person_id: p1 }])]) === 1 && await one(save, [sid, J([good])]) === 1);
ok('a row with no games saves too', await one(save, [sid, J([{ ...empty.row, person_id: p1 }])]) === 1);
await db.query(save, [sid, J([good])]);
await anon();
ok('everyone reads it, one row per person', (await q('select * from player_stats')).length === 1 && (await q('select summary from player_stats'))[0].summary.total_games === ss.total_games);
await as('h1@x.com');
await expectErr('no direct writes', 'update player_stats set tags = $1', ['[]'], /permission denied/);
await su();
await db.query('delete from player_stats');
await db.query('insert into season_players (season_id, person_id, team_id, pot) select $1, $2, id, \'A\' from (select id from teams limit 0) t', [sid, p2]);
const tid = await one("insert into teams (season_id, name) values ($1,'T') returning id", [sid]);
await db.query("insert into season_players (season_id, person_id, team_id, pot) values ($1,$2,$3,'A')", [sid, p2, tid]);
await as('h1@x.com');
ok('a person playing in the season counts', await one(save, [sid, J([{ ...good, person_id: p2 }])]) === 1);

// ---------------------------------------------------------------- UI in jsdom (demo store)
const dom = new JSDOM('<!doctype html><html><body><header><div id="top"></div></header><nav id="nav"></nav><main id="app"></main></body></html>', { url: 'http://localhost/' });
for (const k of ['window', 'document', 'location', 'history', 'localStorage']) globalThis[k] = k === 'window' ? dom.window : dom.window[k];
globalThis.CSS = { escape: x => String(x) };
const { demoStore, sampleStats } = await import('../js/data.js');
const { setStore, setMe, setLG, setEN, setAU, SD, setSD } = await import('../js/modules/state.js');
const { ui } = await import('../js/modules/core.js');
await import('../js/modules/ui-shell.js');
const { auLot, auPots } = await import('../js/modules/auction.js');
const P = await import('../js/modules/player-stats.js');
ok('data.js exports sampleStats', sampleStats === C.sampleStats);

const evil = '<img src=x onerror=alert(1)>';
const row = { person_id: 'p1', ...structuredClone(smp), fetched_at: '2026-12-20T00:00:00Z' };
row.recent[0] = { ...row.recent[0], opp: evil, opening: evil, how: evil, url: 'javascript:alert(1)' };
row.tags = [{ k: 'x', text: evil, good: true }];
row.summary.avg_moves = evil;
const season = { id: 's1', name: 'S', teamSize: 6, sTierCount: 0 };
const lot = { person_id: 'p1', name: 'Ann', pot: 'A', rank: 1, rating: 1800, base: 800000, next_bid: 800000, lichess: 'ann' };
const team = { team_id: 't1', idx: 1, name: 'T1', cnt: [1, 0, 0, 0], players: [], wallet_ab: 5e6, wallet_cd: 2e6, max_bid: 3e6, reserve_ab: 0, reserve_cd: 0 };
const au = { sid: 's1', offset: 0, log: [], logV: -1, sig: '', check: null, st: { auction: { status: 'live', phase: 'r1', lot_state: 'bidding', lot_no: 1, lot_price: null, lot_leader: null, lot_ends_at: new Date().toISOString() },
  lot, teams: [team], bids: [], unsold: [lot, { ...lot, person_id: 'p9', name: 'No Stats' }], pots: [{ pot: 'A', left: 2, need: 0, spare: 2, bases: [] }] } };
let calls = 0, have = [];
setStore({ playerStats: async () => { calls++; return have; } });
setLG({ season, pm: {} }); setMe({ isAdmin: false, captainOf: ['t1'] }); setAU(au); ui.formDirty = true;
const app = document.getElementById('app'), draw = () => { app.innerHTML = auLot(); };
await P.statsLoad(); draw();
ok('no data: no card', !app.querySelector('.pstats') && !!app.querySelector('.bidb'));
P.PS.sid = null; have = [row]; calls = 0;
await P.statsLoad(); await P.statsLoad(); await P.statsLoad(); draw();
eq('one request for the season, none for the next polls', calls, 1);
const card = app.querySelector('.pstats');
ok('the card shows ratings, form, record and 5 games', !!card && /Lichess rapid\s*1650/.test(card.textContent) && card.querySelectorAll('.psform .pill').length === 10 && /score /.test(card.textContent) && card.querySelectorAll('.psgames li').length === 5);
ok('the bid button comes before the card', !!(app.querySelector('.bidb').compareDocumentPosition(card) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING));
ok('names, openings and tags are escaped; a bad link is not a link', !app.querySelector('img') && app.innerHTML.includes('&lt;img') && !app.querySelector('a[href^="javascript"]') && card.querySelectorAll('.psgames a').length === 4);
ok('form chips carry text, not only colour', [...card.querySelectorAll('.psform .pill')].every(x => /^[WDL] (Win|Draw|Loss)$/.test(x.textContent)));
ok('All stats starts closed', !card.querySelector('details.psall').open);
app.querySelector('details.psall').open = true; draw();   // a poll re-render before the toggle event of the click arrived
ok('All stats stays open after a re-render', app.querySelector('details.psall[data-k="pstats"]').open);
app.innerHTML = ''; draw();
ok('after another screen, the stored choice still opens it', app.querySelector('details.psall').open);
app.innerHTML = auPots();
ok('Pots: a button only for a player with stats', app.querySelectorAll('.pslink').length === 1 && app.querySelector('.pslink').dataset.id === 'p1');
ui.statsP = 'p1'; app.innerHTML = auPots();
ok('Pots: the picked player\'s card with Close', !!app.querySelector('.pstats [data-act="psclose"]'));
ui.statsP = null;
P.PS.sid = null; have = Object.assign([], { missing: true }); await P.statsLoad(); draw();
ok('before the migration: no card, no host buttons', !app.querySelector('.pstats') && P.statsButtons() === '' && P.statsProgress() === '');
P.PS.sid = null; setStore({ playerStats: async () => { throw new Error('offline'); } }); await P.statsLoad(); draw();
ok('a failed load is silent and the bid box stays', !app.querySelector('.pstats') && !!app.querySelector('.bidb'));

// The load runs beside start-up: before the route is read, the default view is set and nothing may re-render.
P.PS.sid = null; have = [row]; setStore({ playerStats: async () => have }); ui.formDirty = false; ui.view = 'fixtures';
location.hash = '#/s/setup'; app.innerHTML = 'untouched'; await P.statsLoad();
ok('no re-render (and no new address) on a screen without stats', app.innerHTML === 'untouched' && location.hash === '#/s/setup');

// host run
localStorage.clear();
const demo = demoStore();
setStore(demo); demo.setActAs?.('admin');
const s4 = (await demo.listSeasons()).find(x => x.slug === 'season-4');
setLG({ season: s4, pm: {} }); setMe({ isAdmin: true, captainOf: [] });
const pool = (await demo.hostEntryPool(s4.id)).slice(0, 6);
setEN({ pool }); setSD({ ...SD, table: [] }); P.PS.sid = null;
app.innerHTML = P.statsButtons() + P.statsProgress();
const run = P.statsFetch(false);
ok('while running: a Stop button and a count', !!app.querySelector('[data-act="psstop"]') && /0 of 0|of 6/.test(app.querySelector('#ps-job').textContent));
await run;
eq('demo: six players saved', (await demo.playerStats(pool.map(x => x.person_id))).length, 6);
ok('the run reports 6 of 6', /6 of 6/.test(app.querySelector('#ps-job').textContent), app.textContent);
await P.statsFetch(false);
eq('fetched in the last 24 h: skipped', [P.JOB.total, P.JOB.skipped], [0, 6]);
const again = P.statsFetch(true);
await new Promise(r => setTimeout(r, 60));
P.JOB.ctl.abort();
app.innerHTML = '';   // the host left the screen
await again;
ok('Fetch again reads all, Stop ends it, leaving the screen breaks nothing', P.JOB.total === 6 && P.JOB.done < 6 && !P.JOB.running && /Stopped/.test(P.JOB.end), JSON.stringify([P.JOB.total, P.JOB.done, P.JOB.end]));

// One site fails: a complete row is kept, and a row that misses a site is not "fresh".
const realFetch = globalThis.fetch, solo = [{ person_id: 'p-1', name: 'Solo', lichess: 'solo_li', chesscom: 'solo_cc' }];
globalThis.fetch = async u => {
  const u2 = String(u), res = (status, body) => ({ status, ok: status === 200, text: async () => body });
  if (u2.includes('lichess.org')) return res(500, '');
  if (u2.endsWith('/stats')) return res(200, JSON.stringify({ chess_rapid: { last: { rating: 1500 }, record: {} } }));
  if (u2.endsWith('/archives')) return res(200, JSON.stringify({ archives: ['https://api.chess.com/pub/player/solo_cc/games/2026/12'] }));
  return res(200, JSON.stringify({ games: [{ url: 'https://www.chess.com/game/live/1', pgn: '1. e4 e5 2. Nf3 1-0', time_class: 'rapid', rated: true, rules: 'chess', end_time: 1796077939,
    white: { username: 'solo_cc', rating: 1500, result: 'win' }, black: { username: 'other', rating: 1490, result: 'resigned' } }] }));
};
const now = new Date().toISOString(), both = [{ site: 'lichess', username: 'solo_li', games: 9 }, { site: 'chesscom', username: 'solo_cc', games: 9 }];
let saved = [], stored = [];
setStore({ playerStats: async () => stored, savePlayerStats: async (sid, rows) => { saved.push(...rows); } });
setEN({ pool: solo }); setSD({ ...SD, table: [] });
stored = [{ person_id: 'p-1', sources: both, fetched_at: now }];
await P.statsFetch(false);
eq('complete and recent: skipped', [P.JOB.skipped, saved.length], [1, 0]);
await P.statsFetch(true);
ok('a failed site does not replace a complete row', saved.length === 0 && P.JOB.problems.some(x => /kept the earlier stats/.test(x)), JSON.stringify(P.JOB.problems));
stored = [{ person_id: 'p-1', sources: both.slice(1), fetched_at: now }];
await P.statsFetch(false);
eq('a recent row that misses a site is read again', [P.JOB.skipped, saved.length], [0, 1]);
globalThis.fetch = realFetch; setStore(demo);

demo.setActAs('nobody');
ok('demo: only a host saves', await demo.savePlayerStats(s4.id, []).then(() => false, e => /Only a host/.test(e.message)));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
