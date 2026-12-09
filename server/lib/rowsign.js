'use strict';
// Hub-signed command rows (docs/HUB-INTERNALS.md § Signed command rows). Anything holding the Supabase
// service key can insert a row into a command table, so a consumer that acts on a row the hub alone
// writes (the door's Bluetooth commander for door_commands) refuses one the hub did not sign.
//
// The key is Ed25519, its 32-byte seed the base64url HUB_SIGNING_KEY (a Fly secret on this app only).
// The public key is compiled into each consumer; rotating HUB_SIGNING_KEY means updating it there too.
//
// A token is `<table>.v1.<field>....<epoch ms>.<nonce>.<signature>`, the signature over everything
// before it. The consumer checks the fields against the row and the time against its own clock, and the
// table holds tokens unique, so a captured token cannot be replayed into a second row.
const crypto = require('crypto');

const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');

function createRowSigner(signingKey) {
  const seed = Buffer.from(String(signingKey || ''), 'base64url');
  if (seed.length !== 32) throw new Error('HUB_SIGNING_KEY must be 32 bytes, base64url');
  const priv = crypto.createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: 'der', type: 'pkcs8' });
  const publicKey = crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(12).toString('base64url');

  function token(table, fields, now = Date.now()) {
    for (const f of [table, ...fields]) {
      if (!/^[A-Za-z0-9_:-]+$/.test(String(f))) throw new Error(`unsignable field ${JSON.stringify(f)}`);
    }
    const body = [table, 'v1', ...fields, String(now), crypto.randomBytes(12).toString('base64url')].join('.');
    return `${body}.${crypto.sign(null, Buffer.from(body), priv).toString('base64url')}`;
  }

  return { token, publicKey };
}

// The consumer's check, here so the hub's tests prove a token it makes is one a consumer accepts. The
// Python consumer carries the same rules (data-layer door/hubsig.py).
function verifyRowToken(publicKey, tok, table, fields, { now = Date.now(), maxAgeMs = 60e3 } = {}) {
  const parts = String(tok || '').split('.');
  if (parts.length !== fields.length + 5) return false;
  const sig = parts.pop();
  const body = parts.join('.');
  if (parts[0] !== table || parts[1] !== 'v1') return false;
  if (fields.some((f, i) => parts[2 + i] !== String(f))) return false;
  const at = Number(parts[2 + fields.length]);
  if (!Number.isFinite(at) || Math.abs(now - at) > maxAgeMs) return false;
  try {
    const key = crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(publicKey, 'base64url')]), format: 'der', type: 'spki' });
    return crypto.verify(null, Buffer.from(body), key, Buffer.from(sig, 'base64url'));
  } catch {
    return false;
  }
}

// The payload of a desk command, as its token carries it: sha256 of canonical JSON (keys sorted at every
// level, since Postgres stores jsonb in its own key order). Must match voice-pipeline
// orchestrator/src/desksign.js, which verifies desk commands; the test pins a vector.
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonical(x))).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}
const payloadDigest = (payload) =>
  crypto.createHash('sha256').update(canonical(payload === undefined ? null : payload)).digest('base64url');

/** A desk_commands row with the hub's token on it. */
const signDeskCommand = (signer, row) => ({ ...row, token: signer.token('desk_commands', [row.id, row.kind, payloadDigest(row.payload)]) });

// A voice request's token covers the fields the voice worker acts on, in canonical JSON: absent is null,
// `always_on` a boolean, `attachments` a list (null and empty alike). Must match voice-pipeline
// shared/voicesign.py, which verifies them; the tests pin the same vector there.
const VOICE_COVERED = ['transcript', 'alt_transcript', 'source', 'always_on', 'about_id', 'attachments', 'route'];
function voiceCovered(row) {
  const out = {};
  for (const k of VOICE_COVERED) out[k] = row[k] ?? null;
  out.always_on = !!out.always_on;
  if (out.attachments == null) out.attachments = [];
  return out;
}
const voiceDigest = (row) => crypto.createHash('sha256').update(canonical(voiceCovered(row))).digest('base64url');

/** A voice_requests row with every covered field written out and the hub's token on it: what every insert sends. */
function signVoiceRequest(signer, row) {
  const full = { ...row, ...voiceCovered(row) };
  if (!(Array.isArray(row.attachments) && row.attachments.length)) delete full.attachments;
  return { ...full, token: signer.token('voice_requests', [full.id, voiceDigest(full)]) };
}

module.exports = { createRowSigner, verifyRowToken, payloadDigest, signDeskCommand, voiceDigest, signVoiceRequest };
