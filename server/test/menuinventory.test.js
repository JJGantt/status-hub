'use strict';
// The Menu app's inventory writes (routes/public.js, /api/cg/restock, /areas, /bottles): what each accepts,
// what it leaves in the tables, and what it refuses. Who may call them is routes.test.js.
const { test, describe, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./harness');

let supa, hub;
before(async () => { supa = await h.fakeSupabase(); hub = await h.startHub(supa); });
after(async () => { await hub.stop(); supa.close(); });
beforeEach(() => {
  supa.failWrites = false;
  supa.tables.restock_items = [{ product_id: 'gin', product_kind: 'liquor', quantity: 2, added_at: '1' },
                               { product_id: 'limes', product_kind: 'misc', quantity: 1, name: 'Limes', added_at: '2' }];
  supa.tables.bottle_areas = [{ name: 'Left Cooler' }, { name: 'Back Bar' }];
  supa.tables.bottles = [{ id: 'gin', name: 'Gin', kind: 'liquor', readonly: false, deleted: false, primary_area: 'Back Bar' },
                         { id: 'house', name: 'House', kind: 'wine', readonly: true, deleted: false }];
});

const post = async (p, body, headers = { 'X-Owner-Key': h.OWNER_KEY }) => {
  const r = await hub.req(`/api/cg/${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
};
const restock = () => Object.fromEntries(supa.tables.restock_items.map((r) => [r.product_id, r.quantity]));
const bottle = (id) => supa.tables.bottles.find((b) => b.id === id);
const areas = () => supa.tables.bottle_areas.map((a) => a.name);

describe('restock list', () => {
  test('sets totals, adds new items, takes 0 off, and answers with the list as saved', async () => {
    const r = await post('restock', { items: [{ product_id: 'gin', product_kind: 'liquor', quantity: 5 },
      { product_id: 'limes', quantity: 0 }, { product_id: 'lemons', product_kind: 'misc', quantity: 3, name: 'Lemons' }] });
    assert.equal(r.status, 200);
    assert.deepEqual(restock(), { gin: 5, lemons: 3 });
    assert.deepEqual(r.json.items.map((i) => i.product_id).sort(), ['gin', 'lemons']);
  });
  test('an item named twice in one call keeps its last total', async () => {
    await post('restock', { items: [{ product_id: 'soda', product_kind: 'soda', quantity: 2 }, { product_id: 'soda', product_kind: 'soda', quantity: 7 }] });
    assert.equal(restock().soda, 7);
    assert.equal(supa.tables.restock_items.filter((i) => i.product_id === 'soda').length, 1);
  });
  test('clear empties it, and only when asked in so many words', async () => {
    assert.equal((await post('restock', {})).status, 400);
    assert.equal((await post('restock', { clear: 'yes' })).status, 400);
    assert.equal(supa.tables.restock_items.length, 2);
    assert.deepEqual((await post('restock', { clear: true })).json, { items: [] });
  });
  test('one bad item refuses the whole call', async () => {
    for (const bad of [{ product_id: 'x', quantity: -1 }, { product_id: 'x', quantity: 1.5 }, { product_id: 'x' }, { quantity: 1 },
                       { product_id: 'x', quantity: 1, product_kind: 'car' }, null]) {
      assert.equal((await post('restock', { items: [{ product_id: 'gin', quantity: 9 }, bad] })).status, 400, JSON.stringify(bad));
    }
    assert.equal(restock().gin, 2);
  });
  test('a write Supabase refuses is a 502, not a success', async () => {
    supa.failWrites = true;
    assert.equal((await post('restock', { clear: true })).status, 502);
  });
});

describe('areas', () => {
  test('add, and adding one already there changes nothing', async () => {
    await post('areas', { action: 'add', name: 'Bar Top' });
    const r = await post('areas', { action: 'add', name: 'Bar Top' });
    assert.equal(r.status, 200);
    assert.deepEqual(areas(), ['Left Cooler', 'Back Bar', 'Bar Top']);
  });
  test('rename one whose name has a space', async () => {
    await post('areas', { action: 'rename', name: 'Left Cooler', new_name: 'Right Cooler' });
    assert.deepEqual(areas(), ['Right Cooler', 'Back Bar']);
  });
  test('remove an empty one; one still holding bottles stays', async () => {
    assert.equal((await post('areas', { action: 'remove', name: 'Left Cooler' })).status, 200);
    assert.equal((await post('areas', { action: 'remove', name: 'Back Bar' })).status, 409);
    assert.deepEqual(areas(), ['Back Bar']);
  });
  test('an unknown area, a taken name and a bad action are refused', async () => {
    assert.equal((await post('areas', { action: 'remove', name: 'Attic' })).status, 404);
    assert.equal((await post('areas', { action: 'rename', name: 'Left Cooler', new_name: 'Back Bar' })).status, 409);
    assert.equal((await post('areas', { action: 'rename', name: 'Left Cooler' })).status, 400);
    assert.equal((await post('areas', { action: 'drop', name: 'Left Cooler' })).status, 400);
    assert.deepEqual(areas(), ['Left Cooler', 'Back Bar']);
  });
});

describe('bottles', () => {
  test('add one', async () => {
    assert.equal((await post('bottles', { id: 'rum', name: 'Rum', kind: 'liquor', primary_area: 'Back Bar', primary_row: 1 })).status, 200);
    assert.equal(bottle('rum').primary_row, 1);
  });
  test('move and edit one', async () => {
    assert.equal((await post('bottles/update', { id: 'gin', primary_area: 'Left Cooler', primary_column: 3, varietal: 'London Dry' })).status, 200);
    assert.deepEqual([bottle('gin').primary_area, bottle('gin').primary_column, bottle('gin').varietal], ['Left Cooler', 3, 'London Dry']);
  });
  test('soft-delete one, never a readonly one', async () => {
    assert.equal((await post('bottles/update', { id: 'gin', deleted: true })).status, 200);
    assert.equal(bottle('gin').deleted, true);
    assert.equal((await post('bottles/update', { id: 'house', deleted: true })).status, 409);
    assert.equal(bottle('house').deleted, false);
  });
  test('an id not in the catalog is 404', async () =>
    assert.equal((await post('bottles/update', { id: 'nope', varietal: 'x' })).status, 404));
  test('an area that does not exist is refused by name', async () => {
    const r = await post('bottles/update', { id: 'gin', backup_area: 'Attic' });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /Attic/);
  });
  test('a field the app does not edit is refused, on both routes', async () => {
    for (const extra of [{ readonly: false }, { price: 1 }, { unverified: false }, { deleted: false }]) {
      assert.equal((await post('bottles/update', { id: 'house', ...extra })).status, 400, JSON.stringify(extra));
      assert.equal((await post('bottles', { id: 'house', name: 'House', kind: 'wine', ...extra })).status, 400, JSON.stringify(extra));
    }
    assert.equal(bottle('house').readonly, true);
  });
});
