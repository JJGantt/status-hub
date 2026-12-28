'use strict';
// routes/imageedit.js on a small server of its own, with Supabase's table and bucket held in memory. `answer` ends an
// edit the way the Mac does: the row, then realtime's word of it.
const http = require('node:http');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fakeSide(app, times) {
  const rows = [], files = {};
  const hit = (q) => rows.filter((r) => q.split('&').every((c) => {
    const [k, v] = c.split('=');
    if (k === 'select') return true;
    return v === 'is.null' ? r[k] == null : String(r[k]) === v.replace(/^eq\./, '');
  }));
  const sb = async (p) => hit(p.split('?')[1]);
  const sbWrite = async (p, method, body) => {
    if (method === 'POST') rows.push({ created_at: new Date().toISOString(), claimed_by: null, done_at: null, result: null, ...body });
    else hit(p.split('?')[1]).forEach((r) => Object.assign(r, body));
  };
  const fetchImpl = async (url, { method, body, headers }) => {
    if (url === 'https://api.openai.com/v1/images/edits') {
      side.paid.push({ headers, form: body });
      return side.openai(body);
    }
    const p = decodeURIComponent(url.split('/storage/v1/object/')[1]);
    if (p === 'list/image-edits') return Response.json(Object.entries(files).map(([name, f]) => ({ name, created_at: f.created_at })));
    if (method === 'DELETE') { for (const n of JSON.parse(body).prefixes) delete files[n]; return Response.json([]); }
    const name = p.replace('image-edits/', '');
    if (method === 'POST') { files[name] = { bytes: Buffer.from(body), created_at: new Date().toISOString() }; if (side.onAsk) side.onAsk(name); return Response.json({}); }
    return files[name] ? new Response(files[name].bytes) : new Response('', { status: 404 });
  };
  // OpenAI's API has no credits unless a test gives it an answer.
  const side = { rows, files, paid: [], openai: () => Response.json({ error: { type: 'insufficient_quota', code: 'credit_balance_exhausted' } }, { status: 429 }) };
  side.api = require('../routes/imageedit')({ SUPABASE_KEY: 'k', SUPABASE_URL: 'http://supa', gated: app, sb, sbWrite, fetchImpl, times, openaiKey: 'sk-test' });
  side.answer = (id, result) => {
    const row = rows.find((r) => r.id === id);
    Object.assign(row, { claimed_by: 'mac', done_at: new Date().toISOString(), result });
    side.api.imageEditDone(row);
  };
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  side.base = `http://127.0.0.1:${server.address().port}`;
  side.close = () => { for (const r of rows) side.api.imageEditDone({ ...r, done_at: 'x' }); server.closeAllConnections(); return new Promise((r) => server.close(r)); };
  return side;
}
module.exports = { fakeSide, sleep };
