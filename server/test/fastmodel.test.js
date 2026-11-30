'use strict';
// fastmodel.ask: on the subscription first; on the API key only when the subscription refuses for its limit.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ask } = require('../lib/fastmodel');

// A stand-in for `claude -p` that answers by which credential it was given.
function fakeClaude(onSubscription) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fastmodel-'));
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(bin, `#!/bin/sh
cat >/dev/null
if [ -n "$ANTHROPIC_API_KEY" ]; then
  [ -z "$CLAUDE_CODE_OAUTH_TOKEN" ] && echo '{"is_error":false,"result":"credits"}' && exit 0
  echo '{"is_error":true,"result":"both credentials"}'; exit 1
fi
${onSubscription}
`);
  fs.chmodSync(bin, 0o755);
  return bin;
}

const LIMITED = `cat <<'J'
{"is_error":true,"result":"You've hit your 5-hour limit · resets 6:20pm (UTC)"}
J
exit 1`;

test('answers on the subscription when it works, never touching the key', async () => {
  const bin = fakeClaude(`echo '{"is_error":false,"result":"subscription"}'`);
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'tok';
  assert.strictEqual(await ask('s', 'u', { bin, creditsKey: 'key' }), 'subscription');
});

test('a usage-limit refusal is retried on the API key alone', async () => {
  const bin = fakeClaude(LIMITED);
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'tok';
  assert.strictEqual(await ask('s', 'u', { bin, creditsKey: 'key' }), 'credits');
});

test('without a key the limit refusal is the error', async () => {
  const bin = fakeClaude(LIMITED);
  await assert.rejects(ask('s', 'u', { bin, creditsKey: '' }), /hit your 5-hour limit/);
});

test('any other failure is not retried on credits', async () => {
  const bin = fakeClaude(`echo '{"is_error":true,"result":"OAuth token expired"}'; exit 1`);
  await assert.rejects(ask('s', 'u', { bin, creditsKey: 'key' }), /sonnet failed \(exit 1\): OAuth token expired/);
});
