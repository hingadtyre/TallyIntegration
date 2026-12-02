import assert from 'node:assert/strict';
import test from 'node:test';
import type { FlipkartBillingOrder } from '../../src/adapters/flipkart-billing.js';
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

test('stock preview deducts an unbilled order across purchases and releases it after matching the bill', () => {
  const f = fixture();
  const preview = (bills: TallySalesBill[]) => {
    const result = f.match([f.order], bills);
    const { physical, unmatchedUnits, previewAvailable } = result.stock[0];
    return [result.rows[0].status, physical, unmatchedUnits, previewAvailable];
  };
  assert.deepEqual(preview([]), ['unmatched', 4, 1, 3]);
  f.stock.physical = 6;
  assert.deepEqual(preview([]), ['unmatched', 6, 1, 5]);
  f.stock.physical = 5;
  assert.deepEqual(preview([f.bill]), ['matched', 5, 0, 5]);
  assert.equal(
    f.match([], [f.bill]).rows.length,
    0,
    'a Tally bill alone cannot establish an order',
  );
  f.state.listings[0].packSize = 2;
  assert.deepEqual(preview([f.bill]), ['review', 5, 2, 3]);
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

test('the seller-period stock preview shows keep-back and unbilled units as separate deductions', () => {
  const f = fixture();
  f.stock.physical = 8;
  f.stock.keepBackUnits = 2;
  const unbilled = f.match([f.order], []).stock[0];
  assert.deepEqual(
    [unbilled.physical, unbilled.keepBackUnits, unbilled.unmatchedUnits, unbilled.previewAvailable],
    [8, 2, 1, 5],
  );
  f.stock.keepBackUnits = 10;
  assert.equal(f.match().stock[0].previewAvailable, 0);
  f.stock.physical = null;
  assert.equal(f.match().stock[0].previewAvailable, null);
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

test('unverified sale eligibility and unknown pack conversions cannot imply a known stock estimate', () => {
  const f = fixture();
  const report = f.match([{ ...f.order, eligibilityUnverified: true }]);
  assert.equal(report.rows[0].status, 'review');
  assert.deepEqual(report.rows[0].candidates, []);
  assert.equal(report.stock[0].unmatchedUnits, null);
  assert.equal(report.stock[0].previewAvailable, null);
  f.state.listings[0].verified = false;
  const unknownPack = f.match();
  assert.equal(unknownPack.rows[0].status, 'unmapped');
  assert.equal(unknownPack.stock[0].previewAvailable, null);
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
  assert.equal(contested.stock[0].unmatchedUnits, 1);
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
  assert.equal(blocked.stock[0].unmatchedUnits, 1);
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
  assert.equal(partial.stock[0].unmatchedUnits, 3);
  const consolidated = { ...f.bill, lines: [{ ...f.bill.lines[0], quantity: 3 }] };
  const aggregate = f.match(orders, [consolidated]);
  assert.ok(aggregate.rows.every((row) => row.status !== 'matched'));
  assert.equal(aggregate.stock[0].unmatchedUnits, 3);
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
  assert.equal(changed.stock[0].unmatchedUnits, 1);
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
  assert.equal(f.match().stock[0].unmatchedUnits, 0);
  assert.equal(f.match().rows[0].manualBillId, f.bill.externalId);
  f.state.listings[0].verified = false;
  assert.equal(f.match().rows[0].status, 'review');
  assert.equal(f.match().stock[0].previewAvailable, null);
  f.state.listings[0].verified = true;
  f.bill.reference = 'FK-123';
  assert.equal(f.match().rows[0].status, 'review');
  assert.equal(f.match().stock[0].unmatchedUnits, 1);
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
  assert.equal(contested.stock[0].unmatchedUnits, 2);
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
  assert.equal(result.stock[0].unmatchedUnits, 0);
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
