import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkHost, OdooClient, type ShopApi } from '../src/adapters/odoo.js';
import { OdooService } from '../src/server/odoo-service.js';
import { InputError } from '../src/server/validation.js';
import { reservationInputsChanged } from '../src/shared/contracts.js';
import { displayWebsiteReservations } from '../src/server/website-reservations.js';
import { planRow } from '../src/server/odoo-policy.js';
import { ShopKey } from '../src/server/odoo-key.js';
import { HostedCredentialProtector } from '../src/hosted/access.js';
import { writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Store } from '../src/server/store.js';
import { initialState } from '../src/server/seed.js';
import type {
  ShopProduct,
  WebLine,
  WebsiteBillChoice,
  WebsiteOrderMatching,
} from '../src/shared/odoo.js';
import type { TallySalesBill } from '../src/adapters/tally.js';
import type { WebsiteTally } from '../src/server/odoo-order-matching.js';
import { saleDay } from '../src/domain/sale-day.js';

function harness(
  t: TestContext,
  syncQuantity = true,
  billing?: {
    tally: WebsiteTally;
    refreshStock: (companyId: string) => Promise<boolean>;
  },
) {
  const dir = mkdtempSync(join(tmpdir(), 'stockbridge-shop-'));
  const store = new Store(join(dir, 'live.sqlite'), 'live');
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const state = initialState('demo', '');
  state.mode = 'live';
  state.connection.tally = 'online';
  const [item] = state.items;
  const listings = state.listings;
  state.listings = [];
  const p: ShopProduct = {
    id: 115,
    name: 'Example tyre',
    reference: '105039',
    unit: 1,
    variant: 161,
    quantity: syncQuantity ? 0 : null,
    canPublish: true,
    published: true,
    edited: 'v1',
    url: '',
  };
  const pair = { ...p, name: 'Pair listing', variant: 162, id: 116 };
  const writes: number[] = [];
  const orders: WebLine[] = [];
  const flags = { blocked: false, timeout: false, concurrent: false };
  const api: ShopApi = {
    catalog: async () => [{ ...p }, { ...pair }],
    orders: async () => structuredClone(orders),
    read: async (id) => {
      if (id === 116) return { ...pair };
      if (flags.concurrent) p.edited = 'manual';
      return { ...p };
    },
    update: async (id, qty, publish) => {
      if (id === 116) {
        pair.quantity = syncQuantity ? qty : null;
        pair.published = publish ?? pair.published;
        pair.edited += '.';
        return;
      }
      assert.equal(id, p.id);
      writes.push(qty);
      if (syncQuantity) p.quantity = qty;
      p.published = publish ?? p.published;
      p.edited = 'updated-' + writes.length;
      if (flags.timeout) throw new Error('interrupted');
    },
  };
  const key = 'dummy-credential-for-test';
  const apis = new Map<string, ShopApi>();
  const service = () =>
    new OdooService(
      store,
      () => state,
      { save: async () => {}, read: async () => key, clear: () => {} },
      () => flags.blocked,
      (_h, _k, q) => {
        assert.equal(q, syncQuantity);
        return apis.get(_h) ?? api;
      },
      undefined,
      billing?.tally,
      billing?.refreshStock,
    );
  const shop = service();
  const base = { companyId: item.companyId, host: 'example.odoo.com' };
  const connect = () => shop.command('connect', { ...base, key, syncQuantity });
  const identity = () => ({
    ...base,
    id: p.id,
    edited: p.edited,
    itemId: item.id,
    itemName: item.name,
    unit: item.unit,
  });
  const link = () => shop.command('link', identity());
  const linkAndSync = async () => {
    await link();
    return sync();
  };
  const sync = () => shop.command('sync', base);
  return {
    state,
    item,
    p,
    pair,
    store,
    shop,
    service,
    identity,
    base,
    link,
    linkAndSync,
    sync,
    connect,
    writes,
    orders,
    flags,
    listings,
    api,
    apis,
    key,
  };
}
test('Odoo bill matching verifies the voucher and refreshed stock before releasing and restoring reservations', async (t) => {
  const day = saleDay(new Date().toISOString());
  const ledger = { externalId: 'web-ledger', name: 'Website sales' };
  const bills: TallySalesBill[] = [];
  let freshStock = false;
  const h = harness(t, true, {
    tally: () => ({
      listLedgers: async () => [ledger],
      readSalesBills: async (_source, ledgerId) => {
        assert.equal(ledgerId, ledger.externalId);
        return structuredClone(bills);
      },
    }),
    refreshStock: async () => freshStock,
  });
  await h.connect();
  await h.linkAndSync();
  h.orders.push({
    id: 1,
    order: 'SO43',
    units: 2,
    variant: h.p.variant,
    version: 'sale-1',
  });
  await h.shop.orderMatching('refresh-orders', h.base);
  await h.shop.orderMatching('save-bill-rule', {
    ...h.base,
    ledgerId: ledger.externalId,
    field: 'reference',
  });
  const query = { ...h.base, orderKey: 'SO43', fromDay: day, toDay: day };
  const bill: TallySalesBill = {
    externalId: 'tally-bill-43',
    number: 'B-43',
    date: day,
    reference: 'SO43',
    narration: '',
    lines: [{ itemExternalId: h.item.externalId, unit: h.item.unit, quantity: 1 }],
  };
  bills.push(bill);
  const find = async () =>
    ((await h.shop.orderMatching('find-bill', query)) as WebsiteBillChoice[])[0];
  assert.match((await find()).issue ?? '', /quantities differ/);
  bill.lines[0].quantity = 2;
  const choice = await find();
  assert.ok(choice.review);
  const confirm = { ...query, billId: choice.id, review: choice.review };
  await assert.rejects(h.shop.orderMatching('confirm-bill', confirm), /reservation was kept/);
  freshStock = true;
  h.orders[0].version = 'sale-2';
  h.orders[0].orderId = 43;
  await assert.rejects(h.shop.orderMatching('confirm-bill', confirm), /order or bill changed/);
  assert.equal(h.store.websitePools().get(h.item.id)?.units, 2);
  const current = await find();
  const reviewed = { ...confirm, review: current.review };
  const catalogue = h.api.catalog;
  const newProduct = { ...h.p, id: 999, variant: 999 };
  let added = true;
  h.api.catalog = async () => [...(await catalogue()), ...(added ? [newProduct] : [])];
  h.api.orders = async (products) =>
    structuredClone(h.orders.filter((line) => products.some((p) => p.variant === line.variant)));
  h.orders.push({ ...h.orders[0], id: 2, variant: 999, version: 'extra' });
  await assert.rejects(h.shop.orderMatching('confirm-bill', reviewed), /every listing mapping/);
  assert.equal(h.store.websitePools().get(h.item.id)?.units, 2);
  assert.equal(h.store.marketplaceBillClaimed(h.item.companyId, bill.externalId), false);
  added = false;
  await h.shop.orderMatching('confirm-bill', reviewed);
  assert.equal(h.store.websitePools().get(h.item.id)?.units, 0);
  assert.ok(h.store.marketplaceBillClaimed(h.item.companyId, bill.externalId));
  const reloaded = h.service();
  const orders = (await reloaded.orderMatching('orders', h.base)) as WebsiteOrderMatching;
  assert.equal(orders.orders[0].bill?.number, bill.number);
  added = true;
  await assert.rejects(
    reloaded.orderMatching('unlink-bill', { ...confirm, orderKey: '43' }),
    /order changed/,
  );
  const revised = (await reloaded.orderMatching('orders', h.base)) as WebsiteOrderMatching;
  assert.equal(revised.orders[0].bill, undefined);
  assert.equal(revised.orders[0].lines.length, 2);
  h.orders[1].units = 0;
  const reduced = (await reloaded.orderMatching('refresh-orders', h.base)) as WebsiteOrderMatching;
  assert.equal(reduced.orders[0].lines.length, 1);
  assert.equal(reduced.orders[0].bill?.number, bill.number);
  await reloaded.orderMatching('unlink-bill', { ...confirm, orderKey: '43' });
  assert.equal(h.store.websitePools().get(h.item.id)?.units, 2);
  assert.equal(h.store.marketplaceBillClaimed(h.item.companyId, bill.externalId), false);

  await reloaded.orderMatching('confirm-bill', reviewed);
  h.orders[0].units = 0;
  const cancelled = (await reloaded.orderMatching(
    'refresh-orders',
    h.base,
  )) as WebsiteOrderMatching;
  assert.equal(cancelled.orders[0].bill, undefined);
  assert.equal(cancelled.orders[0].previousBill?.number, bill.number);
  assert.equal(h.store.marketplaceBillClaimed(h.item.companyId, bill.externalId), true);
});

test('checking a saved Odoo key leaves the catalogue, orders and stock untouched', async (t) => {
  const h = harness(t);
  const before = await h.connect();
  h.p.name = 'Edited on the website';
  h.api.orders = async () => assert.fail('Connection check must not read orders');
  const checked = await h.shop.command('check', h.base);
  assert.deepEqual(checked.rows, before.rows);
  assert.equal(checked.checked, before.checked);
  assert.equal(checked.catalogueCheckedAt, before.catalogueCheckedAt);
  assert.ok(h.store.shopSummaries()[0].connectionCheckedAt);
  h.api.catalog = async () => {
    throw new Error('Access refused');
  };
  await assert.rejects(h.shop.command('check', h.base), /Access refused/);
  assert.equal(h.store.shopSummaries()[0].connectionCheckFailed, true);
  assert.equal((await h.shop.command('status', h.base)).checked, before.checked);
  assert.deepEqual(h.writes, []);
});

test('connection, preview and unverified default zero never publish or alter stock', async (t) => {
  const h = harness(t);
  await h.connect();
  await h.shop.command('preview', h.base);
  await h.sync();
  assert.deepEqual(h.writes, []);
  assert.ok(!h.store.readOdoo()?.includes(h.key));
  await assert.rejects(h.shop.command('link', { ...h.identity(), itemName: 'changed' }), /Verify/);
  await assert.rejects(
    h.shop.command('link', { ...h.identity(), companyId: 'elsewhere' }),
    /company/,
  );
  h.flags.blocked = true;
  await assert.rejects(h.link(), /disabled/);
});
for (const quantity of [true, false]) {
  test(
    'verified link syncs, hides and restores after restart, quantity mode ' + quantity,
    async (t) => {
      const h = harness(t, quantity);
      await h.connect();
      h.item.keepBackUnits = 1;
      const first = await h.linkAndSync();
      assert.equal(first.rows[0].available, 3);
      assert.equal(h.p.quantity, quantity ? 3 : null);
      await h.sync();
      assert.equal(h.writes.length, quantity ? 1 : 0);
      h.item.physical = 1;
      const hidden = await h.sync();
      assert.equal(h.p.published, false);
      assert.ok(hidden.rows[0].link?.hidden);
      h.item.physical = 4;
      const result = await h.service().command('sync', h.base);
      assert.equal(result.syncQuantity, quantity);
      assert.equal(h.p.published, true);
      assert.equal(h.p.quantity, quantity ? 3 : null);
      assert.deepEqual(h.writes, quantity ? [3, 0, 3] : [0, 3]);
    },
  );
  test('JSON-2 adapter limits fields and writes to the selected mode ' + quantity, async () => {
    const bodies: { domain?: unknown[]; fields?: string[]; vals?: object }[] = [];
    const transport: typeof fetch = async (url, init) => {
      assert.equal(init?.redirect, 'error');
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json(
        String(url).endsWith('/write')
          ? true
          : String(url).includes('public.category')
            ? [{ id: 1 }]
            : [
                {
                  id: 1,
                  active: true,
                  sale_ok: true,
                  product_variant_ids: [11],
                  is_published: true,
                  can_publish: true,
                  uom_id: [1, 'Units'],
                  write_date: 'now',
                  ...(quantity ? { x_available_qty: 4 } : {}),
                },
              ],
      );
    };
    const api = new OdooClient('https://example.odoo.com/', 'sample', transport, quantity);
    const [p] = await api.catalog();
    assert.equal(p.quantity, quantity ? 4 : null);
    assert.deepEqual(bodies[0].domain?.[0], ['public_categ_ids', '!=', false]);
    assert.equal(bodies[0].fields?.includes('x_available_qty'), quantity);
    await api.update(1, 0, false);
    assert.deepEqual(
      bodies[1].vals,
      quantity ? { x_available_qty: 0, is_published: false } : { is_published: false },
    );
    if (!quantity) await assert.rejects(api.update(1, 4), /publication/);
  });
}
test('stale stock suppresses the managed count without hiding, manual overrides pause', async (t) => {
  const h = harness(t);
  await h.connect();
  await h.linkAndSync();
  h.item.observedAt = '2020-01-01T00:00:00Z';
  h.item.physical = 0;
  await h.sync();
  assert.equal(h.p.quantity, 0);
  assert.equal(h.p.published, true);
  h.item.observedAt = new Date().toISOString();
  h.state.connection.tally = 'offline';
  await h.sync();
  assert.equal(h.p.published, true);
  h.state.connection.tally = 'online';
  h.p.published = false;
  h.p.edited = 'manual';
  h.item.physical = 9;
  const result = await h.sync();
  assert.ok(result.rows[0].link?.paused);
  assert.deepEqual(h.writes, [4, 0]);
  await assert.rejects(h.shop.command('resume', h.identity()), /hidden manually/);
});
test('a failed Tally read keeps website stock usable without authorizing deductions or visibility changes', async (t) => {
  const h = harness(t);
  await h.connect();
  await h.linkAndSync();
  const canConfirm = async () =>
    (await h.shop.command('status', h.base)).rows[0].canConfirmDeduction;
  assert.equal(await canConfirm(), true);
  h.state.connection.tally = 'offline';
  assert.equal(await canConfirm(), false);
  h.state.connection.tally = 'online';
  const company = h.state.companies[0];
  company.lastSuccess = h.item.observedAt = '2020-01-01T00:00:00Z';
  assert.equal(await canConfirm(), false);
  company.stockIssue = 'read-failed';
  company.missedByConnector = true;
  h.state.connectorUnavailable = true;
  h.orders.push({ id: 1, variant: h.p.variant, order: 'S001', units: 2, version: '1' });
  await h.sync();
  assert.equal(h.p.quantity, 2);
  const history: NonNullable<typeof h.state.inventoryReservations> = {};
  displayWebsiteReservations(h.store.websitePools(), history, h.state);
  const balance = history[company.id].items[h.item.id];
  assert.equal(h.store.shopSummaries()[0].ordersCheckedThrough, balance.website?.checkedAt);
  assert.equal(balance.units, 2);
  assert.equal(balance.sources?.tallyAt, company.lastSuccess);
  assert.deepEqual(balance.website?.shops?.[0].orders, [{ order: 'S001', units: 2 }]);
  assert.deepEqual(h.store.readInventoryReservations(), {});
  await assert.rejects(
    h.shop.command('deducted', { ...h.identity(), version: '1', itemVersion: h.item.version }),
    /deduction/,
  );
  h.orders[0].units = 4;
  await h.sync();
  assert.equal(h.p.quantity, 0);
  assert.equal(h.p.published, true);
  h.orders.length = 0;
  company.stockIssue = 'unloaded';
  assert.equal((await h.sync()).rows[0].available, null);
});

test('an unacknowledged hide never grants automatic restoration rights', async (t) => {
  const h = harness(t);
  await h.connect();
  h.item.physical = 0;
  h.flags.timeout = true;
  const result = await h.linkAndSync();
  assert.ok(result.rows[0].link?.paused);
  assert.equal(result.rows[0].link?.hidden, false);
  h.item.physical = 6;
  await h.sync();
  assert.deepEqual(h.writes, [0]);
  assert.equal(h.p.published, false);
});
test('changed remote version between scan and write pauses the mapping', async (t) => {
  const h = harness(t);
  await h.connect();
  await h.linkAndSync();
  h.flags.concurrent = true;
  h.item.physical = 0;
  assert.equal((await h.sync()).rows[0].action, 'Pause');
  assert.deepEqual(h.writes, [4]);
});
test('website lines reserve until Tally confirmation, a revised line reserves again', async (t) => {
  const h = harness(t);
  await h.connect();
  h.orders.push({ id: 1, variant: h.p.variant, order: 'S001', units: 2, version: '1' });
  await h.linkAndSync();
  assert.equal(h.p.quantity, 2);
  h.item.physical = 2;
  h.item.version++;
  await assert.rejects(
    h.shop.command('deducted', { ...h.identity(), version: '1', itemVersion: 1 }),
    /deduction/,
  );
  await h.shop.command('deducted', { ...h.identity(), version: '1', itemVersion: 2 });
  assert.deepEqual(h.writes, [2]);
  h.orders[0].version = '2';
  await h.sync();
  assert.equal(h.p.published, false);
});
test('overlapping reservation checks defer Odoo writes for one more interval, never a verified zero', async (t) => {
  const h = harness(t);
  await h.connect();
  const result = await h.linkAndSync();
  h.state.listings = h.listings;
  const at = new Date().toISOString();
  const prior = {
    itemVersion: h.item.version,
    physical: 4,
    checkedAt: at,
    units: 2,
    unit: h.item.unit,
    keepBackUnits: 0,
    bySeller: [],
  };
  h.state.inventoryReservations = {
    [h.item.companyId]: {
      items: { [h.item.id]: prior },
      issues: { [h.item.id]: reservationInputsChanged },
    },
  };
  const plan = () =>
    planRow(
      h.state,
      h.p,
      result.rows[0].link,
      h.item,
      [],
      () => {
        throw Error('unverified');
      },
      at,
    );
  assert.equal(plan().action, 'Hold');
  // Two five-minute intervals have passed, but the next scan can still be running.
  prior.checkedAt = new Date(Date.now() - 605_000).toISOString();
  assert.equal(plan().action, 'Hold');
  prior.checkedAt = new Date(Date.now() - 721_000).toISOString();
  assert.equal(plan().action, 'Clear');
  prior.checkedAt = at;
  h.item.physical = 0;
  assert.equal(plan().action, 'Hide');
});

test('shared Flipkart balances require verified recent reservations, ignoring advertising rules', async (t) => {
  const h = harness(t);
  await h.connect();
  const result = await h.linkAndSync();
  const link = { ...result.rows[0].link!, webOnly: true }; // Legacy shop saved before sharing.
  h.state.listings = h.listings;
  const at = new Date().toISOString();
  const plan = (fallback: boolean, checkedAt: string) =>
    planRow(h.state, h.p, link, h.item, [], () => ({ units: 3, fallback, checkedAt }), at);
  assert.equal(plan(false, at).available, 1);
  assert.equal(plan(true, at).available, null);
  const mixed = (scanned: string) =>
    planRow(
      h.state,
      h.p,
      link,
      h.item,
      [],
      () => ({ units: 3, fallback: true, checkedAt: '2020-01-01', ordersCheckedThrough: scanned }),
      at,
    );
  assert.equal(mixed(at).available, 1);
  assert.equal(mixed(new Date(Date.now() - 315000).toISOString()).action, 'Hold');
  assert.equal(mixed('2020-01-01').action, 'Clear');
  assert.equal(plan(false, '2020-01-01').available, null);
  h.state.listings = [];
  assert.equal(plan(true, '2020-01-01').available, 4);
  const previouslyShared = { ...link, webOnly: false };
  assert.equal(
    planRow(h.state, h.p, previouslyShared, h.item, [], () => assert.fail('No shared listing'), at)
      .available,
    4,
  );
});
for (const quantity of [true, false]) {
  test(
    'Set to zero waits for review and keeps a manual hold until reviewed resume, mode ' + quantity,
    async (t) => {
      const h = harness(t, quantity);
      await h.connect();
      await h.linkAndSync();
      const draft = async (kind: string) =>
        (await h.shop.command('draft', { ...h.base, kind, ids: ['115'] })).rows[0].link!.draft!;
      const publish = (id: string) => h.shop.command('publish', { ...h.base, tokens: [id] });
      assert.equal(await draft('calculate'), undefined);
      const zero = await draft('zero');
      assert.equal((await draft('calculate')).id, zero.id);
      assert.equal(zero.quantity, 0);
      assert.equal(h.p.published, true);
      const result = await publish(zero.id);
      assert.equal(h.p.published, false);
      assert.ok(result.rows[0].link!.paused);
      h.item.physical = 9;
      await h.sync();
      assert.equal(h.p.published, false);
      await assert.rejects(publish(zero.id), /changed/);
      const resume = await draft('resume');
      assert.equal(resume.quantity, 9);
      assert.equal(h.p.published, false);
      const resumed = await publish(resume.id);
      assert.equal(h.p.published, true);
      assert.equal(resumed.rows[0].link!.paused, false);
      assert.equal(h.p.quantity, quantity ? 9 : null);
    },
  );
}
test('paused mapping reserves orders and reviewed publication leaves shop automation off', async (t) => {
  const h = harness(t);
  await h.connect();
  await h.shop.command('link', { ...h.identity(), keepPaused: true });
  await h.shop.command('link', { ...h.identity(), id: h.pair.id });
  h.orders.push({ id: 1, order: 'SO1', version: '1', variant: h.p.variant, units: 1 });
  await h.shop.command('toggle', { ...h.base, enabled: false });
  const saved = await h.shop.command('preview', h.base);
  assert.equal(saved.rows[0].link?.paused, true);
  assert.equal(saved.rows[1].available, 3);
  assert.deepEqual(h.writes, []);
  const draft = await h.shop.command('draft', { ...h.base, kind: 'resume', ids: ['115'] });
  const result = await h.shop.command('publish', {
    ...h.base,
    tokens: [draft.rows[0].link!.draft!.id],
  });
  assert.deepEqual(h.writes, [3]);
  assert.equal(result.rows[0].link?.paused, false);
  assert.equal(h.pair.quantity, 0);
  assert.equal((await h.service().command('status', h.base)).enabled, false);
});

test('reviewed publication still requires restore verification while automation is off', async (t) => {
  const h = harness(t);
  await h.connect();
  await h.link();
  const saved = JSON.parse(h.store.readOdoo()!);
  h.store.saveOdoo(JSON.stringify({ ...saved, enabled: false, needsVerification: true }));
  const restored = h.service();
  const draft = await restored.command('draft', { ...h.base, ids: ['115'], kind: 'zero' });
  await assert.rejects(
    restored.command('publish', { ...h.base, tokens: [draft.rows[0].link!.draft!.id] }),
    /restored shop/,
  );
  assert.deepEqual(h.writes, []);
  assert.equal(h.p.published, true);
});

test('Calculate preserves a manual zero even when the website quantity differs', async (t) => {
  const h = harness(t);
  await h.connect();
  await h.link();
  const input = { ...h.base, ids: ['115'] };
  const zero = await h.shop.command('draft', { ...input, kind: 'zero' });
  const token = zero.rows[0].link!.draft!.id;
  const result = await h.shop.command('draft', { ...input, kind: 'calculate' });
  assert.equal(result.rows[0].link!.draft!.id, token);
  assert.match(result.feedback![1], /manual zero/);
});

test('a billing-only pickup does not require a Flipkart baseline for website stock', async (t) => {
  const h = harness(t);
  await h.connect();
  h.state.listings = [
    {
      ...h.listings[0],
      sourceScope: null,
      packSource: 'manual',
      packConfirmedAt: h.item.observedAt!,
      skuMappingId: 'billing',
      paused: true,
    },
  ];
  const linked = await h.link();
  assert.equal(linked.rows[0].available, 4);
  h.state.companies[0].stockIssue = 'read-failed';
  const status = await h.shop.command('status', h.base);
  assert.equal(status.rows[0].available, 4);
  assert.ok(status.rows[0].usingSaved);
  const history: NonNullable<typeof h.state.inventoryReservations> = {};
  displayWebsiteReservations(h.store.websitePools(), history, h.state);
  assert.equal(history[h.item.companyId].items[h.item.id].website?.websiteOnly, true);
  h.state.listings.push(h.listings[1]);
  assert.equal((await h.shop.command('status', h.base)).rows[0].available, null);
});

test('failed catalogue refresh keeps the last receipt but invalidates order evidence until recovery', async (t) => {
  const h = harness(t);
  const saved = await h.connect();
  await h.link();
  const catalog = h.api.catalog;
  h.api.catalog = async () => {
    throw new Error('offline');
  };
  await assert.rejects(h.shop.command('preview', h.base), /offline/);
  const summary = h.store.shopSummaries()[0];
  assert.equal(summary.catalogueFailed, true);
  assert.equal(summary.catalogueCheckedAt, saved.catalogueCheckedAt);
  assert.equal(summary.ordersCheckedThrough, undefined);
  assert.equal(summary.lastOrdersAt, saved.checked);
  const restarted = h.service();
  const failed = await restarted.command('status', h.base);
  assert.equal(failed.rows[0].available, null);
  assert.equal(failed.rows.length, 2);
  const newProduct = { ...h.p, id: 999, variant: 999 };
  h.api.catalog = async () => [...(await catalog()), newProduct];
  h.orders.push({ id: 2, order: 'NEW', version: '2', variant: 999, units: 1 });
  const data = (await restarted.orderMatching('refresh-orders', h.base)) as WebsiteOrderMatching;
  assert.equal(data.orders[0].lines[0].productId, 999);
  assert.equal(data.problem, undefined);
  assert.equal(h.store.shopSummaries()[0].catalogueFailed, false);
  assert.ok(h.store.shopSummaries()[0].ordersCheckedThrough);
  assert.deepEqual(h.writes, []);
});

test('Calculate is local, publish rechecks the proposed count and discard is scoped', async (t) => {
  const h = harness(t);
  await h.connect();
  await h.linkAndSync();
  h.item.physical = 9;
  const input = { ...h.base, kind: 'calculate', ids: ['115'] };
  const drafted = await h.shop.command('draft', input);
  const d = drafted.rows[0].link!.draft!;
  assert.equal(d.quantity, 9);
  assert.equal(h.p.quantity, 4);
  h.item.physical = 7;
  assert.match((await h.shop.command('status', h.base)).rows[0].draftProblem!, /Stock changed/);
  const review = { ...h.base, tokens: [d.id] };
  const held = await h.shop.command('publish', review);
  assert.equal(h.p.quantity, 4);
  assert.match(held.feedback![0], /Held/);
  assert.match(held.heldDrafts![d.id], /Stock changed/);
  await h.shop.command('discard', review);
  await assert.rejects(h.shop.command('publish', review), /changed/);
});

test('Odoo applies tyre options per listing after keep-back and reservations', async (t) => {
  const h = harness(t);
  h.item.physical = 11;
  h.item.keepBackUnits = 1;
  await h.connect();
  const mapping = { ...h.identity(), packSize: 2 };
  await h.shop.command('link', { ...mapping, tyreFloor: true, tyreAdvertise100: true });
  await h.shop.command('link', { ...mapping, id: h.pair.id, edited: h.pair.edited });
  const { rows } = await h.shop.command('draft', {
    ...h.base,
    kind: 'calculate',
    ids: ['115', '116'],
  });
  assert.deepEqual(
    rows.map((r) => [r.available, r.link?.draft?.quantity]),
    [
      [5, 100],
      [5, 5],
    ],
  );
  const tokens = rows.map((r) => r.link!.draft!.id);
  await h.shop.command('publish', { ...h.base, tokens });
  assert.equal(h.p.quantity, 100);
  assert.equal(h.pair.quantity, 5);

  h.orders.push({ id: 1, variant: h.p.variant, order: 'WEB', units: 1, version: 'one-pair' });
  const reserved = await h.sync();
  assert.equal(reserved.rows[0].available, 4);
  assert.equal(reserved.rows[0].action, 'Current');
  assert.equal(h.p.quantity, 5);
  assert.equal(h.pair.quantity, 4);
  h.item.physical = 4;
  const last = await h.sync();
  assert.equal(last.rows[0].available, 0);
  assert.equal(h.p.published, false);
  assert.deepEqual(h.writes, [100, 5, 0]);
});

test('Odoo advertising edits invalidate drafts and survive a pack change and resume', async (t) => {
  const h = harness(t);
  await h.connect();
  await h.shop.command('toggle', { ...h.base, enabled: false });
  await assert.rejects(h.shop.command('link', { ...h.identity(), tyreFloor: 'false' }), InputError);
  const linked = await h.link();
  assert.match(linked.history[0].message, /Minimum of 5 off, Advertise 100 off/);
  const draft = await h.shop.command('draft', { ...h.base, kind: 'calculate', ids: ['115'] });
  assert.equal(draft.rows[0].link?.draft?.quantity, 4);
  const edit = { ...h.identity(), previous: 1, packSize: 1 };
  await assert.rejects(
    h.shop.command('pack', { ...edit, previousTyreAdvertise100: false, tyreAdvertise100: 1 }),
    /advertising options/,
  );
  const changed = await h.shop.command('pack', {
    ...edit,
    previousTyreFloor: false,
    previousTyreAdvertise100: false,
    tyreFloor: true,
    tyreAdvertise100: true,
  });
  assert.equal(changed.rows[0].link?.draft, undefined);
  assert.equal(changed.history[0].productId, h.p.id);
  assert.match(changed.history[0].message, /Minimum of 5 on, Advertise 100 on/);
  await assert.rejects(
    h.shop.command('pack', { ...edit, previousTyreFloor: false, tyreFloor: false }),
    InputError,
  );
  await h.shop.command('pack', { ...edit, packSize: 2 });
  await h.shop.command('pause', h.identity());
  const resumed = await h.service().command('resume', { ...h.identity(), packSize: 2 });
  assert.equal(resumed.rows[0].link?.tyreAdvertise100, true);
  assert.equal(resumed.rows[0].link?.draft?.quantity, 5);
  assert.deepEqual(h.writes, []);
});

test('a fixed advertised quantity cannot mask changes to the stock behind a reviewed proposal', async (t) => {
  const h = harness(t);
  await h.connect();
  await h.shop.command('link', { ...h.identity(), tyreFloor: true });
  const prepared = await h.shop.command('draft', { ...h.base, kind: 'calculate', ids: ['115'] });
  const draft = prepared.rows[0].link!.draft!;
  assert.equal(draft.available, 4);
  assert.equal(draft.quantity, 5);
  h.item.physical = 1;
  const held = await h.shop.command('publish', { ...h.base, tokens: [draft.id] });
  assert.match(held.rows[0].draftProblem!, /Stock changed/);
  assert.deepEqual(h.writes, []);
});

test('editing advertising alone keeps outstanding order units and a pending manual zero', async (t) => {
  const h = harness(t);
  h.orders.push({ id: 1, variant: h.p.variant, order: 'WEB', units: 1, version: 'one' });
  await h.connect();
  await h.shop.command('toggle', { ...h.base, enabled: false });
  await h.link();
  const pending = await h.shop.command('draft', { ...h.base, kind: 'zero', ids: ['115'] });
  const zero = pending.rows[0].link!.draft!;
  const result = await h.shop.command('pack', {
    ...h.identity(),
    previous: 1,
    packSize: 1,
    previousTyreFloor: false,
    tyreFloor: true,
  });
  assert.equal(result.rows[0].web, 1);
  assert.equal(result.rows[0].available, 3);
  assert.match(result.history[0].message, /Minimum of 5 on, Advertise 100 off/);
  assert.equal(result.rows[0].link?.draft?.id, zero.id);
  const published = await h.shop.command('publish', { ...h.base, tokens: [zero.id] });
  assert.equal(published.rows[0].link?.paused, true);
  assert.equal(h.p.published, false);
  assert.deepEqual(h.writes, [0]);
});

test('visibility-only Odoo shops reject quantity advertising options', async (t) => {
  const h = harness(t, false);
  await h.connect();
  await assert.rejects(h.shop.command('link', { ...h.identity(), tyreFloor: true }), InputError);
  const linked = await h.link();
  assert.doesNotMatch(linked.history[0].message, /Minimum of 5|Advertise 100/);
  const edit = {
    ...h.identity(),
    previous: 1,
    packSize: 1,
    previousTyreAdvertise100: false,
    tyreAdvertise100: true,
  };
  await assert.rejects(h.shop.command('pack', edit), /visibility/);
  await h.sync();
  assert.equal(h.p.quantity, null);
  assert.deepEqual(h.writes, []);
});

test('singles and pairs share order commitments and cannot silently convert an open order', async (t) => {
  const h = harness(t);
  h.item.physical = 5;
  await h.connect();
  await h.linkAndSync();
  await h.shop.command('link', {
    ...h.identity(),
    id: 116,
    edited: h.pair.edited,
    packSize: 2,
  });
  const pair = await h.sync();
  assert.deepEqual(
    pair.rows.map((r) => r.available),
    [5, 2],
  );
  h.orders.push({ id: 1, variant: 162, order: 'WEB', units: 2, version: 'two-pairs' });
  const checked = await h.sync();
  assert.deepEqual(
    checked.rows.map((r) => r.available),
    [1, 0],
  );
  assert.deepEqual(
    checked.rows.map((r) => r.web),
    [4, 4],
  );
  assert.equal(h.pair.published, false);
  assert.equal(h.p.published, true);
  await assert.rejects(
    h.shop.command('pack', { ...h.base, id: 116, edited: h.pair.edited, previous: 2, packSize: 4 }),
    /deductions/,
  );
  h.orders[0] = { ...h.orders[0], units: 0, version: 'zero-pairs' };
  const released = await h.sync();
  assert.deepEqual(released.rows[1].lines, []);
  assert.equal(h.pair.published, true);
  const changed = await h.shop.command('pack', {
    ...h.base,
    id: 116,
    edited: h.pair.edited,
    previous: 2,
    packSize: 4,
  });
  assert.equal(changed.rows[1].available, 1);
  assert.equal(h.pair.quantity, 1);
});

test('the shop key can only be used with a single Odoo Online hostname', () => {
  for (const host of [
    'http://example.odoo.com',
    'example.odoo.com.evil',
    'user@example.odoo.com',
    'example.odoo.com/path',
    '127.0.0.1',
  ])
    assert.throws(() => checkHost(host));
});

for (const reviewed of [false, true]) {
  test(
    'an owner edit during order refresh prevents a stock write, reviewed ' + reviewed,
    async (t) => {
      const h = harness(t);
      await h.connect();
      await h.linkAndSync();
      h.item.physical = 0;
      const draft = await h.shop.command('draft', { ...h.base, kind: 'calculate', ids: ['115'] });
      let reads = 0;
      h.api.orders = async () => {
        if (++reads === 2) {
          h.p.edited = 'owner';
          h.p.quantity = 17;
        }
        return [];
      };
      const result = reviewed
        ? await h.shop.command('publish', { ...h.base, tokens: [draft.rows[0].link!.draft!.id] })
        : await h.sync();
      assert.equal(reads, 2);
      assert.deepEqual(h.writes, [4]);
      assert.equal(h.p.quantity, 17);
      assert.equal(result.rows[0].link!.hidden, false);
      assert.equal(result.rows[0].action, 'Pause');
    },
  );
}
for (const removed of [false, true]) {
  test(
    'retain order deductions for a changed variant or missing product, removed ' + removed,
    async (t) => {
      const h = harness(t);
      await h.connect();
      await h.shop.command('link', { ...h.identity(), packSize: 2 });
      const sale = { id: 1, variant: h.p.variant, order: 'SO1', units: 1, version: 'first' };
      h.orders.push(sale);
      await h.sync();
      h.api.catalog = async () => (removed ? [] : [{ ...h.p, variant: 999 }]);
      h.api.orders = async (products) =>
        products.some((p) => p.variant === sale.variant) ? [sale] : [];
      const row = (await h.sync()).rows[0];
      assert.equal(row.action, 'Pause');
      assert.equal(row.lines[0].units, 2);
      h.item.physical = 2;
      h.item.version++;
      const result = await h.shop.command('deducted', {
        ...h.identity(),
        version: sale.version,
        itemVersion: h.item.version,
      });
      assert.deepEqual(result.rows[0].lines, []);
      assert.equal(result.rows[0].action, 'Pause');
      await h.shop.command('unlink', h.identity());
    },
  );
}
test('a missing reserved website sale needs visible cancellation evidence', async () => {
  const line = { id: 5, variant: 12, units: 2, version: 'v1', order: 'SO5' };
  const p: ShopProduct = {
    id: 10,
    variant: 12,
    name: 'Tyre',
    unit: 1,
    canPublish: true,
    published: true,
    edited: 'v1',
    reference: '',
    quantity: 2,
    url: '',
  };
  let cancelled = false;
  const api = new OdooClient('sample.odoo.com', 'test', async (_url, init) => {
    const { domain } = JSON.parse(String(init?.body));
    if (domain.some((part: unknown[]) => part[2] === 'cancel')) {
      assert.deepEqual(domain[0], ['id', 'in', [5]]);
      return Response.json(cancelled ? [{ id: 5 }] : []);
    }
    return Response.json([]);
  });
  await assert.rejects(api.orders([p], [line]), /Cannot verify/);
  cancelled = true;
  assert.deepEqual(await api.orders([p], [line]), []);
});

test('Odoo hosts isolate identical product and order IDs but share verified Tally units across restarts', async (t) => {
  const h = harness(t, false);
  const second = { ...h.base, host: 'outlet.odoo.com' };
  const line = { id: 42, order: 'SO42', variant: h.p.variant, units: 1, version: '42-1' };
  h.orders.push(line);
  let offline = false;
  h.apis.set(second.host, {
    ...h.api,
    orders: async () => {
      if (offline) throw Error('offline');
      return [{ ...line, units: 2 }];
    },
  });
  await h.connect();
  await h.linkAndSync();
  const connect = { ...second, add: true, key: h.key, syncQuantity: false };
  await h.shop.command('connect', connect);
  await assert.rejects(
    h.shop.command('connect', { ...connect, host: 'https://OUTLET.odoo.com/' }),
    /already connected/,
  );
  await h.shop.command('link', { ...h.identity(), ...second });
  const both = await h.shop.command('sync', second);
  assert.equal(both.rows[0].available, 1);
  assert.equal(both.rows[0].web, 3);
  assert.deepEqual(
    both.rows[0].lines.map((l) => l.units),
    [2],
  );
  const restarted = h.service();
  assert.equal(h.store.shopSummaries().length, 2);
  assert.equal((await restarted.command('status', h.base)).rows[0].lines[0].units, 1);
  await assert.rejects(restarted.command('status', { ...second, companyId: 'other' }), /Reload/);
  await restarted.command('toggle', { ...second, enabled: false });
  offline = true;
  await restarted.refreshForStock(h.base.companyId);
  const held = (await restarted.command('status', h.base)).rows[0];
  assert.equal(held.available, null);
  assert.equal(held.web, 3);
  assert.equal(h.store.websitePools().get(h.item.id)?.checked, undefined);
  assert.equal(held.lines.length, 1);
  offline = false;
  await restarted.refreshForStock(h.base.companyId);
  assert.equal((await restarted.command('status', h.base)).rows[0].available, 1);
  await restarted.command('deducted', {
    ...second,
    id: h.p.id,
    edited: h.p.edited,
    version: line.version,
    itemVersion: h.item.version,
  });
  assert.equal((await restarted.command('status', h.base)).rows[0].web, 1);
  await restarted.command('disconnect', second);
  assert.deepEqual(
    h.store.shopSummaries().map((s) => s.host),
    [h.base.host],
  );
  assert.equal((await h.service().command('status', h.base)).enabled, true);
});

test('legacy encrypted key survives adding, replacing and removing a second shop key', async (t) => {
  const h = harness(t);
  await h.connect();
  const protector = new HostedCredentialProtector(Buffer.alloc(32, 5));
  const { host, companyId } = h.base;
  const context = Buffer.from(JSON.stringify(['stockbridge-odoo', host, companyId]));
  writeFileSync(
    join(dirname(h.store.file), 'live.odoo.key'),
    await protector.protect(Buffer.from(h.key), context),
  );
  const keys = new ShopKey(h.store, protector);
  const other = 'second.odoo.com';
  await keys.save(other, companyId, 'test-key');
  assert.equal(await keys.read(host, companyId), h.key);
  await keys.save(other, companyId, 'replacement');
  assert.equal(await keys.read(other, companyId), 'replacement');
  keys.clear(other);
  await assert.rejects(keys.read(other, companyId), /Reconnect/);
  assert.equal(await keys.read(host, companyId), h.key);
});

test('a failed order check during key verification stays stale in memory and after restart', async (t) => {
  const h = harness(t);
  await h.connect();
  await h.linkAndSync();
  h.api.orders = async () => {
    throw new Error('order check failed');
  };
  await assert.rejects(h.connect(), /order check failed/);
  for (const shop of [h.shop, h.service()])
    assert.equal((await shop.command('status', h.base)).checked, undefined);
});
test('new mappings share the first scheduled check without moving its deadline', async (t) => {
  const h = harness(t);
  await h.connect();
  const read = t.mock.method(h.api, 'read');
  const catalog = t.mock.method(h.api, 'catalog');
  const orders = t.mock.method(h.api, 'orders');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const interval = h.store.readStockWithoutActivity().settings.tallySeconds * 1000;
  h.shop.start();
  t.after(() => h.shop.stop());

  const saved = await h.link();
  assert.equal(saved.rows[0].link?.itemId, h.item.id);
  assert.equal(saved.rows[0].link?.checked, undefined);
  assert.equal((await h.service().command('status', h.base)).rows[0].link?.itemId, h.item.id);
  t.mock.timers.tick(interval / 2);
  await h.shop.command('link', {
    ...h.identity(),
    id: h.pair.id,
    edited: h.pair.edited,
    packSize: 2,
  });
  t.mock.timers.tick(interval / 2 - 1);
  await h.shop.idle();
  assert.deepEqual(
    read.mock.calls.map((call) => call.arguments[0]),
    [h.p.id, h.pair.id],
  );
  assert.equal(catalog.mock.callCount(), 0);
  assert.equal(orders.mock.callCount(), 0);
  assert.deepEqual(h.writes, []);
  assert.equal(h.pair.quantity, 0);

  h.orders.push({ id: 1, variant: h.p.variant, order: 'WEB', units: 1, version: 'one' });
  t.mock.timers.tick(1);
  await h.shop.idle();
  assert.equal(catalog.mock.callCount(), 1);
  assert.deepEqual(h.writes, [3]);
  assert.equal(h.pair.quantity, 1);
});

test('the first scheduled check hides a verified zero only when shop updates are on', async (t) => {
  const h = harness(t, false);
  await h.connect();
  h.item.physical = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const interval = h.store.readStockWithoutActivity().settings.tallySeconds * 1000;
  h.shop.start();
  t.after(() => h.shop.stop());
  await h.link();
  assert.equal(h.p.published, true);
  t.mock.timers.tick(interval);
  await h.shop.idle();
  assert.equal(h.p.published, false);

  await h.shop.command('toggle', { ...h.base, enabled: false });
  await h.shop.command('link', { ...h.identity(), id: h.pair.id, edited: h.pair.edited });
  const orders = t.mock.method(h.api, 'orders');
  t.mock.timers.tick(interval);
  await h.shop.idle();
  assert.equal(orders.mock.callCount(), 1);
  assert.equal(h.pair.published, true);
});

test('an offline shop does not delay the next healthy shop poll', async (t) => {
  const h = harness(t, false);
  await h.connect();
  await h.linkAndSync();
  const other = { host: 'other.odoo.com', companyId: h.base.companyId };
  const api = { ...h.api };
  h.apis.set(other.host, api);
  await h.shop.command('connect', { ...other, add: true, key: h.key, syncQuantity: false });
  await h.shop.command('link', { ...h.identity(), ...other });
  api.orders = async () => {
    throw new Error('offline');
  };
  const healthy = t.mock.method(h.api, 'catalog');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const interval = h.store.readStockWithoutActivity().settings.tallySeconds * 1000;
  h.shop.start();
  try {
    for (let i = 1; i <= 2; i++) {
      t.mock.timers.tick(interval / 2);
      await assert.rejects(h.shop.command('preview', other), /offline/);
      t.mock.timers.tick(interval / 2);
      await h.shop.idle();
      assert.equal(healthy.mock.callCount(), i);
    }
  } finally {
    h.shop.stop();
  }
});

test('a fresh website check cannot renew expired or incomplete Flipkart inputs', async (t) => {
  const h = harness(t);
  await h.connect();
  await h.linkAndSync();
  h.state.listings = h.listings;
  const { id, companyId, unit, version } = h.item;
  const now = new Date().toISOString();
  for (const [checkedAt, orderScanComplete] of [
    ['2020-01-01', true],
    [now, false],
    [now, true],
  ] as const) {
    const history: NonNullable<typeof h.state.inventoryReservations> = {
      [companyId]: {
        ordersCheckedThrough: now,
        items: {
          [id]: {
            itemVersion: version,
            unit,
            keepBackUnits: 0,
            physical: 4,
            units: 1,
            bySeller: [],
            checkedAt,
            orderScanComplete,
          },
        },
        issues: {},
      },
    };
    displayWebsiteReservations(h.store.websitePools(), history, h.state);
    const row = history[companyId].items[id];
    assert.ok(row.website);
    assert.equal(!!row.website.checkIssue, checkedAt !== now || !orderScanComplete);
  }
});

test('a product missing from the Odoo catalogue remains available for mapping review only', async (t) => {
  const h = harness(t);
  await h.connect();
  await h.linkAndSync();
  h.api.catalog = async () => [{ ...h.pair }];
  const result = await h.sync();
  const missing = result.rows.find((row) => row.product.id === h.p.id)!;
  assert.equal(missing.missingFromCatalogue, true);
  assert.equal(missing.action, 'Pause');
  assert.equal(h.store.shopSummaries()[0].total, 1);
});
