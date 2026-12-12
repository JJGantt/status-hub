'use strict';
// A body fragment's text stays readable whatever the author's styles leave half-set (lib/untrusted.js
// CONTRAST_FIX), rendered in a real headless Chrome in both colour schemes. Skipped where no Chrome is installed.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pageDoc, CONTRAST_FIX } = require('../lib/untrusted');

const CHROME = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].find((p) => fs.existsSync(p));

// Runs after the fixer and writes each probe's contrast into the DOM Chrome dumps.
const MEASURE = `<script>(function(){
function rgb(c){return c.match(/[\\d.]+/g).map(Number)}
function lum(c){var v=[0,1,2].map(function(i){var x=c[i]/255;return x<=0.03928?x/12.92:Math.pow((x+0.055)/1.055,2.4)});return 0.2126*v[0]+0.7152*v[1]+0.0722*v[2]}
function bg(el){for(var n=el;n;n=n.parentElement){var c=rgb(getComputedStyle(n).backgroundColor);if(c.length<4||c[3]>=1)return c}return [255,255,255]}
var out=[].map.call(document.querySelectorAll('[data-probe]'),function(el){var a=lum(rgb(getComputedStyle(el).color)),b=lum(bg(el));
 return el.getAttribute('data-probe')+'='+((Math.max(a,b)+0.05)/(Math.min(a,b)+0.05)).toFixed(2)});
var m=document.createElement('output');m.id='contrast';m.textContent=out.join(' ');document.body.appendChild(m);
})();</script>`;

function render(fragment, scheme, { fix = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'contrast-'));
  try {
    const file = path.join(dir, 'page.html');
    let html = pageDoc(fragment, { title: 'T', header: '<header><h1>T</h1></header>' });
    if (!fix) html = html.replace(CONTRAST_FIX, '');
    fs.writeFileSync(file, html.replace('</body>', MEASURE + '</body>'));
    const dom = execFileSync(CHROME, ['--headless', '--disable-gpu', '--no-sandbox', `--user-data-dir=${dir}/profile`,
      `--blink-settings=preferredColorScheme=${scheme === 'dark' ? 0 : 1}`, '--dump-dom', 'file://' + file],
    { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /<output id="contrast">([^<]*)<\/output>/.exec(dom);
    assert.ok(m, 'the measurement ran');
    return Object.fromEntries(m[1].split(' ').filter(Boolean).map((kv) => kv.split('=')).map(([k, v]) => [k, Number(v)]));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// The report that prompted it (a light box with no text colour), plus the other ways an author half-sets one.
// The translucent box is the one place the measurement's own opaque-ancestor walk is approximate, so it is
// probed through a solid child.
const FRAGMENT = `<style>pre{white-space:pre-wrap;background:#f3f3f3;padding:8px} .dark{background:#111} .grey{color:#bbb}</style>
<p data-probe="body">Plain text.</p>
<pre data-probe="pre">a code quote</pre>
<div class="dark"><span data-probe="dark">on a dark box</span></div>
<p class="grey" data-probe="grey">light grey ink</p>
<div style="background:#fff;color:#000"><i data-probe="kept">author got it right</i></div>`;

for (const scheme of ['dark', 'light']) {
  test(`fragment text reaches 4.5:1 in ${scheme} mode`, { skip: !CHROME && 'no Chrome installed' }, () => {
    const c = render(FRAGMENT, scheme);
    for (const probe of ['body', 'pre', 'dark', 'grey', 'kept']) {
      assert.ok(c[probe] >= 4.5, `${probe} at ${c[probe]}:1 in ${scheme} mode`);
    }
    assert.ok(c.kept > 20, 'text the author already made readable is left as it was');
  });
}

test('without the fixer the dark-mode code block is unreadable, so the probes can fail', { skip: !CHROME && 'no Chrome installed' }, () => {
  const c = render(FRAGMENT, 'dark', { fix: false });
  assert.ok(c.pre < 2, `pre at ${c.pre}:1`);
});
