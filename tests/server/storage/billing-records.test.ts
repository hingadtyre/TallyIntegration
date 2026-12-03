import { checkedOrder } from '../../../src/server/storage/stock-coverage.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { storageFixture } from '../../support/server-fixture.js';

test('billing settings and exact order-to-bill assignments survive restart and reject duplicate or orphaned claims atomically', (t) => {
  const f = storageFixture(t);
  const store = f.open();
  const state = store.read();
  const scope = { companyId: state.companies[0].id, accountId: state.accounts[0].id };
  const rule = {
    ...scope,
    ledgerId: 'ledger-guid',
    ledgerName: 'Marketplace sales',
    reference: 'orderItemId' as const,
    field: 'reference' as const,
  };
  const link = {
    ...scope,
    ledgerId: rule.ledgerId,
    orderItemId: 'line-55',
    billId: 'bill-guid',
    itemId: 'stock-guid',
    fingerprint: 'original',
  };
  store.updateBilling((data) => {
    data.rules.push(rule);
    data.links.push(link);
  });
  const persisted = { rules: [rule], links: [link] };
  assert.deepEqual(f.open().readBilling(), persisted);
  for (const duplicate of [
    { ...link, orderItemId: 'another-line' },
    { ...link, billId: 'another-bill' },
  ]) {
    assert.throws(
      () =>
        store.updateBilling((data) => {
          data.rules[0].ledgerName = 'Unsaved change';
          data.links.push(duplicate);
        }),
      /conflict/,
    );
    assert.deepEqual(store.readBilling(), persisted);
  }
  assert.throws(
    () =>
      store.updateBilling((data) => {
        data.rules = [];
      }),
    /FOREIGN KEY/u,
  );
  assert.deepEqual(store.readBilling(), persisted);
});

test('shipment bill assignments persist independently and exclude a whole-order claim', (t) => {
  const f = storageFixture(t);
  const store = f.open();
  const state = store.read();
  const scope = { companyId: state.companies[0].id, accountId: state.accounts[0].id };
  const rule = {
    ...scope,
    ledgerId: 'ledger',
    ledgerName: 'Sales',
    reference: 'orderItemId' as const,
    field: 'reference' as const,
  };
  const first = {
    ...scope,
    ledgerId: 'ledger',
    orderItemId: 'line',
    shipmentId: 'S1',
    billId: 'voucher1',
    itemId: 'item',
    fingerprint: 'proof1',
  };
  const second = { ...first, shipmentId: 'S2', billId: 'voucher2', fingerprint: 'proof2' };
  store.updateBilling((data) => {
    data.rules.push(rule);
    data.links.push(first, second);
  });
  assert.deepEqual(f.open().readBilling().links, [first, second]);
  for (const conflict of [
    { ...first, shipmentId: undefined, billId: 'whole' },
    { ...first, shipmentId: 'S3' },
    { ...first, billId: 'another' },
    { ...first, companyId: state.companies[1].id, shipmentId: 'S3', billId: 'another' },
  ]) {
    assert.throws(() => store.updateBilling((data) => data.links.push(conflict)), /conflict/);
    assert.deepEqual(store.readBilling().links, [first, second]);
  }
  store.updateBilling((data) => {
    data.links = data.links.filter((l) => l.shipmentId !== 'S1');
  });
  assert.deepEqual(f.open().readBilling().links, [second]);
});

test('restored split shipments cannot override the order identity or hide an unresolved child', () => {
  const child = { shipmentId: 'one', quantity: 1, invoiceNumber: null };
  const order = {
    orderId: 'order',
    orderItemId: 'item',
    sku: 'red',
    listingId: 'listing',
    locationId: 'pickup',
    orderDate: '2026-12-02T12:15:00Z',
    quantity: 2,
    invoiceNumber: null,
    shipments: [child, { ...child, shipmentId: 'two' }],
  };
  const proof = { stockToken: 'a'.repeat(64), billId: 'bill', shipmentId: 'one' };
  assert.doesNotThrow(() => checkedOrder({ ...order, verifiedShipmentDeductions: [proof] }));
  for (const invalid of [
    { billingShipmentDeductions: [{ ...proof, shipmentId: 'other' }] },
    { verifiedShipmentDeductions: [proof, { ...proof, shipmentId: 'two' }] },
    { billingDeduction: proof, billingShipmentDeductions: [proof] },
  ])
    assert.throws(() => checkedOrder({ ...order, ...invalid }));
  assert.doesNotThrow(() => checkedOrder(order));
  for (const extra of [
    { sku: 'different' },
    { billingDeduction: {} },
    { stockIdentityConflict: true },
  ]) {
    assert.throws(() =>
      checkedOrder({ ...order, shipments: [{ ...child, ...extra }, order.shipments[1]] }),
    );
  }
});
