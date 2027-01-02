// Module lineups-jokers (see .claude/MODULES.md). Split out of js/app.js on 2026-12-15 (issue #29).
import * as R from '../rules.js';
import { store, me, LG, S, hosts } from './state.js';
import { $, esc, RES_TXT, ui, active, pick, rl, anyFixtures, agreeText, deadline, roundDays, teamId, myTeam, captainTeams, playsIn, hostIn, captainIn, editableIn, dot, emptySl, nextOpen, firstOpen, say, dbLabel, leftNote, teamDot } from './core.js';
import { act, header, href, until, render } from './ui-shell.js';
import { viceBox } from './identity-hosts.js';
import { waitlist, potPill } from './entries-seeding.js';
import { cd, renameBox, auOpen } from './auction.js';
import { roundChips, teamSel, statusNote, roundNote, penaltyText, noFixtures, slotRow } from './fixtures-rounds.js';
import { forfeitBlock, ffAtText, lsWin, savedLine, checkedMark, disruptedMark, canPostLink, linkForm, linkNote } from './results-standings.js';

// A result from one team's side: 1–0 = that team won the board.
export const resFor = (v, home) => (!v ? '' : home || v === 'D' || v === 'X' || v === 'Z' ? RES_TXT[v] : RES_TXT[v === 'H' ? 'A' : 'H']);

export function vTeam() {
  if (!me) return !anyFixtures() && !S.teams.length
    ? noFixtures()
    : `<section class="band"><p class="sub">Sign in with your account email and password to see your team's games, lineups, team settings and time windows.</p></section>`;
  const mine = myTeam();
  const list = me.isAdmin ? S.teams.map((_, i) => i) : [...new Set([...(mine != null ? [mine] : []), ...captainTeams()])];
  if (!list.length) return !anyFixtures() && !S.teams.length
    ? noFixtures()
    : `<section class="band"><p class="sub">You are not on a team in ${esc(S.season.name)}. If this is wrong, ask a host to check your email in the roster.</p></section>`;
  if (!list.includes(ui.t)) ui.t = mine ?? list[0];
  if (!anyFixtures()) {
    const t = ui.t, T = S.teams[t];
    const mems = T.players.filter(p => p.left == null).map(p => `<li>${esc(p.name)} ${potPill(p.pot)}${p.id === T.captainId ? ' <span class="pill role-c">C</span>' : p.id === T.viceId ? ' <span class="pill role-vc">VC</span>' : ''}</li>`).join('');
    return `<section class="band lineup">${statusNote()}<h2>${teamDot(t)}${esc(T.name)}</h2>${list.length > 1 ? teamSel(list) : ''}
    <p class="sub">${auOpen() ? 'The auction is open. The squad fills as players are sold. Fixtures are not generated yet.' : 'The auction is complete and fixtures are not generated yet. Captains can rename the team and appoint a vice-captain now.'}</p>
    <div class="card"><h3>Squad</h3><ul class="plist">${mems}</ul></div>${renameBox(t)}${viceBox(t)}</section>`;
  }
  if (!S.fixtures.length) return `<section class="band">${statusNote()}<p class="sub">No league fixtures yet.</p>${roundChips()}</section>`;
  // The selected round can belong to another set of rounds (league or mock) after a switch: fall back to the current round.
  if (!S.fixtures[ui.r]) ui.r = firstOpen();
  const t = ui.t, r = ui.r, T = S.teams[t];
  return `<section class="band lineup">${statusNote()}<h2>${teamDot(t)}${esc(T.name)}</h2>${list.length > 1 ? teamSel(list) : ''}${roundChips()}${roundNote(r)}
  <div class="tgrid">${r > 0 ? teamRound(t, r - 1, R.roundStatus(S, r - 1) === 'active' ? 'In progress' : 'Previous') : ''}${teamRound(t, r, r > 0 ? 'Selected' : 'This round')}</div>${captainPanel(t, r)}${viceBox(t)}${renameBox(t)}</section>`;
}

export function teamRound(t, r, label) {
  if (!S.fixtures[r]) return '';
  const T = S.teams[t], i = R.fixIdx(S, t, r), head = `<header><b>${label} · ${rl(r)}</b><span class="sc">${esc(roundDays(r))}</span></header>`;
  if (i < 0) return `<article class="card">${head}<p class="notice info">${esc(T.name)} rests in ${rl(r)}: no match, no lineup, no points.</p></article>`;
  const f = S.fixtures[r][i], home = f.h === t, o = home ? f.a : f.h, O = S.teams[o], L = S.lineups[t + '|' + r], oL = S.lineups[o + '|' + r];
  const s = R.matchScore(S, r, i), st = x => (S.submitted.has(x + '|' + r) ? (S.late.has(x + '|' + r) ? 'in (late)' : 'in') : 'not in');
  const res = S.results[r + '|' + i] || [], key = r + '|' + i, side = home ? 'h' : 'a', os = home ? 'a' : 'h';
  const hidden = !R.revealed(S, r) ? `shown at ${deadline(r)}` : S.submitted.has(o + '|' + r) ? 'hidden until your team’s lineup is in' : 'no lineup yet';
  const sum = `<p class="sub"><b>${esc(T.name)}</b> ${R.fmt(home ? s.h : s.a)} – ${R.fmt(home ? s.a : s.h)} <b>${esc(O.name)}</b> · lineups: ${esc(T.name)} ${st(t)}, ${esc(O.name)} ${st(o)}</p>`;
  let rows = '';
  if (L) rows = `<div class="scroll"><table class="tg compact"><thead><tr><th>Bd</th><th>${esc(T.name)}</th><th>${esc(O.name)}</th><th>Result</th></tr></thead><tbody>${S.season.bp.map((pt, b) => {
    const pid = L.b[b], oid = oL ? oL.b[b] : null, sl = S.slots[key + '|' + b] || emptySl(), ag = R.agree(sl), w = home ? R.homeWhite(f, b, S.season.bp) : !R.homeWhite(f, b, S.season.bp);
    const tag = pid === T.captainId ? ' <span class="pill role-c">C</span>' : pid === T.viceId ? ' <span class="pill role-vc">VC</span>' : '';
    const me1 = pid ? `${dot(w)}${esc(S.pm[pid]?.name)}${tag}<small>${esc(lsWin(r, sl[side]) || 'no windows yet')}</small>` : '–';
    const op = !oL ? `<small>${esc(hidden)}</small>` : oid ? `${dot(!w)}${esc(S.pm[oid]?.name)}<small>${esc(lsWin(r, sl[os]) || 'no windows yet')}</small>` : '–';
    const agree = pid && oid && !res[b] ? `<tr class="ag"><td></td><td colspan="3" class="${ag.ok ? 'ok' : 'bad'}">${ag.ok ? '✓ ' : '! '}${esc(agreeText(r, ag))}</td></tr>` : '';
    return `<tr${pid && pid === me.personId ? ' class="mine"' : ''}><td>${b + 1}<small>${pt}</small></td><td>${me1}</td><td>${op}</td><td>${esc(resFor(res[b], home) || (pid && oid ? '–' : ''))}</td></tr>${agree}`;
  }).join('')}</tbody></table></div>`;
  else rows = `<p class="notice info">${esc(T.name)} has no ${rl(r)} lineup yet.${oL ? '' : ` ${esc(O.name)}: ${esc(hidden)}.`}</p>`;
  const note = playsIn(f) && me.isAdmin && !captainIn(t, f) ? `<p class="notice info">You play in this match, so another host makes corrections in it.</p>` : '';
  return `<article class="card">${head}${sum}${forfeitBlock(r, i, f)}${note}${rows}${myGame(t, r, i, f, L, oL)}</article>`;
}

// The signed-in player's own game in this round: windows and result.
export function myGame(t, r, i, f, L, oL) {
  const b = L ? L.b.indexOf(me.personId) : -1;
  if (b < 0) return '';
  const home = f.h === t, oid = oL ? oL.b[b] || null : null, cur = (S.results[r + '|' + i] || [])[b] || '';
  const edit = editableIn(r, f);
  return `<details class="mygame" data-k="my${r}|${i}"${ui.open['my' + r + '|' + i] ?? (edit && !cur) ? ' open' : ''}><summary>Your game: board ${b + 1}${oid ? ' v ' + esc(S.pm[oid].name) : ''}</summary>
    ${oid ? `<p class="note">Opponent's Lichess username: <a href="https://lichess.org/@/${esc(S.pm[oid].li)}" target="_blank" rel="noopener">${esc(S.pm[oid].li)}</a>. Play a ${esc(S.season.timeControl)} game.</p>` : ''}
    <p class="sub">Give up to 3 start windows of 40 minutes, on either playing day, all before 23:00. Then select Save changes.</p>${slotRow(r, i, b, t, home ? 'h' : 'a', me.personId, oid, edit && active())}
    ${oid ? `<p>Result: ${cur ? esc(resFor(cur, home)) + checkedMark(r, i, b) + disruptedMark(r, i, b) : 'not played yet'}</p>${canPostLink(f, r) ? `<p class="note">${linkNote()}</p>${linkForm(r, i, f, b)}` : ''}` : ''}</details>`;
}

// Captain tools for the selected round: lineup, substitution and everyone's windows. Captain, vice-captain, host with rights.
export function captainPanel(t, r) {
  if (!S.fixtures[r]) return '';
  const i = R.fixIdx(S, t, r);
  if (i < 0) return '';
  const f = S.fixtures[r][i];
  if (!captainIn(t, f)) return '';
  const key = (S.isMock ? 'm' : '') + t + '|' + r, T = S.teams[t], L = S.lineups[t + '|' + r];
  const home = f.h === t, opp = S.teams[home ? f.a : f.h], oppL = S.lineups[(home ? f.a : f.h) + '|' + r], rev = R.revealed(S, r), pub = !!(L && rev);
  const B = R.leagueBoards(S), h = B / 2, noJk = R.jokersOff(S), d = ui.draft[key] || (ui.draft[key] = L ? [...L.b] : Array(B).fill('')), cur = pub ? L.b : d;
  const ff = !S.isMock && !L ? R.forfeit(S, r, i) : null;
  const myForfeit = !!ff && (ff === 'both' || (home ? ff === 'h' : ff === 'a'));
  const ro = !editableIn(r, f) || (myForfeit && !hostIn(f)), hostFix = pub && hostIn(f);
  const lateDisclaimer = S.isMock
    ? '<p class="notice warn"><strong>Late mock lineup:</strong> The 23:30 IST deadline has passed, so you can still submit your practice lineup. A late mock lineup has no penalty.</p>'
    : `<p class="notice warn"><strong>Late lineup submission:</strong> The 23:30 IST deadline has passed. You can still submit your lineup until ${esc(ffAtText(r))}, but <b>${R.fmt(S.season.latePenalty)} team point${S.season.latePenalty === 1 ? '' : 's'}</b> will be deducted (as set for this season). If no lineup is submitted by ${esc(ffAtText(r))}, the match is an automatic forfeit. A host or organizer can waive the late penalty or undo a forfeit for a genuine reason. Until you submit, your team cannot see any other lineup of this round.</p>`;
  const forfeitBanner = myForfeit
    ? (hostIn(f)
      ? `<p class="notice bad"><strong>Automatic forfeit (${esc(ffAtText(r))}):</strong> No lineup was submitted by 13:00 IST on playing day 1. As a host or organizer, you can undo the forfeit on the match card above or submit a lineup directly.</p>`
      : `<p class="notice bad"><strong>Forfeit — lineup missed at ${esc(ffAtText(r))}.</strong> Because no lineup was submitted by 13:00 IST on playing day 1, this match is an automatic forfeit. Only a host or organizer can undo the forfeit and reopen lineup submission.</p>`)
    : '';
  const submitLabel = L ? 'Update lineup' : rev && !S.isMock && S.season.latePenalty > 0 ? `Submit late lineup (−${R.fmt(S.season.latePenalty)} pts)` : rev ? 'Submit late lineup' : 'Submit lineup';
  const v = R.validateLineup(S, t, r, hostFix ? d : cur), hs = R.history(LG, t, LG.fixtures.length), ab = R.abCount(S, cur), cd = cur.filter(Boolean).length - ab, cfg = S.season.cfg;
  const lab = { normal: `${h}+${h}`, joker: `Joker ${h + 1}+${h - 1}`, comp: `${h - 1}+${h + 1} owed`, cdfirst: `${h + 1} C/D`, reward: `${h + 1}+${h - 1} earned`, bad: 'Invalid' };
  const opts = sel => `<option value="">${S.isMock ? 'No player (no game)' : 'Choose player'}</option>` + R.roster(S, t, r).map(p => `<option value="${p.id}"${sel === p.id ? ' selected' : ''}>${esc(p.name)} · Pot ${p.pot}</option>`).join('');
  const lockB = S.season.bp.map((_, b) => hostFix && !!(S.results[r + '|' + i] || [])[b]);
  const rows = S.season.bp.map((pt, b) => {
    const w = home ? R.homeWhite(f, b, S.season.bp) : !R.homeWhite(f, b, S.season.bp);
    return `<div class="lr"><span class="bn">Board ${b + 1}<small>${pt} pts</small></span>${dot(w)}${(pub && !hostFix) || ro || lockB[b] ? `<span class="pl">${esc(S.pm[cur[b]]?.name || '–')} <em>${cur[b] ? 'Pot ' + esc(S.pm[cur[b]]?.pot) : ''}</em>${lockB[b] ? ' (has a result)' : ''}</span>` : `<select data-act="pick" data-b="${b}" aria-label="Board ${b + 1}">${opts(d[b])}</select>`}</div>`;
  }).join('');
  const rest = pub ? R.roster(S, t, r).filter(p => !L.b.includes(p.id)) : [];
  const subRes = S.season.bp.map((_, b) => !!(S.results[r + '|' + i] || [])[b]);
  const gone = L ? L.b.filter(id => id && S.pm[id] && !R.plays(S, S.pm[id], r)) : [];
  const leftMsg = gone.length ? `<p class="notice bad">${gone.map(id => esc(S.pm[id].name) + esc(leftNote(S.pm[id]))).join(', ')} no longer plays for the team. ${hostIn(f) ? 'Add the replacement on Setup → Replace a player, or correct this lineup.' : 'A host adds the replacement. Before the deadline you can change the lineup yourself.'}</p>` : '';
  const nx = nextOpen(t), open = ui.open['cap'] ?? (!L || !pub);
  return `<details class="captools" data-k="cap"${open ? ' open' : ''}><summary>Captain tools: ${rl(r)} lineup${pub && !noJk ? ' and substitution' : ''}</summary>
  <p class="sub">${esc(T.name)} vs ${esc(opp.name)}${roundDays(r) ? ' on ' + esc(roundDays(r)) : ''}. Lineup due by ${esc(deadline(r))}. Until then only your team and the hosts can see it. At that time every team sees every lineup of the round.</p>
  ${S.isMock ? '' : noJk ? `<p class="note">${S.season.teamSize === 4 ? '4-player season: every lineup is 2 A/B + 2 C/D.' : `Every player plays (${h} A/B + ${h} C/D).`} There is no Joker, no 3 C/D option and no substitution.</p>` : `<p class="sub">Season path (A/B + C/D)</p><div class="path">${S.fixtures.map((_, k) => `<span class="${k === r ? 'on' : ''} ${hs.kinds[k] === 'bad' ? 'x' : hs.kinds[k] ? 'pk-' + hs.kinds[k] : ''}">R${k + 1}<b>${hs.kinds[k] ? lab[hs.kinds[k]] : '–'}</b></span>`).join('')}</div>
  ${noJk ? '' : `<div class="stats"><span class="st-pri">A/B ${ab} · C/D ${cd}</span><span class="st-vio">Jokers left ${Math.max(0, cfg.jokers - hs.jk)}</span><span class="st-info">3 C/D options left ${Math.max(0, cfg.cdSwaps - hs.cd)}</span>${hs.credit > 0 ? `<span class="st-gold">Earned ${h + 1} A/B lineups ${hs.credit}</span>` : ''}${hs.forced ? `<span class="st-warn">Next lineup: ${h - 1} A/B + ${h + 1} C/D</span>` : ''}<span>Substitutions left ${Math.max(0, cfg.subs - R.subsUsed(S, t))}</span></div>`}`}
  ${leftMsg}<h3>Who plays on which board</h3>${pub ? `<p class="note">${savedLine(t, r)}The deadline has passed, so boards are locked.${noJk ? '' : ' Use a substitution if someone cannot play.'}</p>${nx != null && nx !== r ? `<div class="row"><button class="ghost" data-act="round" data-r="${nx}">Set the next lineup: ${rl(nx)}</button></div>` : ''}` : myForfeit ? forfeitBanner : ro ? '' : rev ? lateDisclaimer : `<p class="note">You can change the lineup until ${esc(deadline(r))}. After that a lineup is late. ${penaltyText()}</p>`}
  ${rows}
  ${hostFix && !ro ? `${v.e.length ? `<ul class="bad">${v.e.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}<div class="row"><button data-act="submit"${v.ok ? '' : ' disabled'}>Save correction (host)</button></div><p class="note">Host correction: changes the lineup after the deadline without using a substitution.${lockB.some(Boolean) ? ' A board with a result cannot be changed. A host must delete the result first.' : ''}</p>` : ''}
  ${!pub && !ro ? `${v.e.length ? `<ul class="bad">${v.e.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}${v.n.length ? `<ul class="ok">${v.n.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
    <div class="row"><button data-act="submit"${v.ok ? '' : ' disabled'}>${submitLabel}</button></div><p class="note">${L ? 'Submitted. ' + savedLine(t, r) : ''}${S.submitted.has((home ? f.a : f.h) + '|' + r) ? esc(opp.name) + ' has submitted.' : esc(opp.name) + ' has not submitted yet.'}</p>` : ''}
  ${pub && !ro && active() && !noJk ? `<h3>Substitution</h3><p class="sub">${S.isMock ? 'Mock round: any player of your team, also on an empty board. It does not use a league substitution.' : `Same pool group (A/B or C/D), unless the lineup becomes ${h + 1} A/B + ${h - 1} C/D with the Joker or an earned ${h + 1} A/B option.`}</p>${subRes.some(Boolean) ? '<p class="note">A board with a result cannot be changed. A host must delete the result first.</p>' : ''}<div class="row"><select data-act="subb" aria-label="Board"><option value="">Board</option>${S.season.bp.map((_, b) => `<option value="${b}"${ui.subb === String(b) ? ' selected' : ''}${subRes[b] ? ' disabled' : ''}>Board ${b + 1}: ${esc(S.pm[L.b[b]]?.name || 'empty')}${subRes[b] ? ' (has a result)' : ''}</option>`).join('')}</select><select data-act="subp" aria-label="Replacement"><option value="">Replacement</option>${rest.map(p => `<option value="${p.id}"${ui.subp === p.id ? ' selected' : ''}>${esc(p.name)} · Pot ${p.pot}</option>`).join('')}</select><button data-act="sub">Substitute</button></div>` : ''}
  ${L && L.subs.length ? `<p class="note">Substitutions this round: ${L.subs.map(s => `${esc(S.pm[s.in]?.name)} for ${esc(S.pm[s.out]?.name)} on board ${s.b + 1}`).join(', ')}.</p>` : ''}
  ${L ? `<h3>Time windows for your players</h3><p class="sub">Fill in up to 3 windows of 40 minutes for any player who told you when they can play. Then select Save changes.</p>${S.season.bp.map((_, b) => (L.b[b] ? slotRow(r, i, b, t, home ? 'h' : 'a', L.b[b], oppL ? oppL.b[b] : null, !ro && active()) : '')).join('')}` : ''}
  </details>`;
}

// Boards where colour code 1 gives the first-listed team White: "1, 4, 6 and 8".
// Pass a board count n for league colours, or an array of playoff board points for balanced playoff colours.
export const whiteBoards = x => {
  const w = Array.isArray(x)
    ? R.playoffWhiteBoards(x).map(b => b + 1)
    : [...Array(x).keys()].filter(b => R.homeWhite({ col: 1 }, b)).map(b => b + 1);
  return w.length > 1 ? `${w.slice(0, -1).join(', ')} and ${w.at(-1)}` : String(w[0] ?? '');
};
export const legsText = legs => (legs === 2 ? 'Each team plays every other team twice, once at home and once away.' : 'Each team plays every other team once.');
export const coverageRule = (m, B = 4) => (m ? `Every player must play each of the ${B} boards at least ${m === 1 ? 'once' : m + ' times'} in the league phase. A replacement takes over the boards that the player he replaced already played.` : 'This season has no minimum games per board.');

export function vBoards() {
  if (!S.teams.length) return noFixtures();
  const t = ui.t, T = S.teams[t], cv = R.coverage(S, t);
  return `<section class="band">${statusNote()}<p class="sub">${coverageRule(cv.min, R.leagueBoards(S))} ${cv.R} match${cv.R === 1 ? '' : 'es'} still without a lineup you can see.</p>${teamSel()}
  <div class="scroll"><table class="cov"><thead><tr><th>Player</th><th>Pot</th>${S.season.bp.map((_, b) => `<th>B${b + 1}</th>`).join('')}<th>Games</th><th>Still needs</th></tr></thead><tbody>${T.players.map(p => { const c = cv.c[p.id], h = cv.inh[p.id], gone = p.left != null, need = R.needText(cv.need[p.id]);
    return `<tr><td>${esc(p.name)}${p.id === T.captainId ? ' <span class="pill role-c">C</span>' : p.id === T.viceId ? ' <span class="pill role-vc">VC</span>' : ''}${leftNote(p) ? ` <small>${esc(leftNote(p).trim())}</small>` : ''}</td><td>${potPill(p.pot)}</td>${c.map((x, i) => `<td class="${gone ? '' : cv.eff[p.id][i] >= Math.max(cv.min, 1) ? 'y' : 'n'}">${x || '·'}${h[i] ? `<small title="Taken over from the player he replaced"> +${h[i]}</small>` : ''}</td>`).join('')}<td>${c.reduce((a, b) => a + b, 0)}</td><td>${gone ? '–' : need ? esc(need) : '<span class="pill ok">Done</span>'}</td></tr>`; }).join('')}</tbody></table></div>
  ${T.players.some(p => cv.inh[p.id].some(Boolean)) ? '<p class="note">+n = games on that board taken over from the player he replaced. Each player keeps his own games.</p>' : ''}
  ${cv.warn.length ? `<ul class="bad">${cv.warn.map(w => `<li>${esc(w)}</li>`).join('')}</ul>` : `<p class="ok">On track: the remaining matches can still cover every board.</p>`}</section>`;
}

// Replace a player who is disqualified or withdraws. The replacement takes the pot, and the board in open lineups.
export function vReplace() {
  const waiting = S.replacements.filter(x => !x.in).map(x => x.out);
  const open = [];
  const add = (P, list) => list.forEach((_, r) => { if (R.roundStatus(P, r) !== 'done') open.push([R.dbRound(P, r), R.roundLabel(P, r)]); });
  if (S.season.status === 'setup') add(LG.mock, LG.mock.fixtures);
  add(LG, LG.fixtures);
  add(LG.po, LG.po.fixtures);
  if (S.season.poFormat !== 'none') { const d = R.PLAYOFF_BASE + LG.po.fixtures.length; if (!open.some(([x]) => x === d)) open.push([d, R.roundLabel(LG.po, LG.po.fixtures.length) + ' (not created yet)']); }
  const opt = p => `<option value="${p.id}"${ui.rpOut === p.id ? ' selected' : ''}>${esc(p.name)} · Pot ${p.pot}${waiting.includes(p.id) ? ' (left, needs a replacement)' : ''}</option>`;
  const done = S.replacements.map(x => `<li>${esc(S.pm[x.out]?.name)} (${esc(S.teams[x.t].name)}) ${x.reason === 'disqualified' ? 'was disqualified' : 'withdrew'} from ${esc(dbLabel(x.from))}. ${x.in ? `Replacement: ${esc(S.pm[x.in]?.name)}.` : '<b>No replacement yet.</b>'}</li>`).join('');
  return `<p class="sub">Use this when a player is disqualified (for example for cheating) or must leave the team in an emergency. The replacement takes the player's pot. In lineups of the chosen round and later, the replacement takes the player's board. Earlier games and results stay. A replacement does not use a substitution. If the player was captain, pick a new captain above.</p>
  <form class="cfg" data-form="replace">
    ${waitlist().length ? `<label class="fld">Waitlisted entrants come first, in entry order<select data-act="rppick"><option value="">Someone else (type below)</option>${waitlist().map(x => `<option value="${x.n}">Waitlist #${x.n} · ${esc(x.name)} · ${esc(x.lichess)}</option>`).join('')}</select></label>` : ''}
    <label class="fld">Player who leaves<select name="out" required><option value="">Choose player</option>${S.teams.map(T => `<optgroup label="${esc(T.name)}">${T.players.filter(p => p.left == null || waiting.includes(p.id)).map(opt).join('')}</optgroup>`).join('')}</select></label>
    <label class="fld">Reason<select name="reason" required><option value="disqualified">Disqualified</option><option value="withdrew">Withdrew (emergency or other reason)</option></select></label>
    <label class="fld">First round the player misses (ignored for a player who already left)<select name="from">${open.map(([d, l]) => `<option value="${d}">${esc(l)}</option>`).join('')}</select></label>
    <label class="fld">Replacement's name (empty = no replacement yet)<input name="name" maxlength="60" autocomplete="off"></label>
    <label class="fld">Replacement's Lichess ID<input name="lichess" pattern="[A-Za-z0-9_\\-]{2,30}" autocapitalize="none" autocomplete="off" spellcheck="false"></label>
    <label class="fld">Replacement's email (optional; else the player registers with this Lichess ID)<input name="email" type="email" autocomplete="off"></label>
    <label class="fld chk"><input type="checkbox" name="sure" required> I checked the player and the round. The app cannot undo this.</label>
    <div class="row"><button>Replace player</button></div></form>
  ${done ? `<p class="sub">Players who left this season:</p><ul>${done}</ul>` : ''}`;
}

// Click actions of this module (one "if" per data-act).
export async function click(a, el, e) {
  if (a === 'submit') {
    const key = (S.isMock ? 'm' : '') + ui.t + '|' + ui.r, b = ui.draft[key].map(x => x || null), v = R.validateLineup(S, ui.t, ui.r, b);
    if (!v.ok) { say(v.e[0], true); render(); return; }
    const f = S.fixtures[ui.r][R.fixIdx(S, ui.t, ui.r)];
    return act(() => store.submitLineup(f.id, teamId(ui.t), b), 'Lineup saved.');
  }
  if (a === 'sub') {
    const b = ui.subb === '' ? null : +ui.subb, err = R.checkSubstitution(S, ui.t, ui.r, b, ui.subp);
    if (err) { say(err, true); render(); return; }
    const f = S.fixtures[ui.r][R.fixIdx(S, ui.t, ui.r)];
    const inId = ui.subp;
    ui.subb = ui.subp = '';
    return act(() => store.substitute(f.id, teamId(ui.t), b, inId), 'Substitution made.');
  }
}

// Form submits of this module (one "if" per data-form).
export function submit(k, form, v, e) {
  if (k === 'replace') {
    const r = { name: (v.name || '').trim(), lichess: (v.lichess || '').trim(), email: (v.email || '').trim() };
    if (!!r.name !== !!r.lichess) return (say("Enter both the replacement's name and Lichess ID, or leave both empty.", true), render());
    return act(() => store.replacePlayer(S.season.id, v.out, v.reason, v.from === '' || v.from == null ? null : +v.from, r.lichess ? r : null),
      r.lichess ? `${r.name} replaces ${S.pm[v.out]?.name} on ${S.teams[S.pm[v.out]?.t]?.name}.` : `${S.pm[v.out]?.name} has left the team. Add the replacement with the same form when you know who it is.`);
  }
}
