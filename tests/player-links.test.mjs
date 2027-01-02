// Players must not land on developer documents: no player-facing file links to github.com or to a .md file.
// Runs before the other tests ("pretest" in package.json).
import fs from 'fs';
import { JSDOM } from 'jsdom';

const root = new URL('../', import.meta.url);
const read = p => fs.readFileSync(new URL(p, root), 'utf8');
let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };

const APP = 'https://knightoutpost.github.io/spl-desk/';
const BAD = /github\.com|githubusercontent\.com|[\w-]\.md\b/i;
// Lines that hold only a // comment are for developers. Every other line can reach a player.
const badLines = text => text.split(/\r?\n/).flatMap((l, i) => (!/^\s*\/\//.test(l) && BAD.test(l) ? [`${i + 1}: ${l.trim().slice(0, 120)}`] : []));

// Every page at the site root, the app code, the Telegram bot and the Edge Functions (emails). New files are included.
const walk = d => fs.readdirSync(new URL(d, root), { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(`${d}${e.name}/`) : [`${d}${e.name}`]));
const files = [...fs.readdirSync(root).filter(f => f.endsWith('.html')), ...['js/', 'bot/', 'supabase/functions/'].flatMap(walk).filter(f => /\.(m?js|ts|html)$/.test(f))];

ok('the check finds a github.com link and a .md link', badLines('<a href="https://github.com/x/y">Help</a>\n<a href="README.md#top">Help</a>').length === 2);
ok('the check allows the app address and code comments', badLines(`<a href="${APP}#/home">Home</a>\n// see .claude/MODULES.md`).length === 0);
for (const must of ['index.html', 'board.html', '404.html', 'js/guide.js', 'js/modules/ui-shell.js', 'bot/bot.mjs', 'supabase/functions/notify-season-open/index.ts'])
  ok(`checked file list has ${must}`, files.includes(must));
const found = files.flatMap(f => badLines(read(f)).map(x => `${f}:${x}`));
ok(`no link to github.com or a .md file in ${files.length} player-facing files`, !found.length, '\n  ' + found.join('\n  '));

// 404.html: GitHub Pages serves it at any depth, so a relative path would break.
const doc = new JSDOM(read('404.html')).window.document, base = new URL(APP).pathname;
const urls = [...doc.querySelectorAll('[href], [src]')].map(e => e.getAttribute('href') || e.getAttribute('src'));
ok('404.html: one button, to Home', doc.querySelectorAll('main a').length === 1 && doc.querySelector('main a').getAttribute('href') === base);
ok('404.html: every own path starts at the site root', urls.every(u => u.startsWith(base) || u.startsWith('https://fonts.googleapis.com')), urls.join(' '));
ok('404.html: every own file exists', urls.filter(u => u.startsWith(base) && u !== base).every(u => fs.existsSync(new URL(u.slice(base.length), root))));

// README: the first link, above the first section, sends players to the app.
const top = read('README.md').split(/^## /m)[0];
ok('README: the first link goes to the app', top.match(/\]\(([^)]+)\)/)?.[1] === APP && /Player or captain\?/.test(top));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
