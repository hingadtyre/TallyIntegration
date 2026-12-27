import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type {
  BilledOrderItem,
  TrackedBillHistory,
  TrackedBillOrder,
  TrackedBillQuery,
} from '../../../src/shared/billing-contracts.js';
import { queryFile, storageFixture } from '../../support/server-fixture.js';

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
  for (const search of ['tZ%_12', 'SECOND-piece', 'man-12', 'unverified-part']) {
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
  for (const search of ['manual-id', 'recorded-link', 'voucher-id'])
    assert.equal(f.read({ search }).total, 0);
});

test('action and waiting queues cover older orders and never treat release or verified cancellation as an open task', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-10T00:00:00Z') });
  const f = setup(t);
  const issue = 'Tally unavailable';
  const review = { ...item('review'), canFindBill: false, status: 'review' as const };
  const orders: TrackedBillOrder[] = [
    item('find', '2026-08-02T01:00:00Z'),
    { ...review, orderItemId: 'map', mapping: { listingId: 'x', location: 'y', purpose: 'stock' } },
    { ...review, orderItemId: 'conflict', canReviewConflict: true },
    { ...review, orderItemId: 'receive', returnReceipt: { quantity: 1, unit: 'ea', token: 'r' } },
    { ...review, orderItemId: 'release', manualBillId: 'internal', linkToken: 'l' },
    { ...review, orderItemId: 'old', reason: issue, canReviewConflict: true },
    { ...review, orderItemId: 'retry', billCheckIncomplete: true },
    { ...review, orderItemId: 'hold', marketplaceHold: true },
    { ...item('cancelled'), verifiedCancellation: true, status: 'cancelled' },
    { ...item('split'), billedQuantity: 1, quantity: 2, remainingBaseUnits: 0 },
  ];
  f.save({ check: { ...check, complete: false, billingIssue: issue }, orders, billed: [] });
  const actions = f.read({ filter: 'actionable' });
  assert.deepEqual(
    actions.orders.map((row) => row.orderItemId),
    ['conflict', 'map', 'receive', 'find'],
  );
  assert.equal(f.read({ filter: 'actionable', fromDay: '2026-11-01' }).total, 3);
  const waiting = f.read({ filter: 'waiting' });
  assert.deepEqual(
    waiting.orders.map((row) => row.orderItemId),
    ['hold', 'old', 'release', 'retry'],
  );
  assert.equal(waiting.orders[1].billCheckIncomplete, true);
  assert.equal(f.read({ filter: 'unresolved' }).total, actions.total + waiting.total);
  assert.equal(f.read({ search: 'split' }).total, 1);
});

test('legacy voucher IDs in cached search text do not affect totals or displace public numbers from a page', (t) => {
  const f = setup(t);
  const orders = Array.from({ length: 51 }, (_, index) => ({
    ...item('line-' + index),
    manualBillId: 'hidden-123',
    manualBillNumber: index === 50 ? 'TALLY-123' : 'TALLY-456',
  }));
  f.save({ check, orders, billed: [] });
  queryFile(f.fixture.file, (db) =>
    db.exec("UPDATE tracked_bill_items SET search_text = search_text || char(10) || 'hidden-123'"),
  );
  const saved = f.read({ search: '123' });
  assert.equal(saved.total, 1);
  assert.equal(saved.orders[0].manualBillNumber, 'TALLY-123');
  assert.equal(f.read({ search: 'hidden-123' }).total, 0);
});

test('a compatible pre-upgrade offline bill returns to Billed without promoting competing or changed orders', (t) => {
  const f = setup(t);
  const offline = { ...check, complete: false, billingIssue: 'PC unavailable' };
  const prior: TrackedBillOrder = {
    ...item('old'),
    status: 'review',
    reason: offline.billingIssue,
    canFindBill: false,
    billCheckIncomplete: true,
    previousBills: [
      { number: 'TALLY-7', date: '2026-11-30', method: 'automatic', verifiedAt: checkedAt },
    ],
  };
  f.save({ check: offline, orders: [prior], billed: [] });
  const refresh = (context: string | null, failed = false) => {
    const order = { ...prior };
    delete order.previousBills;
    f.save({
      check: failed
        ? { ...offline, groups: [{ group: 'standard', count: null, error: 'seller unavailable' }] }
        : offline,
      orders: [{ ...order, billMatchContext: context }],
      billed: [],
    });
    return f.read({ filter: 'billed', search: 'TALLY-7' });
  };
  const legacy = refresh('original');
  assert.equal(legacy.orders[0]?.previouslyMatched, true);
  assert.deepEqual(legacy.billed, []);
  assert.equal(refresh('original', true).total, 0);
  assert.equal(refresh(null).total, 0);
  assert.equal(refresh('changed').total, 0);
  assert.equal(refresh('changed').total, 0);
  assert.equal(f.read({ filter: 'waiting', search: 'TALLY-7' }).total, 1);
});

test('pre-upgrade matches allow delivery progress but require the same invoices and shipment lifecycle', (t) => {
  const f = setup(t);
  const offline = { ...check, complete: false, billingIssue: 'PC unavailable' };
  const prior = (id: string): TrackedBillOrder => ({
    ...item(id),
    status: 'review',
    reason: offline.billingIssue,
    canFindBill: false,
    billCheckIncomplete: true,
    marketplaceStatus: 'PACKED',
    invoiceNumber: 'INV-1',
    previousBills: [{ number: 'SALE-' + id, date: '2026-11-30', method: 'automatic' }],
  });
  const split = (id: string): TrackedBillOrder => ({
    ...prior(id),
    invoiceNumber: undefined,
    quantity: 2,
    shipments: ['A', 'B'].map((shipmentId) => ({
      shipmentId,
      quantity: 1,
      invoiceNumber: 'INV-' + shipmentId,
      marketplaceStatus: 'PACKED',
      bill: null,
    })),
    previousBills: ['A', 'B'].map((shipmentId) => ({
      shipmentId,
      number: 'SALE-' + id + shipmentId,
      date: '2026-11-30',
      method: 'automatic',
    })),
  });
  const orders = [
    prior('changed'),
    prior('missing'),
    prior('returned'),
    split('cancelled'),
    split('return-requested'),
    split('shipped'),
  ];
  f.save({ check: offline, orders, billed: [] });
  for (const order of orders) {
    delete order.previousBills;
    order.billMatchContext = 'current';
    if (order.shipments) {
      order.marketplaceStatus = undefined;
      order.shipments[1].marketplaceStatus =
        order.orderItemId === 'cancelled'
          ? 'CANCELLED'
          : order.orderItemId === 'return-requested'
            ? 'RETURN_REQUESTED'
            : 'SHIPPED';
    }
  }
  orders[0].invoiceNumber = 'INV-2';
  delete orders[1].invoiceNumber;
  orders[2].marketplaceStatus = 'DELIVERED';
  orders[2].marketplaceReturnReported = true;
  f.save({ check: offline, orders, billed: [] });
  const billed = f.read({ filter: 'billed', search: 'SALE-' });
  assert.deepEqual(
    billed.orders.map((row) => row.orderItemId),
    ['shipped'],
  );
  assert.equal(billed.orders[0].previouslyMatched, true);
  assert.deepEqual(billed.billed, []);
  const waiting = f.read({ filter: 'waiting', search: 'SALE-' });
  assert.equal(waiting.total, 5);
  assert.equal(
    waiting.orders.find((row) => row.orderItemId === 'cancelled')?.previousBills?.length,
    2,
  );
});

test('an unseen split keeps only past bill details until the sale identity or setup changes', (t) => {
  const f = setup(t);
  const order = { ...item('split'), invoiceNumber: 'INV-888', status: 'matched' as const };
  const bill: BilledOrderItem = {
    ...order,
    shipmentId: 'first-leg',
    bill: { id: 'internal', number: 'TALLY-555', date: '2026-11-30' },
    method: 'seller-confirmed',
  };
  f.save({ check, orders: [order], billed: [bill] });
  const partial = { ...check, complete: false, to: '2026-12-01T16:00:00.000Z' };
  f.save({ check: partial, orders: [], billed: [] });
  const saved = f.read({ search: 'TALLY-555', filter: 'waiting' });
  assert.equal(f.read({ search: 'INV-888' }).total, 1);
  assert.deepEqual(saved.orders[0].previousBills, [
    {
      shipmentId: 'first-leg',
      number: 'TALLY-555',
      date: '2026-11-30',
      method: 'seller-confirmed',
      verifiedAt: checkedAt,
    },
  ]);
  assert.deepEqual(saved.billed, []);
  const changed: TrackedBillOrder = { ...order, status: 'review', billCheckIncomplete: true };
  f.save({ check: partial, orders: [changed], billed: [] }, f.seller, 'different-setup');
  assert.equal(f.read({ search: 'TALLY-555' }, f.seller, 'different-setup').total, 0);
  f.save({ check: { ...check, to: partial.to }, orders: [order], billed: [bill] });
  f.save({
    check: { ...partial, to: '2026-12-02T16:00:00.000Z' },
    orders: [{ ...changed, orderId: 'different-sale' }],
    billed: [],
  });
  assert.equal(f.read({ search: 'TALLY-555' }).total, 0);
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

test('stage totals precede paging, keep older open work, and count a split once under its earliest unfinished stage', (t) => {
  const f = setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-03T11:00:00Z') });
  const recent = new Date().toISOString();
  const orders: TrackedBillOrder[] = [
    ...Array.from({ length: 51 }, (_, i) => ({
      ...item('approved-' + i),
      marketplaceStatus: 'APPROVED',
    })),
    {
      ...item('held'),
      marketplaceHold: true,
      marketplaceStatus: 'APPROVED',
      statusVerifiedAt: recent,
      dispatchAfterDate: '2027-01-04T10:00:00Z',
    },
    {
      ...item('later'),
      marketplaceHold: false,
      marketplaceStatus: 'APPROVED',
      statusVerifiedAt: recent,
      dispatchAfterDate: '2027-01-04T10:00:00Z',
    },
    { ...item('old-closed'), marketplaceStatus: 'CANCELLED' },
    { ...item('delivered', recent), marketplaceStatus: 'DELIVERED' },
    { ...item('shipped'), marketplaceStatus: 'SHIPPED', savedOnly: true },
    { ...item('pack'), marketplaceStatus: 'PACKING_IN_PROGRESS' },
    {
      ...item('split'),
      shipments: [
        { shipmentId: 'first', quantity: 1, bill: null, marketplaceStatus: 'SHIPPED' },
        { shipmentId: 'second', quantity: 1, bill: null, marketplaceStatus: 'READY_TO_DISPATCH' },
      ],
    },
  ];
  f.save({ check, orders, billed: [] });
  const second = f.read({ stage: 'accept', page: 2 });
  assert.deepEqual(second.stageCounts, {
    all: 57,
    upcoming: 1,
    accept: 51,
    hold: 1,
    pack: 1,
    dispatch: 1,
    transit: 1,
    completed: 1,
    unknown: 0,
  });
  assert.equal(f.read({ stage: 'upcoming' }).orders[0].orderItemId, 'later');
  assert.equal(second.savedOnlyCount, 1);
  assert.equal(second.total, 51);
  assert.equal(second.orders.length, 1);
  assert.equal(f.read({ stage: 'dispatch' }).orders[0].orderItemId, 'split');
  assert.equal(f.read({ search: 'old-closed' }).stageCounts?.completed, 1);
  assert.equal(f.read({ fromDay: '2026-11-30', toDay: '2026-11-30' }).stageCounts?.completed, 1);
  assert.equal(f.read({ filter: 'billed' }).stageCounts?.all, 0);
});
