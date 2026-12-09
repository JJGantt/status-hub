// public/voicesend.js: how long a voice clip's upload may take before the outbox keeps it to resend.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

// public/ is browser ESM inside a CommonJS package, so the file is loaded as a module from its own source.
const load = () => import('data:text/javascript,' + encodeURIComponent(fs.readFileSync(path.join(__dirname, '../public/voicesend.js'), 'utf8')));

test('a short command is given up on in well under a minute', async () => {
  const { voiceSendMs } = await load();
  // The 16 s, 92 KB command whose hung uploads held it, and the one after it, for four minutes.
  const ms = voiceSendMs(91904, 16.3);
  assert.ok(ms >= 20000 && ms <= 40000, String(ms));
});

test('a long dictation gets room to upload on a slow link and be transcribed', async () => {
  const { voiceSendMs } = await load();
  // A 10.8 min, 2.7 MB card dictation: at 64 kbps the upload alone is ~340 s.
  assert.ok(voiceSendMs(2.7e6, 648) > 2.7e6 / 8 + 648 * 100 - 1);
});

test('a clip with no size or length known still gets the floor', async () => {
  const { voiceSendMs, VOICE_SEND_FLOOR_MS } = await load();
  assert.strictEqual(voiceSendMs(0, 0), VOICE_SEND_FLOOR_MS);
  assert.strictEqual(voiceSendMs(undefined, NaN), VOICE_SEND_FLOOR_MS);
});

test('the bound grows with the clip', async () => {
  const { voiceSendMs } = await load();
  assert.ok(voiceSendMs(200000, 30) > voiceSendMs(100000, 30));
  assert.ok(voiceSendMs(100000, 60) > voiceSendMs(100000, 30));
});
