import assert from 'node:assert/strict';
import test from 'node:test';
import type { FlipkartBillingOrder } from '../../src/adapters/flipkart-billing.js';
import { summarizeShipments } from '../../src/adapters/flipkart-billing.js';
import type { TallySalesBill } from '../../src/adapters/tally.js';
import type { BillingRule } from '../../src/shared/billing-contracts.js';
import {
  matchBills,
  storeReviewedBillLink,
  type BillingEvidence,
} from '../../src/server/billing-matcher.js';
import { seedSampleMarketplace } from '../../src/server/marketplace-catalog.js';
import { initialState } from '../../src/server/seed.js';
import type { BillingData } from '../../src/server/storage/billing-records.js';
import type { MarketplaceData } from '../../src/server/storage/marketplace-records.js';

function fixture() {
  const state = initialState('demo', '');
  const catalogue: MarketplaceData = { accounts: [], listings: [], changes: [] };
  seedSampleMarketplace(catalogue, state);
  const scope = { companyId: 'demo-a', accountId: 'flipkart-primary' };
  const rule: BillingRule = {
    ledgerId: 'sales-guid',
    ledgerName: 'Marketplace sales',
    field: 'reference',
    reference: 'orderId',
  };
  const stock = state.items[0];
  const listing = catalogue.listings[0];
  const order: FlipkartBillingOrder = {
    orderItemId: 'OI-1',
    orderId: 'OD-12',
    invoiceNumber: 'INV/12',
    listingId: listing.id,
    sku: listing.sku,
    locationId: listing.locations[0].id,
    quantity: 1,
    orderDate: '2026-11-19T18:40:00Z',
  };
  const bill: TallySalesBill = {
    externalId: 'voucher-guid',
    number: 'INV/12',
    date: '2026-11-20',
    reference: order.orderId,
    narration: '',
    lines: [{ itemExternalId: stock.externalId, unit: stock.unit, quantity: 1 }],
  };
  const saved: BillingData = { rules: [], links: [] };
  return {
    state,
    catalogue,
    scope,
    rule,
    stock,
    order,
    bill,
    saved,
    match(orders = [order], bills = [bill]) {
      return matchBills(scope, rule, { orders, bills }, saved, state, catalogue.listings);
    },
    find(
      billNumber = bill.number,
      knownOrders: BillingEvidence['knownOrders'] = [],
      bills = [bill],
      knownBills: BillingEvidence['knownBills'] = [],
    ) {
      return matchBills(
        scope,
        rule,
        { orders: [order], bills, knownOrders, knownBills },
        saved,
        state,
        catalogue.listings,
        { orderItemId: order.orderItemId, billNumber },
      );
    },
  };
}

function splitFixture() {
  const f = fixture();
  const shipments = [
    { shipmentId: 'ship-a', quantity: 1, invoiceNumber: 'FK-A', marketplaceStatus: 'PACKED' },
    { shipmentId: 'ship-b', quantity: 1, invoiceNumber: 'FK-B', marketplaceStatus: 'SHIPPED' },
  ];
  Object.assign(f.order, { quantity: 2, shipments, invoiceNumber: null });
  const bills = shipments.map((part) => ({
    ...f.bill,
    externalId: 'v-' + part.shipmentId,
    number: 'SALE-' + part.shipmentId,
    reference: part.invoiceNumber,
  }));
  const find = (bill: TallySalesBill, shipmentId?: string, available = bills) =>
    matchBills(
      f.scope,
      f.rule,
      { orders: [f.order], bills: available },
      f.saved,
      f.state,
      f.catalogue.listings,
      { orderItemId: f.order.orderItemId, billNumber: bill.number, shipmentId },
    ).voucherMatches[0];
  return { ...f, shipments, bills, findPart: find };
}

test('split shipments require their own verified invoice for automatic allocation and release only covered units', () => {
  const f = splitFixture();
  f.rule.reference = 'invoiceNumber';
  const partial = f.match([f.order], [f.bills[0]]);
  assert.deepEqual(
    partial.rows[0].shipments?.map((part) => part.bill?.id),
    ['v-ship-a', undefined],
  );
  assert.equal(partial.rows[0].billedQuantity, 1);
  assert.equal(partial.rows[0].remainingBaseUnits, 1);
  const complete = f.match([f.order], f.bills);
  assert.equal(complete.rows[0].status, 'matched');
  assert.equal(complete.rows[0].bill, null);
  assert.equal(complete.rows[0].billedQuantity, 2);
  const duplicate = { ...f.bills[0], externalId: 'collision' };
  const disputed = f.match([f.order], [...f.bills, duplicate]);
  assert.equal(disputed.rows[0].status, 'review');
  assert.equal(disputed.rows[0].shipments?.[0].bill, null);
});

test('seller can confirm separate vouchers that carry only a common order reference, then recheck or release one', () => {
  const f = splitFixture();
  for (const bill of f.bills) bill.reference = f.order.orderId;
  const first = f.match([f.order], f.bills);
  assert.equal(first.rows[0].billedQuantity, 0);
  assert.equal(first.rows[0].canFindBill, true);
  assert.equal(f.findPart(f.bills[0]).link, undefined);
  for (const [index, bill] of f.bills.entries()) {
    const result = f.findPart(bill, f.shipments[index].shipmentId);
    assert.ok(result.link, result.reason ?? undefined);
    f.saved.links.push(storeReviewedBillLink(result.link, String(index)));
    assert.equal(f.findPart(bill, f.shipments[1 - index].shipmentId).link, undefined);
  }
  const full = f.match([f.order], f.bills).rows[0];
  assert.equal(full.status, 'matched');
  assert.deepEqual(
    full.shipments?.map((part) => part.method),
    ['seller-confirmed', 'seller-confirmed'],
  );
  f.bills[1].narration = 'Amended voucher';
  assert.equal(f.match([f.order], f.bills).rows[0].billedQuantity, 1);
  f.saved.links.pop();
  const released = f.match([f.order], [f.bills[0]]).rows[0];
  assert.equal(released.status, 'unmatched');
  assert.equal(released.remainingBaseUnits, 1);
});

test('one combined voucher covers a verified split once and cannot coexist with a separate allocation', () => {
  const f = splitFixture();
  const combined = { ...f.bill, lines: [{ ...f.bill.lines[0], quantity: 2 }] };
  const whole = f.match([f.order], [combined]);
  assert.equal(whole.rows[0].bill?.id, combined.externalId);
  assert.equal(whole.rows[0].remainingBaseUnits, 0);
  assert.equal(whole.rows[0].billedQuantity, 2);
  assert.equal(f.match([f.order], [combined, f.bills[0]]).rows[0].status, 'review');
  const single = f.findPart(f.bills[0], 'ship-a', [f.bills[0]]);
  assert.ok(single.link);
  f.saved.links.push(storeReviewedBillLink(single.link, 'one'));
  assert.equal(f.findPart(combined, undefined, [combined, f.bills[0]]).link, undefined);
  const conflict = f.match([f.order], [combined, f.bills[0]]).rows[0];
  assert.equal(conflict.status, 'review');
  assert.equal(conflict.remainingBaseUnits, undefined);
});

test('a shipment invoice and a competing order cannot both take the same voucher deduction', () => {
  const f = splitFixture();
  f.rule.reference = 'invoiceNumber';
  const other: FlipkartBillingOrder = {
    ...f.order,
    orderId: 'other-order',
    orderItemId: 'other-line',
    quantity: 1,
    shipments: undefined,
    invoiceNumber: f.shipments[0].invoiceNumber,
  };
  for (const orders of [
    [f.order, other],
    [other, f.order],
  ]) {
    const result = f.match(orders, [f.bills[0]]);
    assert.equal(result.rows.find((row) => row.orderItemId === other.orderItemId)?.bill, null);
    assert.equal(
      result.rows.find((row) => row.orderItemId === f.order.orderItemId)?.billedQuantity,
      0,
    );
  }
  other.invoiceNumber = null;
  other.invoiceLookup = 'failed';
  assert.equal(
    f
      .match([f.order, other], [f.bills[0]])
      .rows.find((row) => row.orderItemId === f.order.orderItemId)?.billedQuantity,
    0,
  );
});

test('split stock progress follows each leg’s billing and cancellation evidence and keeps a stale assignment releasable', () => {
  const f = splitFixture();
  f.rule.reference = 'invoiceNumber';
  f.state.listings[0].packSize = 2;
  for (const bill of f.bills) bill.lines = [{ ...bill.lines[0], quantity: 2 }];
  assert.equal(f.match([f.order], [f.bills[0]]).rows[0].remainingBaseUnits, 2);
  Object.assign(f.order.shipments![1], {
    stockDisposition: 'cancelled',
    marketplaceStatus: 'CANCELLED',
  });
  const mixed = f.match([f.order], [f.bills[0]]).rows[0];
  assert.equal(mixed.billedQuantity, 1);
  assert.equal(mixed.remainingBaseUnits, 0);
  assert.equal(f.match([f.order], f.bills).rows[0].shipments?.[1].bill, null);
  const confirmed = f.findPart(f.bills[1], 'ship-b');
  assert.ok(confirmed.link);
  f.saved.links.push(storeReviewedBillLink(confirmed.link, 'confirmed'));
  const restored = f.match([f.order], f.bills).rows[0];
  assert.equal(restored.billedQuantity, 2);
  assert.ok(restored.shipments?.[1].linkToken);
  const noSplit = { ...f.order, quantity: 1, shipments: undefined };
  const stale = f.match([noSplit], f.bills).rows[0];
  assert.equal(stale.status, 'review');
  assert.equal(stale.unverifiedShipmentLinks?.[0].shipmentId, 'ship-b');
  assert.equal(stale.unverifiedShipmentLinks?.[0].linkToken, restored.shipments?.[1].linkToken);
});

test('a combined bill keeps the strictest shipment reference and identity checks', () => {
  const f = splitFixture();
  Object.assign(f.order.shipments![0], {
    marketplaceStatus: 'APPROVED',
    preDispatchWithoutCourierReturn: true,
  });
  Object.assign(f.order.shipments![1], {
    marketplaceStatus: 'SHIPPED',
    stockDispatchObserved: true,
  });
  f.order.stockDispatchObserved = true;
  const combined = { ...f.bill, lines: [{ ...f.bill.lines[0], quantity: 2 }] };
  assert.equal(f.match([f.order], [combined]).rows[0].bill, null);
  assert.ok(f.findPart(combined, undefined, [combined]).link);
  f.rule.reference = 'orderItemId';
  combined.reference = f.order.orderItemId;
  assert.equal(f.match([f.order], [combined]).rows[0].bill?.id, combined.externalId);
  f.order.shipments![1].quantity = 2;
  assert.equal(f.findPart(combined, undefined, [combined]).link, undefined);
});

test('a combined voucher checks each shipment when Flipkart reports different qualifying statuses', () => {
  for (const field of ['reference', 'number', 'narration'] as const) {
    for (const reference of ['orderItemId', 'invoiceNumber', 'orderId'] as const) {
      const f = splitFixture();
      Object.assign(f.rule, { field, reference });
      const parts = f.shipments.map((part, index) => ({
        ...part,
        invoiceNumber: 'COMMON-INVOICE',
        ...(index === 0
          ? { marketplaceStatus: 'APPROVED', preDispatchWithoutCourierReturn: true as const }
          : {
              stockDisposition: 'uncertain' as const,
              eligibilityUnverified: true as const,
              postDispatchWithoutCourierReturn: true as const,
              stockDispatchObserved: true as const,
            }),
      }));
      const order = summarizeShipments(f.order, parts);
      const bill = { ...f.bill, lines: [{ ...f.bill.lines[0], quantity: 2 }] };
      bill[field] = field === 'narration' ? 'Sale ' + order[reference] + '.' : order[reference]!;
      const row = f.match([order], [bill]).rows[0];
      assert.equal(row.bill?.id, reference === 'orderId' ? undefined : bill.externalId);
      assert.equal(row.remainingBaseUnits, reference === 'orderId' ? undefined : 0);
      const stale = summarizeShipments(order, [
        { ...parts[0], stockDisposition: 'cancelled', marketplaceStatus: 'CANCELLED' },
        parts[1],
      ]);
      const disputed = matchBills(
        f.scope,
        f.rule,
        {
          orders: [order],
          bills: [bill],
          knownOrders: [{ accountId: f.scope.accountId, order: stale }],
        },
        f.saved,
        f.state,
        f.catalogue.listings,
      );
      assert.equal(disputed.rows[0].bill, null);
    }
  }
});

test('a disputed voucher cannot make a second voucher appear unique for an ordinary order', () => {
  const f = splitFixture();
  f.rule.reference = 'orderItemId';
  const single = {
    ...f.order,
    orderId: 'OTHER',
    orderItemId: 'OTHER-ITEM',
    quantity: 1,
    shipments: undefined,
  };
  const valid = { ...f.bill, reference: single.orderItemId };
  const disputed = { ...valid, externalId: 'second', narration: f.shipments[0].invoiceNumber };
  const row = f
    .match([single, f.order], [valid, disputed])
    .rows.find((r) => r.orderItemId === single.orderItemId)!;
  assert.equal(row.bill, null);
  assert.equal(row.status, 'review');
});

test('a voucher naming only a split shipment leaves an unrelated sale unbilled', () => {
  const f = splitFixture();
  f.rule.reference = 'invoiceNumber';
  const single = {
    ...f.order,
    orderId: 'OTHER',
    orderItemId: 'OTHER-ITEM',
    invoiceNumber: 'OTHER-INVOICE',
    quantity: 1,
    shipments: undefined,
  };
  const result = f.match([single, f.order], [f.bills[0]]);
  assert.equal(result.rows.find((r) => r.orderItemId === single.orderItemId)?.status, 'unmatched');
  assert.equal(result.rows.find((r) => r.orderItemId === f.order.orderItemId)?.billedQuantity, 1);
});

test('only the configured field and an exact, freshly verified shipment invoice can assign a partial voucher', () => {
  for (const field of ['reference', 'number', 'narration'] as const) {
    const f = splitFixture();
    Object.assign(f.rule, { field, reference: 'invoiceNumber' });
    const bill = { ...f.bills[0], reference: '', narration: '', number: 'SALE' };
    const invoice = f.shipments[0].invoiceNumber;
    const check = () => f.match([f.order], [bill]).rows[0].billedQuantity;
    bill[field] = field === 'narration' ? 'Sale ' + invoice + '.' : invoice;
    assert.equal(check(), 1);
    Object.assign(f.shipments[0], { invoiceLookup: 'failed' });
    assert.equal(check(), 0);
    delete f.order.shipments![0].invoiceLookup;
    bill[field] = invoice + '-9';
    assert.equal(check(), 0);
    bill[field] = invoice;
    f.shipments[1].invoiceNumber = invoice;
    assert.equal(check(), 0);
  }
});

test('a terminal shipment rechecks only its own prior automatic voucher and stock reversal', () => {
  const f = splitFixture();
  f.rule.reference = 'invoiceNumber';
  Object.assign(f.shipments[0], {
    marketplaceStatus: 'RETURNED',
    stockDisposition: 'uncertain',
    eligibilityUnverified: true,
    stockDispatchObserved: true,
    stockReturnObserved: true,
    stockReturnVerified: true,
  });
  const order = summarizeShipments(f.order, f.shipments);
  const run = (overrides: Partial<BillingEvidence> = {}) =>
    matchBills(
      f.scope,
      f.rule,
      { orders: [order], bills: [f.bills[0]], ...overrides },
      f.saved,
      f.state,
      f.catalogue.listings,
    ).rows[0];
  const earlier = (shipmentId: string, billId: string) =>
    new Map([[order.orderItemId, new Map([[shipmentId, billId]])]]);
  assert.equal(run().billedQuantity, 0);
  assert.equal(
    run({ previouslyMatchedShipments: earlier('ship-b', f.bills[0].externalId) }).billedQuantity,
    0,
  );
  assert.equal(
    run({ previouslyMatchedShipments: earlier('ship-a', 'different-voucher') }).billedQuantity,
    0,
  );
  const previouslyMatchedShipments = earlier('ship-a', f.bills[0].externalId);
  assert.equal(run({ previouslyMatchedShipments }).billedQuantity, 1);
  f.bills[0].reference = 'changed-invoice';
  assert.equal(run({ previouslyMatchedShipments }).billedQuantity, 0);
  const accountedShipments = new Map([[order.orderItemId, new Set(['ship-a', 'ship-b'])]]);
  const reversed = run({ bills: [], accountedShipments });
  assert.equal(reversed.billedQuantity, 0);
  assert.equal(reversed.remainingBaseUnits, 1);
  f.bills[0].reference = f.shipments[0].invoiceNumber;
  assert.equal(run({ accountedShipments }).remainingBaseUnits, undefined);
});

test('an Approved shipment confirmed on a shared order reference keeps its bill when its first invoice arrives', () => {
  const f = splitFixture();
  const ship = f.order.shipments![0];
  ship.invoiceNumber = null;
  ship.marketplaceStatus = 'APPROVED';
  f.bills[0].reference = f.order.orderId;
  const inspected = f.findPart(f.bills[0], ship.shipmentId);
  assert.ok(inspected.link, inspected.reason ?? undefined);
  f.saved.links.push(storeReviewedBillLink(inspected.link, 'approved'));
  ship.invoiceNumber = 'FIRST-INVOICE';
  assert.equal(f.match([f.order], f.bills).rows[0].shipments?.[0].bill?.id, f.bills[0].externalId);
  const competitor = { ...f.bills[0], externalId: 'other', reference: ship.invoiceNumber };
  assert.equal(f.match([f.order], [...f.bills, competitor]).rows[0].shipments?.[0].bill, null);
});

test('a recorded single shipment with a different identity cannot authorize a combined voucher', () => {
  const f = splitFixture();
  const single = { ...f.order, shipments: undefined, stockShipmentId: 'unrelated-shipment' };
  const combined = { ...f.bill, lines: [{ ...f.bill.lines[0], quantity: f.order.quantity }] };
  const checked = f.find(
    combined.number,
    [{ accountId: f.scope.accountId, order: single }],
    [combined],
  );
  assert.equal(checked.rows[0].bill, null);
  assert.equal(checked.rows[0].remainingBaseUnits, undefined);
  assert.equal(checked.voucherMatches[0]?.link, undefined);
});

test('matching needs a marketplace order and the mapped quantity on a bill', () => {
  const f = fixture();
  assert.equal(f.match([f.order], []).rows[0].status, 'unmatched');
  assert.equal(f.match([], [f.bill]).rows.length, 0);
  assert.equal(f.match().rows[0].status, 'matched');
  f.state.listings[0].packSize = 2;
  assert.equal(f.match().rows[0].status, 'review');
});

test('a second voucher referencing the same sale with a conflicting stock deduction requires reconciliation', () => {
  const f = fixture();
  const conflicting = {
    ...f.bill,
    externalId: 'second-voucher',
    lines: [{ ...f.bill.lines[0], quantity: 2 }],
  };
  const row = f.match([f.order], [f.bill, conflicting]).rows[0];
  assert.equal(row.status, 'review');
  assert.equal(row.bill, null);
  assert.deepEqual(row.candidates, []);
  const sibling = { ...f.order, orderItemId: 'OI-2', quantity: 2 };
  const orders = [f.order, sibling];
  const initial = f.match(orders, [f.bill, conflicting]);
  f.saved.links.push(initial.links.get(f.order.orderItemId)!.get(f.bill.externalId)!);
  assert.equal(f.match(orders, [f.bill, conflicting]).rows[0].status, 'matched');
  const unexplained = { ...conflicting, lines: [{ ...f.bill.lines[0], quantity: 3 }] };
  const disputed = f.match(orders, [f.bill, unexplained]).rows[0];
  assert.equal(disputed.status, 'review');
  assert.equal(disputed.bill, null);
  assert.deepEqual(disputed.candidates, []);
});

test('exact fields and delimited narration distinguish similar references and missing invoice numbers', () => {
  const f = fixture();
  f.rule.field = 'number';
  f.rule.reference = 'invoiceNumber';
  assert.equal(f.match().rows[0].status, 'matched');
  assert.equal(f.match([{ ...f.order, invoiceNumber: null }]).rows[0].status, 'review');
  f.rule.field = 'reference';
  f.rule.reference = 'orderId';
  f.bill.reference = 'prefix OD-12';
  assert.equal(f.match().rows[0].status, 'unmatched');
  f.rule.field = 'narration';
  for (const [narration, status] of [
    ['Seller order (OD-12), confirmed', 'matched'],
    ['Seller order OD-12.', 'matched'],
    ['Order OD-12. Thank you.', 'matched'],
    ['OD-123', 'unmatched'],
    ['X/OD-12', 'unmatched'],
    ['OD-12.A', 'unmatched'],
  ]) {
    f.bill.narration = narration;
    assert.equal(f.match().rows[0].status, status, narration);
  }
});

test('wrong seller, listing identity, location, company, item, unit, quantity or earlier voucher cannot settle an order', () => {
  const f = fixture();
  for (const edit of [
    { listingId: 'recreated' },
    { locationId: 'other location' },
    { sku: 'another offer' },
  ]) {
    assert.equal(f.match([{ ...f.order, ...edit }]).rows[0].status, 'unmapped');
  }
  const sameDayInUtcButEarlierTallyDay = { ...f.bill, date: '2026-11-19' };
  assert.equal(f.match([f.order], [sameDayInUtcButEarlierTallyDay]).rows[0].status, 'unmatched');
  for (const edit of [{ itemExternalId: 'different-item' }, { unit: 'pairs' }, { quantity: 2 }]) {
    assert.equal(
      f.match([f.order], [{ ...f.bill, lines: [{ ...f.bill.lines[0], ...edit }] }]).rows[0].status,
      'itemExternalId' in edit ? 'unmatched' : 'review',
    );
  }
  f.catalogue.listings[0].accountId = 'another seller';
  assert.equal(f.match().rows[0].status, 'unmapped');
  f.catalogue.listings[0].accountId = f.scope.accountId;
  f.scope.companyId = 'demo-b';
  assert.deepEqual(f.match().rows, []);
});

test('manual choices preserve identical candidates until the seller confirms and a voucher line can only pay for one order', () => {
  const f = fixture();
  f.rule.field = 'manual';
  f.bill.reference = '';
  f.bill.number = 'unassigned';
  const otherOrder = { ...f.order, orderItemId: 'OI-2', orderId: 'OD-13' };
  const otherBill = { ...f.bill, externalId: 'another-guid', number: 'another-number' };
  const orders = [f.order, otherOrder];
  const bills = [f.bill, otherBill];
  const initial = f.match(orders, bills);
  assert.deepEqual(
    initial.rows.map((r) => [r.status, r.candidates.length]),
    [
      ['review', 2],
      ['review', 2],
    ],
  );
  const selected = initial.links.get(f.order.orderItemId)!.get(f.bill.externalId)!;
  f.saved.links.push(selected);
  const confirmed = f.match(orders, bills);
  assert.equal(confirmed.rows[0].bill?.id, f.bill.externalId);
  assert.equal(confirmed.rows[0].status, 'matched');
  assert.deepEqual(
    confirmed.rows[1].candidates.map((b) => b.id),
    [otherBill.externalId],
  );
  // A cancelled/amended bill disappears from the eligible voucher export or changes quantity.
  for (const changed of [
    [otherBill],
    [otherBill, { ...f.bill, lines: [{ ...f.bill.lines[0], quantity: 2 }] }],
  ]) {
    const row = f.match(orders, changed).rows[0];
    assert.equal(row.status, 'review');
    assert.equal(row.bill, null);
  }
});

test('ordinary confirmation refuses another sale’s identifiers and rechecks a previously saved choice', () => {
  const f = fixture();
  const other = { ...f.order, orderId: 'OD-13', orderItemId: 'OI-2', invoiceNumber: 'INV/13' };
  const orders = [f.order, other];
  f.bill.reference = '';
  f.bill.number = 'TALLY-12';
  for (const field of ['reference', 'manual'] as const) {
    f.rule.field = field;
    const initial = f.match(orders);
    f.saved.links.push(initial.links.get(f.order.orderItemId)!.get(f.bill.externalId)!);
    assert.equal(f.match(orders).rows[0].status, 'matched');
    for (const edit of [
      { narration: 'Sale for OD-13.' },
      { narration: 'Sale for OI-2' },
      { number: 'INV/13' },
      { reference: 'OD-13' },
    ]) {
      const disputed = f.match(orders, [{ ...f.bill, ...edit }]);
      assert.equal(disputed.rows[0].status, 'review');
      assert.equal(disputed.rows[0].bill, null);
      assert.equal(disputed.links.get(f.order.orderItemId)?.size, 0);
    }
    f.saved.links.pop();
    const conflict = { ...f.bill, narration: 'Sale for OD-13.' };
    const preview = f.match(orders, [conflict]);
    assert.deepEqual(preview.rows[0].candidates, []);
    assert.equal(preview.rows[1].candidates.length, 1);
    assert.equal(
      f.match(orders, [{ ...f.bill, narration: 'OD-130' }]).rows[0].candidates.length,
      1,
    );
    assert.deepEqual(
      f.find(conflict.number, [{ accountId: 'another-seller', order: other }], [conflict]).rows[0]
        .candidates,
      [],
    );
  }
});

test('unverified sale eligibility and unknown pack conversions prevent bill matching', () => {
  const f = fixture();
  const report = f.match([{ ...f.order, eligibilityUnverified: true }]);
  assert.equal(report.rows[0].status, 'review');
  assert.deepEqual(report.rows[0].candidates, []);
  f.state.listings[0].verified = false;
  const unknownPack = f.match();
  assert.equal(unknownPack.rows[0].status, 'unmapped');
});

test('duplicate reference claimants and shared ledgers require human attribution', () => {
  const f = fixture();
  const twins = f.match([f.order, { ...f.order, orderItemId: 'OI-2' }]);
  assert.deepEqual(
    twins.rows.map((r) => r.status),
    ['review', 'review'],
  );
  const duplicate = f.match([f.order], [f.bill, { ...f.bill, externalId: 'other-guid' }]);
  assert.equal(duplicate.rows[0].status, 'review');
  f.saved.rules.push({ ...f.scope, ...f.rule, accountId: 'other-seller' });
  const shared = f.match();
  assert.equal(shared.rows[0].status, 'review');
  f.saved.links.push({
    ...shared.links.get(f.order.orderItemId)!.get(f.bill.externalId)!,
    accountId: 'other-seller',
  });
  assert.equal(f.match().rows[0].candidates.length, 0);
});

test('a retained sibling can contest the preview voucher without contributing an extra preview row or units', () => {
  const f = fixture();
  const sibling = { ...f.order, orderItemId: 'OI-2', quantity: 2 };
  const preview = (order: FlipkartBillingOrder, accountId = f.scope.accountId) =>
    matchBills(
      f.scope,
      f.rule,
      { orders: [f.order], bills: [f.bill], knownOrders: [{ accountId, order }] },
      f.saved,
      f.state,
      f.catalogue.listings,
    );
  const contested = preview(sibling);
  assert.deepEqual(
    contested.rows.map((row) => [row.orderItemId, row.status, row.bill]),
    [[f.order.orderItemId, 'review', null]],
  );
  assert.equal(preview({ ...sibling, stockDisposition: 'cancelled' }).rows[0].status, 'matched');
  assert.equal(preview(sibling, 'another-seller').rows[0].status, 'matched');
  assert.equal(preview(f.order).rows[0].status, 'matched');
  assert.equal(preview({ ...f.order, stockIdentityConflict: true }).rows[0].status, 'review');
  const branch = f.catalogue.listings.find((row) => row.sku === 'SAMPLE-BRANCH-1')!;
  const branchSale = {
    ...sibling,
    listingId: branch.id,
    sku: branch.sku,
    locationId: branch.locations[0].id,
  };
  assert.equal(preview(branchSale).rows[0].status, 'matched');
  const confirmed = contested.links.get(f.order.orderItemId)!.get(f.bill.externalId)!;
  f.saved.links.push(confirmed);
  assert.equal(preview(sibling).rows[0].status, 'matched');
});

test('a retained order with an unverified invoice can contest an otherwise matching preview bill or seller choice', () => {
  const f = fixture();
  f.rule.reference = 'invoiceNumber';
  f.bill.reference = f.order.invoiceNumber!;
  const sibling: FlipkartBillingOrder = {
    ...f.order,
    orderId: 'warehouse-order',
    orderItemId: 'warehouse-line',
    invoiceNumber: null,
    invoiceLookup: 'failed',
  };
  const preview = (order: FlipkartBillingOrder, accountId = f.scope.accountId) =>
    matchBills(
      f.scope,
      f.rule,
      {
        orders: [f.order],
        knownOrders: [{ accountId, order }],
        bills: [f.bill],
      },
      f.saved,
      f.state,
      f.catalogue.listings,
    );
  const blocked = preview(sibling);
  assert.deepEqual(
    blocked.rows.map((row) => [row.status, row.bill, row.candidates]),
    [['review', null, []]],
  );
  const valid = preview({ ...sibling, quantity: 2 });
  assert.equal(valid.rows[0].bill?.id, f.bill.externalId);
  f.saved.links.push(valid.links.get(f.order.orderItemId)!.get(f.bill.externalId)!);
  assert.equal(preview(sibling).rows[0].status, 'review');
  assert.equal(
    preview({ ...sibling, orderDate: '2026-11-21T12:00:00Z' }).rows[0].status,
    'matched',
  );
  f.saved.links.length = 0;
  f.bill.reference = '';
  assert.deepEqual(preview(sibling).rows[0].candidates, []);
  assert.equal(
    preview({ ...sibling, invoiceNumber: 'other', invoiceLookup: undefined }).rows[0].candidates
      .length,
    1,
  );
  const peer = 'another-seller';
  f.saved.rules.push({ ...f.scope, ...f.rule, accountId: peer });
  f.state.listings.push({ ...f.state.listings[0], id: 'peer-mapping', accountId: peer });
  f.catalogue.listings.push({ ...f.catalogue.listings[0], accountId: peer });
  f.rule.field = 'manual';
  assert.deepEqual(preview(sibling, peer).rows[0].candidates, []);
  assert.equal(preview({ ...sibling, quantity: 2 }, peer).rows[0].candidates.length, 1);
});

test('a shared order reference on two lines for the same stock item cannot identify a partial bill by coincident quantity', () => {
  const f = fixture();
  const orders = [f.order, { ...f.order, orderItemId: 'OI-2', quantity: 2 }];
  const partial = f.match(orders, [f.bill]);
  assert.equal(partial.rows[0].status, 'review');
  assert.equal(partial.rows[0].bill, null);
  assert.ok(partial.rows.every((row) => row.status !== 'matched'));
  const consolidated = { ...f.bill, lines: [{ ...f.bill.lines[0], quantity: 3 }] };
  const aggregate = f.match(orders, [consolidated]);
  assert.ok(aggregate.rows.every((row) => row.status !== 'matched'));
});

test('a manual confirmation across a missing marketplace invoice number needs review after its configured Tally reference changes', () => {
  const f = fixture();
  f.rule.reference = 'invoiceNumber';
  f.order.invoiceNumber = null;
  f.bill.reference = 'INV-123';
  const pending = f.match();
  assert.equal(pending.rows[0].status, 'review');
  f.saved.links.push(pending.links.get(f.order.orderItemId)!.get(f.bill.externalId)!);
  assert.equal(f.match().rows[0].status, 'matched');
  f.bill.reference = 'INV-456';
  const changed = f.match();
  assert.equal(changed.rows[0].status, 'review');
  assert.equal(changed.rows[0].bill, null);
});

test('an exact voucher-number lookup leaves ordinary matches alone and verifies a saved exception on later reads', () => {
  const f = fixture();
  f.order.orderId = 'FK-123';
  f.bill.reference = 'FK-132';
  const initial = f.find();
  assert.deepEqual(initial.rows[0].candidates, []);
  assert.equal(initial.rows[0].status, 'unmatched');
  assert.deepEqual(f.find(f.bill.number.slice(0, -1)).voucherMatches, []);
  const [chosen] = initial.voucherMatches;
  assert.equal(chosen.reason, null);
  assert.equal(chosen.actualReference, 'FK-132');
  assert.equal(chosen.referenceMatches, false);
  assert.equal(chosen.lines[0].quantity, 1);
  assert.ok(chosen.link);
  const saved = storeReviewedBillLink(chosen.link, 'first');
  f.saved.links.push(saved);
  assert.equal(f.match().rows[0].status, 'matched');
  assert.equal(f.match().rows[0].manualBillId, f.bill.externalId);
  f.state.listings[0].verified = false;
  assert.equal(f.match().rows[0].status, 'review');
  f.state.listings[0].verified = true;
  f.bill.reference = 'FK-123';
  assert.equal(f.match().rows[0].status, 'review');
  f.bill.reference = 'FK-132';
  f.bill.lines.push({ itemExternalId: 'another-item', unit: 'ea', quantity: 2 });
  assert.equal(f.match().rows[0].status, 'review');
  f.bill.lines.pop();
  f.saved.links.pop();
  assert.equal(f.match().rows[0].status, 'unmatched');
  assert.notEqual(
    storeReviewedBillLink(f.find().voucherMatches[0].link!, 'second').fingerprint,
    saved.fingerprint,
  );
});

test('a competing order claim prevents a voucher-number exception and invalidates one already saved', () => {
  const f = fixture();
  f.bill.reference = 'FK-132';
  const other = {
    ...f.order,
    orderItemId: 'line-2',
    orderId: 'FK-132',
    invoiceNumber: 'other-invoice',
  };
  const known = [{ accountId: 'another-seller', order: other }];
  const eligible = f.find().voucherMatches[0].link!;
  assert.match(f.find(f.bill.number, known).voucherMatches[0].reason!, /another known order/);
  f.saved.links.push(eligible);
  assert.equal(f.find(f.bill.number, known).rows[0].status, 'review');
  const contested = f.match([f.order, other]);
  assert.deepEqual(
    contested.rows.map((row) => row.status),
    ['review', 'review'],
  );
  const extra = { ...f.bill, externalId: 'another-bill', reference: f.order.orderId };
  assert.equal(f.match([f.order], [f.bill, extra]).rows[0].status, 'review');
  assert.equal(f.find(f.bill.number, [], [f.bill], [extra]).rows[0].status, 'review');
  f.saved.links.pop();
  assert.match(
    f.find(f.bill.number, [], [f.bill], [extra]).voucherMatches[0].reason!,
    /Another voucher/,
  );
  assert.deepEqual(f.find(extra.number, [], [], [extra]).voucherMatches, []);
});

test('an old invoice lookup failure on a returned order still protects its known references', () => {
  const f = fixture();
  f.bill.reference = 'seller-entered';
  const returned: FlipkartBillingOrder = {
    ...f.order,
    orderId: 'returned-order',
    orderItemId: 'returned-item',
    invoiceNumber: 'returned-invoice',
    invoiceLookup: 'failed',
    stockDisposition: 'uncertain',
    eligibilityUnverified: true,
  };
  const known = [{ accountId: f.scope.accountId, order: returned }];
  assert.ok(f.find(f.bill.number, known).voucherMatches[0].link);
  f.bill.narration = 'Recorded for returned-invoice';
  assert.match(f.find(f.bill.number, known).voucherMatches[0].reason!, /another known order/);
});

test('separate mapped items on the same Flipkart order can have distinct assignments in one voucher', () => {
  const f = fixture();
  f.bill.reference = 'wrong';
  const sibling = {
    ...f.order,
    orderItemId: 'another-line',
    listingId: 'another-listing',
    sku: 'another-sku',
  };
  const listing = { ...f.catalogue.listings[0], id: sibling.listingId, sku: sibling.sku };
  f.catalogue.listings.push(listing);
  const target = f.state.listings.find(
    (row) => row.sku === f.order.sku && row.location === f.order.locationId,
  )!;
  const mapped = {
    ...target,
    id: 'another-mapping',
    marketplaceListingId: listing.id,
    sku: listing.sku,
    itemId: f.state.items[1].id,
  };
  f.state.listings.push(mapped);
  const known = [{ accountId: f.scope.accountId, order: sibling }];
  assert.ok(f.find(f.bill.number, known).voucherMatches[0].link);
  mapped.itemId = f.stock.id;
  assert.match(f.find(f.bill.number, known).voucherMatches[0].reason!, /another known order/);
});

test('voucher inspection explains stock, date, ownership and order status blockers without issuing an assignment', () => {
  const f = fixture();
  f.bill.reference = 'FK-132';
  const checkBill = (bill: TallySalesBill, problem: RegExp) => {
    const [choice] = f.find(bill.number, [], [bill]).voucherMatches;
    assert.match(choice.reason!, problem);
    assert.equal(choice.link, undefined);
  };
  checkBill({ ...f.bill, date: '2026-11-19' }, /before the order/);
  checkBill({ ...f.bill, lines: [] }, /no line/);
  checkBill({ ...f.bill, lines: [{ ...f.bill.lines[0], quantity: 3 }] }, /unit and quantity/);
  checkBill({ ...f.bill, lines: [{ ...f.bill.lines[0], unit: 'pairs' }] }, /unit and quantity/);
  checkBill({ ...f.bill, lines: [f.bill.lines[0], f.bill.lines[0]] }, /one line/);
  for (const change of [
    { stockDisposition: 'cancelled' as const },
    { stockDisposition: 'uncertain' as const },
    { eligibilityUnverified: true as const },
    { stockIdentityConflict: true as const },
    { quantity: 3 },
  ]) {
    const known = [{ accountId: f.scope.accountId, order: { ...f.order, ...change } }];
    const [choice] = f.find(f.bill.number, known).voucherMatches;
    assert.match(choice.reason!, /unverified or conflicting/);
    assert.equal(choice.link, undefined);
  }
  const [choice] = f.find().voucherMatches;
  f.saved.links.push({ ...choice.link!, accountId: 'second-seller' });
  checkBill(f.bill, /already assigned/);
});

test('an earlier outstanding shipment needs its own bill even when Flipkart marks it as an ordinary sale', () => {
  const f = fixture();
  f.order.outstandingFrom = '2026-11-20T18:30:00.000Z';
  f.order.marketplaceStatus = 'APPROVED';
  f.order.invoiceNumber = null;
  f.bill.date = '2026-11-21';
  // The delivered original predates tracking. Its later bill references only the shared order ID.
  const pending = f.find();
  assert.equal(pending.rows[0].status, 'unmatched');
  assert.equal(pending.rows[0].bill, null);
  assert.equal(pending.rows[0].baseUnits, 1);
  assert.equal(pending.rows[0].canFindBill, true);
  assert.deepEqual(pending.rows[0].candidates, []);
  const choice = pending.voucherMatches[0];
  assert.ok(choice.link);
  f.saved.links.push(storeReviewedBillLink(choice.link, 'verified'));
  const confirmed = f.match().rows[0];
  assert.equal(confirmed.status, 'matched');
  assert.equal(confirmed.manualBillId, f.bill.externalId);
  f.bill.lines[0].quantity = 2;
  assert.equal(f.match().rows[0].bill, null);
});

test('a retained earlier shipment protects a shortened preview and still matches a distinct item or invoice', () => {
  const f = fixture();
  f.bill.date = '2026-11-21';
  const carried = { ...f.order, outstandingFrom: '2026-11-20T18:30:00.000Z' };
  const known = [{ accountId: f.scope.accountId, order: carried }];
  assert.equal(f.find(f.bill.number, known).rows[0].bill, null);
  assert.equal(f.match().rows[0].bill?.id, f.bill.externalId);
  for (const reference of ['orderItemId', 'invoiceNumber'] as const) {
    f.rule.reference = reference;
    f.bill.reference = carried[reference]!;
    assert.equal(f.match([carried]).rows[0].bill?.id, f.bill.externalId);
  }
});

test('a sole missing courier-return flag permits an exact configured order-item ID or a seller-confirmed voucher', () => {
  const phases: Partial<FlipkartBillingOrder>[] = [
    { marketplaceStatus: 'APPROVED', preDispatchWithoutCourierReturn: true },
    {
      marketplaceStatus: 'PACKED',
      eligibilityUnverified: true,
      stockDisposition: 'uncertain',
      billingPreDispatchWithoutCourierReturn: true,
    },
    ...['PICKUP_COMPLETE', 'SHIPPED', 'DELIVERED', 'COMPLETED'].map((marketplaceStatus) => ({
      marketplaceStatus,
      eligibilityUnverified: true as const,
      stockDisposition: 'uncertain' as const,
      postDispatchWithoutCourierReturn: true as const,
      stockDispatchObserved: true as const,
    })),
  ];
  for (const phase of phases) {
    const f = fixture();
    Object.assign(f.order, phase);
    const row = f.match().rows[0];
    assert.notEqual(row.status, 'matched');
    assert.equal(row.canFindBill, true);
    assert.equal(row.marketplaceStatus, phase.marketplaceStatus);
    assert.equal(row.courierReturnUnreported, true);
    assert.deepEqual(row.candidates, []);
    f.rule.field = 'narration';
    f.rule.reference = 'orderItemId';
    f.bill.narration = 'Sale ' + f.order.orderItemId + '-other';
    const lookedUp = f.find();
    assert.notEqual(lookedUp.rows[0].status, 'matched');
    assert.ok(lookedUp.voucherMatches[0].link);
    f.bill.narration = 'Sale ' + f.order.orderItemId + '.';
    assert.equal(f.match().rows[0].bill?.id, f.bill.externalId);
    const competing = { ...f.bill, externalId: 'additional-voucher' };
    assert.equal(f.match([f.order], [f.bill, competing]).rows[0].bill, null);
    f.bill.narration += ' Also for OTHER-ORDER.';
    const peer = { ...f.order, orderItemId: 'peer-item', orderId: 'OTHER-ORDER' };
    const disputed = f.find(f.bill.number, [{ accountId: 'peer-seller', order: peer }]);
    assert.equal(disputed.rows[0].bill, null);
    assert.match(disputed.voucherMatches[0].reason!, /another known order/);
    f.bill.narration = '';
    const link = f.find().voucherMatches[0].link!;
    f.saved.links.push(storeReviewedBillLink(link, 'manual'));
    assert.equal(f.match().rows[0].bill?.id, f.bill.externalId);
    f.order.stockReconciliationRequired = true;
    assert.equal(f.match().rows[0].bill, null);
  }
});

test('a shipped order with missing courier-return status can match a unique invoice in the configured Tally field', () => {
  const f = fixture();
  Object.assign(f.order, {
    marketplaceStatus: 'SHIPPED',
    stockDispatchObserved: true,
    postDispatchWithoutCourierReturn: true,
    stockDisposition: 'uncertain',
    eligibilityUnverified: true,
    quantity: 2,
  });
  f.rule.field = 'narration';
  f.rule.reference = 'invoiceNumber';
  f.bill.date = '2026-11-21';
  f.bill.number = 'TALLY-805';
  f.bill.reference = '';
  f.bill.narration = 'Invoice ' + f.order.invoiceNumber;
  f.bill.lines[0].quantity = 2;

  const result = f.match();
  assert.equal(result.rows[0].bill?.id, f.bill.externalId);
  assert.equal(result.rows[0].courierReturnUnreported, true);
  assert.equal(f.match([{ ...f.order, invoiceLookup: 'failed' }]).rows[0].bill, null);
  assert.equal(f.match([{ ...f.order, invoiceNumber: null }]).rows[0].bill, null);
  assert.equal(
    f.match([f.order], [{ ...f.bill, narration: f.order.invoiceNumber + '3' }]).rows[0].bill,
    null,
  );

  const duplicate = { ...f.bill, externalId: 'second-voucher' };
  assert.equal(f.match([f.order], [f.bill, duplicate]).rows[0].bill, null);
  const sibling = { ...f.order, orderItemId: 'another-order-item' };
  assert.deepEqual(
    f.match([f.order, sibling]).rows.map((row) => row.bill),
    [null, null],
  );

  const peer = { ...sibling, orderId: 'OTHER-ORDER', invoiceNumber: 'OTHER-INVOICE' };
  const known = [{ accountId: 'another-seller', order: peer }];
  f.bill.reference = peer.orderId;
  assert.equal(f.find(f.bill.number, known).rows[0].bill, null);
});

test('a cancellation or return needs the seller to confirm a newly found original bill and revalidates a previously matched deduction', () => {
  const terminal: Partial<FlipkartBillingOrder>[] = [
    { marketplaceStatus: 'CANCELLED', stockDisposition: 'cancelled' },
    {
      marketplaceStatus: 'DELIVERED',
      stockDisposition: 'uncertain',
      eligibilityUnverified: true,
      stockShipmentId: 'original-shipment',
      stockDispatchObserved: true,
      stockReturnObserved: true,
      stockReturnVerified: true,
    },
  ];
  for (const lifecycle of terminal) {
    const f = fixture();
    Object.assign(f.order, lifecycle);
    const before = f.find();
    assert.equal(before.rows[0].status, 'review');
    assert.equal(before.rows[0].baseUnits, 1);
    assert.equal(before.rows[0].canFindBill, true);
    assert.deepEqual(before.rows[0].candidates, []);
    if (lifecycle.stockReturnObserved) assert.equal(before.rows[0].marketplaceReturnReported, true);
    const matchedBeforeOutcome = (billId: string) =>
      matchBills(
        f.scope,
        f.rule,
        {
          orders: [f.order],
          bills: [f.bill],
          previouslyMatchedBills: new Map([[f.order.orderItemId, billId]]),
        },
        f.saved,
        f.state,
        f.catalogue.listings,
      ).rows[0];
    assert.equal(matchedBeforeOutcome('another-voucher').bill, null);
    assert.equal(matchedBeforeOutcome(f.bill.externalId).bill?.id, f.bill.externalId);
    f.bill.lines[0].quantity = 2;
    assert.equal(matchedBeforeOutcome(f.bill.externalId).bill, null);
    f.bill.lines[0].quantity = 1;
    f.saved.links.push(storeReviewedBillLink(before.voucherMatches[0].link!, 'original'));
    assert.equal(f.match().rows[0].bill?.id, f.bill.externalId);
    f.bill.date = '2026-11-19';
    assert.equal(f.match().rows[0].bill, null);
  }
});

test('missing-flag receipts with additional uncertainty cannot confirm or automatically match the voucher', () => {
  const f = fixture();
  f.rule.reference = 'orderItemId';
  f.bill.reference = f.order.orderItemId;
  const original = { ...f.order };
  const postDispatch = {
    marketplaceStatus: 'SHIPPED',
    stockDispatchObserved: true as const,
    postDispatchWithoutCourierReturn: true as const,
  };
  for (const change of [
    { ...postDispatch, marketplaceHold: true },
    { ...postDispatch, stockReturnObserved: true as const },
    { ...postDispatch, stockReturnConflict: true as const },
    { ...postDispatch, stockIdentityConflict: true as const },
    { ...postDispatch, stockReconciliationRequired: true as const },
    { ...postDispatch, marketplaceStatus: 'UNKNOWN' },
    { marketplaceStatus: 'PACKED', preDispatchWithoutCourierReturn: true as const },
  ]) {
    const order: FlipkartBillingOrder = {
      ...original,
      ...change,
      stockDisposition: 'uncertain',
      eligibilityUnverified: true,
    };
    const checked = matchBills(
      f.scope,
      f.rule,
      { orders: [order], bills: [f.bill] },
      f.saved,
      f.state,
      f.catalogue.listings,
      { orderItemId: order.orderItemId, billNumber: f.bill.number },
    );
    assert.equal(checked.rows[0].bill, null);
    assert.equal(checked.rows[0].canFindBill, false);
    assert.equal(checked.voucherMatches[0].link, undefined);
  }
});

test('a failed invoice can contest a provisional automatic deduction for compatible units while manual inspection checks every reference', () => {
  const f = fixture();
  Object.assign(f.order, {
    marketplaceStatus: 'SHIPPED',
    stockDispatchObserved: true,
    postDispatchWithoutCourierReturn: true,
    stockDisposition: 'uncertain',
    eligibilityUnverified: true,
  });
  f.rule.reference = 'orderItemId';
  f.bill.reference = f.order.orderItemId;
  const peer: FlipkartBillingOrder = {
    ...f.order,
    orderId: 'peer-order',
    orderItemId: 'peer-item',
    invoiceNumber: null,
    invoiceLookup: 'failed',
  };
  const check = (order: FlipkartBillingOrder) =>
    f.find(f.bill.number, [{ accountId: f.scope.accountId, order }]);
  assert.equal(check(peer).rows[0].bill, null);
  const differentUnits = { ...peer, quantity: 2 };
  assert.equal(check(differentUnits).rows[0].bill?.id, f.bill.externalId);
  assert.equal(check({ ...differentUnits, listingId: 'unmapped' }).rows[0].bill, null);
  assert.equal(
    check({ ...peer, orderDate: '2026-11-21T08:00:00Z' }).rows[0].bill?.id,
    f.bill.externalId,
  );
  f.bill.reference = '';
  assert.match(check(differentUnits).voucherMatches[0].reason!, /Retry the invoice check/);
});

test('an inspected Approved bill survives its first Flipkart invoice number when the configured Tally field was blank or manual', () => {
  for (const field of ['narration', 'manual'] as const) {
    const f = fixture();
    f.rule.field = field;
    f.rule.reference = 'invoiceNumber';
    f.order.marketplaceStatus = 'APPROVED';
    f.order.invoiceNumber = null;
    f.saved.links.push(storeReviewedBillLink(f.find().voucherMatches[0].link!, 'approved'));
    f.order.marketplaceStatus = 'SHIPPED';
    f.order.invoiceNumber = 'FK-INVOICE';
    Object.assign(f.order, {
      postDispatchWithoutCourierReturn: true,
      stockDispatchObserved: true,
      stockDisposition: 'uncertain',
      eligibilityUnverified: true,
    });
    assert.equal(f.match().rows[0].bill?.number, f.bill.number);
    const peer = { ...f.bill, externalId: 'peer-voucher', reference: 'FK-INVOICE' };
    assert.equal(f.match([f.order], [f.bill, peer]).rows[0].bill, null);
    f.bill.narration = 'different';
    assert.equal(f.match().rows[0].bill, null);
  }
  const f = fixture();
  f.rule.reference = 'invoiceNumber';
  f.order.invoiceNumber = null;
  f.bill.reference = 'different-reference';
  f.saved.links.push(f.find().voucherMatches[0].link!);
  f.order.invoiceNumber = 'FK-INVOICE';
  assert.equal(f.match().rows[0].bill, null);
});

test('a proven automatic bill retains its exact configured order reference after dispatch with an omitted return flag', () => {
  const f = fixture();
  Object.assign(f.order, {
    marketplaceStatus: 'SHIPPED',
    stockDispatchObserved: true,
    postDispatchWithoutCourierReturn: true,
    stockDisposition: 'uncertain',
    eligibilityUnverified: true,
  });
  const match = (prior: string) =>
    matchBills(
      f.scope,
      f.rule,
      {
        orders: [f.order],
        bills: [f.bill],
        previouslyMatchedBills: new Map([[f.order.orderItemId, prior]]),
      },
      f.saved,
      f.state,
      f.catalogue.listings,
    ).rows[0];
  assert.equal(match(f.bill.externalId).bill?.id, f.bill.externalId);
  assert.equal(match('another-bill').bill, null);
  f.bill.reference = 'different-reference';
  assert.equal(match(f.bill.externalId).bill, null);
});
