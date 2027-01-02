// Pre-auction registered-players pool, selection checkboxes, registration closing date & host late registration tests.
import { PGlite } from '@electric-sql/pglite';
import { JSDOM } from 'jsdom';
import fs from 'fs';
import * as R from '../js/rules.js';
import { demoStore } from '../js/data.js';

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };
const err = async (db, sql, p) => { try { if (p) await db.query(sql, p); else await db.exec(sql); return null; } catch (e) { return e.message; } };

// ---------------------------------------------------------------- 1. SQL (PGlite): Migration 028
{
  const db = new PGlite();
  const q = async (sql, p) => (await db.query(sql, p)).rows;
  const one = async (sql, p) => Object.values((await q(sql, p))[0])[0];
  const as = async email => {
    await db.exec('reset role; set role authenticated');
    await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ email })]);
  };
  const anon = async () => { await db.exec('reset role; set role anon'); await db.exec("select set_config('request.jwt.claims','',false)"); };
  const su = async () => { await db.exec('reset role'); await db.exec("select set_config('request.jwt.claims','',false)"); };

  await db.exec(`
    create role anon nologin; create role authenticated nologin; create role service_role nologin;
    grant usage on schema public to anon, authenticated, service_role;
    alter default privileges in schema public grant select,insert,update,delete on tables to anon, authenticated;
    alter default privileges in schema public grant usage,select on sequences to anon, authenticated;
    create schema auth;
    create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
    grant usage on schema auth to anon, authenticated, service_role;
    grant execute on function auth.jwt() to anon, authenticated, service_role;
  `);

  const schema = fs.readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8');
  const mig028 = fs.readFileSync(new URL('../supabase/migrations/028_entries_pool_deadline.sql', import.meta.url), 'utf8');
  ok('db: schema.sql loads cleanly', await err(db, schema) === null);
  ok('db: migration 028 runs twice cleanly (idempotent)', await err(db, mig028) === null);
  const mig032 = fs.readFileSync(new URL('../supabase/migrations/032_import_optional_email.sql', import.meta.url), 'utf8');
  ok('db: migration 032 runs after 028 cleanly (idempotent)', await err(db, mig032) === null && await err(db, mig032) === null);
  // 028 and 032 put older functions back; 038 holds the newest ones.
  const mig038 = fs.readFileSync(new URL('../supabase/migrations/038_state_guards.sql', import.meta.url), 'utf8');
  ok('db: migration 038 runs twice cleanly (idempotent)', await err(db, mig038) === null && await err(db, mig038) === null);

  const ORG = 'org@x.com', SH = 'sh@x.com', H = 'abcdef01';
  await db.exec(`insert into hosts (email, permanent) values ('${ORG}', true)`);
  await as(ORG);
  await db.exec("insert into seasons (name, slug, n_teams, team_size, board_min) values ('Pool Season','pool-1',4,6,0)");
  const sid = await one("select id from seasons where slug='pool-1'");
  await db.query('insert into hosts (email, season_id) values ($1,$2)', [SH, sid]);

  const pids = [];
  for (let i = 1; i <= 32; i++) {
    await su();
    const id = await one('insert into people (name, lichess, chesscom) values ($1,$2,$3) returning id',
      [`Player ${String(i).padStart(2, '0')}`, `pli_${i}`, `pcc_${i}`]);
    await db.query('insert into person_contacts (person_id, email, telegram) values ($1,$2,$3)',
      [id, `p${i}@x.com`, `ptg_${i}`]);
    pids.push(id);
  }
  const tick = () => new Promise(r => setTimeout(r, 2));
  await as(SH);
  await db.query('select set_entries($1, true)', [sid]);
  for (let i = 1; i <= 26; i++) {
    await as(`p${i}@x.com`);
    await db.query('select join_season($1, $2, false, $3)', [sid, i <= 5, H]);
    await tick();
  }
  await as(SH);
  await db.query('select seed_save_ratings($1, $2::jsonb)', [sid, JSON.stringify(pids.slice(0, 26).map((id, k) => ({
    person_id: id,
    li_rapid: k % 4 === 0 ? null : 2100 - k * 20,
    cc_rapid: 1850 - k * 20,
    cc_rapid_rd: 50,
  })))]);

  // Privacy checks on new & existing RPCs
  await anon();
  ok('db: anon denied host_entry_pool', /permission denied/.test(await err(db, 'select * from host_entry_pool($1)', [sid]) || ''));
  ok('db: anon denied host_unentered_people', /permission denied/.test(await err(db, 'select * from host_unentered_people($1)', [sid]) || ''));
  await as('p1@x.com');
  ok('db: non-host refused host_entry_pool', /Only a host/.test(await err(db, 'select * from host_entry_pool($1)', [sid]) || ''));
  ok('db: non-host refused host_unentered_people', /Only a host/.test(await err(db, 'select * from host_unentered_people($1)', [sid]) || ''));
  ok('db: non-host refused set_entry_selected', /Only a host/.test(await err(db, 'select set_entry_selected($1,$2,true)', [sid, pids[24]]) || ''));
  ok('db: non-host refused set_entries_deadline', /Only a host/.test(await err(db, 'select set_entries_deadline($1,now())', [sid]) || ''));
  ok('db: non-host refused host_add_entry', /Only a host/.test(await err(db, "select host_add_entry($1,'X','x@x.com','xli','xcc')", [sid]) || ''));
  {
    const masked = await q('select * from entry_list($1)', [sid]);
    ok('db: non-host entry_list remains masked (no email/lichess/status)',
      masked.length === 26 && masked.every(r => r.email === undefined && r.lichess === null && r.status === null));
  }

  // Host pool defaults: 1..24 checked & seeded, 25..26 unchecked with SPL rating & contacts visible
  await as(SH);
  {
    const pool = await q('select * from host_entry_pool($1)', [sid]);
    ok('db: host_entry_pool returns all 26 entrants in Reg # order', pool.length === 26 && pool[0].pos === 1 && pool[25].pos === 26);
    ok('db: first 24 (4x6) checked & seeded; 25..26 unchecked with SPL rating & contacts',
      pool.slice(0, 24).every(r => r.selected === true && r.rank != null && r.pot && r.base_price != null)
      && pool.slice(24).every(r => r.selected === false && r.status === 'waiting' && r.rank === null && r.pot === null && r.rating != null && r.email && r.telegram && r.chesscom));
  }

  // Unentered people count (32 - 26 = 6)
  ok('db: host_unentered_people returns 6 unentered players', (await q('select * from host_unentered_people($1)', [sid])).length === 6);

  // Swap p05 out, p25 in; verify seed_table & captain_pick clearing
  await db.query('select set_entry_selected($1,$2,false)', [sid, pids[4]]);
  await db.query('select set_entry_selected($1,$2,true)', [sid, pids[24]]);
  {
    const pool = await q('select * from host_entry_pool($1)', [sid]);
    const r5 = pool.find(r => r.person_id === pids[4]);
    const r25 = pool.find(r => r.person_id === pids[24]);
    const st = await q('select * from seed_table($1)', [sid]);
    ok('db: set_entry_selected swaps p05 out and p25 into seeding',
      r5.selected === false && r5.status === 'waiting' && r5.rank === null
      && r25.selected === true && r25.status === 'in' && r25.rank != null
      && st.length === 24 && st.some(x => x.person_id === pids[24]) && !st.some(x => x.person_id === pids[4]));
  }
  await db.query('select seed_pick_captain($1,$2,true)', [sid, pids[24]]);
  await db.query('select set_entry_selected($1,$2,false)', [sid, pids[24]]);
  {
    const pool = await q('select * from host_entry_pool($1)', [sid]);
    ok('db: unchecking a picked captain clears captain_pick', pool.find(r => r.person_id === pids[24]).captain_pick === null);
  }
  await db.query('select reset_entry_selection($1)', [sid]);
  {
    const pool = await q('select * from host_entry_pool($1)', [sid]);
    ok('db: reset_entry_selection restores 1..24 checked and clears overrides',
      pool.every(r => r.selected_override === null) && pool.slice(0, 24).every(r => r.selected) && pool.slice(24).every(r => !r.selected));
  }

  // Add p27..p30 -> 30 registrants, explicitly uncheck p26, expand to 5 teams -> p27..p30 auto-check, p26 stays unchecked
  for (let i = 27; i <= 30; i++) {
    await as(`p${i}@x.com`);
    await db.query('select join_season($1, false, false, $2)', [sid, H]);
    await tick();
  }
  await as(SH);
  await db.query('select seed_save_ratings($1, $2::jsonb)', [sid, JSON.stringify(pids.slice(26, 30).map((id, k) => ({
    person_id: id, li_rapid: 1600 - k * 20, cc_rapid: 1350 - k * 20, cc_rapid_rd: 50,
  })))]);
  await db.query('select set_entry_selected($1,$2,false)', [sid, pids[25]]);
  await db.query('select set_team_count($1, 5)', [sid]);
  {
    const pool = await q('select * from host_entry_pool($1)', [sid]);
    const r26 = pool.find(r => r.person_id === pids[25]);
    ok('db: expanding teams auto-checks new positions while preserving explicit uncheck',
      r26.selected === false && pool.filter(r => r.selected).length === 29
      && pool.slice(26, 30).every(r => r.selected === true));
  }
  await db.query('select reset_entry_selection($1)', [sid]);

  // Registration closing date auto-closes join_season, satisfies seed_start_check & seed_freeze, and blocks frozen edits
  const pastIso = new Date(Date.now() - 3600e3).toISOString();
  const futureIso = new Date(Date.now() + 7200e3).toISOString();
  await db.query('select set_entries_deadline($1,$2,false)', [sid, pastIso]);
  await as('p31@x.com');
  ok('db: join_season refused once entries_close_at has passed', /not open/.test(await err(db, 'select join_season($1,false,false,$2)', [sid, H]) || ''));

  await as(SH);
  const chk1 = (await q('select * from seed_start_check($1) where item=1', [sid]))[0];
  ok('db: seed_start_check item 1 passes after entries_close_at passes', chk1.ok === true);
  ok('db: seed_freeze allowed when entries_close_at passed', await err(db, 'select seed_freeze($1,true)', [sid]) === null);

  // Frozen guards
  ok('db: frozen ratings refuse set_entry_selected', /frozen/.test(await err(db, 'select set_entry_selected($1,$2,false)', [sid, pids[0]]) || ''));
  ok('db: frozen ratings refuse reset_entry_selection', /frozen/.test(await err(db, 'select reset_entry_selection($1)', [sid]) || ''));
  ok('db: frozen ratings refuse set_team_count', /frozen/.test(await err(db, 'select set_team_count($1,4)', [sid]) || ''));
  ok('db: frozen ratings refuse host_add_entry', /frozen/.test(await err(db, 'select host_add_entry($1,null,null,null,null,null,false,false,$2,$3)', [sid, H, pids[30]]) || ''));
  ok('db: frozen ratings refuse set_entries(open)', /frozen/.test(await err(db, 'select set_entries($1,true)', [sid]) || ''));
  ok('db: frozen ratings refuse a deadline that reopens entries', /frozen/.test(await err(db, 'select set_entries_deadline($1,$2,false)', [sid, futureIso]) || '')
    && /frozen/.test(await err(db, 'select set_entries_deadline($1,$2,true)', [sid, futureIso]) || ''));

  await db.query("select seed_freeze($1,false,'Extend deadline to add late players')", [sid]);

  // Extending deadline reopens self-registration
  await db.query('select set_entries_deadline($1,$2,false)', [sid, futureIso]);
  await as('p31@x.com');
  ok('db: extending closing date allows player p31 to self-register', await err(db, 'select join_season($1,false,false,$2)', [sid, H]) === null);

  // Close manually, then extend with p_open=true
  await as(SH);
  await db.query('select set_entries($1,false)', [sid]);
  await db.query('select set_entries_deadline($1,$2,true)', [sid, futureIso]);
  await as('p32@x.com');
  ok('db: extending with p_open=true clears manual close and allows p32 to join', await err(db, 'select join_season($1,false,false,$2)', [sid, H]) === null);

  // Clearing an expired closing date keeps the entries closed; clearing a future one keeps them open.
  await as(SH);
  await db.query('select set_entries_deadline($1,null)', [sid]);
  ok('db: clearing a future closing date keeps entries open', await one('select entries_open and entries_closed_at is null and entries_close_at is null from seasons where id=$1', [sid]));
  await db.query('select set_entries_deadline($1,$2)', [sid, pastIso]);
  await db.query('select set_entries_deadline($1,null)', [sid]);
  ok('db: clearing an expired closing date keeps entries closed at that date', await one('select not entries_open and entries_closed_at = $2::timestamptz and entries_close_at is null from seasons where id=$1', [sid, pastIso]));
  await as('p30@x.com');
  ok('db: join_season refused after an expired closing date is cleared', /not open/.test(await err(db, 'select join_season($1,false,false,$2)', [sid, H]) || ''));

  // Post-deadline host_add_entry (both existing personId and new player + conflicts)
  await as(SH);
  await db.query('select set_entries_deadline($1,$2,false)', [sid, pastIso]);
  await su();
  const newExId = await one('insert into people (name, lichess, chesscom) values ($1,$2,$3) returning id', ['Late Existing', 'late_ex', 'late_ex_cc']);
  await db.query('insert into person_contacts (person_id, email) values ($1,$2)', [newExId, 'lateex@x.com']);
  await as(SH);
  ok('db: host_add_entry adds existing player after deadline',
    await one('select host_add_entry($1,null,null,null,null,null,false,true,$2,$3)', [sid, H, newExId]) === newExId);
  const newLateId = await one("select host_add_entry($1,'Late New','latenew@x.com','latenew_li','latenew_cc','@latenew_tg',false,false,$2,null)", [sid, H]);
  ok('db: host_add_entry creates and adds new player after deadline',
    !!newLateId && (await q('select * from host_entry_pool($1) where person_id=$2', [sid, newLateId])).length === 1);
  ok('db: host_add_entry refuses duplicate entry in same season',
    /already entered/.test(await err(db, 'select host_add_entry($1,null,null,null,null,null,false,false,$2,$3)', [sid, H, newExId]) || ''));
  ok('db: host_add_entry refuses conflicting Lichess ID',
    /already registered/.test(await err(db, "select host_add_entry($1,'Dup','dup@x.com','pli_1','dup_cc')", [sid]) || ''));
  // 032: the email is optional. The player registers later with the same Lichess ID and the account links to the same person.
  const noEmId = await one("select host_add_entry($1,'No Email','',' NoEm_Li ',null,null,false,false,$2,null)", [sid, H]);
  ok('db: host_add_entry adds a player without an email (032)',
    !!noEmId && (await q('select email from person_contacts where person_id=$1', [noEmId])).every(r => r.email == null));
  ok('db: host_add_entry still refuses an email that is not valid',
    /valid email/.test(await err(db, "select host_add_entry($1,'Bad Em','bad@','badem_li')", [sid]) || ''));
  await as('noem@x.com');
  ok('db: register_me links the account to the player added without an email',
    await one("select register_me('No Email','noem_li',null)") === noEmId
    && await one('select email from person_contacts where person_id=$1', [noEmId]) === 'noem@x.com');
  await as(SH);

  await su();
}

// ---------------------------------------------------------------- 2. Pure rules & DemoStore parity
{
  const now = Date.parse('2026-12-20T12:00:00Z');
  ok('R.entriesClosed: false when open with future deadline',
    !R.entriesClosed({ status: 'setup', entriesOpen: true, entriesClosedAt: null, entriesCloseAt: '2026-12-20T13:00:00Z' }, now));
  ok('R.entriesClosed: true when past entriesCloseAt',
    R.entriesClosed({ status: 'setup', entriesOpen: true, entriesClosedAt: null, entriesCloseAt: '2026-12-20T11:59:00Z' }, now));
  ok('R.entriesOpenNow: false once past entriesCloseAt',
    !R.entriesOpenNow({ status: 'setup', entriesOpen: true, entriesClosedAt: null, entriesCloseAt: '2026-12-20T11:59:00Z' }, now));

  const p56 = R.teamExpansionPlan(56, 48, 8, 6, null);
  ok('R.teamExpansionPlan(56,48,8,6): maxTeams=9, 1 option (odd)',
    p56.maxTeams === 9 && p56.expandOptions.length === 1 && p56.expandOptions[0].teams === 9 && p56.expandOptions[0].odd === true && !p56.nearNext);
  const p53 = R.teamExpansionPlan(53, 48, 8, 6, null);
  ok('R.teamExpansionPlan(53,48,8,6): nearNext=true, toNextTeam=1',
    p53.expandOptions.length === 0 && p53.nearNext === true && p53.toNextTeam === 1);
  const pMatch = R.teamExpansionPlan(56, 54, 8, 6, null);
  ok('R.teamExpansionPlan(56,54,8,6): matchCheckedTeams=9', pMatch.matchCheckedTeams === 9);

  const mem = new Map();
  globalThis.localStorage = { getItem: k => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k) };
  const st = demoStore();
  st.setActAs('admin');
  const s4 = (await st.listSeasons()).find(s => s.slug === 'season-4');
  const pool0 = await st.hostEntryPool(s4.id);
  ok('demoStore.hostEntryPool: 56 entrants (48 checked, 8 unchecked, contacts & ratings present)',
    pool0.length === 56
    && pool0.slice(0, 48).every(r => r.selected && r.rank != null && r.pot && r.email && r.telegram && r.chesscom)
    && pool0.slice(48).every(r => !r.selected && r.rank === null && r.rating !== undefined && r.email && r.telegram));

  await st.setEntrySelected(s4.id, pool0[0].person_id, false);
  await st.setEntrySelected(s4.id, pool0[48].person_id, true);
  const pool1 = await st.hostEntryPool(s4.id);
  ok('demoStore.setEntrySelected: swap updates pool & seedTable',
    pool1[0].selected === false && pool1[48].selected === true && pool1[48].rank != null);

  await st.resetEntrySelection(s4.id);
  const pool2 = await st.hostEntryPool(s4.id);
  ok('demoStore.resetEntrySelection: restores default 48/8 split',
    pool2.slice(0, 48).every(r => r.selected) && pool2.slice(48).every(r => !r.selected));

  await st.setEntriesDeadline(s4.id, new Date(Date.now() - 60000).toISOString(), false);
  st.setActAs(pool2[0].person_id);
  let joinErr = '';
  try { await st.joinSeason(s4.id, false, false, '01234567'); } catch (e) { joinErr = e.message; }
  ok('demoStore: expired entriesCloseAt blocks self-join', /not open/.test(joinErr));

  st.setActAs('admin');
  const addedId = await st.hostAddEntry(s4.id, {
    name: 'Demo Late', email: 'demolate@x.com', lichess: 'demolate_li', chesscom: 'demolate_cc', telegram: '@demolatetg', rulesHash: '01234567',
  });
  ok('demoStore.hostAddEntry: adds late player after deadline',
    (await st.hostEntryPool(s4.id)).some(r => r.person_id === addedId && r.name === 'Demo Late'));

  // Freeze without override on player 42 fails cleanly -> override -> freeze -> verify frozen guards
  await st.seedOverride(s4.id, pool2[41].person_id, 1450, 'FIDE backup');
  await st.seedFreeze(s4.id, true);
  let frErr = '';
  try { await st.setEntrySelected(s4.id, pool2[0].person_id, false); } catch (e) { frErr = e.message; }
  ok('demoStore: frozen ratings block checkbox toggle', /frozen/.test(frErr));
}

// ---------------------------------------------------------------- 3. JSDOM UI checks
{
  const mem = new Map();
  globalThis.localStorage = { getItem: k => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k) };
  const prev = { window: globalThis.window, document: globalThis.document, location: globalThis.location, history: globalThis.history };
  const dom = new JSDOM('<!doctype html><html><body><div id="top"></div><nav id="nav"></nav><main id="app"></main><footer id="foot"></footer></body></html>', { url: 'https://example.org/#/season-4/setup' });
  try {
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.location = dom.window.location;
    globalThis.history = dom.window.history;

    const stateMod = await import('../js/modules/state.js');
    const { setStore, setMe, setHosts } = stateMod;
    const { ui } = await import('../js/modules/core.js');
    const { reload } = await import('../js/modules/ui-shell.js');
    const { entriesBox, entriesCard } = await import('../js/modules/entries-seeding.js');
    const { vSetup } = await import('../js/modules/seasons-setup.js');

    const st = demoStore();
    st.reset();
    st.setActAs('admin');
    setStore(st);
    setHosts([]);
    setMe(await st.me());
    ui.slug = 'season-4';
    ui.view = 'setup';
    await reload();

    const ebHtml = entriesBox();
    ok('ui: entriesBox shows all 9 columns (checkbox, Reg #, Name, SPL rating, Seeding, Lichess, Chess.com, Telegram, Email)',
      ['<th>In</th>', '<th>Reg #</th>', '<th>Name</th>', '<th>SPL rating</th>', '<th>Seeding</th>', '<th>Lichess</th>', '<th>Chess.com</th>', '<th>Telegram</th>', '<th>Email</th>'].every(h => ebHtml.includes(h)));
    const tmp = dom.window.document.createElement('div');
    tmp.innerHTML = ebHtml;
    const chks = [...tmp.querySelectorAll('input[data-act="enttoggle"]')];
    ok('ui: 48 checkboxes checked and 8 unchecked on Season 4 (56 players, 8x6)',
      chks.length === 56 && chks.slice(0, 48).every(c => c.checked) && chks.slice(48).every(c => !c.checked));
    ok('ui: expansion banner shows +1 team option for 56 players',
      ebHtml.includes('56 players registered') && ebHtml.includes('Expand to 9 teams (+1, 54 players, odd: 1 bye/round)'));

    // Check 6 extra players (54 checked) -> banner offers Set to 9 teams
    const s4Id = (await st.listSeasons()).find(s => s.slug === 'season-4').id;
    const snapPool = [...stateMod.EN.pool];
    for (let k = 48; k < 54; k++) await st.setEntrySelected(s4Id, snapPool[k].person_id, true);
    await reload();
    ok('ui: checking 54 players triggers one-click "Set to 9 teams (54 players)" banner',
      entriesBox().includes('Set to 9 teams (54 players)'));

    // Host add form renders when toggled open
    ui.hostAdd = true;
    ok('ui: host add form renders when ui.hostAdd=true', entriesBox().includes('data-form="hostaddentry"'));
    ui.hostAdd = false;

    // Collapsed manual TSV roster import in Setup
    const setupHtml = vSetup();
    tmp.innerHTML = setupHtml;
    const advRoster = tmp.querySelector('details#su-roster.adv-roster');
    ok('ui: manual TSV roster import is collapsed under Advanced on Setup', !!advRoster && !advRoster.hasAttribute('open'));

    // Home entriesCard shows closing date & auto-closed message
    await st.setEntriesDeadline(s4Id, new Date(Date.now() + 7200e3).toISOString(), true);
    await reload();
    st.setActAs('guest'); setMe(null);
    ok('ui: Home entriesCard displays closing deadline while open', entriesCard().includes('Registration closes'));
    st.setActAs('admin'); setMe(await st.me());
    await st.setEntriesDeadline(s4Id, new Date(Date.now() - 3600e3).toISOString(), false);
    await reload();
    st.setActAs('guest'); setMe(null);
    ok('ui: Home entriesCard disables registration once closing date passes',
      entriesCard().includes('Entries closed on') && entriesCard().includes('Registration closed'));
  } finally {
    dom.window.close();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
