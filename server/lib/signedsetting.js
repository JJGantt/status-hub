'use strict';
// app_settings rows that decide whether the front door may open (docs/HUB-INTERNALS.md § Signed command
// rows). The Supabase service key can rewrite any app_settings row, so a setting that turns an unlock on
// is trusted only with a MAC the hub wrote beside it (`<key>_mac`), keyed from HUB_SIGNING_KEY, which only
// this app holds. A value without a valid MAC reads as not set, and is reported once.
//
//   read(key)  -> the value string, or null when absent or not written by the hub
//   write(key, value)  writes the value and its MAC
const crypto = require('crypto');

function createSignedSettings({ signingKey, sb, putSetting, report }) {
  if (!signingKey) throw new Error('signed settings need HUB_SIGNING_KEY');
  const key = crypto.createHmac('sha256', String(signingKey)).update('status-hub settings mac').digest();
  const mac = (k, v) => crypto.createHmac('sha256', key).update(`${k}\n${v}`).digest('base64url');
  const reported = new Set();

  async function read(k) {
    const rows = await sb(`app_settings?select=key,value&key=in.(${k},${k}_mac)`);
    const value = (rows.find((r) => r.key === k) || {}).value;
    if (value == null) return null;
    const got = String((rows.find((r) => r.key === `${k}_mac`) || {}).value || '');
    const want = mac(k, value);
    if (got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) return value;
    if (!reported.has(`${k}\n${value}`)) {
      reported.add(`${k}\n${value}`);
      report(`app_settings.${k} was not written by the hub (no valid ${k}_mac); ignoring it`);
    }
    return null;
  }

  // The MAC first: between the two writes the old value is still the one read, and it fails its check
  // (reads as not set) rather than passing with a MAC meant for the new value.
  async function write(k, value) {
    await putSetting(`${k}_mac`, mac(k, value));
    await putSetting(k, value);
  }

  return { read, write };
}

module.exports = { createSignedSettings };
