import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FlipkartBillingClient,
  shipmentEvidence,
  summarizeShipments,
  type FlipkartBillingOrder,
} from '../../src/adapters/flipkart-billing.js';

const orderDate = '2026-12-09T08:00:00.000Z';
const now = '2026-12-25T04:30:00.000Z';
const token = 'fixture';
const original: FlipkartBillingOrder = {
  orderId: 'order',
  orderItemId: 'item',
  orderDate,
  listingId: 'listing',
  locationId: 'pickup',
  sku: ' TYRE',
  quantity: 1,
  stockShipmentId: 'box',
  invoiceNumber: null,
  marketplaceStatus: 'CANCELLED',
  marketplaceHold: false,
  stockDisposition: 'uncertain',
  eligibilityUnverified: true,
  stockDispatchObserved: true,
  stockReturnConflict: true,
  stockReconciliationRequired: true,
};
const held: FlipkartBillingOrder = {
  ...original,
  orderItemId: 'other',
  stockShipmentId: 'second',
  marketplaceHold: true,
  marketplaceStatus: 'APPROVED',
  stockDispatchObserved: undefined,
  stockReturnConflict: undefined,
  stockReconciliationRequired: undefined,
};
const delivered: FlipkartBillingOrder = {
  ...original,
  marketplaceStatus: 'DELIVERED',
  stockReturnConflict: undefined,
  stockReconciliationRequired: undefined,
};
function exact(row: FlipkartBillingOrder, status: string, replacement = false) {
  const { orderId, orderItemId, orderDate, sku, listingId, quantity } = row;
  return {
    shipmentId: row.stockShipmentId,
    locationId: row.locationId,
    shipmentType: 'NORMAL',
    hold: false,
    orderItems: [
      {
        orderId,
        orderItemId,
        orderDate,
        sku,
        listingId,
        quantity,
        status,
        is_replacement: replacement,
        serviceProfile: 'Seller_Fulfilment',
      },
    ],
  };
}
const returning = {
  orderId: 'order',
  orderItemId: 'item',
  locationId: 'pickup',
  quantity: 1,
  serviceProfile: 'NON_FBF',
  returnId: 'reverse',
  shipmentId: 'different-reverse-id',
  orderDate: '2026-12-10T11:00:00Z',
  type: 'courier_return',
  status: 'created',
  shipmentStatus: 'in_transit',
  comments: 'private details',
};
const cancelled = {
  ...returning,
  type: 'customer_return',
  status: 'cancelled',
  shipmentStatus: 'start',
};
const empty = { returnItems: [], hasMore: false };
const page = (...returnItems: unknown[]) => ({ returnItems, hasMore: false });

function fixture(shipments: unknown[], customer: unknown = empty, courier: unknown = empty) {
  const calls: URL[] = [];
  const client = new FlipkartBillingClient({
    now: () => Date.parse(now),
    request: async (input, options) => {
      const url = new URL(String(input));
      calls.push(url);
      if (options?.method !== 'GET' || options.redirect !== 'error')
        throw Error('unexpected method');
      if (url.pathname === '/sellers/v3/shipments') return Response.json({ shipments });
      if (url.pathname.endsWith('/invoices'))
        return Response.json({
          invoices: [
            {
              shipmentId: 'second',
              invoiceNumber: 'INV-2',
              orderItems: [{ orderItemId: 'other' }],
            },
          ],
        });
      if (url.searchParams.get('next_token') === 'last') return Response.json(page(returning));
      const body = url.searchParams.get('source') === 'customer_return' ? customer : courier;
      return body instanceof Response ? body : Response.json(body);
    },
  });
  return { calls, client };
}

test('ordinary sales need no extra reads and a cancelled return does not cancel the original sale', async () => {
  const plain = {
    ...held,
    marketplaceHold: false,
    stockDisposition: undefined,
    eligibilityUnverified: undefined,
  };
  const s = fixture(
    [exact(original, 'DELIVERED'), exact(held, 'CANCELLED', true)],
    page(cancelled),
  );
  assert.deepEqual(await s.client.reconcileStockOrders(token, [plain], []), [plain]);
  assert.equal(s.calls.length, 0);
  const [sale, replacement] = await s.client.reconcileStockOrders(token, [delivered], [held]);
  assert.equal(sale.stockCancelledReturn, true);
  assert.equal(sale.marketplaceStatus, 'DELIVERED');
  assert.equal(sale.postDispatchWithoutCourierReturn, true);
  assert.equal(sale.stockReturnObserved, undefined);
  assert.equal(replacement.stockReplacement, true);
  assert.equal(replacement.stockReplacementCancelled, true);
  assert.equal(replacement.stockDisposition, 'cancelled');
  assert.equal(replacement.marketplaceHold, false);
  assert.equal(replacement.statusVerifiedAt, now);
  assert.equal(s.calls[0].searchParams.get('orderIds'), 'order');
  assert.deepEqual(
    s.calls.slice(1).map((url) => url.searchParams.get('source')),
    ['customer_return', 'courier_return'],
  );
  assert.ok(
    s.calls
      .slice(1)
      .every(
        (url) =>
          url.searchParams.get('createdAfter')! < orderDate &&
          url.searchParams.get('createdBefore') === now,
      ),
  );
  const [, repeated] = await s.client.reconcileStockOrders(token, [], [sale, replacement]);
  assert.equal(repeated.stockReplacementCancelled, true);
  assert.equal(s.calls.length, 6);
});

test('a replacement cancelled before pickup waits for later proof of the parent cancellation', async () => {
  const shipments = [exact(original, 'DELIVERED'), exact(held, 'CANCELLED', true)];
  const first = fixture(shipments);
  const pending = await first.client.reconcileStockOrders(token, [delivered], [held]);
  const child = pending.find((o) => o.orderItemId === held.orderItemId)!;
  assert.equal(child.stockReplacementCancellationPending, true);
  assert.equal(child.stockReplacementCancelled, undefined);
  const next = fixture(shipments, page(cancelled));
  const checked = await next.client.reconcileStockOrders(token, [delivered], [child]);
  assert.equal(
    checked.find((o) => o.orderItemId === held.orderItemId)?.stockReplacementCancelled,
    true,
  );
});

test('a cancelled customer return cannot clear a fresh or earlier contradiction or release its replacement', async () => {
  const billed: FlipkartBillingOrder = {
    ...delivered,
    invoiceNumber: 'INV-1',
    eligibilityUnverified: undefined,
    stockDisposition: undefined,
  };
  const contradictions: FlipkartBillingOrder[] = [
    { ...original, stockReturnObserved: true },
    {
      ...delivered,
      marketplaceStatus: 'RETURNED',
      stockReturnObserved: true,
      stockReturnVerified: true,
    },
    {
      ...billed,
      marketplaceStatus: 'CANCELLED',
      stockDispatchObserved: undefined,
      stockDisposition: 'cancelled',
    },
    { ...delivered, marketplaceHold: true },
  ];
  for (const disputed of contradictions) {
    for (const [current, previous] of [
      [disputed, billed],
      [billed, disputed],
    ]) {
      const s = fixture(
        [exact(original, 'DELIVERED'), exact(held, 'CANCELLED', true)],
        page(cancelled),
      );
      const [sale, child] = await s.client.reconcileStockOrders(token, [current], [previous, held]);
      assert.deepEqual(sale, current);
      assert.equal(sale.stockCancelledReturn, undefined);
      assert.equal(child.stockReplacementCancelled, undefined);
      assert.equal(child.stockDisposition, 'uncertain');
      assert.equal(child.stockReconciliationRequired, true);
    }
  }
});

test('an unreported replacement discovered beside a return keeps its own identity, quantity, invoice and review', async () => {
  const s = fixture(
    [
      exact(original, 'RETURN_REQUESTED'),
      exact(
        { ...held, sku: 'NEW', listingId: 'other-offer', quantity: 2 },
        'READY_TO_DISPATCH',
        true,
      ),
    ],
    page({ ...returning, type: 'customer_return' }),
  );
  const [sale, replacement] = await s.client.reconcileStockOrders(
    token,
    [{ ...original, invoiceNumber: 'INV-1' }],
    [],
    true,
  );
  assert.equal(sale.stockConfirmedReturn, true);
  assert.equal(sale.stockReturnVerified, true);
  assert.equal(sale.stockReconciliationRequired, undefined);
  assert.equal(sale.stockReturnConflict, undefined);
  assert.equal(sale.invoiceNumber, 'INV-1');
  assert.equal(replacement.stockReplacement, true);
  assert.equal(replacement.marketplaceStatus, 'READY_TO_DISPATCH');
  assert.equal(replacement.billingPreDispatchWithoutCourierReturn, true);
  assert.equal(replacement.stockDisposition, 'uncertain');
  assert.equal(replacement.invoiceNumber, 'INV-2');
  assert.equal(replacement.sku, 'NEW');
  assert.equal(replacement.quantity, 2);
  assert.deepEqual(
    s.calls.filter((url) => url.pathname.endsWith('/invoices')).map((url) => url.pathname),
    ['/sellers/v3/shipments/second/invoices'],
  );
  assert.doesNotMatch(JSON.stringify([sale, replacement]), /private details|different-reverse-id/);
});

test('both sources and every page are checked before a disputed courier return is verified', async () => {
  const s = fixture([exact(original, 'RETURN_REQUESTED')], empty, {
    returnItems: [{ ...returning, orderItemId: 'unrelated', returnId: 'another' }],
    hasMore: true,
    nextUrl: '/sellers/v2/returns?next_token=last',
  });
  const [row] = await s.client.reconcileStockOrders(token, [], [original]);
  assert.equal(s.calls.length, 4);
  assert.equal(row.marketplaceStatus, 'RETURN_REQUESTED');
  assert.equal(row.stockConfirmedReturn, true);
  assert.equal(row.stockReturnVerified, true);
  assert.equal(row.stockReturnObserved, true);
  assert.equal(row.stockDispatchObserved, true);
  assert.equal(row.stockDisposition, 'uncertain');
  assert.equal(row.stockReturnConflict, undefined);
  assert.equal(row.stockReconciliationRequired, undefined);
  assert.equal(row.stockShipmentId, 'box');
  assert.equal(row.orderDate, orderDate);
});

test('unavailable or inconsistent reverse evidence never settles an earlier dispute', async () => {
  for (const body of [
    new Response(null, { status: 403 }),
    empty,
    page(returning, returning),
    page({ ...returning, quantity: 2 }),
    page({ ...returning, orderId: 'other' }),
    page({ ...returning, locationId: 'elsewhere' }),
    page({ ...returning, serviceProfile: 'FBF' }),
    page({ ...returning, status: 'cancelled' }),
    page({ ...returning, type: 'customer_return' }),
    page({ ...returning, shipmentStatus: 'unknown' }),
    { returnItems: [returning] },
    ...[
      'https://other.example/sellers/v2/returns?next_token=x',
      '/sellers/v3/shipments?next_token=x',
      '?source=customer_return&next_token=last',
      '?next_token=repeat',
      '?locationId=other&next_token=x',
      '?status=cancelled&next_token=last',
      '?next_token=first&next_token=last',
    ].map((nextUrl) => ({ ...page(returning), hasMore: true, nextUrl })),
  ]) {
    const s = fixture([exact(original, 'RETURN_REQUESTED')], empty, body);
    const results = await s.client.reconcileStockOrders(token, [original], []);
    assert.deepEqual(results, [original]);
    assert.ok(s.calls.every((url) => url.origin === 'https://api.flipkart.net'));
    assert.ok(s.calls.length <= 4);
  }
});

test('partial, duplicate, conflicting or out-of-scope exact lines retain their prior protection', async () => {
  const row = exact(original, 'RETURN_REQUESTED');
  for (const shipments of [
    [],
    [row, row],
    [{ ...row, shipmentType: 'EXPRESS' }],
    [{ ...row, hold: true }],
    [exact({ ...original, orderId: 'other' }, 'RETURN_REQUESTED')],
    [exact({ ...original, stockShipmentId: 'other' }, 'RETURN_REQUESTED')],
    [exact({ ...original, sku: 'TYRE' }, 'RETURN_REQUESTED')],
    [exact({ ...original, orderDate: now }, 'RETURN_REQUESTED')],
    [{ ...row, orderItems: [{ ...row.orderItems[0], is_replacement: undefined }] }],
    [{ ...row, orderItems: [{ ...row.orderItems[0], serviceProfile: 'FBF' }] }],
  ]) {
    const s = fixture(shipments, empty, page(returning));
    assert.deepEqual(await s.client.reconcileStockOrders(token, [original], []), [original]);
  }
  const s = fixture([row], empty, page(returning));
  assert.deepEqual(await s.client.reconcileStockOrders(token, [original], [held]), [original]);
});

test('a cancelled replacement needs an explicit replacement flag, earlier pre-pickup evidence and no reverse movement', async () => {
  for (const [prior, second, source] of [
    [{ ...held, stockDispatchObserved: true }, exact(held, 'CANCELLED', true), empty],
    [held, exact(held, 'CANCELLED'), empty],
    [held, { ...exact(held, 'CANCELLED', true), hold: true }, empty],
    [held, exact(held, 'CANCELLED', true), page({ ...returning, orderItemId: 'other' })],
    [held, exact(held, 'CANCELLED', true), new Response(null, { status: 429 })],
  ] as const) {
    const s = fixture([exact(original, 'DELIVERED'), second], page(cancelled), source);
    const rows = await s.client.reconcileStockOrders(token, [delivered], [prior]);
    assert.equal(
      rows.some((row) => row.stockReplacementCancelled),
      false,
    );
  }
});

test('a supplemental outage still captures an additional outstanding replacement without releasing a disputed original', async () => {
  const s = fixture(
    [exact(original, 'RETURN_REQUESTED'), exact(held, 'READY_TO_DISPATCH', true)],
    new Response(null, { status: 429 }),
  );
  const [first, second] = await s.client.reconcileStockOrders(token, [original], []);
  assert.deepEqual(first, original);
  assert.equal(second.stockReplacement, true);
  assert.equal(second.stockDisposition, 'uncertain');
  assert.equal(second.billingPreDispatchWithoutCourierReturn, undefined);
});

test('a completed replacement return retains shipment-scoped flags without confirming physical receipt', async () => {
  const child: FlipkartBillingOrder = {
    ...held,
    stockReplacement: true,
    marketplaceHold: false,
    marketplaceStatus: 'RETURNED',
    stockDispatchObserved: true,
  };
  const s = fixture(
    [exact(child, 'RETURNED', true)],
    empty,
    page({ ...returning, orderItemId: 'other', status: 'completed', shipmentStatus: 'delivered' }),
  );
  const [row] = await s.client.reconcileStockOrders(token, [child], []);
  assert.equal(row.stockConfirmedReturn, true);
  assert.equal(row.stockReplacement, true);
  assert.equal(row.stockReturnVerified, true);
  assert.equal('sellableReturnToken' in row, false);
  const parts = [shipmentEvidence(row, 'child-a'), shipmentEvidence(row, 'child-b')];
  const summary = summarizeShipments({ ...row, quantity: 2 }, parts);
  assert.equal(summary.stockConfirmedReturn, true);
  assert.equal(summary.stockReplacement, true);
  assert.equal(summary.shipments?.[0].stockConfirmedReturn, true);
});

test('a batch reads both return sources once and keeps a shipped replacement separate from the original', async () => {
  const other: FlipkartBillingOrder = {
    ...delivered,
    stockReturnObserved: true,
    orderId: 'another',
    orderItemId: 'third',
    stockShipmentId: 'third-box',
  };
  const child = exact(held, 'SHIPPED', true);
  const s = fixture(
    [
      exact(original, 'RETURN_REQUESTED'),
      { ...child, orderItems: [{ ...child.orderItems[0], courierReturn: false }] },
      exact(other, 'DELIVERED'),
    ],
    page({ ...cancelled, orderId: 'another', orderItemId: 'third', returnId: 'cancelled' }),
    page(returning),
  );
  const [first, second, replacement] = await s.client.reconcileStockOrders(
    token,
    [original, other],
    [],
  );
  assert.equal(s.calls.length, 3);
  assert.equal(s.calls[0].searchParams.get('orderIds'), 'order,another');
  assert.equal(first.stockConfirmedReturn, true);
  assert.equal(second.stockCancelledReturn, true);
  assert.equal(replacement.stockReplacementVerified, true);
  assert.equal(replacement.stockDispatchObserved, true);
  assert.equal(replacement.stockDisposition, 'uncertain');
  assert.equal(replacement.postDispatchWithoutCourierReturn, undefined);
});

test('a newly found replacement with a return stays protected until its own return is verified', async () => {
  for (const complete of [true, false]) {
    const s = fixture(
      [exact(original, 'RETURN_REQUESTED'), exact(held, 'RETURN_REQUESTED', true)],
      page({ ...returning, type: 'customer_return' }),
      complete ? page({ ...returning, orderItemId: 'other', returnId: 'separate' }) : empty,
    );
    const [first, second] = await s.client.reconcileStockOrders(token, [original], []);
    assert.equal(first.stockConfirmedReturn, true);
    assert.equal(second.stockReplacement, true);
    assert.equal(second.stockReturnObserved, true);
    assert.equal(second.stockConfirmedReturn, complete ? true : undefined);
    assert.equal(second.stockReconciliationRequired, complete ? undefined : true);
    assert.equal(second.stockDisposition, 'uncertain');
  }
});

test('unproven exact cancellations and unknown replacement states remain visible through later forward observations', async () => {
  const child = exact(held, 'CANCELLED', true);
  const customer = page({ ...returning, type: 'customer_return' });
  const reverse = page({ ...returning, orderItemId: 'other', returnId: 'separate' });
  const parent = exact(original, 'RETURN_REQUESTED');
  for (const [detail, courier] of [
    [child, empty],
    [child, reverse],
    [child, new Response(null, { status: 503 })],
    [{ ...child, hold: true }, empty],
    [exact(held, 'IN_REVIEW', true), empty],
  ] as const) {
    const s = fixture([parent, detail], customer, courier);
    const [, disputed] = await s.client.reconcileStockOrders(token, [original], []);
    assert.equal(disputed.stockReplacement, true);
    assert.equal(disputed.stockReplacementCancelled, undefined);
    assert.equal(disputed.stockReplacementVerified, undefined);
    assert.equal(disputed.stockDisposition, 'uncertain');
    assert.equal(disputed.stockReconciliationRequired, true);
    assert.equal(disputed.marketplaceHold, detail.hold);
    if (courier === reverse) assert.equal(disputed.stockReturnObserved, true);
    const retry = fixture([parent, exact(held, 'READY_TO_DISPATCH', true)], customer);
    const [, later] = await retry.client.reconcileStockOrders(token, [original], [disputed]);
    assert.equal(later.stockReplacementVerified, undefined);
    assert.equal(later.stockReconciliationRequired, true);
  }
});

test('an exact replacement with an unproven cancellation supersedes a search cancellation or earlier active evidence', async () => {
  const ordinary: FlipkartBillingOrder = {
    ...held,
    marketplaceHold: false,
    marketplaceStatus: 'CANCELLED',
    eligibilityUnverified: undefined,
    stockDisposition: 'cancelled',
  };
  const active: FlipkartBillingOrder = {
    ...held,
    marketplaceHold: false,
    marketplaceStatus: 'READY_TO_DISPATCH',
    stockReplacement: true,
    stockReplacementVerified: true,
    billingPreDispatchWithoutCourierReturn: true,
  };
  for (const observed of [[], [ordinary]]) {
    const s = fixture(
      [exact(original, 'DELIVERED'), exact(held, 'CANCELLED', true)],
      page(cancelled),
      new Response(null, { status: 429 }),
    );
    const [, child] = await s.client.reconcileStockOrders(
      token,
      [delivered, ...observed],
      [active],
    );
    assert.equal(child.stockReplacement, true);
    assert.equal(child.stockReplacementCancelled, undefined);
    assert.equal(child.stockReplacementVerified, undefined);
    assert.equal(child.billingPreDispatchWithoutCourierReturn, undefined);
    assert.equal(child.stockDisposition, 'uncertain');
    assert.equal(child.stockReconciliationRequired, true);
    assert.equal(child.stockReplacementCancellationPending, true);
    for (const moved of [false, true]) {
      const retry = fixture(
        [exact(original, 'DELIVERED'), exact(held, 'CANCELLED', true)],
        page(cancelled),
      );
      const [, saved] = await retry.client.reconcileStockOrders(
        token,
        [delivered],
        [moved ? { ...child, stockDispatchObserved: true } : child],
      );
      assert.equal(!!saved.stockReplacementCancelled, !moved);
      assert.equal(saved.stockReplacementCancellationPending, undefined);
    }
  }
});

test('open returns use 90 India dates across both sources and do not expose private fields', async () => {
  const customer = {
    ...returning,
    type: 'customer_return',
    returnId: 'customer',
    createdDate: '2026-12-24T12:30:00',
  };
  const courier = {
    ...returning,
    createdDate: '2026-09-26T18:30:00Z',
    orderDate: '2026-08-01T00:00:00Z',
  };
  const s = fixture(
    [],
    page(customer, cancelled),
    page(
      { ...courier, returnId: 'courier' },
      { ...courier, returnId: 'done', status: 'completed' },
    ),
  );
  const result = await s.client.readOpenReturns(token);
  assert.deepEqual(
    result.items.map((item) => item.returnId),
    ['customer', 'courier'],
  );
  assert.equal(result.items[0].createdDate, '2026-12-24T07:00:00.000Z');
  assert.equal(s.calls.length, 2);
  assert.ok(
    s.calls.every((url) => url.searchParams.get('createdAfter') === '2026-09-26T18:30:00.000Z'),
  );
  assert.doesNotMatch(JSON.stringify(result), /comments|private details/);
  await assert.rejects(
    fixture([], page(customer), new Response(null, { status: 503 })).client.readOpenReturns(token),
  );
  await assert.rejects(fixture([], page(customer, customer)).client.readOpenReturns(token));
});

test('history keeps separate return IDs, even for one item, and uses exact forward details', async () => {
  const from = '2025-12-25T04:30:00.000Z';
  const customer = {
    ...cancelled,
    createdDate: from,
    orderDate: '2025-11-19T12:30:00',
    trackingId: 'tracking',
    courierName: 'Sample Carrier',
    sellerId: 'seller',
  };
  const s = fixture(
    [exact(original, 'RETURNED'), exact({ ...held, sku: 'NEW' }, 'RETURNED', true)],
    page(customer, {
      ...customer,
      returnId: 'retry',
      status: 'completed',
      createdDate: '2026-12-24T11:00:00',
      shipmentStatus: 'delivered',
    }),
    page({
      ...returning,
      orderItemId: held.orderItemId,
      returnId: 'replacement',
      createdDate: now,
    }),
  );
  const rows = await s.client.readReturnHistory(token, from, now);
  assert.deepEqual(
    rows.map((r) => [r.returnId, r.type, r.status, r.replacement, r.sku]),
    [
      ['replacement', 'courier_return', 'created', true, 'NEW'],
      ['retry', 'customer_return', 'completed', false, original.sku],
      ['reverse', 'customer_return', 'cancelled', false, original.sku],
    ],
  );
  assert.equal(rows[1].createdDate, '2026-12-24T05:30:00.000Z');
  assert.equal(rows[2].orderDate, '2025-11-19T07:00:00.000Z');
  assert.equal(rows[2].trackingId, 'tracking');
  assert.equal(rows[2].shipmentId, 'different-reverse-id');
  assert.equal(rows[2].shipmentStatus, 'start');
  assert.equal(rows[2].courierName, 'Sample Carrier');
  assert.equal(rows[2].sellerId, 'seller');
  assert.doesNotMatch(JSON.stringify(rows), /comments|private details/);
  assert.equal(s.calls.length, 3);
  for (const url of s.calls.slice(0, 2)) {
    assert.equal(url.searchParams.get('createdAfter'), from);
    assert.equal(url.searchParams.get('createdBefore'), now);
    assert.equal(url.searchParams.has('status'), false);
  }
  assert.equal(s.calls[2].searchParams.get('orderItemIds'), 'item,other');
});

test('return details use only the matching shipment for packages and product identity', async () => {
  const row = {
    ...returning,
    createdDate: now,
    updatedDate: '2026-12-25T10:00:00',
    expectedDate: '2026-12-29',
    reason: 'ORDER_CANCELLED',
    subReason: 'mind_changed',
  };
  const item = {
    ...exact(original, 'RETURNED').orderItems[0],
    fsn: 'VTETEST123456789',
    packageIds: ['a', 'b', 'c', 'd'],
  };
  const sibling = {
    ...item,
    orderItemId: 'other',
    packageIds: ['sibling'],
    fsn: 'VTEOTHER12345678',
  };
  const s = fixture([{ shipmentId: 'box', orderItems: [sibling, item] }], empty, page(row));
  const [result] = await s.client.readReturnHistory(token, orderDate, now);
  assert.equal(result.originalPackageCount, 4);
  assert.equal(result.originalQuantity, 1);
  assert.equal(result.fsn, item.fsn);
  assert.equal(result.updatedDate, now);
  assert.equal(result.expectedDate, '2026-12-29T00:00:00.000Z');
  assert.equal(result.reason, row.reason);
  assert.equal(result.subReason, row.subReason);
  assert.doesNotMatch(JSON.stringify(result), /private details/);
  assert.equal(s.calls.length, 3);
  const noSku = fixture(
    [{ shipmentId: 'box', orderItems: [{ ...item, sku: null }] }],
    empty,
    page(row),
  );
  const [unlinked] = await noSku.client.readReturnHistory(token, orderDate, now);
  assert.equal(unlinked.fsn, undefined);
  assert.equal(unlinked.originalPackageCount, 4);
  for (const lines of [
    [{ ...item, packageIds: ['a', 'a'], fsn: 'bad&pid=other' }],
    [item, { ...item, fsn: sibling.fsn }],
    [{ ...item, orderId: 'another' }],
  ]) {
    const bad = fixture(
      lines.map((line, i) => ({ shipmentId: String(i), orderItems: [line] })),
      empty,
      page({ ...row, expectedDate: 'unknown' }),
    );
    const [observed] = await bad.client.readReturnHistory(token, orderDate, now);
    assert.equal(observed.originalPackageCount, undefined);
    assert.equal(observed.fsn, undefined);
    assert.equal(observed.expectedDate, undefined);
  }
});

test('return history keeps the exact order-item selling price once across split shipments', async () => {
  const item = {
    ...exact(original, 'RETURNED').orderItems[0],
    priceComponents: { sellingPrice: 4123.45, totalPrice: 5000 },
  };
  const sibling = {
    ...exact(held, 'RETURNED', true).orderItems[0],
    priceComponents: { sellingPrice: 0 },
  };
  const row = { ...returning, createdDate: now, quantity: 2 };
  const s = fixture(
    [
      { shipmentId: 'first', orderItems: [sibling, item] },
      { shipmentId: 'second', orderItems: [item] },
    ],
    empty,
    page(row, { ...row, returnId: 'replacement', orderItemId: held.orderItemId, quantity: 1 }),
  );
  const rows = await s.client.readReturnHistory(token, orderDate, now);
  assert.equal(rows.find((r) => r.orderItemId === original.orderItemId)!.sellingPricePaise, 412345);
  assert.equal(rows.find((r) => r.orderItemId === held.orderItemId)!.sellingPricePaise, 0);
  assert.equal(s.calls.length, 3);
});

test('missing, invalid or disputed prices leave other return details intact', async () => {
  const item = exact(original, 'RETURNED', true).orderItems[0];
  for (const parts of [
    [undefined],
    [null],
    ['1200'],
    [{ totalPrice: 1200 }],
    [{ sellingPrice: '1200' }],
    [{ sellingPrice: -1 }],
    [{ sellingPrice: 1.001 }],
    [{ sellingPrice: 1200 }, undefined],
    [{ sellingPrice: 1200 }, { sellingPrice: 1201 }],
  ]) {
    const shipments = parts.map((priceComponents, i) => ({
      shipmentId: 'part-' + i,
      orderItems: [{ ...item, priceComponents }],
    }));
    const s = fixture(shipments, empty, page({ ...returning, createdDate: now }));
    const [row] = await s.client.readReturnHistory(token, orderDate, now);
    assert.equal(row.sellingPricePaise, undefined);
    assert.equal(row.sku, original.sku);
    assert.equal(row.replacement, true);
  }
});

test('numeric return pages keep the source and both creation dates', async () => {
  const client = new FlipkartBillingClient({
    request: async (input) => {
      const { searchParams } = new URL(String(input));
      if (searchParams.has('orderItemIds')) return Response.json({ shipments: [] });
      assert.equal(searchParams.get('createdAfter'), orderDate);
      assert.equal(searchParams.get('createdBefore'), now);
      const type = searchParams.get('source');
      const row = { ...returning, type, createdDate: now };
      if (searchParams.has('page') || searchParams.has('offset')) {
        if (type === 'customer_return') assert.equal(searchParams.get('page'), '2');
        else assert.equal(searchParams.get('offset'), '25');
        return Response.json(page({ ...row, returnId: type + '-second' }));
      }
      return Response.json({
        ...page({ ...row, returnId: type + '-first' }),
        hasMore: true,
        nextUrl: type === 'customer_return' ? '?page=2' : '?offset=25',
      });
    },
  });
  const result = await client.readReturnHistory(token, orderDate, now);
  assert.deepEqual(result.map((row) => row.returnId).sort(), [
    'courier_return-first',
    'courier_return-second',
    'customer_return-first',
    'customer_return-second',
  ]);
});

test('forward details must agree with the seller, including on split shipments', async () => {
  const row = { ...returning, createdDate: now };
  const sale = exact(original, 'RETURNED', true);
  const first = { ...sale, sellerId: 'A' };
  const second = {
    orderItems: [{ ...sale.orderItems[0], sellerId: 'B', priceComponents: { sellingPrice: 12 } }],
  };
  const known = fixture([second], empty, page(row));
  const [withoutSeller] = await known.client.readReturnHistory(token, orderDate, now, 'A');
  assert.equal(withoutSeller.sku, undefined);
  assert.equal(withoutSeller.replacement, undefined);
  assert.equal(withoutSeller.sellingPricePaise, undefined);

  const other = {
    ...cancelled,
    createdDate: now,
    returnId: 'other',
    orderItemId: held.orderItemId,
    sellerId: 'A',
  };
  const fromFeed = fixture([second, exact(held, 'RETURNED')], page(other), page(row));
  const rows = await fromFeed.client.readReturnHistory(token, orderDate, now, null);
  assert.deepEqual(
    rows.map((r) => [r.returnId, r.sku, r.replacement]),
    [
      ['other', held.sku, false],
      ['reverse', undefined, undefined],
    ],
  );

  const split = fixture([first, second], empty, page(row));
  assert.deepEqual(await split.client.readReturnHistory(token, orderDate, now), [withoutSeller]);
  const matched = fixture([second], empty, page(row));
  const [identified] = await matched.client.readReturnHistory(token, orderDate, now, 'B');
  assert.equal(identified.sku, original.sku);
  assert.equal(identified.replacement, true);
  assert.equal(identified.sellingPricePaise, 1200);
});

test('conflicting shipment sellers across batches discard earlier details for an unidentified seller', async () => {
  const customers = Array.from({ length: 25 }, (_, i) => ({
    ...cancelled,
    returnId: 'return-' + i,
    orderItemId: 'item-' + i,
    createdDate: now,
  }));
  const courier = { ...returning, createdDate: now };
  const batches: string[][] = [];
  const client = new FlipkartBillingClient({
    request: async (input) => {
      const { searchParams } = new URL(String(input));
      const ids = searchParams.get('orderItemIds')?.split(',');
      if (!ids)
        return Response.json(
          searchParams.get('source') === 'customer_return' ? page(...customers) : page(courier),
        );
      batches.push(ids);
      const orderItems = ids.map((orderItemId) => ({
        orderId: original.orderId,
        orderItemId,
        sellerId: orderItemId === courier.orderItemId ? 'B' : 'A',
        sku: original.sku,
        isReplacement: false,
        priceComponents: { sellingPrice: 12 },
      }));
      return Response.json({ shipments: [{ orderItems }] });
    },
  });
  const rows = await client.readReturnHistory(token, orderDate, now, null);
  assert.deepEqual(batches, [customers.map((row) => row.orderItemId), [courier.orderItemId]]);
  assert.equal(rows.length, 26);
  for (const row of rows) {
    assert.equal(row.sku, undefined);
    assert.equal(row.replacement, undefined);
    assert.equal(row.sellingPricePaise, undefined);
  }
});

test('a mismatched return seller reaches the register without forward lookups', async () => {
  const row = { ...returning, createdDate: now, sellerId: 'B' };
  const s = fixture([exact(original, 'RETURNED', true)], empty, page(row));
  const [result] = await s.client.readReturnHistory(token, orderDate, now, 'A');
  assert.equal(result.sellerId, 'B');
  assert.equal(result.sku, undefined);
  assert.equal(s.calls.length, 2);
});

test('return read failures expose the HTTP status for the seller service', async () => {
  for (const status of [401, 403, 429, 503]) {
    const s = fixture([], new Response(null, { status }));
    await assert.rejects(s.client.readReturnHistory(token, orderDate, now), { httpStatus: status });
  }
});

test('a custom interval filters by return creation and survives absent shipment details', async () => {
  const date = '2023-01-05T00:00:00.000Z';
  const item = {
    returnId: 'old',
    orderId: original.orderId,
    orderItemId: original.orderItemId,
    createdDate: date,
    quantity: 2,
    type: 'courier_return',
    status: 'completed',
  };
  const before = { ...item, returnId: 'before', createdDate: '2023-01-04T23:59:59.999Z' };
  const after = { ...item, returnId: 'after', createdDate: '2023-01-05T00:00:00.001Z' };
  const sale = exact(original, 'RETURNED');
  const wrongOrder = {
    ...sale.orderItems[0],
    orderId: 'wrong',
    priceComponents: { sellingPrice: 12 },
  };
  for (const shipments of [
    [],
    [exact(held, 'RETURNED', true)],
    [{ orderItems: [wrongOrder] }],
    [sale, exact(original, 'RETURNED', true)],
    [sale, exact({ ...original, sku: 'OTHER' }, 'RETURNED')],
    [{ orderItems: [{ ...sale.orderItems[0], isReplacement: true }] }],
  ]) {
    const s = fixture(shipments, empty, page(before, item, after));
    assert.deepEqual(await s.client.readReturnHistory(token, date, date), [item]);
  }
});

test('one failed shipment batch leaves its returns intact and later batches can still match', async () => {
  const rows = Array.from({ length: 26 }, (_, i) => ({
    ...returning,
    returnId: 'return-' + i,
    orderItemId: 'item-' + i,
    createdDate: now,
  }));
  const batches: string[][] = [];
  const client = new FlipkartBillingClient({
    request: async (input) => {
      const url = new URL(String(input));
      if (url.searchParams.has('orderItemIds')) {
        batches.push(url.searchParams.get('orderItemIds')!.split(','));
        if (batches.length === 1) return new Response(null, { status: 503 });
        const item = { orderId: 'order', orderItemId: 'item-25', isReplacement: true };
        return Response.json({ shipments: [{ orderItems: [item] }] });
      }
      if (url.searchParams.get('source') === 'customer_return') return Response.json(empty);
      if (url.searchParams.has('pageToken')) return Response.json(page(rows[25]));
      return Response.json({
        ...page(...rows.slice(0, 25)),
        hasMore: true,
        nextUrl: '?pageToken=next',
      });
    },
  });
  const result = await client.readReturnHistory(token, orderDate, now);
  assert.equal(result.length, 26);
  assert.deepEqual(
    batches.map((batch) => batch.length),
    [25, 1],
  );
  assert.deepEqual(
    result.filter((row) => row.replacement !== undefined).map((row) => row.returnId),
    ['return-25'],
  );
});

test('invalid ranges or incomplete reverse history fail before any shipment lookup', async () => {
  const customer = { ...cancelled, sellerId: 'seller', createdDate: now };
  const courier = { ...returning, returnId: 'second', sellerId: 'seller', createdDate: now };
  const invalid = fixture([]);
  await assert.rejects(invalid.client.readReturnHistory(token, now, orderDate));
  assert.equal(invalid.calls.length, 0);
  for (const body of [
    new Response(null, { status: 503 }),
    page({ ...courier, returnId: customer.returnId }),
    page({ ...courier, sellerId: 'different' }),
    page({ ...courier, quantity: 0 }),
    page({ ...courier, status: 'unknown' }),
    page({ ...courier, orderId: '' }),
    page({ ...courier, createdDate: 'invalid' }),
    { ...page(courier), hasMore: true, nextUrl: '?page=2&createdAfter=other' },
    { ...page(courier), hasMore: true, nextUrl: '?offset=-1' },
    { ...page(courier), hasMore: true, nextUrl: '?offset=25&page=' },
    { ...page(courier), hasMore: true, nextUrl: 'https://other.example/?pageToken=next' },
  ]) {
    const s = fixture([], page(customer), body);
    await assert.rejects(s.client.readReturnHistory(token, orderDate, now));
    assert.equal(s.calls.length, 2);
  }
});

test('opaque return pages are recovered using complete shorter windows and matching overlap', async () => {
  const edge = { ...returning, createdDate: '2026-11-10T03:30:00Z' };
  const newest = { ...edge, returnId: 'omitted', createdDate: '2026-12-24T12:30:00Z' };
  let conflict = false;
  const client = new FlipkartBillingClient({
    now: () => Date.parse(now),
    request: async (input) => {
      const url = new URL(String(input));
      assert.equal(url.pathname, '/sellers/v2/returns');
      if (url.searchParams.get('source') === 'customer_return') return Response.json(empty);
      const start = Date.parse(url.searchParams.get('createdAfter')!);
      const end = Date.parse(url.searchParams.get('createdBefore')!);
      if (end - start > 50 * 86_400_000)
        return Response.json({ ...page(edge), hasMore: true, nextUrl: '/returns/search/opaque' });
      return Response.json(
        end === Date.parse(now)
          ? page({ ...edge, quantity: conflict ? 2 : 1 }, newest)
          : page(edge),
      );
    },
  });
  assert.deepEqual(
    (await client.readOpenReturns(token)).items.map((o) => o.returnId),
    ['omitted', 'reverse'],
  );
  conflict = true;
  await assert.rejects(client.readOpenReturns(token));
});

test('a fresh import finds completed siblings through either return feed and keeps older completed sales outside tracking', async () => {
  const from = '2026-12-05T00:00:00Z';
  const older = {
    ...original,
    orderDate: '2026-12-04T12:00:00Z',
    orderItemId: 'earlier',
    stockShipmentId: 'earlier-box',
  };
  const second = {
    ...original,
    orderId: 'courier-order',
    orderItemId: 'courier-item',
    stockShipmentId: 'courier-box',
  };
  const client = new FlipkartBillingClient({
    request: async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/filter')) return Response.json({ shipments: [], hasMore: false });
      if (url.pathname.endsWith('/returns'))
        return Response.json(
          url.searchParams.get('source') === 'customer_return'
            ? page({ ...returning, type: 'customer_return' })
            : page({
                ...returning,
                orderId: second.orderId,
                orderItemId: second.orderItemId,
                returnId: 'courier',
              }),
        );
      assert.deepEqual(url.searchParams.get('orderIds')?.split(',').sort(), [
        'courier-order',
        'order',
      ]);
      return Response.json({
        shipments: [
          exact(original, 'RETURN_REQUESTED'),
          exact(held, 'CANCELLED', true),
          exact(older, 'DELIVERED'),
          exact(second, 'RETURN_REQUESTED'),
        ],
      });
    },
  });
  let partial = false;
  const stock = await client.readStockOrders(token, from, now, false, false, [], () => {
    partial = true;
  });
  const billing = await client.readFulfilmentOrders(token, from, now, 'standard', false, [], () => {
    partial = true;
  });
  assert.equal(partial, false);
  for (const rows of [stock, billing])
    assert.deepEqual(rows.map((o) => o.orderItemId).sort(), ['courier-item', 'item', 'other']);
  assert.equal(stock.find((o) => o.orderItemId === 'other')?.stockDisposition, 'uncertain');
});

test('exact lookups route each seller shipment to its own fulfilment and exclude out-of-window siblings before billing', async () => {
  const s = fixture(
    [
      exact(original, 'RETURN_REQUESTED'),
      { ...exact(held, 'READY_TO_DISPATCH', true), shipmentType: 'SELF' },
      exact(
        {
          ...held,
          orderItemId: 'old',
          stockShipmentId: 'old-box',
          orderDate: '2026-12-01T00:00:00Z',
        },
        'READY_TO_DISPATCH',
        true,
      ),
      exact(
        {
          ...held,
          orderItemId: 'later',
          stockShipmentId: 'future-box',
          orderDate: '2026-12-26T00:00:00Z',
        },
        'READY_TO_DISPATCH',
        true,
      ),
    ],
    empty,
    page(returning),
  );
  const result = await s.client.reconcileStockOrders(
    token,
    [{ ...original, invoiceNumber: 'INV' }],
    [],
    true,
    { from: orderDate, to: now },
  );
  assert.deepEqual(
    result.map((order) => order.stockFulfilment),
    ['standard', 'selfShip'],
  );
  assert.equal(s.calls.filter((url) => url.pathname.endsWith('/invoices')).length, 1);
});

test('a customer return finds an older replacement missing from both searches without reopening the old sale', async () => {
  const from = '2026-12-10T00:00:00.000Z';
  let status = 'APPROVED';
  let reportReturn = true;
  const client = new FlipkartBillingClient({
    now: () => Date.parse(now),
    request: async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/filter')) return Response.json({ shipments: [], hasMore: false });
      if (url.pathname.endsWith('/returns'))
        return Response.json(
          reportReturn && url.searchParams.get('source') === 'customer_return'
            ? page({ ...returning, type: 'customer_return' })
            : empty,
        );
      assert.equal(url.searchParams.get('orderIds'), 'order');
      return Response.json({
        shipments: [exact(original, 'DELIVERED'), exact(held, status, true)],
      });
    },
  });
  const stock = await client.readStockOrders(token, from, now, false, false, []);
  const billing = await client.readFulfilmentOrders(token, from, now, 'standard', false, []);
  assert.deepEqual(stock, billing);
  assert.deepEqual(
    stock.map((row) => row.orderItemId),
    ['other'],
  );
  assert.equal(stock[0].outstandingFrom, from);
  const verified = await client.reconcileStockOrders(token, stock, [], false, { from, to: now });
  assert.equal(verified[0].stockReplacementVerified, true);
  assert.equal(verified[0].outstandingFrom, from);
  reportReturn = false;
  status = 'DELIVERED';
  const later = await client.readStockOrders(token, from, now, false, false, verified);
  assert.deepEqual(
    later.map((o) => [o.orderItemId, o.marketplaceStatus]),
    [['other', 'DELIVERED']],
  );
  assert.deepEqual(await client.readStockOrders(token, from, now, false, false, []), []);
});

test('a pre-tracking parent supports only a verified replacement cancellation', async () => {
  const from = '2026-12-10T00:00:00.000Z';
  const active = {
    ...held,
    marketplaceHold: false,
    stockReplacement: true as const,
    outstandingFrom: from,
  };
  for (const rows of [page(cancelled), empty, page({ ...cancelled, quantity: 2 })]) {
    const s = fixture([exact(original, 'DELIVERED'), exact(held, 'CANCELLED', true)], rows);
    const result = await s.client.reconcileStockOrders(token, [], [active], false, {
      from,
      to: now,
    });
    assert.deepEqual(
      result.map((o) => o.orderItemId),
      ['other'],
    );
    assert.equal(!!result[0].stockReplacementCancelled, rows.returnItems[0] === cancelled);
  }
});

test('a completed sibling alone cannot verify a missing carried shipment or a returned item', async () => {
  const from = '2026-12-10T00:00:00.000Z';
  const carried = { ...held, marketplaceHold: false, outstandingFrom: from };
  for (const source of ['carried', 'return']) {
    for (const detail of ['missing', 'wrong-shipment', 'complete']) {
      const client = new FlipkartBillingClient({
        now: () => Date.parse(now),
        request: async (input) => {
          const url = new URL(String(input));
          if (url.pathname.endsWith('/filter'))
            return Response.json({ shipments: [], hasMore: false });
          if (url.pathname.endsWith('/returns'))
            return Response.json(
              source === 'return' && url.searchParams.get('source') === 'courier_return'
                ? page({ ...returning, orderItemId: held.orderItemId })
                : empty,
            );
          const shipments = [exact(original, 'DELIVERED')];
          if (detail !== 'missing')
            shipments.push(
              exact(
                {
                  ...held,
                  stockShipmentId: detail === 'complete' ? held.stockShipmentId : 'new-shipment',
                },
                'SHIPPED',
              ),
            );
          return Response.json({ shipments });
        },
      });
      const previous = source === 'carried' ? [carried] : [];
      const expected =
        detail === 'missing' || (source === 'carried' && detail === 'wrong-shipment');
      let stockPartial = false;
      const stock = await client.readStockOrders(token, from, now, false, false, previous, () => {
        stockPartial = true;
      });
      let billingPartial = false;
      const billing = await client.readFulfilmentOrders(
        token,
        from,
        now,
        'standard',
        false,
        previous,
        () => {
          billingPartial = true;
        },
      );
      assert.equal(stockPartial, expected, source + ' ' + detail);
      assert.equal(billingPartial, expected, source + ' ' + detail);
      assert.deepEqual(stock, billing);
      assert.deepEqual(
        stock.map((row) => row.orderItemId),
        detail === 'missing' ? [] : [held.orderItemId],
      );
    }
  }
});

test('an exact family lookup keeps an active older sibling and excludes its completed original', async () => {
  const from = '2026-12-10T00:00:00.000Z';
  const client = new FlipkartBillingClient({
    now: () => Date.parse(now),
    request: async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/filter')) return Response.json({ shipments: [], hasMore: false });
      if (url.pathname.endsWith('/returns'))
        return Response.json(page({ ...returning, type: 'customer_return' }));
      return Response.json({ shipments: [exact(original, 'DELIVERED'), exact(held, 'SHIPPED')] });
    },
  });
  const result = await client.readStockOrders(token, from, now, false, false, []);
  assert.deepEqual(
    result.map((row) => [row.orderItemId, row.outstandingFrom]),
    [['other', from]],
  );
});

test('a failed next page still discovers replacements, flags partial counts and preserves the processing time', async () => {
  const from = '2026-12-10T00:00:00.000Z';
  const client = new FlipkartBillingClient({
    now: () => Date.parse(now),
    request: async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/filter')) return Response.json({ shipments: [], hasMore: false });
      if (url.pathname.endsWith('/returns')) {
        if (url.searchParams.has('pageToken')) return new Response(null, { status: 503 });
        return Response.json({
          ...page({ ...returning, type: 'customer_return' }),
          hasMore: true,
          nextUrl: '/sellers/v2/returns?pageToken=next',
        });
      }
      return Response.json({
        shipments: [{ ...exact(held, 'APPROVED', true), dispatchAfterDate: '2026-12-26T10:00:00' }],
      });
    },
  });
  let warned = false;
  const orders = await client.readStockOrders(token, from, now, false, false, [], () => {
    warned = true;
  });
  assert.equal(warned, true);
  assert.deepEqual(
    orders.map((o) => o.orderItemId),
    ['other'],
  );
  assert.equal(orders[0].dispatchAfterDate, '2026-12-26T04:30:00.000Z');
});

test('a failed undated queue or invalid extra shipment warns without losing a dated sale', async () => {
  const from = '2026-12-05T00:00:00Z';
  for (const failure of ['queue', 'malformed', 'conflict']) {
    const client = new FlipkartBillingClient({
      request: async (input, options) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/returns'))
          return Response.json(
            url.searchParams.get('source') === 'courier_return' ? page(returning) : empty,
          );
        const sale = exact(original, 'APPROVED');
        if (url.pathname.endsWith('/shipments')) {
          const extra = exact(failure === 'conflict' ? original : held, 'APPROVED');
          extra.orderItems[0].quantity = failure === 'conflict' ? 2 : 0;
          return Response.json({ shipments: failure === 'queue' ? [sale] : [sale, extra] });
        }
        const { filter } = JSON.parse(String(options?.body));
        const match =
          filter.type === 'preDispatch' && !filter.hold && filter.shipmentTypes[0] === 'NORMAL';
        if (match && !filter.orderDate && failure === 'queue')
          return new Response(null, { status: 503 });
        return Response.json({
          shipments: match && filter.orderDate ? [sale] : [],
          hasMore: false,
        });
      },
    });
    let warned = false;
    const scan = () =>
      client.readStockOrders(token, from, now, false, false, [], () => {
        warned = true;
      });
    if (failure === 'conflict') await assert.rejects(scan());
    else {
      assert.deepEqual(
        (await scan()).map((row) => row.orderItemId),
        ['item'],
      );
      assert.equal(warned, true);
    }
  }
});

test('older held, approved and shipped items are read once without a placement filter and never via the billing preview', async () => {
  const from = '2026-12-10T00:00:00.000Z';
  const observed = new Set<string>();
  const client = new FlipkartBillingClient({
    request: async (input, options) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/returns')) return Response.json(empty);
      if (url.pathname.endsWith('/shipments')) return Response.json({ shipments: [] });
      const { filter } = JSON.parse(String(options?.body));
      const shipments = [];
      if (!filter.orderDate && filter.shipmentTypes[0] === 'NORMAL') {
        observed.add(filter.type + String(filter.hold ?? filter.states[0]));
        const status = filter.type === 'preDispatch' ? 'APPROVED' : filter.states[0];
        const id = filter.hold ? 'held' : status;
        shipments.push({
          ...exact({ ...original, orderItemId: id, stockShipmentId: id }, status),
          hold: !!filter.hold,
        });
        if (filter.type === 'postDispatch')
          shipments.push(exact({ ...original, orderItemId: 'ended' }, 'DELIVERED'));
      }
      return Response.json({ shipments, hasMore: false });
    },
  });
  const rows = await client.readStockOrders(token, from, now, false, false, []);
  assert.deepEqual(rows.map((o) => o.orderItemId).sort(), [
    'APPROVED',
    'PICKUP_COMPLETE',
    'SHIPPED',
    'held',
  ]);
  assert.equal(observed.size, 4);
  assert.equal(rows.find((o) => o.orderItemId === 'held')?.marketplaceHold, true);
  assert.deepEqual(await client.readOrders(token, from, now), []);
});
