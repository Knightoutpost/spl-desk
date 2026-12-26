// Module results-standings (see .claude/MODULES.md). Split out of js/app.js on 2026-12-15 (issue #29).
import * as R from '../rules.js';
import { store, me, LG, S, hosts } from './state.js';
import { $, esc, rl, fmtDate, fmtSlot, deadline, teamId, hostIn, say, editableIn, RES_TXT, teamDot, rankBadge } from './core.js';
import { act, pill, render, confirmTwice } from './ui-shell.js';
import { potPill } from './entries-seeding.js';
import { statusNote, noFixtures } from './fixtures-rounds.js';

// Forfeit. League: automatic at 13:00 IST on playing day 1 for a missing lineup; a host can undo it (user rule, 13 Dec 2026).
// Playoffs: a host confirms it (decision of 11 Dec 2026).
export const ffName = (f, side) => (side === 'both' ? `${S.teams[f.h].name} and ${S.teams[f.a].name}` : S.teams[side === 'h' ? f.h : f.a].name);
export const ffAtText = r => { const d = S.rounds[r]?.day1; return d ? `13:00 IST on ${fmtDate(d)}` : '13:00 IST on playing day 1'; };
export function forfeitBlock(r, i, f) {
  if (S.isMock) return '';
  const all = R.fmt(S.season.bp.reduce((x, y) => x + y, 0)), ff = R.forfeit(S, r, i);
  const win = side => (side === 'both' ? 'Both teams score 0.' : `${esc(S.teams[side === 'h' ? f.a : f.h].name)} wins every board (${all} board points); ${esc(ffName(f, side))} scores 0.`);
  if (!S.isPlayoff) {
    if (f.ff === 'none') return `<p class="notice info">A host cancelled the automatic forfeit of this match.${hostIn(f) && R.autoForfeit(S, r, i) ? ` <button class="ghost sm" data-act="forfeit" data-id="${f.id}" data-side="">Restore the forfeit</button>` : ''}</p>`;
    if (ff) return `<p class="notice bad">Forfeit: ${esc(ffName(f, ff))} had no lineup at ${esc(ffAtText(r))}. ${win(ff)}${hostIn(f) ? ` <button class="ghost sm" data-act="forfeit" data-id="${f.id}" data-side="none">Undo forfeit</button>` : ''}</p>`;
    if (!R.revealed(S, r)) return '';
    const miss = [f.h, f.a].filter(t => !S.submitted.has(t + '|' + r));
    return miss.length ? `<p class="notice warn">${esc(miss.map(t => S.teams[t].name).join(' and '))} ${miss.length > 1 ? 'have' : 'has'} no lineup yet. A lineup sent now is late. With no lineup at ${esc(ffAtText(r))}, the match is a forfeit.</p>` : '';
  }
  if (f.ff) return `<p class="notice bad">Forfeit confirmed by a host: ${esc(ffName(f, f.ff))} ${f.ff === 'both' ? 'both lose' : 'loses'}${f.ff === 'both' ? '' : `; ${esc(S.teams[f.ff === 'h' ? f.a : f.h].name)} wins every board`}.${hostIn(f) ? ` <button class="ghost sm" data-act="forfeit" data-id="${f.id}" data-side="">Undo forfeit</button>` : ''}</p>`;
  const due = R.forfeitDue(S, r, i);
  if (!due) return '';
  return hostIn(f)
    ? `<p class="notice warn">${esc(ffName(f, due))} ${due === 'both' ? 'have' : 'has'} no lineup after the deadline. <button class="ghost sm danger" data-act="forfeit" data-id="${f.id}" data-side="${due}">Confirm forfeit: ${esc(ffName(f, due))}</button></p>`
    : `<p class="notice warn">${esc(ffName(f, due))} ${due === 'both' ? 'have' : 'has'} no lineup after the deadline. A host decides whether the match is forfeited.</p>`;
}

// Result entry (BT-2, user decision 15 Dec 2026). A host picks the result in a dropdown (hosts keep a path without a link).
// Anyone else posts the Lichess game link: the server reads the game on Lichess and saves the result only if it matches the board.
export const checkedMark = (r, i, b) => ((S.checked?.[r + '|' + i] || [])[b] ? ' <span class="pill ok" title="The server read this game on Lichess">✓ checked on Lichess</span>' : '');
export function disruptedMark(r, i, b) {
  const t = (S.disrupted?.[r + '|' + i] || [])[b];
  return t != null ? ` <span class="pill warn dis-tag" title="Marked as a disrupted game by a host">disrupted (${esc(S.teams[t]?.name || '')})</span>` : '';
}
// Host disruption controls (RS-1/RS-2, 17 Dec 2026): shown below a board or tiebreak row for a non-playing host.
export function disruptionControls(kind, r, i, idx, f, curRes, disTeam) {
  const isTb = kind === 'tiebreak', chkAct = isTb ? 'tbdis' : 'dis', teamAct = isTb ? 'tbdisteam' : 'disteam';
  const attr = `data-r="${r}" data-i="${i}" data-${isTb ? 'g' : 'b'}="${idx}"`;
  const label = isTb ? `tiebreak ${idx + 1}` : `board ${idx + 1}`;
  const base = LG || S;
  const opt = t => {
    const n = R.disruptionCount(base, t);
    const over = n >= R.DISRUPTION_LIMIT && disTeam !== t ? ' — limit reached' : '';
    return `<option value="${t}"${disTeam === t ? ' selected' : ''}>Claimed by ${esc(S.teams[t].name)} (${n}/${R.DISRUPTION_LIMIT}${over})</option>`;
  };
  return `<div class="dis" data-disbox="${kind}|${r}|${i}|${idx}"${curRes ? '' : ' hidden'}><label class="fld chk dis-chk"><input type="checkbox" data-act="${chkAct}" ${attr}${disTeam != null ? ' checked' : ''}> Disrupted game</label><select data-act="${teamAct}" ${attr} aria-label="Team claiming disruption on ${label}"${disTeam == null ? ' hidden' : ''}><option value="" disabled hidden${disTeam == null ? ' selected' : ''}>Claimed by…</option>${[f.h, f.a].map(opt).join('')}</select></div>`;
}
// Can this person post a game link for a match? Any signed-in player of the league, while results are open. Hosts of the match use the dropdown.
export const canPostLink = (f, r) => !!me?.personId && !hostIn(f) && editableIn(r, f) && R.resultsOpen(S, r);
export function linkNote() {
  return `Play a ${esc(S.season.timeControl)} game on Lichess. Paste the game link when the game is finished. The result is read from the Lichess game. If the game does not match the board, the app says why.`;
}
// Link form for one board (My team) or, without a board, a board picker (Fixtures).
export function linkForm(r, i, f, b) {
  const key = `data-form="result" data-r="${r}" data-i="${i}"`, url = `<input name="url" type="url" required placeholder="https://lichess.org/… (game link)" aria-label="Lichess game link">`;
  if (b != null) return `<form class="row" ${key} data-b="${b}">${url}<button>Check and save</button></form>`;
  const Lh = S.lineups[f.h + '|' + r], La = S.lineups[f.a + '|' + r];
  if (!Lh || !La) return '';
  const opts = S.season.bp.map((_, k) => (Lh.b[k] && La.b[k] ? `<option value="${k}">Board ${k + 1}: ${esc(S.pm[Lh.b[k]]?.name)} v ${esc(S.pm[La.b[k]]?.name)}</option>` : '')).join('');
  return opts ? `<details class="slots"><summary>Post a result with a Lichess link</summary><p class="note">${linkNote()}</p><form class="row" ${key}><select name="board" aria-label="Board">${opts}</select>${url}<button>Check and save</button></form></details>` : '';
}

// My team games (build step 5, user decision 13 Dec 2026). Replaces My games and Captain.
// One team: the previous and the selected round side by side, both lineups with every player's time windows and the
// agreed time (the opponent side follows the lineup visibility rule); your own game (windows, result);
// captain tools (lineup, substitution, everyone's windows) for the captain, the vice-captain and hosts with rights in the match.
export const lsWin = (r, x) => x.filter(Boolean).map(v => fmtSlot(r, v)).join(', ');
// "Last saved by Neha (VC) at 21:14 on Sat 20 Dec." (mockup 4, migration 013). Empty when unknown.
export function savedLine(t, r) {
  const k = t + '|' + r, w = S.savedBy?.[k], at = S.sentAt?.[k];
  if (!w || !at) return '';
  const d = new Date(at), when = `${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' })} IST on ${fmtDate(d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }))}`;
  const who = w.name ? esc(w.name) + (w.role && w.role !== 'host' ? ` (${w.role})` : w.role === 'host' ? ' (host)' : '') : 'a host';
  return `Last saved by ${who} at ${when}. `;
}

export function vTable() {
  if (!S.teams.length) return noFixtures();
  const rows = R.standings(S), N = S.teams.length, edit = !!me?.isAdmin;
  const claims = R.disruptionClaims(LG || S);
  const claimLabel = c => (c.kind === 'league' ? `R${c.r + 1} B${c.b + 1}` : c.kind === 'playoff' ? `PO${c.r + 1} B${c.b + 1}` : `PO${c.r + 1} TB${c.g + 1}`);
  const disList = claims.length
    ? `<h3>Disruption claims</h3><p class="sub">Each team has at most ${R.DISRUPTION_LIMIT} disruption claims in the tournament (league and playoffs). Settled manually by hosts in Telegram.</p><ul>${S.teams.map((T, t) => {
        const mine = claims.filter(c => c.t === t);
        if (!mine.length) return '';
        return `<li>${esc(T.name)}: ${mine.length} of ${R.DISRUPTION_LIMIT} used${mine.length > R.DISRUPTION_LIMIT ? ' <small class="bad">over limit</small>' : ''} <small>(${mine.map(claimLabel).join(', ')})</small></li>`;
      }).filter(Boolean).join('')}</ul>`
    : '';
  const po = S.season.poFormat !== 'none' ? S.season.poTeams : 0;
  const scoreDesc = S.season.scoringMode === 'match'
    ? 'Team points = match points (4 win, 2 draw, 0 loss) + team-battle bonus − late-lineup penalties. Tiebreaks: board points, then head-to-head board points, then matches won.'
    : 'Team points = board points + team-battle bonus − late-lineup penalties. Tiebreaks: head-to-head board points, then matches won.';
  return `<section class="band">${statusNote()}<h2>${esc(S.season.name)}</h2><p class="sub">${scoreDesc}</p>
  <div class="scroll"><table class="lt"><thead><tr><th>#</th><th>Team</th><th>P</th><th>W</th><th>D</th><th>L</th><th>Board pts</th><th>Bonus</th><th>Late</th><th>Pts</th></tr></thead><tbody>${rows.map((x, k) => {
    const cls = [k < po && 'q', po > 0 && k === po - 1 && 'q-cut'].filter(Boolean).join(' ');
    return `<tr${cls ? ` class="${cls}"` : ''}><td>${rankBadge(k + 1)}</td><td>${teamDot(x.i)}${esc(x.name)}${x.tie ? ' <span class="pill bad">tiebreak match</span>' : ''}</td><td>${x.P}</td><td>${x.W}</td><td>${x.D}</td><td>${x.L}</td><td>${R.fmt(x.BP)}</td><td>${x.bonus}</td><td>${x.pen ? '−' + R.fmt(x.pen) : ''}</td><td><b>${R.fmt(x.Pts)}</b></td></tr>`;
  }).join('')}</tbody></table></div>
  ${S.late.size ? `<h3>Late lineups</h3><p class="sub">Each late lineup costs ${R.fmt(S.season.latePenalty)} team point${S.season.latePenalty === 1 ? '' : 's'}.${edit ? ' A host can waive a penalty for a genuine reason.' : ''}</p><ul>${[...S.late].map(k => { const [t, r] = k.split('|').map(Number), f = S.fixtures[r][R.fixIdx(S, t, r)];
    return `<li>${esc(S.teams[t].name)}, ${rl(r)}${hostIn(f) ? ` <button class="ghost sm" data-act="waive" data-f="${f.id}" data-t="${t}">Waive penalty</button>` : ''}</li>`; }).join('')}</ul>` : ''}${disList}
  <p class="note">${S.season.poFormat === 'none' ? 'This season has no playoffs.' : `The top ${S.season.poTeams} (shaded) qualify for the playoffs.`}</p><div class="row"><button data-act="copy" class="ghost">Copy table for WhatsApp</button></div>
  <h3>Team battle bonus</h3><p class="sub">Bonus points by place: ${S.season.bonusPlaces.map((p, k) => `${k + 1}: ${p}`).join(' · ')}.</p>
  <div class="scroll"><table><thead><tr><th>Team</th><th>Battle 1</th><th>Battle 2</th></tr></thead><tbody>${S.teams.map((t, i) => `<tr><td>${esc(t.name)}</td>${[0, 1].map(j => {
    const cur = (S.bonus[i] || [])[j] || '';
    return `<td>${edit ? `<select data-act="bonus" data-t="${i}" data-j="${j}" aria-label="Battle ${j + 1} place"><option value="">–</option>${[...Array(N).keys()].map(k => k + 1).map(pl => `<option value="${pl}"${String(cur) === String(pl) ? ' selected' : ''}>Place ${pl} (+${R.bonusPts(S, pl)})</option>`).join('')}</select>` : cur ? `Place ${cur} (+${R.bonusPts(S, +cur)})` : '–'}</td>`;
  }).join('')}</tr>`).join('')}</tbody></table></div></section>`;
}

// Player leaderboard: board points per player in league games (user request, 13 Dec 2026).
export function vPlayers() {
  if (!S.teams.length) return noFixtures();
  const rows = R.playerBoard(S), mine = me?.personId, open = R.hotFormOpen(S), hot = open ? R.hotForm(S) : [], hotIds = new Set(hot.map(x => x.id)), rated = S.teams.some(T => T.players.some(p => p.rating));
  return `<section class="band">${statusNote()}<h2>${esc(S.season.name)}</h2>${hotBox(hot, rated, mine, open)}<p class="sub">Board points each player scored in league games: the board's points for a win, half for a draw. Forfeits and games nobody played do not count. Order: board points, then score %, then wins.</p>
  ${rows.length ? `<div class="scroll"><table class="lt"><thead><tr><th>#</th><th>Player</th><th>Team</th><th>G</th><th>W</th><th>D</th><th>L</th><th>Score %</th><th>Board pts</th></tr></thead><tbody>${rows.map((x, k) => `<tr${x.id === mine ? ' class="q"' : ''}><td>${rankBadge(k + 1)}</td><td>${esc(x.name)} ${potPill(x.pot)}${hotIds.has(x.id) ? ' <span class="pill hot">Hot</span>' : ''}</td><td>${esc(x.team)}</td><td>${x.G}</td><td>${x.W}</td><td>${x.D}</td><td>${x.L}</td><td>${Math.round(x.pct * 100)}%</td><td><b>${R.fmt(x.BP)}</b></td></tr>`).join('')}</tbody></table></div>` : '<p class="note">No league games with a result yet.</p>'}</section>`;
}

// Hot form (user decision, 13 Dec 2026): players above the board points their Lichess rating predicts. No marker below.
export function hotBox(hot, rated, mine, open = true) {
  if (!rated) return '';
  // Hidden until round 3 (RS-6, 15 Dec 2026). The note states the rule, so every captain knows when it appears.
  if (!open) return `<h3>Hot form</h3><p class="note">Hot form shows from round ${R.HOT_FORM_FROM_ROUND}, after rounds 1 and 2 are closed. After one or two games it says little.</p><h3>All players</h3>`;
  return `<div class="card hotbox"><h3>Hot form <span class="pill hot">Top ${hot.length || 10}</span></h3><p class="sub">Players who score more board points than their Lichess rapid rating predicts (rating stored at the season start). Expected = board points × the Elo expected score against each opponent.</p>
  ${hot.length ? `<div class="scroll"><table class="lt hotf"><thead><tr><th>#</th><th>Player</th><th>Team</th><th>Rating</th><th>Opp. avg</th><th>G</th><th>Board pts</th><th>Expected</th><th>Above</th></tr></thead><tbody>${hot.map((x, k) => `<tr${x.id === mine ? ' class="q"' : ''}><td>${rankBadge(k + 1)}</td><td>${esc(x.name)} ${potPill(x.pot)}</td><td>${esc(x.team)}</td><td>${x.rating}</td><td>${x.oppAvg}</td><td>${x.G}</td><td>${R.fmt(x.BP)}</td><td>${R.fmt(Math.round(x.xBP * 100) / 100)}</td><td><b class="hot-plus">+${R.fmt(Math.round(x.plus * 100) / 100)}</b></td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Nobody is above the rating yet.</p>'}</div>
  <h3>All players</h3>`;
}

// ------------------------------------------------------------------ playoffs

// Click actions of this module (one "if" per data-act).
export async function click(a, el, e) {
  if (a === 'forfeit') {
    const side = el.dataset.side;
    if (side && side !== 'none' && !confirmTwice(el, 'Do you want to confirm the forfeit?')) return;
    if (side === 'none' && !confirmTwice(el, 'The match is scored from its results.')) return;
    return act(() => store.updateFixture(el.dataset.id, { forfeit: side || null }), side === 'none' ? 'Forfeit undone. The match is scored from its results.' : side ? 'Forfeit confirmed.' : 'Forfeit restored.');
  }
  if (a === 'waive') return act(() => store.setLate(el.dataset.f, teamId(+el.dataset.t), false), 'Late penalty waived.');
}

// Form submits of this module (one "if" per data-form).
export async function submit(k, form, v, e) {
  if (k !== 'result') return;
  const r = +form.dataset.r, i = +form.dataset.i, f = S.fixtures[r][i], b = form.dataset.b != null ? +form.dataset.b : +v.board, url = (v.url || '').trim();
  if (!R.lichessGameId(url)) return (say('Paste the Lichess game link, for example https://lichess.org/abcd1234.', true), render());
  let out = null;
  await act(async () => { out = await store.reportCheckedResult(f.id, b, url); }, '');
  if (!out) return;
  const hp = S.pm[S.lineups[f.h + '|' + r]?.b[b]]?.name || 'Home', ap = S.pm[S.lineups[f.a + '|' + r]?.b[b]]?.name || 'Away';
  say(`Saved from the Lichess game: ${hp} ${RES_TXT[out.outcome]} ${ap}.`);
  render();
}
