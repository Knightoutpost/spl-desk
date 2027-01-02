// Module seasons-setup (see .claude/MODULES.md). Split out of js/app.js on 2026-12-15 (issue #29).
import * as R from '../rules.js';
import { fetchLichessRatings } from '../data.js';
import { store, me, seasons, LG, S, hosts, AU, setHosts } from './state.js';
import { $, esc, ui, active, pick, say, showCheck } from './core.js';
import { act, reload, href, until, pill, render, confirmTwice } from './ui-shell.js';
import { vHosts } from './identity-hosts.js';
import { entrantList, entriesBox, seedPublic, seedBox, istToIso, seasonPlayersSection } from './entries-seeding.js';
import { fixtureRows } from './fixtures-rounds.js';
import { whiteBoards, legsText, vReplace } from './lineups-jokers.js';
import { auOpen } from './auction.js';
import { poMatches, playoffFields, poPatch, poPointsFields, poPointsPatch, poPointsRefuse } from './playoffs.js';

// Time controls a season may use (migration 015).
export const TCS = ['10+5', '15+10'];
export const tcText = tc => { const [m, s] = String(tc).split('+'); return `${m} minutes each, plus ${s} seconds a move`; };
export const tcField = (v, dis = '') => `<label class="fld">Time control (fixed once the season starts)<select name="time_control"${dis}>${TCS.map(t => `<option value="${t}"${t === v ? ' selected' : ''}>${t} (${tcText(t)})</option>`).join('')}</select></label>`;
export const scoringField = (v, dis = '') => `<label class="fld">Scoring mode (fixed once the season starts)<select name="scoring_mode"${dis}>
  <option value="match"${v === 'match' ? ' selected' : ''}>Match points (4 win, 2 draw, 0 loss; team-battle bonus 8/8/6/6/4/4/2/2)</option>
  <option value="board"${v !== 'match' ? ' selected' : ''}>Board points (legacy: board points + bonus − late)</option>
</select></label>`;
// Custom rules are saved text: warn the hosts when the text names another time control than the season's.
export const tcMismatch = (md, tc) => TCS.filter(t => t !== tc && String(md).includes(t));

// Season shape: number of teams, players per team, league boards, league legs. Fixed once the season starts.
// blank = a "from the roster" option for n_teams (older seasons). The note under the board minimum updates live.
export const boardOptions = (size, lb) => R.leagueBoardOptions(size).map(k => `<option value="${k}"${lb === k ? ' selected' : ''}>${k} boards${k === R.defaultLeagueBoards(size) ? ' (default)' : ''}</option>`).join('');
export function shapeFields(v, dis = '', blank = false, planned = false) {
  const n = v.n_teams ?? '', size = +(v.team_size ?? 6), legs = +(v.legs ?? 1), lb = +(v.league_boards ?? R.defaultLeagueBoards(size));
  const counts = Array.from({ length: 27 }, (_, k) => 4 + k);
  return `<label class="fld">${planned ? 'Planned teams (required; 4 to 30; the hosts can approve more later; with an odd number one team rests in each round)' : 'Number of teams (4 to 30; with an odd number one team rests in each round)'}<select name="n_teams"${dis}${planned ? ' required' : ''}>${blank ? `<option value=""${n === '' ? ' selected' : ''}>Count the roster</option>` : ''}${counts.map(k => `<option value="${k}"${+n === k ? ' selected' : ''}>${k} teams</option>`).join('')}</select></label>
    <label class="fld">Players per team (half from pots A/B, half from C/D; no Joker/subs when boards = team size)<select name="team_size" data-act="tsize"${dis}>${[4, 6, 8, 10, 12].map(k => `<option value="${k}"${size === k ? ' selected' : ''}>${k} players</option>`).join('')}</select></label>
    <label class="fld">Boards in a league match (even, 4 to players per team; default players − 2, min 4)<select name="league_boards" data-act="lbchg"${dis}>${boardOptions(size, lb)}</select></label>
    <label class="fld">League legs<select name="legs"${dis}><option value="1"${legs === 1 ? ' selected' : ''}>1: single round robin</option><option value="2"${legs === 2 ? ' selected' : ''}>2: double round robin (home and away)</option></select></label>`;
}
// Live note under the board minimum: league matches per team and the highest possible minimum.
export function shapeNote(N, size, legs, min) {
  if (!N) return '<p class="note" data-bmnote>Set the number of teams to see the highest possible minimum per board.</p>';
  const M = R.leagueMatches(N, legs), top = R.boardMinLimit(N, size, legs), over = min > top;
  return `<p class="${over ? 'notice bad' : 'note'}" data-bmnote>${N % 2 ? `${R.leagueRounds(N, legs)} league rounds; each team rests ${legs} time${legs === 1 ? '' : 's'}. ` : ''}Each team plays ${M} league matches. Highest possible minimum per board: ${top}.${over ? ` A minimum of ${min} is not possible: lower it to ${top} or less.` : ''}</p>`;
}
export const shapeOf = form => { const g = k => form.elements[k]?.value; return { N: +g('n_teams') || +form.dataset.rosterN || 0, size: +g('team_size') || 6, legs: +g('legs') || 1, min: +(g('board_min') || 0) }; };
// Returns true (and shows the note in red) when the entered minimum is above the highest possible one.
export function shapeRefuse(form) {
  const x = shapeOf(form), note = form.querySelector('[data-bmnote]');
  if (note) note.outerHTML = shapeNote(x.N, x.size, x.legs, x.min);
  if (x.N && x.min > R.boardMinLimit(x.N, x.size, x.legs)) { form.elements.board_min?.focus(); return true; }
  return false;
}

export function vSeasons() {
  const st = { setup: '<span class="pill warn">Upcoming</span>', active: '<span class="pill ok">In progress</span>', completed: '<span class="pill info">Completed</span>' };
  return `<section class="band"><p class="sub">Every season keeps its own teams, lineups, results and table. Completed seasons are locked and stay readable.</p>
  <div class="scroll"><table class="ss"><thead><tr><th>Season</th><th>Status</th><th>Jokers</th><th>3 C/D options</th><th>Subs</th><th>Playoffs</th><th></th></tr></thead><tbody>${seasons.map(s => `<tr><td>${esc(s.name)}</td><td>${st[s.status] || esc(s.status)}</td><td>${s.jokers}</td><td>${s.cd_swaps}</td><td>${s.subs}</td><td>${s.playoff_format && s.playoff_format !== 'none' ? `${s.playoff_teams} teams, ${poMatches(s.playoff_format, s.playoff_teams)} matches` : 'None'}</td><td><a href="#/${esc(s.slug)}/table">Table</a> · <a href="#/${esc(s.slug)}/fixtures">Fixtures</a></td></tr>`).join('')}</tbody></table></div>
  ${seasonPlayersSection()}
  ${entrantList()}
  ${seedPublic()}
  ${me?.allSeasons ? `<h3>Start a new season</h3><form class="cfg" data-form="newseason" data-roster-n="">
    <label class="fld">Name<input name="name" id="newname" required autocomplete="off" placeholder="Season ${seasons.length + 1}"></label>
    <label class="fld">Short name for links (filled in from the name; a–z, 0–9, -)<input name="slug" id="newslug" required pattern="[a-z0-9\\-]+" autocapitalize="none" autocomplete="off" spellcheck="false" placeholder="season-${seasons.length + 1}"></label>
    <label class="fld">Jokers per team<input name="jokers" type="number" min="0" max="5" value="${seasons[0]?.jokers ?? 1}"></label>
    <label class="fld">3 C/D options per team<input name="cd_swaps" type="number" min="0" max="5" value="${seasons[0]?.cd_swaps ?? 1}"></label>
    <label class="fld">Substitutions per team<input name="subs" type="number" min="0" max="10" value="${seasons[0]?.subs ?? 2}"></label>
    ${scoringField('match')}
    <label class="fld">Team points lost per late lineup (after 23:30 IST; hosts/organizers can waive)<input name="late_penalty" type="number" min="0" max="5" step="0.5" value="1"></label>
    ${shapeFields({ n_teams: seasons[0]?.n_teams ?? 8, team_size: seasons[0]?.team_size ?? 6, league_boards: seasons[0]?.league_boards ?? R.defaultLeagueBoards(seasons[0]?.team_size ?? 6), legs: seasons[0]?.legs ?? 1 }, '', false, true)}
    ${tcField(seasons[0]?.time_control ?? '10+5')}
    <label class="fld">Season host email (optional; the host gets host rights in this season)<input name="host_email" type="email" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="host@example.com"></label>
    <label class="fld">Minimum games on each board for every player (league phase; 0 = none)<input name="board_min" type="number" min="0" max="9" value="${seasons[0]?.board_min ?? 1}"></label>
    ${shapeNote(+(seasons[0]?.n_teams ?? 8), +(seasons[0]?.team_size ?? 6), +(seasons[0]?.legs ?? 1), +(seasons[0]?.board_min ?? 1))}
    <p class="note">The number of teams, the players per team, the league boards, the league legs and the minimum are fixed once the season starts. Board points follow the settings: league board k = boards − 0.5 (k − 1) (with +0.5 on the last board for 6 and 10 boards), and playoff board k = players − 0.5 (k − 1) (with +0.5 on the last board for 6 and 10 players), so White and Black always have equal board points.</p>
    ${playoffFields(ui.newPo || seasons[0] || {})}
    <label class="fld">Registration closing date (IST, optional)<input name="entries_close_date" type="date"></label>
    <label class="fld">Closing time (IST)<input name="entries_close_time" type="time" value="23:59"></label>
    <div class="row"><button>Create season</button></div></form><p class="note">The new season is upcoming until you start it. Starting it completes the season in progress: only one season is played at a time.</p>` : ''}
  ${me?.allSeasons || me?.hostSeasons?.length ? vHosts() : ''}</section>`;
}

// Roster notice under the shape fields. Only active players count. While the auction is open the teams fill in the auction.
export function teamCountNote(s, auo) {
  const act = T => T.players.filter(p => p.left == null).length;
  if (auo) return `<p class="notice info">Teams fill in the auction: ${S.teams.reduce((n, T) => n + act(T), 0)} of ${s.teamSize * S.teams.length} players placed.</p>`;
  const bad = S.teams.filter(T => act(T) !== s.teamSize);
  return bad.length ? `<p class="notice bad">${bad.map(T => `${esc(T.name)} has ${act(T)} player${act(T) === 1 ? '' : 's'}.`).join(' ')} Each team needs exactly ${s.teamSize} players. ${AU.st ? 'Use Replace a player.' : 'Import the roster again.'}</p>` : '';
}

// Consistent 2px-stroke SVG icons for Setup sections (no emoji/unicode glyphs).
const SU_SVG = {
  rules: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/>',
  entries: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  seeding: '<line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/>',
  wallets: '<rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/>',
  ready: '<path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/>',
  log: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  captains: '<path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/>',
  ratings: '<polyline points="23 6 13.5 15.5 8.5 10.5 1 18"/><polyline points="17 6 23 6 23 12"/>',
  fixtures: '<rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>',
  mock: '<polygon points="5 3 19 12 5 21 5 3"/>',
  replace: '<polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>',
  bot: '<line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/>',
  danger: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
};
const CHEV_SVG = '<svg class="su-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>';
export const suIcon = name => `<span class="su-ic" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${SU_SVG[name] || SU_SVG.rules}</svg></span>`;

// Collapsible Setup section helper: remembers user toggle in ui.open, avoids initial-open toggle pollution, auto-opens on error.
export function suSection(id, key, cls, ic, title, badge, defOpen, forceOpen, bodyHtml) {
  const open = forceOpen || (ui.open[key] ?? defOpen);
  const pillHtml = badge ? `<span class="pill ${badge[0]}">${esc(badge[1])}</span>` : '';
  return `<details id="${esc(id)}" class="su-sec ${cls}" data-k="${esc(key)}"${open ? ' open data-init="1"' : ''}><summary>${suIcon(ic)}<span class="su-t">${title}</span>${pillHtml}${CHEV_SVG}</summary><div class="su-body">${bodyHtml}</div></details>`;
}

export function suCard(id, cls, ic, title, pillHtml, bodyHtml) {
  return `<div${id ? ` id="${esc(id)}"` : ''} class="su-card ${cls}"><div class="su-hd">${suIcon(ic)}<h3>${title}</h3>${pillHtml || ''}</div><div class="su-body">${bodyHtml}</div></div>`;
}

export function vSetup() {
  if (!me?.isAdmin) return `<section class="band"><p class="sub">Hosts only.</p></section>`;
  const s = S.season, setup = s.status === 'setup', done = s.status === 'completed', N = S.teams.length, auo = auOpen(), nx = N && !auo, noJk = s.leagueBoards >= s.teamSize;
  const others = seasons.filter(x => x.id !== s.id), current = seasons.find(x => x.status === 'active');
  const stName = { setup: 'Upcoming', active: 'In progress', completed: 'Completed' }[s.status];
  const stCls = { setup: 'st-warn', active: 'st-ok', completed: 'st-info' }[s.status] || 'st-pri';
  const rulesErr = (setup && s.nTeams && N && N !== s.nTeams) || (setup && N && !auo && S.teams.some(T => T.players.filter(p => p.left == null).length !== s.teamSize));
  const rulesBody = `<form class="cfg" data-form="cfg" data-roster-n="${N}">
    <label class="fld">Name<input name="name" value="${esc(s.name)}"${done ? ' disabled' : ''}></label>
    ${noJk ? `<p class="note">${s.teamSize === 4 ? '4-player season: every lineup is 2 A/B + 2 C/D.' : `All ${s.teamSize} players play (${s.leagueBoards} boards):`} no Joker, no 3 C/D option and no substitutions.</p>` : ''}
    <label class="fld"${noJk ? ' hidden' : ''}>Jokers per team<input name="jokers" type="number" min="0" max="5" value="${s.cfg.jokers}"${done ? ' disabled' : ''}></label>
    <label class="fld"${noJk ? ' hidden' : ''}>3 C/D options per team<input name="cd_swaps" type="number" min="0" max="5" value="${s.cfg.cdSwaps}"${done ? ' disabled' : ''}></label>
    <label class="fld"${noJk ? ' hidden' : ''}>Substitutions per team<input name="subs" type="number" min="0" max="10" value="${s.cfg.subs}"${done ? ' disabled' : ''}></label>
    ${tcField(s.timeControl, s.status !== 'setup' ? ' disabled' : '')}
    ${scoringField(s.scoringMode, s.status !== 'setup' ? ' disabled' : '')}
    <label class="fld">Team points lost per late lineup<input name="late_penalty" type="number" min="0" max="5" step="0.5" value="${s.latePenalty}"${done ? ' disabled' : ''}></label>
    ${shapeFields({ n_teams: s.nTeams ?? '', team_size: s.teamSize, league_boards: s.leagueBoards, legs: s.legs }, s.status !== 'setup' ? ' disabled' : '', true)}
    <label class="fld">Minimum games on each board for every player (league phase; 0 = none)<input name="board_min" type="number" min="0" max="9" value="${s.boardMin}"${done || s.status !== 'setup' ? ' disabled' : ''}></label>
    ${shapeNote(s.nTeams || N, s.teamSize, s.legs, s.boardMin)}
    ${setup && s.nTeams && N && N !== s.nTeams ? `<p class="notice bad">This season has ${s.nTeams} teams, but the roster has ${N}. Import a roster with ${s.nTeams} teams, or change the number of teams.</p>` : ''}
    ${setup && N ? teamCountNote(s, auo) : ''}
    ${poPointsFields(s, done || !setup ? ' disabled' : '', 'league')}
    ${done || !setup ? '<p class="note">The league board points are fixed once the season starts.</p>' : ''}
    ${playoffFields({ playoff_format: s.poFormat, playoff_teams: s.poTeams, destiny_swaps: s.destinySwaps }, done || LG.po.fixtures.length ? ' disabled' : '')}
    ${poPointsFields(s, done || LG.po.fixtures.length ? ' disabled' : '')}
    ${LG.po.fixtures.length && !done ? '<p class="note">The playoffs have started, so their format and board points are fixed.</p>' : ''}
    ${done ? '' : '<div class="row"><button>Save rules</button></div>'}</form>`;
  const rulesBadge = [s.scoringMode === 'match' ? 'ok' : 'info', s.scoringMode === 'match' ? 'Match 4/2/0' : 'Board pts'];
  return `<section class="band">
  <div class="su-hero">
    <h2>${esc(s.name)}</h2>
    <div class="stats">
      <span class="${stCls}">${stName}</span>
      <span class="st-pri">${N}${s.nTeams ? `/${s.nTeams}` : ''} teams · ${s.teamSize} players · ${s.leagueBoards} boards</span>
      <span class="st-gold">${s.scoringMode === 'match' ? 'Match 4/2/0' : 'Board pts'} · ${s.timeControl} · ${s.legs === 2 ? '2 legs' : '1 leg'}</span>
    </div>
    <div class="row">${setup ? `<button data-act="start"${S.fixtures.length ? '' : ' disabled'}>Start season</button>` : ''}${s.status === 'active' ? `<button data-act="complete">Complete season</button>` : ''}<button class="ghost" data-act="export">Download season backup (JSON)</button></div>
    ${setup && current ? `<p class="note">Starting this season completes ${esc(current.name)}. Only one season is played at a time.</p>` : ''}
    ${done ? '<p class="notice info">This season is completed. Captains and players cannot change it. As a host you can still correct lineups and results.</p>' : ''}
  </div>
  <div class="jump" aria-label="Setup sections">${[['su-rules', 'Season rules'], ...(setup ? [['su-entries', 'Entries'], ['su-seeding', 'Seeding'], ['su-wallets', 'Pots & wallets'], ['su-ready', 'Auction readiness'], ['su-seedlog', 'Seeding log']] : []), ...(nx ? [['su-captains', 'Captains'], ['su-ratings', 'Ratings'], ['su-fixtures', 'Fixtures']] : []), ...(nx && !done ? [['su-mock', 'Mock rounds'], ['su-replace', 'Replace a player']] : []), ['su-bot', 'Telegram bot'], ...(setup && me.allSeasons ? [['su-danger', 'Danger zone']] : [])]
    .map(([id, t]) => `<button class="ghost sm" data-act="jump" data-id="${id}">${t}</button>`).join('')}</div>
  ${suSection('su-rules', 'su-rules', 'su-rules', 'rules', 'Rules for this season', rulesBadge, !setup, !!rulesErr, rulesBody)}
  ${setup ? entriesBox() : ''}
  ${setup ? seedBox() : ''}
  ${nx ? suCard('su-captains', 'su-seeding', 'captains', 'Captains and vice-captains', '', `<p class="sub">The vice-captain has the same rights as the captain: lineups, substitutions and time slots of the team.</p><form class="capt" data-form="captains">${S.teams.map(T => { const opts = sel => T.players.filter(p => p.left == null && (!p.isHost || p.id === sel)).map(p => `<option value="${p.id}"${sel === p.id ? ' selected' : ''}>${esc(p.name)}</option>`).join('');
    return `<fieldset class="ct"><legend>${esc(T.name)}</legend><label class="fld">Captain<select name="c:${T.id}"${done ? ' disabled' : ''}><option value="">No captain</option>${opts(T.captainId)}</select></label><label class="fld">Vice-captain<select name="v:${T.id}"${done ? ' disabled' : ''}><option value="">No vice-captain</option>${opts(T.viceId)}</select></label></fieldset>`; }).join('')}
    ${done ? '' : '<div class="row"><button>Save captains</button></div>'}</form>`) : ''}
  ${nx ? suCard('su-ratings', 'su-entries', 'ratings', 'Lichess ratings (Hot form)', '', ratingsBox(s, done)) : ''}
  ${nx ? suCard('su-fixtures', 'su-rules', 'fixtures', 'Fixtures', '', !S.fixtures.length ? `<p class="sub">Generate a ${s.legs === 2 ? 'double' : 'single'} round robin: ${R.leagueRounds(N, s.legs)} rounds.${N % 2 ? ' With an odd number of teams one team rests in each round.' : ''} ${legsText(s.legs)}${s.legs === 2 ? ' The second leg repeats the first with home and away swapped.' : ''} Then set each round's two playing days and each match's colour code from the colour table.</p><div class="row"><button data-act="genfix">Generate fixtures</button></div>` : `<p class="sub">Colour 1: first-listed team is White on boards ${whiteBoards(s.bp)} (equal White and Black board points). Colour 2: the reverse. Each round has two playing days. The Telegram bot reads results and sends reminders only on those days.</p>${setup ? '<div class="row"><button class="ghost" data-act="regenfix">Delete and regenerate fixtures</button></div>' : ''}${fixtureRows(S, done)}`) : ''}
  ${nx && !done ? suCard('su-mock', 'su-wallets', 'mock', 'Mock rounds', '', `<p class="sub">Optional practice rounds before the league starts (no hard cap, preferred when many new entrants join). Taking part is optional for teams and players. Teams are paired at random. Mock results show on Fixtures → Mock rounds and never count in the league table. Starting the season closes all mock rounds.</p>
    ${!S.fixtures.length && !S.mock.fixtures.length && AU.st?.auction.status === 'done' ? '<p class="notice info">Auction complete — you can run optional mock rounds below before generating league fixtures.</p>' : ''}
    <div class="row"><button class="ghost" data-act="addmock">Add mock round ${S.mock.fixtures.length + 1}</button>${S.mock.fixtures.length ? `<button class="ghost danger" data-act="delmock" data-m="${S.mock.fixtures.length - 1}">Delete mock round ${S.mock.fixtures.length}</button>` : ''}</div>
    ${fixtureRows(LG.mock, done)}`) : ''}
  ${nx && !done ? suCard('su-replace', 'su-log', 'replace', 'Replace a player', '', vReplace()) : ''}
  <details id="su-roster" class="adv-roster" data-k="advroster"${ui.open.advroster ? ' open data-init="1"' : ''}><summary><b>Advanced: manual roster import (optional, without auction)</b></summary>${!setup ? '<p class="sub">The roster is fixed once the season starts.</p>' : AU.st ? '<p class="sub">This season\'s teams come from the auction. Manual roster import is off.</p>' : rosterBox(s, others)}</details>
  ${suCard('su-bot', 'su-entries', 'bot', 'Telegram bot', `<span class="pill ${s.botEnabled && !done ? 'ok' : ''}">${s.botEnabled && !done ? 'Running' : 'Stopped'}</span>`,
    !done ? `<p class="sub">Runs 4×/day (09:00, 13:00, 17:00, 21:00 IST) to post fixtures, 4-hour upcoming reminders, overdue scheduled game tags and scoreboard updates from Telegram. Stops automatically when the season completes.</p>
    <div class="row"><button type="button"${s.botEnabled ? ' class="ghost danger"' : ''} data-act="bottoggle">${s.botEnabled ? 'Stop bot' : 'Start bot'}</button></div>`
    : '<p class="sub">Bot status: Stopped (season completed).</p>')}
  ${setup && me.allSeasons ? suCard('su-danger', 'su-danger', 'danger', 'Danger zone', '', '<p class="sub">Deleting a season removes its teams, fixtures and results for good. Download the backup first.</p><div class="row"><button class="ghost danger" data-act="delseason">Delete this season</button></div>') : ''}
  </section>`;
}

// Lichess rapid ratings for Hot form (migration 013). Stored at the season start; after the start only players
// without a rating (replacements) get one, so the start ratings stay.
export function ratingsBox(s, done) {
  const ps = S.teams.flatMap(T => T.players), has = ps.filter(p => p.rating).length, miss = ps.filter(p => !p.rating);
  return `<p class="sub">The app reads each player's Lichess rapid rating and stores it. Player leaderboard → Hot form then lists the players who score more board points than their rating predicts. ${s.status === 'setup' ? 'Fetch the ratings just before you start the season. You can fetch again until the start.' : 'The season has started: a fetch fills only players without a rating, such as replacements.'}</p>
  <div class="stats"><span>${has} of ${ps.length} players have a rating</span></div>
  ${miss.length && has ? `<p class="note">No rating: ${miss.map(p => esc(p.name) + ' (' + esc(p.li) + ')').join(', ')}.</p>` : ''}
  ${done ? '' : `<div class="row"><button class="ghost" data-act="ratings"${s.status !== 'setup' && !miss.length ? ' disabled' : ''}>Fetch Lichess ratings</button></div>`}${ui.ratingMsg ? `<p class="notice info">${esc(ui.ratingMsg)}</p>` : ''}`;
}

// Roster import in 3 steps: paste, check, import (user request, 13 Dec 2026). Nothing is imported until the check passes.
export const ROSTER_HEAD = 'Team,Player,Lichess,Pot,Email,Role,Telegram,Chess.com';
export function rosterBox(s, others) {
  const st = ui.rc ? (ui.rc.error ? 2 : 3) : 1;
  const step = (n, t) => `<span class="${n < st || (n === 3 && ui.rcDone) ? 'ok' : n === st ? 'on' : ''}">${n} ${t}</span>`;
  return `<div class="steps" aria-label="Roster import steps">${step(1, 'Paste')}${step(2, 'Check')}${step(3, 'Import')}</div>
  <p class="sub">One player per line: <b>team, player, Lichess username, pot (A–D), email, role, Telegram username, Chess.com username</b>. The Telegram and Chess.com columns are optional. An empty Chess.com column keeps the ID already saved for that player; an ID that belongs to another player is refused. Role: <b>c</b> = captain, <b>vc</b> = vice-captain, <b>host</b> = host of this season (organizers only); combine them as <b>c host</b>. Leave role empty for a player. Every player needs an email to identify their player account. Separate columns with commas, or paste rows straight from Google Sheets or Excel.</p>
  <p class="sub">This season: ${s.nTeams ? `<b>${s.nTeams} teams × ${s.teamSize} players = ${s.nTeams * s.teamSize} players</b>` : `at least 4 teams of ${s.teamSize} players`}, each team ${s.teamSize / 2} A/B and ${s.teamSize / 2} C/D. Importing replaces this season's roster and fixtures.</p>
  <textarea id="csv" rows="10" placeholder="Rook Lift, Aarav, aarav10, A, aarav@example.com, c, @aarav, aarav_cc">${esc(ui.csv || '')}</textarea>
  <div class="row"><button data-act="rcheck">Check roster</button><button class="ghost" data-act="rtemplate">Download template</button>${others.length ? `<select id="copyfrom" aria-label="Season to copy from">${others.map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}</select><button class="ghost" data-act="copyroster">Copy roster from that season</button>` : ''}</div>
  <div id="rcheck">${rosterCheck(s)}</div>`;
}

export function rosterCheck(s) {
  const c = ui.rc;
  if (!c) return '';
  const sm = c.summary, orgs = new Set(hosts.filter(h => h.season_id == null).map(h => h.email));
  const arith = sm ? `<div class="math"><span>Season setting</span><span>${s.nTeams ? `${s.nTeams} teams × ${s.teamSize} players = <b>${s.nTeams * s.teamSize}</b>` : `${s.teamSize} players per team`}</span><span>Pasted roster</span><span class="${c.error ? 'no' : 'yes'}">${sm.teams} teams · ${sm.players} players</span></div>` : '';
  if (c.error) {
    const fixN = sm && s.nTeams && sm.teams !== s.nTeams && sm.teams >= 4 && sm.players === sm.teams * s.teamSize;
    const list = c.problems.slice(0, 15).map(x => `<li>${esc(x.replace(/ \((Unknown pot|Bad Lichess username) on line: .*\)$/, ''))}</li>`).join('') + (c.problems.length > 15 ? `<li>and ${c.problems.length - 15} more.</li>` : '');
    return `<div class="notice bad" role="alert"><b>${c.server ? 'The import was refused.' : 'The roster does not fit. Nothing was imported.'}</b>${arith}<ul>${list}</ul>
      <div class="row">${fixN ? `<button class="ghost" data-act="rsetn" data-n="${sm.teams}">Set this season to ${sm.teams} teams</button>` : ''}<span class="note">Fix the lines above in the box, then select Check roster again.</span></div></div>`;
  }
  if (ui.rcDone) return `<div class="notice ok" role="status"><b>Roster imported: ${sm.teams} teams, ${sm.players} players.</b> Next: check the captains below, then generate the fixtures.</div>`;
  const pill = r => [r.captain && 'C', r.vice && 'VC', r.host && 'Host', orgs.has(r.email) && 'Organizer'].filter(Boolean).map(x => `<span class="pill">${x}</span>`).join(' ') || '–';
  const n = k => c.rows.filter(r => r[k]).length, noCapt = [...new Set(c.rows.map(r => r.team))].filter(t => !c.rows.some(r => r.team === t && r.captain));
  return `<div class="notice ok" role="status"><b>The roster fits.</b>${arith}<p class="note">${n('captain')} captains · ${n('vice')} vice-captains · ${n('host')} hosts${c.rows.some(r => orgs.has(r.email)) ? ` · ${c.rows.filter(r => orgs.has(r.email)).length} organizers play` : ''}.${noCapt.length ? ` No captain yet: ${esc(noCapt.join(', '))} (you can pick one after the import).` : ''}</p>
    <div class="row"><button data-act="import">Import ${sm.players} players</button></div></div>
    <div class="scroll"><table class="rprev"><thead><tr><th>Line</th><th>Team</th><th>Player</th><th>Lichess</th><th>Pot</th><th>Role</th></tr></thead><tbody>${c.rows.map(r => `<tr><td>${r.line}</td><td>${esc(r.team)}</td><td>${esc(r.name)}<small>${esc(r.email)}</small></td><td>${esc(r.lichess)}</td><td>${r.pot}</td><td>${pill(r)}</td></tr>`).join('')}</tbody></table></div>`;
}

export async function copyRoster() {
  const from = $('#copyfrom').value, P = await store.loadSeason(from), mail = await store.contacts(from);
  ui.csv = ROSTER_HEAD + '\n' + P.teams.flatMap(T => T.players.filter(p => p.left == null).map(p => [T.name, p.name, p.li, p.pot, mail[p.id] || '', T.captainId === p.id ? 'c' : T.viceId === p.id ? 'vc' : '', '', p.cc || ''].join(', '))).join('\n');
  ui.rc = null; ui.rcDone = false;
  say('Roster copied into the box. Edit teams, pots and roles for the new season, then select Check roster.');
}

export function exportSeason() {
  const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), ...LG }, null, 2)], { type: 'application/json' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `spl-${S.season.slug}.json` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// Click actions of this module (one "if" per data-act).
export async function click(a, el, e) {
  if (a === 'rcheck' || a === 'import') {
    ui.csv = $('#csv').value; ui.rcDone = false;
    ui.rc = R.parseRoster(ui.csv, { teamSize: S.season.teamSize, nTeams: S.season.nTeams, requireEmail: true });
    if (a === 'rcheck' || ui.rc.error) { render(); showCheck(); return; }
    const c = ui.rc;
    if (ui.busy) return;
    ui.busy = true;
    (async () => {
      try { await store.importRoster(S.season.id, c.rows); ui.csv = ''; ui.rcDone = true; await reload(); say(`Roster imported: ${c.summary.teams} teams, ${c.summary.players} players.`); }
      catch (e) { ui.rc = { ...c, error: e.message || String(e), problems: [e.message || String(e)], server: true }; }
      ui.busy = false; render(); showCheck();
    })();
    return;
  }
  if (a === 'rsetn') return act(async () => { await store.updateSeason(S.season.id, { n_teams: +el.dataset.n }); ui.rc = null; }, `This season now has ${el.dataset.n} teams. Select Check roster again.`);
  if (a === 'rtemplate') {
    const ex = ['Rook Lift, Aarav, aarav10, A, aarav@example.com, c, @aarav, aarav_cc', 'Rook Lift, Neha, neha22, C, neha@example.com, vc, , ', 'Rook Lift, Ravi, ravi7, B, ravi@example.com, host, , '];
    const a2 = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([ROSTER_HEAD + '\n' + ex.join('\n') + '\n'], { type: 'text/csv' })), download: 'spl-roster-template.csv' });
    a2.click(); URL.revokeObjectURL(a2.href); return;
  }
  if (a === 'copyroster') return act(copyRoster);
  if (a === 'ratings') return act(async () => {
    const sid = S.season.id, ps = S.teams.flatMap(T => T.players).filter(p => S.season.status === 'setup' || !p.rating);
    const got = await fetchLichessRatings(ps.map(p => p.li));
    const n = Object.keys(got.ratings).length ? await store.setRatings(sid, got.ratings) : 0;
    ui.ratingMsg = `${n} ratings stored.${got.missing.length ? ` Not found or no rapid games on Lichess: ${got.missing.join(', ')}.` : ''}${got.prov.length ? ` Provisional (few rapid games): ${got.prov.join(', ')}.` : ''}`;
  }, 'Lichess ratings fetched.');
  if (a === 'start') {
    const cur = seasons.find(x => x.status === 'active');
    if (cur && !confirmTwice(el, `Completes ${cur.name} and starts this season.`)) return;
    return act(async () => { await store.startSeason(LG.season.id); ui.mock = false; ui.r = -1; },
      'The season is in progress. Its mock rounds are closed.' + (cur ? ` ${cur.name} is completed.` : ''));
  }
  if (a === 'bottoggle') return act(() => store.updateSeason(S.season.id, { bot_enabled: !S.season.botEnabled }), S.season.botEnabled ? 'Telegram bot stopped.' : 'Telegram bot started.');
  if (a === 'complete') {
    if (!confirmTwice(el, 'Do you want to complete the season?')) return;
    return act(() => store.updateSeason(S.season.id, { status: 'completed' }), 'The season is completed.');
  }
  if (a === 'export') { exportSeason(); return; }
  if (a === 'delseason') {
    if (!confirmTwice(el, 'Do you want to delete this season?')) return;
    return act(async () => { await store.deleteSeason(S.season.id); ui.slug = ''; location.hash = '#/'; }, 'Season deleted.');
  }
}

// Form submits of this module (one "if" per data-form).
export function submit(k, form, v, e) {
  if (k === 'reduceteams') return act(() => store.setTeamCount(LG.season.id, +v.n), `Planned teams: ${v.n}.`);
  if (k === 'cfg' && (shapeRefuse(form) || poPointsRefuse(form, S.season.leagueBoards, 'league') || poPointsRefuse(form, S.season.teamSize))) return;
  if (k === 'newseason' && shapeRefuse(form)) return;
  if (k === 'cfg') return act(() => store.updateSeason(S.season.id, { name: v.name.trim(), jokers: +v.jokers, cd_swaps: +v.cd_swaps, subs: +v.subs, late_penalty: +v.late_penalty, ...(v.board_min != null ? { board_min: +v.board_min } : {}), ...(v.time_control ? { time_control: v.time_control } : {}),
    ...(v.scoring_mode ? { scoring_mode: v.scoring_mode, ...(v.scoring_mode !== S.season.scoringMode ? { bonus_places: v.scoring_mode === 'match' ? R.MATCH_BONUS_PLACES : R.BOARD_BONUS_PLACES } : {}) } : {}),
    ...(v.team_size != null ? { n_teams: v.n_teams ? +v.n_teams : null, team_size: +v.team_size, league_boards: +v.league_boards, legs: +v.legs } : {}),
    ...(v.playoff_format ? poPatch(v) : {}), ...poPointsPatch(v, S.season.leagueBoards, 'league'), ...poPointsPatch(v, S.season.teamSize) }), 'Rules saved.');
  if (k === 'newseason') return act(async () => {
    const closeAt = v.entries_close_date ? istToIso(v.entries_close_date, v.entries_close_time || '23:59') : null;
    const mode = v.scoring_mode === 'board' ? 'board' : 'match';
    const s = await store.createSeason({ name: v.name.trim(), slug: v.slug.trim(), jokers: +v.jokers, cd_swaps: +v.cd_swaps, subs: +v.subs,
      scoring_mode: mode, bonus_places: mode === 'match' ? R.MATCH_BONUS_PLACES : R.BOARD_BONUS_PLACES,
      late_penalty: v.late_penalty != null && v.late_penalty !== '' ? +v.late_penalty : (mode === 'match' ? 1 : 2), board_min: +v.board_min,
      n_teams: +v.n_teams, team_size: +v.team_size, league_boards: +v.league_boards, legs: +v.legs, time_control: v.time_control || '10+5', board_points: R.defaultLeaguePoints(+v.league_boards),
      playoff_board_points: R.defaultPlayoffPoints(+v.team_size), ...(closeAt ? { entries_close_at: closeAt } : {}), ...poPatch(v) });
    // A season host is added after the season exists (organizers only, same store method as the Hosts screen).
    const hostEmail = (v.host_email || '').trim();
    let note = '';
    if (hostEmail) { try { await store.addHost(hostEmail, s.id); setHosts(await store.listHosts()); } catch (x) { note = ` The season host was not added: ${x.message}`; } }
    ui.newPo = null;
    ui.slug = s.slug; location.hash = `#/${s.slug}/setup`;
    say('Season created.' + (hostEmail && !note ? ' The season host is added.' : '') + (note || ' Open entries or add the roster next.'), !!note);
  });
}
