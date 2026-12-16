// BT-2: checked results. Lichess check (pure), report core (fakes), migration 022 (PGlite). No network. Synthetic names only.
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
import * as R from '../js/rules.js';
import { lichessGameId, checkGame, boardHomeIsWhite } from '../supabase/functions/_shared/lichess-check.js';
import { reportCore, buildBoard } from '../supabase/functions/_shared/report-core.js';

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };

// ---------------------------------------------------------------- lichessGameId
for (const [u, id] of [
  ['https://lichess.org/AbCd1234', 'AbCd1234'], ['https://lichess.org/AbCd1234/black', 'AbCd1234'], ['https://lichess.org/AbCd1234/white', 'AbCd1234'],
  ['https://lichess.org/AbCd1234wxyz', 'AbCd1234'], ['https://lichess.org/AbCd1234wxyz/black', 'AbCd1234'], ['  https://lichess.org/AbCd1234/ ', 'AbCd1234'],
  ['https://lichess.org/AbCd1234?x=1#ply/20', 'AbCd1234'], ['https://lichess.org/AbCd123', ''], ['https://lichess.org/AbCd12345', ''],
  ['http://lichess.org/AbCd1234', ''], ['https://lichess.org.evil.com/AbCd1234', ''], ['https://evil.com/https://lichess.org/AbCd1234', ''],
  ['https://lichess.org/@/someone', ''], ['', ''], [null, ''], [42, ''],
]) ok(`gameId ${JSON.stringify(u)} -> ${JSON.stringify(id)}`, lichessGameId(u) === id, lichessGameId(u));

// ---------------------------------------------------------------- colours
{ let same = true; for (const c of [1, 2]) for (let b = 0; b < 12; b++) if (boardHomeIsWhite(c, b) !== R.homeWhite({ col: c }, b)) same = false;
  ok('boardHomeIsWhite equals homeWhite in js/rules.js', same); }
ok('rules.js re-exports the check', R.lichessGameId === lichessGameId && R.checkGame === checkGame && R.boardHomeIsWhite === boardHomeIsWhite);

// ---------------------------------------------------------------- checkGame
const T0 = Date.UTC(2026, 11, 20, 12, 0), WIN = { from: T0 - 86400000, to: T0 + 86400000 };
const game = (o = {}) => ({ id: 'AbCd1234', variant: 'standard', status: 'mate', winner: 'white', createdAt: T0, clock: { initial: 600, increment: 5 },
  players: { white: { user: { name: 'Alpha_1', id: 'alpha_1' } }, black: { user: { name: 'Beta_2', id: 'beta_2' } } }, ...o });
const exp = (o = {}) => ({ white: 'alpha_1', black: 'beta_2', homeIsWhite: true, timeControl: '10+5', ...WIN, ...o });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
ok('home White wins -> H', same(checkGame(game(), exp()), { ok: true, outcome: 'H' }));
ok('home White loses -> A', same(checkGame(game({ winner: 'black', status: 'resign' }), exp()), { ok: true, outcome: 'A' }));
ok('home White draws -> D', same(checkGame(game({ winner: undefined, status: 'draw' }), exp()), { ok: true, outcome: 'D' }));
ok('review fix 2: flag fall against a side that cannot mate (outoftime, no winner) -> D', same(checkGame(game({ winner: undefined, status: 'outoftime' }), exp()), { ok: true, outcome: 'D' }));
ok('review fix 2: timeout claim as a draw (no winner) -> D', same(checkGame(game({ winner: undefined, status: 'timeout' }), exp({ homeIsWhite: false })), { ok: true, outcome: 'D' }));
ok('review fix 2: cheat with a winner still goes to a host', checkGame(game({ status: 'cheat', winner: 'white' }), exp()).ok === false);
ok('stalemate -> D',same(checkGame(game({ winner: undefined, status: 'stalemate' }), exp()), { ok: true, outcome: 'D' }));
ok('home Black: White wins -> A', same(checkGame(game(), exp({ homeIsWhite: false })), { ok: true, outcome: 'A' }));
ok('home Black: Black wins -> H', same(checkGame(game({ winner: 'black', status: 'outoftime' }), exp({ homeIsWhite: false })), { ok: true, outcome: 'H' }));
ok('home Black: draw -> D', same(checkGame(game({ winner: undefined, status: 'draw' }), exp({ homeIsWhite: false })), { ok: true, outcome: 'D' }));
ok('15+10 accepted', checkGame(game({ clock: { initial: 900, increment: 10 } }), exp({ timeControl: '15+10' })).ok);
ok('name case does not matter', checkGame(game({ players: { white: { user: { name: 'ALPHA_1', id: 'alpha_1' } }, black: { user: { name: 'BETA_2', id: 'beta_2' } } } }), exp()).ok);
const refuse = (n, g, e, re) => { const c = checkGame(g, e); ok(n, c.ok === false && re.test(c.reason) && /^[A-Z].*\.$/.test(c.reason), JSON.stringify(c)); };
for (const st of ['created', 'started', 'aborted', 'noStart', 'unknownFinish']) refuse(`refuse status ${st}`, game({ status: st, winner: undefined }), exp(), /Post the link when the game is finished/);
refuse('refuse wrong players', game({ players: { white: { user: { name: 'Gamma_3', id: 'gamma_3' } }, black: { user: { name: 'Beta_2', id: 'beta_2' } } } }), exp(), /do not match/);
refuse('refuse anonymous player', game({ players: { white: { user: { name: 'Alpha_1', id: 'alpha_1' } }, black: { aiLevel: 3 } } }), exp(), /do not match/);
refuse('refuse colours swapped', game({ players: { white: { user: { name: 'Beta_2', id: 'beta_2' } }, black: { user: { name: 'Alpha_1', id: 'alpha_1' } } } }), exp(), /colours are swapped.*A host can record/);
refuse('refuse wrong time control (15+10 played, 10+5 needed)', game({ clock: { initial: 900, increment: 10 } }), exp(), /time control must be 10\+5/);
refuse('refuse no clock', game({ clock: undefined }), exp(), /time control/);
refuse('refuse before the window', game({ createdAt: WIN.from - 1 }), exp(), /not played in the playing days/);
refuse('refuse after the window', game({ createdAt: WIN.to + 1 }), exp(), /not played in the playing days/);
refuse('refuse variant', game({ variant: 'crazyhouse' }), exp(), /crazyhouse.*standard/);
refuse('refuse no result', game({ winner: undefined, status: 'mate' }), exp(), /no result/);
refuse('refuse null game', null, exp(), /did not return a game/);

// ---------------------------------------------------------------- buildBoard and reportCore (fakes)
const rows = {
  fixture: { id: 'f1', round: 0, colour: 1, home_team: 'th', away_team: 'ta' }, season: { time_control: '10+5', team_size: 6, league_boards: 4 },
  round: { day1: '2026-12-20', day2: '2026-12-21' },
  lineups: [{ team_id: 'th', boards: ['h0', 'h1', 'h2', 'h3'] }, { team_id: 'ta', boards: ['a0', 'a1', 'a2', 'a3'] }],
  people: ['h0', 'h1', 'h2', 'h3', 'a0', 'a1', 'a2', 'a3'].map(id => ({ id, lichess: 'u_' + id })),
};
{ const b = buildBoard(rows, 0);
  ok('buildBoard board 1: home White', b.homeIsWhite && b.white === 'u_h0' && b.black === 'u_a0' && b.timeControl === '10+5');
  ok('buildBoard window: day 1 00:00 IST to day 2 23:00 IST', b.from === Date.UTC(2026, 11, 19, 18, 30) && b.to === Date.UTC(2026, 11, 21, 17, 30));
  const c = buildBoard(rows, 1); ok('buildBoard board 2: home Black', !c.homeIsWhite && c.white === 'u_a1' && c.black === 'u_h1');
  ok('buildBoard no round row: refused', /no playing days/.test(buildBoard({ ...rows, round: null }, 0).error || ''));
  ok('buildBoard round without day 2: refused', /no playing days/.test(buildBoard({ ...rows, round: { ...rows.round, day2: null } }, 0).error || ''));
  ok('buildBoard board 5 refused', /Pick a board/.test(buildBoard(rows, 4).error));
  ok('buildBoard missing lineup refused', /Both lineups/.test(buildBoard({ ...rows, lineups: [rows.lineups[0]] }, 0).error));
  ok('buildBoard no game on board', /no game/.test(buildBoard({ ...rows, lineups: [{ team_id: 'th', boards: ['h0', null, 'h2', 'h3'] }, rows.lineups[1]] }, 1).error)); }

const mk = (o = {}) => {
  const calls = { rec: [], fetch: [] };
  const deps = { personId: 'p1', loadBoard: async (f, b) => buildBoard(rows, b), fetchGame: async id => { calls.fetch.push(id); return game({ createdAt: Date.UTC(2026, 11, 20, 12, 0), players: { white: { user: { name: 'u_h0', id: 'u_h0' } }, black: { user: { name: 'u_a0', id: 'u_a0' } } } }); },
    record: async a => { calls.rec.push(a); return {}; }, ...o };
  return { deps, calls };
};
{ const { deps, calls } = mk(); const r = await reportCore({ fixtureId: 'f1', board: 0, url: 'https://lichess.org/AbCd1234/black' }, deps);
  ok('core: match -> ok H', same(r, { ok: true, outcome: 'H', gameId: 'AbCd1234' }));
  ok('core: record gets the canonical link and the person', calls.rec.length === 1 && calls.rec[0].url === 'https://lichess.org/AbCd1234' && calls.rec[0].personId === 'p1' && calls.rec[0].outcome === 'H' && calls.fetch[0] === 'AbCd1234'); }
{ const { deps, calls } = mk(); const r = await reportCore({ fixtureId: 'f1', board: 0, url: 'https://example.com/x' }, deps);
  ok('core: bad link refused before any fetch', !r.ok && /Paste the Lichess game link/.test(r.reason) && calls.fetch.length === 0 && calls.rec.length === 0); }
{ const { deps, calls } = mk({ personId: null }); const r = await reportCore({ fixtureId: 'f1', board: 0, url: 'https://lichess.org/AbCd1234' }, deps);
  ok('core: no person refused', !r.ok && /not linked/.test(r.reason) && calls.rec.length === 0); }
{ const { deps, calls } = mk(); const r = await reportCore({ fixtureId: 'f1', board: 1, url: 'https://lichess.org/AbCd1234' }, deps);
  ok('core: game on the wrong board refused (board 2 expects other players)', !r.ok && /do not match|colours/.test(r.reason) && calls.rec.length === 0); }
{ const { deps, calls } = mk({ fetchGame: async () => null }); const r = await reportCore({ fixtureId: 'f1', board: 0, url: 'https://lichess.org/AbCd1234' }, deps);
  ok('core: unknown game refused', !r.ok && /no game with this link/.test(r.reason) && calls.rec.length === 0); }
{ const { deps, calls } = mk({ fetchGame: async () => { throw new Error('down'); } }); const r = await reportCore({ fixtureId: 'f1', board: 0, url: 'https://lichess.org/AbCd1234' }, deps);
  ok('core: Lichess down refused', !r.ok && /did not answer/.test(r.reason) && calls.rec.length === 0); }
{ const { deps } = mk({ loadBoard: async () => ({ error: 'There is no game on this board.' }) }); const r = await reportCore({ fixtureId: 'f1', board: 3, url: 'https://lichess.org/AbCd1234' }, deps);
  ok('core: board error passed on', !r.ok && /no game on this board/.test(r.reason)); }
{ const { deps } = mk({ record: async () => ({ error: 'Results closed at 23:00 on the second playing day. Ask a host to record this result.' }) }); const r = await reportCore({ fixtureId: 'f1', board: 0, url: 'https://lichess.org/AbCd1234' }, deps);
  ok('core: database refusal passed on', !r.ok && /Results closed/.test(r.reason)); }

// ---------------------------------------------------------------- migration 022 in PGlite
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
const mig = fs.readFileSync(new URL('../supabase/migrations/022_checked_results.sql', import.meta.url), 'utf8');
await su();
{ const m = await err(mig); ok('migration 022 runs a second time', m === null, m); }
{ const m = await err(mig); ok('migration 022 runs a third time', m === null, m); }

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
await as(HOST);
await db.query('insert into rounds (season_id, round, day1, day2) values ($1,0,current_date - 1,current_date + 1)', [s1]);
for (let i = 0; i < 2; i++) await db.query('insert into fixtures (season_id,round,slot,home_team,away_team) values ($1,0,$2,$3,$4)', [s1, i, teams[i].id, teams[3 - i].id]);
await db.query('select start_season($1)', [s1]);
await su();
const [fx, fx1] = await q('select id, home_team h, away_team a from fixtures where season_id=$1 and round=0 order by slot', [s1]);
await as(HOST);
for (const tm of [fx.h, fx.a]) {
  const ids = (await q('select person_id from season_players where team_id=$1 order by pot, person_id', [tm])).map(x => x.person_id);
  await db.query('select submit_lineup($1,$2,$3::uuid[])', [fx.id, tm, [ids[0], ids[1], ids[3], ids[4]]]);
}
await su();
const person = (await q("select id from people where lichess='u1_1'"))[0].id;
const days = async (a, b) => { await su(); await db.query('update rounds set day1 = current_date + $1::int, day2 = current_date + $2::int where season_id=$3 and round=0', [a, b, s1]); };
const row = async b => (await su(), await q('select outcome, game_id, checked_at, game_url, reported_by, source from results where fixture_id=$1 and board=$2', [fx.id, b]))[0];

ok('results has game_id and checked_at', (await q("select count(*)::int c from information_schema.columns where table_name='results' and column_name in ('game_id','checked_at')"))[0].c === 2);
// report_result
await as('p1_2@x.com');
await expectErr('player: report_result refused with the link message', "select report_result($1,1,'A','https://lichess.org/AbCd1234')", [fx.id], /Paste the Lichess game link\. The app checks the game/);
await as('p1_1@x.com');
await expectErr('captain: report_result refused', "select report_result($1,0,'H')", [fx.id], /Paste the Lichess game link/);
await as('p3_1@x.com');
await expectErr('captain of another match: report_result refused', "select report_result($1,0,'H')", [fx.id], /Paste the Lichess game link/);
await as(HOST);
await expectOk('host: report_result without a link ok', "select report_result($1,0,'H')", [fx.id]);
await expectOk('host: report_result with a link ok', "select report_result($1,1,'D','https://lichess.org/ZzZz0000')", [fx.id]);
ok('host result has no check mark', (await row(0)).checked_at === null && (await row(0)).game_id === null && (await row(1)).checked_at === null);
await as(HOST);
await expectOk('host: clears a result', "select report_result($1,1,'')", [fx.id]);
// record_checked_result
await as('p1_2@x.com');
await expectErr('authenticated cannot call record_checked_result', "select record_checked_result($1,1,'A','https://lichess.org/AbCd1234','AbCd1234',$2)", [fx.id, person], /permission denied/);
await as(HOST);
await expectErr('host cannot call record_checked_result either', "select record_checked_result($1,1,'A','https://lichess.org/AbCd1234','AbCd1234',$2)", [fx.id, person], /permission denied/);
await db.exec('reset role'); await db.exec('set role anon');
await expectErr('anon cannot call record_checked_result', "select record_checked_result($1,1,'A','https://lichess.org/AbCd1234','AbCd1234',$2)", [fx.id, person], /permission denied/);
// A round without playing days has no time window: refused (review of PR #43, 2026-12-16).
await su(); await db.query('update rounds set day2 = null where season_id=$1 and round=0', [s1]);
await svc();
await expectErr('round without playing days: record_checked_result refused', "select record_checked_result($1,1,'A','https://lichess.org/AbCd1234','AbCd1234',$2)", [fx.id, person], /no playing days/);
await days(-1, 1);
await svc();
await expectOk('service role: record_checked_result ok', "select record_checked_result($1,1,'A','https://lichess.org/AbCd1234','AbCd1234',$2)", [fx.id, person]);
{ const r = await row(1); ok('checked result stored with game_id, checked_at, source app, reporter', r.outcome === 'A' && r.game_id === 'AbCd1234' && r.checked_at && r.source === 'app' && r.reported_by === person && r.game_url === 'https://lichess.org/AbCd1234'); }
await expectErr('same game on another board refused', "select record_checked_result($1,2,'H','https://lichess.org/AbCd1234','AbCd1234',$2)", [fx.id, person], /already saved as another result/);
await expectOk('same game again on the same board ok', "select record_checked_result($1,1,'A','https://lichess.org/AbCd1234','AbCd1234',$2)", [fx.id, person]);
await expectOk('second board with a new game ok', "select record_checked_result($1,2,'D','https://lichess.org/EfGh5678','EfGh5678',$2)", [fx.id, person]);
await expectErr('outcome X refused', "select record_checked_result($1,3,'X','https://lichess.org/IjKl9012','IjKl9012',$2)", [fx.id, person], /win or a draw/);
await expectErr('bad game id refused', "select record_checked_result($1,3,'H','https://lichess.org/abc','abc',$2)", [fx.id, person], /not valid/);
await expectErr('bad link refused', "select record_checked_result($1,3,'H','https://evil.com/IjKl9012','IjKl9012',$2)", [fx.id, person], /not valid/);
await expectErr('unknown person refused', "select record_checked_result($1,3,'H','https://lichess.org/IjKl9012','IjKl9012',gen_random_uuid())", [fx.id], /Player not found/);
await expectErr('board 5 refused', "select record_checked_result($1,4,'H','https://lichess.org/IjKl9012','IjKl9012',$2)", [fx.id, person], /Pick a board/);
await expectErr('match without lineups refused', "select record_checked_result($1,0,'H','https://lichess.org/IjKl9012','IjKl9012',$2)", [fx1.id, person], /Both lineups/);
await days(-3, -1);
await svc();
await expectErr('after the results cutoff refused', "select record_checked_result($1,3,'H','https://lichess.org/IjKl9012','IjKl9012',$2)", [fx.id, person], /Results closed/);
await days(-1, 1);
await as(HOST); await db.query("update seasons set status='completed' where id=$1", [s1]);
await svc();
await expectErr('completed season refused', "select record_checked_result($1,3,'H','https://lichess.org/IjKl9012','IjKl9012',$2)", [fx.id, person], /not being played/);
await as(HOST); await db.query("update seasons set status='active' where id=$1", [s1]);
// host overwrites a checked result: the check mark goes
await as(HOST);
await expectOk('host changes a checked result', "select report_result($1,1,'H')", [fx.id]);
{ const r = await row(1); ok('host change clears game_id and checked_at', r.outcome === 'H' && r.game_id === null && r.checked_at === null); }
{ const r = await row(1); ok('host change without a link drops the old game link (review 2026-12-16)', r.game_url === null, r.game_url); }
await as(HOST);
await expectOk('host re-saves a host result with a link', "select report_result($1,1,'H','https://lichess.org/QqQq1111')", [fx.id]);
await expectOk('host re-saves without a link', "select report_result($1,1,'A')", [fx.id]);
{ const r = await row(1); ok('a host link stays when the host saves again without one', r.game_url === 'https://lichess.org/QqQq1111' && r.outcome === 'A', r.game_url); }
await as(HOST);
await expectOk('host back to H', "select report_result($1,1,'H')", [fx.id]);
await svc();
await expectOk('freed game id can be used on another board', "select record_checked_result($1,3,'H','https://lichess.org/AbCd1234','AbCd1234',$2)", [fx.id, person]);
// review fix 1: a checked result never replaces a host's result or a result checked from another game
await expectErr('link post over a host result refused', "select record_checked_result($1,1,'A','https://lichess.org/MnOp3456','MnOp3456',$2)", [fx.id, person], /not checked on Lichess\. Ask a host/);
ok('host result kept', (await row(1)).outcome === 'H');
await expectErr('second game on a checked board refused', "select record_checked_result($1,2,'H','https://lichess.org/MnOp3456','MnOp3456',$2)", [fx.id, person], /another Lichess game\. Ask a host/);
{ const r = await row(2); ok('first checked result kept', r.outcome === 'D' && r.game_id === 'EfGh5678'); }
await expectOk('same game on a checked board again ok', "select record_checked_result($1,2,'D','https://lichess.org/EfGh5678','EfGh5678',$2)", [fx.id, person]);
// direct table update by a host (as the Telegram bot does) also clears the mark when the outcome changes
await su();
await db.query("update results set outcome='D' where fixture_id=$1 and board=3", [fx.id]);
{ const r = await row(3); ok('direct outcome change clears the mark', r.outcome === 'D' && r.game_id === null && r.checked_at === null); }
await db.query("update results set note='x' where fixture_id=$1 and board=2", [fx.id]);
ok('a change that keeps the outcome keeps the mark', (await row(2)).game_id === 'EfGh5678');
// RLS stays on, no new write path
ok('RLS on results', (await q("select relrowsecurity r from pg_class where relname='results'"))[0].r === true);
await as('p1_2@x.com');
await expectErr('player cannot insert into results directly', "insert into results (fixture_id, board, outcome) values ($1,3,'H')", [fx.id]);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
