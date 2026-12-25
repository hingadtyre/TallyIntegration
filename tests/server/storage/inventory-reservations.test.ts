import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { storageFixture } from '../../support/server-fixture.js';
import { InvalidStoredState } from '../../../src/server/storage/validation.js';

const first = '2026-12-01T01:00:00.000Z';
const second = '2026-12-01T02:00:00.000Z';
const third = '2026-12-01T03:00:00.000Z';
const accountId = 'seller';
const order = { accountId, orderId: 'OD1', units: 2 };
const blocker = { accountId, orderId: 'OD2', reason: 'Check the order status.' };
const summary = { verified: 1, saved: 0, mappedIssues: 1, unmappedUnknown: 2 };

function setup(t: TestContext) {
  const fixture = storageFixture(t);
  const store = fixture.open();
  const [item, other] = store.read().items;
  const { companyId, id } = item;
  const coverage = {
    companyId,
    from: '2026-11-01T18:30:00.000Z',
    signature: 'test',
    orders: [],
    checkedThrough: null,
  };
  store.saveStockCoverage(coverage);
  const scope = store.readInventoryReservationScope(companyId)!;
  const balance = {
    checkedAt: first,
    itemVersion: item.version,
    physical: 12,
    unit: item.unit,
    keepBackUnits: 0,
    units: 5,
    bySeller: [
      { accountId, units: 3 },
      { accountId: 'outlet', units: 2 },
    ],
    reservedOrders: [order, { ...order, accountId: 'outlet' }],
  };
  return { store, fixture, companyId, id, other, coverage, scope, balance };
}

test('an item check retains the company order cutoff without implying a full reservation check', (t) => {
  const { store, fixture, companyId, id, coverage, scope, balance } = setup(t);
  assert.equal(store.readInventoryReservations()[companyId], undefined);
  store.saveInventoryReservationCheck(
    companyId,
    first,
    { [id]: balance },
    {},
    { scope, complete: true },
  );

  const changed = { ...coverage, from: '2026-11-15T18:30:00.000Z' };
  store.saveStockCoverage(changed);
  assert.equal(store.readInventoryReservations()[companyId], undefined);
  store.saveStockCoverage({ ...changed, checkedThrough: second });
  const item = { ...balance, checkedAt: second };
  store.saveInventoryReservationCheck(
    companyId,
    second,
    { [id]: item },
    {},
    { scope: store.readInventoryReservationScope(companyId)! },
  );
  const reopened = fixture.open();
  assert.equal(reopened.readInventoryReservations([])[companyId], undefined);
  assert.deepEqual(reopened.readInventoryReservations([id])[companyId], {
    items: { [id]: item },
    issues: {},
    ordersCheckedThrough: second,
  });
  reopened.saveInventoryReservationCheck(
    companyId,
    third,
    {},
    {},
    { scope: reopened.readInventoryReservationScope(companyId)!, complete: true, incomplete: true },
  );
  const partial = reopened.readInventoryReservations()[companyId];
  assert.equal(partial.ordersCheckedThrough, second);
  assert.equal(partial.attemptedAt, third);
  assert.equal(partial.lastSuccessfulAt, undefined);
  assert.equal(partial.latestWholeCheckFailed, true);
});

test('order details stay with their verified balance and blockers follow the latest attempt across restart', (t) => {
  const { store, fixture, companyId, id, other, scope, balance } = setup(t);
  store.saveInventoryReservationCheck(
    companyId,
    second,
    {},
    { [id]: blocker.reason },
    {
      scope,
      complete: true,
      summary,
      blockers: { [id]: [blocker] },
    },
  );
  const blocked = store.readInventoryReservations()[companyId];
  assert.deepEqual(blocked.items, {});
  assert.deepEqual(blocked.blockers?.[id], [blocker]);
  // A slower complete check can supply history without clearing the newer problem.
  store.saveInventoryReservationCheck(
    companyId,
    first,
    { [id]: balance },
    {},
    { scope, complete: true },
  );
  const reopened = fixture.open();
  const read = () => reopened.readInventoryReservations()[companyId];
  assert.deepEqual(read(), {
    items: { [id]: balance },
    blockers: { [id]: [blocker] },
    issues: { [id]: blocker.reason },
    attemptedAt: second,
    lastSuccessfulAt: first,
    latestWholeCheckFailed: true,
    summary,
  });
  const scoped = reopened.readInventoryReservations([other.id])[companyId];
  assert.equal(scoped.blockers, undefined);
  assert.deepEqual(scoped.items, {});
  const clear = { ...balance, checkedAt: third, reservedOrders: [], units: 0, bySeller: [] };
  reopened.saveInventoryReservationCheck(companyId, third, { [id]: clear }, {}, { scope });
  assert.equal(read().blockers, undefined);
  assert.deepEqual(read().items[id], clear);
  assert.deepEqual(read().summary, summary, 'one item check does not rewrite company totals');
  reopened.saveInventoryReservationCheck(companyId, third, {}, {}, { scope, complete: true });
  assert.equal(read().summary, undefined);
  assert.equal(read().latestWholeCheckFailed, undefined);
});

test('a newer company failure hides item blockers, and scope changes discard all references', (t) => {
  const { store, companyId, id, coverage, scope, balance } = setup(t);
  store.saveInventoryReservationCheck(companyId, first, { [id]: balance }, {}, { scope });
  store.saveInventoryReservationCheck(
    companyId,
    second,
    {},
    { [id]: blocker.reason },
    {
      scope,
      blockers: { [id]: [blocker] },
    },
  );
  store.saveInventoryReservationCheck(
    companyId,
    third,
    {},
    {},
    { scope, companyIssue: 'Seller unavailable' },
  );
  const check = store.readInventoryReservations()[companyId];
  assert.equal(check.error, 'Seller unavailable');
  assert.equal(check.blockers, undefined);
  assert.deepEqual(check.items[id], balance);
  store.saveStockCoverage({ ...coverage, signature: 'other' });
  store.saveInventoryReservationCheck(companyId, third, { [id]: balance }, {}, { scope });
  assert.equal(store.readInventoryReservations()[companyId], undefined);
});

test('reservation detail rejects duplicate, invalid and cross-seller quantities without changing history', (t) => {
  const { store, companyId, id, scope, balance } = setup(t);
  const save = (reservedOrders: (typeof order)[] | undefined) =>
    store.saveInventoryReservationCheck(
      companyId,
      first,
      { [id]: { ...balance, reservedOrders } },
      {},
      { scope },
    );
  save(undefined);
  for (const invalid of [
    [order, { ...order, units: 1 }],
    [{ ...order, accountId: 'unrelated' }],
    [{ ...order, orderId: '' }],
    [{ ...order, units: 0 }],
    [{ ...order, units: 1.5 }],
    [{ ...order, units: 4 }],
    [{ ...order, unexpected: 'extra' }],
  ])
    assert.throws(() => save(invalid), InvalidStoredState);
  assert.throws(
    () =>
      store.saveInventoryReservationCheck(
        companyId,
        second,
        {},
        { [id]: 'Waiting' },
        {
          scope,
          complete: true,
          summary,
          blockers: { [id]: [{ ...blocker, orderId: '' }] },
        },
      ),
    InvalidStoredState,
  );
  const check = store.readInventoryReservations()[companyId];
  assert.equal(check.items[id].reservedOrders, undefined);
  assert.equal(check.summary, undefined);
  assert.equal(check.blockers, undefined);
});
