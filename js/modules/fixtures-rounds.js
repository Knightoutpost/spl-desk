// Module fixtures-rounds (see .claude/MODULES.md). Split out of js/app.js on 2026-12-15 (issue #29).
import * as R from '../rules.js';
import { store, me, LG, S } from './state.js';
import { $, esc, RES, RES_TXT, ui, active, hasMock, rl, anyFixtures, fmtDate, dayLabel, fmtSlot, agreeText, deadline, roundDays, teamId, myTeam, canReport, dot, emptySl, say, teamDot } from './core.js';
import { act, header, href, until, render, confirmTwice } from './ui-shell.js';
import { potPill } from './entries-seeding.js';
import { forfeitBlock, checkedMark, disruptedMark, disruptionControls, canPostLink, linkForm } from './results-standings.js';

export const RS_TXT = { done: 'completed', active: 'in progress', upcoming: 'upcoming' };
// Mock round chips (M1, M2) come first, then league rounds (R1 ...).
export const chip = (P, r) => { const st = R.roundStatus(P, r), on = r === ui.r && !!P.isMock === ui.mock;
  return `<button data-act="round" data-r="${r}"${P.isMock ? ' data-m="1"' : ''} class="rs-${st}${on ? ' on' : ''}${P.isMock ? ' mock' : ''}" title="${R.roundLabel(P, r)}: ${RS_TXT[st]}" aria-pressed="${on}">${R.roundShort(P, r)}</button>`; };
export const roundChips = () => `<div class="chips scroll">${LG.mock.fixtures.map((_, r) => chip(LG.mock, r)).join('')}${LG.fixtures.map((_, r) => chip(LG, r)).join('')}</div>
  <p class="legend"><span class="rs-done">Completed</span><span class="rs-active">In progress</span><span class="rs-upcoming">Upcoming</span><span class="sel">Selected</span></p>`;
export const teamSel = list => `<label class="fld">Team<select data-act="team">${(list || S.teams.map((_, i) => i)).map(i => `<option value="${i}"${i === ui.t ? ' selected' : ''}>${esc(S.teams[i].name)}</option>`).join('')}</select></label>`;
export const statusNote = () => S.season.status === 'completed'
  ? `<p class="notice info">${esc(S.season.name)} is completed. This is the kept record: only a host can change it.</p>`
  : S.season.status === 'setup' ? `<p class="notice info">${esc(S.season.name)} is upcoming.${hasMock() ? ' Mock rounds are open for practice: see M1, M2 above the rounds.' : ''} The host adds the roster and fixtures on More → Setup, then starts the season.</p>` : '';
export const roundNote = r => (R.roundStatus(S, r) === 'done' && active()
  ? `<p class="notice info">${rl(r)} is completed. Only a host can change its lineups and results.</p>` : '')
  + (S.isMock ? `<p class="notice info mock">${rl(r)} is a practice round. Taking part is optional for teams and players. A team may field 1 to ${R.leagueBoards(S)} players from any pots. With an odd number of teams one team rests in a mock round. Mock results show on Fixtures → Mock rounds and never count in the league table.</p>` : '');
// "Rests: Team X" for a round in which a team has no match (an odd number of teams).
export const restsNote = (P, r) => { const x = R.resting(P, r); return x.length ? `<p class="note">Rests: ${x.map(t => esc(P.teams[t].name)).join(', ')}. A rest scores nothing: no match points, no board points.</p>` : ''; };
export const penaltyText = () => (S.isMock ? 'A late mock lineup has no penalty.' : `A late lineup costs ${R.fmt(S.season.latePenalty)} team point${S.season.latePenalty === 1 ? '' : 's'}.`);

export function noFixtures() {
  if (S !== LG) return `<section class="band"><h2>${esc(LG.season.name)}</h2>${statusNote()}<p class="sub">No fixtures yet.</p>${roundChips()}</section>`; return `<section class="band"><h2>${esc(S.season.name)}</h2>${statusNote()}<p class="sub">No fixtures yet.</p></section>`; }

export function vFixtures() {
  if (!anyFixtures()) return noFixtures();
  if (!S.fixtures.length) return `<section class="band">${statusNote()}<p class="sub">No league fixtures yet.</p>${roundChips()}</section>`;
  const r = ui.r, d = roundDays(r), st = R.roundStatus(S, r);
  const allIn = S.fixtures[r].every((_, i) => R.matchScore(S, r, i).done);
  const close = me?.isAdmin && active() && st === 'active'
    ? `<div class="row"><button class="ghost" data-act="closeround" data-r="${r}">Close ${rl(r)}</button></div><p class="note">${allIn ? 'All results are in.' : 'Some results are missing. When you close the round, each board without a result is discarded: 0 points for both players. Enter any exception first.'} Closing locks the round for captains and players.</p>`
    : me?.isAdmin && active() && st === 'done' ? `<div class="row"><button class="ghost" data-act="openround" data-r="${r}">Reopen ${rl(r)}</button></div>` : '';
  const mt = myTeam(), hidden = mt != null && R.revealed(S, r) && st !== 'done' && !S.submitted.has(mt + '|' + r)
    ? `<p class="notice bad">${esc(S.teams[mt].name)} has not sent its ${rl(r)} lineup. ${me?.isAdmin ? 'The opponent\'s lineup in your own match stays hidden until it does; as a host you see the other matches.' : 'Other lineups of this round stay hidden until it does.'} ${penaltyText()}</p>` : '';
  return `<section class="band">${statusNote()}${hidden}<h2>${rl(r)}${d ? ` · ${esc(d)}` : ''}</h2><p class="sub">Games start before 23:00 on match day. Board points for a win: ${S.season.bp.join(', ')}; half for a draw. ${dot(1, false)} White ${dot(0, false)} Black.</p>${roundChips()}${roundNote(r)}${close}${restsNote(S, r)}<div class="grid">${S.fixtures[r].map((f, i) => matchCard(r, i, f)).join('')}</div></section>`;
}

export function matchCard(r, i, f) {
  const Lh = S.lineups[f.h + '|' + r], La = S.lineups[f.a + '|' + r], H = S.teams[f.h], A = S.teams[f.a], s = R.matchScore(S, r, i);
  let body;
  const lateTxt = t => (S.late.has(t + '|' + r) ? ' (late)' : '');
  const st = t => (S.submitted.has(t + '|' + r) ? 'submitted' + lateTxt(t) : 'pending');
  if (!(Lh && La)) body = `<p class="notice info">Lineups: ${esc(H.name)} ${st(f.h)}, ${esc(A.name)} ${st(f.a)}. ${!R.revealed(S, r) ? `Lineups of ${rl(r)} are shown at ${esc(deadline(r))}.` : S.submitted.has(f.h + '|' + r) && S.submitted.has(f.a + '|' + r) ? 'Hidden until your team sends its own lineup.' : 'Shown when both lineups of this match are in.'}</p>`;
  else {
    const res = S.results[r + '|' + i] || [], urls = S.urls[r + '|' + i] || [];
    body = S.season.bp.map((pt, b) => {
      const hp = S.pm[Lh.b[b]], ap = S.pm[La.b[b]], hw = R.homeWhite(f, b, S.season.bp);
      if (!hp || !ap) return `<div class="bd"><span class="bn">B${b + 1}<small>${pt}</small></span><span class="pl">${esc(hp?.name || '–')}</span><span class="rs">No game</span><span class="pl r">${esc(ap?.name || '–')}</span></div>`;
      const cell = canReport(f, r, b)
        ? `<select data-act="res" data-r="${r}" data-i="${i}" data-b="${b}" aria-label="Board ${b + 1} result">${RES.map(([v, l]) => `<option value="${v}"${(res[b] || '') === v ? ' selected' : ''}>${l}</option>`).join('')}</select>`
        : `<span class="rs">${res[b] ? RES_TXT[res[b]] : R.roundClosed(S, r) ? RES_TXT.Z : '–'}</span>`;
      const tgParts = [(S.sources[r + '|' + i] || [])[b] === 'telegram' ? '<span class="pill info">from Telegram</span>' : '', checkedMark(r, i, b), disruptedMark(r, i, b)].filter(Boolean);
      const tg = tgParts.length ? `<div class="tg-row">${tgParts.join('')}</div>` : '';
      const dis = canReport(f, r, b) && !S.isMock ? disruptionControls('board', r, i, b, f, res[b] || '', (S.disrupted?.[r + '|' + i] || [])[b] ?? null) : '';
      return `<div class="bd"><span class="bn">B${b + 1}<small>${pt}</small></span><span class="pl">${dot(hw)}${esc(hp?.name)} ${potPill(hp?.pot)}</span>${cell}<span class="pl r">${potPill(ap?.pot)} ${esc(ap?.name)}${dot(!hw)}</span>${tg}${R.safeGameUrl(urls[b]) ? `<a class="gl" href="${esc(R.safeGameUrl(urls[b]))}" target="_blank" rel="noopener">Game ${b + 1} on Lichess</a>` : ''}${dis}</div>`;
    }).join('') + (canPostLink(f, r) ? linkForm(r, i, f) : '') + slotsBlock(r, i, Lh, La);
  }
  return `<article class="card"><header><b>${teamDot(f.h)}${esc(H.name)}${lateTxt(f.h) ? ' <span class="pill bad">late</span>' : ''}</b><span class="sc${s.done ? ' done' : ''}">${R.fmt(s.h)} – ${R.fmt(s.a)}</span><b class="r">${lateTxt(f.a) ? '<span class="pill bad">late</span> ' : ''}${esc(A.name)}${teamDot(f.a, true)}</b></header>${forfeitBlock(r, i, f)}${body}</article>`;
}

export function slotsBlock(r, i, Lh, La) {
  if (!me) return `<p class="note">Sign in to see time slots.</p>`;
  const key = r + '|' + i;
  return `<details class="slots" data-k="${key}"${ui.open[key] ? ' open' : ''}><summary>Time slots and agreed times</summary>${S.season.bp.map((_, b) => {
    if (!Lh.b[b] || !La.b[b]) return '';
    const sl = S.slots[key + '|' + b] || emptySl(), ag = R.agree(sl), ls = x => x.filter(Boolean).map(v => fmtSlot(r, v)).join(', ') || 'no slots yet';
    return `<div class="sl"><b>Board ${b + 1}</b><p class="note">${esc(S.pm[Lh.b[b]]?.name)}: ${esc(ls(sl.h))} · ${esc(S.pm[La.b[b]]?.name)}: ${esc(ls(sl.a))}</p><p class="${ag.ok ? 'ok' : 'bad'}">${esc(agreeText(r, ag))}</p></div>`;
  }).join('')}</details>`;
}

export function slotRow(r, i, b, t, side, pid, oppPid, canEdit) {
  const sl = S.slots[r + '|' + i + '|' + b] || emptySl(), os = side === 'h' ? 'a' : 'h', ag = R.agree(sl);
  const d = `data-r="${r}" data-i="${i}" data-b="${b}" data-t="${t}"`;
  const inputs = canEdit
    ? `<div class="tm">${sl[side].map((v, j) => { const p = R.parseSlot(v);
        return `<div class="slot"><select data-act="slot" ${d} data-j="${j}" data-k="day" aria-label="${esc(S.pm[pid]?.name)} slot ${j + 1} day">${[1, 2].map(n => `<option value="${n}"${(p?.day || 1) === n ? ' selected' : ''}>${esc(dayLabel(r, n))}</option>`).join('')}</select><input type="time" value="${p ? v.slice(-5) : ''}" max="22:59" data-act="slot" ${d} data-j="${j}" data-k="time" aria-label="${esc(S.pm[pid]?.name)} slot ${j + 1} time"></div>`; }).join('')}</div>`
    : `<p class="note">${esc(sl[side].filter(Boolean).map(v => fmtSlot(r, v)).join(', ') || 'No slots yet')}</p>`;
  return `<div class="sl"><b>Board ${b + 1}: ${esc(S.pm[pid]?.name)}</b>${inputs}${oppPid ? `<p class="note">Opponent ${esc(S.pm[oppPid]?.name)}: ${esc(sl[os].filter(Boolean).map(v => fmtSlot(r, v)).join(', ') || 'no slots yet')}</p><p class="${ag.ok ? 'ok' : 'bad'}">${esc(agreeText(r, ag))}</p>` : '<p class="note">The opponent and the agreed time appear after the lineup deadline (23:30), once both lineups are in.</p>'}</div>`;
}

// ------------------------------------------------------------------ navigation, Home, More (build step 6, 13 Dec 2026)

// Mock round results and a mock table. Built from mock rounds only: the league table never uses them.
export function vMock() {
  const M = LG.mock;
  if (!M.fixtures.length) return `<section class="band"><p class="sub">${esc(LG.season.name)} has no mock rounds.</p></section>`;
  const rows = R.standings(M, true).sort((x, y) => (!!(y.P || y.live) - !!(x.P || x.live))), bp = M.season.bp;
  const res = (r, i) => M.fixtures[r][i];
  return `<section class="band">${statusNote()}<h2>${esc(LG.season.name)}</h2><p class="sub">Practice rounds before the league. Taking part is optional. These scores and positions never count in the league table.</p>
  <h3>Mock table</h3><p class="sub">Same scoring as the league: team points = board points (${bp.join(', ')} for a win, half for a draw). Board points of matches still in play count at once. A team that has not played a mock game is listed last.</p>
  <div class="scroll"><table class="lt"><thead><tr><th>#</th><th>Team</th><th>P</th><th>W</th><th>D</th><th>L</th><th>Board pts</th><th>Pts</th></tr></thead><tbody>${rows.map((x, k) => `<tr><td>${x.P || x.live ? k + 1 : '–'}</td><td>${esc(x.name)}</td><td>${x.P}</td><td>${x.W}</td><td>${x.D}</td><td>${x.L}</td><td>${R.fmt(x.BP)}</td><td><b>${R.fmt(x.Pts)}</b></td></tr>`).join('')}</tbody></table></div>
  ${M.fixtures.map((m, r) => `<h3>${R.roundLabel(M, r)}${M.rounds[r]?.day1 ? ` · ${esc(fmtDate(M.rounds[r].day1))}${M.rounds[r].day2 ? ' and ' + esc(fmtDate(M.rounds[r].day2)) : ''}` : ''} <small>${RS_TXT[R.roundStatus(M, r)]}</small></h3>
  <div class="scroll"><table><thead><tr><th>Match</th><th>Score</th><th>Status</th></tr></thead><tbody>${m.map((f, i) => {
    const sc = R.matchScore(M, r, i), inH = M.submitted.has(f.h + '|' + r), inA = M.submitted.has(f.a + '|' + r);
    const st = !inH && !inA ? 'Neither team took part' : !inH || !inA ? `${esc(M.teams[inH ? f.a : f.h].name)} did not take part` : sc.done ? 'Finished' : 'In play';
    return `<tr><td>${esc(M.teams[f.h].name)} v ${esc(M.teams[f.a].name)}</td><td>${inH && inA ? `${R.fmt(sc.h)} – ${R.fmt(sc.a)}` : '–'}</td><td>${st}</td></tr>`; }).join('')}</tbody></table></div>`).join('')}
  <div class="row"><button data-act="copymock" class="ghost">Copy mock table for WhatsApp</button></div></section>`;
}

// Playing days and colour codes of each round of one part (league or mock). data-r is the database round number.
export function fixtureRows(P, done) {
  return P.fixtures.map((m, r) => { const st = R.roundStatus(P, r), dr = R.dbRound(P, r);
    return `<div class="fxr rs-${st}-row"><b>${R.roundLabel(P, r)} · ${RS_TXT[st]}</b>${[1, 2].map(n => `<label class="fxm day">Day ${n}<input type="date" value="${esc(P.rounds[r]?.['day' + n] || '')}" data-act="rday" data-r="${dr}" data-n="${n}" aria-label="${R.roundLabel(P, r)} day ${n}"${done ? ' disabled' : ''}></label>`).join('')}${R.resting(P, r).length ? `<span class="fxm">Rests: ${R.resting(P, r).map(t => esc(P.teams[t].name)).join(', ')}</span>` : ''}${m.map(f => `<label class="fxm">${esc(P.teams[f.h].name)} v ${esc(P.teams[f.a].name)}<select data-act="colour" data-id="${f.id}" aria-label="Colour code"${done ? ' disabled' : ''}><option value="1"${f.col === 1 ? ' selected' : ''}>1</option><option value="2"${f.col === 2 ? ' selected' : ''}>2</option></select></label>`).join('')}</div>`; }).join('');
}

// Each slot is a day select plus a time input. Returns ["D HH:MM", ...] for slots that have a time.
export function slotTimes(el) {
  const { r, i, b } = el.dataset, q = (j, k) => document.querySelector(`[data-act="slot"][data-r="${r}"][data-i="${i}"][data-b="${b}"][data-j="${j}"][data-k="${k}"]`);
  return [0, 1, 2].map(j => R.slotText(q(j, 'day').value, q(j, 'time').value)).filter(Boolean);
}

// Click actions of this module (one "if" per data-act).
export async function click(a, el, e) {
  if (a === 'round') { ui.r = +el.dataset.r; ui.mock = !!el.dataset.m; ui.subb = ui.subp = ''; render(); return; }
  if (a === 'copy') {
    const txt = `SPL ${S.season.name} table\n` + R.standings(S).map((x, k) => `${k + 1}. ${x.name}: ${R.fmt(x.Pts)} pts (W${x.W} D${x.D} L${x.L}, board pts ${R.fmt(x.BP)})`).join('\n');
    navigator.clipboard?.writeText(txt).then(() => (el.textContent = 'Copied'), () => (el.textContent = 'Copy blocked by this browser'));
    return;
  }
  if (a === 'copymock') {
    const txt = `SPL ${LG.season.name} mock rounds (practice, not in the league table)\n` + R.standings(LG.mock, true).filter(x => x.P || x.live).map((x, k) => `${k + 1}. ${x.name}: ${R.fmt(x.Pts)} pts (W${x.W} D${x.D} L${x.L}, board pts ${R.fmt(x.BP)})`).join('\n');
    navigator.clipboard?.writeText(txt).then(() => (el.textContent = 'Copied'), () => (el.textContent = 'Copy blocked by this browser'));
    return;
  }
  if (a === 'addmock') {
    const m = LG.mock.fixtures.length, round = m + R.MOCK_BASE, order = R.mockPairs(LG.teams.length);
    const rows = order.map((f, i) => ({ season_id: LG.season.id, round, slot: i, home_team: teamId(f.h), away_team: teamId(f.a), colour: i % 2 ? 2 : 1 }));
    return act(async () => { await store.createFixtures(rows, [{ season_id: LG.season.id, round }]); ui.mock = true; ui.r = m; }, `Mock round ${m + 1} added. Set its two playing days and colours below.`);
  }
  if (a === 'delmock') {
    // The round comes from the button, not from the list now: delete the round the person clicked, or nothing.
    const m = +el.dataset.m;
    if (m !== LG.mock.fixtures.length - 1) { say(`Mock round ${m + 1} is no longer the last one. Nothing was deleted.`, true); render(); return; }
    if (!confirmTwice(el, `Deletes Mock round ${m + 1} with its lineups and results.`)) return;
    return act(async () => { await store.deleteRound(LG.season.id, m + R.MOCK_BASE); ui.mock = false; ui.r = -1; }, `Mock round ${m + 1} deleted.`);
  }
  if (a === 'genfix' || a === 'regenfix') {
    if (a === 'regenfix' && !confirmTwice(el, 'Deletes all fixtures and lineups of this season.')) return;
    // Shuffle team order so the draw is not alphabetical.
    const order = S.teams.map((_, i) => i).sort(() => Math.random() - 0.5);
    // Leg 2 repeats leg 1 with home and away swapped, so the same colour code gives the other colours.
    const rr = R.roundRobin(S.teams.length, S.season.legs), leg = R.roundsPerLeg(S.teams.length);
    const rows = rr.flatMap((m, r) => m.map((f, i) => ({
      season_id: S.season.id, round: r, slot: i, home_team: teamId(order[f.h]), away_team: teamId(order[f.a]), colour: ((r % leg) + i) % 2 ? 2 : 1 })));
    const rounds = rr.map((_, r) => ({ season_id: S.season.id, round: r }));
    return act(async () => { if (a === 'regenfix') await store.deleteFixtures(S.season.id); await store.createFixtures(rows, rounds); }, 'Fixtures generated. Set the playing days and colours below.');
  }
  if (a === 'closeround' || a === 'openround') {
    const r = +el.dataset.r;
    if (a === 'closeround' && !confirmTwice(el, `Do you want to close ${rl(r)}?`)) return;
    const keep = !!S.isMock;
    return act(async () => { await store.updateRound(S.season.id, R.dbRound(S, r), { closed: a === 'closeround' }); ui.r = keep ? r : -1; ui.mock = keep; },
      a === 'closeround' ? `${rl(r)} is completed.` : `${rl(r)} is open again.`);
  }
}
