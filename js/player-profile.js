// Graphical 16:9 Chess Player Profile card (pure HTML + inline SVG, no DOM, every external string escaped).
import { esc } from './fmt.js';

const CRESTS = {
  fianchetto: `<rect x="2" y="2" width="52" height="52" rx="12" fill="var(--pp-card)" stroke="var(--pp-line)" stroke-width="1.5"/>
    <path d="M10 46L46 10" stroke="var(--pp-accent)" stroke-width="2" stroke-dasharray="3 3" opacity="0.55"/>
    <path d="M28 11C24.5 15 21 19.5 21 24.5C21 28.4 23.6 31.4 27 32.3V37H21.5L19.5 41.5H36.5L34.5 37H29V32.3C32.4 31.4 35 28.4 35 24.5C35 19.5 31.5 15 28 11Z" fill="var(--pp-accent)" fill-opacity="0.2" stroke="var(--pp-accent)" stroke-width="1.8" stroke-linejoin="round"/>
    <circle cx="28" cy="9.5" r="2.2" fill="var(--pp-accent)"/>`,
  lightning: `<rect x="2" y="2" width="52" height="52" rx="12" fill="var(--pp-card)" stroke="var(--pp-line)" stroke-width="1.5"/>
    <path d="M10 46L46 10" stroke="var(--pp-accent)" stroke-width="1.8" stroke-dasharray="3 3" opacity="0.45"/>
    <path d="M31 11L17 30H27L24 45L39 25H29L31 11Z" fill="var(--pp-accent)" fill-opacity="0.22" stroke="var(--pp-accent)" stroke-width="1.9" stroke-linejoin="round"/>`,
  sword: `<rect x="2" y="2" width="52" height="52" rx="12" fill="var(--pp-card)" stroke="var(--pp-line)" stroke-width="1.5"/>
    <path d="M39 13L43 17L24 36L16 40L20 32L39 13Z" fill="var(--pp-accent)" fill-opacity="0.22" stroke="var(--pp-accent)" stroke-width="1.8" stroke-linejoin="round"/>
    <path d="M17 31L25 39M13 43L18 38" stroke="var(--pp-accent)" stroke-width="1.8" stroke-linecap="round"/>`,
  crown: `<rect x="2" y="2" width="52" height="52" rx="12" fill="var(--pp-card)" stroke="var(--pp-line)" stroke-width="1.5"/>
    <path d="M13 38L16 20L24 27L28 16L32 27L40 20L43 38H13Z" fill="var(--pp-accent)" fill-opacity="0.22" stroke="var(--pp-accent)" stroke-width="1.8" stroke-linejoin="round"/>
    <line x1="13" y1="42" x2="43" y2="42" stroke="var(--pp-accent)" stroke-width="2" stroke-linecap="round"/>`,
  fortress: `<rect x="2" y="2" width="52" height="52" rx="12" fill="var(--pp-card)" stroke="var(--pp-line)" stroke-width="1.5"/>
    <path d="M15 41H41V37H15V41ZM18 37V22H38V37M16 22V14H22V18H25V14H31V18H34V14H40V22H16Z" fill="var(--pp-accent)" fill-opacity="0.2" stroke="var(--pp-accent)" stroke-width="1.8" stroke-linejoin="round"/>`,
  compass: `<rect x="2" y="2" width="52" height="52" rx="12" fill="var(--pp-card)" stroke="var(--pp-line)" stroke-width="1.5"/>
    <circle cx="28" cy="28" r="14" stroke="var(--pp-accent)" stroke-width="1.8" opacity="0.7"/>
    <polygon points="28,16 32,28 28,40 24,28" fill="var(--pp-accent)" fill-opacity="0.25" stroke="var(--pp-accent)" stroke-width="1.6" stroke-linejoin="round"/>`,
};

const BOARDS = {
  english:     { hl: ['c4', 'g2'], arr: [['c2', 'c4', 0], ['g2', 'b7', 1]], pcs: [['c4', 'w', 'P'], ['g3', 'w', 'P'], ['g2', 'w', 'B'], ['e5', 'b', 'P']] },
  catalan:     { hl: ['d4', 'g2'], arr: [['g2', 'b7', 1], ['c4', 'd5', 0]], pcs: [['c4', 'w', 'P'], ['d4', 'w', 'P'], ['g3', 'w', 'P'], ['g2', 'w', 'B'], ['d5', 'b', 'P'], ['e6', 'b', 'P']] },
  larsen:      { hl: ['b3', 'b2'], arr: [['b2', 'g7', 1], ['b2', 'e5', 0]], pcs: [['b3', 'w', 'P'], ['b2', 'w', 'B'], ['d5', 'b', 'P']] },
  sicilian:    { hl: ['c5', 'e6'], arr: [['c7', 'c5', 0], ['e7', 'e6', 0]], pcs: [['e4', 'w', 'P'], ['f3', 'w', 'N'], ['c5', 'b', 'P'], ['e6', 'b', 'P']] },
  dragon:      { hl: ['c5', 'g7'], arr: [['c7', 'c5', 0], ['g7', 'b2', 1]], pcs: [['e4', 'w', 'P'], ['f3', 'w', 'N'], ['c5', 'b', 'P'], ['g6', 'b', 'P'], ['g7', 'b', 'B']] },
  italian:     { hl: ['e4', 'c4'], arr: [['f1', 'c4', 0], ['c4', 'f7', 1]], pcs: [['e4', 'w', 'P'], ['f3', 'w', 'N'], ['c4', 'w', 'B'], ['e5', 'b', 'P'], ['c6', 'b', 'N']] },
  ruy:         { hl: ['e4', 'b5'], arr: [['f1', 'b5', 0], ['b5', 'c6', 1]], pcs: [['e4', 'w', 'P'], ['f3', 'w', 'N'], ['b5', 'w', 'B'], ['e5', 'b', 'P'], ['c6', 'b', 'N']] },
  scotch:      { hl: ['e4', 'd4'], arr: [['d2', 'd4', 0], ['d4', 'e5', 1]], pcs: [['e4', 'w', 'P'], ['d4', 'w', 'P'], ['f3', 'w', 'N'], ['e5', 'b', 'P'], ['c6', 'b', 'N']] },
  vienna:      { hl: ['e4', 'c3'], arr: [['b1', 'c3', 0], ['f2', 'f4', 1]], pcs: [['e4', 'w', 'P'], ['c3', 'w', 'N'], ['e5', 'b', 'P']] },
  kingsgambit: { hl: ['e4', 'f4'], arr: [['f2', 'f4', 0], ['f4', 'e5', 1]], pcs: [['e4', 'w', 'P'], ['f4', 'w', 'P'], ['e5', 'b', 'P']] },
  london:      { hl: ['d4', 'f4'], arr: [['c1', 'f4', 0], ['f4', 'c7', 1]], pcs: [['d4', 'w', 'P'], ['f4', 'w', 'B'], ['e3', 'w', 'P'], ['d5', 'b', 'P']] },
  qg:          { hl: ['d4', 'c4'], arr: [['c2', 'c4', 0], ['c4', 'd5', 1]], pcs: [['d4', 'w', 'P'], ['c4', 'w', 'P'], ['d5', 'b', 'P'], ['e6', 'b', 'P']] },
  qp:          { hl: ['d4', 'd5'], arr: [['d2', 'd4', 0], ['g1', 'f3', 1]], pcs: [['d4', 'w', 'P'], ['f3', 'w', 'N'], ['d5', 'b', 'P'], ['f6', 'b', 'N']] },
  carokann:    { hl: ['c6', 'd5'], arr: [['c7', 'c6', 0], ['d7', 'd5', 0]], pcs: [['e4', 'w', 'P'], ['d4', 'w', 'P'], ['c6', 'b', 'P'], ['d5', 'b', 'P']] },
  french:      { hl: ['e6', 'd5'], arr: [['e7', 'e6', 0], ['d7', 'd5', 0]], pcs: [['e4', 'w', 'P'], ['d4', 'w', 'P'], ['e6', 'b', 'P'], ['d5', 'b', 'P']] },
  scandi:      { hl: ['d5', 'e4'], arr: [['d7', 'd5', 0], ['d5', 'e4', 1]], pcs: [['e4', 'w', 'P'], ['d5', 'b', 'P']] },
  petrov:      { hl: ['e5', 'f6'], arr: [['g8', 'f6', 0], ['f6', 'e4', 1]], pcs: [['e4', 'w', 'P'], ['f3', 'w', 'N'], ['e5', 'b', 'P'], ['f6', 'b', 'N']] },
  philidor:    { hl: ['e5', 'd6'], arr: [['d7', 'd6', 0], ['e7', 'e5', 0]], pcs: [['e4', 'w', 'P'], ['f3', 'w', 'N'], ['e5', 'b', 'P'], ['d6', 'b', 'P']] },
  kid:         { hl: ['f6', 'g7'], arr: [['g7', 'b2', 1], ['g8', 'f6', 0]], pcs: [['d4', 'w', 'P'], ['c4', 'w', 'P'], ['f6', 'b', 'N'], ['g6', 'b', 'P'], ['g7', 'b', 'B']] },
  benoni:      { hl: ['c5', 'g7'], arr: [['c7', 'c5', 0], ['g7', 'b2', 1]], pcs: [['d4', 'w', 'P'], ['c4', 'w', 'P'], ['f6', 'b', 'N'], ['c5', 'b', 'P'], ['g6', 'b', 'P'], ['g7', 'b', 'B']] },
  slav:        { hl: ['d5', 'c6'], arr: [['c7', 'c6', 0], ['d7', 'd5', 0]], pcs: [['d4', 'w', 'P'], ['c4', 'w', 'P'], ['d5', 'b', 'P'], ['c6', 'b', 'P']] },
  owen:        { hl: ['b6', 'b7'], arr: [['b7', 'g2', 1], ['b7', 'e4', 0]], pcs: [['e4', 'w', 'P'], ['d4', 'w', 'P'], ['b6', 'b', 'P'], ['b7', 'b', 'B']] },
  pirc:        { hl: ['d6', 'g7'], arr: [['g7', 'b2', 1], ['d7', 'd6', 0]], pcs: [['e4', 'w', 'P'], ['d4', 'w', 'P'], ['d6', 'b', 'P'], ['g6', 'b', 'P'], ['g7', 'b', 'B']] },
  reti:        { hl: ['f3', 'g2'], arr: [['g1', 'f3', 0], ['g2', 'b7', 1]], pcs: [['f3', 'w', 'N'], ['g3', 'w', 'P'], ['g2', 'w', 'B'], ['d5', 'b', 'P']] },
};

const clampPct = (v, min = 0, max = 100) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : min;
};
const safeId = s => String(s || 'p').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'p';

export function renderMiniBoardSvg(boardKey, color = 'white', arrowColor = 'var(--pp-mint)', idPrefix = 'b') {
  const cfg = BOARDS[boardKey] || (color === 'white' ? BOARDS.italian : BOARDS.sicilian);
  const flipped = color === 'black';
  const sz = 20;
  const uid = `ppb-${safeId(idPrefix)}-${safeId(boardKey)}-${flipped ? 'b' : 'w'}`;
  const sqXY = sq => {
    const f = sq.charCodeAt(0) - 97;
    const r = parseInt(sq[1], 10) - 1;
    return [(flipped ? 7 - f : f) * sz, (flipped ? r : 7 - r) * sz];
  };

  let out = `<svg class="pp-board" viewBox="0 0 160 160" aria-hidden="true"><defs><marker id="${uid}" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="4.5" markerHeight="4.5" orient="auto-start-reverse"><path d="M0 1L10 5L0 9z" fill="${arrowColor}"/></marker></defs>`;
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const light = (r + c) % 2 === 0;
      out += `<rect x="${c * sz}" y="${r * sz}" width="${sz}" height="${sz}" fill="${light ? 'var(--pp-ink)' : 'var(--pp-bg)'}" fill-opacity="${light ? '0.15' : '0.68'}"/>`;
    }
  }
  for (const sq of cfg.hl || []) {
    const [x, y] = sqXY(sq);
    out += `<rect x="${x}" y="${y}" width="${sz}" height="${sz}" fill="${arrowColor}" fill-opacity="0.28"/>`;
  }
  for (const [from, to, dashed] of cfg.arr || []) {
    const [x1, y1] = sqXY(from), [x2, y2] = sqXY(to);
    out += `<line x1="${x1 + 10}" y1="${y1 + 10}" x2="${x2 + 10}" y2="${y2 + 10}" stroke="${arrowColor}" stroke-width="${dashed ? '2.2' : '2.8'}" stroke-linecap="round"${dashed ? ' stroke-dasharray="3 3"' : ''} marker-end="url(#${uid})" opacity="${dashed ? '0.82' : '0.96'}"/>`;
  }
  for (const [sq, c, kind] of cfg.pcs || []) {
    const [x, y] = sqXY(sq), cx = x + 10, cy = y + 10;
    const fill = c === 'w' ? '#f8fafc' : '#0b1816', stroke = c === 'w' ? '#24413b' : '#cbd5e1';
    if (kind === 'P') out += `<circle cx="${cx}" cy="${cy}" r="5.5" fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>`;
    else if (kind === 'B') out += `<polygon points="${cx},${cy - 6.8} ${cx + 6},${cy} ${cx},${cy + 6.8} ${cx - 6},${cy}" fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>`;
    else out += `<polygon points="${cx},${cy - 6.2} ${cx + 6.2},${cy + 5.8} ${cx - 6.2},${cy + 5.8}" fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>`;
  }
  return out + '</svg>';
}

function renderRadarSvg(axes) {
  const safeAxes = Array.isArray(axes) && axes.length === 6 ? axes : [
    { label: 'Flank', val: 50 }, { label: 'Decisive', val: 50 }, { label: 'Endgame', val: 50 },
    { label: 'King Safety', val: 50 }, { label: 'Initiative', val: 50 }, { label: 'Tempo', val: 50 },
  ];
  const cx = 150, cy = 126, R = 82;
  const pt = (i, frac) => {
    const ang = (-90 + i * 60) * Math.PI / 180;
    return [+(cx + R * frac * Math.cos(ang)).toFixed(1), +(cy + R * frac * Math.sin(ang)).toFixed(1)];
  };
  const ring = f => Array.from({ length: 6 }, (_, i) => pt(i, f).join(',')).join(' ');
  const dataPts = safeAxes.map((a, i) => pt(i, clampPct(a.val, 12, 100) / 100));
  const poly = dataPts.map(p => p.join(',')).join(' ');
  const labelPos = [
    [150, 19, 'middle', 150, 32],
    [232, 80, 'start', 232, 93],
    [232, 168, 'start', 232, 181],
    [150, 226, 'middle', 150, 239],
    [68, 168, 'end', 68, 181],
    [68, 80, 'end', 68, 93],
  ];
  const spokes = Array.from({ length: 6 }, (_, i) => {
    const [x, y] = pt(i, 1);
    return `<line x1="${cx}" y1="${cy}" x2="${x}" y2="${y}" stroke-opacity="0.25"/>`;
  }).join('');
  const dots = dataPts.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="3.8"/>`).join('');
  const labels = safeAxes.map((a, i) => {
    const [x, y, anchor, vx, vy] = labelPos[i];
    return `<text x="${x}" y="${y}" text-anchor="${anchor}">${esc(a.label)}</text><text x="${vx}" y="${vy}" text-anchor="${anchor}" font-size="10" fill="var(--pp-accent)">${esc(Math.round(clampPct(a.val)))}%</text>`;
  }).join('');

  return `<svg class="pp-radar" viewBox="0 0 300 248" role="img" aria-label="Playing style radar chart">
    <g stroke="var(--pp-mute)" stroke-width="1" fill="none">
      <polygon points="${ring(1)}" fill="var(--pp-ink)" fill-opacity="0.03" stroke-opacity="0.38"/>
      <polygon points="${ring(0.75)}" stroke-opacity="0.26"/>
      <polygon points="${ring(0.5)}" fill="var(--pp-ink)" fill-opacity="0.03" stroke-opacity="0.22"/>
      <polygon points="${ring(0.25)}" stroke-opacity="0.18"/>
      ${spokes}
    </g>
    <polygon points="${poly}" fill="var(--pp-accent)" fill-opacity="0.24" stroke="var(--pp-accent)" stroke-width="2.2" stroke-linejoin="round"/>
    <g fill="var(--pp-accent)" stroke="var(--pp-card)" stroke-width="1.5">${dots}</g>
    <g font-size="10.5" font-weight="600" fill="var(--pp-ink)">${labels}</g>
  </svg>`;
}

function renderEndgameSvg(phases, idKey) {
  const uid = `ppeg-${safeId(idKey)}`;
  const vals = [
    { lbl: '≤20m', v: clampPct(phases?.short_le20?.score_pct), g: Number(phases?.short_le20?.g) || 0 },
    { lbl: '21–40', v: clampPct(phases?.mid_21_40?.score_pct), g: Number(phases?.mid_21_40?.g) || 0 },
    { lbl: '41+ End', v: clampPct(phases?.end_41_plus?.score_pct), g: Number(phases?.end_41_plus?.g) || 0 },
    { lbl: '50+', v: clampPct(phases?.deep_50_plus?.score_pct), g: Number(phases?.deep_50_plus?.g) || 0 },
  ];
  const xs = [26, 84, 142, 198];
  const yOf = v => +(46 - (v / 100) * 34).toFixed(1);
  const pts = vals.map((d, i) => [xs[i], yOf(d.v)]);
  const line = pts.map(p => p.join(',')).join(' ');
  const area = `M${pts[0][0]},${pts[0][1]} ${pts.slice(1).map(p => `L${p[0]},${p[1]}`).join(' ')} L${pts[3][0]},50 L${pts[0][0]},50 Z`;
  return `<svg class="pp-eg-svg" viewBox="0 0 220 68" role="img" aria-label="Score by game phase">
    <defs><linearGradient id="${uid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="var(--pp-mint)" stop-opacity="0.32"/><stop offset="100%" stop-color="var(--pp-mint)" stop-opacity="0.02"/></linearGradient></defs>
    <line x1="12" y1="50" x2="208" y2="50" stroke="var(--pp-line)" stroke-width="1"/>
    <path d="${area}" fill="url(#${uid})"/>
    <polyline points="${line}" fill="none" stroke="var(--pp-mint)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
    <g fill="var(--pp-mint)" stroke="var(--pp-card)" stroke-width="1.4">${pts.map(([x, y], i) => `<circle cx="${x}" cy="${y}" r="${i >= 2 ? 3.4 : 3}"/>`).join('')}</g>
    <g font-size="9" font-weight="700" text-anchor="middle">${vals.map((d, i) => `<text x="${xs[i]}" y="${Math.max(9, pts[i][1] - 7)}" fill="${i >= 2 && d.v >= 55 ? 'var(--pp-mint)' : 'var(--pp-mute)'}">${d.g ? Math.round(d.v) + '%' : '–'}</text>`).join('')}</g>
    <g font-size="8.5" fill="var(--pp-mute)" text-anchor="middle">${vals.map((d, i) => `<text x="${xs[i]}" y="63"${i === 3 ? ' fill="var(--pp-mint)" font-weight="700"' : ''}>${d.lbl}</text>`).join('')}</g>
  </svg>`;
}

function detectProvisional(ratings) {
  const labels = [];
  for (const [site, siteName] of [['lichess', 'Lichess'], ['chesscom', 'Chess.com']]) {
    for (const [k, kName] of [['rapid', 'Rapid'], ['blitz', 'Blitz'], ['bullet', 'Bullet']]) {
      if (ratings?.[site]?.[k]?.prov) labels.push(`${siteName} ${kName}`);
    }
  }
  return labels;
}

// Adapter for live Supabase player_stats rows (future seasons or demo mode)
export function profileFromStats(player, row) {
  if (!row) return null;
  const s = row.summary || {}, r = row.ratings || {}, total = Number(s.total_games) || 0;
  const li = r.lichess || {}, cc = r.chesscom || {};
  const ratings = {
    lichess: { rapid: li.rapid || null, blitz: li.blitz || null, bullet: li.bullet || null },
    chesscom: { rapid: cc.rapid || null, blitz: cc.blitz || null, bullet: cc.bullet || null },
  };
  const provLabels = detectProvisional(ratings);
  const provisional = provLabels.length > 0 || (!li.rapid && !li.blitz && !cc.rapid && !cc.blitz);
  const provisionalNote = provLabels.length ? `Provisional ratings: ${provLabels.join(', ')}` : (provisional ? 'Provisional ratings — limited public rating history' : '');

  if (total < 5) {
    return {
      person_id: player?.person_id || row.person_id || 'p',
      name: player?.name || 'Player',
      pot: player?.pot,
      rank: player?.rank,
      auction_rating: player?.rating,
      lichess: row.sources?.find(x => x.site === 'lichess')?.username || '',
      chesscom: row.sources?.find(x => x.site === 'chesscom')?.username || '',
      ratings,
      provisional: true,
      provisional_note: provisionalNote || `Limited sample (${total} public game${total === 1 ? '' : 's'})`,
      sample_games: total,
      limited: true,
      archetype: { title: 'The Uncharted Contender', badge: 'Limited Data', crest: 'compass', bio: `Only ${total} recent public standard game${total === 1 ? '' : 's'} available — too small a sample to map move-level DNA.`, pills: ['Provisional Profile'] },
    };
  }
  const c = s.castling || { oo: 0, ooo: 0, none: total };
  const ooPct = +(100 * (c.oo || 0) / total).toFixed(1);
  const oooPct = +(100 * (c.ooo || 0) / total).toFixed(1);
  const nonePct = +(100 * (c.none || 0) / total).toFixed(1);
  const drawPct = +(100 * (s.score?.d || 0) / total).toFixed(1);
  const mateRatio = +(Math.max(0, s.mates_given || 0) / Math.max(1, s.mates_taken || 1)).toFixed(1);
  const spectrum = Math.max(22, Math.min(88, Math.round(52 + ((s.checks_per_game_my || 0) - (s.checks_per_game_opp || 0)) * 18 + (mateRatio - 1) * 6)));
  const styleLabel = spectrum >= 66 ? 'Balanced → Attacking' : spectrum <= 40 ? 'Solid & Defensive' : 'Balanced Strategist';
  const endScore = s.phases?.end_41_plus?.score_pct ?? 50;
  return {
    person_id: player?.person_id || row.person_id || 'p',
    name: player?.name || 'Player',
    pot: player?.pot,
    rank: player?.rank,
    auction_rating: player?.rating,
    lichess: row.sources?.find(x => x.site === 'lichess')?.username || '',
    chesscom: row.sources?.find(x => x.site === 'chesscom')?.username || '',
    ratings,
    provisional,
    provisional_note: provisionalNote,
    sample_games: total,
    limited: total < 15,
    archetype: {
      title: (s.fianchetto_white_pct || 0) >= 60 ? 'The Flank Grinder' : endScore >= 58 ? 'The Endgame Technician' : spectrum >= 68 ? 'The Tactical Striker' : 'The All-Round Fighter',
      badge: (s.fianchetto_white_pct || 0) >= 60 ? 'Flank Control' : 'Live Stats',
      crest: (s.fianchetto_white_pct || 0) >= 60 ? 'fianchetto' : endScore >= 58 ? 'crown' : spectrum >= 68 ? 'sword' : 'compass',
      bio: `Averages ${s.avg_moves ?? '–'} moves per game with ${ooPct}% kingside castling and ${drawPct}% draws across ${total} analyzed games.`,
      pills: [styleLabel, `${s.avg_moves ?? '–'} Avg Moves`, `${drawPct}% Draws`, ...(provisional ? ['Provisional Rating'] : [])],
    },
    radar: [
      { label: 'Flank', val: Math.min(99, Math.max(20, Math.round(s.opening_flank_pawn_pct || 45))) },
      { label: 'Decisive', val: Math.min(99, Math.max(30, Math.round(100 - drawPct))) },
      { label: 'Endgame', val: Math.min(99, Math.max(25, Math.round(endScore * 1.3))) },
      { label: 'King Safety', val: Math.min(99, Math.max(25, Math.round(ooPct + oooPct))) },
      { label: 'Initiative', val: spectrum },
      { label: 'Tempo', val: Math.min(99, Math.max(30, Math.round((s.captures_per_game_my || 6) * 9.5))) },
    ],
    style: {
      spectrum,
      label: styleLabel,
      checks_my: s.checks_per_game_my ?? 0,
      checks_opp: s.checks_per_game_opp ?? 0,
      captures_my: s.captures_per_game_my ?? 0,
      mates_given: s.mates_given ?? 0,
      mates_taken: s.mates_taken ?? 0,
      mate_ratio: mateRatio,
    },
    endgame: { phases: s.phases || {}, king_moves: s.king_moves_per_endgame ?? 0, badge: `${s.phases?.end_41_plus?.share_pct ?? 0}% Reach 41+` },
    pawns: {
      pawn_share_pct: s.pawn_move_share_pct ?? 0,
      q_k_ratio: +((s.queenside_pushes_early || 0) / Math.max(1, s.kingside_pushes_early || 1)).toFixed(1),
      my_promotions_total: s.my_promotions_total ?? 0,
      opp_promotions_total: s.opp_promotions_total ?? 0,
      my_promotions: s.my_promotions || {},
    },
    castling: { oo_pct: ooPct, ooo_pct: oooPct, none_pct: nonePct, avg_oo: s.avg_castle_oo_move, avg_ooo: s.avg_castle_ooo_move, oo: c.oo || 0, ooo: c.ooo || 0, none: c.none || 0 },
    rhythm: { avg_moves: s.avg_moves ?? 0, median_moves: s.median_moves ?? 0, draw_pct: drawPct, short_pct: s.phases?.short_le20?.share_pct ?? 0, mid_pct: s.phases?.mid_21_40?.share_pct ?? 0, end_pct: s.phases?.end_41_plus?.share_pct ?? 0, primary_speed: 'rapid / blitz', primary_speed_pct: 100 },
    wing: { fianchetto_white_pct: s.fianchetto_white_pct ?? 0, fianchetto_black_pct: s.fianchetto_black_pct ?? 0, flank_pawn_pct: s.opening_flank_pawn_pct ?? 0 },
    openings: { white: [], black: [] },
  };
}

function formatRatingsLine(p) {
  const parts = [];
  const li = p.ratings?.lichess || {}, cc = p.ratings?.chesscom || {};
  if (li.rapid?.r) parts.push(`Lichess Rapid ${li.rapid.r}${li.rapid.prov ? '? (Provisional)' : ''}`);
  if (li.blitz?.r) parts.push(`Blitz ${li.blitz.r}${li.blitz.prov ? '? (Provisional)' : ''}`);
  if (li.bullet?.r && !li.rapid?.r) parts.push(`Bullet ${li.bullet.r}${li.bullet.prov ? '? (Provisional)' : ''}`);
  if (!parts.length && cc.rapid?.r) parts.push(`Chess.com Rapid ${cc.rapid.r}${cc.rapid.prov ? '? (Provisional)' : ''}`);
  if (!parts.length && cc.blitz?.r) parts.push(`Chess.com Blitz ${cc.blitz.r}${cc.blitz.prov ? '? (Provisional)' : ''}`);
  if (!parts.length && p.auction_rating) parts.push(`Auction Rating ${p.auction_rating}${p.provisional ? ' (Provisional)' : ''}`);
  return parts.join(' · ');
}

export function renderProfileCard(p) {
  if (!p) return '';
  const arch = p.archetype || { title: p.name || 'Player', badge: 'Player', crest: 'compass', bio: '', pills: [] };
  const crestSvg = CRESTS[arch.crest] || CRESTS.compass;
  const idKey = safeId(p.person_id || p.name);
  const ratingLine = formatRatingsLine(p);
  const handle = p.lichess ? `@${p.lichess}` : p.chesscom ? `@${p.chesscom}` : p.name || '';
  const pillColors = ['var(--pp-accent)', 'var(--pp-mint)', 'var(--pp-lilac)', 'var(--pp-brass)'];
  const pillsHtml = (arch.pills || []).slice(0, 4).map((t, i) =>
    `<span class="pp-pill"><i style="background:${pillColors[i % pillColors.length]}"></i>${esc(t)}</span>`
  ).join('');

  const extraProv = detectProvisional(p.ratings);
  const isProv = Boolean(p.provisional || extraProv.length);
  const provParts = [];
  if (p.provisional_note) provParts.push(p.provisional_note);
  else if (extraProv.length) provParts.push(`Provisional ratings: ${extraProv.join(', ')}`);
  else if (isProv) provParts.push('One or more public ratings are provisional or based on a limited game sample.');
  const sampleN = Number(p.sample_games) || 0;
  if (sampleN > 0 && sampleN < 15) provParts.push(`Limited sample (${sampleN} public game${sampleN === 1 ? '' : 's'})`);
  const provBanner = (isProv || (sampleN > 0 && sampleN < 15))
    ? `<div class="pp-prov-banner" role="note"><strong>${isProv ? 'Provisional ratings:' : 'Limited sample:'}</strong> ${esc(provParts.join(' · '))}</div>`
    : '';

  if (sampleN < 5 || !p.style) {
    const bio = sampleN > 0 && sampleN < 5
      ? `Only ${sampleN} recent public standard game${sampleN === 1 ? '' : 's'} found — too small a sample to map reliable move-level DNA.`
      : (arch.bio || 'Too few recent public standard games to map move-level DNA.');
    return `<article class="pp-slide pp-limited">
      <header class="pp-header">
        <div class="pp-brand">
          <svg class="pp-crest" viewBox="0 0 56 56" fill="none" aria-hidden="true">${crestSvg}</svg>
          <div>
            <h3 class="pp-arch">${esc(sampleN < 5 ? 'The Uncharted Contender' : arch.title)}</h3>
            <p class="pp-sub"><strong>${esc(p.name)}</strong> (${esc(handle)})${ratingLine ? ` · ${esc(ratingLine)}` : ''}</p>
          </div>
        </div>
        <div class="pp-pills">${pillsHtml}</div>
      </header>
      ${provBanner}
      <div class="pp-tile"><p class="pp-copy">${esc(bio)}</p></div>
    </article>`;
  }

  const st = p.style || {}, eg = p.endgame || {}, pw = p.pawns || {}, cs = p.castling || {}, rh = p.rhythm || {}, wg = p.wing || {};
  const promos = pw.my_promotions || {};
  const promoList = ['Q', 'R', 'B', 'N'].filter(k => promos[k]).map(k => `${promos[k]}${k}`).join(' + ') || 'None';
  const showFlag = (Number(st.flag_wins) || 0) + (Number(st.flag_losses) || 0) >= 20 && (Number(st.flag_ratio) || 0) >= 1.5;
  const stat2Label = showFlag ? 'Flag ratio' : 'Mate ratio';
  const stat2Val = showFlag
    ? `${st.flag_ratio ?? 0} : 1 (${st.flag_wins ?? 0}–${st.flag_losses ?? 0})`
    : `${st.mate_ratio ?? 0} : 1 (${st.mates_given ?? 0}–${st.mates_taken ?? 0})`;

  const ooW = clampPct(cs.oo_pct), oooW = clampPct(cs.ooo_pct), noneW = clampPct(cs.none_pct);
  const shW = clampPct(rh.short_pct), midW = clampPct(rh.mid_pct), endW = clampPct(rh.end_pct);
  const fwW = clampPct(wg.fianchetto_white_pct), fbW = clampPct(wg.fianchetto_black_pct), fpW = clampPct(wg.flank_pawn_pct);
  const specPin = clampPct(st.spectrum ?? 50, 8, 92);

  const wOps = Array.isArray(p.openings?.white) ? p.openings.white : [];
  const bOps = Array.isArray(p.openings?.black) ? p.openings.black : [];
  const opItems = [
    ...wOps.slice(0, 2).map((o, i) => ({ ...o, side: 'white', slot: `w${i}`, rankLbl: `White #${i + 1}`, barColor: i === 0 ? 'var(--pp-mint)' : 'var(--pp-accent)' })),
    ...bOps.slice(0, 2).map((o, i) => ({ ...o, side: 'black', slot: `b${i}`, rankLbl: `Black #${i + 1}`, barColor: i === 0 ? 'var(--pp-brass)' : 'var(--pp-lilac)' })),
  ];
  const openingsHtml = opItems.length
    ? opItems.map(o => {
      const shareW = clampPct(o.share_pct, 4, 100);
      return `<div class="pp-op-row">
        ${renderMiniBoardSvg(o.board, o.side, o.barColor, `${idKey}-${o.slot}`)}
        <div class="pp-op-body">
          <div class="pp-op-meta">
            <span class="pp-side"><i class="pp-dot ${o.side === 'white' ? 'w' : 'b'}"></i>${esc(o.rankLbl)}</span>
            <span class="pp-moves">${esc(o.moves)}</span>
          </div>
          <div class="pp-op-name">${esc(o.name)}</div>
          <div class="pp-op-desc">${esc(o.desc)}</div>
          <div class="pp-share">
            <div class="pp-share-bg"><div class="pp-share-fill" style="width:${shareW}%;background:${o.barColor}"></div></div>
            <span class="pp-share-pct">${esc(clampPct(o.share_pct))}%</span>
          </div>
        </div>
      </div>`;
    }).join('')
    : `<div class="pp-tile"><p class="pp-copy">Opening breakdown is shown when pre-built opening profiles are loaded for this season.</p></div>`;

  return `<article class="pp-slide">
    <header class="pp-header">
      <div class="pp-brand">
        <svg class="pp-crest" viewBox="0 0 56 56" fill="none" aria-hidden="true">${crestSvg}</svg>
        <div>
          <h3 class="pp-arch">${esc(arch.title)}</h3>
          <p class="pp-sub"><strong>${esc(p.name)}</strong> (${esc(handle)})${ratingLine ? ` · ${esc(ratingLine)}` : ''} · ${esc(sampleN)}-game profile</p>
        </div>
      </div>
      <div class="pp-pills">${pillsHtml}</div>
    </header>
    ${provBanner}
    <div class="pp-canvas">
      <div class="pp-col">
        <div class="pp-tile pp-grow">
          <div class="pp-thead"><span class="pp-ttitle">Archetype DNA</span><span class="pp-badge accent">${esc(arch.badge)}</span></div>
          <p class="pp-copy">${esc(arch.bio)}</p>
          <div class="pp-radar-wrap">${renderRadarSvg(p.radar)}</div>
        </div>
        <div class="pp-tile">
          <div class="pp-thead"><span class="pp-ttitle">Playing Style</span><span class="pp-badge accent">${esc(st.label || 'Balanced')}</span></div>
          <div class="pp-spectrum"><div class="pp-pin" style="left:${specPin}%"></div></div>
          <div class="pp-spec-lbls"><span>Defensive</span><span>Balanced</span><span>Attacking</span></div>
          <div class="pp-stat-pair">
            <div class="pp-chip"><span class="k">Checks / game</span><span class="v">${esc(st.checks_my ?? 0)} vs ${esc(st.checks_opp ?? 0)}</span></div>
            <div class="pp-chip"><span class="k">${esc(stat2Label)}</span><span class="v">${esc(stat2Val)}</span></div>
          </div>
        </div>
      </div>

      <div class="pp-col">
        <div class="pp-dna-grid">
          <div class="pp-tile">
            <div class="pp-thead"><span class="pp-ttitle">Endgame</span><span class="pp-badge good">${esc(eg.badge || '41+ Moves')}</span></div>
            ${renderEndgameSvg(eg.phases, idKey)}
            <p class="pp-copy">Active king (<strong>${esc(eg.king_moves ?? 0)} moves</strong> post-m30); scores <strong>${esc(Math.round(clampPct(eg.phases?.end_41_plus?.score_pct)))}%</strong> in 41+ move battles.</p>
          </div>

          <div class="pp-tile">
            <div class="pp-thead"><span class="pp-ttitle">Pawns</span><span class="pp-badge good">${esc(pw.my_promotions_total ?? 0)} Promos</span></div>
            <div class="pp-stat-pair">
              <div class="pp-chip"><span class="k">Queenside Bias</span><span class="v">${esc(pw.q_k_ratio ?? 0)} : 1</span></div>
              <div class="pp-chip"><span class="k">Promotions</span><span class="v">${esc(pw.my_promotions_total ?? 0)} vs ${esc(pw.opp_promotions_total ?? 0)}</span></div>
            </div>
            <p class="pp-copy"><strong>${esc(pw.pawn_share_pct ?? 0)}%</strong> pawn move share; promotes <strong>${esc(promoList)}</strong> across the sample.</p>
          </div>

          <div class="pp-tile">
            <div class="pp-thead"><span class="pp-ttitle">Castling</span><span class="pp-badge">${esc(ooW)}% O-O</span></div>
            <div class="pp-segbar">
              <div class="pp-seg" style="width:${ooW}%;background:var(--pp-accent)"></div>
              <div class="pp-seg" style="width:${oooW}%;background:var(--pp-brass)"></div>
              <div class="pp-seg" style="width:${noneW}%;background:var(--pp-mute);opacity:0.45"></div>
            </div>
            <div class="pp-legend">
              <span><i style="background:var(--pp-accent)"></i>O-O${cs.avg_oo ? ` (m${esc(cs.avg_oo)})` : ''}</span>
              <span><i style="background:var(--pp-brass)"></i>O-O-O ${esc(oooW)}%</span>
              <span><i style="background:var(--pp-mute);opacity:0.55"></i>None ${esc(noneW)}%</span>
            </div>
            <p class="pp-copy">Castles kingside in <strong>${esc(cs.oo ?? 0)}</strong> games vs <strong>${esc(cs.ooo ?? 0)}</strong> queenside.</p>
          </div>

          <div class="pp-tile">
            <div class="pp-thead"><span class="pp-ttitle">Rhythm</span><span class="pp-badge">${esc(rh.avg_moves ?? 0)} moves</span></div>
            <div class="pp-segbar">
              <div class="pp-seg" style="width:${shW}%;background:var(--pp-lilac)"></div>
              <div class="pp-seg" style="width:${midW}%;background:var(--pp-accent)"></div>
              <div class="pp-seg" style="width:${endW}%;background:var(--pp-mint)"></div>
            </div>
            <div class="pp-legend">
              <span><i style="background:var(--pp-lilac)"></i>≤20m ${esc(Math.round(shW))}%</span>
              <span><i style="background:var(--pp-accent)"></i>Mid ${esc(Math.round(midW))}%</span>
              <span><i style="background:var(--pp-mint)"></i>41+ ${esc(Math.round(endW))}%</span>
            </div>
            <p class="pp-copy">Median <strong>${esc(rh.median_moves ?? 0)}m</strong> (${esc(rh.draw_pct ?? 0)}% draws)${rh.primary_speed ? `; primary pool <strong>${esc(rh.primary_speed)}</strong>` : ''}.</p>
          </div>
        </div>

        <div class="pp-tile">
          <div class="pp-thead"><span class="pp-ttitle">Wing &amp; Flank Strategy</span><span class="pp-badge accent">${fwW >= 60 && fbW >= 60 ? 'Mirrored Both Colors' : fpW >= 50 ? 'Flank-Driven' : 'Central-First'}</span></div>
          <div class="pp-wing-grid">
            <div class="pp-gcol">
              <div class="pp-gtop"><span>White Bg2/Bb2</span><strong>${esc(fwW)}%</strong></div>
              <div class="pp-gbg"><div class="pp-gfill" style="width:${fwW}%;background:var(--pp-accent)"></div></div>
            </div>
            <div class="pp-gcol">
              <div class="pp-gtop"><span>Black Bg7/Bb7</span><strong>${esc(fbW)}%</strong></div>
              <div class="pp-gbg"><div class="pp-gfill" style="width:${fbW}%;background:var(--pp-mint)"></div></div>
            </div>
            <div class="pp-gcol">
              <div class="pp-gtop"><span>Flank Pawns</span><strong>${esc(fpW)}%</strong></div>
              <div class="pp-gbg"><div class="pp-gfill" style="width:${fpW}%;background:var(--pp-lilac)"></div></div>
            </div>
          </div>
        </div>
      </div>

      <div class="pp-col">
        <div class="pp-op-head"><h4>Favorite Openings</h4><span>Share by color</span></div>
        <div class="pp-op-stack">${openingsHtml}</div>
      </div>
    </div>
  </article>`;
}
