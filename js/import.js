// Bulk player import and bulk base prices (entries-seeding). Pure functions: no DOM, no store. Tested in tests/import.test.mjs.

// CSV or TSV text to rows of cells. The separator is the one that the first row uses most: tab, comma or semicolon.
// Quoted cells ("a, b" and "say ""hi""") follow RFC 4180. Empty lines are dropped.
export function parseTable(text) {
  const src = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const cnt = { '\t': 0, ',': 0, ';': 0 };   // separators on the first line that has text, outside quotes
  for (let i = 0, q = false, seen = false; i < src.length; i++) {
    const c = src[i];
    if (c === '"') q = !q;
    else if (!q && c === '\n') { if (seen) break; }
    else if (!q && c in cnt) { cnt[c]++; seen = true; }
    else if (c.trim()) seen = true;
  }
  const sep = ['\t', ',', ';'].sort((a, b) => cnt[b] - cnt[a])[0];
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) {
      if (c === '"' && src[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
    } else if (c === '"' && cell.trim() === '') { q = true; cell = ''; }
    else if (c === sep) { row.push(cell.trim()); cell = ''; }
    else if (c === '\n') { row.push(cell.trim()); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  row.push(cell.trim()); rows.push(row);
  return rows.filter(r => r.some(x => x !== ''));
}

// A Google Sheets link to the CSV address of the same tab. The sheet must be shared as "Anyone with the link can view".
// Returns null for any other link.
export function sheetCsvUrl(link) {
  const m = String(link ?? '').trim().match(/^https:\/\/docs\.google\.com\/spreadsheets\/d\/([A-Za-z0-9_-]{20,})/);
  if (!m) return null;
  const gid = String(link).match(/[#?&]gid=(\d+)/)?.[1] || '0';
  return `https://docs.google.com/spreadsheets/d/${m[1]}/gviz/tq?tqx=out:csv&gid=${gid}`;
}

// Column names that the import knows. The entries download (TSV) uses Player, Lichess, Email, Telegram, Chess.com and the volunteer columns.
const COLS = {
  name: ['name', 'player', 'player name', 'full name'],
  email: ['email', 'email address', 'e-mail', 'mail'],
  lichess: ['lichess', 'lichess id', 'lichess username', 'lichess user'],
  chesscom: ['chess.com', 'chesscom', 'chess.com id', 'chess.com username', 'chesscom id', 'chesscom username'],
  telegram: ['telegram', 'telegram username', 'telegram id'],
  // Underscores count as spaces (see key), so captain_volunteered matches "captain volunteered".
  captain: ['captain', 'captains', 'captain volunteer', 'captains volunteer', 'captain volunteered', 'captains volunteered', 'volunteer as captain', 'volunteered as captain'],
  host: ['host', 'hosts', 'host volunteer', 'hosts volunteer', 'host volunteered', 'hosts volunteered', 'volunteer as host', 'volunteered as host'],
};
export const IMPORT_ORDER = ['name', 'email', 'lichess', 'chesscom', 'telegram', 'captain', 'host'];
// Underscores count as spaces: a sheet header "Lichess_username" is "lichess username".
const key = h => String(h).toLowerCase().replace(/[*:]/g, '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
// A cell with only a placeholder ("-", "NA", "n/a", "none") is empty.
const blank = v => (/^(-+|—|na|n\/a|nil|none)$/i.test(v) ? '' : v);
const yes = v => /^(y|yes|true|1|x|✓)$/i.test(String(v ?? '').trim());

// Rows of cells to players. A first row with a known column name is the header. Without a header the order is IMPORT_ORDER.
// Each player: { line, name, email, lichess, chesscom, telegram, captain, host, errors: [] }. line counts from 1 in the source.
// known = { emails: Set, lichess: Set } of players who are in the season already: such a row gets an error.
export function readPlayers(rows, known = {}) {
  if (!rows.length) return [];
  const hd = rows[0].map(key), idx = {};
  for (const [f, names] of Object.entries(COLS)) { const i = hd.findIndex(h => names.includes(h)); if (i >= 0) idx[f] = i; }
  const header = idx.lichess != null || idx.email != null || idx.name != null;
  if (!header) IMPORT_ORDER.forEach((f, i) => { idx[f] = i; });
  const seenE = new Map(), seenL = new Map(), out = [];
  rows.slice(header ? 1 : 0).forEach((r, j) => {
    const g = f => (idx[f] == null ? '' : blank(String(r[idx[f]] ?? '').trim()));
    const p = {
      line: j + (header ? 2 : 1), name: g('name').replace(/\s+/g, ' '), email: g('email').toLowerCase(),
      lichess: g('lichess').toLowerCase().replace(/^https?:\/\/(www\.)?lichess\.org\/@\//, ''),
      chesscom: g('chesscom').toLowerCase(), telegram: g('telegram').replace(/^@/, ''),
      captain: yes(g('captain')), host: yes(g('host')), errors: [],
    };
    const e = p.errors;
    if (!p.name) e.push('No name.');
    // Email is optional: a player without one registers later with the same Lichess ID.
    if (p.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(p.email)) e.push('Email is not valid.');
    if (!/^[a-z0-9_-]{2,30}$/.test(p.lichess)) e.push(p.lichess ? 'Lichess ID is not valid.' : 'No Lichess ID.');
    if (p.chesscom && !/^[a-z0-9_-]{3,25}$/.test(p.chesscom)) e.push('Chess.com ID is not valid.');
    if (p.telegram && !/^[A-Za-z0-9_]{3,32}$/.test(p.telegram)) e.push('Telegram username is not valid.');
    if (p.captain && p.host) e.push('Captain and host volunteer: pick one.');
    if (p.email && seenE.has(p.email)) e.push(`Same email as line ${seenE.get(p.email)}.`);
    if (p.lichess && seenL.has(p.lichess)) e.push(`Same Lichess ID as line ${seenL.get(p.lichess)}.`);
    if (p.email && known.emails?.has(p.email)) e.push('This email is in the season already.');
    else if (p.lichess && known.lichess?.has(p.lichess)) e.push('This Lichess ID is in the season already.');
    if (p.email && !seenE.has(p.email)) seenE.set(p.email, p.line);
    if (p.lichess && !seenL.has(p.lichess)) seenL.set(p.lichess, p.line);
    out.push(p);
  });
  return out;
}

// Asks Lichess which IDs exist. POST /api/users takes at most 300 IDs a call and returns only the accounts it knows.
// Returns { missing: Set, closed: Set } of lowercase IDs. closed = closed account or a terms of service violation.
// A failed call throws: the caller decides to go on without the check.
export async function lichessStatus(ids, fetchFn = globalThis.fetch) {
  const want = [...new Set(ids.map(x => String(x).trim().toLowerCase()).filter(Boolean))], found = new Set(), closed = new Set();
  for (let k = 0; k < want.length; k += 300) {
    const res = await fetchFn('https://lichess.org/api/users', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: want.slice(k, k + 300).join(',') });
    if (!res.ok) throw new Error(`Lichess answered ${res.status}.`);
    for (const u of await res.json()) {
      const id = String(u.id || u.username || '').toLowerCase();
      found.add(id);
      if (u.disabled || u.closed || u.tosViolation) closed.add(id);
    }
  }
  return { missing: new Set(want.filter(x => !found.has(x))), closed };
}

// Seed order check for base prices. rows = [{ rank, name, price }] (price in rupees, the price that applies after the change).
// A lower seed (higher rank number) must not cost more than a higher seed. For each such player the list names the
// highest seed that costs less: { rank, name, price, above: { rank, name, price } }. Sorted by rank.
export function priceInversions(rows) {
  const s = [...rows].filter(r => r.price != null).sort((a, b) => a.rank - b.rank), out = [];
  for (let j = 1; j < s.length; j++) {
    const i = s.slice(0, j).findIndex(x => x.price < s[j].price);
    if (i >= 0) out.push({ rank: s[j].rank, name: s[j].name, price: s[j].price, above: { rank: s[i].rank, name: s[i].name, price: s[i].price } });
  }
  return out;
}

// One Lichess ID at registration: an error text, or null when the account exists. null too when Lichess does not answer:
// the check must not stop a registration because Lichess is down.
export async function lichessProblem(id, fetchFn = globalThis.fetch) {
  const li = String(id ?? '').trim().toLowerCase();
  if (!li) return null;
  try {
    const { missing, closed } = await lichessStatus([li], fetchFn);
    if (missing.has(li)) return `Lichess has no account "${li}". Check the spelling of the Lichess ID.`;
    if (closed.has(li)) return `The Lichess account "${li}" is closed. Enter an open account.`;
  } catch { /* Lichess did not answer: go on without the check */ }
  return null;
}
