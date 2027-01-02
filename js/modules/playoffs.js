// Module playoffs (see .claude/MODULES.md). Split out of js/app.js on 2026-12-15 (issue #29).
import * as R from '../rules.js';
import { store, me, LG, S, hosts } from './state.js';
import { $, esc, RES_TXT, ui, active, deadline, roundDays, teamId, hostIn, captainIn, editableIn, dot, say } from './core.js';
import { act, until, render, confirmTwice } from './ui-shell.js';
import { statusNote, matchCard, slotRow } from './fixtures-rounds.js';
import { whiteBoards } from './lineups-jokers.js';
import { disruptionControls } from './results-standings.js';

// The playoff part of the season (LG.po). Stage r = round 100 + r. Seeds come from the league table.
export function vPlayoffs() {
  const s = LG.season, P = LG.po, plan = R.playoffPlan(s.poFormat, s.poTeams);
  if (!plan.length) return `<section class="band"><h2>${esc(s.name)}</h2><p class="sub">This season has no playoffs. A host sets the playoff format on More → Setup.</p></section>`;
  const table = R.standings(LG), seeds = table.slice(0, s.poTeams).map(x => x.i), fin = R.leagueFinished(LG);
  const br = R.playoffBracket(LG, seeds), host = !!me?.isAdmin;
  const tieAtCut = R.tiedAtCut(table, s.poTeams);
  const src = x => (x.seed ? `${x.seed}${['st', 'nd', 'rd'][x.seed - 1] || 'th'} place` : `${x.win ? 'Winner' : 'Loser'} of ${plan.find(m => m.key === (x.win || x.lose)).name}`);
  const tn = (t, x) => (t != null && fin.ok ? esc(LG.teams[t].name) : esc(src(x)));
  const gate = fin.ok ? '' : `<p class="notice info">The playoffs start after ${!fin.rounds ? 'every league round is closed' : ''}${!fin.rounds && !fin.battles ? ' and ' : ''}${!fin.battles ? 'both team-battle places are in for every team (Table)' : ''}. Until then the bracket shows places, not teams.</p>`;
  const rows = br.matches.map(m => {
    const f = m.fixture, sc = f && R.matchScore(P, m.stage, m.slot), w = m.winner != null ? LG.teams[m.winner].name : '';
    const status = !f
      ? (m.ht != null && m.at != null && fin.ok ? '<span class="pill info">Ready to create</span>' : '<span class="pill">Waiting</span>')
      : w ? `<span class="pill ok">${esc(w)} wins</span>`
        : sc.forfeit ? '<span class="pill bad">Forfeit</span>'
          : R.playoffTied(P, m.stage, m.slot) ? '<span class="pill vio">Level: tiebreak</span>'
            : sc.done ? '<span class="pill ok">Finished</span>' : '<span class="pill warn">In play</span>';
    const add = host && !f && fin.ok && m.ht != null && m.at != null && s.status === 'active'
      ? ` <button class="sm" data-act="poadd" data-stage="${m.stage}" data-slot="${m.slot}" data-h="${m.ht}" data-a="${m.at}">Create match</button>` : '';
    return `<tr${f && m.stage === ui.pr ? ' class="q"' : ''}><td>${esc(m.name)}</td><td>${tn(m.ht, m.h)} v ${tn(m.at, m.a)}</td><td>${f ? `${R.fmt(sc.h)} – ${R.fmt(sc.a)}` : '–'}</td><td>${status}${add}</td></tr>`;
  }).join('');
  const champ = br.champion != null ? `<p class="notice champ">Champion: ${esc(LG.teams[br.champion].name)}</p>` : '';
  const head = `<section class="band"><h2>${esc(s.name)}</h2>${statusNote()}
    <p class="sub">${esc(R.PLAYOFF_FORMATS[s.poFormat])}. Top ${s.poTeams} teams, ${plan.length} match${plan.length === 1 ? '' : 'es'}. All ${s.teamSize} players play; board points ${s.pbp.join(', ')}. Destiny Swaps per team: ${s.destinySwaps}.</p>
    ${gate}${tieAtCut ? `<p class="notice warn">Places ${s.poTeams} and ${s.poTeams + 1} are level on every tiebreak: a tiebreak match decides who qualifies. Settle it before you create the playoff matches.</p>` : ''}${champ}
    <div class="scroll"><table><thead><tr><th>Match</th><th>Teams</th><th>Score</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
  if (!P.fixtures.length) return head;
  if (ui.pr >= P.fixtures.length) ui.pr = P.fixtures.length - 1;
  const r = ui.pr, st = R.roundStatus(P, r);
  const chips = `<div class="chips scroll">${P.fixtures.map((_, k) => `<button data-act="postage" data-r="${k}" class="rs-${R.roundStatus(P, k)}${k === r ? ' on' : ''}" aria-pressed="${k === r}">${esc(plan.filter(m => m.stage === k).map(m => m.name).join(', '))}</button>`).join('')}</div>`;
  const days = host && s.status === 'active' ? `<div class="fxr">${[1, 2].map(n => `<label class="fxm day">Day ${n}<input type="date" value="${esc(P.rounds[r]?.['day' + n] || '')}" data-act="rday" data-r="${R.dbRound(P, r)}" data-n="${n}" aria-label="Playoff day ${n}"></label>`).join('')}${P.fixtures[r].map(f => `<label class="fxm">${esc(LG.teams[f.h].name)} v ${esc(LG.teams[f.a].name)}<select data-act="colour" data-id="${f.id}" aria-label="Colour code"><option value="1"${f.col === 1 ? ' selected' : ''}>1</option><option value="2"${f.col === 2 ? ' selected' : ''}>2</option></select></label>`).join('')}</div>
    <div class="row">${st === 'done' ? `<button class="ghost" data-act="poopen" data-r="${r}">Reopen this stage</button>` : `<button class="ghost" data-act="poclose" data-r="${r}">Close this stage</button>`}</div>` : '';
  const matches = P.fixtures[r].map((f, i) => {
    const m = br.matches.find(x => x.stage === r && x.slot === i);
    return `<h3>${esc(m?.name || 'Match')}${roundDays(r) ? ` · ${esc(roundDays(r))}` : ''}</h3><p class="sub">Lineups due by ${esc(deadline(r))}. Colour 1: the first team is White on boards ${whiteBoards(s.pbp)} (equal board points for White and Black: ${R.fmt(s.pbp.reduce((a, b) => a + b, 0) / 2)} each).</p>
      <div class="grid">${matchCard(r, i, f)}</div>${poLineup(r, i, f)}${poDestiny(r, i, f)}${poTiebreak(r, i, f)}${poSlots(r, i, f)}`;
  }).join('');
  return head + `<section class="band"><h2>Playoff matches</h2>${chips}${days}${matches}</section>`;
}

// Playoff lineup: the captain puts all players (one per board) on boards before the deadline. Hosts may correct it later.
export function poLineup(r, i, f) {
  const mine = [f.h, f.a].filter(t => captainIn(t, f));
  if (!mine.length || !editableIn(r, f)) return '';
  return mine.map(t => {
    const T = S.teams[t], L = S.lineups[t + '|' + r], rev = R.revealed(S, r), key = 'p' + t + '|' + r;
    if (L && rev && !hostIn(f)) return '';
    const d = ui.draft[key] || (ui.draft[key] = L ? [...L.b] : S.season.bp.map(() => '')), v = R.validateLineup(S, t, r, d.map(x => x || null));
    const home = f.h === t;
    const fix = L && rev;   // host correction after the deadline: folded away
    const lockB = S.season.bp.map((_, b) => !!L && !!(S.results[r + '|' + i] || [])[b]);   // a board with a result keeps its player
    return `<${fix ? 'details' : 'div'} class="lineup">${fix ? `<summary>${esc(T.name)}: correct the playoff lineup (host)</summary>` : `<h3>${esc(T.name)}: playoff lineup</h3>`}${rev && !L ? '<p class="notice warn">The deadline has passed: send the lineup now. A host may confirm a forfeit for a missing lineup.</p>' : `<p class="note">${rev ? 'Host correction after the deadline. It does not use a Destiny Swap.' : `All ${S.season.teamSize} players, one per board. You can change it until ${esc(deadline(r))}.`}</p>`}
      ${S.season.bp.map((pt, b) => `<div class="lr"><span class="bn">Board ${b + 1}<small>${pt} pts</small></span>${dot(home ? R.homeWhite(f, b, S.season.bp) : !R.homeWhite(f, b, S.season.bp))}${lockB[b] ? `<span class="pl">${esc(S.pm[L.b[b]]?.name || '–')} (has a result)</span>` : `<select data-act="popick" data-k="${key}" data-b="${b}" aria-label="Board ${b + 1}"><option value="">Choose player</option>${T.players.map(p => `<option value="${p.id}"${d[b] === p.id ? ' selected' : ''}>${esc(p.name)} · Pot ${p.pot}</option>`).join('')}</select>`}</div>`).join('')}
      ${lockB.some(Boolean) ? '<p class="note">A board with a result cannot be changed. A host must delete the result first.</p>' : ''}
      ${v.e.length ? `<ul class="bad">${v.e.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
      <div class="row"><button data-act="posubmit" data-k="${key}" data-t="${t}" data-r="${r}" data-i="${i}"${v.ok ? '' : ' disabled'}>${L ? 'Update lineup' : 'Submit lineup'}</button></div></${fix ? 'details' : 'div'}>`;
  }).join('');
}

// Destiny Swap: swap the boards of two own players within 2 hours after the lineups are shown.
export function poDestiny(r, i, f) {
  const mine = [f.h, f.a].filter(t => captainIn(t, f)), L = t => S.lineups[t + '|' + r];
  if (!mine.length || !editableIn(r, f) || !(L(f.h) && L(f.a))) return '';
  const w = R.destinyWindow(S, r, i), hhmm = x => new Date(x).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
  return mine.map(t => {
    const left = S.season.destinySwaps - R.destinyUsed(S, t), b = L(t).b;
    const done = S.destiny.filter(x => x.t === t && x.r === r && x.i === i).map(x => `boards ${x.a + 1} and ${x.b + 1}`);
    const can = left > 0 && (w.open || hostIn(f));
    const hasRes = (S.results[r + '|' + i] || []).map(Boolean);
    return `<div class="card po-special lineup"><h3>${esc(S.teams[t].name)}: Destiny Swap</h3><p class="sub">${left} of ${S.season.destinySwaps} left this season. ${w.open ? `Open until ${hhmm(w.end)} IST.` : esc(w.why || '')}${hostIn(f) && !w.open ? ' Hosts may still swap to correct a mistake.' : ''}${done.length ? ` Used in this match: ${done.join(', ')}.` : ''}</p>
      ${can && hasRes.some(Boolean) ? '<p class="note">A board with a result cannot be swapped. A host must delete the result first.</p>' : ''}${can ? `<div class="row">${['a', 'b'].map(k => `<select data-act="dsb" data-k="${k}" aria-label="Board to swap"><option value="">Board</option>${b.map((pid, n) => `<option value="${n}"${ui['ds' + k] === String(n) ? ' selected' : ''}${hasRes[n] ? ' disabled' : ''}>Board ${n + 1}: ${esc(S.pm[pid]?.name)}${hasRes[n] ? ' (has a result)' : ''}</option>`).join('')}</select>`).join('')}<button data-act="dswap" data-t="${t}" data-r="${r}" data-i="${i}">Swap boards</button></div>` : ''}</div>`;
  }).join('');
}

// Tiebreak games of a level playoff match.
export function poTiebreak(r, i, f) {
  if (!R.playoffTied(S, r, i)) return '';
  const games = S.tiebreaks[r + '|' + i] || [], out = [];
  for (let g = 0; g <= games.length && g < R.teamSize(S); g++) {
    const x = games[g] || {}, side = (t, k) => {
      const c = R.tiebreakCandidates(LG, r, i, t, g), cur = x[k] || (c.length === 1 ? c[0].id : '');
      if (captainIn(t, f) && editableIn(r, f) && c.length > 1 && !x.res)
        return `<select data-act="tbpick" data-t="${t}" data-r="${r}" data-i="${i}" data-g="${g}" aria-label="Tiebreak player for ${esc(S.teams[t].name)}"><option value="">Captain picks</option>${c.map(p => `<option value="${p.id}"${cur === p.id ? ' selected' : ''}>${esc(p.name)} · ${p.games} league games</option>`).join('')}</select>`;
      return cur ? `${esc(S.pm[cur]?.name)} <em>(${R.leagueGames(LG, cur)} league games)</em>` : `<em>captain of ${esc(S.teams[t].name)} picks: ${esc(c.map(p => p.name).join(' or '))}</em>`;
    };
    const hp = x.hp || (R.tiebreakCandidates(LG, r, i, f.h, g).length === 1 && R.tiebreakCandidates(LG, r, i, f.h, g)[0].id);
    const ap = x.ap || (R.tiebreakCandidates(LG, r, i, f.a, g).length === 1 && R.tiebreakCandidates(LG, r, i, f.a, g)[0].id);
    // BT-4 (migration 023): a host picks the result in the dropdown (no link: forfeits, disputes). Anyone else posts the Lichess game link.
    const can = editableIn(r, f) && hp && ap && hostIn(f);
    const post = !!me?.personId && !hostIn(f) && editableIn(r, f) && hp && ap && !x.res;
    const gl = R.safeGameUrl(x.url);
    const res = can ? `<select data-act="tbres" data-r="${r}" data-i="${i}" data-g="${g}" aria-label="Tiebreak ${g + 1} result">${[['', 'Result'], ['H', '1–0'], ['D', '½–½'], ['A', '0–1']].map(([v, l]) => `<option value="${v}"${(x.res || '') === v ? ' selected' : ''}>${l}</option>`).join('')}</select>` : `<span class="rs">${x.res ? RES_TXT[x.res] : '–'}</span>`;
    const chooser = hp && ap ? (R.leagueGames(LG, hp) > R.leagueGames(LG, ap) ? S.pm[hp].name : R.leagueGames(LG, ap) > R.leagueGames(LG, hp) ? S.pm[ap].name : '') : '';
    const chk = x.checked ? '<span class="pill ok" title="The server read this game on Lichess">✓ checked on Lichess</span>' : '';
    const dis = x.disrupted != null ? `<span class="pill warn dis-tag" title="Marked as a disrupted game by a host">disrupted (${esc(S.teams[x.disrupted]?.name || '')})</span>` : '';
    const tgParts = [chooser ? `<span class="pill info">${esc(chooser)} chooses colours</span>` : '', chk, dis].filter(Boolean);
    const tgRow = tgParts.length ? `<div class="tg-row">${tgParts.join('')}</div>` : '';
    const link = gl ? `<a class="gl" href="${esc(gl)}" target="_blank" rel="noopener">Tiebreak ${g + 1} on Lichess</a>` : '';
    const disCtl = can ? disruptionControls('tiebreak', r, i, g, f, x.res || '', x.disrupted ?? null) : '';
    const form = post ? `<form class="row" data-form="tiebreak" data-r="${r}" data-i="${i}" data-g="${g}"><input name="url" type="url" required placeholder="https://lichess.org/… (5+5 tiebreak link)" aria-label="Tiebreak ${g + 1} Lichess game link"><button>Check and save</button></form>` : '';
    out.push(`<div class="bd"><span class="bn">TB${g + 1}<small>5+5</small></span><span class="pl">${side(f.h, 'hp')}</span>${res}<span class="pl r">${side(f.a, 'ap')}</span>${tgRow}${link}${disCtl}</div>${form}`);
    if (x.res !== 'D') break;
  }
  return `<div class="card po-special lineup"><h3>Tiebreak</h3><p class="sub">The match is level. The player with the fewest league games plays a 5+5 game. After a draw, the next fewest plays. When players share the fewest, the captain picks. The player with more league games chooses colours, so either player may play White. When the game is finished, paste the Lichess game link. The result is read from the Lichess game. A host can record a result without a link.</p>${out.join('')}</div>`;
}

// Time slots: each player sets their own; captains and hosts set them for their players.
export function poSlots(r, i, f) {
  if (!me) return '';
  const rows = [f.h, f.a].flatMap(t => {
    const L = S.lineups[t + '|' + r], oL = S.lineups[(t === f.h ? f.a : f.h) + '|' + r];
    if (!L) return [];
    return L.b.map((pid, b) => ((captainIn(t, f) || pid === me.personId) && pid ? slotRow(r, i, b, t, t === f.h ? 'h' : 'a', pid, oL ? oL.b[b] : null, editableIn(r, f) && active()) : '')).filter(Boolean);
  });
  return rows.length ? `<details class="slots"><summary>Time slots: ${rows.length} board${rows.length === 1 ? '' : 's'} you can set</summary>${rows.join('')}</details>` : '';
}

// Playoff rules from this season's settings.
export function playoffRules(s = S.season) {
  const pl = n => (n === 1 ? '' : 's'), plan = R.playoffPlan(s.poFormat, s.poTeams);
  const sec = (h, items) => `## ${h}\n${items.map(x => '- ' + x).join('\n')}\n\n`;
  if (!plan.length) return sec('Playoffs', ['This season has no playoffs.']);
  const src = x => (x.seed ? `${x.seed}${['st', 'nd', 'rd'][x.seed - 1] || 'th'}` : `${x.win ? 'winner' : 'loser'} of ${plan.find(m => m.key === (x.win || x.lose)).name}`);
  return sec('Playoffs', [
    `The top ${s.poTeams} teams of the league table qualify. ${plan.length} playoff match${plan.length === 1 ? '' : 'es'}.`,
    ...plan.map(m => `${m.name}: ${src(m.h)} v ${src(m.a)}.`),
    'The playoffs start after every league round and both team battles are completed.',
    `All ${s.teamSize} players of each team play, on ${s.teamSize} boards. Board points for a win: ${s.pbp.join(', ')}. A draw earns half.`,
    `Colours: the board points of a team's White boards equal the board points of its Black boards (${R.fmt(s.pbp.reduce((a, b) => a + b, 0) / 2)} each). Colour code 1: the first-listed team plays White on Boards ${whiteBoards(s.pbp)} and Black on the other boards. Colour code 2: the reverse.`,
    `Destiny Swap: ${s.destinySwaps} per team in the season. The captain swaps the boards of two of the team's players within 2 hours after the playoff lineups are shown.`,
    `A team that does not send its lineup forfeits, once a host confirms it. The opponent wins every board (${R.fmt(s.pbp.reduce((a, b) => a + b, 0))} board points).`,
    'A level playoff match goes to a 5+5 tiebreak game. The player with the fewest league games plays it. If the tiebreak game is drawn, the player with the next fewest league games plays the next one, and so on.',
    'When two or more players share the fewest league games, the captain picks which of them plays.',
    'In each tiebreak game, the player with more league games chooses colours.',
    'A tiebreak result is posted with the Lichess game link. The app reads the game and saves the result. A host can record a result without a link.']);
}

// Playoff settings: format, number of teams, Destiny Swaps per team. The host sets them when creating the season.
export const poMatches = (fmt, n) => R.playoffPlan(fmt, n).length;
export function playoffFields(v, dis = '') {
  const fmt = v.playoff_format ?? 'page', n = +(v.playoff_teams ?? 4);
  return `<label class="fld">Playoff format<select name="playoff_format" data-act="pofmt"${dis}>${Object.entries(R.PLAYOFF_FORMATS).map(([k, t]) => `<option value="${k}"${k === fmt ? ' selected' : ''}>${t}</option>`).join('')}</select></label>
    <label class="fld">Teams in the playoffs<select name="playoff_teams"${dis}>${R.playoffSizes(fmt).map(k => `<option value="${k}"${k === n ? ' selected' : ''}>${k ? `${k} teams: ${poMatches(fmt, k)} playoff match${poMatches(fmt, k) === 1 ? '' : 'es'}` : 'None'}</option>`).join('')}</select></label>
    <label class="fld">Destiny Swaps per team<input name="destiny_swaps" type="number" min="0" max="5" value="${v.destiny_swaps ?? 2}"${dis}></label>`;
}

export const poPatch = v => { const fmt = v.playoff_format || 'none', n = +v.playoff_teams || 0;
  return { playoff_format: fmt, playoff_teams: R.playoffSizes(fmt).includes(n) ? n : R.playoffSizes(fmt).slice(-1)[0], destiny_swaps: +v.destiny_swaps || 0 }; };

// Playoff board points on Setup (PO-4, migration 020; PO-6, migration 024): one point per player (board),
// from 0 to 20 in steps of 0.5, with an exact equal-points White/Black split.
// The points lock when the first playoff match exists (dis = ' disabled').
const PK = { playoff: { pre: 'pbp', attr: 'data-pbpnote', what: 'playoff', legend: 'Playoff board points for a win (a draw earns half)', who: 'players', act: 'popts' },
  league: { pre: 'lbp', attr: 'data-lbpnote', what: 'league', legend: 'League board points for a win (a draw earns half)', who: 'boards', act: 'popts' } };
const ptsBad = x => !(typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 20 && Number.isInteger(x * 2));
export const poPointsOf = (form, kind = 'playoff') => {
  const out = [], pre = PK[kind].pre;
  for (let i = 0; form.elements[pre + i]; i++) out.push(Number(form.elements[pre + i].value));
  return out;
};
export function poPointsNote(pts, kind = 'playoff') {
  if (!pts.length) return '';
  const k = PK[kind];
  if (pts.some(ptsBad)) return `<p class="notice bad" ${k.attr}>Each ${k.what} board point is from 0 to 20, in steps of 0.5.</p>`;
  const err = R.playoffSplitError(pts);
  if (err) return `<p class="notice bad" ${k.attr}>${esc(err)}</p>`;
  const split = R.playoffColourSplit(pts);
  return `<p class="note" ${k.attr}>Colour 1: first team White on boards ${whiteBoards(pts)} (${R.fmt(split.whitePts)} pts each for White and Black).</p>`;
}
// Returns true (and shows the error) when the entered points are invalid or have no equal White/Black split.
// League points follow the league boards of the form (size is the saved value, used when the form has no such field).
export function poPointsRefuse(form, size, kind = 'playoff') {
  const k = PK[kind], f0 = form.elements[k.pre + '0'];
  if (!f0 || f0.disabled) return false;
  if (kind === 'league') size = form.elements.league_boards ? +form.elements.league_boards.value : size;
  else if (form.elements.team_size && +form.elements.team_size.value !== size) return false;
  const pts = poPointsOf(form, kind), note = form.querySelector(`[${k.attr}]`);
  if (note) note.outerHTML = poPointsNote(pts, kind);
  if (pts.length !== size) return false;
  if (pts.some(ptsBad)) { say(`Each ${k.what} board point is from 0 to 20, in steps of 0.5.`, true); f0.focus?.(); return true; }
  const err = R.playoffSplitError(pts);
  if (err) { say(err, true); f0.focus?.(); return true; }
  return false;
}
export function poPointsFields(s, dis = '', kind = 'playoff') {
  const k = PK[kind], league = kind === 'league', n = league ? s.leagueBoards : s.teamSize, pts = league ? s.bp : s.pbp, def = league ? R.defaultLeaguePoints(n) : R.defaultPlayoffPoints(n);
  return `<fieldset class="ct ${k.pre}"><legend>${k.legend}</legend><div class="pts">${pts.map((x, i) =>
    `<label class="fld">Board ${i + 1} <input name="${k.pre}${i}" type="number" inputmode="decimal" min="0" max="20" step="0.5" required value="${x}" size="4"${dis}></label>`).join('')}</div>
    ${poPointsNote(pts, kind)}
    ${dis ? '' : `<p class="note">Default for ${n} ${k.who}: ${def.join(', ')}. <button type="button" class="ghost sm" data-act="${k.act}" data-kind="${kind}" data-pts="${def.join(',')}">Use the default points</button> White and Black board points must be equal. ${league ? 'A new number of league boards sets the default points of that size.' : 'A new team size sets the default points of that size.'}</p>`}</fieldset>`;
}

// A new number of league boards: rebuild the league points row with the default points of that size (enabled fields only).
export function poLeagueRebuild(form) {
  const fs = form.querySelector('fieldset.lbp'), sel = form.elements.league_boards;
  if (!fs || !sel || fs.querySelector('input')?.disabled) return;
  const lb = +sel.value;
  fs.outerHTML = poPointsFields({ leagueBoards: lb, bp: R.defaultLeaguePoints(lb) }, '', 'league');
}

// The points of the form, or nothing when the fields are locked. Playoff points: also nothing when the team size changes (the database then sets the default).
// League points are always sent when the fields exist: the fields were rebuilt to the new number of league boards.
export const poPointsPatch = (v, size, kind = 'playoff') => {
  if (kind === 'league') {
    if (v.lbp0 == null) return {};
    const n = v.league_boards != null ? +v.league_boards : size;
    return { board_points: Array.from({ length: n }, (_, i) => +v['lbp' + i]) };
  }
  if (v.pbp0 == null || (v.team_size != null && +v.team_size !== size)) return {};
  return { playoff_board_points: Array.from({ length: size }, (_, i) => +v['pbp' + i]) };
};

// Click actions of this module (one "if" per data-act).
export async function click(a, el, e) {
  if (a === 'postage') { ui.pr = +el.dataset.r; render(); return; }
  if (a === 'popts') {
    const kind = el.dataset.kind === 'league' ? 'league' : 'playoff', k = PK[kind];
    el.dataset.pts.split(',').forEach((x, i) => { const f = el.form.elements[k.pre + i]; if (f) f.value = x; });
    const note = el.form.querySelector(`[${k.attr}]`);
    if (note) note.outerHTML = poPointsNote(poPointsOf(el.form, kind), kind);
    return;
  }
  if (a === 'poadd') {
    const d = el.dataset;
    return act(async () => { await store.addPlayoffMatch(LG.season.id, +d.stage, +d.slot, LG.teams[+d.h].id, LG.teams[+d.a].id); ui.pr = +d.stage; },
      'Playoff match created. Set its two playing days and colour code below.');
  }
  if (a === 'poclose' || a === 'poopen') {
    const r = +el.dataset.r;
    if (a === 'poclose' && !confirmTwice(el, 'Do you want to close this playoff stage?')) return;
    return act(() => store.updateRound(LG.season.id, R.PLAYOFF_BASE + r, { closed: a === 'poclose' }), a === 'poclose' ? 'Playoff stage closed.' : 'Playoff stage open again.');
  }
  if (a === 'posubmit') {
    const d = el.dataset, t = +d.t, b = ui.draft[d.k].map(x => x || null), v = R.validateLineup(S, t, +d.r, b);
    if (!v.ok) { say(v.e[0], true); render(); return; }
    return act(() => store.submitLineup(S.fixtures[+d.r][+d.i].id, teamId(t), b), 'Playoff lineup saved.');
  }
  if (a === 'dswap') {
    const d = el.dataset, x = ui.dsa, y = ui.dsb;
    if (x === '' || y === '' || x == null || y == null || x === y) { say('Pick two different boards.', true); render(); return; }
    if (!confirmTwice(el, `Swaps boards ${+x + 1} and ${+y + 1}.`)) return;
    ui.dsa = ui.dsb = '';
    return act(() => store.destinySwap(S.fixtures[+d.r][+d.i].id, teamId(+d.t), +x, +y), 'Destiny Swap made.');
  }
}

// Form submits of this module (one "if" per data-form).
export async function submit(k, form, v, e) {
  if (k !== 'tiebreak') return;
  const r = +form.dataset.r, i = +form.dataset.i, g = +form.dataset.g, f = S.fixtures[r][i], url = (v.url || '').trim();
  if (!R.lichessGameId(url)) return (say('Paste the Lichess game link, for example https://lichess.org/abcd1234.', true), render());
  let out = null;
  await act(async () => { out = await store.reportCheckedTiebreak(f.id, g, url); }, '');
  if (!out) return;
  say(`Saved from the Lichess game: tiebreak ${g + 1} ${RES_TXT[out.outcome]}.`);
  render();
}
