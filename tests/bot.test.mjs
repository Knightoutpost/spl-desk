import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { parseResults } from '../bot/parse.mjs';
import { decide, buildPairings, ist, checkMessages, lichessFetcher, linksOf, rewindOffset } from '../bot/bot.mjs';

const F1 = 'f1', T1 = 't1', T2 = 't2';
const people = [
  { id: 'h0', name: 'Aarav', lichess: 'aarav99' }, { id: 'h1', name: 'Bela Rao', lichess: 'bela_b' },
  { id: 'h2', name: 'Chen', lichess: 'chen88' }, { id: 'h3', name: 'Dev', lichess: 'dev_d' },
  { id: 'a0', name: 'Neha', lichess: 'nehaq' }, { id: 'a1', name: 'Omar', lichess: 'omar_o' },
  { id: 'a2', name: 'Pia', lichess: 'pia_p' }, { id: 'a3', name: 'Quin', lichess: 'quin_q' },
];
const contacts = [{ person_id: 'h0', telegram: 'aaravt' }, { person_id: 'a0', telegram: 'nehat' }, { person_id: 'x9', telegram: 'Spectator_T' }];
const base = () => ({
  season: { id: 's1', name: 'S', status: 'active', league_boards: 4, team_size: 4, time_control: '10+5' },
  round: { season_id: 's1', round: 0, day1: '2026-12-13', day2: '2026-12-14', closed: false },
  fixtures: [{ id: F1, slot: 0, home_team: T1, away_team: T2, colour: 1, round: 0 }],
  teams: [{ id: T1, name: 'Rook Lift' }, { id: T2, name: 'Pawn Storm' }],
  lineups: [
    { fixture_id: F1, team_id: T1, boards: ['h0', 'h1', 'h2', 'h3'] },
    { fixture_id: F1, team_id: T2, boards: ['a0', 'a1', 'a2', 'a3'] },
  ],
  people, contacts, slots: [], results: [], updates: [], sent: [],
  chatId: '-100', now: new Date('2026-12-13T12:00:00Z'),
});
const P = buildPairings(base());
const parse = t => parseResults(t, P);
const one = t => { const r = parse(t).results; assert.equal(r.length, 1, t); return r[0]; };

// IST helpers: 23:50 IST on 14 Dec = 18:20 UTC; 00:10 IST on 15 Dec = 18:40 UTC on 14 Dec.
const upd = (id, iso, text, chat = -100, from = 'aaravt') => ({ update_id: id, message: { message_id: id, date: Date.parse(iso) / 1000, chat: { id: chat }, text, ...(from ? { from: { username: from } } : {}) } });

// Fake Lichess. Games are keyed by 8-character id; a missing id answers 404.
const PLAYED = Date.parse('2026-12-13T08:00:00Z');
const mkGame = (id, w, b, o = {}) => ({ id, variant: 'standard', status: 'mate', winner: 'white', createdAt: PLAYED, clock: { initial: 600, increment: 5 },
  players: { white: { user: { name: w, id: w } }, black: { user: { name: b, id: b } } }, ...o });
const fakeFetch = (games, calls = []) => async (url, opt) => {
  calls.push([url, opt?.headers?.Accept]);
  const g = games[url.split('/').pop()];
  if (g === 'down') return { ok: false, status: 503, json: async () => ({}) };
  return g ? { ok: true, status: 200, json: async () => g } : { ok: false, status: 404, json: async () => ({}) };
};
const GAMES = {
  AAAA1111: mkGame('AAAA1111', 'aarav99', 'nehaq'), // B1: home White wins -> H
  BBBB2222: mkGame('BBBB2222', 'omar_o', 'bela_b', { winner: 'black' }), // B2: home (Bela) is Black, wins -> H
  CCCC3333: mkGame('CCCC3333', 'pia_p', 'chen88', { winner: undefined, status: 'draw' }), // B3 draw
};
const run = async (d, games = GAMES, calls) => {
  d.checks = await checkMessages(d, { fetch: fakeFetch(games, calls) });
  return decide(d).actions;
};

// Only what answers a message: result writes and replies (not the scorecard).
const runM = async (...a) => (await run(...a)).filter(x => x.type === 'result' || x.replyTo);

test('pairings: colours and sides', () => {
  assert.equal(P.length, 4);
  assert.deepEqual(P.map(p => p.homeWhite), [true, false, false, true]);
});

test('parser: lichess names, case-insensitive, optional @', () => {
  assert.deepEqual(one('Aarav99 1-0 NEHAQ'), { fixtureId: F1, board: 0, outcome: 'H', p1: 'h0', p2: 'a0' });
  assert.equal(one('@aarav99 1-0 @nehaq').outcome, 'H');
});

test('parser: full names and verbs', () => {
  assert.equal(one('Bela Rao beat Omar').outcome, 'H');
  assert.equal(one('Omar beats Bela Rao').outcome, 'A');
  assert.equal(one('Pia lost to Chen').outcome, 'H');
  assert.equal(one('Chen loses to Pia').outcome, 'A');
  assert.equal(one('Dev won against Quin').outcome, 'H');
  assert.equal(one('Quin wins against Dev').outcome, 'A');
  assert.equal(one('Dev won vs Quin').outcome, 'H');
});

test('parser: ambiguous full name is skipped, lichess still works', () => {
  const ps = P.map(p => ({ ...p }));
  const sam1 = { id: 'x1', name: 'Sam', lichess: 'sam_one', telegram: null };
  const sam2 = { id: 'x2', name: 'Sam', lichess: 'sam_two', telegram: null };
  const pr = [{ fixtureId: 'f9', board: 0, home: sam1, away: P[0].away, homeTeam: 'A', awayTeam: 'B', homeWhite: true },
    { fixtureId: 'f8', board: 1, home: P[0].home, away: sam2, homeTeam: 'A', awayTeam: 'B', homeWhite: true }];
  assert.equal(parseResults('Sam 1-0 Neha', pr).results.length, 0);
  assert.equal(parseResults('sam_one 1-0 Neha', pr).results.length, 1);
  assert.ok(ps.length);
});

test('parser: @telegram usernames', () => {
  assert.equal(one('@aaravt 0-1 @nehat').outcome, 'A');
  assert.equal(parse('aaravt 1-0 nehat').results.length, 0); // telegram needs @
});

test('parser: multi-line message with four results', () => {
  const r = parse('aarav99 1-0 nehaq\nomar_o 0-1 bela_b\nchen88 1/2-1/2 pia_p\nQuin drew Dev').results;
  assert.deepEqual(r.map(x => [x.board, x.outcome]), [[0, 'H'], [1, 'H'], [2, 'D'], [3, 'D']]);
});

test('parser: reversed order', () => {
  assert.equal(one('nehaq 0-1 aarav99').outcome, 'H');
  assert.equal(one('nehaq 1-0 aarav99').outcome, 'A');
});

test('parser: all tokens', () => {
  for (const t of ['1-0', '1–0', '1:0']) assert.equal(one(`aarav99 ${t} nehaq`).outcome, 'H', t);
  for (const t of ['0-1', '0–1', '0:1']) assert.equal(one(`aarav99 ${t} nehaq`).outcome, 'A', t);
  for (const t of ['½-½', '1/2-1/2', '0.5-0.5', '½–½']) assert.equal(one(`aarav99 ${t} nehaq`).outcome, 'D', t);
  for (const w of ['draw', 'drawn', 'drew']) assert.equal(one(`aarav99 ${w} nehaq`).outcome, 'D', w);
  assert.equal(one('aarav99 beat nehaq').outcome, 'H');
});

test('parser: pair that is not a pairing is ignored', () => {
  const r = parse('aarav99 1-0 omar_o');
  assert.equal(r.results.length, 0);
  assert.equal(r.looksLikeResult, true);
  assert.equal(parse('aarav99 1-0 bela_b').results.length, 0); // same team
});

test('parser: no token is ignored; token with no player is not result-like', () => {
  const a = parse('aarav99 nehaq see you at 8');
  assert.equal(a.results.length, 0);
  assert.equal(a.looksLikeResult, false);
  assert.equal(parse('score was 1-0 yesterday').looksLikeResult, false);
  assert.equal(parse('aarav99 1-0 nehaq 1-0 omar_o').results.length, 0); // three players
});

test('ist conversion', () => {
  assert.equal(ist(Date.parse('2026-12-14T18:40:00Z')).date, '2026-12-15');
  assert.equal(ist(Date.parse('2026-12-14T18:20:00Z')).date, '2026-12-14');
  assert.equal(ist(Date.parse('2026-12-13T03:30:00Z')).min, 9 * 60);
});

test('date filter: 22:50 IST day2 kept, 23:10 IST day2 dropped (cutoff), day0 dropped', async () => {
  const d = base();
  d.now = new Date('2026-12-14T18:30:00Z');
  d.updates = [
    upd(1, '2026-12-14T17:20:00Z', 'https://lichess.org/AAAA1111'),
    upd(2, '2026-12-14T17:40:00Z', 'https://lichess.org/BBBB2222', -100),
    upd(3, '2026-12-12T10:00:00Z', 'https://lichess.org/CCCC3333'),
    upd(4, '2026-12-13T10:00:00Z', 'https://lichess.org/CCCC3333', -999),
  ];
  const rows = (await run(d)).filter(a => a.type === 'result');
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].args.p_board, rows[0].args.p_outcome, rows[0].args.p_person, rows[0].args.p_game_id], [0, 'H', 'h0', 'AAAA1111']);
});

test('recording: link only, link with agreeing text, reply text, no duplicate for same game', async () => {
  const d = base();
  d.updates = [upd(1, '2026-12-13T10:00:00Z', 'https://lichess.org/BBBB2222')];
  let acts = await runM(d);
  const res = acts.filter(a => a.type === 'result');
  assert.equal(res.length, 1);
  assert.deepEqual(res[0].args, { p_fixture: F1, p_board: 1, p_outcome: 'H', p_url: 'https://lichess.org/BBBB2222', p_game_id: 'BBBB2222', p_person: 'h0' });
  assert.equal(res[0].okText, 'Recorded: Round 1, Rook Lift v Pawn Storm, B2: Bela Rao 1–0 Omar (game checked)');
  assert.equal(res[0].replyTo, 1);
  d.updates = [upd(1, '2026-12-13T10:00:00Z', 'omar_o 0-1 bela_b https://lichess.org/BBBB2222/black')]; // text agrees
  assert.equal((await runM(d)).filter(a => a.type === 'result').length, 1);
  d.updates = [upd(1, '2026-12-13T10:00:00Z', 'https://lichess.org/BBBB2222')];
  d.results = [{ fixture_id: F1, board: 1, outcome: 'H', game_id: 'BBBB2222' }]; // already saved from this game
  assert.equal((await runM(d)).length, 0);
  d.results = [{ fixture_id: F1, board: 1, outcome: 'H', game_id: null }]; // saved by hand: add the check
  assert.equal((await runM(d)).filter(a => a.type === 'result').length, 1);
  d.results = [{ fixture_id: F1, board: 1, outcome: 'A', game_id: null }];
  assert.equal((await runM(d)).filter(a => a.type === 'result').length, 1);
});

test('recording: two links in one message, one fetch each with Accept json', async () => {
  const d = base();
  d.updates = [upd(1, '2026-12-13T10:00:00Z', 'done: https://lichess.org/AAAA1111, and https://lichess.org/CCCC3333.')];
  const calls = [];
  const acts = await runM(d, GAMES, calls);
  assert.deepEqual(acts.filter(a => a.type === 'result').map(a => [a.args.p_board, a.args.p_outcome]), [[0, 'H'], [2, 'D']]);
  assert.deepEqual(calls, [['https://lichess.org/game/export/AAAA1111', 'application/json'], ['https://lichess.org/game/export/CCCC3333', 'application/json']]);
});

test('refuse: text contradicts the game', async () => {
  const d = base();
  d.updates = [upd(1, '2026-12-13T10:00:00Z', 'aarav99 0-1 nehaq https://lichess.org/AAAA1111')];
  const acts = await runM(d);
  assert.equal(acts.filter(a => a.type === 'result').length, 0);
  assert.equal(acts.length, 1);
  assert.match(acts[0].text, /^Not recorded\. Your text does not match the game: the game shows Aarav 1–0 Neha\.$/);
  assert.equal(acts[0].replyTo, 1);
});

test('refuse: text names another pairing than the game', async () => {
  const d = base();
  d.updates = [upd(1, '2026-12-13T10:00:00Z', 'chen88 1-0 pia_p https://lichess.org/AAAA1111')];
  const acts = await runM(d);
  assert.equal(acts.filter(a => a.type === 'result').length, 0);
  assert.match(acts[0].text, /does not match the game/);
});

test('result text without a link: ask for the link, no fetch; chat is ignored', async () => {
  const d = base();
  d.updates = [upd(1, '2026-12-13T10:00:00Z', 'aarav99 1-0 omar_o'), upd(2, '2026-12-13T10:01:00Z', 'aarav99 1-0 nehaq'), upd(3, '2026-12-13T10:02:00Z', 'good luck all, 1-0 is my fav')];
  const calls = [];
  const acts = await runM(d, GAMES, calls);
  assert.equal(calls.length, 0);
  assert.deepEqual(acts.map(a => a.replyTo), [1, 2]);
  for (const a of acts) assert.match(a.text, /^Post the Lichess game link here, for example https:\/\/lichess\.org\/abcd1234\./);
  assert.ok(!acts.some(a => a.type === 'result'));
});

test('unknown sender: reply, no fetch, no write', async () => {
  for (const from of ['stranger_t', null]) {
    const d = base();
    d.updates = [upd(1, '2026-12-13T10:00:00Z', 'https://lichess.org/AAAA1111', -100, from)];
    const calls = [];
    const acts = await runM(d, GAMES, calls);
    assert.equal(calls.length, 0);
    assert.equal(acts.length, 1);
    assert.match(acts[0].text, /Add it in the app, or post the game link in the app\.$/);
  }
  const d = base(); // sender known by a contact that is not in the round, case-insensitive
  d.updates = [upd(1, '2026-12-13T10:00:00Z', 'https://lichess.org/AAAA1111', -100, 'spectator_t')];
  assert.equal((await runM(d)).find(a => a.type === 'result').args.p_person, 'x9');
});

test('refuse: game of players who are not paired in the round', async () => {
  const d = base();
  d.updates = [
    upd(1, '2026-12-13T10:00:00Z', 'https://lichess.org/DDDD4444'), // two outsiders
    upd(2, '2026-12-13T10:01:00Z', 'https://lichess.org/EEEE5555'), // same team
    upd(3, '2026-12-13T10:02:00Z', 'https://lichess.org/FFFF6666'), // right pair, wrong boards (home h0 v away a1)
  ];
  const games = { DDDD4444: mkGame('DDDD4444', 'xx_one', 'xx_two'), EEEE5555: mkGame('EEEE5555', 'aarav99', 'bela_b'), FFFF6666: mkGame('FFFF6666', 'aarav99', 'omar_o') };
  const acts = await runM(d, games);
  assert.equal(acts.filter(a => a.type === 'result').length, 0);
  assert.equal(acts.length, 3);
  for (const a of acts) assert.match(a.text, /^Not recorded\. The players of this game are not paired in Round 1\.$/);
});

test('refuse: Lichess 404, Lichess down, checkGame reasons', async () => {
  const d = base();
  d.updates = [
    upd(1, '2026-12-13T10:00:00Z', 'https://lichess.org/ZZZZ0000'),
    upd(2, '2026-12-13T10:01:00Z', 'https://lichess.org/DOWN0000'),
    upd(3, '2026-12-13T10:02:00Z', 'https://lichess.org/AAAA1111'),
    upd(4, '2026-12-13T10:03:00Z', 'https://lichess.org/GGGG7777'),
  ];
  const games = {
    DOWN0000: 'down', AAAA1111: mkGame('AAAA1111', 'aarav99', 'nehaq', { clock: { initial: 900, increment: 10 } }),
    GGGG7777: mkGame('GGGG7777', 'nehaq', 'aarav99'), // colours swapped
  };
  const acts = await runM(d, games);
  assert.equal(acts.filter(a => a.type === 'result').length, 0);
  assert.deepEqual(acts.map(a => a.text), [
    'Not recorded. Lichess has no game with this link.',
    'Not recorded. Lichess did not answer. Try again in a minute.',
    'Not recorded. The time control must be 10+5.',
    'Not recorded. The colours are swapped: aarav99 must play White and nehaq Black on this board. A host can record this result.',
  ]);
});

test('refuse: game played outside the playing days', async () => {
  const d = base();
  d.updates = [upd(1, '2026-12-13T10:00:00Z', 'https://lichess.org/AAAA1111')];
  const acts = await runM(d, { AAAA1111: mkGame('AAAA1111', 'aarav99', 'nehaq', { createdAt: Date.parse('2026-12-10T08:00:00Z') }) });
  assert.match(acts[0].text, /not played in the playing days/);
});

test('linksOf: punctuation, hidden links, duplicates, non-game pages', () => {
  assert.deepEqual(linksOf({ text: 'see (https://lichess.org/AAAA1111). Also https://lichess.org/AAAA1111/black and https://lichess.org/tv' }).map(l => l.id), ['AAAA1111']);
  assert.deepEqual(linksOf({ text: 'my game', entities: [{ type: 'text_link', url: 'https://lichess.org/BBBB2222' }] }).map(l => l.id), ['BBBB2222']);
  assert.equal(linksOf({ text: 'https://evil.example/https://lichess.org/AAAA1111x' }).length, 0);
});

test('lichessFetcher: 404 -> null, 5xx throws', async () => {
  assert.equal(await lichessFetcher(fakeFetch({}))('QQQQ0000'), null);
  await assert.rejects(lichessFetcher(fakeFetch({ QQQQ0000: 'down' }))('QQQQ0000'));
});

test('no writes for closed round, completed season, or no round', () => {
  for (const mut of [d => (d.round.closed = true), d => (d.season.status = 'completed'), d => (d.round = null)]) {
    const d = base();
    d.updates = [upd(1, '2026-12-13T10:00:00Z', 'aarav99 1-0 nehaq')];
    mut(d);
    assert.deepEqual(decide(d).actions, []);
  }
});

const K = (date, hh) => `summary:s1:0:${date}:${hh}`;
const sendsOf = d => decide(d).actions.filter(a => a.type === 'send' && !a.replyTo);
const slotsAt = (board, t) => [
  { fixture_id: F1, board, side: 'h', times: [t] }, { fixture_id: F1, board, side: 'a', times: [t] },
];

test('scorecard: not before 09:00 IST, 09/13/17/21 slots (13:00 skips scorecard), day 2 overnight & day 3 silent', () => {
  const d = base();
  d.now = new Date('2026-12-13T03:29:00Z'); // 08:59 IST
  assert.equal(decide(d).actions.length, 0);
  d.now = new Date('2026-12-13T03:30:00Z'); // 09:00 IST (Day 1 fixtures & pairings)
  const a = decide(d).actions;
  assert.equal(a.length, 1);
  assert.match(a[0].text, /^Round 1 fixtures & pairings, day 1 of 2 \(\w{3} 13 Dec, 09:00 IST\)\n/);
  assert.match(a[0].text, /Rook Lift 0–0 Pawn Storm/);
  assert.match(a[0].text, /B1 @aaravt \(W\) v @nehat \(B\) · no agreed time yet/);
  assert.match(a[0].text, /B2 Bela Rao \(B\) v Omar \(W\)/);
  assert.match(a[0].text, /Post the Lichess game link here to record a result\.$/);
  assert.deepEqual(a[0].logKeys, [K('2026-12-13', '09')]);
  d.sent = a[0].logKeys;
  d.now = new Date('2026-12-13T05:00:00Z'); // 10:30 IST, same slot, re-run
  assert.equal(decide(d).actions.length, 0);
  d.now = new Date('2026-12-13T07:30:00Z'); // 13:00 IST: upcoming-only slot, no scorecard
  assert.equal(decide(d).actions.length, 0);
  d.now = new Date('2026-12-13T11:30:00Z'); // 17:00 IST, next scorecard slot
  assert.deepEqual(decide(d).actions[0].logKeys, [K('2026-12-13', '17')]);
  d.now = new Date('2026-12-13T15:30:00Z'); // 21:00 IST
  assert.deepEqual(decide(d).actions[0].logKeys, [K('2026-12-13', '21')]);
  d.now = new Date('2026-12-14T03:30:00Z'); // Day 2 09:00 IST overnight/pending update
  assert.match(decide(d).actions[0].text, /^Round 1 pending games & overnight update, day 2 of 2/);
  d.now = new Date('2026-12-14T11:30:00Z'); // Day 2 17:00 IST
  assert.match(decide(d).actions[0].text, /^Round 1 scorecard, day 2 of 2/);
  d.now = new Date('2026-12-15T05:00:00Z'); // not a playing day, nothing recorded
  assert.equal(decide(d).actions.length, 0);
});

test('scorecard: lineups pending, times, played results and match score', () => {
  const d = base();
  d.lineups = [d.lineups[0]];
  d.now = new Date('2026-12-13T04:00:00Z');
  assert.match(decide(d).actions[0].text, /Rook Lift v Pawn Storm: lineups pending/);
  const e = base();
  e.now = new Date('2026-12-13T04:00:00Z');
  e.slots = [
    { fixture_id: F1, board: 0, side: 'h', times: ['1 20:00', '1 21:00', '2 19:00'] },
    { fixture_id: F1, board: 0, side: 'a', times: ['1 20:10', '1 22:00', '2 18:00'] },
    ...slotsAt(2, '2 19:30'),
  ];
  e.results = [{ fixture_id: F1, board: 1, outcome: 'D' }, { fixture_id: F1, board: 3, outcome: 'H' }];
  const t = decide(e).actions[0].text;
  assert.match(t, /Rook Lift 4\.25–1\.75 Pawn Storm/); // B2 draw 1.75 each, B4 win 2.5
  assert.match(t, /B1 .* · 20:10 today/);
  assert.match(t, /B2 .* · played: ½–½/);
  assert.match(t, /B3 .* · day 2 at 19:30/);
  assert.match(t, /B4 .* · played: 1–0/);
});

test('scorecard: morning after day 2 posts only when results were recorded', async () => {
  const d = base();
  d.now = new Date('2026-12-15T03:30:00Z'); // 09:00 IST on 15 Dec
  assert.equal(decide(d).actions.length, 0);
  // message at 22:00 IST on day 2 (16:30 UTC), recorded by the next morning's run
  d.updates = [upd(1, '2026-12-14T16:30:00Z', 'https://lichess.org/AAAA1111')];
  const a = await run(d);
  assert.deepEqual(a.map(x => x.type), ['result', 'send']);
  assert.match(a[1].text, /^Round 1 scorecard, results recorded after day 2/);
  assert.match(a[1].text, /Rook Lift 4–0 Pawn Storm/);
  assert.deepEqual(a[1].logKeys, [K('2026-12-15', '09')]);
  d.updates = [upd(2, '2026-12-14T17:40:00Z', 'https://lichess.org/AAAA1111')]; // after 23:00 cutoff
  assert.equal((await run(d)).length, 0);
  d.round.closed = true; // closed round: nothing
  d.updates = [upd(1, '2026-12-14T16:30:00Z', 'https://lichess.org/AAAA1111')];
  assert.equal((await run(d)).length, 0);
});

const rem = d => decide(d).actions.filter(a => a.type === 'send' && a.text.startsWith('Starting within 4 hours'));

const remindBase = () => {
  const d = base();
  d.slots = [...slotsAt(0, '1 20:00'), ...slotsAt(1, '1 20:00'), ...slotsAt(2, '2 20:00')];
  d.results = [{ fixture_id: F1, board: 1, outcome: 'H' }];
  return d;
};

test('reminder: 4-hour window includes 240 min, excludes 241 min and started games', () => {
  const d = remindBase();
  d.now = new Date('2026-12-13T10:29:00Z'); // 15:59 IST, 241 min before
  assert.equal(rem(d).length, 0);
  d.now = new Date('2026-12-13T10:30:00Z'); // 16:00 IST, 240 min before
  const a = rem(d);
  assert.equal(a.length, 1);
  assert.equal(a[0].text, 'Starting within 4 hours:\nB1 @aaravt v @nehat (Rook Lift v Pawn Storm) · 20:00 IST');
  assert.deepEqual(a[0].logKeys, [`remind:${F1}:0:1:20:00`]);
  d.now = new Date('2026-12-13T14:31:00Z'); // 20:01 IST, already started
  assert.equal(rem(d).length, 0);
  d.now = new Date('2026-12-13T14:30:00Z'); // 20:00 IST, 0 min before
  assert.equal(rem(d).length, 1);
});

test('reminder: no tag for a game with a result, even a result recorded in the same run', async () => {
  const d = remindBase();
  d.now = new Date('2026-12-13T14:00:00Z'); // 19:30 IST
  assert.doesNotMatch(rem(d)[0].text, /B2/);
  d.results = [];
  d.updates = [upd(1, '2026-12-13T13:00:00Z', 'https://lichess.org/BBBB2222')]; // B2 recorded now
  d.checks = await checkMessages(d, { fetch: fakeFetch(GAMES) });
  assert.doesNotMatch(rem(d)[0].text, /B2/);
  d.results = [{ fixture_id: F1, board: 0, outcome: 'D' }, { fixture_id: F1, board: 1, outcome: 'H' }];
  d.updates = [];
  assert.equal(rem(d).length, 0); // no games left to remind
});

test('reminder: @username when known, plain name when not', () => {
  const d = remindBase();
  d.slots = slotsAt(0, '1 20:00').concat(slotsAt(2, '1 20:30'));
  d.results = [];
  d.now = new Date('2026-12-13T14:00:00Z');
  const t = rem(d)[0].text;
  assert.match(t, /^B1 @aaravt v @nehat /m);
  assert.match(t, /^B3 Chen v Pia /m);
  assert.ok(!t.includes('@Chen') && !t.includes('@Pia'));
  assert.match(t, /· 20:30 IST$/m);
});

test('reminder: one message per run, not repeated for the same game', () => {
  const d = remindBase();
  d.results = [];
  d.slots = slotsAt(0, '1 20:00').concat(slotsAt(1, '1 20:30'));
  d.now = new Date('2026-12-13T14:00:00Z');
  const a = rem(d);
  assert.equal(a.length, 1);
  assert.deepEqual(a[0].logKeys, [`remind:${F1}:0:1:20:00`, `remind:${F1}:1:1:20:30`]);
  d.sent = [...d.sent, ...a[0].logKeys];
  assert.equal(rem(d).length, 0);
  d.sent = [`remind:${F1}:0:1:20:00`]; // only B1 already reminded
  const b = rem(d);
  assert.equal(b.length, 1);
  assert.deepEqual(b[0].logKeys, [`remind:${F1}:1:1:20:30`]);
});

test('reminder: a reschedule sends a new reminder, the same time does not, an old key does not', () => {
  const d = remindBase();
  d.results = [];
  d.slots = slotsAt(0, '1 20:00');
  d.now = new Date('2026-12-13T14:00:00Z'); // 19:30 IST
  d.sent = [`remind:${F1}:0:1:20:00`];
  assert.equal(rem(d).length, 0); // same time: no repeat
  d.slots = slotsAt(0, '1 21:00'); // rescheduled to 21:00
  const a = rem(d);
  assert.equal(a.length, 1);
  assert.equal(a[0].text, 'Starting within 4 hours:\nB1 @aaravt v @nehat (Rook Lift v Pawn Storm) · Rescheduled: now 21:00 IST');
  assert.deepEqual(a[0].logKeys, [`remind:${F1}:0:1:21:00`]);
  d.sent = [...d.sent, ...a[0].logKeys];
  assert.equal(rem(d).length, 0); // the second reminder is not repeated
  // Old-format key (before the deploy): no message, the new key is written quietly.
  d.sent = [`remind:${F1}:0`];
  const all = decide(d).actions;
  assert.equal(all.filter(x => x.text?.startsWith('Starting within 4 hours')).length, 0);
  assert.deepEqual(all.filter(x => x.type === 'log'), [{ type: 'log', logKeys: [`remind:${F1}:0:1:21:00`] }]);
  d.sent = [`remind:${F1}:0`, `remind:${F1}:0:1:21:00`];
  assert.equal(decide(d).actions.filter(x => x.type === 'log').length, 0);
  // A reschedule after the old key was replaced by a timed key: new reminder.
  d.sent = [`remind:${F1}:0`, `remind:${F1}:0:1:20:00`];
  assert.match(rem(d)[0].text, /Rescheduled: now 21:00 IST/);
  // Board 1 and board 10 do not share keys.
  d.sent = [`remind:${F1}:10:1:20:00`];
  assert.doesNotMatch(rem(d)[0].text, /Rescheduled/);
});

test('reminder: a return to an earlier time (A, B, A) is reminded again, relative to the most recent reminder', () => {
  const d = remindBase();
  d.results = [];
  d.now = new Date('2026-12-13T14:00:00Z'); // 19:30 IST
  const A = `remind:${F1}:0:1:20:00`, B = `remind:${F1}:0:1:21:00`;
  d.slots = slotsAt(0, '1 20:00');
  d.sent = [A]; // oldest first
  assert.equal(rem(d).length, 0); // unchanged time: no repeat
  d.slots = slotsAt(0, '1 21:00');
  const b = rem(d);
  assert.match(b[0].text, /Rescheduled: now 21:00 IST/);
  d.sent = [A, ...b[0].logKeys];
  assert.deepEqual(d.sent, [A, B]);
  assert.equal(rem(d).length, 0); // B is the latest: no repeat
  d.slots = slotsAt(0, '1 20:00'); // back to A
  const a = rem(d);
  assert.equal(a.length, 1);
  assert.match(a[0].text, /B1 .* · Rescheduled: now 20:00 IST$/);
  assert.deepEqual(a[0].logKeys, [A]);
  d.sent = [B, A]; // the log now lists A as the latest
  assert.equal(rem(d).length, 0);
  // A bare old key with a timed key after it: the timed key decides.
  d.sent = [`remind:${F1}:0`, B];
  assert.match(rem(d)[0].text, /Rescheduled: now 20:00 IST/);
  // Only a bare old key: still reminded for the current time.
  d.sent = [`remind:${F1}:0`];
  assert.equal(rem(d).length, 0);
});

// ---- forfeit in the scorecard (same rules as the app: rules.js forfeitOf)
const ffBase = () => {
  const d = base();
  d.now = new Date('2026-12-13T11:30:00Z'); // 17:00 IST on day 1, after 13:00 IST
  return d;
};
const card = d => decide(d).actions.find(a => a.type === 'send' && /scorecard/.test(a.text))?.text;

test('scorecard: automatic league forfeit shows the app score and no board lines', () => {
  const d = ffBase();
  d.lineups = [d.lineups[0]]; // Pawn Storm has no lineup
  const c = card(d);
  assert.match(c, /Rook Lift 13–0 Pawn Storm · forfeit: Pawn Storm had no lineup/);
  assert.ok(!/^B\d /m.test(c));
  d.lineups = [{ fixture_id: F1, team_id: T2, boards: ['a0', 'a1', 'a2', 'a3'] }];
  assert.match(card(d), /Rook Lift 0–13 Pawn Storm · forfeit: Rook Lift had no lineup/);
  d.lineups = [];
  assert.match(card(d), /Rook Lift 0–0 Pawn Storm · forfeit: neither team had a lineup/);
});

test('scorecard: before 13:00 IST a missing lineup is still pending', () => {
  const d = base();
  d.lineups = [d.lineups[0]];
  d.now = new Date('2026-12-13T03:30:00Z'); // 09:00 IST
  assert.match(decide(d).actions[0].text, /Rook Lift v Pawn Storm: lineups pending/);
});

test('scorecard: a host-set forfeit, a host undo, mock rounds and playoffs', () => {
  const d = ffBase();
  d.fixtures[0].forfeit = 'h';
  assert.match(card(d), /Rook Lift 0–13 Pawn Storm · forfeit confirmed by a host/);
  // A host undid the automatic forfeit: the match is scored from its results.
  const e = ffBase();
  e.fixtures[0].forfeit = 'none';
  e.results = [{ fixture_id: F1, board: 1, outcome: 'D' }, { fixture_id: F1, board: 3, outcome: 'H' }];
  assert.match(card(e), /Rook Lift 4\.25–1\.75 Pawn Storm/);
  assert.match(card(e), /B2 .* · played: ½–½/);
  e.lineups = [e.lineups[0]];
  assert.match(card(e), /Rook Lift v Pawn Storm: lineups pending/); // undone, and the lineup is still missing
  // Playoff: only a host-confirmed forfeit counts.
  const p = ffBase();
  p.round.round = 100; p.fixtures[0].round = 100;
  p.lineups = [p.lineups[0]];
  assert.match(card(p), /Rook Lift v Pawn Storm: lineups pending/);
  p.fixtures[0].forfeit = 'a';
  assert.match(card(p), /Rook Lift \d+–0 Pawn Storm · forfeit confirmed by a host/);
  // Mock round: never a forfeit.
  const m = ffBase();
  m.round.round = -100; m.fixtures[0].round = -100;
  m.lineups = [m.lineups[0]];
  assert.match(card(m), /Rook Lift v Pawn Storm: lineups pending/);
});

test('rewindOffset: earliest update of the message; an unknown message keeps the stored offset', () => {
  const ups = [{ update_id: 5, message: { message_id: 7 } }, { update_id: 6, edited_message: { message_id: 7 } }, { update_id: 9, message: { message_id: 8 } }];
  assert.equal(rewindOffset(ups, 7, 2), 5);
  assert.equal(rewindOffset(ups, 8, 2), 9);
  assert.equal(rewindOffset(ups, 99, 2), 2);
  assert.equal(rewindOffset([], 99, undefined), undefined);
});

// ---- mock rounds
import { activeRound } from '../bot/bot.mjs';
test('activeRound: upcoming season uses mock rounds only', () => {
  const rounds = [{ round: 0, closed: false }, { round: -100, closed: true }, { round: -99, closed: false }];
  assert.equal(activeRound(rounds, 'setup').round, -99);
  assert.equal(activeRound([{ round: 0, closed: false }], 'setup'), null);
  assert.equal(activeRound(rounds, 'active').round, -99);
});
test('mock round in an upcoming season: scorecard says Mock round 1; empty boards are skipped', () => {
  const d = base();
  d.season.status = 'setup';
  d.round.round = -100;
  d.lineups[0].boards = ['h0', 'h1', 'h2', null];
  const t = decide(d).actions.find(a => a.type === 'send').text;
  assert.match(t, /^Mock round 1 scorecard/);
  assert.doesNotMatch(t, /B4 /);
  assert.match(t, /B1 @aaravt/);
});
test('league round of an upcoming season: no actions', () => {
  const d = base();
  d.season.status = 'setup';
  assert.deepEqual(decide(d).actions, []);
});

test('scorecard: names the resting team (odd number of teams) and handles 6-board lineups', () => {
  const d = base();
  d.now = new Date('2026-12-13T03:30:00Z');
  d.allTeams = [...d.teams, { id: 't3', name: 'Castle Crew' }];
  assert.match(decide(d).actions[0].text, /\n\nRests: Castle Crew\n\nPost the Lichess game link here/);
  const d6 = base();
  d6.season.league_boards = 6;
  d6.now = new Date('2026-12-13T03:30:00Z');
  d6.people = [...people, { id: 'h4', name: 'Eli', lichess: 'eli_e' }, { id: 'h5', name: 'Finn', lichess: 'finn_f' }, { id: 'a4', name: 'Rui', lichess: 'rui_r' }, { id: 'a5', name: 'Sol', lichess: 'sol_s' }];
  d6.lineups = [{ fixture_id: F1, team_id: T1, boards: ['h0', 'h1', 'h2', 'h3', 'h4', 'h5'] }, { fixture_id: F1, team_id: T2, boards: ['a0', 'a1', 'a2', 'a3', 'a4', 'a5'] }];
  const t = decide(d6).actions[0].text;
  assert.match(t, /B6 Finn \(W\) v Sol \(B\)/);
  assert.match(t, /B5 Eli \(B\) v Rui \(W\)/);
  assert.doesNotMatch(t, /Rests:/);
});

test('scorecard: match score in board points, not games (same as the app)', () => {
  const d = base();
  d.now = new Date('2026-12-13T03:30:00Z');
  d.results = [{ fixture_id: F1, board: 0, outcome: 'A' }, { fixture_id: F1, board: 1, outcome: 'H' },
    { fixture_id: F1, board: 2, outcome: 'D' }, { fixture_id: F1, board: 3, outcome: 'D' }];
  assert.match(decide(d).actions[0].text, /Rook Lift 6\.25–6\.75 Pawn Storm/); // 2–2 in games
  const s = base();
  s.now = d.now; s.results = d.results; s.season.board_points = [5, 4, 3, 2];
  assert.match(decide(s).actions[0].text, /Rook Lift 6\.5–7\.5 Pawn Storm/); // the season's own points
  const p = base();
  p.now = d.now; p.round.round = 101; p.results = d.results;
  p.season.playoff_board_points = [6, 5.5, 5, 4.5, 4, 4];
  assert.match(decide(p).actions[0].text, /10\.25–10\.75/); // playoff points: 5.5 + 2.5 + 2.25 v 6 + 2.5 + 2.25
});

test('bot alignment: bot_enabled false stops bot; 13:00 sends 4h upcoming only; 17:00 tags missed; Day 2 21:00 adds 23:00 final cutoff reminder', () => {
  const off = base();
  off.season.bot_enabled = false;
  off.now = new Date('2026-12-13T03:30:00Z');
  assert.equal(decide(off).actions.length, 0);

  // 13:00 IST on Day 1: no scorecard, 4-hour upcoming reminder sent.
  const mid = base();
  mid.now = new Date('2026-12-13T07:30:00Z'); // 13:00 IST
  mid.slots = slotsAt(0, '1 16:00');
  const a13 = decide(mid).actions;
  assert.equal(a13.length, 1);
  assert.match(a13[0].text, /^Starting within 4 hours:\nB1 @aaravt v @nehat/);

  // 17:00 IST on Day 1: scorecard + overdue tag for 15:00 game without result, deduplicated on second run.
  const ov = base();
  ov.now = new Date('2026-12-13T11:30:00Z'); // 17:00 IST
  ov.slots = slotsAt(0, '1 15:00');
  ov.sent = [K('2026-12-13', '17')];
  const a17 = decide(ov).actions;
  assert.equal(a17.length, 1);
  assert.match(a17[0].text, /^Scheduled games without a result yet/);
  assert.match(a17[0].text, /@aaravt v @nehat/);
  assert.deepEqual(a17[0].logKeys, [`missed:${F1}:0:1:15:00`]);
  ov.sent.push(...a17[0].logKeys);
  assert.equal(decide(ov).actions.length, 0);

  // 21:00 IST on Day 2: final reminder mentioning 23:00 IST cutoff, deduplicated via final:<sid>:<round>.
  const d2 = base();
  d2.now = new Date('2026-12-14T15:30:00Z'); // 21:00 IST Day 2
  d2.sent = [K('2026-12-14', '21')];
  d2.results = [{ fixture_id: F1, board: 0, outcome: 'H' }];
  const aFin = decide(d2).actions;
  assert.equal(aFin.length, 1);
  assert.match(aFin[0].text, /^Round 1 final reminder — complete pending games now \(games posted after 23:00 IST will not be considered\):/);
  assert.doesNotMatch(aFin[0].text, /B1 /);
  assert.match(aFin[0].text, /B2 Bela Rao v Omar/);
  assert.deepEqual(aFin[0].logKeys, ['final:s1:0']);
  d2.sent.push(...aFin[0].logKeys);
  assert.equal(decide(d2).actions.length, 0);
});

test('decide: an open round without playing days is skipped, not a RangeError', () => {
  for (const days of [{ day1: null, day2: null }, { day2: null }]) {
    const d = base();
    Object.assign(d.round, days);
    assert.deepEqual(decide(d).actions, []);
  }
});

// Runs main() of the bot with a fake Supabase, Telegram and Lichess. fail: 'rpc' (first write answers 503), 'refuse' (first write answers 400) or 'tg' (every message fails).
const runBot = (fail, tweak, logRows = []) => {
  const d = base();
  if (tweak) tweak(d);
  const fake = `
    const J = (b, s = 200) => new Response(JSON.stringify(b), { status: s });
    const D = ${JSON.stringify({ d, logRows, games: GAMES, updates: [upd(1, '2026-12-13T11:00:00Z', 'https://lichess.org/AAAA1111'), upd(2, '2026-12-13T11:01:00Z', 'https://lichess.org/BBBB2222')] })};
    let n = 0;
    globalThis.fetch = async (url, o = {}) => {
      url = String(url);
      if (url.includes('getUpdates')) return J({ ok: true, result: D.updates });
      if (url.includes('sendMessage')) { console.log('SEND ' + JSON.stringify(JSON.parse(o.body).text)); } if (url.includes('sendMessage')) return ${fail === 'tg'} ? J({ ok: false }, 502) : J({ ok: true, result: {} });
      if (url.includes('lichess.org')) return J(D.games[url.split('/').pop()]);
      const p = url.split('/rest/v1/')[1];
      if (p.startsWith('rpc/')) { console.log('RPC ' + JSON.parse(o.body).p_game_id); if (++n === 1 && ${fail === 'refuse'}) return J({ message: 'Results are closed.' }, 400); return n === 1 && ${fail === 'rpc'} ? J({}, 503) : J(null); }
      if (o.method === 'POST' && p.startsWith('bot_log')) console.log('WRITE ' + o.headers.Prefer + ' ' + o.body);
      if (o.method === 'POST') { if (p.startsWith('bot_state')) console.log('OFFSET ' + JSON.parse(o.body).value.offset); return J([]); }
      if (p.startsWith('bot_log?')) { console.log('LOG ' + decodeURIComponent(p)); if (p.includes('remind')) return J(D.logRows); }
      if (p.startsWith('seasons?bot')) return J([{ ...D.d.season, bot_enabled: true }]);
      const t = p.split('?')[0];
      return J({ rounds: [D.d.round], fixtures: D.d.fixtures, teams: D.d.teams, lineups: D.d.lineups, people: D.d.people, person_contacts: D.d.contacts, slots: D.d.slots }[t] || []);
    };`;
  const r = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(fake), fileURLToPath(new URL('../bot/bot.mjs', import.meta.url))],
    { encoding: 'utf8', env: { ...process.env, SUPABASE_URL: 'http://x', SUPABASE_SERVICE_ROLE_KEY: 'k', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '-100', NOW: '2026-12-13T12:00:00Z', DRY_RUN: '' } });
  return r.stdout.split('\n').map(x => x.trim()).filter(x => /^(RPC|OFFSET|SEND|LOG|WRITE) /.test(x));
};
const noSend = l => l.filter(x => /^(RPC|OFFSET) /.test(x));

test('main: a failed result write keeps the Telegram offset at that message', () => {
  assert.deepEqual(noSend(runBot('rpc')), ['RPC AAAA1111', 'OFFSET 1']);
  assert.ok(!runBot('rpc').some(x => x.includes('scorecard'))); // the run stops: no scorecard
});

test('main: a failed confirmation message does not stop the later results', () => {
  assert.deepEqual(noSend(runBot('tg')), ['RPC AAAA1111', 'RPC BBBB2222', 'OFFSET 3']);
});

test('main: the scorecard shows only the results the database accepted', () => {
  const out = runBot('refuse');
  assert.deepEqual(noSend(out), ['RPC AAAA1111', 'RPC BBBB2222', 'OFFSET 3']);
  const card = JSON.parse(out.find(x => x.includes('scorecard')).slice(5));
  assert.match(card, /B1 .* · no agreed time yet/); // refused: not shown as played
  assert.match(card, /B2 .* · played: 1–0/); // accepted
  assert.match(card, /Rook Lift [\d.]+–0 Pawn Storm/); // only B2 counts
});

test('main: reminder and missed-game keys are read per match of the round, not for all rounds', () => {
  const logs = runBot('none').filter(x => x.startsWith('LOG ')).map(x => x.slice(4));
  const ids = base().fixtures.map(f => f.id);
  for (const kind of ['remind', 'missed']) {
    assert.ok(!logs.some(l => l.includes(`key=like.${kind}:*`)), kind + ': no query over every round');
    for (const id of ids) assert.ok(logs.some(l => l.includes(`key=like.${kind}:${id}:*`)), kind + ' query for ' + id);
  }
});

test('main: reminder keys are read oldest first with their time', () => {
  const logs = runBot('none').filter(x => x.startsWith('LOG ')).map(x => x.slice(4));
  assert.ok(logs.filter(l => l.includes('like.remind:')).every(l => l.includes('select=key,at&order=at.asc')));
});

test('main: time A again after B is sent, and its log key moves to now (merge), other keys are not merged', () => {
  const id = base().fixtures[0].id;
  const A = `remind:${id}:2:1:18:30`, B = `remind:${id}:2:1:19:00`;
  const out = runBot('none', d => { d.slots = slotsAt(2, '1 18:30'); d.results = []; }, [{ key: A, at: '2026-12-13T10:00:00Z' }, { key: B, at: '2026-12-13T11:00:00Z' }]);
  assert.ok(out.some(x => x.startsWith('SEND ') && x.includes('Rescheduled: now 18:30 IST')));
  const w = out.filter(x => x.startsWith('WRITE ')).map(x => x.slice(6));
  const rem = w.find(x => x.includes(A));
  assert.match(rem, /^resolution=merge-duplicates \[\{"key":"remind:[^"]+","at":"20/);
  assert.ok(w.filter(x => x.startsWith('resolution=ignore-duplicates')).every(x => !x.includes('remind:')));
});
