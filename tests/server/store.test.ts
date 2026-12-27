import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { queryFile, storageFixture as fixture } from '../support/server-fixture.js';
import { marketplaceData } from '../support/marketplace-fixture.js';
import type { StockSyncCoverage } from '../../src/shared/stock-coverage.js';
import { readPublicationStock } from '../../src/server/inventory-publication.js';
import { recordActivity } from '../../src/server/activity.js';
import { writeSnapshot } from '../../src/server/storage/records.js';

test('company stock reads skip history in SQLite, retain unmapped items and cannot replace the workspace', (t) => {
  const f = fixture(t);
  const store = f.open();
  store.update((state) => recordActivity(state, 'test', 'Existing history'));
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  const historyReads = () =>
    prepare.mock.calls.filter(({ arguments: [sql] }) => /\bFROM\s+activity\b/i.test(sql)).length;
  const stock = store.readStockWithoutActivity();
  assert.equal(historyReads(), 0);
  assert.equal('activity' in stock, false);
  assert.equal('publishingEnabled' in stock, false);
  const full = store.read();
  assert.equal(historyReads(), 1);
  prepare.mock.restore();
  const unmapped = full.items.find((item) => !full.listings.some((row) => row.itemId === item.id));
  assert.ok(unmapped);
  assert.deepEqual({ ...stock, activity: full.activity, publishingEnabled: false }, full);
  queryFile(f.file, (database) => {
    // @ts-expect-error Saving a stock-only read must fail even if a caller bypasses TypeScript.
    assert.throws(() => writeSnapshot(database, stock), /Invalid stored state/);
  });
  assert.deepEqual(store.read(), full);

  const other = f.open();
  other.update((state) => {
    state.items.find((item) => item.id === unmapped.id)!.name = 'Updated item';
    recordActivity(state, 'test', 'Later change');
  });
  const latest = store.readStockWithoutActivity();
  assert.equal(latest.items.find((item) => item.id === unmapped.id)?.name, 'Updated item');
  const history = store.read().activity;
  assert.equal(history[0].message, 'Later change');
  assert.deepEqual(history.slice(1), full.activity);
});

test('listing reads preserve every mapping and its source across companies without loading history', (t) => {
  const f = fixture(t);
  const store = f.open();
  store.update((state) => {
    state.listings[0].fallbackSyncQuantity = 0;
    state.listings[1].syncPendingItemVersion = 0;
    state.listings[2].orderSyncPending = 'sale';
    recordActivity(state, 'test', 'Existing history');
  });
  const full = store.read();
  const mapped = store.readMappedStock();
  const ids = new Set(full.listings.map((row) => row.itemId));
  assert.ok(full.items.some((item) => !ids.has(item.id)));
  assert.ok(full.listings.some((row) => row.paused && row.itemId));
  assert.equal('activity' in mapped, false);
  assert.deepEqual(
    { ...mapped, activity: full.activity, publishingEnabled: false },
    {
      ...full,
      items: full.items.filter((item) => ids.has(item.id)),
    },
  );
  queryFile(f.file, (database) => {
    // @ts-expect-error A partial read must fail both compilation and runtime validation.
    assert.throws(() => writeSnapshot(database, mapped), /Invalid stored state/);
  });
  assert.deepEqual(store.read(), full);

  // Another connection can change the mapping between two checks.
  const other = f.open();
  other.update((state) => {
    for (const row of state.listings) row.itemId = null;
  });
  assert.deepEqual(store.readMappedStock().items, []);
  const retry = readPublicationStock(store, {
    companyId: full.companies[0].id,
    listingId: full.listings[0].id,
    itemVersion: full.items[0].version,
    listingVersion: full.listings[0].version,
    fallbackRetry: 0,
  });
  assert.deepEqual(retry.items, full.items);
  assert.equal('activity' in retry, false);
  assert.deepEqual(store.read().activity, full.activity);
});

test('marketplace status updates retain ordered history without loading inventory or other attempts', (t) => {
  const f = fixture(t);
  const store = f.open();
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const cutoff = now - 90 * 86400_000;
  const event = (id: string, at: string) => ({
    id,
    at,
    level: 'info' as const,
    operation: 'test',
    message: id,
  });
  const retained = [
    event('cutoff', new Date(cutoff).toISOString()),
    event('offset', new Date(cutoff - 3600_000).toISOString().replace('Z', '-01:00')),
  ];
  const other = store.updateMarketplace((market, state) => {
    const data = marketplaceData(state.accounts[0].id);
    const second = { ...data.changes[0], id: 'other' };
    data.changes.push(second);
    Object.assign(market, data);
    state.activity = [
      event('old', new Date(cutoff - 1).toISOString()),
      ...retained,
      event('old-offset', new Date(cutoff).toISOString().replace('Z', '+01:00')),
    ];
    return second;
  });
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  const updated = store.updateMarketplaceStatus('change-1', (change, state) => {
    change.state = 'sending';
    recordActivity(state, 'marketplace-sending', 'Sending');
    return true;
  });
  const queries = prepare.mock.calls.map(({ arguments: [sql] }) => sql).join('\n');
  prepare.mock.restore();
  assert.doesNotMatch(queries, /FROM (stock_items|marketplace_listings)\b/i);
  assert.doesNotMatch(queries, /FROM (activity|marketplace_changes) ORDER BY/i);
  assert.equal(updated.state, 'sending');
  assert.throws(
    () =>
      store.updateMarketplaceStatus('change-1', (change) => {
        change.id = other.id;
        return true;
      }),
    /request ID cannot be changed/,
  );
  assert.deepEqual(store.readMarketplace().changes, [updated, other]);
  const [newest, ...history] = store.read().activity;
  assert.equal(newest.operation, 'marketplace-sending');
  assert.deepEqual(history, retained);
});

test('restart retains the last Tally stock failure while requiring fresh verification for every company', (t) => {
  const f = fixture(t);
  const lastSuccess = '2026-11-04T01:00:00.000Z';
  f.open('live').update((state) => {
    for (const stockIssue of [undefined, 'read-failed', 'unloaded'] as const) {
      const id = stockIssue ?? 'healthy';
      state.companies.push({
        id,
        name: id,
        source: 'tally',
        automation: false,
        lastSuccess,
        stockIssue,
      });
    }
  });
  const reopened = f.open('live').read();
  assert.equal(reopened.connection.tally, 'not-checked');
  assert.deepEqual(
    Object.fromEntries(reopened.companies.map((c) => [c.id, [c.stockIssue, c.lastSuccess]])),
    {
      healthy: ['not-checked', lastSuccess],
      'read-failed': ['read-failed', lastSuccess],
      unloaded: ['unloaded', lastSuccess],
    },
  );
});

test('reservation history keeps the last verified item, its later failure and company scope across restart', (t) => {
  const f = fixture(t);
  const store = f.open();
  const [item, sibling] = store.read().items;
  assert.equal(item.companyId, sibling.companyId);
  const company = item.companyId;
  const baseline = {
    companyId: company,
    from: '2026-11-01T18:30:00.000Z',
    signature: 'mapping',
    orders: [],
    checkedThrough: null,
  };
  store.saveStockCoverage(baseline);
  const scope = store.readInventoryReservationScope(company)!;
  const first = '2026-11-04T01:00:00.000Z';
  const second = '2026-11-04T01:05:00.000Z';
  const third = '2026-11-04T01:10:00.000Z';
  const fourth = '2026-11-04T01:15:00.000Z';
  const balance = {
    checkedAt: first,
    physical: 4,
    itemVersion: item.version,
    unit: item.unit,
    keepBackUnits: 0,
    units: 2,
    bySeller: [{ accountId: 'seller', units: 2 }],
  };
  store.saveInventoryReservationCheck(
    company,
    second,
    {},
    { [item.id]: 'Tally changed' },
    { scope, complete: true },
  );
  store.saveInventoryReservationCheck(
    company,
    first,
    { [item.id]: balance },
    {},
    { scope, complete: true },
  );
  const reopened = f.open();
  assert.deepEqual(reopened.readInventoryReservations()[company], {
    items: { [item.id]: balance },
    issues: { [item.id]: 'Tally changed' },
    attemptedAt: second,
    lastSuccessfulAt: first,
    latestWholeCheckFailed: true,
  });
  const latest = { ...balance, checkedAt: third, units: 0, bySeller: [] };
  reopened.saveInventoryReservationCheck(company, third, { [item.id]: latest }, {}, { scope });
  reopened.saveInventoryReservationCheck(
    company,
    second,
    {},
    { [item.id]: 'Late failed check', [sibling.id]: 'Older item mismatch' },
    { scope },
  );
  reopened.saveInventoryReservationCheck(
    company,
    third,
    {},
    {},
    { scope, complete: true, companyIssue: 'Seller check failed' },
  );
  reopened.saveInventoryReservationCheck(company, second, {}, {}, { scope, complete: true });
  assert.deepEqual(reopened.readInventoryReservations()[company], {
    items: { [item.id]: latest },
    issues: {},
    error: 'Seller check failed',
    attemptedAt: third,
    lastSuccessfulAt: second,
    latestWholeCheckFailed: true,
  });
  reopened.saveInventoryReservationCheck(
    company,
    fourth,
    {},
    { [sibling.id]: 'Newer item mismatch' },
    { scope },
  );
  const partial = reopened.readInventoryReservations()[company];
  assert.deepEqual(partial.issues, { [sibling.id]: 'Newer item mismatch' });
  assert.equal(partial.error, 'Seller check failed');
  reopened.saveInventoryReservationCheck(
    company,
    fourth,
    { [sibling.id]: { ...latest, checkedAt: fourth } },
    {},
    { scope },
  );
  const recovered = reopened.readInventoryReservations()[company];
  assert.deepEqual(recovered.issues, {});
  assert.equal(recovered.items[sibling.id].checkedAt, fourth);
  assert.equal(recovered.attemptedAt, third);
  assert.equal(recovered.lastSuccessfulAt, second);
  assert.equal(recovered.latestWholeCheckFailed, true);
  reopened.saveInventoryReservationCheck(company, fourth, {}, {}, { scope, complete: true });
  const complete = reopened.readInventoryReservations()[company];
  assert.equal(complete.lastSuccessfulAt, fourth);
  assert.equal(complete.latestWholeCheckFailed, undefined);
  assert.equal(complete.error, undefined);
  reopened.saveStockCoverage({ ...baseline, signature: 'changed' });
  reopened.saveStockCoverage(baseline);
  reopened.saveInventoryReservationCheck(
    company,
    third,
    { [item.id]: latest },
    {},
    { scope, complete: true },
  );
  assert.deepEqual(reopened.readInventoryReservations(), {});
});

test('a source or seller identity change clears only the affected companies and rejects earlier in-flight checks', (t) => {
  const f = fixture(t);
  const store = f.open();
  const [first, second] = store.read().companies;
  const seller = store.read().accounts[0].id;
  store.updateMarketplace((market, state) => {
    state.companies.find((c) => c.id === first.id)!.source = 'tally';
    market.accounts.push({
      id: seller,
      name: 'Store',
      sellerId: 'first-seller',
      lastRefreshedAt: null,
    });
  });
  store.updateBilling((billing) =>
    billing.rules.push({
      companyId: first.id,
      accountId: seller,
      ledgerId: 'ledger',
      ledgerName: 'Ledger',
      field: 'reference',
      reference: 'orderId',
    }),
  );
  const at = '2026-11-04T01:10:00.000Z';
  for (const { id } of [first, second]) {
    store.saveStockCoverage({
      companyId: id,
      from: '2026-11-01T18:30:00.000Z',
      signature: id,
      orders: [],
      checkedThrough: null,
    });
    store.saveInventoryReservationCheck(
      id,
      at,
      {},
      {},
      { scope: store.readInventoryReservationScope(id)!, complete: true },
    );
  }
  const initial = store.readInventoryReservationScope(first.id)!;
  store.updateMarketplace((m) => {
    m.accounts[0].sellerId = 'second-seller';
  });
  assert.deepEqual(Object.keys(store.readInventoryReservations()), [second.id]);
  store.saveInventoryReservationCheck(first.id, at, {}, {}, { scope: initial, complete: true });
  assert.deepEqual(Object.keys(store.readInventoryReservations()), [second.id]);
  const next = store.readInventoryReservationScope(first.id)!;
  store.saveInventoryReservationCheck(first.id, at, {}, {}, { scope: next, complete: true });
  assert.ok(store.readInventoryReservations()[first.id]);
  const originalUrl = store.read().settings.tallyUrl;
  store.update((s) => {
    s.settings.tallyUrl = 'http://127.0.0.1:9020/';
  });
  store.update((s) => {
    s.settings.tallyUrl = originalUrl;
  });
  store.saveInventoryReservationCheck(first.id, at, {}, {}, { scope: next, complete: true });
  assert.deepEqual(Object.keys(store.readInventoryReservations()), [second.id]);
});

test('stock coverage retains observed orders across partial scans and restart until the start date changes', (t) => {
  const f = fixture(t);
  const store = f.open();
  const companyId = store.read().companies[0].id;
  const order = {
    orderItemId: 'OI-1',
    orderId: 'ORDER-1',
    invoiceNumber: null,
    sku: 'PAIR',
    listingId: 'listing-1',
    locationId: 'shop',
    quantity: 1,
    orderDate: '2026-11-01T01:00:00Z',
    stockDispatchObserved: true as const,
    stockIdentityConflict: true as const,
    stockReconciliationRequired: true as const,
  };
  const record: StockSyncCoverage = {
    companyId,
    from: '2026-10-31T18:30:00.000Z',
    signature: 'mapped',
    checkedThrough: null,
    orders: [{ accountId: 'seller-one', order }],
  };
  assert.equal(store.readStockCoverage(companyId), null);
  store.saveStockCoverage(record);
  store.saveStockCoverage({
    ...record,
    checkedThrough: '2026-11-02T12:00:00Z',
    orders: [{ accountId: 'seller-two', order }],
  });
  const reopened = f.open();
  const saved = reopened.readStockCoverage(companyId)!;
  assert.equal(saved.checkedThrough, '2026-11-02T12:00:00Z');
  assert.deepEqual(
    saved.orders.map((entry) => entry.accountId),
    ['seller-one', 'seller-two'],
  );
  assert.deepEqual(saved.orders[0].order, order);
  assert.throws(() =>
    reopened.saveStockCoverage({
      ...record,
      from: '2026-11-03T18:30:00.000Z',
      orders: [{ accountId: 'seller-one', order: { ...order, quantity: 0 } }],
    }),
  );
  assert.deepEqual(reopened.readStockCoverage(companyId), saved);
  reopened.saveStockCoverage({ ...record, from: '2026-11-03T18:30:00.000Z', orders: [] });
  assert.deepEqual(reopened.readStockCoverage(companyId)?.orders, []);
});

test('a new live workspace is empty and a reopened workspace requires fresh source verification', (t) => {
  const f = fixture(t);
  const store = f.open('live');
  const initial = store.read();
  assert.deepEqual(initial.companies, []);
  assert.deepEqual(initial.items, []);
  assert.deepEqual(initial.listings, []);
  assert.deepEqual(initial.proposals, []);
  assert.equal(initial.publishingEnabled, false);
  assert.deepEqual(initial.accounts, []);
  assert.equal(initial.settings.tallySeconds, 60);
  assert.equal(initial.settings.marketplaceSeconds, 300);
  assert.equal(initial.settings.catalogSeconds, 3600);
  store.update((state) => {
    state.settings.tallySeconds = 30;
    state.settings.marketplaceSeconds = 420;
    state.settings.catalogSeconds = 900;
    state.connection.tally = 'online';
    state.connection.nextPoll = new Date().toISOString();
  });
  const reopened = f.open('live').read();
  assert.equal(reopened.settings.tallySeconds, 30);
  assert.equal(reopened.settings.marketplaceSeconds, 420);
  assert.equal(reopened.settings.catalogSeconds, 900);
  assert.equal(reopened.connection.tally, 'not-checked');
  assert.equal(reopened.connection.nextPoll, null);
  assert.deepEqual(reopened.accounts, []);
});

test('opening an existing live workspace preserves its saved seller identity', (t) => {
  const f = fixture(t);
  const store = f.open('live');
  store.update((state) => {
    state.accounts.push({
      id: 'saved-seller',
      name: 'HINGADTYRES',
      marketplace: 'flipkart',
      status: 'not-connected',
    });
  });
  const reopened = f.open('live').read();
  assert.deepEqual(reopened.accounts, store.read().accounts);
  assert.equal(reopened.accounts[0].name, 'HINGADTYRES');
});

test('a thrown update rolls back all changes and later valid commands still commit', (t) => {
  const f = fixture(t);
  const store = f.open();
  const before = store.read();
  const failure = new Error('Fixture command failed.');
  assert.throws(
    () =>
      store.update((state) => {
        state.items[0].physical = 99;
        state.settings.tallySeconds = 45;
        throw failure;
      }),
    (error) => error === failure,
  );
  assert.deepEqual(store.read(), before);
  const result = store.update((state) => {
    state.items[0].physical = 3;
    return 'committed';
  });
  assert.equal(result, 'committed');
  assert.equal(store.read().items[0].physical, 3);
  assert.equal(store.read().settings.tallySeconds, before.settings.tallySeconds);
});
test('invalid relationships and workspace-mode changes roll back the entire command', (t) => {
  const f = fixture(t);
  const store = f.open();
  const before = store.read();
  assert.throws(
    () =>
      store.update((state) => {
        state.settings.tallySeconds = 90;
        state.listings[0].itemId = 'missing-item';
      }),
    /missing stock item/,
  );
  assert.deepEqual(store.read(), before);
  assert.throws(
    () =>
      store.update((state) => {
        state.mode = 'live';
      }),
    /workspace mode/,
  );
  assert.deepEqual(store.read(), before);
  assert.throws(() => f.open('live'), /separate databases/);
  queryFile(f.file, (database) => {
    database.exec('PRAGMA foreign_keys = ON');
    assert.throws(
      () =>
        database
          .prepare('UPDATE listings SET account_id = ? WHERE id = ?')
          .run('missing', 'listing-1'),
      /FOREIGN KEY/,
    );
    assert.throws(
      () => database.prepare('UPDATE listings SET id = NULL WHERE id = ?').run('listing-1'),
      /NOT NULL/,
    );
  });
});

test('two stores read committed records before applying a command', (t) => {
  const f = fixture(t);
  const first = f.open();
  const second = f.open();
  first.update((state) => {
    state.items[0].physical = 3;
    state.items[0].version++;
  });
  second.update((state) => {
    state.settings.tallySeconds = 45;
  });
  assert.equal(first.read().settings.tallySeconds, 45);
  assert.equal(second.read().items[0].physical, 3);
  const detached = second.read();
  detached.items[0].physical = 999;
  assert.equal(second.read().items[0].physical, 3);
});

test('a local setting change and prepended activity leave unrelated records untouched', (t) => {
  const f = fixture(t);
  const store = f.open();
  const oldEvent = {
    id: 'old',
    at: '2026-11-06T08:00:00.000Z',
    level: 'info' as const,
    operation: 'test',
    message: 'Old event',
  };
  store.update((state) => {
    state.activity.push(oldEvent);
  });
  queryFile(f.file, (database) => {
    database.exec(`
      CREATE TRIGGER protect_stock BEFORE UPDATE ON stock_items BEGIN
        SELECT RAISE(ABORT, 'Unrelated stock record was rewritten'); END;
      CREATE TRIGGER protect_old_event BEFORE UPDATE ON activity WHEN OLD.id = 'old' BEGIN
        SELECT RAISE(ABORT, 'Existing history was rewritten'); END;
    `);
  });
  store.update((state) => {
    state.settings.tallySeconds = 45;
    state.activity.unshift({
      ...oldEvent,
      id: 'new',
      at: '2026-11-07T08:00:00.000Z',
      message: 'New event',
    });
  });
  assert.deepEqual(
    store.read().activity.map((event) => event.id),
    ['new', 'old'],
  );
  assert.equal(store.read().settings.tallySeconds, 45);
});
