// Auction phases 3 and 4 (migration 017, part 19), in PGlite.
// Teams from captains, then full auctions with simulated captains: draw order, bids, max bid (SQL = JS), guards,
// auto-sale, Round 2, pick round, time-outs, spill-over, pause, undo, and Check draw from the revealed seed.
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
import { webcrypto } from 'crypto';
import * as R from '../js/rules.js';
globalThis.crypto ??= webcrypto;   // Node 18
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
for (const m of ['016_seeding', '017_auction', '017_auction', '031_auction_host_next', '031_auction_host_next', '034_auction_reserve_recovery_reset', '034_auction_reserve_recovery_reset', '037_captain_market_charge', '037_captain_market_charge']) await db.exec(fs.readFileSync(new URL(`../supabase/migrations/${m}.sql`, import.meta.url), 'utf8'));
ok('migrations 017, 031, 034, 037 run twice', true);

// ---- draw order rule: SQL = JS, and the §60 example (A 8, B 11)
{
  const seq = [], st = { grp: 1, batchN: 0, lastAb: null, lastCd: null }, left = [8, 11, 0, 0], start = [8, 11, 0, 0];
  for (;;) { const np = R.auctionNextPot(st, left, start); if (!np) break; seq.push(np.pot); left['ABCD'.indexOf(np.pot)]--; Object.assign(st, { grp: np.grp, batchN: np.batchN, lastAb: np.pot }); }
  ok('§60 example A 8, B 11: B A B A B A B B A B A B A B B A B A B', seq.join(' ') === 'B A B A B A B B A B A B A B B A B A B', seq.join(' '));
  let rs = 99, same = 0, tot = 0; const rr = n => { rs = (rs * 1103515245 + 12345) % 2147483648; return rs % n; };
  await anon();
  for (let it = 0; it < 300; it++) {
    const start = [0, 1, 2, 3].map(() => rr(9)), left = start.map(s => rr(s + 1));
    const st = { grp: 1 + rr(2), batchN: rr(6), lastAb: [null, 'A', 'B'][rr(3)], lastCd: [null, 'C', 'D'][rr(3)] };
    const js = R.auctionNextPot(st, left, start);
    const sq = (await q('select * from auction_next_pot($1,$2,$3,$4,$5,$6)', [st.grp, st.batchN, st.lastAb, st.lastCd, left, start]))[0];
    tot++; if ((js ? `${js.pot}${js.grp}${js.batchN}` : 'null') === (sq.pot ? `${sq.pot}${sq.grp}${sq.batch_n}` : 'null')) same++;
  }
  ok(`auction_next_pot SQL = R.auctionNextPot on ${tot} random states`, same === tot, `${same}/${tot}`);
  ok('auction_h SQL = R.auctionHash', num(await one("select auction_h('abc:1:1734000000000')")) === await R.auctionHash('abc:1:1734000000000'));
}

// ---- a season ready for teams: 8 teams of 6, 48 entrants, ratings frozen, 8 captains, wallets set
const ORG = 'org@x.com', SH = 'sh@x.com', H = 'abcdef0123456789';
const em = i => `p${String(i).padStart(2, '0')}@x.com`;
await su();
await db.exec(`insert into hosts (email, permanent) values ('${ORG}', true)`);
const pid = {}, emOf = {};
for (let i = 1; i <= 50; i++) {
  const li = 'p' + String(i).padStart(2, '0');
  pid[i] = await one('insert into people (name, lichess) values ($1,$2) returning id', ['Player ' + i, li]);
  emOf[pid[i]] = em(i);
  await db.query('insert into person_contacts (person_id, email) values ($1,$2)', [pid[i], em(i)]);
}
await as(ORG);
await db.exec("insert into seasons (name, slug, n_teams, team_size, board_min) values ('S9','s9',8,6,0)");
const sid = await one("select id from seasons where slug='s9'");
await db.query('insert into hosts (email, season_id) values ($1,$2)', [SH, sid]);
await as(SH); await db.query('select set_entries($1,true)', [sid]);
const CAPS = [3, 9, 15, 21, 27, 33, 39, 45];   // one per rank band spread over all four pots
for (let i = 1; i <= 48; i++) { await as(em(i)); await db.query('select join_season($1,$2,false,$3)', [sid, CAPS.includes(i), H]); }
await as(SH);
await db.query('select seed_save_ratings($1,$2)', [sid, JSON.stringify(Array.from({ length: 48 }, (_, k) => ({ person_id: pid[k + 1], li_rapid: 2200 - k * 15 })))]);
await db.query('select set_entries($1,false)', [sid]);
await db.query('select seed_freeze($1,true)', [sid]);
await db.query('select seed_settings($1,null,$2,2650000,1350000)', [sid, JSON.stringify(R.DEFAULT_BANDS)]);   // 40L purse, as Season1

// ---- phase 3: teams from captains
await expectErr('create teams before the start check passes: refused', 'select auction_create_teams($1)', [sid], /start check fails: One captain per team/);
for (const c of CAPS) await db.query('select seed_pick_captain($1,$2,true)', [sid, pid[c]]);
await as(em(5)); await expectErr('a player cannot create teams', 'select auction_create_teams($1)', [sid], /Only a host/);
await as(SH); await expectOk('the host creates the teams', 'select auction_create_teams($1)', [sid]);
await anon();
const teams = await q('select t.id, t.name, t.captain_id, a.idx, a.wallet_ab, a.wallet_cd from teams t join auction_teams a on a.team_id = t.id where t.season_id=$1 order by a.idx', [sid]);
const seedTeams = await q('select * from seed_teams($1)', [sid]).catch(() => []);
ok('8 teams, Team A … Team H in captain rank order', teams.map(t => t.name).join() === 'Team A,Team B,Team C,Team D,Team E,Team F,Team G,Team H'
  && teams.map(t => t.captain_id).join() === CAPS.map(c => pid[c]).join(), teams.map(t => t.name).join());
const sp0 = await q('select person_id, pot, rating from season_players where season_id=$1', [sid]);
ok('only the captains are on teams, each with his pot and frozen rating', sp0.length === 8 && sp0.every(x => x.rating === 2200 - (CAPS[teams.findIndex(t => t.captain_id === x.person_id)] - 1) * 15));
// Captain charge (037): base × teams × group wallet ÷ group base total, half up to the bid step. A/B total 113L, C/D 49L.
ok('captain in pot A: market 7L × 8 × 26.5L ÷ 113L = 13.25L, capped at 26.5L − 13.5L reserve = 13L (Team A)', num(teams[0].wallet_ab) === 1350000 && num(teams[0].wallet_cd) === 1350000, `${teams[0].wallet_ab} ${teams[0].wallet_cd}`);
ok('captain in pot D pays 1L × 8 × 13.5L ÷ 49L = 2.2L from the C/D wallet (Team H)', num(teams[7].wallet_cd) === 1130000 && num(teams[7].wallet_ab) === 2650000, `${teams[7].wallet_ab} ${teams[7].wallet_cd}`);
{ // Season1 shape: A/B wallet 26.5L, C/D 13.5L, 8 teams; base totals A/B 114L, C/D 42L.
  const S1 = { n_teams: 8, wallet_ab: 2650000, wallet_cd: 1350000 };
  const tab = [{ pot: 'A', base_price: 11400000 }, { pot: 'C', base_price: 4200000 }];
  const ch = (pot, base) => R.captainCharge(tab, S1, { pot, base_price: base });
  ok('captainCharge Season1: A 5L → 9.25L, B 4L → 7.5L, C 2L → 5.2L', ch('A', 500000) === 925000 && ch('B', 400000) === 750000 && ch('C', 200000) === 520000,
    [ch('A', 500000), ch('B', 400000), ch('C', 200000)].join());
  ok('captainCharge cap: A 8L market 15L, reserve 12.5L → 14L', ch('A', 800000) === 1500000 && R.captainCharge(tab, S1, { pot: 'A', base_price: 800000 }, 1250000) === 1400000);
  ok('captainCharge cap never goes below the base price', R.captainCharge(tab, S1, { pot: 'A', base_price: 800000 }, 2500000) === 800000);
  ok('captainCharge with no wallet = base price', R.captainCharge(tab, { n_teams: 8, wallet_ab: null }, { pot: 'A', base_price: 500000 }) === 500000);
  const sq = await q("select seed_captain_charge($1,'A',500000)::bigint a, seed_captain_charge($1,'D',100000)::bigint d", [sid]);
  ok('seed_captain_charge: A 5L × 8 × 26.5L ÷ 113L = 9.5L, D 1L → 2.2L', num(sq[0].a) === 950000
    && num(sq[0].d) === 220000
    && num(await one("select seed_captain_charge($1,'A',700000,1350000)", [sid])) === 1300000, `${sq[0].a} ${sq[0].d}`);
}
ok('40 lots in the pool, no captain among them', await one('select count(*)::int from auction_players where season_id=$1', [sid]) === 40
  && await one('select count(*)::int from auction_players ap join teams t on t.captain_id = ap.person_id where ap.season_id=$1', [sid]) === 0);
const A0 = (await q('select * from auctions where season_id=$1', [sid]))[0];
ok('seed hash is public before lot 1; the seed is not', /^[0-9a-f]{64}$/.test(A0.seed_hash) && A0.seed === null && A0.status === 'ready');
await expectErr('anon cannot read the secret seed', 'select seed from auction_secrets', [], /permission denied/);
await as(SH);
await expectErr('seeding is fixed once the teams exist', 'select seed_override($1,$2,1500,$3)', [sid, pid[1], 'late change test'], /teams are set/);
await expectErr('a host cannot edit a team directly while the auction owns it', "update teams set name='X' where season_id=$1", [sid], /auction sets the teams/);
await expectErr('nor add a player directly', 'insert into season_players (season_id, person_id, team_id, pot) values ($1,$2,$3,$4)', [sid, pid[1], teams[0].id, 'A'], /auction sets the teams/);
await expectErr('roster import refused while the auction owns the teams', 'select import_roster($1,$2)', [sid, '[]'], /auction sets the teams/);
await expectErr('undo teams without a reason: refused', 'select auction_undo_teams($1,$2)', [sid, 'x'], /reason/);
await expectOk('undo teams with a reason', 'select auction_undo_teams($1,$2)', [sid, 'wrong captain order test']);
await anon();
ok('undo teams: no teams, no auction, seeding open, logged', await one('select count(*)::int from teams where season_id=$1', [sid]) === 0
  && await one('select count(*)::int from auctions where season_id=$1', [sid]) === 0
  && (await q("select 1 from seed_log where season_id=$1 and action='teams' and reason like 'wrong captain%'", [sid])).length === 1);
await as(SH); await db.query('select auction_create_teams($1)', [sid]);
const T = await q('select t.id, t.captain_id, a.idx from teams t join auction_teams a on a.team_id = t.id where t.season_id=$1 order by a.idx', [sid]);
await as(ORG);
await expectErr('the number of teams is fixed while the auction teams exist', 'update seasons set n_teams=9 where id=$1', [sid], /auction teams exist/);
await expectErr('so are the players per team', 'update seasons set team_size=4 where id=$1', [sid], /auction teams exist/);
await as(SH);
const capEm = Object.fromEntries(T.map(t => [t.id, emOf[t.captain_id]]));
await as(ORG); await expectErr('the season cannot start before the auction is done', "update seasons set status='active' where id=$1", [sid], /Finish the auction/);

// ---- phase 4: live auction with simulated captains
let rs = 4242; const rr = n => { rs = (rs * 1103515245 + 12345) % 2147483648; return Math.floor(rs / 2147483648 * n); };   // high bits: the low bit of this LCG alternates
const state = async () => { await anon(); return one('select auction_state($1)', [sid]); };
const expire = async () => { await su(); await db.query(`update auctions set lot_ends_at = least(lot_ends_at, clock_timestamp() - interval '1 ms'),
  next_at = least(next_at, clock_timestamp() - interval '1 ms'), pick_ends_at = least(pick_ends_at, clock_timestamp() - interval '1 ms') where season_id=$1`, [sid]); };
// JS max bid from the public state: wallet − R.safeReserve after the purchase; null when the team cannot take him.
const jsMax = (S, team) => {
  const P = 'ABCD', pi = P.indexOf(S.lot.pot), half = 3, cnt = S.teams.map(t => [...t.cnt]);
  const bases = S.pots.map((p, i) => { const b = [...p.bases]; if (i === pi) b.splice(b.indexOf(S.lot.base), 1); return b; });
  const u = team.idx - 1, x = pi < 2 ? 0 : 2, oth = pi === x ? x + 1 : x, op = half - cnt[u][x] - cnt[u][x + 1];
  if (op < 1 || op - 1 < (cnt[u][oth] === 0 ? 1 : 0)) return null;
  if (cnt[u][pi] >= 1 && S.pots[pi].left - 1 < cnt.filter(c => c[pi] === 0).length) return null;
  cnt[u][pi]++;
  const res = R.safeReserve(cnt, u, pi < 2 ? 1 : 2, half, bases);
  return res === Infinity ? null : (pi < 2 ? team.wallet_ab : team.wallet_cd) - res;
};

await as(em(3)); await expectErr('a captain cannot start the auction', 'select auction_start($1)', [sid], /Only a host/);
await as(SH); await expectOk('the host starts the auction', 'select auction_start($1)', [sid]);
await expectErr('start twice: refused', 'select auction_start($1)', [sid], /already started/);
let S = await state();
ok('start: live, no lot until a host selects Next player (031)', S.auction.status === 'live' && S.auction.lot_no === 0 && !S.lot && S.auction.lot_state == null);
await expire(); S = await state();
ok('time passing does not open a lot', S.auction.lot_no === 0 && !S.lot);
await as(em(3)); await expectErr('a captain cannot open the next lot', 'select auction_next($1,$2)', [sid, 0], /Only a host/);
await anon(); await expectErr('anon cannot open the next lot', 'select auction_next($1,$2)', [sid, 0], /permission denied/);
await as(SH); await expectErr('next with a stale lot number: refused', 'select auction_next($1,$2)', [sid, 5], /already open/);
await expectOk('the host opens lot 1', 'select auction_next($1,$2)', [sid, 0]);
await expectErr('a second click on the same screen opens no second lot', 'select auction_next($1,$2)', [sid, 0], /already open/);
await expectErr('next while the lot is bidding: refused', 'select auction_next($1,$2)', [sid, 1], /still open/);
ok('the next step is logged with the host name', (await q("select by_name from auction_log where season_id=$1 and kind='next'", [sid])).every(x => x.by_name === 'Host'));
S = await state();
ok('lot 1 is drawn at once with a 15 s clock', S.auction.lot_no === 1 && S.lot && S.auction.lot_state === 'bidding'
  && Math.abs(new Date(S.auction.lot_ends_at) - new Date(S.now) - 15000) < 2000);
ok('first lot of the auction is from pot A or B', 'AB'.includes(S.lot.pot));

// Guard checks on lot 1
{
  const t0 = S.teams.find(t => t.max_bid != null && t.max_bid >= S.lot.base);
  await anon(); await expectErr('anon cannot bid', 'select auction_bid($1,$2,$3)', [sid, t0.team_id, S.lot.base], /permission denied/);
  await as(em(1)); await expectErr('a player who is not the captain cannot bid', 'select auction_bid($1,$2,$3)', [sid, t0.team_id, S.lot.base], /Only the captain/);
  await as(capEm[t0.team_id]);
  await expectErr('a bid that is not the next price: refused, price named', 'select auction_bid($1,$2,$3)', [sid, t0.team_id, S.lot.base + 25000], /price is now/);
  await expectOk('the captain bids the base price', 'select auction_bid($1,$2,$3)', [sid, t0.team_id, S.lot.base]);
  await expectErr('the leader cannot bid again', 'select auction_bid($1,$2,$3)', [sid, t0.team_id, S.lot.base + 25000], /already leads/);
  S = await state();
  ok('the bid leads, the clock resets to 15 s, the next price is + one step', S.auction.lot_leader === t0.team_id && num(S.auction.lot_price) === S.lot.base
    && S.lot.next_bid === S.lot.base + ('AB'.includes(S.lot.pot) ? 25000 : 20000));
  const big = S.teams.find(t => t.team_id !== t0.team_id && t.max_bid != null);
  await su(); await db.query('update auctions set lot_price = $2 where season_id=$1', [sid, big.max_bid]);   // jump the price to this team's max bid
  await as(capEm[big.team_id]);
  await expectErr('a bid above the max bid: refused', 'select auction_bid($1,$2,$3)', [sid, big.team_id, big.max_bid + ('AB'.includes(S.lot.pot) ? 25000 : 20000)], /Above the max bid/);
  await su(); await db.query('update auctions set lot_price = $2 where season_id=$1', [sid, S.lot.base]);
}

// Pause and resume keep the remaining clock
{
  await as(SH); await db.query('select auction_pause($1,true)', [sid]);
  const a1 = (await q('select * from auctions where season_id=$1', [sid]))[0];
  await as(capEm[T[1].id]); await expectErr('no bid while paused', 'select auction_bid($1,$2,$3)', [sid, T[1].id, 1], /not running/);
  await su(); await db.query("update auctions set paused_at = paused_at - interval '30 seconds' where season_id=$1", [sid]);   // 30 s pass
  await as(SH); await db.query('select auction_pause($1,false)', [sid]);
  const a2 = (await q('select * from auctions where season_id=$1', [sid]))[0];
  const shift = new Date(a2.lot_ends_at) - new Date(a1.lot_ends_at);
  ok('resume shifts the clock by the pause (about 30 s)', shift >= 29900 && shift <= 32000, shift);
  ok('pause and resume are logged with the host', (await q("select by_name from auction_log where season_id=$1 and kind in ('pause','resume')", [sid])).every(x => x.by_name === 'Host'));
}

// Undo the sale of lot 1
{
  await expire(); S = await state();
  ok('clock end: the server sells lot 1 to the leader', S.auction.lot_state === 'closed' && S.auction.lot_result === 'sold' && S.auction.lot_no === 1);
  await expire(); S = await state();
  ok('the sold lot stays on screen: no next lot by itself', S.auction.lot_state === 'closed' && S.auction.lot_no === 1);
  await as(SH); await db.query('select auction_pause($1,true)', [sid]);
  await expectErr('next while paused: refused', 'select auction_next($1,$2)', [sid, 1], /paused/);
  await db.query('select auction_pause($1,false)', [sid]);
  const lead = S.teams.find(t => t.players.some(p => p.person_id === S.auction.lot_person));
  const before = S.teams.find(t => t.team_id === lead.team_id);
  await as(SH);
  await expectErr('undo without a reason: refused', 'select auction_undo($1,$2)', [sid, ''], /reason/);
  await expectOk('the host undoes the sale with a reason', 'select auction_undo($1,$2)', [sid, 'captain tapped by mistake']);
  S = await state();
  const after = S.teams.find(t => t.team_id === lead.team_id);
  ok('undo: player back, wallet back, same lot bidding again from base', S.auction.lot_state === 'bidding' && S.auction.lot_price == null
    && !after.players.some(p => p.person_id === S.auction.lot_person) && after.wallet_ab + after.wallet_cd === before.wallet_ab + before.wallet_cd + num((await q('select price from auction_log where season_id=$1 and kind=$2', [sid, 'undo']))[0].price));
  await expire(); S = await state();
  await as(SH); await expectErr('no undo of a lot without a sale', 'select auction_undo($1,$2)', [sid, 'nothing to undo here'], /Only the last sale/);
}

// Run the rest with bots. Bids at random; 30 % of the lots get no bid (Round 2 and the pick round follow).
let spillChecks = 0; const spillBad = [];
let maxChecks = 0, maxSame = 0, steps = 0, autos = 0, picks = 0, timeouts = 0, minWallet = Infinity, belowBase = 0;
while (S.auction.status !== 'done' && steps++ < 2000) {
  const A = S.auction;
  if (A.status === 'paused') { ok('auction did not get stuck', false, JSON.stringify(await q("select detail from auction_log where season_id=$1 and kind='stuck'", [sid]))); break; }
  if (A.phase !== 'pick' && A.lot_state === 'bidding') {
    for (const t of S.teams) { if (t.max_bid != null) { maxChecks++; if (jsMax(S, t) === t.max_bid) maxSame++; } else { maxChecks++; if (jsMax(S, t) == null || jsMax(S, t) < S.lot.base) maxSame++; } }
    const quiet = rr(10) < (A.phase === 'r1' ? 3 : 5);
    let rounds = quiet ? 0 : 1 + rr(6);
    while (rounds-- > 0) {
      const can = S.teams.filter(t => t.team_id !== S.auction.lot_leader && t.max_bid != null && t.max_bid >= S.lot.next_bid);
      if (!can.length) break;
      const t = can[rr(can.length)];
      await as(capEm[t.team_id]); await db.query('select auction_bid($1,$2,$3)', [sid, t.team_id, S.lot.next_bid]);
      S = await state();
    }
    await expire();
  } else if (A.phase === 'pick' && A.pick_turn != null) {
    const tid = A.pick_order[A.pick_turn - 1], t = S.teams.find(x => x.team_id === tid);
    const legal = S.unsold.filter(p => (p.takers || []).includes(t.idx));
    if (rr(2) && legal.length) { await as(capEm[tid]); await db.query('select auction_pick($1,$2,$3)', [sid, tid, legal[rr(legal.length)].person_id]); picks++; }
    else { await expire(); timeouts++; }
  } else if (A.phase !== 'pick' && A.lot_state !== 'bidding') { await as(SH); await db.query('select auction_next($1,$2)', [sid, A.lot_no]); }
  else await expire();
  S = await state();
  for (const t of S.teams) {
    minWallet = Math.min(minWallet, t.wallet_ab, t.wallet_cd);
    // Spill-over: a full group keeps 0 in its wallet (the rest moved to the other wallet); no money is lost or made.
    const ab = t.cnt[0] + t.cnt[1], cd = t.cnt[2] + t.cnt[3], paid = t.players.reduce((s, p) => s + (num(p.price) || 0), 0);
    spillChecks++;
    if ((ab >= 3 && cd < 3 && num(t.wallet_ab) !== 0) || (cd >= 3 && ab < 3 && num(t.wallet_cd) !== 0) || (ab >= 3 && cd >= 3 && num(t.wallet_ab) && num(t.wallet_cd))
      || num(t.wallet_ab) + num(t.wallet_cd) !== num(t.start_ab) + num(t.start_cd) - paid) spillBad.push(`${t.name} ab=${ab} cd=${cd} w=${t.wallet_ab}/${t.wallet_cd}`);
  }
}
ok(`spill-over on ${spillChecks} team states: while the other group is open, a full group's wallet is 0; both wallets = start − prices paid`, !spillBad.length, spillBad.slice(0, 3).join(' | '));
ok(`auction ends (${steps} steps)`, S.auction.status === 'done', S.auction.status);
await anon();
const sold = await q('select ap.*, t.id as tid from auction_players ap join teams t on t.id = ap.team_id where ap.season_id=$1', [sid]);
autos = sold.filter(x => x.how === 'auto').length; belowBase = sold.filter(x => num(x.price) < num(x.base_price)).length;
ok(`max bid SQL = JS on ${maxChecks} team-lot states`, maxSame === maxChecks, `${maxSame}/${maxChecks}`);
ok('every one of the 40 players is sold', sold.length === 40);
ok('no sale below the base price', belowBase === 0);
ok('no wallet below 0 at any time', minWallet >= 0, minWallet);
const shapes = await q(`select t.name, count(*) filter (where sp.pot='A')::int a, count(*) filter (where sp.pot='B')::int b,
  count(*) filter (where sp.pot='C')::int c, count(*) filter (where sp.pot='D')::int d from teams t join season_players sp on sp.team_id = t.id where t.season_id=$1 group by t.name`, [sid]);
ok('every team: 3 A/B + 3 C/D, at least 1 of each pot', shapes.length === 8 && shapes.every(s => s.a + s.b === 3 && s.c + s.d === 3 && s.a && s.b && s.c && s.d), JSON.stringify(shapes));
const kinds = (await q('select kind, count(*)::int n from auction_log where season_id=$1 group by kind', [sid])).reduce((o, x) => (o[x.kind] = x.n, o), {});
ok(`Round 2 ran (${kinds.round2 || 0}), pick round ran (${kinds.pickorder || 0}), picks ${picks}, time-outs ${timeouts}, auto-sales ${autos}, spill-overs ${kinds.spill || 0}`,
  kinds.round2 === 1 && kinds.pickorder === 1, JSON.stringify(kinds));
ok('spill-over happened and moved money', (kinds.spill || 0) > 0);
const A9 = (await q('select * from auctions where season_id=$1', [sid]))[0];
ok('the seed is revealed at the end', !!A9.seed && A9.status === 'done');

// Check draw from public data only
const pubPlayers = await q('select person_id, pot, rank, r2_eligible from auction_players where season_id=$1', [sid]);
const pubLog = await q('select * from auction_log where season_id=$1 order by id', [sid]);
const pubTeams = await q('select team_id, idx from auction_teams where season_id=$1', [sid]);
const chk = await R.checkDraw({ seed: A9.seed, seedHash: A9.seed_hash, players: pubPlayers, log: pubLog, teams: pubTeams });
ok(`Check draw passes (${chk.lines.length} checks)`, chk.ok, chk.lines.filter(l => l.startsWith('FAIL')).slice(0, 3).join(' | '));
const tamper = pubLog.map(e => (e.kind === 'draw' && e.lot_no === 7 ? { ...e, person_id: pubPlayers.find(p => p.pot === e.pot && p.person_id !== e.person_id).person_id } : e));
ok('Check draw fails when one lot is changed', !(await R.checkDraw({ seed: A9.seed, seedHash: A9.seed_hash, players: pubPlayers, log: tamper, teams: pubTeams })).ok);
ok('Check draw fails with a wrong seed', !(await R.checkDraw({ seed: A9.seed + 'x', seedHash: A9.seed_hash, players: pubPlayers, log: pubLog, teams: pubTeams })).ok);
ok('bids and log are public, no email in them', (await q('select by_name from auction_bids where season_id=$1 union all select by_name from auction_log where season_id=$1', [sid])).every(x => !/@/.test(x.by_name)));
await anon(); await expectErr('anon cannot write the log', "insert into auction_log (season_id, kind, detail) values ($1,'x','x')", [sid]);

// After the auction: hot form ratings, renames allowed, deletes refused, the season can start
await su();
ok('every sold player has his frozen rating for Hot form', await one('select count(*)::int from season_players where season_id=$1 and rating is null', [sid]) === 0);
await as(SH);
await expectOk('after the auction a host can rename a team', "update teams set name='Knights' where id=$1", [T[0].id]);
await expectErr('after the auction teams cannot be deleted (roster import)', 'select import_roster($1,$2)', [sid, '[]'], /come from the auction/);
await expectErr('undo teams after the auction: refused', 'select auction_undo_teams($1,$2)', [sid, 'too late for this'], /has started/);

// ---- migration 034: reset/delete auction (done -> fresh auction, guards for fixtures & active season)
await as(em(5));
await expectErr('non-host cannot reset auction', 'select auction_reset($1,$2)', [sid, 'non-host attempt'], /Only a host/);
await as(SH);
await expectErr('reset auction without reason: refused', 'select auction_reset($1,$2)', [sid, 'no'], /reason/);
await db.query("insert into fixtures (season_id, round, slot, home_team, away_team, colour) values ($1, 0, 0, $2, $3, 1)", [sid, T[0].id, T[1].id]);
await expectErr('reset auction refused when fixtures exist', 'select auction_reset($1,$2)', [sid, 'mock auction finished'], /Delete the fixtures/);
await db.query('delete from fixtures where season_id=$1', [sid]);
await expectOk('reset done auction succeeds when no fixtures exist', 'select auction_reset($1,$2)', [sid, 'discard mock auction']);
await anon();
ok('reset auction cleared auction tables, teams, season_players and logged to seed_log',
  await one('select count(*)::int from auctions where season_id=$1', [sid]) === 0
  && await one('select count(*)::int from auction_players where season_id=$1', [sid]) === 0
  && await one('select count(*)::int from auction_bids where season_id=$1', [sid]) === 0
  && await one('select count(*)::int from teams where season_id=$1', [sid]) === 0
  && await one('select count(*)::int from season_players where season_id=$1', [sid]) === 0
  && (await q("select 1 from seed_log where season_id=$1 and action='auction_reset' and reason='discard mock auction'", [sid])).length === 1);
await as(SH);
await expectOk('fresh auction_create_teams succeeds after reset', 'select auction_create_teams($1)', [sid]);
const A_fresh = (await q('select * from auctions where season_id=$1', [sid]))[0];
ok('fresh auction has a new seed hash', A_fresh.status === 'ready' && A_fresh.seed_hash !== A9.seed_hash);
await expectOk('fresh auction can start and be reset while live', 'select auction_start($1)', [sid]);
await expectOk('reset live auction succeeds', 'select auction_reset($1,$2)', [sid, 'restart live mock']);
ok('after live reset, auction is gone', await one('select count(*)::int from auctions where season_id=$1', [sid]) === 0);

// ---- migration 034: stuck-auction host recovery + pick-round no-BID_STEP check
await as(SH);
await db.query('select auction_create_teams($1)', [sid]);
await db.query('select auction_start($1)', [sid]);
await su();
// Fast-forward to a stuck pick round: leave 2 unsold Pot B players, 2 teams each needing 1 Pot B, trim one team's wallet below base_price.
const T3 = await q('select t.id, a.idx from teams t join auction_teams a on a.team_id = t.id where t.season_id=$1 order by a.idx', [sid]);
const remP = await q("select person_id, pot, base_price from auction_players where season_id=$1 order by rank", [sid]);
// Fill all teams to 6 players except Team 1 and Team 2 each missing 1 Pot B player (we leave 2 unsold Pot B players)
{
  const potB = remP.filter(x => x.pot === 'B');
  const keep2 = new Set([potB[0].person_id, potB[1].person_id]);
  // Assign remaining 38 players cleanly via direct SQL to reach end-state, then force stuck state on the last 2
  await db.query("select set_config('spl.auction', '1', false)");
  const capRows = await q('select team_id, pot from season_players where season_id=$1', [sid]);
  const needByTeam = T3.map(t => {
    const mine = capRows.filter(c => c.team_id === t.id).map(c => c.pot);
    const has = p => mine.filter(x => x === p).length;
    return { id: t.id, idx: t.idx, a: has('A'), b: has('B'), c: has('C'), d: has('D') };
  });
  // Reserve 1 B slot on Team 1 and Team 2
  const toPlace = remP.filter(x => !keep2.has(x.person_id));
  for (const p of toPlace) {
    const ab = p.pot === 'A' || p.pot === 'B';
    const target = needByTeam.find(t => {
      const capB = (t.idx === 1 || t.idx === 2) ? 1 : 0;
      if (ab) return (t.a + t.b) < (3 - capB) && (p.pot === 'A' ? t.a === 0 || (t.b > 0 || (3 - capB - t.a - t.b) > 1) : true);
      return (t.c + t.d) < 3 && (p.pot === 'C' ? t.c === 0 || (t.d > 0 || (3 - t.c - t.d) > 1) : true);
    }) || needByTeam.find(t => ab ? (t.a + t.b) < (3 - ((t.idx === 1 || t.idx === 2) ? 1 : 0)) : (t.c + t.d) < 3);
    target[p.pot.toLowerCase()]++;
    await db.query('insert into season_players (season_id, person_id, team_id, pot) values ($1,$2,$3,$4)', [sid, p.person_id, target.id, p.pot]);
    await db.query("update auction_players set team_id=$1, price=base_price, how='bid' where season_id=$2 and person_id=$3", [target.id, sid, p.person_id]);
  }
  await db.query("select set_config('spl.auction', '0', false)");
  const base0 = Number(potB[0].base_price), base1 = Number(potB[1].base_price);
  // Test pick-round no-BID_STEP: give Team 1 exact base0 (no +25000 headroom), Team 2 below min(base0, base1)
  await db.query('update auction_teams set wallet_ab=$1 where team_id=$2', [base0, T3[0].id]);
  await db.query('update auction_teams set wallet_ab=$1 where team_id=$2', [Math.min(base0, base1) - 100000, T3[1].id]);
  await db.query("update auctions set status='live', phase='pick', pick_order=$1, pick_turn=1, pick_no=1, pick_ends_at=clock_timestamp() + interval '60 seconds' where season_id=$2",
    [T3.map(t => t.id), sid]);
  ok('pick round drops BID_STEP: Team 1 with exact base_price can take player',
    await one('select auction_can_take($1, 1, $2)', [sid, potB[0].person_id]) === true);
  // Now trim Team 1 below base too and trigger stuck via auction_pick_next
  await db.query('update auction_teams set wallet_ab=$1 where team_id=$2', [base0 - 50000, T3[0].id]);
  await db.query("update auctions set pick_turn=null where season_id=$1", [sid]);
  await db.query('select auction_pick_next($1)', [sid]);
  const Astuck = (await q('select * from auctions where season_id=$1', [sid]))[0];
  ok('auction pauses in stuck state when no team can afford remaining base prices', Astuck.status === 'paused' && Astuck.phase === 'pick' && Astuck.pick_turn === null);
  await as(em(5));
  await expectErr('non-host cannot recover stuck auction', 'select auction_resolve_stuck($1,$2,$3,$4)', [sid, T3[0].id, potB[0].person_id, 'host recovery'], /Only a host/);
  await as(SH);
  await expectErr('stuck recovery refuses short reason', 'select auction_resolve_stuck($1,$2,$3,$4)', [sid, T3[0].id, potB[0].person_id, 'bad'], /reason/);
  await expectErr('stuck recovery refuses full/illegal team', 'select auction_resolve_stuck($1,$2,$3,$4)', [sid, T3[2].id, potB[0].person_id, 'wrong team test'], /cannot legally take/);
  await expectOk('stuck recovery assigns player 1 at remaining wallet', 'select auction_resolve_stuck($1,$2,$3,$4)', [sid, T3[0].id, potB[0].person_id, 'recover team 1 shortfall']);
  await expectOk('stuck recovery assigns player 2 and finishes auction', 'select auction_resolve_stuck($1,$2,$3,$4)', [sid, T3[1].id, potB[1].person_id, 'recover team 2 shortfall']);
  const Arec = (await q('select * from auctions where season_id=$1', [sid]))[0];
  ok('stuck auction recovered to done with recover log entries',
    Arec.status === 'done'
    && await one("select count(*)::int from auction_log where season_id=$1 and kind='recover'", [sid]) === 2
    && await one('select count(*)::int from auction_teams where season_id=$1 and (wallet_ab < 0 or wallet_cd < 0)', [sid]) === 0);
}
await as(ORG); await expectOk('an organizer can still delete the whole season', 'delete from seasons where id=$1', [sid]);

// ---- 20 more auctions with different seeds and bid styles: never stuck, always legal, Check draw passes
let runs = 0, good = 0, chkOk = 0;
for (let run = 0; run < 20; run++) {
  await as(ORG);
  const slug = 'r' + run;
  await db.query("insert into seasons (name, slug, n_teams, team_size, board_min) values ($1,$1,8,6,0)", [slug]);
  const s2 = await one('select id from seasons where slug=$1', [slug]);
  await db.query('insert into hosts (email, season_id) values ($1,$2)', [SH, s2]);
  await as(SH); await db.query('select set_entries($1,true)', [s2]);
  for (let i = 1; i <= 48; i++) { await as(em(i)); await db.query('select join_season($1,$2,false,$3)', [s2, CAPS.includes(i), H]); }
  await as(SH);
  await db.query('select seed_save_ratings($1,$2)', [s2, JSON.stringify(Array.from({ length: 48 }, (_, k) => ({ person_id: pid[k + 1], li_rapid: 2200 - k * 15 + (run * 7 + k * 13) % 40 })))]);
  await db.query('select set_entries($1,false)', [s2]); await db.query('select seed_freeze($1,true)', [s2]);
  await db.query('select seed_settings($1,null,$2,$3,$4)', [s2, JSON.stringify(R.DEFAULT_BANDS), run % 3 === 0 ? 2600000 : run % 2 ? 6500000 : 3000000, run % 3 === 0 ? 1400000 : run % 2 ? 3500000 : 1400000]);
  for (const c of CAPS) await db.query('select seed_pick_captain($1,$2,true)', [s2, pid[c]]);
  const chkRows = await q('select ok from seed_start_check($1)', [s2]);
  if (!chkRows.every(r => r.ok)) { await as(ORG); await db.query('delete from seasons where id=$1', [s2]); continue; }
  runs++;
  await db.query('select auction_create_teams($1)', [s2]);
  const TT = await q('select t.id, t.captain_id from teams t where t.season_id=$1', [s2]);
  const ce = Object.fromEntries(TT.map(t => [t.id, emOf[t.captain_id]]));
  await db.query('select auction_start($1)', [s2]);
  await db.query('select auction_next($1,$2)', [s2, 0]);
  const st2 = async () => { await anon(); return one('select auction_state($1)', [s2]); };
  const exp2 = async () => { await su(); await db.query(`update auctions set lot_ends_at = least(lot_ends_at, clock_timestamp() - interval '1 ms'),
    next_at = least(next_at, clock_timestamp() - interval '1 ms'), pick_ends_at = least(pick_ends_at, clock_timestamp() - interval '1 ms') where season_id=$1`, [s2]); };
  let X = await st2(), n = 0, extreme = run % 4 === 3;
  while (X.auction.status === 'live' && n++ < 2000) {
    const A = X.auction;
    if (A.phase !== 'pick' && A.lot_state === 'bidding') {
      let k = rr(10) < 3 ? 0 : 1 + rr(extreme ? 40 : 8);
      while (k-- > 0) {
        const can = X.teams.filter(t => t.team_id !== X.auction.lot_leader && t.max_bid != null && t.max_bid >= X.lot.next_bid);
        if (!can.length) break;
        const t = can[rr(can.length)];
        await as(ce[t.team_id]); await db.query('select auction_bid($1,$2,$3)', [s2, t.team_id, X.lot.next_bid]); X = await st2();
      }
    } else if (A.phase === 'pick' && A.pick_turn != null && rr(2)) {
      const tid = A.pick_order[A.pick_turn - 1], t = X.teams.find(x => x.team_id === tid), legal = X.unsold.filter(p => (p.takers || []).includes(t.idx));
      if (legal.length) { await as(ce[tid]); await db.query('select auction_pick($1,$2,$3)', [s2, tid, legal[rr(legal.length)].person_id]); }
    } else if (A.phase !== 'pick' && A.lot_state !== 'bidding') { await as(SH); await db.query('select auction_next($1,$2)', [s2, A.lot_no]); }
    await exp2(); X = await st2();
  }
  await anon();
  const sh = await q(`select count(*) filter (where sp.pot in ('A','B'))::int ab, count(*) filter (where sp.pot in ('C','D'))::int cd,
    bool_and(true) from season_players sp where sp.season_id=$1 group by sp.team_id`, [s2]);
  const below = await one('select count(*)::int from auction_players where season_id=$1 and (team_id is null or price < base_price)', [s2]);
  const negW = await one('select count(*)::int from auction_teams where season_id=$1 and (wallet_ab < 0 or wallet_cd < 0)', [s2]);
  if (X.auction.status === 'done' && sh.length === 8 && sh.every(x => x.ab === 3 && x.cd === 3) && below === 0 && negW === 0) good++;
  const A2 = (await q('select * from auctions where season_id=$1', [s2]))[0];
  const c2 = await R.checkDraw({ seed: A2.seed, seedHash: A2.seed_hash, players: await q('select person_id, pot, rank, r2_eligible from auction_players where season_id=$1', [s2]),
    log: await q('select * from auction_log where season_id=$1 order by id', [s2]), teams: await q('select team_id, idx from auction_teams where season_id=$1', [s2]) });
  if (c2.ok) chkOk++;
}
ok(`${runs} more auctions (tight and loose wallets, moderate and extreme bids): all complete and legal`, runs >= 10 && good === runs, `${good}/${runs}`);
ok(`Check draw passes on all ${runs}`, chkOk === runs, `${chkOk}/${runs}`);
await su();
const hows = (await q('select how, count(*)::int n from auction_players group by how')).reduce((o, x) => (o[x.how] = x.n, o), {});
ok(`captain picks, time-outs and auto-sales all happened (${JSON.stringify(hows)})`, hows.pick > 0 && hows.timeout > 0 && hows.auto > 0 && hows.bid > 0);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
