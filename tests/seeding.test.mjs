// Seeding (migration 016, auction phase 2, part 18), in PGlite.
// Ratings fetch and freeze, measured offsets, true rating, rank, pots, base prices, override log, captains,
// wallets, safe reserve and start check. Every SQL result is compared with its mirror in js/rules.js.
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
import * as R from '../js/rules.js';
const db = new PGlite();
let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };
const q = async (sql, p) => (await db.query(sql, p)).rows;
const su = async () => { await db.exec('reset role'); await db.exec("select set_config('request.jwt.claims','',false)"); };
const as = async (email) => { await db.exec('reset role'); await db.exec('set role authenticated'); await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ email })]); };
const anon = async () => { await db.exec('reset role'); await db.exec('set role anon'); await db.exec("select set_config('request.jwt.claims','',false)"); };
const err = async (sql, p) => { try { await db.query(sql, p); return null; } catch (e) { return e.message; } };
const expectErr = async (n, sql, p, re) => { const m = await err(sql, p); ok(n, m !== null && (!re || re.test(m)), 'got: ' + m); };
const expectOk = async (n, sql, p) => { const m = await err(sql, p); ok(n, m === null, 'got: ' + m); };
const one = async (sql, p) => Object.values((await q(sql, p))[0])[0];
const num = v => v == null ? null : Number(v);

await db.exec(`
create role anon nologin; create role authenticated nologin;
grant usage on schema public to anon, authenticated;
alter default privileges in schema public grant select,insert,update,delete on tables to anon, authenticated;
alter default privileges in schema public grant usage,select on sequences to anon, authenticated;
create schema auth;
create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
grant usage on schema auth to anon, authenticated;
grant execute on function auth.jwt() to anon, authenticated;
`);
await db.exec(fs.readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8'));
await db.exec(fs.readFileSync(new URL('../supabase/migrations/016_seeding.sql', import.meta.url), 'utf8'));
await db.exec(fs.readFileSync(new URL('../supabase/migrations/034_auction_reserve_recovery_reset.sql', import.meta.url), 'utf8'));
await db.exec(fs.readFileSync(new URL('../supabase/migrations/037_captain_market_charge.sql', import.meta.url), 'utf8'));
ok('migration 016 + 034 run cleanly', true);

// ---- safe reserve: the §60 example, then SQL = JS on random states
{
  // 10 teams of 6 (half 3). Team 1: C captain, bought 2 B; its last A/B slot must be an A. 9 other teams can take an A.
  const cnt = Array.from({ length: 10 }, () => [0, 0, 1, 0]); cnt[0] = [0, 2, 1, 0];
  const A = [300000, 500000, 500000, 500000, 500000, 500000, 500000, 500000, 700000, 800000, 800000, 800000].sort((a, b) => a - b);
  const B = [200000, 300000, 300000, 300000, 300000, 300000, 300000, 300000, 300000, 300000, 300000];
  const bases = [A, B, [100000], [100000]];
  ok('§60 example: reserve = 10th cheapest A + 25,000', R.safeReserve(cnt, 0, 1, 3, bases) === 825000, R.safeReserve(cnt, 0, 1, 3, bases));
  const sqlRes = async (cnt, t, g, half, b) => num(await one('select safe_reserve($1::int[],$2,$3,$4,$5,$6::bigint[],$7::bigint[],$8::bigint[],$9::bigint[])',
    [cnt.flat(), cnt.length, t + 1, g, half, ...b]));
  ok('§60 example in SQL', await sqlRes(cnt, 0, 1, 3, bases) === 825000);
  let rnd = 12345; const rand = n => { rnd = (rnd * 1103515245 + 12345) % 2147483648; return rnd % n; };
  let same = 0, inf = 0, tot = 0;
  for (let it = 0; it < 300; it++) {
    const T = 4 + rand(7), half = [2, 3, 4][rand(3)];
    const cnt = Array.from({ length: T }, () => { const a = rand(half + 1), b = rand(half + 1 - a), c = rand(half + 1), d = rand(half + 1 - c); return [a, b, c, d]; });
    const b = [0, 1, 2, 3].map(p => Array.from({ length: rand(T + 3) }, () => (1 + rand(8)) * 100000).sort((x, y) => x - y));
    for (const g of [1, 2]) {
      const t = rand(T), js = R.safeReserve(cnt, t, g, half, b), sq = await sqlRes(cnt, t, g, half, b);
      tot++; if (js === Infinity) inf++;
      if ((js === Infinity ? null : js) === sq) same++; else if (same + 1 === tot) console.log('  differ', JSON.stringify({ cnt, t, g, half, b, js, sq }));
    }
  }
  ok(`safe_reserve SQL = R.safeReserve on ${tot} random states (${inf} cannot be filled)`, same === tot, `${same}/${tot}`);
}

// ---- season with 48 entrants (8 x 6) and 3 waiting
const ORG = 'org@x.com', SH = 'sh@x.com', H = 'abcdef0123456789';
const em = i => `p${String(i).padStart(2, '0')}@x.com`;
await db.exec(`insert into hosts (email, permanent) values ('${ORG}', true)`);
const pid = {};
for (let i = 1; i <= 52; i++) {
  const li = 'p' + String(i).padStart(2, '0');
  pid[i] = await one('insert into people (name, lichess, chesscom) values ($1,$2,$3) returning id', ['Player ' + i, li, 'c' + li]);
  await db.query('insert into person_contacts (person_id, email) values ($1,$2)', [pid[i], em(i)]);
}
await as(ORG);
await db.exec("insert into seasons (name, slug, n_teams, team_size, board_min) values ('S7','s7',8,6,0)");
const sid = await one("select id from seasons where slug='s7'");
await db.query('insert into hosts (email, season_id) values ($1,$2)', [SH, sid]);
await as(SH); await db.query('select set_entries($1,true)', [sid]);
const VOL = [1, 7, 13, 19, 25, 31];   // 6 captain volunteers; 2 more captains must be asked
// PGlite stamps now() to the millisecond: without the 2 ms wait, players 48 and 49 could tie on entered_at and swap (ES-5).
for (let i = 1; i <= 51; i++) { await as(em(i)); await db.query('select join_season($1,$2,false,$3)', [sid, VOL.includes(i), H]); await new Promise(r => setTimeout(r, 2)); }

await su();
ok('51 entries, 51 different entry times (no tie decides who is in)', await one('select count(distinct entered_at)::int from season_entries where season_id = $1', [sid]) === 51);

// Raw ratings. Players 1-48 are "in"; 49-51 wait. Player 48 has no rating at all.
let rs = 777; const rr = n => { rs = (rs * 1103515245 + 12345) % 2147483648; return rs % n; };
const raw = {};
for (let i = 1; i <= 51; i++) {
  const base = 2150 - i * 16 + rr(60);
  const r = { person_id: pid[i], li_rapid: base, li_rapid_prov: i % 5 === 0, li_blitz: base - 120 - rr(80), li_blitz_prov: i % 7 === 0,
    cc_rapid: base - 230 - rr(90), cc_rapid_rd: 40 + rr(60), cc_blitz: null, cc_blitz_rd: null };
  if (i % 9 === 0) { r.cc_blitz = base - 380 - rr(50); r.cc_blitz_rd = i === 36 ? 130 : 60; }   // 5 firm Chess.com blitz pairs (< 8)
  if (i === 11 || i === 22) { r.li_rapid = null; r.li_rapid_prov = false; }                     // no Lichess rapid: Chess.com rapid used
  if (i === 33) { r.li_rapid = null; r.cc_rapid = null; r.cc_rapid_rd = null; }                // blitz only
  if (i === 44) { r.li_rapid_prov = true; r.cc_rapid_rd = 150; r.li_blitz_prov = false; }                                                        // provisional Lichess and Chess.com rapid; Lichess blitz firm
  if (i === 45) { r.li_rapid_prov = true; r.li_blitz_prov = true; r.cc_rapid_rd = 120; r.cc_blitz = null; r.cc_blitz_rd = null; }                                // all provisional: first provisional (Lichess rapid)
  if (i === 48) Object.assign(r, { li_rapid: null, li_blitz: null, cc_rapid: null, cc_rapid_rd: null });
  raw[i] = r;
}
const rows = Object.values(raw);

await anon();
await expectErr('anon cannot save ratings', 'select seed_save_ratings($1,$2)', [sid, JSON.stringify(rows)]);
await as(em(2));
await expectErr('a player cannot save ratings', 'select seed_save_ratings($1,$2)', [sid, JSON.stringify(rows)], /Only a host/);
await as(SH);
ok('the season host saves 51 rows', await one('select seed_save_ratings($1,$2)', [sid, JSON.stringify(rows)]) === 51);

// ---- offsets and table, SQL = JS
const inRows = async () => { await su(); return q(`select ep.pos, x.* from season_seeds x join entry_positions($1) ep on ep.person_id = x.person_id
  and ep.status = 'in' join season_entries se on se.season_id = x.season_id and se.person_id = x.person_id where x.season_id = $1 order by ep.pos`, [sid]); };
const seasonRow = async () => { await su(); return (await q('select * from seasons where id=$1', [sid]))[0]; };
const jsTable = async (extra = {}) => {
  const s = await seasonRow(), r = await inRows();
  const caps = Object.fromEntries((await q('select person_id, captain_pick from season_entries where season_id=$1', [sid])).map(x => [x.person_id, x.captain_pick]));
  const names = Object.fromEntries((await q('select id, name from people')).map(x => [x.id, x.name]));
  const all = (await q("select person_id, pos from entry_positions($1) where status='in'", [sid]));
  const byP = Object.fromEntries(r.map(x => [x.person_id, x]));
  const list = all.map(e => ({ ...(byP[e.person_id] || {}), person_id: e.person_id, pos: e.pos, name: names[e.person_id], captain_pick: caps[e.person_id] }));
  return R.seedTable(list, { seed_offsets: s.seed_offsets, pot_sizes: s.pot_sizes, price_bands: s.price_bands, ...extra });
};
const sqlTable = async () => { await anon(); return q('select * from seed_table($1)', [sid]); };
const sameTable = async label => {
  const a = await sqlTable(), b = await jsTable();
  const f = x => [x.rank, x.person_id, num(x.rating), x.source, !!x.provisional, x.pot, num(x.base_price)].join('|');
  const bad = a.findIndex((x, i) => f(x) !== f(b[i]));
  ok(`seed_table = R.seedTable (${label})`, a.length === b.length && bad === -1, bad >= 0 ? `row ${bad}: ${f(a[bad])} vs ${f(b[bad])}` : `${a.length} vs ${b.length}`);
  return a;
};

await anon();
const offSql = await one('select seed_offsets_live($1)', [sid]);
const offJs = R.seedOffsets(await inRows());
const offEq = (a, b) => ['cc_rapid', 'li_blitz', 'cc_blitz'].every(k => a[k].offset === b[k].offset && a[k].pairs === b[k].pairs && a[k].measured === b[k].measured);
ok('seed_offsets_live = R.seedOffsets', offEq(offSql, offJs), JSON.stringify(offSql) + ' / ' + JSON.stringify(offJs));
ok('Chess.com rapid offset is measured (>= 8 pairs), rounded to 10', offSql.cc_rapid.measured && offSql.cc_rapid.pairs >= 8 && offSql.cc_rapid.offset % 10 === 0, JSON.stringify(offSql.cc_rapid));
ok('Chess.com blitz: fewer than 8 pairs → default +400', !offSql.cc_blitz.measured && offSql.cc_blitz.offset === 400 && offSql.cc_blitz.pairs < 8, JSON.stringify(offSql.cc_blitz));
ok('only "in" entrants are seeded (48 rows)', (await sqlTable()).length === 48);
let T = await sameTable('before the freeze');
const row = i => T.find(x => x.person_id === pid[i]);
ok('player 11 (no Lichess rapid) → Chess.com rapid + offset', row(11).source === 'cc_rapid' && row(11).rating === raw[11].cc_rapid + offSql.cc_rapid.offset);
ok('player 5 (Lichess rapid provisional) → Chess.com rapid', row(5).source === 'cc_rapid' && !row(5).provisional);
ok('player 33 (blitz only) → Lichess blitz + offset', row(33).source === 'li_blitz' && row(33).rating === raw[33].li_blitz + offSql.li_blitz.offset);
ok('player 44 (both rapid provisional) → Lichess blitz, firm', row(44).source === 'li_blitz' && !row(44).provisional);
ok('player 45 (all provisional) → Lichess rapid, marked provisional', row(45).source === 'li_rapid' && row(45).provisional);
ok('player 48 (nothing) → no rating, ranked last', row(48).rating === null && row(48).rank === 48);
ok('default pots 12/12/12/12', ['A', 'B', 'C', 'D'].every(p => T.filter(x => x.pot === p).length === 12));
ok('default bands: rank 1 = 8L, rank 6 = 7L, rank 14 = 5L, rank 48 = 1L',
  num(T[0].base_price) === 800000 && num(T[5].base_price) === 700000 && num(T[13].base_price) === 500000 && num(T[47].base_price) === 100000);

// ---- overrides: reason required, public log, tie → earlier entry
await as(SH);
await expectErr('override without a reason: refused', 'select seed_override($1,$2,1500,$3)', [sid, pid[48], ''], /reason/);
await expectErr('override out of range: refused', 'select seed_override($1,$2,50,$3)', [sid, pid[48], 'too low test'], /between 100 and 3500/);
await expectErr('override for someone not entered: refused', 'select seed_override($1,$2,1500,$3)', [sid, pid[52], 'not entered'], /not entered/);
await expectOk('override player 48 with a reason', 'select seed_override($1,$2,1500,$3)', [sid, pid[48], 'FIDE 1480 rapid; no online rating']);
await su();
const r40 = (await q('select rating from seed_table($1) where person_id=$2', [sid, pid[40]]))[0].rating;
await as(ORG);
await expectOk('override player 47 to the rating of player 40', 'select seed_override($1,$2,$3,$4)', [sid, pid[47], r40, 'tie test: equal rating']);
T = await sameTable('after overrides');
ok('equal rating: earlier entry (player 40) ranks above player 47', row(40).rank + 1 === row(47).rank, `${row(40).rank} ${row(47).rank}`);
ok('override row shows source "override" and the reason', row(48).source === 'override' && row(48).override_reason === 'FIDE 1480 rapid; no online rating');
await anon();
const log = await q('select by_name, action, detail, reason from seed_log where season_id=$1 order by id', [sid]);
ok('anon reads the public log', log.length >= 3);
ok('log names the host, never the email', log.every(l => !/@/.test(l.by_name)) && log.some(l => l.by_name === 'Organizer') && log.some(l => l.by_name === 'Host'));
ok('override log keeps old → new and the reason', log.some(l => l.action === 'override' && /Player 48: formula → 1500/.test(l.detail) && /FIDE/.test(l.reason)));
await anon();
await expectErr('anon cannot write the log', "insert into seed_log (season_id, by_name, action, detail) values ($1,'x','x','x')", [sid]);

// ---- freeze
await as(SH);
await expectErr('freeze with entries open: refused', 'select seed_freeze($1,true)', [sid], /Close the entries/);
await db.query('select set_entries($1,false)', [sid]);
await db.query('select seed_override($1,$2,null,$3)', [sid, pid[48], 'clear to test the freeze']);
await expectErr('freeze with a player without rating: refused, named', 'select seed_freeze($1,true)', [sid], /No rating for: Player 48/);
await db.query('select seed_override($1,$2,1500,$3)', [sid, pid[48], 'FIDE 1480 rapid; no online rating']);
await expectOk('freeze', 'select seed_freeze($1,true)', [sid]);
const s1 = await seasonRow();
ok('freeze stores the offsets', offEq(s1.seed_offsets, offSql) && !!s1.seed_frozen_at);
await as(SH);
await expectErr('fetch after the freeze: refused', 'select seed_save_ratings($1,$2)', [sid, JSON.stringify(rows)], /frozen/);
await expectErr('freeze twice: refused', 'select seed_freeze($1,true)', [sid], /already frozen/);
await expectErr('unfreeze without a reason: refused', 'select seed_freeze($1,false,$2)', [sid, ''], /reason/);
// After the freeze the offsets do not move when a raw rating changes.
await su(); await db.query('update season_seeds set cc_rapid = cc_rapid - 500 where season_id=$1', [sid]);
await anon(); ok('live offsets move, frozen ones do not', (await one('select seed_offsets_live($1)', [sid])).cc_rapid.offset === s1.seed_offsets.cc_rapid.offset + 500);
T = await sameTable('after the freeze (frozen offsets)');
await su(); await db.query('update season_seeds set cc_rapid = cc_rapid + 500 where season_id=$1', [sid]);

// ---- settings
await as(em(3));
await expectErr('a player cannot change settings', 'select seed_settings($1,null,$2,null,null)', [sid, JSON.stringify(R.DEFAULT_BANDS)], /Only a host/);
await as(SH);
const bad = async (n, bands, re, pots = null, wab = null) => expectErr(n, 'select seed_settings($1,$2,$3,$4,null)', [sid, pots, JSON.stringify(bands), wab], re);
await bad('bands: last band must be open', [[1, 800000], [48, 100000]], /last band/);
await bad('bands: ranks must rise', [[6, 800000], [6, 700000], [null, 100000]], /higher than/);
await bad('bands: price above 0', [[1, 0], [null, 100000]], /price above 0/);
await bad('bands: empty refused', [], /at least one/);
await bad('pots: 4 sizes', [[null, 100000]], /4 pot sizes/, [12, 12, 24]);
await bad('wallet below 0', [[null, 100000]], /negative/, null, -1);
await expectOk('custom pots 11/13/11/13 and wallets 65L + 35L', 'select seed_settings($1,$2,$3,$4,$5)', [sid, [11, 13, 11, 13], JSON.stringify(R.DEFAULT_BANDS), 6500000, 3500000]);
T = await sameTable('custom pots');
ok('custom pot sizes applied', ['A', 'B', 'C', 'D'].map(p => T.filter(x => x.pot === p).length).join() === '11,13,11,13');
await as(SH); await db.query('select seed_settings($1,null,$2,6500000,3500000)', [sid, JSON.stringify(R.DEFAULT_BANDS)]);
await anon(); ok('settings change is logged', (await q("select 1 from seed_log where season_id=$1 and action='settings'", [sid])).length >= 2);

// ---- captains
await as(ORG);
await db.query('insert into hosts (email, season_id) values ($1,$2)', [em(46), sid]);
await as(SH);   // player 46 becomes a season host (still plays)
await expectErr('pick a host as captain: refused', 'select seed_pick_captain($1,$2,true)', [sid, pid[46]], /cannot be a captain/);
await expectErr('pick a waiting entrant: refused', 'select seed_pick_captain($1,$2,true)', [sid, pid[50]], /in the season/);
for (const i of VOL) await db.query('select seed_pick_captain($1,$2,true)', [sid, pid[i]]);
await su(); ok('volunteers are captains at once', (await q("select count(*)::int n from season_entries where season_id=$1 and captain_pick='yes'", [sid]))[0].n === 6);
await as(SH);
await db.query('select seed_pick_captain($1,$2,true)', [sid, pid[30]]);
await db.query('select seed_pick_captain($1,$2,true)', [sid, pid[40]]);
await expectErr('a 9th pick for 8 teams: refused', 'select seed_pick_captain($1,$2,true)', [sid, pid[41]], /Remove one first/);
T = await sameTable('captains picked');
ok('non-volunteers are asked', row(30).captain_pick === 'asked' && row(40).captain_pick === 'asked');
let chk = async () => { await anon(); return q('select * from seed_start_check($1) order by item', [sid]); };
let c = await chk();
ok('start check: captains not all accepted → row 6 fails, names who is waited for', !c[5].ok && /Waiting for: .*Player 30/.test(c[5].detail), c[5].detail);
await as(em(41));
await expectErr('a player not picked cannot answer', 'select seed_answer_captain($1,true)', [sid], /not picked/);
await as(em(30)); await expectOk('player 30 declines', 'select seed_answer_captain($1,false)', [sid]);
await as(em(40)); await expectOk('player 40 accepts', 'select seed_answer_captain($1,true)', [sid]);
await as(SH);
await db.query('select seed_pick_captain($1,$2,false)', [sid, pid[30]]);
await db.query('select seed_pick_captain($1,$2,true)', [sid, pid[41]]);
await as(em(41)); await db.query('select seed_answer_captain($1,true)', [sid]);
await anon();
ok('captain answers are logged under the player\'s name', (await q("select 1 from seed_log where season_id=$1 and by_name='Player 30' and detail like '%declines%'", [sid])).length === 1);

// ---- teams, reserves, start check: SQL = JS
const isHost = async () => { await su(); const h = new Set((await q('select person_id from season_entries where season_id=$1 and person_hosts($1, person_id)', [sid])).map(x => x.person_id)); return id => h.has(id); };
const sameCheck = async label => {
  const s = await seasonRow(), tab = await jsTable(), ih = await isHost();
  const js = R.startCheck(tab, { ...s }, ih), sq = await chk();
  const f = x => `${x.item}|${x.ok}|${x.detail}`;
  const badI = sq.findIndex((x, i) => f(x) !== f(js[i]));
  ok(`seed_start_check = R.startCheck (${label})`, sq.length === 7 && badI === -1, badI >= 0 ? `${f(sq[badI])} vs ${f(js[badI])}` : '');
  const st = await (async () => { await anon(); return q('select * from seed_teams($1) order by team', [sid]); })(), jt = R.seedTeams(tab, s);
  const g = x => [x.team, x.person_id, x.pot, num(x.base_price), num(x.wallet_ab), num(x.reserve_ab), num(x.wallet_cd), num(x.reserve_cd)].join('|');
  ok(`seed_teams = R.seedTeams (${label})`, st.length === jt.length && st.every((x, i) => g(x) === g(jt[i])), st.length ? `${g(st[0])} vs ${jt[0] && g(jt[0])}` : 'none');
  return sq;
};
c = await sameCheck('8 captains, 65L + 35L');
ok('start check passes with 65L + 35L', c.every(x => x.ok), c.filter(x => !x.ok).map(x => x.detail).join(' / '));
await as(SH); await db.query('select seed_settings($1,null,$2,1500000,500000)', [sid, JSON.stringify(R.DEFAULT_BANDS)]);
c = await sameCheck('15L + 5L');
ok('small wallets fail row 7 and name the team', !c[6].ok && /Team \d+ \(Player \d+\) (A\/B|C\/D)/.test(c[6].detail), c[6].detail);
await as(SH); await db.query('select seed_settings($1,$2,$3,6500000,3500000)', [sid, [8, 16, 12, 12], JSON.stringify(R.DEFAULT_BANDS)]);
c = await sameCheck('pots 8/16/12/12');
ok('pot A = teams still passes row 5', c[4].ok);
await as(SH); await db.query('select seed_settings($1,$2,$3,6500000,3500000)', [sid, [7, 17, 12, 12], JSON.stringify(R.DEFAULT_BANDS)]);
c = await sameCheck('pot A 7 < 8 teams');
ok('pot A below the team count fails row 5', !c[4].ok);
await as(SH); await db.query('select seed_settings($1,$2,$3,6500000,3500000)', [sid, [12, 12, 12, 11], JSON.stringify(R.DEFAULT_BANDS)]);
c = await sameCheck('pots add up to 47');
ok('pot sizes that do not add up fail row 4', !c[3].ok && /do not add up/.test(c[3].detail));
await as(SH); await db.query('select seed_settings($1,null,$2,6500000,3500000)', [sid, JSON.stringify(R.DEFAULT_BANDS)]);
for (const i of [49, 50, 51, 5]) { await as(em(i)); await db.query('select leave_season($1)', [sid]); }   // waitlist empty, then 47 in: row 3 fails
c = await sameCheck('47 players');
ok('47 players for 8 × 6 fails row 3', !c[2].ok);

// ---- suggested wallets
{
  const tab = await jsTable(), w = R.suggestWallets(tab, 10000000);
  ok('suggested wallets add up to the purse, A/B larger', w.wallet_ab + w.wallet_cd === 10000000 && w.wallet_ab > w.wallet_cd && w.wallet_ab % 25000 === 0, JSON.stringify(w));
}

// ---- after the teams are set, seeding is fixed
await su();
const tid = await one("insert into teams (season_id, name) values ($1,'Team A') returning id", [sid]);
await db.query("insert into season_players (season_id, person_id, team_id, pot) values ($1,$2,$3,'A')", [sid, pid[2], tid]);
await as(SH);
await expectErr('override after the teams are set: refused', 'select seed_override($1,$2,1600,$3)', [sid, pid[3], 'late change test'], /teams are set/);
await expectErr('unfreeze after the teams are set: refused', 'select seed_freeze($1,false,$2)', [sid, 'late change test'], /teams are set/);
await as(em(40)); await expectErr('captain answer after the teams are set: refused', 'select seed_answer_captain($1,false)', [sid], /teams are set/);

// ---- JS-only edge cases
ok('R.defaultPots(54) = 13/14/13/14 (odd group → lower pot)', R.defaultPots(54).join() === '13,14,13,14');
ok('R.bandPrice: rank 60 → last open band', R.bandPrice(60, R.DEFAULT_BANDS) === 100000);
ok('R.seedRating: nothing → null', R.seedRating({}, R.seedOffsets([])).rating === null);

console.log(`\n${pass} pass, ${fail} fail`);
if (fail) process.exit(1);
