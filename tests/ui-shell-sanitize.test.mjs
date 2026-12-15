// UI-13: unit tests for js/sanitize.js (rules editor: paste from Word / Google Docs, stored rules display).
// sanitize.js needs a DOM (DOMParser); jsdom (dev dependency, tests only) supplies it in Node.
import { JSDOM } from 'jsdom';
const { window } = new JSDOM('');
globalThis.DOMParser = window.DOMParser;
const { sanitizeHtml: S, textToHtml, isHtmlRules } = await import('../js/sanitize.js');

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { if (c) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + ' ' + d); } };
const eq = (n, got, want) => ok(n, got === want, `\n  got:  ${got}\n  want: ${want}`);

// ---------------------------------------------------------------- safety: nothing executable survives
eq('script dropped with its content', S('<p>a</p><script>alert(1)</script><p>b</p>'), '<p>a</p><p>b</p>');
eq('style dropped with its content', S('<style>p{color:red}</style><p>a</p>'), '<p>a</p>');
eq('iframe, object, embed dropped', S('<p>a<iframe src="x"></iframe><object data="x"></object><embed src="x"></p>'), '<p>a</p>');
eq('img with onerror dropped', S('<p>a<img src=x onerror="alert(1)">b</p>'), '<p>ab</p>');
eq('svg with onload dropped', S('<p>a<svg onload="alert(1)"><circle/></svg></p>'), '<p>a</p>');
eq('math dropped', S('<p>a<math><mi>x</mi></math></p>'), '<p>a</p>');
eq('form controls dropped', S('<form action="x"><input value="v"><button>go</button><textarea>t</textarea><select><option>o</option></select></form><p>a</p>'), '<p>a</p>');
eq('template and noscript dropped', S('<template><p>x</p></template><noscript><p>y</p></noscript><p>a</p>'), '<p>a</p>');
eq('event handlers removed from kept tags', S('<p onclick="alert(1)" onmouseover="x()">a</p>'), '<p>a</p>');
eq('class, id, style removed from kept tags', S('<p class="c" id="i" style="color:red">a</p>'), '<p>a</p>');
eq('comments removed (Word conditional comments)', S('<!--[if gte mso 9]><xml>x</xml><![endif]--><p>a<!-- c --></p>'), '<p>a</p>');
eq('javascript: link loses href', S('<a href="javascript:alert(1)">x</a>'), '<a>x</a>');
eq('JavaScript: in mixed case loses href', S('<a href="JaVaScRiPt:alert(1)">x</a>'), '<a>x</a>');
eq('javascript: with leading space loses href', S('<a href="  javascript:alert(1)">x</a>'), '<a>x</a>');
eq('data: link loses href', S('<a href="data:text/html,<script>alert(1)</script>">x</a>'), '<a>x</a>');
eq('relative link loses href', S('<a href="/admin">x</a>'), '<a>x</a>');
eq('https link kept, opens in new tab with noopener', S('<a href="https://lichess.org/x" onclick="y()">x</a>'),
  '<a href="https://lichess.org/x" target="_blank" rel="noopener">x</a>');
eq('http link kept', S('<a href="http://a.test/">x</a>'), '<a href="http://a.test/" target="_blank" rel="noopener">x</a>');
eq('mailto link kept, spaces trimmed', S('<a href=" mailto:a@example.test ">x</a>'), '<a href="mailto:a@example.test" target="_blank" rel="noopener">x</a>');
eq('a target set by the paste is replaced', S('<a href="https://a.test" target="_top">x</a>'), '<a href="https://a.test" target="_blank" rel="noopener">x</a>');
eq('text that looks like a tag stays escaped', S('<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>'), '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
ok('no on* attribute in output of a mixed attack', !/\son\w+=/i.test(S('<div onclick=x><b onmouseover=y>a</b><table onload=z><tr><td onclick=w>c</td></tr></table></div>')));
ok('re-sanitizing the output changes nothing (idempotent)', (() => {
  const once = S('<h1>T</h1><div><b>a</b> <i>b</i></div><ul><li><p>x</p></li></ul><a href="https://a.test">l</a>');
  return S(once) === once;
})());

// ---------------------------------------------------------------- tags kept and renamed
eq('b, i, strike, del renamed', S('<p><b>a</b><i>b</i><strike>c</strike><del>d</del></p>'), '<p><strong>a</strong><em>b</em><s>c</s><s>d</s></p>');
eq('strong, em, u, s kept', S('<p><strong>a</strong><em>b</em><u>c</u><s>d</s></p>'), '<p><strong>a</strong><em>b</em><u>c</u><s>d</s></p>');
eq('h1 to h2, h5 and h6 to h4', S('<h1>a</h1><h5>b</h5><h6>c</h6>'), '<h2>a</h2><h4>b</h4><h4>c</h4>');
eq('h2, h3, h4 kept', S('<h2>a</h2><h3>b</h3><h4>c</h4>'), '<h2>a</h2><h3>b</h3><h4>c</h4>');
eq('lists kept', S('<ul><li>a</li></ul><ol><li>b</li></ol>'), '<ul><li>a</li></ul><ol><li>b</li></ol>');
eq('blockquote and hr kept', S('<blockquote>q</blockquote><hr>'), '<blockquote>q</blockquote><hr>');
eq('br inside a paragraph kept', S('<p>a<br>b</p>'), '<p>a<br>b</p>');
eq('table kept, colspan and rowspan kept', S('<table><tbody><tr><th colspan="2">h</th></tr><tr><td rowspan="3">a</td></tr></tbody></table>'),
  '<table><tbody><tr><th colspan="2">h</th></tr><tr><td rowspan="3">a</td></tr></tbody></table>');
eq('bad colspan values dropped', S('<table><tbody><tr><td colspan="999">a</td><td colspan="2x">b</td><td width="9">c</td></tr></tbody></table>'),
  '<table><tbody><tr><td>a</td><td>b</td><td>c</td></tr></tbody></table>');
eq('span and font unwrapped, text kept', S('<p><span>a</span><font face="Arial" size="5">b</font></p>'), '<p>ab</p>');
eq('div with only text becomes a paragraph', S('<div>a</div>'), '<p>a</p>');
eq('div holding blocks is unwrapped', S('<div><p>a</p><p>b</p></div>'), '<p>a</p><p>b</p>');
eq('section, article, header are boxes too', S('<section>a</section><article><p>b</p></article><header>c</header>'), '<p>a</p><p>b</p><p>c</p>');

// ---------------------------------------------------------------- inline styles from Word and Google Docs
eq('font-weight:bold on a span becomes strong', S('<p><span style="font-weight:bold">a</span></p>'), '<p><strong>a</strong></p>');
eq('font-weight:700 becomes strong', S('<p><span style="font-weight: 700">a</span></p>'), '<p><strong>a</strong></p>');
eq('font-weight:400 is not bold', S('<p><span style="font-weight:400">a</span></p>'), '<p>a</p>');
eq('font-style:italic becomes em', S('<p><span style="font-style:italic">a</span></p>'), '<p><em>a</em></p>');
eq('underline and line-through', S('<p><span style="text-decoration:underline">a</span><span style="text-decoration-line: line-through">b</span></p>'),
  '<p><u>a</u><s>b</s></p>');
eq('colour, size and font style dropped', S('<p><span style="color:red;font-size:30pt;font-family:Comic Sans">a</span></p>'), '<p>a</p>');
eq('Google Docs outer <b style="font-weight:normal"> is not bold', S('<b style="font-weight:normal;" id="docs-internal-guid-1"><p>a</p></b>'), '<p>a</p>');
eq('bold style on a paragraph wraps its content', S('<p style="font-weight:bold">a</p>'), '<p><strong>a</strong></p>');
eq('Word o:p tags unwrapped', S('<p class="MsoNormal">a<o:p></o:p></p>'), '<p>a</p>');

// ---------------------------------------------------------------- Word lists
const wItem = (list, marker, text) =>
  `<p class="MsoListParagraphCxSpFirst" style="mso-list:${list} level1 lfo1"><span style="mso-list:Ignore">${marker}<span>&nbsp;&nbsp;</span></span>${text}</p>`;
eq('Word bullets become ul', S(wItem('l0', '·', 'a') + wItem('l0', '·', 'b')), '<ul><li>a</li><li>b</li></ul>');
eq('Word numbers become ol', S(wItem('l1', '1.', 'a') + wItem('l1', '2.', 'b')), '<ol><li>a</li><li>b</li></ol>');
eq('Word letters a) become ol', S(wItem('l2', 'a)', 'x')), '<ol><li>x</li></ol>');
eq('a new Word list id starts a new list', S(wItem('l0', '·', 'a') + wItem('l1', '1.', 'b')), '<ul><li>a</li></ul><ol><li>b</li></ol>');
eq('a normal paragraph ends a Word list', S(wItem('l0', '·', 'a') + '<p class="MsoNormal">p</p>' + wItem('l0', '·', 'b')),
  '<ul><li>a</li></ul><p>p</p><ul><li>b</li></ul>');

// ---------------------------------------------------------------- structure repair
eq('Google Docs li > p unwrapped', S('<ul><li><p>a</p></li><li><p>b</p></li></ul>'), '<ul><li>a</li><li>b</li></ul>');
eq('td > p unwrapped', S('<table><tbody><tr><td><p>a</p></td></tr></tbody></table>'), '<table><tbody><tr><td>a</td></tr></tbody></table>');
eq('li with two paragraphs kept as is', S('<ul><li><p>a</p><p>b</p></li></ul>'), '<ul><li><p>a</p><p>b</p></li></ul>');
eq('list inside a heading is lifted out, text keeps the heading', S('<h3>T<ul><li>a</li></ul>U</h3>').replace(/\s/g, ''),
  '<h3>T</h3><ul><li>a</li></ul><h3>U</h3>');
eq('empty paragraphs at start and end removed', S('<p></p><p> </p><p>a</p><p>&nbsp;</p><p></p>'), '<p>a</p>');
eq('empty paragraph in the middle kept', S('<p>a</p><p></p><p>b</p>'), '<p>a</p><p></p><p>b</p>');
eq('trailing br between blocks removed (Google Docs)', S('<p>a</p><br><p>b</p><br>'), '<p>a</p><p>b</p>');
eq('empty and null input give empty string', S('') + S(null) + S(undefined), '');
eq('plain text without tags passes through', S('just text'), 'just text');

// ---------------------------------------------------------------- textToHtml and isHtmlRules
eq('textToHtml: blank line splits paragraphs, newline becomes br', textToHtml('a\nb\n\nc'), '<p>a<br>b</p><p>c</p>');
eq('textToHtml: CRLF handled', textToHtml('a\r\nb\r\n\r\nc'), '<p>a<br>b</p><p>c</p>');
eq('textToHtml: HTML characters escaped', textToHtml(`<script>"x" & 'y'</script>`), '<p>&lt;script&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/script&gt;</p>');
eq('textToHtml: empty, null, blank lines only', textToHtml('') + textToHtml(null) + textToHtml('\n\n  \n'), '');
ok('textToHtml output passes sanitizeHtml unchanged', (() => { const h = textToHtml('a <b>\nc\n\nd & e'); return S(h) === h; })());
ok('isHtmlRules: "<p>" and "  <h2>" are HTML', isHtmlRules('<p>a</p>') && isHtmlRules('  \n<h2>a</h2>'));
ok('isHtmlRules: "## heading", "- item", empty and null are not', !isHtmlRules('## a') && !isHtmlRules('- a') && !isHtmlRules('') && !isHtmlRules(null));

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
