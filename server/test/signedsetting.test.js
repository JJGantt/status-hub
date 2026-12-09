'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSignedSettings } = require('../lib/signedsetting');

function store() {
  const rows = new Map();
  return {
    rows,
    sb: async (q) => { const keys = /key=in\.\(([^)]*)\)/.exec(q)[1].split(','); return keys.filter((k) => rows.has(k)).map((k) => ({ key: k, value: rows.get(k) })); },
    putSetting: async (k, v) => { rows.set(k, v); },
  };
}

test('a value the hub wrote reads back; one anyone else wrote, or none, reads as null and is reported once', async () => {
  const s = store();
  const reports = [];
  const set = createSignedSettings({ signingKey: 'k', sb: s.sb, putSetting: s.putSetting, report: (m) => reports.push(m) });
  assert.equal(await set.read('door_unlock_modes'), null);
  await set.write('door_unlock_modes', '{"wifi":true}');
  assert.equal(await set.read('door_unlock_modes'), '{"wifi":true}');
  s.rows.set('door_unlock_modes', '{"wifi":true,"bluetooth":true}');
  assert.equal(await set.read('door_unlock_modes'), null);
  assert.equal(await set.read('door_unlock_modes'), null);
  assert.equal(reports.length, 1);
});

test('a MAC made under another key, or for another setting, does not pass', async () => {
  const s = store();
  const other = createSignedSettings({ signingKey: 'other', sb: s.sb, putSetting: s.putSetting, report: () => {} });
  await other.write('door_unlock_modes', '{"wifi":true}');
  const set = createSignedSettings({ signingKey: 'k', sb: s.sb, putSetting: s.putSetting, report: () => {} });
  assert.equal(await set.read('door_unlock_modes'), null);
  await set.write('presence_devices', '{"aa":"phone"}');
  s.rows.set('door_unlock_modes', '{"aa":"phone"}');
  s.rows.set('door_unlock_modes_mac', s.rows.get('presence_devices_mac'));
  assert.equal(await set.read('door_unlock_modes'), null);
});
