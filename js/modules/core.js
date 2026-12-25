// Module core (see .claude/MODULES.md). Split out of js/app.js on 2026-12-15 (issue #29).
import * as R from '../rules.js';
import { me, seasons, LG, S, setS } from './state.js';
import { render } from './ui-shell.js';

export const $ = s => document.querySelector(s);
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const VIEWS = { home: 'Home', more: 'More', fixtures: 'Fixtures', team: 'My team games', boards: 'Board coverage', table: 'League table', players: 'Player leaderboard', playoffs: 'Playoffs', mock: 'Mock rounds', rules: 'Rules', guide: 'Guide', seasons: 'Seasons', auction: 'Auction', setup: 'Setup' };
export const RES = [['', 'Result'], ['H', '1–0'], ['D', '½–½'], ['A', '0–1'], ['X', 'Both absent']];
export const RES_TXT = { H: '1–0', D: '½–½', A: '0–1', X: 'Both absent', Z: 'Discarded' };

export const ui = { view: 'fixtures', slug: '', t: 0, r: 0, pr: 0, mock: false, p: '', draft: {}, msg: '', err: false, open: {}, subb: '', subp: '', busy: false };

// ------------------------------------------------------------------ helpers

// Mock rounds are played while the season is upcoming. League rounds only while it is in progress.
export const active = () => !!S && (S.season.status === 'active' || (!!S.isMock && S.season.status === 'setup'));
export const ROUND_VIEWS = ['fixtures', 'team'];
export const hasMock = () => !!LG?.mock.fixtures.length;
// Picks the part of the season that the current screen shows.
export const pick = () => { setS(LG && ui.view === 'playoffs' ? LG.po : LG && ui.mock && hasMock() && ROUND_VIEWS.includes(ui.view) ? LG.mock : LG); };
export const rl = r => R.roundLabel(S, r);
export const anyFixtures = () => !!(LG && (LG.fixtures.length || hasMock()));
// Players and captains may change a round only while the season is played and the round is not closed.
// Hosts may change any round of any season.
export const editable = r => !!me && (me.isAdmin || (active() && R.roundStatus(S, r) !== 'done'));
export const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const fmtDate = d => { if (!d) return ''; const x = new Date(d + 'T00:00:00'); return `${DOW[x.getDay()]} ${x.getDate()} ${MON[x.getMonth()]}`; };
export const dayLabel = (r, day) => fmtDate(S.rounds[r]?.['day' + day]) || 'Day ' + day;
export const fmtSlot = (r, v) => { const p = R.parseSlot(v); return p ? `${dayLabel(r, p.day)} ${v.slice(-5)}` : ''; };
export const agreeText = (r, ag) => (ag.ok ? `Agreed start: ${dayLabel(r, ag.day)} at ${ag.at}.` : ag.t);
// "23:30 on Wed 10 Dec": the lineup deadline, which is also the time all lineups are revealed.
export const deadline = r => { const t = R.revealAt(S, r); return t ? `23:30 on ${fmtDate(t.toISOString().slice(0, 10))}` : '23:30 on the day before the round (date not set yet)'; };
export const roundDays = r => { const x = S.rounds[r]; return x?.day1 ? `${fmtDate(x.day1)}${x.day2 ? ' and ' + fmtDate(x.day2) : ''}` : ''; };
export const teamId = t => S.teams[t]?.id;
export const canCaptain = t => !!me && (me.isAdmin || me.captainOf.includes(teamId(t)));
export const myTeam = () => (me?.personId && S.pm[me.personId] ? S.pm[me.personId].t : null);
export const captainTeams = () => S.teams.map((_, i) => i).filter(canCaptain);
// Playing host (build step 4, user decision 13 Dec 2026; migration 012): a host on a team has no host rights in
// a match of his own team. There he is a player, or a captain if he is one. Other matches: full host rights.
export const playsIn = f => { const t = myTeam(); return t != null && (f.h === t || f.a === t); };
export const hostIn = f => !!me?.isAdmin && !playsIn(f);
export const captainIn = (t, f) => !!me && (hostIn(f) || me.captainOf.includes(teamId(t)));
export const editableIn = (r, f) => !!me && (hostIn(f) || (active() && R.roundStatus(S, r) !== 'done'));
// Result dropdown: hosts only (BT-2, 15 Dec 2026). Everyone else posts a Lichess link; see canPostLink() in results-standings.js.
export const canReport = (f, r, b) => hostIn(f) && editableIn(r, f);
// sr = false where visible text already says the colour (the Fixtures key), so screen readers do not read it twice.
export const dot = (w, sr = true) => `<i class="c ${w ? 'w' : 'k'}" title="${w ? 'White' : 'Black'}"${sr ? '' : ' aria-hidden="true"'}>${sr ? `<span class="vh">${w ? 'White' : 'Black'}</span>` : ''}</i>`;
export const emptySl = () => ({ h: ['', '', ''], a: ['', '', ''] });
export const nextOpen = t => { for (let r = 0; r < S.fixtures.length; r++) if (!S.lineups[t + '|' + r]) return r; return null; };
export const firstOpen = () => R.activeRound(S);
export const say = (m, err = false) => { ui.msg = m; ui.err = err; };
// Brings the roster check result into view after a render.
export const showCheck = () => { const b = $('#rcheck'); if (b && b.firstElementChild) b.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
export const REASON = { disqualified: 'disqualified', withdrew: 'withdrew' };
// "left from Round 3 (disqualified)" / "replacement from Round 3", for player lists.
export const dbLabel = d => (d < 0 ? R.roundLabel(LG.mock, d - R.MOCK_BASE) : d >= R.PLAYOFF_BASE ? R.roundLabel(LG.po, d - R.PLAYOFF_BASE) : R.roundLabel(LG, d));
export const leftNote = p => (p.left != null ? ` (left from ${dbLabel(p.left)}: ${REASON[p.reason] || 'left'})` : p.joined != null ? ` (replacement from ${dbLabel(p.joined)})` : '');

export const selOf = el => el.tagName.toLowerCase() + Object.entries(el.dataset).map(([k, v]) => `[data-${k}="${v}"]`).join('');
export const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
export const teamColorIdx = (key, allIds = null) => {
  if (typeof key === 'string' && key) {
    const ids = (allIds || (S?.teams || []).map(x => x.id)).filter(Boolean).slice().sort();
    const pos = ids.indexOf(key);
    if (pos >= 0) return pos % 12;
  }
  return (((Number(key) || 0) % 12) + 12) % 12;
};
export const teamDot = (t, right = false) => {
  if (t == null || (typeof t === 'number' && t < 0)) return '';
  const key = typeof t === 'number' ? (S?.teams?.[t]?.id ?? t) : t;
  return `<span class="tdot t${teamColorIdx(key)}${right ? ' r' : ''}" aria-hidden="true"></span>`;
};
export const rankBadge = n => (n >= 1 && n <= 3 ? `<span class="med m${n}">${n}</span>` : String(n));
