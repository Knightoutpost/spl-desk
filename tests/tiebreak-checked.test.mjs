// BT-4: checked tiebreak results. Lichess check (pure), core (fakes), migration 023 (PGlite), demo store, bot. No network. Synthetic names only.
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
import * as R from '../js/rules.js';
import { checkGame, checkTiebreakGame } from '../supabase/functions/_shared/lichess-check.js';
import { reportTiebreakCore, buildTiebreak } from '../supabase/functions/_shared/report-core.js';
import { decide, checkMessages } from '../bot/bot.mjs';

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------- checkTiebreakGame
const T0 = Date.UTC(2026, 11, 22, 12, 0), FROM = T0 - 3 * 86400000;
const game = (o = {}) => ({ id: 'AbCd1234', variant: 'standard', status: 'mate', winner: 'white', createdAt: T0, clock: { initial: 300, increment: 5 },
  players: { white: { user: { name: 'Alpha_1', id: 'alpha_1' } }, black: { user: { name: 'Beta_2', id: 'beta_2' } } }, ...o });
const swapped = (o = {}) => game({ players: { white: { user: { name: 'Beta_2', id: 'beta_2' } }, black: { user: { name: 'Alpha_1', id: 'alpha_1' } } }, ...o });
const exp = (o = {}) => ({ home: 'alpha_1', away: 'beta_2', from: FROM, prevAt: null, ...o });
ok('home plays White and wins -> H', same(checkTiebreakGame(game(), exp()), { ok: true, outcome: 'H', at: T0 }));
ok('home plays White and loses -> A', same(checkTiebreakGame(game({ winner: 'black', status: 'resign' }), exp()), { ok: true, outcome: 'A', at: T0 }));
ok('home plays Black, White (away) wins -> A', same(checkTiebreakGame(swapped(), exp()), { ok: true, outcome: 'A', at: T0 }));
ok('home plays Black, Black (home) wins -> H', same(checkTiebreakGame(swapped({ winner: 'black', status: 'outoftime' }), exp()), { ok: true, outcome: 'H', at: T0 }));
ok('draw in either colour order -> D', checkTiebreakGame(game({ winner: undefined, status: 'draw' }), exp()).outcome === 'D' && checkTiebreakGame(swapped({ winner: undefined, status: 'stalemate' }), exp()).outcome === 'D');
ok('flag fall without a winner -> D', checkTiebreakGame(game({ winner: undefined, status: 'outoftime' }), exp()).outcome === 'D');
ok('name case does not matter', checkTiebreakGame(game({ players: { white: { user: { name: 'ALPHA_1', id: 'alpha_1' } }, black: { user: { name: 'BETA_2', id: 'beta_2' } } } }), exp({ home: 'Alpha_1' })).ok);
ok('no end of the window: a game a month later is fine', checkTiebreakGame(game({ createdAt: T0 + 30 * 86400000 }), exp()).ok);
const refuse = (n, g, e, re) => { const c = checkTiebreakGame(g, e); ok(n, c.ok === false && re.test(c.reason) && /^[A-Z].*\.$/.test(c.reason), JSON.stringify(c)); };
refuse('refuse wrong players, message names both', game({ players: { white: { user: { name: 'Gamma_3', id: 'gamma_3' } }, black: { user: { name: 'Beta_2', id: 'beta_2' } } } }), exp(), /alpha_1.*beta_2/);
refuse('refuse one right player twice', game({ players: { white: { user: { name: 'Alpha_1', id: 'alpha_1' } }, black: { user: { name: 'Alpha_1', id: 'alpha_1' } } } }), exp(), /do not match/);
refuse('refuse anonymous player', game({ players: { white: { user: { name: 'Alpha_1', id: 'alpha_1' } }, black: { aiLevel: 3 } } }), exp(), /do not match/);
refuse('refuse 10+5 (a board time control)', game({ clock: { initial: 600, increment: 5 } }), exp(), /time control must be 5\+5/);
refuse('refuse 5+3', game({ clock: { initial: 300, increment: 3 } }), exp(), /5\+5/);
refuse('refuse no clock', game({ clock: undefined }), exp(), /5\+5/);
refuse('refuse before the window', game({ createdAt: FROM - 1 }), exp(), /not played in the playing days/);
refuse('refuse before the previous tiebreak game', game({ createdAt: T0 - 1000 }), exp({ prevAt: T0 }), /before the previous tiebreak game/);
refuse('refuse the previous tiebreak game itself', game(), exp({ prevAt: T0 }), /before the previous tiebreak game/);
ok('after the previous tiebreak game: ok', checkTiebreakGame(game(), exp({ prevAt: T0 - 1000 })).ok);
for (const st of ['created', 'started', 'aborted', 'noStart', 'unknownFinish']) refuse(`refuse status ${st}`, game({ status: st, winner: undefined }), exp(), /Post the link when the game is finished/);
refuse('refuse variant', game({ variant: 'atomic' }), exp(), /atomic.*standard/);
refuse('refuse cheat', game({ status: 'cheat' }), exp(), /Lichess marked this game/);
refuse('refuse mate without a winner', game({ status: 'mate', winner: undefined }), exp(), /no result/);
refuse('refuse null game', null, exp(), /did not return a game/);
ok('checkGame is unchanged for a board (10+5, colours)', checkGame(game({ clock: { initial: 600, increment: 5 } }), { white: 'alpha_1', black: 'beta_2', homeIsWhite: true, timeControl: '10+5', from: FROM, to: T0 + 1 }).outcome === 'H');

// A draw is D (the next game opens); the first decisive game decides (see the demo store block for playoffWinner).
ok('draw then away-side win: D then A', checkTiebreakGame(game({ winner: undefined, status: 'draw' }), exp()).outcome === 'D' && checkTiebreakGame(swapped({ createdAt: T0 + 1 }), exp({ prevAt: T0 })).outcome === 'A');

// ---------------------------------------------------------------- buildTiebreak and reportTiebreakCore (fakes)
const rows = {
  fixture: { id: 'f1', round: 100, colour: 1, home_team: 'th', away_team: 'ta' }, season: { time_control: '10+5', team_size: 6, league_boards: 4 },
  round: { day1: '2026-12-20', day2: '2026-12-21' }, pair: { home_person: 'hp', away_person: 'ap' },
  people: [{ id: 'hp', lichess: 'Alpha_1' }, { id: 'ap', lichess: 'Beta_2' }], prevAt: null,
};
{
  const b = buildTiebreak(rows, 0);
  ok('buildTiebreak: both usernames, window start 00:00 IST on day 1, no end', b.home === 'Alpha_1' && b.away === 'Beta_2' && b.from === Date.UTC(2026, 11, 19, 18, 30) && !('to' in b));
  ok('buildTiebreak: previous game time passed on', buildTiebreak({ ...rows, prevAt: 5 }, 1).prevAt === 5);
  ok('buildTiebreak: no round row refused', /no playing days/.test(buildTiebreak({ ...rows, round: null }, 0).error || ''));
  ok('buildTiebreak: round without day 2 refused', /no playing days/.test(buildTiebreak({ ...rows, round: { day1: '2026-12-20', day2: null } }, 0).error || ''));
  ok('buildTiebreak: a league fixture refused', /only in a playoff/.test(buildTiebreak({ ...rows, fixture: { ...rows.fixture, round: 0 } }, 0).error || ''));
  ok('buildTiebreak: pair not known refused', /captain must pick/.test(buildTiebreak({ ...rows, pair: { home_person: 'hp', away_person: null } }, 0).error || ''));
  ok('buildTiebreak: a player without Lichess username refused', /no Lichess username/.test(buildTiebreak({ ...rows, people: [rows.people[0]] }, 0).error || ''));
  ok('buildTiebreak: game 7 of 6 refused', /Pick a tiebreak game/.test(buildTiebreak(rows, 6).error || ''));
}
const mk = (o = {}) => {
  const calls = { rec: [], fetch: [] };
  const deps = { personId: 'p1', loadTiebreak: async () => buildTiebreak(rows, 0), fetchGame: async id => { calls.fetch.push(id); return game({ players: { white: { user: { name: 'Alpha_1', id: 'alpha_1' } }, black: { user: { name: 'Beta_2', id: 'beta_2' } } } }); },
    record: async a => { calls.rec.push(a); return {}; }, ...o };
  return { deps, calls };
};
{ const { deps, calls } = mk(); const r = await reportTiebreakCore({ fixtureId: 'f1', game: 0, url: 'https://lichess.org/AbCd1234/black' }, deps);
  ok('core: match -> ok H with the game time', r.ok && r.outcome === 'H' && r.gameId === 'AbCd1234' && r.gameAt === T0);
  ok('core: record gets canonical link, person, time', calls.rec.length === 1 && calls.rec[0].url === 'https://lichess.org/AbCd1234' && calls.rec[0].personId === 'p1' && calls.rec[0].gameAt === T0 && calls.rec[0].game === 0); }
{ const { deps, calls } = mk(); const r = await reportTiebreakCore({ fixtureId: 'f1', game: 0, url: 'https://example.com/x' }, deps);
  ok('core: bad link refused before any fetch', !r.ok && /Paste the Lichess game link/.test(r.reason) && calls.fetch.length === 0); }
{ const { deps, calls } = mk({ personId: null }); const r = await reportTiebreakCore({ fixtureId: 'f1', game: 0, url: 'https://lichess.org/AbCd1234' }, deps);
  ok('core: no person refused', !r.ok && /not linked/.test(r.reason) && calls.rec.length === 0); }
{ const { deps, calls } = mk({ fetchGame: async () => game({ clock: { initial: 600, increment: 5 } }) }); const r = await reportTiebreakCore({ fixtureId: 'f1', game: 0, url: 'https://lichess.org/AbCd1234' }, deps);
  ok('core: 10+5 refused, nothing recorded', !r.ok && /5\+5/.test(r.reason) && calls.rec.length === 0); }
{ const { deps } = mk({ fetchGame: async () => null }); const r = await reportTiebreakCore({ fixtureId: 'f1', game: 0, url: 'https://lichess.org/AbCd1234' }, deps);
  ok('core: unknown game refused', !r.ok && /no game with this link/.test(r.reason)); }
{ const { deps } = mk({ fetchGame: async () => { throw new Error('down'); } }); const r = await reportTiebreakCore({ fixtureId: 'f1', game: 0, url: 'https://lichess.org/AbCd1234' }, deps);
  ok('core: Lichess down refused', !r.ok && /did not answer/.test(r.reason)); }
{ const { deps } = mk({ record: async () => ({ error: 'This Lichess game is already saved as another result.' }) }); const r = await reportTiebreakCore({ fixtureId: 'f1', game: 0, url: 'https://lichess.org/AbCd1234' }, deps);
  ok('core: database refusal passed on', !r.ok && /already saved/.test(r.reason)); }

// ---------------------------------------------------------------- migration 023 in PGlite
const db = new PGlite();
const q = async (sql, p) => (await db.query(sql, p)).rows;
const su = async () => { await db.exec('reset role'); await db.exec("select set_config('request.jwt.claims','',false)"); };
const as = async email => { await db.exec('reset role'); await db.exec('set role authenticated'); await db.query("select set_config('request.jwt.claims',$1,false)", [JSON.stringify({ email })]); };
const svc = async () => { await db.exec('reset role'); await db.exec('set role service_role'); await db.exec(`select set_config('request.jwt.claims','{"role":"service_role"}',false)`); };
const err = async (sql, p) => { try { if (p) await db.query(sql, p); else await db.exec(sql); return null; } catch (e) { return e.message; } };
const expectErr = async (n, sql, p, re) => { const m = await err(sql, p); ok(n, m !== null && (!re || re.test(m)), 'got: ' + m); };
const expectOk = async (n, sql, p) => { const m = await err(sql, p); ok(n, m === null, 'got: ' + m); };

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
try { await db.exec(fs.readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8')); ok('schema.sql loads', true); }
catch (e) { ok('schema.sql loads', false, e.message); process.exit(1); }
const mig = fs.readFileSync(new URL('../supabase/migrations/023_checked_tiebreaks.sql', import.meta.url), 'utf8');
await su();
{ const m = await err(mig); ok('migration 023 runs a second time', m === null, m); }
{ const m = await err(mig); ok('migration 023 runs a third time', m === null, m); }

const HOST = 'host@x.com';
await db.exec(`insert into hosts (email, permanent) values ('${HOST}', true)`);
await as(HOST);
await db.exec("insert into seasons (name, slug, board_min) values ('S1','s1',0)");
const s1 = (await q("select id from seasons where slug='s1'"))[0].id;
const imp = [];
for (let t = 1; t <= 4; t++) for (let k = 1; k <= 6; k++)
  imp.push({ team: 'Team ' + t, name: `P${t}_${k}`, lichess: `u${t}_${k}`, pot: ['A', 'B', 'A', 'C', 'D', 'C'][k - 1], email: `p${t}_${k}@x.com`, captain: k === 1 });
await db.query('select import_roster($1,$2::jsonb)', [s1, JSON.stringify(imp)]);
await su();
const teams = await q('select id, name from teams where season_id=$1 order by name', [s1]);
const [H, A] = [teams[0], teams[3]];
const roster = async t => (await q('select p.id, p.lichess from season_players sp join people p on p.id = sp.person_id where sp.team_id=$1 order by p.lichess', [t.id]));
const hr = await roster(H), ar = await roster(A);
await as(HOST);
await db.query('insert into rounds (season_id, round, day1, day2) values ($1,0,current_date - 5,current_date - 4), ($1,1,current_date - 3,current_date - 2)', [s1]);
await db.query('insert into fixtures (season_id,round,slot,home_team,away_team) values ($1,0,0,$2,$3), ($1,1,0,$2,$3)', [s1, H.id, A.id]);
await db.query('select start_season($1)', [s1]);
await su();
// League games: round 0 lineup = players 0..3, round 1 lineup = players 4, 0, 1, 2 -> player 5 has 0 games (single candidate); players 3 and 4 have 1 game.
const lf = await q('select id, round from fixtures where season_id=$1 order by round', [s1]);
for (const [ro, ix] of [[0, [0, 1, 2, 3]], [1, [4, 0, 1, 2]]]) for (const [t, r] of [[H, hr], [A, ar]])
  await db.query('insert into lineups (fixture_id, team_id, boards) values ($1,$2,$3::uuid[])', [lf[ro].id, t.id, ix.map(i => r[i].id)]);
// The playoff match: stage 1, round 100, all 6 boards drawn (level).
await db.query('insert into rounds (season_id, round, day1, day2) values ($1,100,current_date - 1,current_date + 1)', [s1]);
const PF = (await q('insert into fixtures (season_id,round,slot,home_team,away_team,colour) values ($1,100,0,$2,$3,1) returning id', [s1, H.id, A.id]))[0].id;
for (let b = 0; b < 6; b++) await db.query("insert into results (fixture_id, board, outcome) values ($1,$2,'D')", [PF, b]);
const person = (await q("select id from people where lichess='u1_2'"))[0].id;
const U = (r, i) => r[i].id;
const tbrow = async g => (await su(), await q('select home_person, away_person, outcome, game_id, checked_at, game_url, game_at, reported_by from tiebreaks where fixture_id=$1 and game=$2', [PF, g]))[0];
const rec = (g, o, id, at = new Date().toISOString()) => [PF, g, o, 'https://lichess.org/' + id, id, at, person];
const RC = "select record_checked_tiebreak($1,$2,$3,$4,$5,$6,$7)";
const GA = 'u1_1';

ok('tiebreaks has the new columns', (await q("select count(*)::int c from information_schema.columns where table_name='tiebreaks' and column_name in ('game_id','checked_at','game_url','game_at','reported_by')"))[0].c === 5);
ok('database: the match is level, tiebreak game 1 is open', (await q('select tiebreak_open($1,0) o', [PF]))[0].o === true);
ok('app and database agree on the candidates of game 1 (player 6 of each team)', (await q('select tiebreak_candidates($1,$2,0) c', [PF, H.id]))[0].c.join() === U(hr, 5) && (await q('select tiebreak_candidates($1,$2,0) c', [PF, A.id]))[0].c.join() === U(ar, 5));

// tiebreak_pair
{ const p = (await q('select * from tiebreak_pair($1,0)', [PF]))[0]; ok('tiebreak_pair: single candidate of each side', p.home_person === U(hr, 5) && p.away_person === U(ar, 5), JSON.stringify(p)); }
ok('tiebreak_pair writes nothing', (await q('select count(*)::int c from tiebreaks where fixture_id=$1', [PF]))[0].c === 0);
ok('tiebreak_pair: unknown fixture gives no row', (await q('select * from tiebreak_pair(gen_random_uuid(),0)')).length === 0);

// report_tiebreak: non-host refused
await as('p1_1@x.com');
await expectErr('captain: report_tiebreak refused with the link message', "select report_tiebreak($1,0,'D')", [PF], /Paste the Lichess game link\. The app checks the game/);
await as('p1_6@x.com');
await expectErr('the playing player: report_tiebreak refused', "select report_tiebreak($1,0,'D')", [PF], /Paste the Lichess game link/);
await as('p2_1@x.com');
await expectErr('captain of another team: report_tiebreak refused', "select report_tiebreak($1,0,'D')", [PF], /Paste the Lichess game link/);
await db.exec('reset role'); await db.exec('set role anon');
await expectErr('anon: report_tiebreak refused', "select report_tiebreak($1,0,'D')", [PF], /Paste the Lichess game link/);

// record_checked_tiebreak: who may call it
await as('p1_6@x.com');
await expectErr('authenticated cannot call record_checked_tiebreak', RC, rec(0, 'H', 'AbCd1234'), /permission denied/);
await as(HOST);
await expectErr('host cannot call record_checked_tiebreak either', RC, rec(0, 'H', 'AbCd1234'), /permission denied/);
await db.exec('reset role'); await db.exec('set role anon');
await expectErr('anon cannot call record_checked_tiebreak', RC, rec(0, 'H', 'AbCd1234'), /permission denied/);

// record_checked_tiebreak: validation
await svc();
await expectErr('outcome X refused', RC, rec(0, 'X', 'AbCd1234'), /win or a draw/);
await expectErr('bad game id refused', RC, [PF, 0, 'H', 'https://lichess.org/abc', 'abc', new Date().toISOString(), person], /not valid/);
await expectErr('bad link refused', RC, [PF, 0, 'H', 'https://evil.com/AbCd1234', 'AbCd1234', new Date().toISOString(), person], /not valid/);
await expectErr('unknown person refused', RC, [PF, 0, 'H', 'https://lichess.org/AbCd1234', 'AbCd1234', new Date().toISOString(), '00000000-0000-0000-0000-000000000000'], /Player not found/);
await expectErr('league fixture refused', RC, [lf[0].id, 0, 'H', 'https://lichess.org/AbCd1234', 'AbCd1234', new Date().toISOString(), person], /only in a playoff/);
await expectErr('game 2 refused while game 1 has no draw', RC, rec(1, 'H', 'AbCd1234'), /every earlier tiebreak game is drawn/);
await su(); await db.query('update rounds set day2 = null where season_id=$1 and round=100', [s1]); await svc();
await expectErr('round without playing days refused', RC, rec(0, 'H', 'AbCd1234'), /no playing days/);
await su(); await db.query('update rounds set day2 = current_date + 1 where season_id=$1 and round=100', [s1]); await svc();
await as(HOST); await db.query("update seasons set status='completed' where id=$1", [s1]); await svc();
await expectErr('completed season refused', RC, rec(0, 'H', 'AbCd1234'), /not being played/);
await as(HOST); await db.query("update seasons set status='active' where id=$1", [s1]);
await su(); await db.query("delete from results where fixture_id=$1 and board=5", [PF]); await svc();
await expectErr('match not complete (5 of 6 boards) refused', RC, rec(0, 'H', 'AbCd1234'), /every earlier tiebreak game is drawn/);
await su(); await db.query("insert into results (fixture_id, board, outcome) values ($1,5,'D')", [PF]);

// Game 1: single candidates fill in on their own (no row exists yet)
await svc();
await expectOk('service role: record_checked_tiebreak game 1 ok (players filled in, no row before)', RC, rec(0, 'D', 'AbCd1234', '2026-12-20T10:00:00Z'));
{ const r = await tbrow(0); ok('stored: outcome, players, game_id, checked_at, link, game_at, reporter', r.outcome === 'D' && r.home_person === U(hr, 5) && r.away_person === U(ar, 5) && r.game_id === 'AbCd1234' && r.checked_at && r.game_url === 'https://lichess.org/AbCd1234' && new Date(r.game_at).toISOString() === '2026-12-20T10:00:00.000Z' && r.reported_by === person, JSON.stringify(r)); }
await expectOk('same game again on the same game number ok', RC, rec(0, 'D', 'AbCd1234', '2026-12-20T10:00:00Z'));
await expectErr('same game on tiebreak game 2 refused (id used by another tiebreak row)', RC, rec(1, 'H', 'AbCd1234', '2026-12-20T11:00:00Z'), /already saved as another result|pick/);
ok('draw opens game 2', (await q('select tiebreak_open($1,1) o', [PF]))[0].o === true);
{ const p = (await q('select * from tiebreak_pair($1,1)', [PF]))[0]; ok('tiebreak_pair: game 2 has two candidates per side, so no player', p.home_person === null && p.away_person === null, JSON.stringify(p)); }
await svc();
await expectErr('game 2 without a pick: two candidates share the fewest games', RC, rec(1, 'H', 'EfGh5678', '2026-12-20T11:00:00Z'), /captain must pick the tiebreak player first/);
// the captains pick (row exists with players and outcome null)
const c2h = (await q('select tiebreak_candidates($1,$2,1) c', [PF, H.id]))[0].c, c2a = (await q('select tiebreak_candidates($1,$2,1) c', [PF, A.id]))[0].c;
ok('game 2 candidates: two per side, player 6 is out', c2h.length === 2 && c2a.length === 2 && !c2h.includes(U(hr, 5)));
await as('p1_1@x.com'); await expectOk('captain of the home team picks the player', 'select set_tiebreak_player($1,$2,1,$3)', [PF, H.id, c2h[0]]);
await as('p4_1@x.com'); await expectOk('captain of the away team picks the player', 'select set_tiebreak_player($1,$2,1,$3)', [PF, A.id, c2a[0]]);
ok('a row with players and no outcome exists', await (async () => { const r = await tbrow(1); return r && r.outcome === null && r.home_person === c2h[0]; })());
{ const p = (await q('select * from tiebreak_pair($1,1)', [PF]))[0]; ok('tiebreak_pair returns the stored picks', p.home_person === c2h[0] && p.away_person === c2a[0]); }
await svc();
await expectErr('game 2 played before game 1: refused', RC, rec(1, 'H', 'EfGh5678', '2026-12-20T09:00:00Z'), /before the previous tiebreak game/);
await expectErr('game 2 at the same time as game 1: refused', RC, rec(1, 'H', 'EfGh5678', '2026-12-20T10:00:00Z'), /before the previous tiebreak game/);
await expectOk('game 2 after game 1: the empty row takes the checked result', RC, rec(1, 'A', 'EfGh5678', '2026-12-20T11:00:00Z'));
{ const r = await tbrow(1); ok('game 2 stored with the picked players', r.outcome === 'A' && r.game_id === 'EfGh5678' && r.home_person === c2h[0] && r.away_person === c2a[0]); }
{ const L = await (async () => { await su(); return null; })(); }
await svc();
await expectErr('game 3 refused: game 2 was decisive', RC, rec(2, 'H', 'IjKl9012', '2026-12-20T12:00:00Z'), /every earlier tiebreak game is drawn/);

// No overwrite: another game on a checked row, a host result
await expectErr('another game on a checked tiebreak game refused', RC, rec(1, 'H', 'MnOp3456', '2026-12-20T12:00:00Z'), /already has a result from another Lichess game/);
ok('first checked result kept', (await tbrow(1)).game_id === 'EfGh5678');
await expectOk('same game on a checked row again ok', RC, rec(1, 'A', 'EfGh5678', '2026-12-20T11:00:00Z'));

// Host path: still works, clears the check
await as(HOST);
await expectOk('host: report_tiebreak changes a checked result', "select report_tiebreak($1,1,'H')", [PF]);
{ const r = await tbrow(1); ok('host change clears game_id, checked_at, game_url, game_at', r.outcome === 'H' && r.game_id === null && r.checked_at === null && r.game_url === null && r.game_at === null, JSON.stringify(r)); }
await svc();
await expectErr('a checked result never replaces a host result', RC, rec(1, 'A', 'MnOp3456', '2026-12-20T12:00:00Z'), /not checked on Lichess\. Ask a host/);
ok('host result kept', (await tbrow(1)).outcome === 'H');
await as(HOST);
await expectOk('host: report_tiebreak with no link on game 1 (change D to D keeps working)', "select report_tiebreak($1,0,'D')", [PF]);
{ const r = await tbrow(0); ok('host save of the same outcome clears the check too', r.outcome === 'D' && r.game_id === null && r.checked_at === null); }
await as(HOST);
await expectOk('host: clears a tiebreak result', "select report_tiebreak($1,1,'')", [PF]);
ok('cleared result is empty and unchecked', await (async () => { const r = await tbrow(1); return r.outcome === null && r.game_id === null; })());
await svc();
await expectOk('a freed game id can be checked again (game 1 row is empty of marks)', RC, rec(1, 'A', 'AbCd1234', '2026-12-20T11:00:00Z'));
await su(); await db.query('update tiebreaks set outcome=null where fixture_id=$1 and game=1', [PF]);
// direct table update by a host also clears the mark when the outcome changes
await svc();
await expectOk('re-check game 2', RC, rec(1, 'A', 'EfGh5678', '2026-12-20T11:00:00Z'));
await su();
await db.query("update tiebreaks set outcome='H' where fixture_id=$1 and game=1", [PF]);
{ const r = await tbrow(1); ok('direct outcome change clears the mark', r.outcome === 'H' && r.game_id === null && r.checked_at === null && r.game_at === null); }
await db.query("update tiebreaks set game_id=null where fixture_id=$1 and game=0", [PF]);

// Game id used by a board result is refused
await db.query("update results set game_id='ZzZz0000' where fixture_id=$1 and board=0", [PF]);
await db.query('update tiebreaks set outcome=null where fixture_id=$1 and game=1', [PF]);
await svc();
await expectErr('game id used by a board result refused', RC, rec(1, 'A', 'ZzZz0000', '2026-12-20T11:00:00Z'), /already saved as another result/);
await su(); await db.query("update results set game_id=null where fixture_id=$1 and board=0", [PF]);

// Single-candidate auto-fill after picks: delete game 2 row and use a team with a single candidate in game 2
// (covered by game 1 above). RLS stays on.
ok('RLS on tiebreaks', (await q("select relrowsecurity r from pg_class where relname='tiebreaks'"))[0].r === true);
await as('p1_6@x.com');
await expectErr('player cannot insert into tiebreaks directly', "insert into tiebreaks (fixture_id, game, outcome) values ($1,5,'H')", [PF]);
ok('player cannot update tiebreaks directly (no row changes)', (await db.query("update tiebreaks set outcome='A' where fixture_id=$1 and game=0", [PF])).affectedRows === 0);

// ---------------------------------------------------------------- demo store parity
{
  const mem = new Map();
  globalThis.localStorage = { getItem: k => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k) };
  globalThis.crypto ??= (await import('node:crypto')).webcrypto;
  const { demoStore } = await import('../js/data.js');
  let store = demoStore();
  const key = [...mem.keys()].find(k => !k.endsWith('-as')), d0 = JSON.parse(mem.get(key));
  const sea = d0.seasons.find(s => s.status === 'active');
  const tms = d0.teams.filter(t => t.season_id === sea.id);
  const [th, ta] = tms;
  const pl = t => d0.season_players.filter(x => x.team_id === t.id).map(x => x.person_id);
  const hp = pl(th), ap = pl(ta);
  const li = id => d0.people.find(p => p.id === id).lichess;
  const day = n => { const x = new Date(Date.now() + n * 86400000); return x.toISOString().slice(0, 10); };
  d0.rounds.push({ season_id: sea.id, round: 100, day1: day(-1), day2: day(1), closed: false });
  d0.fixtures.push({ id: 'po-tb', season_id: sea.id, round: 100, slot: 0, home_team: th.id, away_team: ta.id, colour: 1 });
  for (let b = 0; b < 6; b++) d0.results.push({ fixture_id: 'po-tb', board: b, outcome: 'D', game_url: null, source: 'app' });
  d0.tiebreaks.push({ fixture_id: 'po-tb', game: 0, home_person: hp[0], away_person: ap[0], outcome: null });
  mem.set(key, JSON.stringify(d0));
  store = demoStore();
  const msg = async f => { try { await f(); return null; } catch (e) { return e.message; } };
  const lgame = (id, w, b, o = {}) => ({ id, variant: 'standard', status: 'mate', winner: 'white', createdAt: Date.now() - 3600e3, clock: { initial: 300, increment: 5 },
    players: { white: { user: { id: li(w).toLowerCase(), name: li(w) } }, black: { user: { id: li(b).toLowerCase(), name: li(b) } } }, ...o });
  let games = {};
  globalThis.fetch = async url => { const id = String(url).split('/').pop(); return games[id] ? { status: 200, ok: true, json: async () => games[id] } : { status: 404, ok: false }; };
  const url = id => 'https://lichess.org/' + id;
  const tb = () => JSON.parse(mem.get(key)).tiebreaks;

  store.setActAs(hp[1]);
  ok('demo: non-host report_tiebreak refused with the link message', /Paste the Lichess game link/.test(await msg(() => store.reportTiebreak('po-tb', 0, 'H'))));
  ok('demo: bad link refused', /Paste the Lichess game link, for example/.test(await msg(() => store.reportCheckedTiebreak('po-tb', 0, 'https://x.com/a'))));
  games.AAAA1111 = lgame('AAAA1111', hp[0], ap[0], { clock: { initial: 600, increment: 5 } });
  ok('demo: 10+5 refused', /5\+5/.test(await msg(() => store.reportCheckedTiebreak('po-tb', 0, url('AAAA1111')))));
  games.AAAA1111 = lgame('AAAA1111', hp[2], ap[0]);
  ok('demo: wrong players refused, names both', new RegExp(`${li(hp[0]).toLowerCase()}.*${li(ap[0]).toLowerCase()}`).test(await msg(() => store.reportCheckedTiebreak('po-tb', 0, url('AAAA1111')))));
  games.AAAA1111 = lgame('AAAA1111', ap[0], hp[0], { winner: 'black' });
  ok('demo: colours reversed is fine: home (Black) wins -> saved H', await msg(() => store.reportCheckedTiebreak('po-tb', 0, url('AAAA1111'))) === null && tb()[0].outcome === 'H' && tb()[0].game_id === 'AAAA1111' && !!tb()[0].checked_at && !!tb()[0].game_at);
  { const L = await store.loadSeason(sea.id), x = L.po.tiebreaks['0|0']?.[0];
    ok('demo: the state carries the link and the check mark', x && x.checked === true && x.url === 'https://lichess.org/AAAA1111' && x.res === 'H', JSON.stringify(x)); }
  games.BBBB2222 = lgame('BBBB2222', hp[0], ap[0]);
  ok('demo: another game on a checked row refused', /result from another Lichess game/.test(await msg(() => store.reportCheckedTiebreak('po-tb', 0, url('BBBB2222')))));
  ok('demo: game 2 refused: game 1 was decisive', /every earlier tiebreak game is drawn/.test(await msg(() => store.reportCheckedTiebreak('po-tb', 1, url('BBBB2222')))));
  // host path clears the check
  store.setActAs('admin');
  ok('demo: host report_tiebreak ok', await msg(() => store.reportTiebreak('po-tb', 0, 'D')) === null);
  ok('demo: host change clears the check', tb()[0].outcome === 'D' && tb()[0].game_id === null && tb()[0].checked_at === null && tb()[0].game_at === null);
  // game 2: picks, order rule, host result not overwritten
  const d1 = JSON.parse(mem.get(key)); d1.tiebreaks.push({ fixture_id: 'po-tb', game: 1, home_person: hp[1], away_person: ap[1], outcome: null }); mem.set(key, JSON.stringify(d1));
  store = demoStore(); store.setActAs(hp[2]);
  games.CCCC3333 = lgame('CCCC3333', hp[1], ap[1], { createdAt: Date.now() - 7200e3, status: 'draw', winner: undefined });
  ok('demo: no previous game time (host result): any time after the window start is fine', await msg(() => store.reportCheckedTiebreak('po-tb', 1, url('CCCC3333'))) === null && tb()[1].outcome === 'D' && tb()[1].game_id === 'CCCC3333');
  games.DDDD4444 = lgame('DDDD4444', hp[1], ap[1], { createdAt: Date.now() - 9000e3 });
  ok('demo: the same row again with another game refused', /another Lichess game/.test(await msg(() => store.reportCheckedTiebreak('po-tb', 1, url('DDDD4444')))));
  games.CCCC3333 = lgame('CCCC3333', hp[0], ap[0], { status: 'draw', winner: undefined });
  ok('demo: game id of another tiebreak refused', /already saved as another result/.test(await msg(() => store.reportCheckedTiebreak('po-tb', 0, url('CCCC3333')))));
  games.CCCC3333 = lgame('CCCC3333', hp[1], ap[1], { createdAt: Date.now() - 7200e3, status: 'draw', winner: undefined });
  // game 1 re-checked after game 2 exists: order rule (game 1 checked at game_at of game 2 is not applicable; use game 3)
  const d2 = JSON.parse(mem.get(key)); d2.tiebreaks.push({ fixture_id: 'po-tb', game: 2, home_person: hp[2], away_person: ap[2], outcome: null }); mem.set(key, JSON.stringify(d2));
  store = demoStore(); store.setActAs(hp[3]);
  games.EEEE5555 = lgame('EEEE5555', hp[2], ap[2], { createdAt: Date.now() - 8000e3 });
  ok('demo: game 3 played before game 2 refused', /before the previous tiebreak game/.test(await msg(() => store.reportCheckedTiebreak('po-tb', 2, url('EEEE5555')))));
  games.EEEE5555 = lgame('EEEE5555', hp[2], ap[2], { createdAt: Date.now() - 1000e3 });
  ok('demo: game 3 after game 2 ok, first decisive game decides', await msg(() => store.reportCheckedTiebreak('po-tb', 2, url('EEEE5555'))) === null && tb()[2].outcome === 'H');
  { const L = await store.loadSeason(sea.id); ok('demo: games D, D, H: the first decisive game decides, the home team wins', R.playoffWinner(L.po, 0, 0) === 'h', JSON.stringify(L.po.tiebreaks['0|0'])); }
  store.setActAs('guest');
  ok('demo: a guest cannot post', /Sign in first/.test(await msg(() => store.reportCheckedTiebreak('po-tb', 2, url('EEEE5555')))));
}

// ---------------------------------------------------------------- bot
{
  const people = [{ id: 'h0', name: 'Aarav', lichess: 'aarav99' }, { id: 'a0', name: 'Neha', lichess: 'nehaq' }, { id: 'h1', name: 'Bela', lichess: 'bela_b' }, { id: 'a1', name: 'Omar', lichess: 'omar_o' }];
  const d = () => ({
    season: { id: 's1', name: 'S', status: 'active', league_boards: 4, team_size: 6, time_control: '10+5' },
    round: { season_id: 's1', round: 100, day1: '2026-12-20', day2: '2026-12-21', closed: false },
    fixtures: [{ id: 'f1', slot: 0, home_team: 't1', away_team: 't2', colour: 1, round: 100 }],
    teams: [{ id: 't1', name: 'Rook Lift' }, { id: 't2', name: 'Pawn Storm' }],
    lineups: [{ fixture_id: 'f1', team_id: 't1', boards: ['h1', 'h0', 'h1', 'h1', 'h1', 'h1'] }, { fixture_id: 'f1', team_id: 't2', boards: ['a1', 'a0', 'a1', 'a1', 'a1', 'a1'] }],
    people, contacts: [{ person_id: 'h1', telegram: 'belat' }], slots: [], results: [], sent: [], chatId: '-100', now: new Date('2026-12-23T12:00:00Z'),
    tiebreakPairs: [{ fixtureId: 'f1', game: 0, home: people[0], away: people[1], prevAt: null, have: null }],
    // 12:00 IST on 23 Dec: after the results cutoff of day 2 (a tiebreak has no end of the window).
    updates: [{ update_id: 1, message: { message_id: 7, date: Date.parse('2026-12-23T06:30:00Z') / 1000, chat: { id: -100 }, from: { username: 'belat' }, text: 'tiebreak done https://lichess.org/AbCd1234' } }],
  });
  const g = (w, b, o = {}) => ({ id: 'AbCd1234', variant: 'standard', status: 'mate', winner: 'white', createdAt: Date.parse('2026-12-23T06:00:00Z'), clock: { initial: 300, increment: 5 },
    players: { white: { user: { id: w, name: w } }, black: { user: { id: b, name: b } } }, ...o });
  const fetchWith = game => async () => game;
  {
    const x = d(); x.checks = await checkMessages(x, { fetchGame: fetchWith(g('nehaq', 'aarav99')) });
    const acts = decide(x).actions.filter(a => a.type === 'result');
    ok('bot: a game of the tiebreak pair (away player White) is recorded through the tiebreak path, after the results cutoff',
      acts.length === 1 && acts[0].rpc === 'record_checked_tiebreak' && acts[0].args.p_game === 0 && acts[0].args.p_outcome === 'A' && acts[0].args.p_game_id === 'AbCd1234' && acts[0].args.p_person === 'h1'
      && acts[0].args.p_game_at === '2026-12-23T06:00:00.000Z' && /tiebreak 1: Aarav 0–1 Neha/.test(acts[0].okText), JSON.stringify(acts));
  }
  {
    const x = d(); x.checks = await checkMessages(x, { fetchGame: fetchWith(g('aarav99', 'nehaq')) });
    const a = decide(x).actions.filter(a => a.type === 'result');
    ok('bot: home player White wins -> H', a.length === 1 && a[0].args.p_outcome === 'H');
  }
  {
    const x = d(); x.checks = await checkMessages(x, { fetchGame: fetchWith(g('aarav99', 'nehaq', { clock: { initial: 600, increment: 5 } })) });
    const a = decide(x).actions;
    ok('bot: 10+5 tiebreak game is refused with a reply', !a.some(v => v.type === 'result') && a.some(v => v.type === 'send' && /5\+5/.test(v.text)));
  }
  {
    const x = d(); x.checks = await checkMessages(x, { fetchGame: fetchWith(g('bela_b', 'omar_o')) });
    ok('bot: a late message with a board game (not a tiebreak pair) is ignored', decide(x).actions.length === 0);
  }
  {
    const x = d(); x.tiebreakPairs = []; x.checks = await checkMessages(x, { fetchGame: fetchWith(g('nehaq', 'aarav99')) });
    ok('bot: no open tiebreak: a late message is ignored', decide(x).actions.length === 0);
  }
  {
    const x = d(); x.tiebreakPairs[0].have = { game_id: 'AbCd1234', outcome: 'A' }; x.checks = await checkMessages(x, { fetchGame: fetchWith(g('nehaq', 'aarav99')) });
    ok('bot: the same game already saved is not recorded twice', decide(x).actions.filter(a => a.type === 'result').length === 0);
  }
  {
    // In the window, the pair match goes to the tiebreak path first; a board game of other players stays on the board path.
    const x = d(); x.updates[0].message.date = Date.parse('2026-12-20T06:30:00Z') / 1000; x.now = new Date('2026-12-20T07:00:00Z');
    x.checks = await checkMessages(x, { fetchGame: fetchWith(g('aarav99', 'nehaq', { createdAt: Date.parse('2026-12-20T06:00:00Z') })) });
    const a = decide(x).actions.filter(v => v.type === 'result');
    ok('bot: inside the window the tiebreak pair still goes to the tiebreak path', a.length === 1 && a[0].rpc === 'record_checked_tiebreak');
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
