// Bulk player import and bulk base prices (pure helpers in js/import.js).
import { parseTable, readPlayers, sheetCsvUrl, lichessStatus, lichessProblem, priceInversions } from '../js/import.js';
import { entriesTsv } from '../js/modules/entries-seeding.js';
let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n); } };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// parseTable: separators, quotes, CRLF, BOM, empty lines
ok('csv', eq(parseTable('a,b,c\n1,2,3\n'), [['a', 'b', 'c'], ['1', '2', '3']]));
ok('tsv', eq(parseTable('a\tb, x\n1\t2'), [['a', 'b, x'], ['1', '2']]));
ok('semicolon', eq(parseTable('a;b\r\n1;2'), [['a', 'b'], ['1', '2']]));
ok('quotes', eq(parseTable('"Rao, A","say ""hi"""\n'), [['Rao, A', 'say "hi"']]));
ok('quoted line break', eq(parseTable('"a\nb",c'), [['a\nb', 'c']]));
ok('bom and blank lines', eq(parseTable('\uFEFFa,b\n\n,\n1,2'), [['a', 'b'], ['1', '2']]));

// sheetCsvUrl
const id = '1_H-j_QHQlxE5jI2Kf8gXT67diGjaIqR0x3Tv4cZoYIM';
ok('sheet gid', sheetCsvUrl(`https://docs.google.com/spreadsheets/d/${id}/edit?gid=123#gid=123`) === `https://docs.google.com/spreadsheets/d/${id}/gviz/tq?tqx=out:csv&gid=123`);
ok('sheet no gid', sheetCsvUrl(`https://docs.google.com/spreadsheets/d/${id}/edit`).endsWith('&gid=0'));
ok('not a sheet', sheetCsvUrl('https://example.com/x.csv') === null && sheetCsvUrl('') === null);

// readPlayers: header in any order, no header, validation, duplicates, known entrants
const h = readPlayers(parseTable('Lichess ID,Name,Email,Captain\nAnand_V, Vishy  Anand ,VA@x.in,yes\nhttps://lichess.org/@/Carlsen,Magnus,m@x.no,'));
ok('header order', h[0].lichess === 'anand_v' && h[0].name === 'Vishy Anand' && h[0].email === 'va@x.in' && h[0].captain && !h[0].host);
ok('header line numbers', h[0].line === 2 && h[1].line === 3);
ok('lichess link', h[1].lichess === 'carlsen' && !h[1].errors.length);
const n = readPlayers(parseTable('Ravi,ravi@x.in,ravi99,,@ravi_t,,yes'));
ok('no header order', n[0].name === 'Ravi' && n[0].lichess === 'ravi99' && n[0].telegram === 'ravi_t' && n[0].host && n[0].line === 1);
const bad = readPlayers(parseTable('Name,Email,Lichess,Captain,Host\n,bad,x,yes,yes\nA,a@x.in,aa\nB,A@x.in,AA'), { emails: new Set(), lichess: new Set() });
ok('errors', ['No name.', 'Email is not valid.', 'Lichess ID is not valid.', 'Captain and host volunteer: pick one.'].every(m => bad[0].errors.includes(m)));
ok('duplicate in file', bad[2].errors.includes('Same email as line 3.') && bad[2].errors.includes('Same Lichess ID as line 3.'));
const kn = readPlayers(parseTable('Name,Email,Lichess\nA,a@x.in,aa\nB,b@x.in,bb'), { emails: new Set(['a@x.in']), lichess: new Set(['bb']) });
ok('known entrants', kn[0].errors.includes('This email is in the season already.') && kn[1].errors.includes('This Lichess ID is in the season already.'));
ok('empty', eq(readPlayers([]), []));
// Google Sheet headers with underscores, no email, placeholder cells
const gs = readPlayers(parseTable('S.No,Player,Lichess_username,chesscom_username,email\n1, Koustuv Singha,Chesser_Koustuv,Meghnaath009,\n2,Jay,Jaykhopade,-,'));
ok('underscore headers', gs[0].lichess === 'chesser_koustuv' && gs[0].chesscom === 'meghnaath009' && gs[0].name === 'Koustuv Singha');
ok('email optional', gs.every(p => !p.errors.length) && gs[0].email === '');
ok('placeholder cell is empty', gs[1].chesscom === '');
// Volunteer columns: any of the header spellings; a blank cell is not volunteered; the columns may be missing.
for (const [c, hh] of [['Captains Volunteered', 'Hosts Volunteered'], ['captains_volunteered', 'hosts_volunteered'], ['captain_volunteered', 'host_volunteered']]) {
  const v = readPlayers(parseTable(`Player,Lichess_username,${c},${hh}\nA,aa_li,Yes,\nB,bb_li,,yes\nC,cc_li,,`));
  ok(`volunteer headers ${c} / ${hh}`, v[0].captain && !v[0].host && !v[1].captain && v[1].host && !v[2].captain && !v[2].host && v.every(p => !p.errors.length));
}
const nv = readPlayers(parseTable('Player,Lichess_username\nA,aa_li'));
ok('no volunteer columns', !nv[0].captain && !nv[0].host && !nv[0].errors.length);

// The entries download imports as it is.
const tsv = entriesTsv([{ name: 'Ravi K', lichess: 'ravik', email: 'r@x.in', telegram: '@rk_1', chesscom: 'ravik_cc', entered_at: '2026-12-01T10:00:00Z', pos: 1, status: 'in', captain_volunteer: true, host_volunteer: false }]);
const rt = readPlayers(parseTable(tsv))[0];
ok('entries tsv round trip', rt.name === 'Ravi K' && rt.email === 'r@x.in' && rt.lichess === 'ravik' && rt.chesscom === 'ravik_cc' && rt.telegram === 'rk_1' && rt.captain && !rt.host && !rt.errors.length);

// lichessStatus and lichessProblem with a fake Lichess
const calls = [];
const fake = async (url, o) => {
  calls.push(o.body.split(',').length);
  const ids = o.body.split(',');
  return { ok: true, json: async () => ids.filter(x => !x.startsWith('no')).map(x => ({ id: x, ...(x.startsWith('shut') ? { disabled: true } : {}), ...(x.startsWith('tos') ? { tosViolation: true } : {}) })) };
};
const s = await lichessStatus(['Abc', 'nope', 'shut1', 'tos1', 'abc'], fake);
ok('status missing', eq([...s.missing], ['nope']));
ok('status closed', s.closed.has('shut1') && s.closed.has('tos1') && !s.closed.has('abc'));
calls.length = 0;
await lichessStatus(Array.from({ length: 650 }, (_, i) => 'p' + i), fake);
ok('300 a call', eq(calls, [300, 300, 50]));
ok('problem missing', /no account "nope"/.test(await lichessProblem('Nope', fake)));
ok('problem closed', /closed/.test(await lichessProblem('shut2', fake)));
ok('problem none', (await lichessProblem('good', fake)) === null);
ok('lichess down goes on', (await lichessProblem('good', async () => ({ ok: false, status: 429 }))) === null);
ok('lichess unreachable goes on', (await lichessProblem('good', async () => { throw new Error('net'); })) === null);

// priceInversions
const L = x => x * 1e5;
ok('in order', eq(priceInversions([{ rank: 1, name: 'A', price: L(4.5) }, { rank: 2, name: 'B', price: L(4) }, { rank: 3, name: 'C', price: L(4) }]), []));
const inv = priceInversions([{ rank: 3, name: 'C', price: L(5) }, { rank: 1, name: 'A', price: L(4.5) }, { rank: 2, name: 'B', price: L(4) }, { rank: 4, name: 'D', price: L(1) }]);
ok('inversion names highest cheaper seed', inv.length === 1 && inv[0].rank === 3 && inv[0].above.rank === 1);
const inv2 = priceInversions([{ rank: 1, name: 'A', price: L(4) }, { rank: 2, name: 'B', price: L(3) }, { rank: 3, name: 'C', price: L(3.5) }]);
ok('inversion below a lower price', inv2.length === 1 && inv2[0].rank === 3 && inv2[0].above.rank === 2);
ok('no price skipped', eq(priceInversions([{ rank: 1, name: 'A', price: null }, { rank: 2, name: 'B', price: L(3) }]), []));

console.log(`${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
