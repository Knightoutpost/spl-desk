// Test Season 4 (13 Dec 2026): the 60-player roster the user pasted (tests/season4-players.mjs, real names, git-ignored),
// in Postgres (PGlite). OP (a Team D player) is an organizer who plays; SH (a Team J player) is a season host who plays.
// Covers: roster check (no emails in the paste), import with roles, playing hosts, Lichess ratings and Hot form,
// "last saved by", a full single round robin (9 rounds), board coverage, and the bot parser on look-alike names.
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
import { buildState } from '../js/data.js';
import * as R from '../js/rules.js';
import { parseResults } from '../bot/parse.mjs';
let RAW, ORGANIZER_PLAYS, SEASON_HOST_PLAYS, S4;
try { ({ RAW, ORGANIZER_PLAYS, SEASON_HOST_PLAYS, S4 } = await import('./season4-players.mjs')); }
catch { console.log('SKIP Test Season 4: tests/season4-players.mjs is not here (kept out of git).'); process.exit(0); }

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };
const near = (a, b, e = 1e-6) => Math.abs(a - b) < e;

// ---------------------------------------------------------------- roster check
const opts = { teamSize: 6, nTeams: 10, requireEmail: true };
const raw = R.parseRoster(RAW, opts);
ok('the paste as given is refused: every player needs an email', raw.error && raw.problems.filter(p => /email/i.test(p)).length >= 60, raw.error);
const rowsOf = RAW.split('\n').slice(1).map(l => l.split('\t'));
const mail = li => li.toLowerCase() + '@test.local';
const KPm = mail(ORGANIZER_PLAYS), VIm = mail(SEASON_HOST_PLAYS), ORG = 'organizer@test.local';
const withMail = rowsOf.map(c => { const role = c[2] === SEASON_HOST_PLAYS ? 'host' : (c[5] || ''); return [c[0], c[1], c[2], c[3], mail(c[2]), role, ''].join('\t'); }).join('\n');
const chk = R.parseRoster(withMail, opts);
ok('with emails the roster fits: 10 teams, 60 players', !chk.error && chk.summary.teams === 10 && chk.summary.players === 60, chk.error);
ok('10 captains, no vice-captain, 1 season host in the roster', chk.rows.filter(r => r.captain).length === 10 && !chk.rows.some(r => r.vice) && chk.rows.filter(r => r.host).length === 1);
ok('every team is 3 A/B + 3 C/D', [...new Set(chk.rows.map(r => r.team))].every(t => chk.rows.filter(r => r.team === t && 'AB'.includes(r.pot)).length === 3));
ok('pot mix differs: teams F-J have 2 pot A players, teams A-E 1', ['Team F', 'Team G', 'Team H', 'Team I', 'Team J'].every(t => chk.rows.filter(r => r.team === t && r.pot === 'A').length === 2)
  && ['Team A', 'Team B', 'Team C', 'Team D', 'Team E'].every(t => chk.rows.filter(r => r.team === t && r.pot === 'A').length === 1));
const potCount = p => chk.rows.filter(r => r.pot === p).length;
console.log(`INFO pots: A ${potCount('A')} · B ${potCount('B')} · C ${potCount('C')} · D ${potCount('D')}`);

// ---------------------------------------------------------------- database
const db = new PGlite();
const q = async (sql, p) => (await db.query(sql, p)).rows;
const one = async (sql, p) => Object.values((await q(sql, p))[0])[0];
const su = async () => { await db.exec('reset role'); await db.exec("select set_config('request.jwt.claims','',false)"); };
const as = async email => { await db.exec('reset role'); await db.exec('set role authenticated'); await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ email })]); };
const err = async (sql, p) => { try { await db.query(sql, p); return null; } catch (e) { return e.message; } };
// BT-2 (migration 022): a member posts a Lichess link; the Edge Function checks the game; the service role records the result.
let gseq = 0;
const recErr = async (fid, b, o) => { await db.exec('reset role'); await db.exec(`select set_config('request.jwt.claims','{"role":"service_role"}',false)`); const g = 'Gm' + String(++gseq).padStart(6, '0'); return err('select record_checked_result($1,$2,$3,$4,$5,(select id from people limit 1))', [fid, b, o, 'https://lichess.org/' + g, g]); };
const expectErr = async (n, sql, p, re) => { const m = await err(sql, p); ok(n, m !== null && (!re || re.test(m)), 'got: ' + m); };
const expectOk = async (n, sql, p) => { const m = await err(sql, p); ok(n, m === null, 'got: ' + m); };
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
await db.exec(`insert into hosts (email, permanent) values ('${ORG}', true), ('${KPm}', true)`);

await as(VIm);
await expectErr('SH is not a host before the import', "insert into seasons (name, slug) values ('x','x')");
await as(ORG);
await db.exec("insert into seasons (name, slug, n_teams, team_size, legs) values ('Test Season 4','test-season-4',10,6,1)");
const sid = await one("select id from seasons where slug='test-season-4'");
await expectOk('organizer imports the 60 players with roles', 'select import_roster($1,$2::jsonb)', [sid, JSON.stringify(chk.rows)]);
await su();
ok('SH is a season host of Test Season 4 (role host)', await one('select count(*)::int from hosts where email=$1 and season_id=$2', [VIm, sid]) === 1);
ok('OP stays an organizer (no season host row)', await one('select count(*)::int from hosts where email=$1 and season_id is not null', [KPm]) === 0);
const teams = await q('select id, name, captain_id from teams where season_id=$1 order by name', [sid]);
const T = n => teams.find(t => t.name === 'Team ' + n);
ok('10 teams with a captain each', teams.length === 10 && teams.every(t => t.captain_id));
const people = await q(`select p.id, p.name, p.lichess, sp.pot, sp.team_id from season_players sp join people p on p.id = sp.person_id where sp.season_id=$1`, [sid]);
const P = li => people.find(p => p.lichess === li.toLowerCase());
const OP = P(ORGANIZER_PLAYS), VI = P(SEASON_HOST_PLAYS);
ok('OP plays for Team D, SH for Team J', OP.team_id === T('D').id && VI.team_id === T('J').id);
ok('Lichess IDs with capitals and hyphens are stored lower case', S4.MIXED_CASE_IDS.every(li => P(li)?.lichess === li.toLowerCase()));

// ---------------------------------------------------------------- ratings (before the start)
// Synthetic ratings by pot (tests never call Lichess): A ~1950, B ~1750, C ~1550, D ~1350, spread ±90.
const hash = s => [...s].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 997, 7);
const rating = p => ({ A: 1950, B: 1750, C: 1550, D: 1350 })[p.pot] + (hash(p.lichess) % 181) - 90;
const RAT = Object.fromEntries(people.map(p => [p.lichess.toUpperCase(), rating(p)]));
await as(T('A').captain_id ? mail(people.find(p => p.id === T('A').captain_id).lichess) : ORG);
await expectErr('a captain cannot store ratings', 'select set_ratings($1,$2::jsonb)', [sid, JSON.stringify(RAT)], /Only a host/);
await as(VIm);
ok('SH (season host who plays) stores all 60 ratings', await one('select set_ratings($1,$2::jsonb)', [sid, JSON.stringify(RAT)]) === 60);
await as(KPm);
ok('OP (organizer who plays) can refresh one before the start', await one('select set_ratings($1,$2::jsonb)', [sid, JSON.stringify({ [ORGANIZER_PLAYS]: RAT[ORGANIZER_PLAYS.toUpperCase()] })]) === 1);

// ---------------------------------------------------------------- fixtures, start
await as(ORG);
const rr = R.roundRobin(10);
ok('single round robin of 10 teams: 9 rounds of 5 matches', rr.length === 9 && rr.every(m => m.length === 5));
for (let r = 0; r < 9; r++) {
  await db.query('insert into rounds (season_id, round, day1, day2) values ($1,$2,current_date + 2,current_date + 3)', [sid, r]);
  for (const [i, f] of rr[r].entries())
    await db.query('insert into fixtures (season_id, round, slot, home_team, away_team, colour) values ($1,$2,$3,$4,$5,$6)', [sid, r, i, teams[f.h].id, teams[f.a].id, (r + i) % 2 ? 1 : 2]);
}
ok('board minimum limit with 9 matches and 6 players is 1', R.boardMinLimit ? R.boardMinLimit(10, 6, 1) === 1 : true);
await expectOk('organizer starts Test Season 4', 'select start_season($1)', [sid]);
await as(VIm);
ok('after the start a refetch keeps the start ratings', await one('select set_ratings($1,$2::jsonb)', [sid, JSON.stringify({ [SEASON_HOST_PLAYS.toUpperCase()]: 2400 })]) === 0);

// ---------------------------------------------------------------- the season
const fixturesOf = async r => q('select * from fixtures where season_id=$1 and round=$2 order by slot', [sid, r]);
const fixOf = (fx, t) => fx.find(x => [x.home_team, x.away_team].includes(t.id));
const capMail = t => mail(people.find(p => p.id === t.captain_id).lichess);
const reveal = async r => { await su(); await db.query('update rounds set day1=current_date, day2=current_date + 1 where season_id=$1 and round=$2', [sid, r]); };
const saved = async (fid, tid) => (await q('select saved_by, saved_role from submitted_lineups($1) where fixture_id=$2 and team_id=$3', [sid, fid, tid]))[0];
// Lineup: 2 A/B + 2 C/D; the pairs rotate (k = r mod 3) and the boards shift by floor(r / 3), so every player meets the board minimum.
const lineupFor = (t, r) => {
  const mine = people.filter(p => p.team_id === t.id).sort((a, b) => a.pot.localeCompare(b.pot) || a.lichess.localeCompare(b.lichess));
  const ab = mine.filter(p => 'AB'.includes(p.pot)).map(p => p.id), cd = mine.filter(p => 'CD'.includes(p.pot)).map(p => p.id), k = r % 3;
  const b = [ab[k], cd[k], ab[(k + 1) % 3], cd[(k + 1) % 3]];
  for (let s = 0; s < Math.floor(r / 3); s++) b.push(b.shift());
  return b;
};
let seed = 4041;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const rOf = Object.fromEntries(people.map(p => [p.id, rating(p)]));
rOf[OP.id] = RAT[ORGANIZER_PLAYS.toUpperCase()];
// Results follow the Elo expectation with 15% draws; two "hot" players beat it often.
const HOT = new Set(S4.HOT.map(li => P(li).id));
const outcome = (h, a) => { const e = R.expectedScore(rOf[h] + (HOT.has(h) ? 350 : 0), rOf[a] + (HOT.has(a) ? 350 : 0)), x = rnd(); return x < 0.15 ? 'D' : rnd() < e ? 'H' : 'A'; };
const BPTS = [4, 3.5, 3, 2.5];
let DJ = null, otherFx = null;

for (let r = 0; r < 9; r++) {
  const fx = await fixturesOf(r);
  for (const t of teams) {
    const f = fixOf(fx, t);
    const m = await (async () => { await as(capMail(t)); return err('select submit_lineup($1,$2,$3::uuid[])', [f.id, t.id, lineupFor(t, r)]); })();
    if (m) ok(`R${r + 1} ${t.name} captain lineup`, false, m);
  }
  if (r === 0) {
    const fD = fixOf(fx, T('D')), fJ = fixOf(fx, T('J'));
    await as(KPm);
    ok('R1: OP sees "saved by <Team D captain> (C)" on Team D', JSON.stringify(await saved(fD.id, T('D').id)) === JSON.stringify({ saved_by: people.find(p => p.id === T('D').captain_id).name, saved_role: 'C' }));
    const oD = fD.home_team === T('D').id ? fD.away_team : fD.home_team;
    ok('R1: OP (playing) cannot see who saved the opponent lineup before 23:30', (await saved(fD.id, oD)).saved_by === null);
    ok('R1: OP has host rights only outside Team D matches', await one('select host_of_fixture($1)', [fD.id]) === false && await one('select host_of_fixture($1)', [fJ.id]) === (fJ.id !== fD.id));
    await expectErr('R1: OP cannot correct the opponent lineup in his own match', 'select submit_lineup($1,$2,$3::uuid[])', [fD.id, oD, lineupFor(teams.find(t => t.id === oD), 0)]);
    otherFx = fx.find(x => ![x.home_team, x.away_team].some(id => [T('D').id, T('J').id].includes(id)));
    await expectOk('R1: OP corrects a lineup in another match (host)', 'select submit_lineup($1,$2,$3::uuid[])', [otherFx.id, otherFx.home_team, lineupFor(teams.find(t => t.id === otherFx.home_team), 0)]);
    ok('R1: that lineup now shows "saved by OP (host)"', JSON.stringify(await saved(otherFx.id, otherFx.home_team)) === JSON.stringify({ saved_by: OP.name, saved_role: 'host' }));
    await as(VIm);
    ok('R1: SH has no host rights in Team J matches', await one('select host_of_fixture($1)', [fJ.id]) === false);
    ok('R1: SH keeps host rights in a match without Team J', await one('select host_of_fixture($1)', [otherFx.id]) === true);
  }
  await reveal(r);
  // OP reports his own board as a player; the organizer reports the rest.
  for (const f of fx) {
    const Lh = (await q('select boards from lineups where fixture_id=$1 and team_id=$2', [f.id, f.home_team]))[0].boards;
    const La = (await q('select boards from lineups where fixture_id=$1 and team_id=$2', [f.id, f.away_team]))[0].boards;
    for (let b = 0; b < 4; b++) {
      const o = outcome(Lh[b], La[b]), byKP = Lh[b] === OP.id || La[b] === OP.id;
      let m; if (byKP) m = await recErr(f.id, b, o); else { await as(ORG); m = await err('select report_result($1,$2,$3)', [f.id, b, o]); }
      if (m) ok(`R${r + 1} result ${f.slot}/${b}${byKP ? ' (OP as player)' : ''}`, false, m);
    }
  }
  const dj = fx.find(x => [x.home_team, x.away_team].includes(T('D').id) && [x.home_team, x.away_team].includes(T('J').id));
  if (dj) {
    DJ = { r, f: dj };
    await as(KPm); const kp = await one('select host_of_fixture($1)', [dj.id]);
    await as(VIm); const vi = await one('select host_of_fixture($1)', [dj.id]);
    await as(ORG); const og = await one('select host_of_fixture($1)', [dj.id]);
    ok(`R${r + 1} Team D v Team J: neither OP nor SH is a host there; the other organizer is`, kp === false && vi === false && og === true);
    await su();
    const bJ = (await q('select boards from lineups where fixture_id=$1 and team_id=$2', [dj.id, T('J').id]))[0].boards, vb = bJ.indexOf(VI.id);
    const other = [0, 1, 2, 3].find(b => b !== vb);
    await as(VIm);
    await expectErr(`R${r + 1} Team D v Team J: SH cannot change a result on another board there`, 'select report_result($1,$2,$3)', [dj.id, other, 'D'], /Paste the Lichess game link/);
    if (vb >= 0) { const o = (await q('select outcome from results where fixture_id=$1 and board=$2', [dj.id, vb]))[0].outcome; await su(); await db.query('delete from results where fixture_id=$1 and board=$2', [dj.id, vb]); /* 022: a checked result never replaces an unchecked one */ const mv = await recErr(dj.id, vb, o); ok(`R${r + 1} Team D v Team J: SH's own board is recorded as a checked result`, mv === null, mv); }
    await as(KPm);
    await expectErr(`R${r + 1} Team D v Team J: OP cannot set a forfeit there`, "update fixtures set forfeit='h' where id=$1", [dj.id]);
  }
  await as(ORG);
  await db.query('update rounds set closed=true where season_id=$1 and round=$2', [sid, r]);
}
ok('Team D meets Team J once', !!DJ);
await su();
ok('180 results recorded (9 rounds × 5 matches × 4 boards)', await one('select count(*)::int from results r join fixtures f on f.id=r.fixture_id where f.season_id=$1', [sid]) === 180);

// ---------------------------------------------------------------- state, table, Hot form
const season = (await q('select * from seasons where id=$1', [sid]))[0];
const players = await q(`select sp.team_id, sp.pot, sp.left_round, sp.left_reason, sp.joined_round, sp.rating, json_build_object('id', p.id, 'name', p.name, 'lichess', p.lichess) person
  from season_players sp join people p on p.id = sp.person_id where sp.season_id=$1`, [sid]);
const ids = (await q('select id from fixtures where season_id=$1', [sid])).map(x => x.id);
const S = buildState({ season, players, teams: await q('select * from teams where season_id=$1', [sid]), fixtures: await q('select * from fixtures where season_id=$1', [sid]),
  rounds: await q('select season_id, round, day1::text day1, day2::text day2, closed from rounds where season_id=$1', [sid]), submitted: await q('select * from submitted_lineups($1)', [sid]),
  lineups: await q('select * from lineups where fixture_id = any($1)', [ids]), substitutions: [], results: await q('select * from results where fixture_id = any($1)', [ids]),
  slots: [], bonus: [] });
const table = R.standings(S);
ok('league table: 10 teams, 9 matches each', table.length === 10 && table.every(x => x.P === 9));
const totalBP = table.reduce((a, x) => a + x.BP, 0);
ok('board points handed out = 45 matches × 13', near(totalBP, 45 * 13), String(totalBP));
const board = R.playerBoard(S);
ok('player leaderboard: all 60 players played', board.length === 60);
ok('each player played 6 games (9 matches × 4 boards ÷ 6)', board.every(x => x.G === 6), board.map(x => x.G).join(','));
const cov = S.teams.map((_, t) => R.coverage(S, t));
ok('board minimum 1 met by every player on every board', cov.every(c => Object.values(c.need).every(v => v.every(n => n === 0))));
const form = R.formRows(S), hot = R.hotForm(S);
ok('Hot form: 60 rated players in the form rows', form.length === 60);
ok('Hot form: plus adds up to 0 over the league', near(form.reduce((a, x) => a + x.plus, 0), 0, 1e-6));
ok('Hot form: at most 10 shown, all above expectation', hot.length <= 10 && hot.length > 0 && hot.every(x => x.plus > 0));
ok('Hot form: both seeded "hot" players are above expectation', [...HOT].every(id => form.find(x => x.id === id).plus > 0), [...HOT].map(id => form.find(x => x.id === id).plus.toFixed(2)).join(', '));
ok('Hot form: at least one seeded "hot" player makes the top 10', [...HOT].some(id => hot.some(x => x.id === id)), hot.map(x => x.name).join(', '));
ok('Hot form: OP counted with his 6 games', form.find(x => x.id === OP.id)?.G === 6);
console.log('INFO Hot form top: ' + hot.map(x => `${x.name} (${x.team}, ${x.rating}) +${x.plus.toFixed(2)}`).join(' · '));
console.log('INFO table top 4: ' + table.slice(0, 4).map(x => `${S.teams[x.i].name} ${R.fmt(x.Pts)}`).join(' · '));

// ---------------------------------------------------------------- bot parser with look-alike names
const pl = li => { const p = P(li); return { id: p.id, name: p.name, lichess: p.lichess, telegram: '' }; };
const pairs = S4.BOT_PAIRS.map(([fixtureId, board, h, a]) => ({ fixtureId, board, home: pl(h), away: pl(a) }));
const one1 = t => parseResults(t, pairs).results;
for (const c of S4.BOT_CASES) {
  const r = one1(c.text);
  ok('bot: ' + c.label, c.none ? r.length === 0 : (c.fixtureId === undefined || r[0]?.fixtureId === c.fixtureId) && (c.outcome === undefined || r[0]?.outcome === c.outcome));
}

console.log(`\nTOTAL ${pass + fail}  PASS ${pass}  FAIL ${fail}`);
process.exit(fail ? 1 : 0);
