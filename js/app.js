// Entry point: global event listeners, the click and submit dispatchers, and start-up. Code lives in js/modules/.
import * as R from './rules.js';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';
import { supabaseStore, demoStore } from './data.js';
import { sanitizeHtml, textToHtml } from './sanitize.js';
import { store, me, S, loadedAt, setStore } from './modules/state.js';
import { $, esc, ui, pick, captainTeams, nextOpen } from './modules/core.js';
import { act, reload, until, toastNode, PEND_ACTS, pendN, markPending, leavePend, render, route, boot } from './modules/ui-shell.js';
import { boardOptions, shapeNote, shapeOf } from './modules/seasons-setup.js';
import { waitlist } from './modules/entries-seeding.js';
import { poMatches, poPointsNote, poPointsOf, poLeagueRebuild } from './modules/playoffs.js';
import * as uiShell from './modules/ui-shell.js';
import * as identityHosts from './modules/identity-hosts.js';
import * as seasonsSetup from './modules/seasons-setup.js';
import * as entriesSeeding from './modules/entries-seeding.js';
import * as auction from './modules/auction.js';
import * as fixturesRounds from './modules/fixtures-rounds.js';
import * as lineupsJokers from './modules/lineups-jokers.js';
import * as resultsStandings from './modules/results-standings.js';
import * as playoffs from './modules/playoffs.js';
import * as playerStats from './modules/player-stats.js';

toastNode();

document.addEventListener('change', async e => {
  const el = e.target, a = el.dataset.act;
  if (!a) return;
  if (a === 'season') { if (!await leavePend()) { el.value = ui.slug; return; } location.hash = `#/${el.value}/${ui.view}`; return; }
  if (a === 'actas') { if (!await leavePend()) { render(); return; } store.setActAs(el.value); boot(); return; }
  if (a === 'aubidteam') { ui.abid = el.value; render(); return; }
  if (a === 'tick') { const o = el.form?.elements[el.name === 'captain' ? 'host' : 'captain']; if (el.checked && o) o.checked = false; return; }   // captain and host exclude each other
  if (a === 'rppick') { const x = waitlist().find(w => String(w.n) === el.value), f = el.form; if (x) { f.elements.name.value = x.name; f.elements.lichess.value = x.lichess; } return; }
  if (a === 'enttoggle' || a === 'hostaddpick' || a === 'impfile') { entriesSeeding.change(a, el); return; }
  if (PEND_ACTS.has(a)) { markPending(el); return; }
  if (a === 'team') { ui.t = +el.value; ui.subb = ui.subp = ''; if (ui.view === 'team' && !S.isMock && captainTeams().includes(ui.t) && nextOpen(ui.t) != null) ui.r = nextOpen(ui.t); }
  else if (a === 'pick') ui.draft[(S.isMock ? 'm' : '') + ui.t + '|' + ui.r][+el.dataset.b] = el.value;
  else if (a === 'subb' || a === 'subp') { ui[a] = el.value; return; }
  else if (a === 'popick') ui.draft[el.dataset.k][+el.dataset.b] = el.value;
  else if (a === 'dsb') { ui['ds' + el.dataset.k] = el.value; return; }
  else if (a === 'tsize') {
    // A new team size has its own league boards: refresh that select only, so other typed values stay.
    const sel = el.form.querySelector('[name="league_boards"]');
    sel.innerHTML = boardOptions(+el.value, R.defaultLeagueBoards(+el.value));
    poLeagueRebuild(el.form);
    return;
  }
  else if (a === 'lbchg') { poLeagueRebuild(el.form); return; }
  else if (a === 'pofmt') {
    // A new format has its own team counts: refresh that select only, so other typed values stay.
    const sel = el.form.querySelector('[name="playoff_teams"]'), sizes = R.playoffSizes(el.value);
    sel.innerHTML = sizes.map(k => `<option value="${k}">${k ? `${k} teams: ${poMatches(el.value, k)} playoff match${poMatches(el.value, k) === 1 ? '' : 'es'}` : 'None'}</option>`).join('');
    sel.value = String(sizes.includes(4) ? 4 : sizes[sizes.length - 1]);
    return;
  }
  else return;
  render();
});

document.addEventListener('input', e => {
  if (e.target.name === 'reason' && e.target.form?.dataset.form === 'aucundo') ui.undoReason = e.target.value;
  if (e.target.id === 'csv') { ui.csv = e.target.value; if (ui.rc) { ui.rc = null; ui.rcDone = false; const b = $('#rcheck'); if (b) b.innerHTML = '<p class="notice warn">The roster changed. Select Check roster.</p>'; } }
  if (e.target.id === 'rulesed') ui.rulesDraft = e.target.innerHTML;
  if (e.target.id === 'imptext') { ui.impText = e.target.value; if (ui.impRows) ui.impStale = true; }
  // Season shape and board minimum: show the highest possible minimum while the host types.
  const sf = e.target.closest?.('form[data-form="newseason"], form[data-form="cfg"]');
  if (sf && sf.querySelector('[data-bmnote]') && /^(n_teams|team_size|league_boards|legs|board_min)$/.test(e.target.name || '')) {
    const x = shapeOf(sf);
    sf.querySelector('[data-bmnote]').outerHTML = shapeNote(x.N, x.size, x.legs, x.min);
  }
  if (sf && sf.querySelector('[data-pbpnote]') && /^pbp\d+$/.test(e.target.name || '')) {
    sf.querySelector('[data-pbpnote]').outerHTML = poPointsNote(poPointsOf(sf));
  }
  if (sf && sf.querySelector('[data-lbpnote]') && /^lbp\d+$/.test(e.target.name || '')) {
    sf.querySelector('[data-lbpnote]').outerHTML = poPointsNote(poPointsOf(sf, 'league'), 'league');
  }
  // Seeding wallets: wallet C/D = purse − wallet A/B, so the two wallets always add up to the purse.
  const wf = e.target.closest?.('form[data-form="seedset"]');
  if (wf && /^(purse|wab)$/.test(e.target.name || '')) {
    const p = parseFloat(wf.elements.purse.value), a = parseFloat(wf.elements.wab.value);
    wf.elements.wcd.value = Number.isFinite(p) && Number.isFinite(a) ? +(p - a).toFixed(2) : '';
  }
  // New season: the short name follows the name until the host edits the short name.
  if (e.target.id === 'newslug') e.target.dataset.edited = '1';
  if (e.target.id === 'newname') { const sl = $('#newslug'); if (sl && !sl.dataset.edited) sl.value = e.target.value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40); }
});
// Formatting buttons must not take the focus (and the text selection) from the rules editor.
document.addEventListener('mousedown', e => { if (e.target.closest('button[data-act="fmt"]')) e.preventDefault(); });
// Paste into the rules editor: keep the structure of Word or Google Docs text, drop everything unsafe or decorative.
document.addEventListener('paste', e => {
  const ed = e.target.closest?.('#rulesed');
  if (!ed) return;
  e.preventDefault();
  const html = e.clipboardData.getData('text/html'), text = e.clipboardData.getData('text/plain');
  const clean = html ? sanitizeHtml(html) : textToHtml(text), sel = getSelection();
  // Pasting over all of the text (select all, then paste) replaces it directly, so nothing of the old layout stays.
  const all = sel.rangeCount && sel.toString().replace(/\s+/g, '') === ed.textContent.replace(/\s+/g, '');
  if (all || !ed.textContent.trim()) ed.innerHTML = clean;
  else {
    document.execCommand('insertHTML', false, clean);
    // The browser may put pasted blocks inside the heading or paragraph at the cursor: tidy that at once.
    if (ed.querySelector('p p, p ul, p ol, p table, h2 p, h3 p, h4 p, h2 ul, h3 ul, h4 ul, h3 ol, h3 table')) ed.innerHTML = sanitizeHtml(ed.innerHTML);
    // The browser copies its own computed fonts onto pasted text: remove them (the nodes stay, so the cursor stays).
    ed.querySelectorAll('[style]').forEach(x => x.removeAttribute('style'));
  }
  ui.rulesDraft = ed.innerHTML;
});

document.addEventListener('toggle', e => {
  const d = e.target;
  if (!d.matches || !d.matches('details[data-k]')) return;
  if (d.dataset.init != null) {
    const same = d.open === (d.dataset.init === '1');
    delete d.dataset.init;
    if (same) return;
  }
  ui.open[d.dataset.k] = d.open;
  if (d.open && d.dataset.sp) entriesSeeding.onSeasonPlayersToggle(d.dataset.sp);
}, true);
document.addEventListener('input', e => { if (e.target.closest?.('#app form')) ui.formDirty = true; });
document.addEventListener('change', e => { if (e.target.closest?.('#app form')) ui.formDirty = true; });

// Each module handles its own data-act and data-form values (see click and submit in js/modules/*.js).
const MODS = [uiShell, identityHosts, seasonsSetup, entriesSeeding, auction, fixturesRounds, lineupsJokers, resultsStandings, playoffs, playerStats];

document.addEventListener('click', async e => {
  // Desktop (>= 900px): More tab toggles the floating dropdown menu; mobile keeps the More hub page.
  const moreLink = e.target.closest('#nav-more');
  if (moreLink && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && window.matchMedia?.('(min-width: 900px)').matches) {
    e.preventDefault();
    uiShell.toggleMoreMenu();
    return;
  }
  if (ui.moreOpen) {
    if (e.target.closest('#more-menu a')) uiShell.closeMoreMenu(false);
    else if (!e.target.closest('#more-menu')) uiShell.closeMoreMenu(false);
  }
  // A link to the screen already open (the hash may add "?r=..."): no new history entry. It still leaves the register form.
  const ln = e.target.closest('a[href^="#"]');
  if (ln && ln.getAttribute('href') === location.hash.split('?')[0]) { e.preventDefault(); if (ui.reg) { ui.reg = false; render(); } }
  else if (ln && ui.reg) ui.reg = false;
  const el = e.target.closest('button[data-act]');
  if (!el) return;
  const a = el.dataset.act;
  for (const m of MODS) m.click?.(a, el, e);
});

document.addEventListener('submit', e => {
  const form = e.target, k = form.dataset.form;
  if (!k) return;
  e.preventDefault();
  const v = Object.fromEntries(new FormData(form));
  for (const m of MODS) m.submit?.(k, form, v, e);
});

(async () => {
  try {
    setStore(SUPABASE_URL && SUPABASE_ANON_KEY ? await supabaseStore(SUPABASE_URL, SUPABASE_ANON_KEY) : demoStore());
  } catch (e) {
    $('#app').innerHTML = `<p class="notice bad" role="alert">Could not connect: ${esc(e.message)}</p>`;
    return;
  }
  if (store.demo) $('#foot').innerHTML = `Demo mode: sample data in this browser only. Add the Supabase keys in js/config.js to use the shared league database. <button class="ghost sm" data-act="demoreset">Reset demo data</button>`;
  if (/(?:^|[#&])type=recovery(?:&|$)/.test(location.hash)) ui.resetPw = true;
  // Supabase sends SIGNED_IN again each time the tab comes back. For the person already signed in nothing changed: a boot would empty a half-typed form.
  store.onAuth((ev, email) => {
    if (ev === 'PASSWORD_RECOVERY') ui.resetPw = true;
    if (ev === 'SIGNED_OUT') ui.resetPw = false;
    if (ev === 'SIGNED_IN' && email && me?.email?.toLowerCase() === email.toLowerCase()) return;
    boot();
  });
  addEventListener('hashchange', route);
  addEventListener('keydown', e => { if (e.key === 'Escape' && ui.moreOpen) uiShell.closeMoreMenu(true); });
  addEventListener('resize', () => { if (ui.moreOpen) uiShell.syncMoreMenu(); });
  addEventListener('scroll', () => { if (ui.moreOpen) uiShell.syncMoreMenu(); }, { passive: true });
  // Refresh after 30 s away, but never while a host is editing the rules (it would move the cursor) or has unsaved changes.
  // Unsaved changes also block the refresh, so the saved values under them stay the ones on screen.
  addEventListener('beforeunload', e => { if (pendN()) { e.preventDefault(); e.returnValue = ''; } });
  addEventListener('focus', () => { if (S && !ui.editRules && !ui.formDirty && !pendN() && Date.now() - loadedAt > 30000) reload().then(render).catch(() => {}); });
  boot();
})();
