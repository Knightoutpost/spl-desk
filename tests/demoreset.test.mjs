// UI-15 (15 Dec 2026): after Reset demo, every demo season must still load.
// Before the fix, reset() skipped the table fill-in, so loadSeason() threw on db.replacements.
import { demoStore } from '../js/data.js';
globalThis.crypto ??= (await import('node:crypto')).webcrypto;

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };

const loadAll = async st => {
  const out = [];
  for (const s of await st.listSeasons()) {
    try { const L = await st.loadSeason(s.id); out.push(L.season.slug === s.slug ? '' : `${s.slug}: got ${L.season.slug}`); }
    catch (e) { out.push(`${s.slug}: ${e.message}`); }
  }
  return out.filter(Boolean);
};

const st = demoStore();
const seasons = await st.listSeasons();
ok('demo has 2 or more seasons', seasons.length >= 2, String(seasons.length));
const before = await loadAll(st);
ok('every season loads before reset', !before.length, before.join('; '));

st.reset();
const after = await loadAll(st);
ok('every season loads after reset', !after.length, after.join('; '));
ok('reset keeps the same season slugs', (await st.listSeasons()).map(s => s.slug).join() === seasons.map(s => s.slug).join());

// A second reset must also work (reset of a reset store).
st.reset();
const again = await loadAll(st);
ok('every season loads after a second reset', !again.length, again.join('; '));

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
