// Season 1 alignment tests (Phase A + Phase B): migration 027, Lichess play-day date check, demoStore & UI views.
import { PGlite } from '@electric-sql/pglite';
import { JSDOM } from 'jsdom';
import fs from 'fs';
import * as R from '../js/rules.js';
import { demoStore } from '../js/data.js';
import { checkGame } from '../supabase/functions/_shared/lichess-check.js';
import { buildBoard } from '../supabase/functions/_shared/report-core.js';

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };
const err = async (db, sql, p) => { try { if (p) await db.query(sql, p); else await db.exec(sql); return null; } catch (e) { return e.message; } };

// ---------------------------------------------------------------- 1. SQL (PGlite): Migration 027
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
  const mig027 = fs.readFileSync(new URL('../supabase/migrations/027_season1_alignment.sql', import.meta.url), 'utf8');
  ok('db: schema.sql loads cleanly', await err(db, schema) === null);
  ok('db: migration 027 runs twice cleanly (idempotent)', await err(db, mig027) === null);

  const ORG = 'org@x.com';
  await db.exec(`insert into hosts (email, permanent) values ('${ORG}', true)`);
  await as(ORG);

  // League board defaults: 4->4, 6->4, 8->6, 10->8, 12->10; all even 4..team_size allowed
  for (const [sz, wantLb, wantPts] of [
    [4, 4, '4,3.5,3,2.5'],
    [6, 4, '4,3.5,3,2.5'],
    [8, 6, '6,5.5,5,4.5,4,4'],
    [10, 8, '8,7.5,7,6.5,6,5.5,5,4.5'],
    [12, 10, '10,9.5,9,8.5,8,7.5,7,6.5,6,6'],
  ]) {
    const r = (await q("insert into seasons (name, slug, n_teams, team_size, time_control) values ($1,$2,4,$3,'10+5') returning league_boards, board_points, bot_enabled, s_tier_count", ['S' + sz, 's' + sz, sz]))[0];
    ok(`db: team_size ${sz} defaults to ${wantLb} league boards & balanced points, bot_enabled=false`,
      r.league_boards === wantLb && r.board_points.map(Number).join() === wantPts && r.bot_enabled === false && r.s_tier_count === 0,
      JSON.stringify(r));
  }
  ok('db: bot_enabled toggle true -> false on status=completed',
    await err(db, "update seasons set bot_enabled=true where slug='s6'") === null
    && await one("select bot_enabled from seasons where slug='s6'") === true
    && await err(db, "update seasons set status='completed' where slug='s6'") === null
    && await one("select bot_enabled from seasons where slug='s6'") === false);

  // 6-player teams with 6 league boards -> jokersOff in DB
  await db.exec("insert into seasons (name, slug, n_teams, team_size, league_boards, board_min) values ('All6','all6',4,6,6,0)");
  const all6 = await one("select id from seasons where slug='all6'");
  const rRows = [];
  for (let t = 1; t <= 4; t++) for (let k = 0; k < 6; k++) {
    const pid = await one('insert into people (name, lichess, chesscom) values ($1,$2,$3) returning id', [`P${t}_${k}`, `a6_${t}_${k}`, `cc6_${t}_${k}`]);
    await db.query('insert into person_contacts (person_id, email) values ($1,$2)', [pid, k === 0 ? `a6t${t}@x.com` : `a6_${t}_${k}@x.com`]);
    rRows.push({ team: 'Team ' + t, name: `P${t}_${k}`, lichess: `a6_${t}_${k}`, pot: k < 3 ? 'AB'[k % 2] : 'CD'[k % 2], email: `a6_${t}_${k}@x.com`, captain: k === 0 });
  }
  rRows.forEach(r => { if (r.captain) r.email = 'a6t' + r.team.slice(-1) + '@x.com'; });
  {
    const m = await err(db, 'select import_roster($1,$2::jsonb)', [all6, JSON.stringify(rRows)]);
    ok('db: 6x6 roster imported', m === null, String(m));
  }
  const t6 = await q('select id from teams where season_id=$1 order by name', [all6]);
  await db.query('insert into rounds (season_id, round, day1, day2) values ($1,0,current_date + 2,current_date + 3), ($1,1,current_date + 4,current_date + 5)', [all6]);
  const fx0 = await one('insert into fixtures (season_id, round, slot, home_team, away_team) values ($1,0,0,$2,$3) returning id', [all6, t6[0].id, t6[1].id]);
  await db.query('select start_season($1)', [all6]);
  const mem6 = await q("select person_id, pot from season_players where team_id=$1 order by pot, person_id", [t6[0].id]);
  await as('a6t1@x.com');
  ok('db: 6 players on 6 boards (3 A/B + 3 C/D) accepted',
    await err(db, 'select submit_lineup($1,$2,$3::uuid[])', [fx0, t6[0].id, mem6.map(x => x.person_id)]) === null);
  ok('db: jokersOff (6 boards on 6 players) blocks make_substitution',
    /Substitutions are not used when all 6 players play/.test(await err(db, 'select make_substitution($1,$2,0,$3)', [fx0, t6[0].id, mem6[0].person_id]) || ''));

  // Entries privacy, S-tier, base price override & atomic bulk override
  await as(ORG);
  await db.exec("insert into seasons (name, slug, n_teams, team_size) values ('Seeding','sd0',4,4)");
  const sdId = await one("select id from seasons where slug='sd0'");
  await db.query('select set_entries($1, true)', [sdId]);
  const uids = [];
  for (let i = 1; i <= 16; i++) {
    await as(ORG);
    const pid = await one('insert into people (name, lichess, chesscom) values ($1,$2,$3) returning id', [`Seed ${i}`, `sdli${i}`, `sdcc${i}`]);
    await db.query('insert into person_contacts (person_id, email) values ($1,$2)', [pid, `sd${i}@x.com`]);
    uids.push(pid);
    await as(`sd${i}@x.com`);
    await db.query('select join_season($1, $2, false, $3)', [sdId, i <= 4, 'abcdef01']);
  }
  await anon();
  ok('db: entry_list denied to anon', /permission denied/.test(await err(db, 'select * from entry_list($1)', [sdId]) || ''));
  await as('sd2@x.com');
  const pRows = await q('select * from entry_list($1)', [sdId]);
  ok('db: signed-in non-host entry_list masks everything except name, entered_at, is_me',
    pRows.length === 16
    && pRows.every(r => r.name && r.entered_at && r.pos === null && r.person_id === null && r.lichess === null && r.captain_volunteer === null && r.status === null)
    && pRows.filter(r => r.is_me && r.name === 'Seed 2').length === 1);
  await as(ORG);
  const hRows = await q('select * from entry_list($1)', [sdId]);
  ok('db: host entry_list shows full columns including lichess, pos, status',
    hRows.length === 16 && hRows.every(r => r.pos != null && r.lichess && r.status === 'in'));

  await db.query('select set_entries($1, false)', [sdId]);
  await db.query('select seed_save_ratings($1, $2::jsonb)', [sdId, JSON.stringify(uids.map((pid, k) => ({ person_id: pid, li_rapid: 2000 - k * 25 })))]);

  // Base price override with no reason & log = false, then with log = true
  await as('sd1@x.com');
  ok('db: non-host refused seed_set_s_tier', /Only a host/.test(await err(db, 'select seed_set_s_tier($1, 2)', [sdId]) || ''));
  await as(ORG);
  ok('db: host sets s_tier_count = 2', await err(db, 'select seed_set_s_tier($1, 2)', [sdId]) === null && await one('select s_tier_count from seasons where id=$1', [sdId]) === 2);
  const logBefore = await one("select count(*)::int from seed_log where season_id=$1 and action='base_price'", [sdId]);
  ok('db: base price override without log or reason succeeds cleanly',
    await err(db, 'select seed_base_price_override($1, $2, 950000, null, false)', [sdId, uids[0]]) === null
    && await one("select count(*)::int from seed_log where season_id=$1 and action='base_price'", [sdId]) === logBefore
    && Number((await q('select * from seed_table($1) where person_id=$2', [sdId, uids[0]]))[0].base_price) === 950000);
  ok('db: base price override with log = true writes seed_log',
    await err(db, "select seed_base_price_override($1, $2, 925000, 'Promo tier', true)", [sdId, uids[1]]) === null
    && await one("select count(*)::int from seed_log where season_id=$1 and action='base_price'", [sdId]) === logBefore + 1);

  // Atomic bulk override: one bad row rolls back the entire batch
  const bulkFail = await err(db, 'select seed_override_bulk($1, $2::jsonb)', [sdId, JSON.stringify([
    { person_id: uids[2], rating: 2150, reason: 'Solid FIDE proof' },
    { person_id: uids[3], rating: 1900, reason: 'bad' },
  ])]);
  ok('db: seed_override_bulk rejects < 5 char reason and rolls back earlier rows atomically',
    /at least 5 characters/.test(bulkFail || '')
    && await one('select override from season_seeds where season_id=$1 and person_id=$2', [sdId, uids[2]]) === null);
  ok('db: seed_override_bulk updates multiple players at once',
    await one('select seed_override_bulk($1, $2::jsonb)', [sdId, JSON.stringify([
      { person_id: uids[2], rating: 2150, reason: 'Solid FIDE proof' },
      { person_id: uids[3], rating: 2050, reason: 'Coach verification' },
    ])]) === 2
    && await one('select override from season_seeds where season_id=$1 and person_id=$2', [sdId, uids[2]]) === 2150
    && await one('select override from season_seeds where season_id=$1 and person_id=$2', [sdId, uids[3]]) === 2050);

  await su();
}

// ---------------------------------------------------------------- 2. Lichess play-day date validation (non-consecutive day1/day2 + old game)
{
  const exp = buildBoard({
    fixture: { id: 'fx', round: 0, colour: 1, home_team: 'th', away_team: 'ta' },
    season: { time_control: '10+5', league_boards: 4, team_size: 6 },
    round: { round: 0, day1: '2026-12-19', day2: '2026-12-21' }, // gap on Dec 20
    lineups: [
      { team_id: 'th', boards: ['h0', 'h1', 'h2', 'h3'] },
      { team_id: 'ta', boards: ['a0', 'a1', 'a2', 'a3'] },
    ],
    people: [
      { id: 'h0', lichess: 'wuser' }, { id: 'a0', lichess: 'buser' },
    ],
  }, 0);
  const mkG = ts => ({
    id: 'g1234567', variant: 'standard', status: 'mate', winner: 'white',
    createdAt: Date.parse(ts), clock: { initial: 600, increment: 5 },
    players: { white: { user: { id: 'wuser' } }, black: { user: { id: 'buser' } } },
  });
  ok('checkGame: game on play day 1 accepted', checkGame(mkG('2026-12-19T10:00:00Z'), exp).ok === true);
  ok('checkGame: game on play day 2 (22:30 IST = 17:00 UTC) accepted', checkGame(mkG('2026-12-21T17:00:00Z'), exp).ok === true);
  ok('checkGame: game on gap day between day 1 and day 2 refused',
    /not played on play day 1 or play day 2/.test(checkGame(mkG('2026-12-20T12:00:00Z'), exp).reason || ''));
  ok('checkGame: old game from past week refused',
    checkGame(mkG('2026-12-12T12:00:00Z'), exp).ok === false);
  ok('checkGame: game after 23:00 IST cutoff on play day 2 refused',
    checkGame(mkG('2026-12-21T17:35:00Z'), exp).ok === false);
}

// ---------------------------------------------------------------- 3. demoStore & UI (JSDOM) checks
{
  const mem = new Map();
  globalThis.localStorage = { getItem: k => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k) };

  const prev = { window: globalThis.window, document: globalThis.document, location: globalThis.location, history: globalThis.history };
  const dom = new JSDOM('<!doctype html><html><body><div id="top"></div><nav id="nav"></nav><main id="app"></main><footer id="foot"></footer></body></html>', { url: 'https://example.org/#/season-2/home' });
  try {
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.location = dom.window.location;
    globalThis.history = dom.window.history;

    const { setStore, setLG, setS, setMe, setSeasons, setHosts, setEN, setSD, setVV } = await import('../js/modules/state.js');
    const { ui } = await import('../js/modules/core.js');
    const { header, vHome, defaultRules } = await import('../js/modules/ui-shell.js');
    const { vRegister, vResetPassword } = await import('../js/modules/identity-hosts.js');
    const { entrantList, potPill, seedTableHtml, seedBox } = await import('../js/modules/entries-seeding.js');
    const { vTeam } = await import('../js/modules/lineups-jokers.js');
    const { vSetup } = await import('../js/modules/seasons-setup.js');

    const st = demoStore();
    setStore(st);
    setHosts([]);

    // Password reset view
    const rpHtml = vResetPassword();
    ok('ui: vResetPassword renders New password & Confirm password fields',
      rpHtml.includes('data-form="resetpw"') && rpHtml.includes('name="password"') && rpHtml.includes('name="confirm"'));

    // Register form includes Password + Confirm password (and no magic-link text)
    setMe(null);
    const regHtml = vRegister();
    ok('ui: vRegister uses email + password instead of magic link',
      regHtml.includes('type="password"') && regHtml.includes('name="confirm"') && !regHtml.includes('email me the link'));

    // Header Sign-in bar: email + password + Forgot password
    st.setActAs('guest');
    const sAll = await st.listSeasons();
    const s2 = sAll.find(s => s.slug === 'season-2');
    const L2 = await st.loadSeason(s2.id);
    setSeasons(sAll.map(s => (s.status === 'setup' ? { ...s, entries_open: false } : s)));
    setLG(L2); setS(L2);
    // Simulate non-demo signinBar check via temporarily toggling st.demo flag for render inspection
    st.demo = false;
    ui.signinOpen = true; ui.forgotPw = false;
    header();
    const signBarHtml = document.getElementById('top').innerHTML;
    ok('ui: signinBar renders Email + Password + Forgot password button',
      signBarHtml.includes('data-form="signin"') && signBarHtml.includes('type="password"') && signBarHtml.includes('data-act="forgottoggle"'));
    ui.forgotPw = true;
    header();
    ok('ui: Forgot password toggle switches bar to reset email form',
      document.getElementById('top').innerHTML.includes('data-form="forgotpw"') && document.getElementById('top').innerHTML.includes('Send password reset link') && document.getElementById('top').innerHTML.includes('register first'));
    st.demo = true; ui.signinOpen = false; ui.forgotPw = false;

    // Signed-out visitor sees ONLY About SPL + Register/Sign in (no season status or closed registration leaked)
    const homeVisitor = vHome();
    ok('ui: Home renders About SPL story mentioning WhatsApp', homeVisitor.includes('About SPL') && homeVisitor.includes('WhatsApp'));
    ok('ui: Signed-out visitor Home hides season status and invites registration',
      !homeVisitor.includes(L2.season.name) && homeVisitor.includes('Register as a player') && !homeVisitor.includes('Registration closed'));
    // Signed-in admin (not on a team, no personId) sees disabled Registration closed card when no season is open
    st.setActAs('admin'); setMe(await st.me());
    const homeClosed = vHome();
    ok('ui: Signed-in Home shows disabled Registration closed card when no season is open',
      homeClosed.includes('Registration closed') && homeClosed.includes('Keep checking periodically') && homeClosed.includes('disabled aria-disabled="true"'));
    st.setActAs('guest'); setMe(null);

    // Signed-out entrantList is hidden; signed-in non-host sees ONLY name + Registered (IST); host sees full columns
    const pDemo1 = st.people().find(p => p.name === 'Demo Player 1');
    const s4 = sAll.find(s => s.slug === 'season-4');
    st.setActAs(pDemo1.id);
    const maskedEntries = await st.entryList(s4.id);
    ok('demoStore: non-host entryList returns masked fields only',
      maskedEntries.length === 56 && maskedEntries.every(r => r.lichess === null && r.pos === null && r.status === null && r.name && r.entered_at));
    setLG(await st.loadSeason(s4.id)); setS(await st.loadSeason(s4.id));
    setMe(null); setEN({ list: maskedEntries, mine: null, hash: '' });
    ok('ui: signed-out entrantList is empty', entrantList() === '');
    setMe(await st.me());
    const pListHtml = entrantList();
    ok('ui: non-host entrantList shows Name and Registered (IST) only',
      pListHtml.includes('<th>Name</th><th>Registered (IST)</th>') && !pListHtml.includes('Lichess') && !pListHtml.includes('Volunteer') && !pListHtml.includes('Status'));
    st.setActAs('admin'); setMe(await st.me());
    setEN({ list: await st.entryList(s4.id), mine: null, hash: '' });
    const hListHtml = entrantList();
    ok('ui: host entrantList shows full columns', hListHtml.includes('<th>#</th>') && hListHtml.includes('Lichess') && hListHtml.includes('Volunteer') && hListHtml.includes('Status'));

    // Seeding UI: S-tier badge + base price override + bulk override
    ok('ui: potPill renders S pill inside Pot A when s_tier=true',
      potPill({ pot: 'A', s_tier: true }).includes('stier') && !potPill({ pot: 'B', s_tier: true }).includes('stier'));
    const tbl = await st.seedTable(s4.id);
    ui.seedOv = tbl[0].person_id;
    ui.seedBulk = true;
    setSD({ table: tbl, teams: [], check: [], offsets: null, log: [] });
    const sBoxHtml = seedBox();
    ok('ui: Setup Seeding shows S-tier input, Base price override form (optional reason & log checkbox), and Bulk override form',
      sBoxHtml.includes('name="stier"') && sBoxHtml.includes('data-form="seedbp"') && sBoxHtml.includes('name="log"') && sBoxHtml.includes('data-form="seedbulkov"'));
    ui.seedOv = null; ui.seedBulk = false;

    // Post-auction (teams exist, 0 fixtures): Home cards + My team shows Rename & VC immediately
    const postAu = await st.createSeason({ name: 'Post Auction', slug: 'post-au', n_teams: 4, team_size: 6, board_min: 0 });
    const r4 = [];
    for (let t = 1; t <= 4; t++) for (let k = 0; k < 6; k++) r4.push({
      team: 'Team ' + t, name: `PA${t}_${k}`, lichess: `pa${t}_${k}`, pot: k < 3 ? 'AB'[k % 2] : 'CD'[k % 2],
      email: `pa${t}_${k}@x.com`, captain: k === 0, telegram: '', chesscom: '',
    });
    await st.importRoster(postAu.id, r4);
    const Lpa = await st.loadSeason(postAu.id);
    setSeasons(await st.listSeasons());
    setLG(Lpa); setS(Lpa);
    setVV(Object.fromEntries(Lpa.teams.map(t => [t.id, []])));
    const capId = Lpa.teams[0].captainId;
    st.setActAs(capId); setMe(await st.me());
    const capHome = vHome();
    ok('ui: Home shows captain Rename & VC prompt immediately after auction', capHome.includes('Rename your team') && capHome.includes('vice-captain'));
    const teamHtml = vTeam();
    ok('ui: My team works before fixtures exist and renders Squad, Rename team, and Vice-captain',
      teamHtml.includes('Squad') && teamHtml.includes('Rename team') && teamHtml.includes('Vice-captain'));
    st.setActAs('admin'); setMe(await st.me());
    const hostHome = vHome();
    ok('ui: Home shows host optional mock-rounds nudge immediately after auction', hostHome.includes('Optional: run mock rounds'));

    // Setup bot toggle & hidden Joker/Subs when league_boards === team_size
    const s66 = await st.createSeason({ name: 'SixSix', slug: 'six-six', n_teams: 4, team_size: 6, league_boards: 6, board_min: 0 });
    const L66 = await st.loadSeason(s66.id);
    setLG(L66); setS(L66);
    const setupHtml = vSetup();
    ok('ui: Setup shows Telegram bot card with Start bot button and hides jokers when leagueBoards = teamSize',
      setupHtml.includes('id="su-bot"') && setupHtml.includes('data-act="bottoggle"') && setupHtml.includes('no Joker, no 3 C/D option and no substitutions') && defaultRules().includes('no Joker, no 3 C/D option'));

    await st.updateSeason(s66.id, { bot_enabled: true });
    ok('demoStore: bot_enabled toggled true on active/setup', (await st.loadSeason(s66.id)).season.botEnabled === true);
    await st.updateSeason(s66.id, { status: 'completed' });
    ok('demoStore: bot_enabled stops automatically when season completes', (await st.listSeasons()).find(x => x.id === s66.id).bot_enabled === false);
  } finally {
    dom.window.close();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k]; else globalThis[k] = v;
    }
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
