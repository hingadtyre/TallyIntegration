import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type {
  BilledOrderItem,
  TrackedBillHistory,
  TrackedBillOrder,
  TrackedBillQuery,
} from '../../../src/shared/billing-contracts.js';
import { storageFixture } from '../../support/server-fixture.js';

const checkedAt = '2026-11-30T16:00:00.000Z';
const check = {
  id: 'check',
  from: '2026-08-01T18:30:00.000Z',
  to: checkedAt,
  lastCompleteAt: checkedAt,
  complete: true,
  groups: [{ group: 'standard' as const, count: 1 }],
};

function item(id: string, date = checkedAt): TrackedBillOrder {
  return {
    orderItemId: id,
    orderId: 'order-' + id,
    sku: 'RED',
    orderDate: date,
    status: 'unmatched',
    reason: 'No bill',
    canFindBill: true,
  };
}

function setup(t: TestContext) {
  const fixture = storageFixture(t);
  const store = fixture.open();
  const company = store.read().companies[0].id;
  const seller = store.read().accounts[0].id;
  const other = 'unrelated-seller';
  store.update((state) => state.accounts.push({ ...state.accounts[0], id: other }));
  store.updateBilling((data) => {
    for (const accountId of [seller, other])
      data.rules.push({
        companyId: company,
        accountId,
        ledgerId: 'ledger',
        ledgerName: 'Sales',
        field: 'reference',
        reference: 'orderItemId',
      });
  });
  const save = (history: TrackedBillHistory, account = seller, signature = 'setup') =>
    store.saveTrackedBillHistory(company, account, signature, history);
  const read = (query: TrackedBillQuery = {}, account = seller, signature = 'setup') =>
    store.readTrackedBillPage(company, account, signature, query);
  return { company, seller, other, fixture, save, read };
}

test('scheduled checks see only the latest matching setup and its actual completion state', (t) => {
  const f = setup(t);
  const reopened = f.fixture.open();
  const read = (signature = 'setup') =>
    reopened.readTrackedBillCheck(f.company, f.seller, signature);
  assert.equal(read(), undefined);
  f.save({ check, orders: [], billed: [] });
  assert.deepEqual(read(), check);
  const next = { ...check, id: 'incomplete', to: '2026-12-01T16:00:00.000Z', complete: false };
  f.save({ check: next, orders: [], billed: [] });
  assert.deepEqual(read(), next);
  const retry = { ...next, id: 'complete', complete: true, lastCompleteAt: next.to };
  f.save({ check: retry, orders: [], billed: [] });
  assert.deepEqual(read(), retry);
  f.save({ check: retry, orders: [], billed: [] }, f.seller, 'changed');
  assert.equal(read(), undefined);
  assert.deepEqual(read('changed'), retry);
});

test('opening a saved pre-upgrade conflict offers order review without refreshing its check', (t) => {
  const f = setup(t);
  const oldReason =
    'A recorded order changed its identity, quantity or dispatch history. Settle the sale and confirm a new starting date.';
  const conflict: TrackedBillOrder = {
    ...item('old-conflict'),
    status: 'review',
    reason: oldReason,
    canFindBill: false,
  };
  const otherReview: TrackedBillOrder = {
    ...item('bill-review'),
    status: 'review',
    reason: 'Two orders claim this voucher.',
  };
  f.save({ check, orders: [conflict, otherReview], billed: [] });
  const page = f.fixture
    .open()
    .readTrackedBillPage(f.company, f.seller, 'setup', { filter: 'unresolved' });
  assert.deepEqual(page.check, check);
  assert.equal(page.total, 2);
  assert.deepEqual(
    page.orders.find((row) => row.orderItemId === otherReview.orderItemId),
    otherReview,
  );
  const converted = page.orders.find((row) => row.orderItemId === conflict.orderItemId);
  assert.ok(converted?.canReviewConflict);
  assert.match(converted.reason, /Review the current shipments/);
  assert.doesNotMatch(converted.reason, /starting date/);
  assert.equal(converted.canFindBill, false);
});

test('saved order pages sort ties, deduplicate order items and match bills to only the returned page', (t) => {
  const f = setup(t);
  const orders = Array.from({ length: 106 }, (_, n) => ({
    ...item('item-' + String(n).padStart(3, '0')),
    status: 'matched' as const,
  }));
  const billed: BilledOrderItem[] = orders.map((order) => ({
    ...order,
    method: 'automatic',
    bill: { id: 'bill-' + order.orderItemId, number: 'common', date: '2026-11-30' },
  }));
  f.save({ check, orders: [...orders, orders[4]], billed: [...billed, billed[4]] });
  f.save({ check, orders: [item('other-account-only')], billed: [] }, f.other);
  const query: TrackedBillQuery = { filter: 'billed', fromDay: '2026-11-30', page: 2 };
  const page = f.fixture.open().readTrackedBillPage(f.company, f.seller, 'setup', query);
  assert.deepEqual([page.hasSnapshot, page.pageSize, page.page, page.total], [true, 50, 2, 106]);
  assert.deepEqual(
    page.orders.map((o) => o.orderItemId),
    orders.slice(50, 100).map((o) => o.orderItemId),
  );
  assert.deepEqual(
    page.billed.map((b) => b.orderItemId),
    page.orders.map((o) => o.orderItemId),
  );
  assert.equal(f.read({ ...query, page: 10 }).orders.length, 6);
  assert.equal(f.read({ search: 'other-account' }).total, 0);
  assert.equal(f.read({}, f.seller, 'changed-setup').hasSnapshot, false);
  assert.equal(f.read({ search: 'other-account' }, f.other).total, 1);
});

test('India calendar days, unresolved history and literal split or manual bill search use independent filters', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-30T22:30:00Z') });
  const f = setup(t);
  const today = item('today');
  const firstDay = item('first-day', '2026-11-01T18:30:00Z'); // Nov 2 in India
  const old = item('old', '2026-11-01T18:29:59.999Z');
  old.shipmentId = 'ONE-PACKAGE';
  const split = {
    ...item('split', old.orderDate),
    billedQuantity: 1,
    quantity: 2,
    shipments: [
      {
        shipmentId: 'first-piece',
        quantity: 1,
        bill: { id: 'voucher-id', number: 'TZ%_12', date: '2026-11-01' },
      },
      {
        shipmentId: 'second-piece',
        quantity: 1,
        bill: null,
        manualBillId: 'manual-id',
        manualBillNumber: 'Man-12',
      },
    ],
    unverifiedShipmentLinks: [{ shipmentId: 'unverified-part', manualBillId: 'recorded-link' }],
  };
  const closed = { ...item('closed', old.orderDate), status: 'received' as const };
  f.save({ check, orders: [today, firstDay, old, split, closed], billed: [] });
  assert.deepEqual(
    f.read().orders.map((o) => o.orderItemId),
    ['today', 'first-day'],
  );
  assert.equal(f.read({ filter: 'unresolved' }).total, 4);
  assert.equal(f.read({ filter: 'unresolved', fromDay: '2026-11-02' }).total, 2);
  assert.equal(f.read({ fromDay: '2026-11-01', toDay: '2026-11-01' }).total, 3);
  for (const search of [
    'tZ%_12',
    'SECOND-piece',
    'man-12',
    'manual-id',
    'recorded-link',
    'voucher-id',
  ]) {
    assert.deepEqual(
      f.read({ search }).orders.map((o) => o.orderItemId),
      ['split'],
    );
  }
  assert.deepEqual(
    f.read({ search: 'one-package' }).orders.map((o) => o.orderItemId),
    ['old'],
  );
  assert.equal(f.read({ filter: 'billed', search: 'voucher-id' }).total, 0);
});

test('partial refresh and rollback preserve provenance, scope and the latest result without reviving stale actions', (t) => {
  const f = setup(t);
  const order = {
    ...item('old-link'),
    status: 'matched' as const,
    linkToken: 'old-token',
    returnReceipt: { quantity: 1, unit: 'nos', token: 'old-receipt' },
  };
  const initial = { check, orders: [order], billed: [] };
  f.save(initial);
  const partial = {
    ...check,
    id: 'partial',
    to: '2026-12-01T10:00:00.000Z',
    complete: false,
    lastCompleteAt: undefined,
    groups: [{ group: 'standard' as const, count: null, error: 'Account unavailable' }],
  };
  f.save({ check: partial, orders: [item('another')], billed: [] });
  const saved = f.read({ search: 'old-link' });
  assert.equal(saved.check?.lastCompleteAt, checkedAt);
  assert.equal(saved.check?.groups[0].count, null);
  assert.deepEqual(
    [
      saved.orders[0].savedOnly,
      saved.orders[0].status,
      saved.orders[0].canFindBill,
      saved.orders[0].linkToken,
      saved.orders[0].returnReceipt,
    ],
    [true, 'review', false, undefined, undefined],
  );
  f.save(initial);
  assert.deepEqual(f.read({ search: 'old-link' }), saved);
  assert.throws(() =>
    f.save({
      check: { ...partial, to: '2026-12-02T10:00:00.000Z' },
      orders: [item('invalid', 'invalid')],
      billed: [],
    }),
  );
  assert.deepEqual(f.read({ search: 'old-link' }), saved);
  f.save({ check: partial, orders: [], billed: [] }, f.seller, 'new-setup');
  assert.equal(f.read({ search: 'old-link' }).hasSnapshot, false);
  assert.equal(f.read({ search: 'old-link' }, f.seller, 'new-setup').total, 0);
});
