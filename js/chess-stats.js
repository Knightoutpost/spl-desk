// Player stats from public Lichess and Chess.com games (migration 040). No DOM; runs in the browser and in Node.
//
// DEFINITIONS (one place, used by the numbers on screen):
//   game          a standard chess game from the normal start position with a decided result (1-0, 0-1, 1/2-1/2)
//                 and at least one move. Variants, custom positions and unfinished games are skipped.
//   moves         full moves: ceil(half moves / 2). avg_moves and median_moves count these.
//   my / opp      the player's own half moves / the opponent's half moves.
//   score_pct     (wins + draws / 2) / games, one decimal.
//   checks        half moves ending in "+" or "#". captures: half moves with "x".
//   piece shares  share of all MY half moves. Castling is in the total but belongs to no piece, so the six
//                 shares add up to a little under 100. pawn_move_share_pct = piece_share_pct.pawn.
//   early/opening MY first 10 moves (EARLY).
//   flank pawns   pawn moves in the opening from files a, b, c, f, g, h. center pawns: files d, e.
//                 opening_flank_pawn_pct = flank / (flank + center). A capture counts for the file it leaves.
//   queenside /   the part of the flank pawn moves on files a, b / on files g, h (c and f are in neither).
//   kingside
//   fianchetto    % of games with that colour with a quiet bishop move to b2 or g2 (b7 or g7) in the opening.
//   castle move   the move number of my O-O / O-O-O. null when it never happened.
//   opp_side      games where both sides castled, to different wings. opp_side_win_pct = wins / those games.
//   phases        by game length in moves: short <= 20, mid 21 to 40, end >= 41; deep >= 50 is also in end.
//   king_moves_per_endgame  my king moves (not castling) from move 41 on, per game of 41 moves or more.
//   mates_given / mates_taken  games where my / the opponent's half move ends in "#".

export const EARLY = 10;
export const MAX_GAMES = 500;
export const MAX_MONTHS = 36;              // Chess.com: monthly archives read per player, newest first
export const TAG_MIN = { phase: 20, games: 30, opposite: 10 };

const pc = (a, b) => (b ? Math.round((a * 1000) / b) / 10 : 0);
const avg = (a, b, d = 1) => (b ? Math.round((a * 10 ** d) / b) / 10 ** d : 0);
const low = x => String(x ?? '').trim().toLowerCase();

const headers = pgn => Object.fromEntries([...String(pgn).matchAll(/^[ \t]*\[(\w+)[ \t]+"((?:[^"\\]|\\.)*)"\][ \t]*\r?$/gm)].map(m => [m[1], m[2].replace(/\\(.)/g, '$1')]));

const SAN = /^(O-O(-O)?|[KQRBN][a-h]?[1-8]?x?[a-h][1-8]|([a-h]x)?[a-h][1-8](=?[QRBN])?)[+#]?$/;

// The half moves of a PGN: comments (clocks), variations, NAGs, move numbers and annotation marks removed.
export function sanMoves(pgn) {
  let s = String(pgn).replace(/^[ \t]*\[\w+[ \t]+"(?:[^"\\]|\\.)*"\][ \t]*\r?$/gm, ' ').replace(/\{[^}]*\}/g, ' ').replace(/;[^\n]*/g, ' ');
  for (let prev = null; prev !== s;) { prev = s; s = s.replace(/\([^()]*\)/g, ' '); }
  return s.replace(/\$\d+/g, ' ').split(/\s+/)
    .map(t => t.replace(/^\d+\.+/, '').replace(/[!?]+$/, '').replace(/^0-0-0/, 'O-O-O').replace(/^0-0/, 'O-O'))
    .filter(t => SAN.test(t));
}

// One game (a PGN string, or { pgn, me, result, ... }) seen from the player. null = not counted.
function read(game, names) {
  const g = typeof game === 'string' ? { pgn: game } : game;
  if (!g?.pgn) return null;
  const h = headers(g.pgn);
  if ((h.Variant && low(h.Variant) !== 'standard') || h.SetUp === '1' || h.FEN) return null;
  if ((g.variant && g.variant !== 'standard') || (g.rules && g.rules !== 'chess')) return null;
  const res = g.result || h.Result;
  if (!['1-0', '0-1', '1/2-1/2'].includes(res)) return null;
  const me = g.me || (names.has(low(h.White)) ? 'w' : names.has(low(h.Black)) ? 'b' : null);
  if (!me) return null;
  const moves = sanMoves(g.pgn);
  if (!moves.length) return null;
  const result = res === '1/2-1/2' ? 'd' : (res === '1-0') === (me === 'w') ? 'w' : 'l';
  return { g, h, me, result, moves };
}

const namesOf = username => new Set([username].flat().map(low).filter(Boolean));
const FILES_CENTER = 'de';

// games: PGN strings or game objects. username: one name, or one per site.
export function analyzeGames(games, username) {
  const names = namesOf(username);
  const lengths = [], my = { checks: 0, caps: 0, moves: 0 }, opp = { checks: 0, caps: 0 };
  const piece = { pawn: 0, knight: 0, bishop: 0, rook: 0, queen: 0, king: 0 }, PIECE = { N: 'knight', B: 'bishop', R: 'rook', Q: 'queen', K: 'king' };
  const promo = {}, castling = { oo: 0, none: 0, ooo: 0 }, castleAt = { oo: 0, ooo: 0 };
  const phase = () => ({ g: 0, w: 0, d: 0, l: 0 });
  const phases = { short_le20: phase(), mid_21_40: phase(), end_41_plus: phase(), deep_50_plus: phase() };
  const col = { w: { g: 0, f: 0 }, b: { g: 0, f: 0 } }, score = { w: 0, d: 0, l: 0 };
  let flank = 0, center = 0, queenside = 0, kingside = 0, oppPromo = 0, oppSide = 0, oppSideWins = 0, endKing = 0, given = 0, taken = 0;
  for (const game of games || []) {
    const x = read(game, names);
    if (!x) continue;
    const { me, result, moves } = x;
    const n = Math.ceil(moves.length / 2);
    lengths.push(n);
    score[result]++;
    col[me].g++;
    let mine = null, theirs = null, fian = false, gave = false, got = false;
    moves.forEach((san, k) => {
      const isMine = (k % 2 === 0) === (me === 'w'), no = Math.floor(k / 2) + 1;
      const check = /[+#]$/.test(san), cap = san.includes('x'), castle = san.startsWith('O-O') ? (san.startsWith('O-O-O') ? 'ooo' : 'oo') : null;
      const up = /=?([QRBN])[+#]?$/.exec(san), prom = up && /^[a-h]/.test(san) ? up[1] : null;
      if (!isMine) {
        if (check) opp.checks++;
        if (cap) opp.caps++;
        if (prom) oppPromo++;
        if (castle) theirs = castle;
        if (san.endsWith('#')) got = true;
        return;
      }
      my.moves++;
      if (check) my.checks++;
      if (cap) my.caps++;
      if (prom) promo[prom] = (promo[prom] || 0) + 1;
      if (san.endsWith('#')) gave = true;
      if (castle) { mine = castle; castleAt[castle] += no; return; }
      const p = PIECE[san[0]] || 'pawn';
      piece[p]++;
      if (p === 'king' && no >= 41) endKing++;
      if (no > EARLY) return;
      if (p === 'pawn') {
        if (FILES_CENTER.includes(san[0])) center++; else flank++;
        if ('ab'.includes(san[0])) queenside++;
        if ('gh'.includes(san[0])) kingside++;
      }
      if (p === 'bishop' && !cap && new RegExp(me === 'w' ? '[bg]2[+#]?$' : '[bg]7[+#]?$').test(san)) fian = true;
    });
    if (fian) col[me].f++;
    if (gave) given++;
    if (got) taken++;
    castling[mine || 'none']++;
    if (mine && theirs && mine !== theirs) { oppSide++; if (result === 'w') oppSideWins++; }
    for (const [key, hit] of [['short_le20', n <= 20], ['mid_21_40', n > 20 && n <= 40], ['end_41_plus', n > 40], ['deep_50_plus', n >= 50]]) {
      if (hit) { phases[key].g++; phases[key][result]++; }
    }
  }
  const total = lengths.length, sorted = [...lengths].sort((a, b) => a - b);
  const median = total ? (sorted[(total - 1) >> 1] + sorted[total >> 1]) / 2 : 0;
  Object.values(phases).forEach(p => { p.score_pct = pc(p.w + p.d / 2, p.g); p.share_pct = pc(p.g, total); });
  const share = Object.fromEntries(Object.entries(piece).map(([k, v]) => [k, pc(v, my.moves)]));
  return {
    total_games: total,
    avg_moves: avg(lengths.reduce((a, b) => a + b, 0), total),
    median_moves: median,
    checks_per_game_my: avg(my.checks, total, 2),
    checks_per_game_opp: avg(opp.checks, total, 2),
    captures_per_game_my: avg(my.caps, total, 2),
    captures_per_game_opp: avg(opp.caps, total, 2),
    pawn_move_share_pct: share.pawn,
    opening_flank_pawn_pct: pc(flank, flank + center),
    opening_flank_pawns: flank,
    opening_center_pawns: center,
    queenside_pushes_early: queenside,
    kingside_pushes_early: kingside,
    my_promotions: promo,
    my_promotions_total: Object.values(promo).reduce((a, b) => a + b, 0),
    opp_promotions_total: oppPromo,
    castling,
    avg_castle_oo_move: castling.oo ? avg(castleAt.oo, castling.oo) : null,
    avg_castle_ooo_move: castling.ooo ? avg(castleAt.ooo, castling.ooo) : null,
    opp_side_castling: oppSide,
    opp_side_win_pct: pc(oppSideWins, oppSide),
    fianchetto_white_pct: pc(col.w.f, col.w.g),
    fianchetto_black_pct: pc(col.b.f, col.b.g),
    phases,
    king_moves_per_endgame: avg(endKing, phases.end_41_plus.g),
    piece_share_pct: share,
    mates_given: given,
    mates_taken: taken,
    score: { ...score, score_pct: pc(score.w + score.d / 2, total) },
  };
}

// Up to 4 short facts, strongest signal first. A phase tag needs TAG_MIN.phase games in the phase, a whole-record
// tag TAG_MIN.games games, the opposite castling tag TAG_MIN.opposite such games.
export function strengthTags(summary) {
  const out = [], s = summary, all = s?.score?.score_pct ?? 0, total = s?.total_games ?? 0;
  const add = (w, k, good, text) => out.push({ w, k, good, text });
  for (const [key, k, strong, weak, what] of [
    ['end_41_plus', 'long', 'Strong in long games', 'Fades in long games', 'after move 40'],
    ['short_le20', 'short', 'Strong in quick fights', 'Loses quick games', 'in games of 20 moves or fewer'],
    ['mid_21_40', 'mid', 'Strong in the middlegame', 'Weak in the middlegame', 'in games of 21 to 40 moves'],
  ]) {
    const p = s?.phases?.[key];
    if (!p || p.g < TAG_MIN.phase) continue;
    const gap = p.score_pct - all;
    if (gap >= 5 && p.score_pct >= 50) add(gap, k, true, `${strong}: ${Math.round(p.score_pct)}% ${what}`);
    else if (gap <= -5 && p.score_pct < 50) add(-gap, k, false, `${weak}: ${Math.round(p.score_pct)}% ${what}`);
  }
  if (total >= TAG_MIN.games) {
    const mate = pc(s.mates_given, s.score.w), none = pc(s.castling.none, total);
    if (mate >= 15) add(mate - 10, 'mates', true, `Finishes with mate: ${Math.round(mate)}% of wins`);
    if (none >= 25) add(none - 18, 'king', false, `Often does not castle: ${Math.round(none)}% of games`);
    if (all >= 55) add(all - 50, 'form', true, `Winning record: ${Math.round(all)}% over ${total} games`);
  }
  if (s?.opp_side_castling >= TAG_MIN.opposite) {
    const w = s.opp_side_win_pct;
    if (w >= 55) add(w - 50, 'opposite', true, `Likes opposite castling: wins ${Math.round(w)}%`);
    else if (w <= 40) add(50 - w, 'opposite', false, `Struggles with opposite castling: wins ${Math.round(w)}%`);
  }
  return out.sort((a, b) => b.w - a.w).slice(0, 4).map(({ k, text, good }) => ({ k, text, good }));
}

const whenOf = (g, h) => {
  const t = g.at ?? (h.UTCDate ? `${h.UTCDate.replace(/\./g, '-')}T${h.UTCTime || '00:00:00'}Z` : h.Date ? h.Date.replace(/\./g, '-') : null);
  const d = new Date(t ?? NaN);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
// Chess.com has no opening name, only the address of its opening page: the words before the first move number.
export const openingFromUrl = url => (String(url || '').split('/openings/')[1] || '').split(/[?#]/)[0].replace(/(\.\.\.|-)\d.*$/, '').replace(/-/g, ' ');

export function recentGames(games, username, n = 10) {
  const names = namesOf(username);
  return (games || []).map(game => read(game, names)).filter(Boolean).map(({ g, h, me, result, moves }) => {
    const mine = me === 'w' ? 'white' : 'black', other = me === 'w' ? 'black' : 'white', num = v => (Number.isFinite(+v) && +v > 0 ? +v : null);
    const url = g.url || h.Link || h.Site || '';
    return {
      at: whenOf(g, h),
      site: g.site || (/chess\.com/i.test(url + (h.Site || '')) ? 'chesscom' : 'lichess'),
      url: /^https:\/\/(lichess\.org|www\.chess\.com)\//.test(url) ? url : null,
      time_class: g.time_class || null,
      opp: g[other]?.name || h[me === 'w' ? 'Black' : 'White'] || '?',
      opp_rating: num(g[other]?.rating ?? h[me === 'w' ? 'BlackElo' : 'WhiteElo']),
      my_rating: num(g[mine]?.rating ?? h[me === 'w' ? 'WhiteElo' : 'BlackElo']),
      colour: me,
      result,
      how: g.how || (moves[moves.length - 1].endsWith('#') ? 'checkmate' : ''),
      opening: g.opening || h.Opening || openingFromUrl(h.ECOUrl),
    };
  }).sort((a, b) => String(b.at || '').localeCompare(String(a.at || ''))).slice(0, n);
}

// ------------------------------------------------------------------ fetching (public APIs, no key)

const SITE_NAME = { lichess: 'Lichess', chesscom: 'Chess.com' };
const chains = { lichess: Promise.resolve(), chesscom: Promise.resolve() };
export const stopped = () => Object.assign(new Error('Stopped.'), { name: 'Stopped' });
const pause = (ms, signal) => new Promise((done, fail) => {
  if (signal?.aborted) return fail(stopped());
  const stop = () => { clearTimeout(t); fail(stopped()); };
  const t = setTimeout(() => { signal?.removeEventListener('abort', stop); done(); }, ms);
  signal?.addEventListener('abort', stop, { once: true });
});

// One GET. Requests to one site run strictly one at a time. 429: wait 60 s and try once more.
// Returns the body text, or null when the account does not exist.
function get(site, url, fetchFn, { signal, timeoutMs = 30000, sleep = pause, accept = 'application/json' } = {}) {
  const run = async () => {
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw stopped();
      const ctl = new AbortController(), stop = () => ctl.abort();
      let timer;
      signal?.addEventListener('abort', stop, { once: true });
      try {
        // The race also ends a fetch that ignores the abort signal.
        const res = await Promise.race([
          (async () => {
            const r = await fetchFn(url, { headers: { Accept: accept }, signal: ctl.signal });
            return { status: r.status, ok: r.ok, body: r.ok ? await r.text() : '' };
          })(),
          new Promise((_, fail) => {
            timer = setTimeout(() => { ctl.abort(); fail(new Error('timeout')); }, timeoutMs);
            ctl.signal.addEventListener('abort', () => fail(new Error('timeout')), { once: true });
          }),
        ]);
        if (res.status === 404 || res.status === 410) return null;
        if (res.status !== 429 || attempt) {
          if (!res.ok) throw new Error(`${SITE_NAME[site]} answered ${res.status}.`);
          return res.body;
        }
      } catch (e) {
        if (signal?.aborted) throw stopped();
        if (ctl.signal.aborted) throw new Error(`${SITE_NAME[site]} did not answer in time.`);
        throw e;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
      }
      await sleep(60000, signal);
    }
  };
  const next = chains[site].then(run);
  chains[site] = next.catch(() => {});
  return next;
}

const CC = 'https://api.chess.com/pub/player/';
const CC_DRAW = { agreed: 'agreement', repetition: 'repetition', stalemate: 'stalemate', insufficient: 'insufficient material', '50move': '50 moves', timevsinsufficient: 'time against insufficient material' };
const CC_LOSS = { checkmated: 'checkmate', resigned: 'resignation', timeout: 'time', abandoned: 'abandonment' };

export function chesscomGame(j, username) {
  const w = j.white || {}, b = j.black || {}, me = low(w.username) === low(username) ? 'w' : low(b.username) === low(username) ? 'b' : null;
  const result = w.result === 'win' ? '1-0' : b.result === 'win' ? '0-1' : CC_DRAW[w.result] ? '1/2-1/2' : null;
  const loser = w.result === 'win' ? b.result : w.result;
  return { site: 'chesscom', url: j.url, at: (j.end_time || 0) * 1000, time_class: j.time_class, rules: j.rules, me, result, pgn: j.pgn,
    white: { name: w.username, rating: w.rating }, black: { name: b.username, rating: b.rating }, how: CC_DRAW[w.result] || CC_LOSS[loser] || '' };
}

// Rated rapid and blitz standard games, newest month first. null = no such account.
export async function fetchChesscomGames(username, fetchFn = globalThis.fetch, opts = {}) {
  const max = opts.max ?? MAX_GAMES;
  const list = await get('chesscom', CC + encodeURIComponent(low(username)) + '/games/archives', fetchFn, opts);
  if (list == null) return null;
  const months = (JSON.parse(list).archives || []).filter(u => String(u).startsWith(CC)).reverse().slice(0, opts.maxMonths ?? MAX_MONTHS);
  const out = [];
  for (const url of months) {
    if (out.length >= max) break;
    const body = await get('chesscom', url, fetchFn, opts);
    if (body == null) continue;
    out.push(...(JSON.parse(body).games || [])
      .filter(g => g.rated && g.rules === 'chess' && ['rapid', 'blitz'].includes(g.time_class) && g.pgn)
      .map(g => chesscomGame(g, username))
      .sort((a, b) => b.at - a.at));
  }
  return out.slice(0, max);
}

const LI_HOW = { mate: 'checkmate', resign: 'resignation', outoftime: 'time', timeout: 'abandonment', stalemate: 'stalemate', draw: 'draw' };

export function lichessGame(j, username) {
  const side = c => ({ name: j.players?.[c]?.user?.name || (j.players?.[c]?.aiLevel ? 'Stockfish' : 'Anonymous'), rating: j.players?.[c]?.rating });
  const w = side('white'), b = side('black'), me = low(w.name) === low(username) ? 'w' : low(b.name) === low(username) ? 'b' : null;
  const result = j.winner === 'white' ? '1-0' : j.winner === 'black' ? '0-1' : ['draw', 'stalemate', 'outoftime', 'timeout'].includes(j.status) ? '1/2-1/2' : null;
  return { site: 'lichess', url: 'https://lichess.org/' + j.id, at: j.createdAt || j.lastMoveAt || 0, time_class: j.speed, variant: j.variant, me, result, pgn: j.pgn,
    white: w, black: b, how: LI_HOW[j.status] || '', opening: j.opening?.name || '' };
}

export async function fetchLichessGames(username, fetchFn = globalThis.fetch, opts = {}) {
  const max = opts.max ?? MAX_GAMES;
  const url = `https://lichess.org/api/games/user/${encodeURIComponent(low(username))}?max=${max}&rated=true&perfType=rapid,blitz&pgnInJson=true&opening=true`;
  const body = await get('lichess', url, fetchFn, { ...opts, timeoutMs: opts.timeoutMs ?? 180000, accept: 'application/x-ndjson' });
  if (body == null) return null;
  return body.split('\n').filter(l => l.trim()).map(l => JSON.parse(l))
    .filter(g => g.variant === 'standard' && g.rated && ['rapid', 'blitz'].includes(g.speed) && g.pgn).map(g => lichessGame(g, username)).slice(0, max);
}

export async function fetchLichessRatingsFull(username, fetchFn = globalThis.fetch, opts = {}) {
  const body = await get('lichess', 'https://lichess.org/api/user/' + encodeURIComponent(low(username)), fetchFn, opts);
  if (body == null) return null;
  const u = JSON.parse(body);
  if (u.disabled) return null;
  const one = p => (p?.games > 0 && p.rating ? { r: Math.round(p.rating), prov: !!p.prov, games: p.games } : null);
  return { rapid: one(u.perfs?.rapid), blitz: one(u.perfs?.blitz) };
}

export async function fetchChesscomRatings(username, fetchFn = globalThis.fetch, opts = {}) {
  const body = await get('chesscom', CC + encodeURIComponent(low(username)) + '/stats', fetchFn, opts);
  if (body == null) return null;
  const j = JSON.parse(body), one = p => (p?.last?.rating ? { r: p.last.rating, best: p.best?.rating ?? null, w: p.record?.win ?? 0, d: p.record?.draw ?? 0, l: p.record?.loss ?? 0 } : null);
  return { rapid: one(j.chess_rapid), blitz: one(j.chess_blitz) };
}

// The stored row of one player, without person_id and fetched_at.
export function statsRow(games, accounts, ratings) {
  const list = [...games].sort((a, b) => b.at - a.at).slice(0, MAX_GAMES), names = accounts.map(a => a.username);
  const summary = analyzeGames(list, names);
  return {
    sources: accounts.map(a => ({ site: a.site, username: a.username, games: list.filter(g => g.site === a.site).length })),
    ratings, summary, recent: recentGames(list, names, 10), tags: strengthTags(summary),
  };
}

// Everything about one player: { person_id, lichess, chesscom }. Both sites run side by side.
// Returns { row, games, problems }. A missing account or a failed site is a line in problems; it never throws for one
// player. row is null when nothing worth saving came back. partial = a site failed, so games may be missing. Only Stop (opts.signal) throws.
export async function fetchPlayerStats(player, fetchFn = globalThis.fetch, opts = {}) {
  const problems = [], ratings = {}, games = [], accounts = [];
  let failed = false;
  await Promise.all([['lichess', fetchLichessRatingsFull, fetchLichessGames], ['chesscom', fetchChesscomRatings, fetchChesscomGames]].map(async ([site, rate, list]) => {
    const username = String(player[site] || '').trim();
    if (!username) return;
    if (!/^[A-Za-z0-9_-]{2,30}$/.test(username)) { problems.push(`${SITE_NAME[site]}: the ID is not valid.`); return; }
    try {
      const r = await rate(username, fetchFn, opts);
      if (!r) { problems.push(`${SITE_NAME[site]}: no account ${username}.`); return; }
      const found = await list(username, fetchFn, opts);
      // The account exists, so a "not found" here is the site refusing: a failure, not an empty player.
      if (!found) throw new Error(`${SITE_NAME[site]} did not give the games of ${username}.`);
      ratings[site] = r;
      games.push(...found);
      accounts.push({ site, username });
    } catch (e) {
      if (e.name === 'Stopped') throw e;
      failed = true;
      problems.push(e.message?.startsWith(SITE_NAME[site]) ? e.message : `${SITE_NAME[site]}: ${e.message || e}`);
    }
  }));
  accounts.sort((a, b) => b.site.localeCompare(a.site));
  const row = accounts.length ? { person_id: player.person_id, ...statsRow(games, accounts, ratings) } : null;
  const count = row?.summary.total_games ?? 0;
  return { row: failed && !count ? null : row, games: count, problems, partial: failed };
}

// ------------------------------------------------------------------ sample data (demo mode, dev database)

// Deterministic made-up stats of sample player n around a rating. The games are random move lists (not legal chess)
// run through the same analyzer, so every number agrees with every other. The links lead to the site's front page.
export function sampleStats(n, rating = 1500) {
  let seed = (Math.abs(Math.trunc(n)) * 7919 + 17) % 2147483648;
  const g = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pickOf = s => s[Math.floor(g() * s.length)];
  const r0 = Math.round(Number(rating) || 1500), name = 'demoplayer' + n;
  const style = { win: 0.4 + g() * 0.2, long: g(), attack: g(), flank: g(), castle: 0.75 + g() * 0.22 };
  const OPENINGS = ['Sicilian Defense', 'Italian Game', "Queen's Gambit Declined", 'French Defense', 'Caro-Kann Defense', 'London System', 'English Opening'];
  const games = [], total = 60 + Math.floor(g() * 90), base = Date.UTC(2026, 11, 1);
  for (let i = 0; i < total; i++) {
    const me = g() < 0.5 ? 'w' : 'b', x = g(), outcome = x < style.win ? 'w' : x < style.win + 0.08 ? 'd' : 'l';
    const len = 12 + Math.floor(g() * (30 + style.long * 45)), moves = [];
    const castleAt = [g() < style.castle ? 5 + Math.floor(g() * 9) : 0, g() < 0.85 ? 5 + Math.floor(g() * 9) : 0];
    const long = [g() < 0.12, g() < 0.15];
    for (let k = 0; k < len * 2; k++) {
      const no = Math.floor(k / 2) + 1, mine = (k % 2 === 0) === (me === 'w'), side = mine ? 0 : 1, white = k % 2 === 0;
      let san;
      if (castleAt[side] === no) san = long[side] ? 'O-O-O' : 'O-O';
      else {
        const roll = g(), cap = g() < 0.2 ? 'x' : '';
        if (no <= 10 && roll < 0.04 + style.flank * 0.08) san = 'B' + (g() < 0.5 ? 'b' : 'g') + (white ? 2 : 7);
        else if (roll < 0.42) {
          const file = g() < 0.35 + style.flank * 0.35 ? pickOf('aabbcfgh') : pickOf('de');
          san = no > 35 && g() < 0.03 ? `${file}${white ? 8 : 1}=${g() < 0.9 ? 'Q' : 'R'}` : file + (white ? 3 + Math.floor(g() * 2) : 5 + Math.floor(g() * 2));
          if (cap && !san.includes('=')) san = `${file}x${pickOf('cdef')}${white ? 5 : 4}`;
        } else {
          const piece = no > 40 && g() < 0.4 ? 'K' : pickOf('NNNBBBRRRQQK');
          san = piece + cap + pickOf('abcdefgh') + (3 + Math.floor(g() * 4));
        }
        if (g() < 0.03 + (mine ? style.attack * 0.07 : 0.03)) san += '+';
      }
      moves.push(san);
    }
    // A mate ends the game on the winner's half move.
    if (outcome !== 'd' && g() < 0.22) {
      const winnerWhite = (outcome === 'w') === (me === 'w');
      if ((moves.length % 2 === 1) !== winnerWhite) moves.pop();
      moves[moves.length - 1] = `Qh${winnerWhite ? 7 : 2}#`;
    }
    const result = outcome === 'd' ? '1/2-1/2' : (outcome === 'w') === (me === 'w') ? '1-0' : '0-1';
    const site = i % 3 === 2 ? 'chesscom' : 'lichess', mineR = r0 + Math.round((g() - 0.5) * 80), oppR = r0 + Math.round((g() - 0.5) * 240);
    const mine = { name, rating: mineR }, other = { name: 'SampleOpponent' + (1 + Math.floor(g() * 90)), rating: oppR };
    games.push({ site, url: `${site === 'lichess' ? 'https://lichess.org' : 'https://www.chess.com'}/?demo=${n}-${i}`, at: base - i * 7 * 3600e3, time_class: g() < 0.6 ? 'rapid' : 'blitz', me, result,
      pgn: moves.map((m, k) => (k % 2 ? m : `${k / 2 + 1}. ${m}`)).join(' '), white: me === 'w' ? mine : other, black: me === 'w' ? other : mine,
      how: moves[moves.length - 1].endsWith('#') ? 'checkmate' : outcome === 'd' ? 'agreement' : g() < 0.7 ? 'resignation' : 'time', opening: pickOf(OPENINGS) });
  }
  const off = () => Math.round((g() - 0.5) * 60);
  return statsRow(games, [{ site: 'lichess', username: name }, { site: 'chesscom', username: name }], {
    lichess: { rapid: { r: r0, prov: g() < 0.1, games: 40 + Math.floor(g() * 900) }, blitz: { r: r0 - 90 + off(), prov: false, games: 30 + Math.floor(g() * 1500) } },
    chesscom: { rapid: { r: r0 - 250 + off(), best: r0 - 180, w: 120 + Math.floor(g() * 300), d: Math.floor(g() * 40), l: 110 + Math.floor(g() * 300) },
      blitz: { r: r0 - 380 + off(), best: r0 - 290, w: 200 + Math.floor(g() * 500), d: Math.floor(g() * 60), l: 190 + Math.floor(g() * 500) } },
  });
}
