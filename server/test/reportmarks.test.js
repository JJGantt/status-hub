'use strict';
// Marks on a report (routes/reports.js, public/reportmarks.js): a tap on a sandboxed page is saved for that report,
// comes back on a reload, shows a refused save as failed, and two quick taps on one control end on the last. Driven in
// a real headless Chrome through both hub pages that frame a report: /report/:id and pageframe.js.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const path = require('node:path');
const { CHROME, opts, sleep, js, cdp, open, close } = require('./phonepage');

const PAGE = `<!doctype html><html><head></head><body><script>
addEventListener('message',e=>{const d=e.data;if(d.hubMarks)say('marks '+JSON.stringify(d.hubMarks));
if(d.hubMarkSaved)say('saved '+d.key+'='+d.value);if(d.hubMarkFailed)say('failed '+d.key+'='+d.value);
if(d.tap)for(const v of d.tap)parent.postMessage({hubMark:1,key:d.key,value:v,report_id:'other'},'*')});
const said=[];function say(x){said.push(x);parent.postMessage({echo:said},'*')}
parent.postMessage({hubMarksGet:1},'*')</script></body></html>`;
let server, base;
const rows = new Map();
let refuse = false, slowFirst = false;
const logged = [];
const quiet = console.error;

before(async () => {
  console.error = () => {};
  const app = express(), gated = express.Router();
  require('../routes/reports')({ gated, pub: express.Router(),
    sb: async (q) => {
      if (q.startsWith('report_marks')) {
        const id = decodeURIComponent(/report_id=eq\.([^&]+)/.exec(q)[1]);
        return [...rows.values()].filter((r) => r.report_id === id);
      }
      return [{ id: decodeURIComponent(/id=eq\.([^&]+)/.exec(q)[1]), title: 'T', html: PAGE }];
    },
    sbUpsert: async (table, conflict, row) => {
      assert.deepEqual([table, conflict], ['report_marks', 'report_id,key']);
      if (refuse) throw new Error('down');
      if (slowFirst) { slowFirst = false; await sleep(300); }
      rows.set(row.report_id + '|' + row.key, row);
    } });
  app.post('/api/clientlog', express.json(), (q, r) => { logged.push(q.body); r.json({}); });
  app.get('/', (_q, r) => r.type('html').send('<!doctype html><script>window.__showPane=1</script>'));
  app.get('/framed', (_q, r) => r.type('html').send(`<!doctype html><body><script type=module>
    import{pageFrame}from'/pageframe.js';document.body.append(pageFrame('/report/r2/page','/report/r2'))</script>`));
  app.use(gated);
  app.use(express.static(path.join(__dirname, '../public')));
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  if (CHROME) await open({ base }, "addEventListener('message',e=>{if(e.data&&e.data.echo)window.echo=e.data.echo})");
});
after(async () => { console.error = quiet; await close(); server.close(); });

const go = async (p) => { await cdp('Page.navigate', { url: base + p }); await said('marks '); };
const said = async (what) => {
  for (let i = 0; i < 100; i++) {
    const all = await js('window.echo||[]').catch(() => []);
    const hit = all.find((x) => x.startsWith(what));
    if (hit) return hit;
    await sleep(50);
  }
  assert.fail(`the page never heard: ${what}`);
};
const tap = (key, ...values) => js(`document.querySelector('iframe').contentWindow.postMessage(${JSON.stringify({ tap: values, key })},'*')`);

for (const [name, url, id] of [['/report/:id', '/report/r1', 'r1'], ['pageframe.js', '/framed', 'r2']]) {
  test(`${name}: a mark is saved for the framed report and is there after a reload`, opts, async () => {
    await go(url);
    await tap('201', 'approve');
    await said('saved 201=approve');
    assert.equal(rows.get(`${id}|201`).value, 'approve', 'the report is the framed one, whatever the message names');
    await go(url);
    assert.equal(await said('marks '), 'marks {"201":"approve"}');
  });
  test(`${name}: quick taps on one control end on the last, even when the first save is slow`, opts, async () => {
    await go(url);
    slowFirst = true;
    await tap('202', 'approve', 'drop', 'approve', '');
    await said('saved 202=');
    for (let i = 0; i < 40 && rows.get(`${id}|202`)?.value !== ''; i++) await sleep(50);
    assert.equal(rows.get(`${id}|202`).value, '');
  });
}

test('a refused save tells the page and reaches the responder', opts, async () => {
  await go('/report/r1');
  refuse = true;
  await tap('203', 'drop');
  assert.equal(await said('failed '), 'failed 203=drop');
  refuse = false;
  const sent = () => logged.find((x) => /report marks: mark save -> 502/.test(x.msg));
  for (let i = 0; i < 40 && !sent(); i++) await sleep(50);
  assert.equal(sent().ev, 'error');
  assert.equal(sent().page, '/report/r1');
});

test('a mark with no key, or too long, is refused', async () => {
  const post = (b) => fetch(`${base}/api/report/r1/marks`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
  for (const b of [{}, { key: '', value: 'x' }, { key: 'k' }, { key: 'k'.repeat(101), value: 'x' }, { key: 'k', value: 'x'.repeat(2001) }]) {
    assert.equal((await post(b)).status, 400);
  }
});
