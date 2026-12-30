import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { OdooService } from '../src/server/odoo-service.js';
import type { ShopApi } from '../src/adapters/odoo.js';
import type { ShopProduct, WebLine } from '../src/shared/odoo.js';
import { mappedInventory, recordMappedSale } from './support/mapped-inventory.js';

async function sharedShop(t: TestContext, syncQuantity = true, packSize = 4) {
  const s = await mappedInventory(t, 'manual', {
    physical: 16,
    packSize: 2,
    tyreFloor: false,
    refreshWebsite: async (companyId) => {
      await shop.refreshForStock(companyId);
    },
  });
  const { companyId, id: itemId, name: itemName, unit } = s.item;
  const base = { host: 'example.odoo.com', companyId };
  const p: ShopProduct = {
    id: 11,
    name: 'A set of four',
    variant: 55,
    unit: 1,
    published: true,
    quantity: syncQuantity ? 0 : null,
    edited: 'v1',
    url: '',
    canPublish: true,
    reference: '',
  };
  const orders: WebLine[] = [];
  const key = 'dummy-credential-for-test';
  const wakes: string[] = [];
  const api: ShopApi = {
    catalog: async () => [{ ...p }],
    read: async () => ({ ...p }),
    orders: async () => structuredClone(orders),
    update: async (_id, quantity, visible) => {
      p.quantity = syncQuantity ? quantity : null;
      p.published = visible ?? p.published;
      p.edited += '.';
    },
  };
  const refresh = () => s.service.refreshInventory(companyId, s.account.id);
  await refresh();
  s.service.automation(companyId, true);
  await refresh();
  const shops = new Map<string, ShopApi>();
  const shop = new OdooService(
    s.f.store,
    () => s.service.snapshot(),
    { save: async () => {}, read: async () => key, clear: () => {} },
    () => false,
    (host) => shops.get(host) ?? api,
    (id) => {
      wakes.push(id);
      s.service.ordersPending(id);
    },
  );
  await shop.command('connect', { ...base, key, syncQuantity });
  const identity = () => ({
    ...base,
    id: p.id,
    edited: p.edited,
    itemId,
    itemName,
    unit,
    packSize,
  });
  await shop.command('link', identity());
  await shop.command('sync', base);
  const line = { id: 81, variant: p.variant, units: 1, version: '81-v1', order: 'SO-81' };
  const sync = () => shop.command('sync', base);
  const calculate = async () =>
    (await s.service.calculateAvailable(companyId, [s.listing.id])).proposals.find(
      (d) => d.listingId === s.listing.id,
    );
  const advertised = () => s.remote.locations[0].quantity;
  return {
    s,
    shop,
    shops,
    api,
    orders,
    p,
    base,
    identity,
    line,
    wakes,
    sync,
    refresh,
    calculate,
    advertised,
    itemId,
    companyId,
  };
}

test('Odoo uses the same saved Tally balance and current order totals as Flipkart offline', async (t) => {
  const h = await sharedShop(t, true, 1);
  h.s.setPhysical(24);
  recordMappedSale(h.s);
  await h.refresh();
  h.s.setTallyOutage('all');
  await h.refresh();
  const row = (await h.sync()).rows[0];
  assert.equal(row.balance, 22);
  assert.equal(h.p.quantity, 22);
  assert.equal(row.flipkart, 2);
  h.orders.push(h.line);
  assert.equal((await h.sync()).rows[0].balance, 21);
  assert.equal(h.p.quantity, 21);
  const item = h.s.service.snapshot().inventoryReservations![h.companyId].items[h.itemId];
  assert.equal(item.units, 3);
  assert.equal(item.website?.units, 1);
  assert.equal(h.s.f.store.readInventoryReservations()[h.companyId].items[h.itemId].units, 2);
  h.s.setTallyOutage(null);
  await h.refresh();
  assert.equal((await h.sync()).rows[0].balance, 21);
});

for (const mode of [true, false])
  test(
    'Odoo sales reduce Flipkart automatically across pack sizes and release once in mode ' + mode,
    async (t) => {
      const h = await sharedShop(t, mode);
      const { s, orders, line, companyId, itemId } = h;
      assert.equal(h.advertised(), 8);
      assert.equal((await h.calculate())?.quantity, 8);
      orders.push(line);
      const row = (await h.sync()).rows[0];
      assert.equal(row.available, 3);
      assert.deepEqual(h.wakes, [companyId]);
      assert.equal(s.service.snapshot().proposals[0]?.stale, true);
      assert.equal((await h.calculate())?.quantity, 6);
      await h.refresh();
      assert.equal(h.advertised(), 6);
      await h.sync();
      assert.deepEqual(h.wakes, [companyId]);
      recordMappedSale(s);
      const combined = await h.refresh();
      const balance = combined.inventoryReservations![companyId].items[itemId];
      assert.equal(balance.units, 6);
      assert.equal(balance.website?.units, 4);
      assert.equal(s.f.store.readInventoryReservations()[companyId].items[itemId].units, 2);
      assert.equal(h.advertised(), 5);
      const after = (await h.sync()).rows[0];
      assert.equal(after.balance, 10);
      assert.equal(after.available, 2);
      assert.equal((await h.calculate())?.quantity, 5);
      s.setPhysical(12);
      const billed = await h.refresh();
      const itemVersion = billed.items.find((i) => i.id === itemId)!.version;
      await h.shop.command('deducted', { ...h.identity(), version: line.version, itemVersion });
      await h.refresh();
      assert.equal(h.advertised(), 5);
      assert.equal((await h.sync()).rows[0].balance, 10);
      orders[0] = { ...line, version: '81-v2', units: 2 };
      await h.sync();
      await h.refresh();
      assert.equal(h.advertised(), 1);
      orders.length = 0;
      await h.sync();
      await h.refresh();
      assert.equal(h.advertised(), 5);
    },
  );

test('shared publication rechecks Odoo, retains paused orders and rejects stale or changed evidence', async (t) => {
  const h = await sharedShop(t);
  const { s, shop, orders, line, companyId, itemId } = h;
  await shop.command('toggle', { ...h.base, enabled: false });
  const fresh = () => s.f.service.availableStock(companyId, itemId);
  const checked = await fresh();
  assert.equal(checked.available, 16);
  orders.push(line);
  assert.equal((await fresh()).available, 12);
  assert.throws(checked.verify, /Odoo orders changed/);
  assert.equal(h.p.quantity, 4);
  await assert.rejects(shop.command('disconnect', h.base), /outstanding Odoo/);
  h.api.orders = async () => {
    throw new Error('offline');
  };
  await assert.rejects(fresh(), /Refresh Odoo orders/);
  assert.equal(s.f.store.websitePools().get(itemId)?.units, 4);
  assert.match(s.service.snapshot().inventoryReservations![companyId].issues[itemId], /Odoo/);
  h.api.orders = async () => structuredClone(orders);
  assert.equal((await fresh()).available, 12);
});

test('a website sale wakes running Flipkart sync without a Tally change, repeat writes or manual refresh', async (t) => {
  const h = await sharedShop(t);
  const { s, orders, line } = h;
  s.service.start();
  try {
    await s.service.idle();
    const start = s.f.writes.length;
    orders.push(line);
    await h.sync();
    await s.service.idle();
    assert.equal(h.advertised(), 6);
    await h.sync();
    await s.service.idle();
    orders.length = 0;
    await h.sync();
    await s.service.idle();
    assert.deepEqual(
      s.f.writes.slice(start).map((w) => w.quantity),
      [6, 8],
    );
    s.service.automation(h.companyId, false);
    orders.push(line);
    await h.sync();
    await s.service.idle();
    assert.equal(h.advertised(), 8);
    assert.equal((await h.calculate())?.quantity, 6);
  } finally {
    s.service.stop();
    await s.service.idle();
  }
});

test('Flipkart Publish rechecks a website sale after review and keeps the old quantity off the wire', async (t) => {
  const h = await sharedShop(t);
  const { s, orders, line } = h;
  s.service.automation(h.companyId, false);
  s.setPhysical(20);
  await h.refresh();
  assert.equal((await h.calculate())?.quantity, 10);
  const review = s.service.review(h.companyId, [s.listing.id]);
  const start = s.f.writes.length;
  orders.push({ ...line, units: 2 });
  const outcome = await s.service.publish(review.id);
  assert.equal(
    s.f.writes.slice(start).some((w) => w.quantity === 10),
    false,
  );
  assert.equal(outcome.rows[0].status, 'blocked');
  assert.equal((await h.calculate())?.quantity, 6);
});

test('pausing a Flipkart destination preserves the Odoo reservation and keeps the pickup untouched', async (t) => {
  const h = await sharedShop(t);
  const { s, companyId, itemId } = h;
  s.f.store.update((state) => {
    state.listings.find((l) => l.id === s.listing.id)!.paused = true;
    const item = state.items.find((i) => i.id === itemId)!;
    item.keepBackUnits = 2;
    item.version++;
  });
  await h.refresh();
  h.orders.push(h.line);
  await h.sync();
  await h.refresh();
  assert.equal(h.advertised(), 8);
  assert.deepEqual(h.wakes, []);
  assert.equal((await h.sync()).rows[0].balance, 10);
  const resume = await s.service.calculateAvailable(companyId, [s.listing.id], 'resume');
  assert.equal(resume.proposals[0].quantity, 5);
  assert.equal(h.advertised(), 8);
});

test('a Tally change during deduction confirmation keeps the website units reserved', async (t) => {
  const h = await sharedShop(t);
  h.orders.push(h.line);
  await h.sync();
  const item = () => h.s.service.snapshot().items.find((i) => i.id === h.itemId)!;
  const version = item().version;
  h.api.orders = async () => {
    h.s.f.store.update((state) => {
      state.items.find((i) => i.id === h.itemId)!.version++;
    });
    return h.orders;
  };
  await assert.rejects(
    h.shop.command('deducted', { ...h.identity(), version: h.line.version, itemVersion: version }),
    /Tally/,
  );
  assert.equal(h.s.f.store.websitePools().get(h.itemId)?.units, 4);
});

test('a Flipkart trial rechecks a new website sale before sending the reviewed quantity', async (t) => {
  const h = await sharedShop(t);
  const { s, companyId } = h;
  s.service.automation(companyId, false);
  s.setPhysical(20);
  await h.refresh();
  const review = await s.service.automationReviews.preview(companyId);
  assert.equal(review.rows[0].proposed, 10);
  const before = s.f.writes.length;
  h.orders.push(h.line);
  const result = await s.service.automationReviews.trial(companyId, review.id, s.listing.id);
  assert.equal(result.status, 'blocked');
  assert.equal(s.f.writes.length, before);
  assert.equal(h.advertised(), 8);
});
test('rejected deduction checks refresh revised commitments or invalidate stale evidence', async (t) => {
  const h = await sharedShop(t);
  h.orders.push(h.line);
  await h.sync();
  await h.shop.command('toggle', { ...h.base, enabled: false });
  const itemVersion = h.s.service.snapshot().items.find((i) => i.id === h.itemId)!.version;
  const confirm = () =>
    h.shop.command('deducted', { ...h.identity(), version: h.line.version, itemVersion });
  h.orders[0] = { ...h.line, units: 2, version: 'revised' };
  await assert.rejects(confirm, /Order changed/);
  assert.equal((await h.calculate())?.quantity, 4);
  h.api.orders = async () => {
    throw new Error('offline');
  };
  await assert.rejects(confirm, /offline/);
  const pool = h.s.f.store.websitePools().get(h.itemId)!;
  assert.equal(pool.checked, undefined);
  assert.equal(pool.units, 8);
});

test('a sale and a release on a healthy shop queue stock changes even while another shop is offline', async (t) => {
  const h = await sharedShop(t, false);
  const other = { ...h.base, host: 'second.odoo.com' };
  const orders: WebLine[] = [];
  h.shops.set(other.host, { ...h.api, orders: async () => structuredClone(orders) });
  await h.shop.command('connect', {
    ...other,
    key: 'dummy-credential-for-test',
    syncQuantity: false,
  });
  await h.shop.command('link', { ...h.identity(), ...other });
  const read = h.api.orders;
  for (const sale of [true, false]) {
    await h.calculate();
    h.api.orders = async () => {
      throw Error('offline');
    };
    await assert.rejects(h.shop.command('preview', h.base), /offline/);
    if (sale) orders.push(h.line);
    else orders.length = 0;
    await h.shop.command('preview', other);
    assert.equal(h.s.service.snapshot().proposals[0]?.stale, true);
    assert.equal(h.s.f.store.websitePools().get(h.itemId)?.checked, undefined);
    const listing = h.s.f.store.read().listings.find((l) => l.id === h.s.listing.id)!;
    assert.ok(listing.orderSyncPending);
    assert.equal(listing.syncPendingItemVersion != null, !sale);
    assert.equal(h.advertised(), sale ? 8 : 6);
    h.api.orders = read;
    await h.refresh();
    assert.equal(h.advertised(), sale ? 6 : 8);
  }
});
