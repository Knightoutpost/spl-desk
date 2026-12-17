// Regression tests for QA fixes: empty-DB #//seasons crash, playing hosts in captain/VC pickers (migration 029), and mobile compact Result header nowrap.
import { PGlite } from '@electric-sql/pglite';
import { JSDOM } from 'jsdom';
import fs from 'fs';
import { demoStore } from '../js/data.js';

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };
const err = async (db, sql, p) => { try { if (p) await db.query(sql, p); else await db.exec(sql); return null; } catch (e) { return e.message; } };

// ---------------------------------------------------------------- 1. SQL (PGlite): Migration 029 season_host_ids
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
  const mig029 = fs.readFileSync(new URL('../supabase/migrations/029_playing_host_ids.sql', import.meta.url), 'utf8');
  ok('db: schema.sql loads cleanly', await err(db, schema) === null);
  ok('db: migration 029 runs twice cleanly (idempotent)', await err(db, mig029) === null);

  const ORG = 'org@x.com';
  await db.exec(`insert into hosts (email, permanent) values ('${ORG}', true)`);
  await as(ORG);
  await db.exec("insert into seasons (name, slug, board_min, n_teams) values ('S1','s1',0,4), ('S2','s2',0,4)");
  const s1 = await one("select id from seasons where slug='s1'");
  const s2 = await one("select id from seasons where slug='s2'");

  // Non-playing season host for S1, plus a player who hosts S2 only.
  await db.query('insert into hosts (email, season_id) values ($1,$2)', ['np_sh@x.com', s1]);
  await db.query('insert into hosts (email, season_id) values ($1,$2)', ['a1_4@x.com', s2]);

  // 4 teams of 6 in S1: a1_3 is S1 playing season host, a2_6 is playing organizer, a1_4 is S2-only host.
  const rows = [];
  for (let t = 1; t <= 4; t++) {
    for (let k = 1; k <= 6; k++) {
      rows.push({
        team: 'Team ' + t,
        name: `a${t}_${k}`,
        lichess: `a${t}_${k}`,
        pot: ['A', 'B', 'A', 'C', 'D', 'C'][k - 1],
        email: t === 2 && k === 6 ? ORG : `a${t}_${k}@x.com`,
        captain: k === 1,
        vice: false,
        host: t === 1 && k === 3,
      });
    }
  }
  await err(db, 'select import_roster($1,$2::jsonb)', [s1, JSON.stringify(rows)]).then(e => ok('db: import_roster succeeds', e === null, e || ''));
  await su();

  const pid = async li => one('select id from people where lichess=$1', [li]);
  const playingSeasonHostId = await pid('a1_3');
  const playingOrganizerId = await pid('a2_6');
  const expected = [playingSeasonHostId, playingOrganizerId].sort();

  await anon();
  ok('db: anon denied season_host_ids',
    /permission denied/.test(await err(db, 'select * from season_host_ids($1)', [s1]) || ''));

  await as('a1_1@x.com');
  {
    const got = await q('select * from season_host_ids($1)', [s1]);
    const ids = got.map(r => r.person_id).sort();
    const keysOnlyPersonId = got.length > 0 && got.every(r => Object.keys(r).length === 1 && 'person_id' in r);
    ok('db: captain receives exact playing host IDs for S1 without emails or non-playing/other-season hosts',
      keysOnlyPersonId && JSON.stringify(ids) === JSON.stringify(expected), JSON.stringify(got));
  }

  await as(ORG);
  {
    const got = await q('select * from season_host_ids($1)', [s1]);
    const ids = got.map(r => r.person_id).sort();
    ok('db: organizer receives same exact playing host IDs for S1',
      JSON.stringify(ids) === JSON.stringify(expected), JSON.stringify(got));
  }

  await su();
}

// ---------------------------------------------------------------- 2 & 3. JSDOM UI checks + DemoStore parity
{
  const mem = new Map();
  globalThis.localStorage = { getItem: k => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k) };
  const prev = { window: globalThis.window, document: globalThis.document, location: globalThis.location, history: globalThis.history, CSS: globalThis.CSS };
  const dom = new JSDOM('<!doctype html><html><body><div id="top"></div><nav id="nav"></nav><main id="app"></main><footer id="foot"></footer></body></html>', { url: 'https://example.org/#//seasons' });
  try {
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.location = dom.window.location;
    globalThis.history = dom.window.history;
    if (dom.window.CSS) globalThis.CSS = dom.window.CSS;

    const stateMod = await import('../js/modules/state.js');
    const { setStore, setMe, setHosts, setLG, setS, setEN, setSD, setVV } = stateMod;
    const { ui } = await import('../js/modules/core.js');
    const { reload, render, parseHash } = await import('../js/modules/ui-shell.js');
    const { viceBox } = await import('../js/modules/identity-hosts.js');
    const { vSetup } = await import('../js/modules/seasons-setup.js');

    // ---- Section 2: Empty-DB #//seasons + stale state cleanup on 0 seasons
    const emptyStore = {
      demo: false,
      listSeasons: async () => [],
      me: async () => ({ email: 'org@x.com', personId: null, name: 'Org', isAdmin: true, allSeasons: true, hostSeasons: [], captainOf: [] }),
      listHosts: async () => [{ email: 'org@x.com', permanent: true, season_id: null }],
    };
    setStore(emptyStore);
    setMe(await emptyStore.me());
    setHosts(await emptyStore.listHosts());
    ui.slug = '';

    let emptyErr = null;
    try {
      ui.slug = 'seasons';
      await reload();
      ok('ui: reload with 0 seasons clears stale ui.slug', ui.slug === '');
      for (const v of ['seasons', 'home', 'more', 'guide']) {
        ui.view = v;
        render();
        if (v === 'seasons') {
          ok('ui: empty-DB #//seasons renders form[data-form="newseason"] without empty Home banner',
            !!document.querySelector('#app form[data-form="newseason"]') && !document.querySelector('#app .band.home'));
        }
        if (v === 'more') {
          ok('ui: empty-DB More renders Seasons card link without .band.home',
            !!document.querySelector('#app a[href="#//seasons"]') && !document.querySelector('#app .band.home'));
        }
        if (v === 'home') {
          ok('ui: empty-DB Home renders clickable More -> Seasons link',
            !!document.querySelector('#app .band.home a[href="#//seasons"]'));
        }
      }
      const origHash = location.hash;
      const ph = h => { location.hash = h; const r = parseHash(); return `${r.slug}|${r.view}`; };
      ok('ui: parseHash handles #/seasons, #/more, #/season-1, and #/seasons/seasons',
        ph('#/seasons') === '|seasons'
        && ph('#/more') === '|more'
        && ph('#/season-1') === 'season-1|home'
        && ph('#/seasons/seasons') === 'seasons|seasons');
      location.hash = origHash;
    } catch (e) {
      emptyErr = e;
    }
    ok('ui: empty-DB reload & render on seasons/home/more/guide throw zero errors', emptyErr === null, emptyErr?.message || '');

    // Populate stale season state, reload on empty seasons -> must reset cleanly and render form[data-form="newseason"]
    setLG({ season: { id: 'old', status: 'setup', name: 'Old' }, teams: [], fixtures: [], mock: { fixtures: [] }, po: { fixtures: [] } });
    setS(stateMod.LG);
    setEN({ list: [{ name: 'Stale' }], mine: null, hash: 'abcd', pool: [], unentered: [] });
    setSD({ table: [{ name: 'StaleSeed' }], teams: [], check: [], offsets: null, log: [] });
    setVV({ team1: [{ person_id: 'p1', name: 'StaleVol' }] });
    await reload();
    ui.view = 'seasons';
    render();
    ok('ui: reload with 0 seasons clears stale LG/S/EN/SD/VV and renders newseason form',
      stateMod.LG === null && stateMod.S === null
      && stateMod.EN.list.length === 0 && stateMod.SD.table.length === 0
      && Object.keys(stateMod.VV).length === 0
      && !!document.querySelector('#app form[data-form="newseason"]'));

    // ---- Section 3: Playing host excluded from vice-captain & setup captain pickers
    mem.clear();
    const st = demoStore();
    st.reset();
    st.setActAs('admin');
    const s2Meta = (await st.listSeasons()).find(s => s.slug === 'season-2');
    const s2Init = await st.loadSeason(s2Meta.id);
    const T0 = s2Init.teams[0];
    const hostTeammate = T0.players.find(p => p.left == null && p.id !== T0.captainId && p.id !== T0.viceId);

    // Discover teammate email via demoStore API, then register teammate as a host of Season 2
    st.setActAs(hostTeammate.id);
    const hostEmail = (await st.me()).email;
    st.setActAs('admin');
    await st.addHost(hostEmail, s2Meta.id);

    // Verify demoStore.setCaptains rejects playing host as captain or vice-captain
    let capErr = '', viceErr = '';
    try { await st.setCaptains(T0.id, hostTeammate.id, null); } catch (e) { capErr = e.message; }
    try { await st.setCaptains(T0.id, T0.captainId, hostTeammate.id); } catch (e) { viceErr = e.message; }
    ok('demo: setCaptains rejects playing host as captain or vice-captain',
      /host or organizer cannot be a captain/i.test(capErr) && /host or organizer cannot be a vice-captain/i.test(viceErr),
      `cap=${capErr} vice=${viceErr}`);

    setStore(st);
    setHosts(await st.listHosts());
    ui.slug = 'season-2';
    ui.view = 'team';

    // Non-host captain view
    st.setActAs(T0.captainId);
    setMe(await st.me());
    await reload();
    {
      const capTeam = stateMod.S.teams[0];
      const flagSet = capTeam.players.find(p => p.id === hostTeammate.id)?.isHost === true;
      const box = dom.window.document.createElement('div');
      box.innerHTML = viceBox(0);
      const opts = [...box.querySelectorAll('select[aria-label="Name vice-captain"] option')].map(o => o.value).filter(Boolean);
      const otherEligible = capTeam.players.filter(p => p.left == null && p.id !== capTeam.captainId && p.id !== capTeam.viceId && p.id !== hostTeammate.id);
      ok('ui: captain viceBox excludes playing host while keeping eligible non-host teammates',
        flagSet && !opts.includes(hostTeammate.id) && otherEligible.length > 0 && otherEligible.every(p => opts.includes(p.id)),
        `flag=${flagSet} opts=${opts.length}`);
    }

    // Host/organizer view
    st.setActAs('admin');
    setMe(await st.me());
    await reload();
    {
      const box = dom.window.document.createElement('div');
      box.innerHTML = viceBox(0);
      const vcOpts = [...box.querySelectorAll('select[aria-label="Name vice-captain"] option')].map(o => o.value).filter(Boolean);
      const setupWrap = dom.window.document.createElement('div');
      setupWrap.innerHTML = vSetup();
      const capOpts = [...setupWrap.querySelectorAll(`select[name="c:${T0.id}"] option`)].map(o => o.value).filter(Boolean);
      const vSetupOpts = [...setupWrap.querySelectorAll(`select[name="v:${T0.id}"] option`)].map(o => o.value).filter(Boolean);
      ok('ui: host viceBox and Setup captain/vice pickers exclude playing host',
        !vcOpts.includes(hostTeammate.id) && !capOpts.includes(hostTeammate.id) && !vSetupOpts.includes(hostTeammate.id));
    }

    // Guest view does not leak host status
    st.setActAs('guest');
    {
      const guestS2 = await st.loadSeason(s2Meta.id);
      ok('demo: guest loadSeason marks isHost false for all players',
        guestS2.teams.every(T => T.players.every(p => p.isHost === false)));
    }
  } finally {
    dom.window.close();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
}

// ---------------------------------------------------------------- 4. CSS compact header nowrap check
{
  const css = fs.readFileSync(new URL('../css/app.css', import.meta.url), 'utf8');
  const firstMatch = css.match(/table\.tg\.compact\s+th:first-child\s*\{([^}]+)\}/);
  const lastMatch = css.match(/table\.tg\.compact\s+th:last-child\s*\{([^}]+)\}/);
  ok('css: compact Result and Bd column headers keep white-space: nowrap and 4.8em Result width',
    !!firstMatch && /white-space:\s*nowrap/.test(firstMatch[1])
    && !!lastMatch && /white-space:\s*nowrap/.test(lastMatch[1]) && /width:\s*4\.8em/.test(lastMatch[1]));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
