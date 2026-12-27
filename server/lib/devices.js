'use strict';
// The iOS devices pushes go to (`device_tokens`), and the one place a push is sent to one of them, so a
// token Apple says is gone is dropped whichever push found out.

function createDevices({ apns, sb, sbWrite }) {
  const list = () => sb('device_tokens?platform=eq.ios&select=token,environment');

  // 410 is Apple's answer for an app removed from that device: the token never works again. BadDeviceToken
  // says the token is not one its gateway knows, which a wrong gateway in our own configuration would say
  // of every token at once, so it drops one only when another device was reached by the same push.
  // `last_seen` keeps a token the app registered again while the push was in flight.
  const reason = (r) => { try { return JSON.parse(r.detail).reason || ''; } catch { return ''; } };
  async function forget({ token }, r, before) {
    try {
      await sbWrite(`device_tokens?token=eq.${token}&last_seen=lt.${encodeURIComponent(before)}`, 'DELETE');
      console.warn(`[push] device ${token.slice(0, 8)} dropped: APNs answered ${r.status} ${reason(r)}`);
    } catch (e) { console.error(`[push] device ${token.slice(0, 8)} could not be dropped:`, e); }
  }

  // One push to each of `devices`. Resolves to [{ token, ok, gone, line }] in the same order; `gone` is a device
  // that no longer counts, `line` what the ledger keeps.
  async function sendTo(devices, message) {
    const before = new Date().toISOString();
    const out = [];
    for (const d of devices) out.push({ d, r: await apns.send(d.token, { ...message, environment: d.environment }) });
    const reached = out.some(({ r }) => r.ok);
    return Promise.all(out.map(async ({ d, r }) => {
      const gone = r.status === 410 || (reached && r.status === 400 && reason(r) === 'BadDeviceToken');
      if (gone) await forget(d, r, before);
      return { token: d.token, ok: r.ok, gone,
        line: `${d.token.slice(0, 8)}=${r.status}${r.ok ? '' : '(' + String(r.detail || '').slice(0, 60) + ')'}` };
    }));
  }

  return { list, sendTo };
}

module.exports = { createDevices };
