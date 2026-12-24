const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const load = () => import('data:text/javascript,' + encodeURIComponent(fs.readFileSync(path.join(__dirname, '../public/handofflink.js'), 'utf8')));

test('a handoff link in a reply opens in the hub; every other link is left alone', async () => {
  const { handoffLink } = await load();
  const hub = 'https://hub.example', id = '7fff1d15-8f6b-4040-87b9-1be608eb53cd';
  assert.equal(handoffLink(`${hub}/handoff/${id}`, hub), id);
  assert.equal(handoffLink(`/handoff/${id}`, hub), id);
  assert.equal(handoffLink(`https://elsewhere.example/handoff/${id}`, hub), null);
  assert.equal(handoffLink(`${hub}/report/${id}`, hub), null);
  assert.equal(handoffLink(`${hub}/handoff/not-an-id`, hub), null);
  assert.equal(handoffLink('http://', hub), null);
});
