'use strict';
// A short question to a Claude model, on the Claude SUBSCRIPTION: `claude -p` with no tools, no MCP
// servers and no settings, authorised by CLAUDE_CODE_OAUTH_TOKEN (a Fly secret on this app, the same token
// the Fly voice worker holds). ANTHROPIC_API_KEY is removed from its environment, because the CLI prefers a
// key over the subscription and would bill the API without saying so. One call is about 250 MB resident
// while it runs, which is what the hub's 1 GB machine is sized for.
//
// When the subscription refuses a call for its usage limit, the same call is made once more on the API key
// (ANTHROPIC_API_KEY, a Fly secret holding the same key as the voice worker's), the fallback every voice
// turn takes in that window; without it every end check fails until the limit resets.
const { spawn } = require('child_process');

const TIMEOUT_MS = 30000;
const LIMIT = /hit your .{0,30}limit/i;

function once(system, user, { model, bin, timeoutMs, key }) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.ANTHROPIC_API_KEY;
    if (key) { env.ANTHROPIC_API_KEY = key; delete env.CLAUDE_CODE_OAUTH_TOKEN; }
    const p = spawn(bin, ['-p', '--model', model, '--system-prompt', system, '--tools', '', '--strict-mcp-config',
      '--setting-sources', '', '--output-format', 'json'], { env, cwd: require('os').tmpdir() });
    let out = '', err = '';
    const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`${model} gave no answer in ${timeoutMs}ms`)); }, timeoutMs);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      let body = null;
      try { body = JSON.parse(out); } catch { /* reported below with what it printed */ }
      if (code !== 0 || !body || body.is_error) {
        // `claude -p` prints its own failure (a usage limit, an expired login) on stdout.
        return reject(new Error(`${model}${key ? ' on API credits' : ''} failed (exit ${code}): ${(body && body.result) || (err + ' ' + out).trim().slice(0, 300)}`));
      }
      resolve(String(body.result || ''));
    });
    p.stdin.end(user);
  });
}

async function ask(system, user, { model = 'sonnet', bin = process.env.CLAUDE_BIN || 'claude', timeoutMs = TIMEOUT_MS,
  creditsKey = process.env.ANTHROPIC_API_KEY } = {}) {
  try {
    return await once(system, user, { model, bin, timeoutMs });
  } catch (e) {
    if (!creditsKey || !LIMIT.test(e.message)) throw e;
    return once(system, user, { model, bin, timeoutMs, key: creditsKey });
  }
}

module.exports = { ask };
