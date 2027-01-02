// Module identity-hosts (see .claude/MODULES.md). Split out of js/app.js on 2026-12-15 (issue #29).
import { store, me, seasons, LG, S, hosts, VV, setMe, setHosts, setVV } from './state.js';
import { $, esc, ui, say } from './core.js';
import { act, href, leavePend, render, confirmTwice, toast, backBtn } from './ui-shell.js';
import { lichessProblem } from '../import.js';

export async function loadVice() {
  setVV({});
  if (!me || !LG || LG.season.status === 'completed') return;
  const mine = LG.teams.filter(T => me.isAdmin || T.captainId === me.personId || T.viceId === me.personId || T.players.some(p => p.id === me.personId && p.left == null));
  try { await Promise.all(mine.map(async T => { VV[T.id] = await store.viceVolunteers(T.id); })); } catch { /* migration 018 is not applied yet: no box */ }
}
export function viceBox(t) {
  const T = S.teams[t], vv = VV[T?.id];
  if (!me || !vv) return '';
  const isCap = !!me.personId && T.captainId === me.personId, isVice = !!me.personId && T.viceId === me.personId;
  const mem = T.players.some(p => p.id === me.personId && p.left == null), vp = T.players.find(p => p.id === T.viceId), tm = ` data-team="${esc(T.id)}"`;
  let b = `<p class="sub">Vice-captain: <b>${vp ? esc(vp.name) : 'none'}</b>. A player on the team can volunteer. The captain or a host confirms one volunteer, or names a player.</p>`;
  if (mem && !isCap && !isVice && !me.isAdmin) { const on = vv.some(v => v.is_me); b += `<div class="row"><button class="ghost"${tm} data-act="vicevol" data-on="${on ? '' : '1'}">${on ? 'Withdraw' : 'Volunteer as vice-captain'}</button></div>${on ? '<p class="note">You volunteered. The captain or a host can confirm you.</p>' : ''}`; }
  if (isVice) b += (vv.length ? `<p class="sub">Volunteers: ${vv.map(v => esc(v.name)).join(', ')}</p>` : '<p class="note">No volunteers.</p>') + `<div class="row"><button class="ghost"${tm} data-act="vicestep">Step down</button></div>`;
  if (isCap || me.isAdmin) {
    b += vv.length ? `<ul>${vv.map(v => `<li>${esc(v.name)} <button class="ghost sm"${tm} data-act="vicego" data-id="${esc(v.person_id)}">Confirm</button></li>`).join('')}</ul>` : '<p class="note">No volunteers.</p>';
    b += `<div class="row"><select aria-label="Name vice-captain"><option value="">Choose player</option>${T.players.filter(p => p.left == null && p.id !== T.captainId && p.id !== T.viceId && !p.isHost).map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</select><button${tm} data-act="vicename">Name vice-captain</button>${vp ? `<button class="ghost"${tm} data-act="viceclear">Clear</button>` : ''}</div>`;
  }
  return `<div class="card vice"><h3>Vice-captain</h3>${b}</div>`;
}

// Organizers work in every season and add or remove season hosts. A season host works in one season only.
export function vHosts() {
  const sName = id => seasons.find(x => x.id === id)?.name || 'a deleted season', perm = hosts.filter(h => h.season_id == null), bySeason = hosts.filter(h => h.season_id != null);
  const cur = S?.season.id || seasons[0]?.id;
  return `<h3>Organizers and hosts</h3><p class="sub">The organizers have host rights in every season. Every other host is the host of one season only, and has host rights only in that season. Organizers and hosts sign in with these email addresses.</p>
  <ul class="hosts">${perm.map(h => `<li>${esc(h.email)}${h.email === me.email ? ' <em>(you)</em>' : ''} <em>(organizer: all seasons)</em></li>`).join('')}
  ${bySeason.map(h => `<li>${esc(h.email)}${h.email === me.email ? ' <em>(you)</em>' : ''} · ${esc(sName(h.season_id))}${me.allSeasons ? ` <button class="ghost sm" data-act="rmhost" data-email="${esc(h.email)}" data-season="${esc(h.season_id)}">Remove</button>` : ''}</li>`).join('')}</ul>
  <p class="note">Only the database owner adds or removes an organizer (Supabase SQL Editor).${me.allSeasons ? '' : ' Only an organizer adds or removes season hosts.'}</p>
  ${me.allSeasons && seasons.length ? `<form class="row" data-form="addhost"><input type="email" name="email" required placeholder="new.host@example.com" aria-label="New host email"><select name="season" aria-label="Season of the new host">${seasons.filter(x => x.status !== 'completed').map(x => `<option value="${x.id}"${x.id === cur ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select><button>Add season host</button></form>` : ''}`;
}

// Registration: name, email, password, Lichess ID, Chess.com ID (optional), Telegram username (optional).
// Each Lichess ID and Chess.com ID can belong to one email address only.
export function vRegister() {
  const done = !!me, d = me?.pending || {};
  return `<section class="band">${backBtn()}<h1 id="screen-title" tabindex="-1">${done ? 'Complete your registration' : 'Register as a player'}</h1>
  <p class="sub">${done ? 'Your email is confirmed. Check your details and save them.' : 'Create your player account with an email address and password. We check that your Lichess and Chess.com IDs are free and send a verification email if confirmation is enabled.'} Each Lichess ID and each Chess.com ID can be registered to one email address only.</p>
  <p class="note">Registering creates your player account so you can view seasons, join open registration, or sign up for the replacement bench during an ongoing season. All registered players receive an email and Telegram group alert when a new season opens. <a href="${href('rules')}">Read the tournament &amp; auction rules</a>.</p>
  <form class="cfg" data-form="register">
    <label class="fld">Your name<input name="name" required maxlength="60" value="${esc(d.name || '')}"></label>
    ${done ? `<label class="fld">Email<input value="${esc(me.email)}" disabled></label>` : '<label class="fld">Email<input name="email" type="email" required autocomplete="email"></label>'}
    ${done ? '' : '<label class="fld">Password (at least 8 characters)<input name="password" type="password" required minlength="8" autocomplete="new-password"></label><label class="fld">Confirm password<input name="confirm" type="password" required minlength="8" autocomplete="new-password"></label>'}
    <label class="fld">Lichess ID<input name="lichess" required pattern="[A-Za-z0-9_\\-]{2,30}" value="${esc(d.lichess || '')}"></label>
    <label class="fld">Chess.com ID (optional)<input name="chesscom" pattern="[A-Za-z0-9_\\-]{3,25}" value="${esc(d.chesscom || '')}"></label>
    <label class="fld">Telegram username (for reminders in the group, optional)<input name="telegram" pattern="@?[A-Za-z0-9_]{3,32}" placeholder="@username" value="${esc(d.telegram || '')}"></label>
    <div class="row"><button>${done ? 'Save my registration' : 'Create account'}</button>${done ? '' : '<button type="button" class="ghost" data-act="register-cancel">Cancel</button>'}</div>
  </form></section>`;
}

export function vResetPassword() {
  return `<section class="band">${backBtn()}<h1 id="screen-title" tabindex="-1">Set a new password</h1>
  <p class="sub">Enter your new password below (at least 8 characters).</p>
  <form class="cfg" data-form="resetpw">
    <label class="fld">New password<input name="password" type="password" required minlength="8" autocomplete="new-password"></label>
    <label class="fld">Confirm password<input name="confirm" type="password" required minlength="8" autocomplete="new-password"></label>
    <div class="row"><button>Save new password</button><button type="button" class="ghost" data-act="resetpw-cancel">Cancel</button></div>
  </form></section>`;
}

// Finishes a registration started before the sign-in link was opened.
export async function finishRegistration() {
  if (!me || me.personId || me.isAdmin || !me.pending) return;
  try { await store.registerMe(me.pending); setMe(await store.me()); say('Registration complete. Welcome to the league.'); }
  catch (e) { ui.reg = true; say(e.message, true); }
}

// Click actions of this module (one "if" per data-act).
export async function click(a, el, e) {
  if (a === 'vicevol') return act(() => store.volunteerVice(el.dataset.team, !!el.dataset.on), el.dataset.on ? 'You volunteered as vice-captain.' : 'Volunteer flag withdrawn.');
  if (a === 'vicego' || a === 'vicename') {
    const id = a === 'vicego' ? el.dataset.id : el.closest('.vice').querySelector('select').value;
    if (!id) { say('Choose a player first.', true); render(); return; }
    return act(async () => { await store.setVice(el.dataset.team, id); setMe(await store.me()); }, 'Vice-captain saved.');
  }
  if (a === 'viceclear' || a === 'vicestep') {
    if (!confirmTwice(el, a === 'vicestep' ? 'Do you want to step down?' : 'Do you want to clear the vice-captain?')) return;
    return act(async () => { await store.setVice(el.dataset.team, null); setMe(await store.me()); }, a === 'vicestep' ? 'You stepped down as vice-captain.' : 'Vice-captain cleared.');
  }
  if (a === 'signout') { if (!await leavePend()) return; return act(() => store.signOut(), 'Signed out.'); }
  if (a === 'register' || a === 'register-cancel') { ui.reg = a === 'register'; render(); return; }
  if (a === 'resetpw-cancel') { ui.resetPw = false; render(); return; }
  if (a === 'rmhost') {
    if (!confirmTwice(el, `Do you want to remove ${el.dataset.email} as host?`)) return;
    return act(async () => { await store.removeHost(el.dataset.email, el.dataset.season); setHosts(await store.listHosts()); }, 'Host removed.');
  }
}

// Form submits of this module (one "if" per data-form).
export function submit(k, form, v, e) {
  if (k === 'register') {
    const r = { name: v.name.trim(), email: (v.email || me?.email || '').trim().toLowerCase(), lichess: v.lichess.trim(), chesscom: (v.chesscom || '').trim(), telegram: (v.telegram || '').trim() };
    // The Lichess ID must be an open Lichess account (not in demo mode, which uses made-up IDs).
    if (!store.demo && !e?.lichessOk) {
      return lichessProblem(r.lichess).then(p => {
        if (p) { say(p, true); toast(); return; }   // toast only: a render would clear the typed form
        submit(k, form, v, Object.assign(e || {}, { lichessOk: true }));
      });
    }
    if (me) return act(async () => { await store.registerMe(r); setMe(await store.me()); ui.reg = false; }, 'Registration saved.');
    if ((v.password || '').length < 8) { say('Choose a password of at least 8 characters.', true); return; }
    if (v.password !== v.confirm) { say('Passwords do not match.', true); return; }
    r.password = v.password;
    return act(async () => {
      const res = await store.register(r);
      ui.reg = false;
      if (res?.signedIn || store.demo) setMe(await store.me());
      say(store.demo ? 'Demo: registered, and you now act as the new player.'
        : res?.signedIn ? 'Account created and signed in.'
          : 'Account created. Check your email to confirm your address, then sign in.');
    });
  }
  if (k === 'captains') {
    const ch = S.teams.filter(T => (v['c:' + T.id] || null) !== (T.captainId || null) || (v['v:' + T.id] || null) !== (T.viceId || null));
    if (!ch.length) { say('No changes to save.'); render(); return; }
    const same = ch.find(T => v['c:' + T.id] && v['c:' + T.id] === v['v:' + T.id]);
    if (same) { say(`${same.name}: the captain and the vice-captain must be two different players.`, true); render(); return; }
    return act(async () => { for (const T of ch) await store.setCaptains(T.id, v['c:' + T.id] || null, v['v:' + T.id] || null); }, `Captains saved for ${ch.length} team${ch.length === 1 ? '' : 's'}.`);
  }
  if (k === 'addhost') return act(async () => { await store.addHost(v.email, v.season); setHosts(await store.listHosts()); }, 'Season host added. They get host rights in that season when they sign in with that email.');
  if (k === 'signin') return act(async () => { await store.signIn(v.email.trim(), v.password); ui.signin = false; ui.forgotPw = false; setMe(await store.me()); }, 'Signed in.');
  if (k === 'forgotpw') return act(async () => { await store.resetPassword(v.email.trim()); ui.forgotPw = false; }, 'If an account matches that email, a password reset link has been sent. No email? You may have no account yet: select New player? Register first.');
  if (k === 'resetpw') {
    if ((v.password || '').length < 8) { say('Choose a password of at least 8 characters.', true); return; }
    if (v.password !== v.confirm) { say('Passwords do not match.', true); return; }
    return act(async () => { await store.updatePassword(v.password); ui.resetPw = false; setMe(await store.me()); }, 'New password saved.');
  }
}
