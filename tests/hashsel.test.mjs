// Round, team and tab kept in the URL hash (pure helpers in js/rules.js).
import { parseSel, buildSel } from '../js/rules.js';
let pass = 0, fail = 0;
const ok = (n, c) => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n); } };
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
ok('league round and team', eq(parseSel('r=5&t=3'), { r: 4, mock: false, t: 2, tab: null }));
ok('mock round', eq(parseSel('r=m2'), { r: 1, mock: true, t: null, tab: null }));
ok('auction tab', parseSel('tab=log').tab === 'log');
ok('junk ignored', eq(parseSel('r=x&t=0'), { r: null, mock: false, t: null, tab: null }));
ok('empty', eq(parseSel(''), { r: null, mock: false, t: null, tab: null }));
ok('build', buildSel({ r: 4, mock: false, t: 2 }) === '?r=5&t=3');
ok('build mock', buildSel({ r: 1, mock: true }) === '?r=m2');
ok('build nothing', buildSel({}) === '');
ok('round trip', eq(parseSel(buildSel({ r: 7, mock: true, t: 0, tab: 'log' }).slice(1)), { r: 7, mock: true, t: 0, tab: 'log' }));
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
