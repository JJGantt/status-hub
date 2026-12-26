'use strict';

const express = require('express');
const { PAGE_CSP, PAGE_SANDBOX, REPORT_CSS, pageDoc } = require('../lib/untrusted');
const { fail } = require('../lib/httpfail');

module.exports = function (ctx) {
  const { gated, pub, sb, sbUpsert } = ctx;

  // ---- reports: a dispatched session's HTML write-up of finished work -------------------------
  //
  // The HTML in `reports.html` was written by a model and is opened in a web view already signed in
  // to this hub: it is served under lib/untrusted.js's sandboxing CSP, which is the whole reason these
  // routes look the way they do. It can be a body fragment or a whole document with its own scripts.
  const escHtml = (v) => String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  const when = (iso) => {
    try {
      return new Date(iso).toLocaleString('en-US',
        { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    } catch (_) { return ''; }
  };

  async function readReport(req, res) {
    let rows;
    try { rows = await sb(`reports?id=eq.${encodeURIComponent(req.params.id)}&select=*`); }
    catch (e) { fail(res, e, 502, 'could not read report'); return null; }
    const r = rows && rows[0];
    if (!r) res.status(404).type('text').send('no such report');
    return r || null;
  }

  // The document itself: model-written, so served under PAGE_CSP (scripts run, never as the hub).
  gated.get('/report/:id/page', async (req, res) => {
    const r = await readReport(req, res);
    if (!r) return;
    const where = [r.repo, when(r.created)].filter(Boolean).join(' · ');
    res.setHeader('Content-Security-Policy', PAGE_CSP);
    res.setHeader('Cache-Control', 'no-cache');
    res.type('html').send(pageDoc(r.html, { title: escHtml(r.title),
      header: `<header><h1>${escHtml(r.title)}</h1><div class=meta>${escHtml(where)}</div></header>` }));
  });

  // What a link or a notification opens: a hub page whose whole screen is the document in a frame. The
  // frame is what lets the document's errors out (it posts them here and this page reports them, the
  // way public/pageframe.js does inside the app), since the sandbox leaves it no route to the hub.
  gated.get('/report/:id', async (req, res) => {
    const r = await readReport(req, res);
    if (!r) return;
    const id = encodeURIComponent(r.id).replace(/'/g, '%27');   // it goes inside a quoted script string below
    res.setHeader('Cache-Control', 'no-cache');
    res.type('html').send(`<!doctype html><html><head><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${escHtml(r.title)}</title>
<style>html,body{margin:0;height:100%;background:#fff}@media (prefers-color-scheme:dark){html,body{background:#0b0b0e}}
iframe{display:block;border:0;width:100%;height:100%}</style></head><body>
<iframe sandbox="${PAGE_SANDBOX}" src="/report/${id}/page" title="${escHtml(r.title)}"></iframe>
<script>(function(){var f=document.querySelector('iframe');addEventListener('message',function(e){var d=e.data;
if(e.source!==f.contentWindow||!d||d.hubPageError!==1)return;try{navigator.sendBeacon('/api/clientlog',new Blob([JSON.stringify({src:'web',ev:'error',
page:'/report/${id}',msg:'page script: '+String(d.msg||'error').slice(0,480),stack:String(d.stack||'').slice(0,2000),t:new Date().toISOString()})],{type:'application/json'}))}catch(_){}});})();</script>
<script type=module>import{isMarkMessage,reportMarks}from'/reportmarks.js';
var f=document.querySelector('iframe'),on=reportMarks(f,decodeURIComponent('${id}'),{failed:function(e){navigator.sendBeacon('/api/clientlog',new Blob([JSON.stringify({src:'web',ev:'error',
page:'/report/${id}',msg:'report marks: '+e.message,t:new Date().toISOString()})],{type:'application/json'}))}});
addEventListener('message',function(e){if(e.source===f.contentWindow&&isMarkMessage(e.data))on(e.data)});on({hubMarksGet:1});</script>
</body></html>`);
  });

  // A report shared by link: `reports.share_token` is the credential, so this answers anyone who holds it and
  // nobody else. Only a row given a token is reachable, never by its id. Same CSP as the signed-in page, no
  // repo or date, and nothing for a search engine or a linked site to learn the address from.
  pub.get('/shared/:token', async (req, res) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const missing = () => res.status(404).type('text').send('not found');
    if (!/^[A-Za-z0-9_-]{22,64}$/.test(req.params.token)) return missing();
    let rows;
    try { rows = await sb(`reports?share_token=eq.${req.params.token}&select=title,html`); }
    catch (e) { return fail(res, e, 502, 'could not read page'); }
    const r = rows && rows[0];
    if (!r) return missing();
    res.setHeader('Content-Security-Policy', PAGE_CSP);
    res.setHeader('Cache-Control', 'no-cache');
    res.type('html').send(pageDoc(r.html, { title: escHtml(r.title), header: `<header><h1>${escHtml(r.title)}</h1></header>` }));
  });

  // Marks on a page (public/reportmarks.js): the hub page framing the report reads and saves them, by key.
  gated.get('/api/report/:id/marks', async (req, res) => {
    try {
      const rows = await sb(`report_marks?report_id=eq.${encodeURIComponent(req.params.id)}&select=key,value&limit=1000`);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ marks: Object.fromEntries((rows || []).map((r) => [r.key, r.value])) });
    } catch (e) { fail(res, e, 502, { error: 'could not read marks' }); }
  });
  gated.post('/api/report/:id/marks', express.json({ limit: '16kb' }), async (req, res) => {
    const { key, value } = req.body || {};
    if (typeof key !== 'string' || !key || key.length > 100 || typeof value !== 'string' || value.length > 2000) {
      return res.status(400).json({ error: 'key (1-100) and value (at most 2000) must be strings' });
    }
    try {
      await sbUpsert('report_marks', 'report_id,key', { report_id: req.params.id, key, value, at: new Date().toISOString() });
      res.json({ ok: true });
    } catch (e) { fail(res, e, 502, { error: 'could not save mark' }); }
  });

  // The index as JSON, for the walls' reports pane (cards/reports.js). `html` is deliberately not selected: a list of a
  // hundred reports would otherwise carry every page's full markup to a screen that renders none of it.
  gated.get('/api/reports', async (req, res) => {
    try {
      res.json({ reports: await sb('reports?select=id,title,summary,repo,created&order=created.desc&limit=100') || [] });
    } catch (e) {
      fail(res, e, 502, { error: 'could not read reports' });
    }
  });

  // Every report, newest first — the way back to something you read last week.
  gated.get('/reports', async (req, res) => {
    let rows = [];
    try { rows = await sb('reports?select=id,title,summary,repo,created&order=created.desc&limit=100'); }
    catch (e) { return fail(res, e, 502, 'could not read reports'); }
    const items = rows.map((r) =>
      `<li><a href="/report/${escHtml(r.id)}">${escHtml(r.title)}</a>` +
      `<div class=meta>${escHtml([r.repo, when(r.created)].filter(Boolean).join(' · '))}</div>` +
      (r.summary ? `<div class=sum>${escHtml(r.summary)}</div>` : '') + '</li>').join('');
    res.setHeader('Cache-Control', 'no-cache');
    res.type('html').send(`<!doctype html><html><head><meta charset=utf-8>
  <meta name=viewport content="width=device-width,initial-scale=1">
  <title>Reports</title><style>${REPORT_CSS}
  ul{list-style:none;padding:0}li{padding:14px 0;border-bottom:1px solid var(--line)}
  li a{font-size:17px;font-weight:600;text-decoration:none}
  .sum{color:var(--fg);font-size:14.5px;margin-top:4px}
  .meta{margin-top:2px}</style></head><body>
  <header><h1>Reports</h1></header>
  ${items ? `<ul>${items}</ul>` : '<p class=meta>Nothing published yet.</p>'}
  </body></html>`);
  });
};
