import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  FlipkartBillingClient,
  summarizeShipments,
  type FlipkartBillingOrder,
} from '../../src/adapters/flipkart-billing.js';
import type { TallySalesBill } from '../../src/adapters/tally.js';
import { BillLookupService } from '../../src/server/bill-lookup.js';
import { saleDay } from '../../src/server/billing-matcher.js';
import { BillingService, type BillingSources } from '../../src/server/billing-service.js';
import { requireStockSource } from '../../src/server/proposals.js';
import {
  expirePackageSuggestions,
  updateInventoryObservations,
} from '../../src/server/marketplace-catalog.js';
import { ScheduledOrderReadBatch } from '../../src/server/scheduled-order-reads.js';
import { StockAvailabilityService } from '../../src/server/stock-availability.js';
import { TrackedBillingService } from '../../src/server/tracked-billing.js';
import {
  billingFulfilments,
  type BillingFulfilment,
  type BillLookup,
  type BillingReport,
  type BillingPreviewPeriod,
  type BillingWorkspace,
  type MarketplaceOrderLookup,
  type OrderReference,
  type OrderConflictReview,
  type TrackedBillHistory,
  type TrackedBillPage,
} from '../../src/shared/billing-contracts.js';
import { ConnectorUnavailableError } from '../../src/shared/connector.js';
import { marketplaceData } from '../support/marketplace-fixture.js';
import { serverFixture } from '../support/server-fixture.js';

function fixture(
  t: TestContext,
  initiallyMapped = true,
  mode: 'tracked' | 'verify deductions' | 'initial setup' = 'tracked',
  reference: OrderReference = 'orderId',
) {
  const { store, service } = serverFixture(t, 'live');
  const companyId = 'tally:local',
    accountId = 'seller';
  const now = new Date().toISOString();
  const setup = marketplaceData(accountId);
  store.updateMarketplace((market, state) => {
    market.accounts.push(...setup.accounts);
    market.listings.push(...setup.listings);
    state.accounts.push({
      id: accountId,
      name: 'Seller',
      marketplace: 'flipkart',
      status: 'not-connected',
    });
    state.companies.push({
      id: companyId,
      name: 'Books',
      source: 'tally',
      automation: false,
      lastSuccess: now,
    });
    state.items.push({
      id: 'tyre',
      companyId,
      externalId: 'external-tyre',
      name: 'Tyre',
      brand: '',
      unit: 'ea',
      physical: 10,
      version: 1,
      observedAt: now,
      lowStockThreshold: 1,
      keepBackUnits: 0,
    });
    state.listings.push({
      id: 'mapped',
      accountId,
      sku: 'TYRE-PAIR',
      title: 'Pair',
      location: 'warehouse-1',
      itemId: initiallyMapped ? 'tyre' : null,
      packSize: 2,
      packSource: 'manual',
      packEvidence: 'seller',
      sourceScope: 'company',
      verified: true,
      observed: 5,
      observedAt: now,
      policy: 'auto',
      remaining: null,
      paused: false,
      version: 1,
    });
  });
  if (mode !== 'initial setup')
    store.updateBilling((data) =>
      data.rules.push({
        companyId,
        accountId,
        ledgerId: 'ledger',
        ledgerName: 'Ledger',
        field: 'reference',
        reference,
      }),
    );
  const calls: { group: BillingFulfilment; from: string; to: string }[] = [];
  const orders = new Map<BillingFulfilment, FlipkartBillingOrder[]>();
  const errors = new Set<BillingFulfilment>();
  const inaccessible = new Set<string>();
  const bills: TallySalesBill[] = [];
  const sources: BillingSources = {
    orders: {
      readOrders: async () => structuredClone(orders.get('standard') ?? []),
      readStockOrders: async () => assert.fail('billing must not run a stock scan'),
      readFulfilmentOrders: async (token, from, to, group) => {
        calls.push({ group, from, to });
        if (token !== accountId) return [];
        if (errors.has(group)) throw new Error('incomplete');
        return structuredClone(orders.get(group) ?? []);
      },
    },
    tally: () => ({
      listLedgers: async () => [],
      readStock: async () => assert.fail('billing must not read stock'),
      readSalesBills: async () => structuredClone(bills),
    }),
  };
  const access = async (id: string) => {
    if (inaccessible.has(id)) throw new Error('seller unavailable');
    return { token: id, verify: () => {} };
  };
  const availability = new StockAvailabilityService(store, sources, access);
  const { setupVersion } = availability.coverageCommand('/api/billing/coverage', {
    companyId,
    accountId,
  });
  if (mode !== 'initial setup')
    availability.coverageCommand('/api/billing/coverage/start', {
      setupVersion,
      companyId,
      accountId,
      fromDate: saleDay(now),
      confirmed: true,
    });
  const billing = new BillingService(store, sources);
  const makeLookup = () =>
    new BillLookupService(
      store,
      availability,
      billing,
      new TrackedBillingService(
        store,
        sources,
        access,
        mode === 'verify deductions' ? availability : undefined,
      ),
    );
  let lookup = makeLookup();
  const command = (path: string, values: Record<string, unknown> = {}) =>
    lookup.command('/api/billing/' + path, { companyId, ...values }, accountId);
  const history = (values: Record<string, unknown> = {}) =>
    command('tracked-bills', values) as Promise<TrackedBillHistory>;
  const preview = (reference: OrderReference = 'orderId', days: BillingPreviewPeriod = 7) => {
    const previewSources: BillingSources = {
      orders: sources.orders,
      tally: () => ({
        ...sources.tally(''),
        listLedgers: async () => [{ externalId: 'ledger', name: 'Ledger' }],
        readStock: async () => [],
      }),
    };
    return new BillingService(store, previewSources).command(
      '/api/billing/preview',
      {
        companyId,
        accountId,
        ledgerId: 'ledger',
        field: 'reference',
        reference,
        days,
      },
      async () => accountId,
      () => {},
      new TrackedBillingService(store, sources, access),
    ) as Promise<BillingReport>;
  };
  const sale = (orderItemId: string, orderId = orderItemId): FlipkartBillingOrder => ({
    orderItemId,
    orderId,
    sku: 'TYRE-PAIR',
    quantity: 1,
    orderDate: now,
    invoiceNumber: null,
    listingId: setup.listings[0].id,
    locationId: 'warehouse-1',
  });
  const voucher = (number: string, reference: string): TallySalesBill => ({
    externalId: 'voucher-' + number,
    number,
    reference,
    narration: '',
    date: saleDay(now),
    lines: [{ itemExternalId: 'external-tyre', unit: 'ea', quantity: 2 }],
  });
  return {
    store,
    service,
    stockStatus: () =>
      availability.coverageCommand('/api/billing/coverage', { companyId, accountId }),
    companyId,
    accountId,
    sources,
    calls,
    orders,
    errors,
    inaccessible,
    bills,
    command,
    history,
    preview,
    reopenLookup: () => {
      lookup = makeLookup();
    },
    sale,
    voucher,
  };
}

for (const protectedReturn of [false, true]) {
  test(`reviewing an old unmapped split conflict keeps the date and both journals (prior return: ${protectedReturn})`, async (t) => {
    const f = fixture(t, false);
    const one = {
      ...f.sale('split-history'),
      stockShipmentId: 'box-a',
      marketplaceStatus: 'APPROVED',
    };
    const split = summarizeShipments(
      { ...one, quantity: 2 },
      ['box-a', 'box-b'].map((shipmentId) => ({
        shipmentId,
        quantity: 1,
        marketplaceStatus: 'APPROVED',
        marketplaceHold: false,
        invoiceNumber: null,
      })),
    );
    f.orders.set('standard', [split]);
    let exactListingId: string | undefined = one.listingId;
    let exactFulfilment: BillingFulfilment = 'standard';
    let exactHold: boolean | undefined = false;
    f.sources.orders.readExactOrder = async () => ({
      orderId: one.orderId,
      checkedAt: new Date().toISOString(),
      items: split.shipments!.map((part) => ({
        ...one,
        listingId: exactListingId,
        fulfilment: exactFulfilment,
        shipmentId: part.shipmentId,
        marketplaceHold: part.shipmentId === 'box-a' ? exactHold : false,
        marketplaceStatus: 'APPROVED',
        quantity: part.quantity,
      })),
    });
    const original = {
      ...one,
      stockIdentityConflict: true as const,
      stockDisposition: 'uncertain' as const,
      eligibilityUnverified: true as const,
      ...(protectedReturn && {
        stockDispatchObserved: true as const,
        stockReturnObserved: true as const,
      }),
    };
    const coverage = f.store.readStockCoverage(f.companyId)!;
    coverage.orders.push({ accountId: f.accountId, order: original });
    f.store.saveStockCoverage(coverage);
    f.store.saveBillingOrderObservations(f.companyId, f.accountId, [
      { group: 'standard', order: original },
    ]);
    assert.equal((await f.history()).orders[0].canReviewConflict, true);
    const review = () =>
      f.command('review-order-conflict', {
        orderItemId: one.orderItemId,
      }) as Promise<OrderConflictReview>;
    const confirm = (reviewToken: string) =>
      f.command('review-order-conflict', {
        orderItemId: one.orderItemId,
        reviewToken,
        confirmed: true,
      });
    if (!protectedReturn) {
      exactListingId = undefined;
      await assert.rejects(review(), /did not verify the listing/);
      exactListingId = 'different-listing-same-sku';
      await assert.rejects(review(), /disagree/);
      exactListingId = one.listingId;
      exactHold = true;
      await assert.rejects(review(), /disagree/);
      const held = summarizeShipments(
        split,
        split.shipments!.map((part) => ({
          ...part,
          marketplaceHold: part.shipmentId === 'box-a',
        })),
      );
      f.orders.set('standard', [held]);
      assert.equal((await review()).shipments[0].marketplaceHold, true);
      exactHold = undefined;
      await assert.rejects(review(), /disagree/);
      exactHold = false;
      f.orders.set('standard', [split]);
      exactFulfilment = 'fbf';
      await assert.rejects(review(), /disagree/);
      f.orders.set('fbf', [split]);
      await assert.rejects(review(), /different fulfilment/);
      f.orders.set('standard', []);
      assert.equal(
        (await review()).retainsHold,
        true,
        'warehouse fulfilment cannot replace a historic stock reservation',
      );
      f.orders.set('fbf', []);
      f.orders.set('standard', [split]);
      exactFulfilment = 'standard';
    }
    const before = await review();
    assert.deepEqual(before.stockItems, []);
    assert.equal(before.retainsHold, protectedReturn);
    assert.equal(before.shipments.length, 2);
    assert.equal(
      f.store.readStockCoverage(f.companyId)!.orders[0].order.stockIdentityConflict,
      true,
    );
    f.errors.add('standard');
    await assert.rejects(confirm(before.reviewToken), /complete order and bill/);
    f.errors.clear();
    f.bills.push(f.voucher('NEW', 'reference'));
    await assert.rejects(confirm(before.reviewToken), /order or setup changed/);
    const approved = await review();
    await confirm(approved.reviewToken);
    f.reopenLookup();
    const current = f.store.readStockCoverage(f.companyId)!;
    assert.equal(current.from, coverage.from);
    assert.equal(current.orders.length, 1);
    const archived = f.store.readBillingOrders(
      f.companyId,
      f.accountId,
      coverage.from,
      new Date().toISOString(),
    );
    for (const saved of [current.orders[0].order, archived[0].order]) {
      if (protectedReturn) {
        assert.equal(saved.stockReturnObserved, true);
        assert.equal(saved.stockIdentityConflict, true);
        assert.equal(saved.stockConflictDestinations?.[0].sku, one.sku);
      } else {
        assert.equal(saved.stockIdentityConflict, undefined);
        assert.equal(saved.quantity, 2);
        assert.equal(saved.shipments?.length, 2);
      }
    }
    await assert.rejects(confirm(approved.reviewToken));
    assert.equal((await f.history()).orders[0].canReviewConflict, protectedReturn || undefined);
    assert.equal(
      f.store.read().activity.filter((event) => event.operation === 'Review order conflict').length,
      1,
    );
  });
}

for (const marketplaceStatus of ['SHIPPED', 'RETURNED']) {
  test(`a cancellation cannot release stock after a disputed listing was ${marketplaceStatus}`, async (t) => {
    const f = fixture(t);
    const original = {
      ...f.sale('conflicting-sale'),
      stockShipmentId: 'box',
      marketplaceStatus: 'APPROVED',
      marketplaceHold: false,
    };
    f.orders.set('standard', [original]);
    await f.history();
    f.orders.set('standard', [
      {
        ...original,
        listingId: 'other-listing',
        sku: 'OTHER-SKU',
        marketplaceStatus,
        stockDispatchObserved: true,
        ...(marketplaceStatus === 'RETURNED' && {
          stockReturnObserved: true,
          stockReturnVerified: true,
          stockDisposition: 'uncertain',
          eligibilityUnverified: true,
        }),
      },
    ]);
    await f.history();
    const cancelled = {
      ...original,
      marketplaceStatus: 'CANCELLED',
      stockDisposition: 'cancelled' as const,
    };
    f.orders.set('standard', [cancelled]);
    f.sources.orders.readExactOrder = async () => ({
      orderId: original.orderId,
      checkedAt: new Date().toISOString(),
      items: [{ ...cancelled, fulfilment: 'standard', shipmentId: 'box' }],
    });
    f.reopenLookup();
    const input = { orderItemId: original.orderItemId };
    const review = (await f.command('review-order-conflict', input)) as OrderConflictReview;
    assert.equal(review.retainsHold, true);
    assert.deepEqual(review.stockItems, ['Tyre']);
    await f.command('review-order-conflict', {
      ...input,
      reviewToken: review.reviewToken,
      confirmed: true,
    });
    assert.equal((await f.history()).orders[0].canReviewConflict, true);
  });
}

test('a legacy dispatched status must still match the current shipment before the conflict can clear', async (t) => {
  const f = fixture(t);
  const original = { ...f.sale('legacy-dispatch'), stockShipmentId: 'box', marketplaceHold: false };
  f.store.saveBillingOrderObservations(f.companyId, f.accountId, [
    {
      group: 'standard',
      order: {
        ...original,
        marketplaceStatus: 'SHIPPED',
        stockIdentityConflict: true,
        stockDisposition: 'uncertain',
        eligibilityUnverified: true,
      },
    },
  ]);
  for (const dispatched of [false, true]) {
    const fresh = {
      ...original,
      marketplaceStatus: dispatched ? 'SHIPPED' : 'CANCELLED',
      ...(dispatched
        ? { stockDispatchObserved: true as const }
        : { stockDisposition: 'cancelled' as const }),
    };
    f.orders.set('standard', [fresh]);
    f.sources.orders.readExactOrder = async () => ({
      orderId: original.orderId,
      checkedAt: new Date().toISOString(),
      items: [{ ...fresh, fulfilment: 'standard', shipmentId: 'box' }],
    });
    const review = (await f.command('review-order-conflict', {
      orderItemId: original.orderItemId,
    })) as OrderConflictReview;
    assert.equal(review.retainsHold, !dispatched);
  }
  const returned = {
    ...original,
    marketplaceStatus: 'RETURNED',
    stockReturnObserved: true as const,
    stockDispatchObserved: true as const,
    stockReturnVerified: true as const,
    stockDisposition: 'uncertain' as const,
    eligibilityUnverified: true as const,
  };
  f.orders.set('standard', [returned]);
  await f.history();
  f.sources.orders.readExactOrder = async () => ({
    orderId: original.orderId,
    checkedAt: new Date().toISOString(),
    items: [{ ...returned, fulfilment: 'standard', shipmentId: 'box' }],
  });
  const review = (await f.command('review-order-conflict', {
    orderItemId: original.orderItemId,
  })) as OrderConflictReview;
  assert.equal(
    review.retainsHold,
    false,
    'the recorded shipment can progress to a verified return',
  );
});

test('first-time billing preview checks a proposed exact rule across fulfilment types without saving tracking or a rule', async (t) => {
  const f = fixture(t, true, 'initial setup');
  const order: FlipkartBillingOrder = {
    ...f.sale('sale-item', 'sale-order'),
    marketplaceStatus: 'SHIPPED',
    marketplaceHold: false,
    stockDispatchObserved: true,
    postDispatchWithoutCourierReturn: true,
    stockDisposition: 'uncertain',
    eligibilityUnverified: true,
    stockShipmentId: 'shipment',
  };
  f.orders.set('standard', [order]);
  f.bills.push(f.voucher('ORIGINAL', order.orderItemId));
  const confirmed = await f.preview('orderItemId');
  assert.equal(confirmed.rows[0].bill?.number, 'ORIGINAL');
  assert.deepEqual(
    f.calls.map((call) => call.group),
    billingFulfilments,
  );
  f.orders.set('smart', [f.sale('competing-item', 'competing-order')]);
  f.bills[0].narration = 'For competing-order';
  const contested = await f.preview('orderItemId');
  assert.equal(contested.rows[0].bill, null);
  assert.match(contested.rows[0].reason, /another known order/);
  f.bills[0].narration = '';
  const missingInvoice = { ...f.sale('peer-item', 'peer-order'), invoiceLookup: 'failed' as const };
  f.orders.set('smart', [{ ...missingInvoice, quantity: 2 }]);
  assert.equal((await f.preview('orderItemId')).rows[0].bill?.number, 'ORIGINAL');
  f.orders.set('smart', [missingInvoice]);
  assert.equal((await f.preview('orderItemId')).rows[0].bill, null);
  f.errors.add('express');
  const incomplete = await f.preview('orderItemId');
  assert.match(incomplete.rows[0].reason, /check is incomplete/);
  assert.equal(f.store.readBillingTrackingStart(f.companyId), undefined);
  assert.deepEqual(f.store.readBilling().rules, []);
});

test('a warehouse order can be mapped and billed while stock updates wait for their own confirmation', async (t) => {
  const f = fixture(t, false);
  const sale = f.sale('warehouse-sale');
  f.orders.set('fbf', [sale]);
  f.bills.push(f.voucher('SALE-77', sale.orderId));
  const history = await f.history();
  assert.deepEqual(history.orders[0].mapping, {
    listingId: sale.listingId,
    location: sale.locationId,
    purpose: 'billing',
  });
  const input = {
    listingId: 'mapped',
    itemId: 'tyre',
    confirmPackEvidence: true,
    packSize: 2,
    expectedUnit: 'ea',
    packSource: 'manual',
    sourceScope: null,
    keepPaused: true,
    tyreFloor: false,
    listingVersion: 1,
    orderSource: {
      accountId: f.accountId,
      companyId: f.companyId,
      locationId: sale.locationId,
      listingId: sale.listingId,
      orderItemId: sale.orderItemId,
    },
  };
  assert.throws(
    () => f.service.mapping({ ...input, sourceScope: 'company' }),
    /stock tracking setup/,
  );
  assert.throws(
    () =>
      f.service.mapping({ ...input, orderSource: { ...input.orderSource, orderItemId: 'absent' } }),
    /tracked sale/,
  );
  const state = await f.service.mapAndCalculate(input);
  const listing = state.listings.find((row) => row.id === 'mapped')!;
  assert.equal(listing.sourceScope, null);
  assert.equal(listing.paused, true);
  assert.ok(listing.packConfirmedAt);
  assert.equal(listing.skuMappingId, sale.listingId);
  assert.equal(state.proposals.length, 0);
  assert.equal((await f.history()).billed[0].bill.number, 'SALE-77');
  assert.deepEqual(f.store.readStockCoverage(f.companyId)?.orders, []);
  assert.throws(() => requireStockSource(state, listing), /Confirm the stock source/);
  assert.throws(
    () => requireStockSource({ ...state, mode: 'demo' }, listing),
    /Confirm the stock source/,
  );
  const refreshPackageCount = (count: number) => {
    f.store.updateMarketplace((market, inventory) => {
      const remote = market.listings[0];
      remote.packageCount = count;
      remote.observedAt = new Date().toISOString();
      updateInventoryObservations(inventory, remote);
    });
    return f.service.snapshot().listings.find((row) => row.id === listing.id)!;
  };
  const refreshed = refreshPackageCount(2);
  assert.equal(refreshed.skuMappingId, sale.listingId);
  assert.equal(refreshed.sourceScope, null);
  assert.equal(refreshed.packConfirmedAt, listing.packConfirmedAt);
  const editPack = {
    listingId: listing.id,
    itemId: 'tyre',
    confirmPackEvidence: true,
    expectedUnit: 'ea',
    sourceScope: null,
    keepPaused: true,
    tyreFloor: false,
  };
  f.service.mapping({
    ...editPack,
    packSource: 'packages',
    packSize: 2,
    listingVersion: refreshed.version,
  });
  const changedPackage = refreshPackageCount(3);
  assert.equal(changedPackage.verified, false);
  assert.equal((await f.history()).billed.length, 0);
  assert.equal(f.stockStatus().current, true);
  const corrected = f.service
    .mapping({
      ...editPack,
      packSource: 'manual',
      packSize: 2,
      listingVersion: changedPackage.version,
    })
    .listings.find((row) => row.id === listing.id)!;
  assert.equal(corrected.sourceScope, null);
  assert.equal(corrected.paused, true);
  assert.equal((await f.history()).billed[0].bill.number, 'SALE-77');
  assert.equal(f.stockStatus().current, true);
  const startingDate = f.stockStatus().from;
  const promoted = f.service
    .mapping({
      listingId: listing.id,
      itemId: 'tyre',
      confirmPackEvidence: true,
      confirmTrackedOrderPack: true,
      expectedStockTrackingFrom: startingDate,
      packSize: 2,
      expectedUnit: 'ea',
      packSource: 'manual',
      sourceScope: 'company',
      tyreFloor: true,
      listingVersion: corrected.version,
    })
    .listings.find((row) => row.id === listing.id)!;
  assert.equal(promoted.sourceScope, 'company');
  assert.equal(promoted.paused, true);
  assert.equal(f.stockStatus().current, true);
  assert.equal(f.stockStatus().from, startingDate);
  assert.equal(promoted.orderProposalPending, true);
  assert.deepEqual(f.store.readStockCoverage(f.companyId)?.orders, []);
});

test('a seller-held order under current starting stock keeps the stock mapping choice', async (t) => {
  const f = fixture(t, false);
  const sale = f.sale('seller-sale');
  f.orders.set('standard', [sale]);
  assert.equal((await f.history()).orders[0].mapping?.purpose, 'stock');
  const mapped = f.service
    .mapping({
      listingId: 'mapped',
      itemId: 'tyre',
      confirmPackEvidence: true,
      packSize: 2,
      expectedUnit: 'ea',
      packSource: 'manual',
      sourceScope: 'company',
      tyreFloor: false,
      listingVersion: 1,
      orderSource: {
        accountId: f.accountId,
        companyId: f.companyId,
        locationId: sale.locationId,
        listingId: sale.listingId,
        orderItemId: sale.orderItemId,
      },
    })
    .listings.find((row) => row.id === 'mapped')!;
  assert.equal(mapped.paused, false);
  assert.equal(mapped.sourceScope, 'company');
  f.bills.push(f.voucher('SALE-19', sale.orderId));
  assert.equal((await f.history()).billed[0].bill.number, 'SALE-19');
});

test('a shipment survives Flipkart invoice access denial and only a verified invoice number can settle an invoice-based match', async (t) => {
  const f = fixture(t);
  const sale = f.sale('OD123-line', 'OD123');
  const bill = f.voucher('INV-47', sale.orderId);
  f.bills.push(bill);
  let invoiceResponse: 'denied' | 'pdf' | 'json' = 'denied';
  let invoiceRequests = 0;
  let includeShipment = true;
  const searches: string[] = [];
  f.sources.orders = new FlipkartBillingClient({
    request: async (url, init) => {
      if (String(url).endsWith('/invoices')) {
        invoiceRequests++;
        if (invoiceResponse === 'denied') return Response.json({}, { status: 403 });
        if (invoiceResponse === 'pdf')
          return new Response('sample invoice', { headers: { 'content-type': 'application/pdf' } });
        return Response.json({
          invoices: [
            {
              shipmentId: 'shipment-123',
              invoiceNumber: 'FK-77',
              orderItems: [{ orderItemId: sale.orderItemId }],
            },
          ],
        });
      }
      if (new URL(String(url)).pathname === '/sellers/v2/returns')
        return Response.json({ returnItems: [], hasMore: false });
      assert.ok(String(url).endsWith('/shipments/filter'));
      const { filter } = JSON.parse(String(init?.body));
      const scope = [filter.serviceProfiles[0], filter.shipmentTypes[0]].join('/');
      searches.push(scope);
      const shipments =
        includeShipment &&
        scope === 'NON_FBF/NORMAL' &&
        filter.type === 'preDispatch' &&
        filter.hold === false
          ? [
              {
                shipmentId: 'shipment-123',
                locationId: sale.locationId,
                shipmentType: 'NORMAL',
                hold: false,
                orderItems: [
                  {
                    ...sale,
                    status: 'PACKED',
                    is_replacement: false,
                    courierReturn: false,
                    serviceProfile: 'Seller_Fulfilment',
                  },
                ],
              },
            ]
          : [];
      return Response.json({ hasMore: false, shipments });
    },
  });

  const byOrder = await f.history();
  assert.equal(byOrder.check?.complete, true);
  assert.equal(byOrder.check.groups.find((g) => g.group === 'standard')?.count, 1);
  assert.deepEqual(
    byOrder.billed.map((row) => row.bill.number),
    ['INV-47'],
  );
  assert.equal(invoiceRequests, 0);

  bill.reference = 'FK-77';
  const inspection = (await f.command('find-bill', {
    orderItemId: sale.orderItemId,
    billNumber: bill.number,
  })) as BillLookup;
  assert.ok(invoiceRequests > 0);
  assert.ok(inspection.bills[0].issue, 'A manual override needs current competing references.');
  await assert.rejects(
    f.command('link-bill', {
      orderItemId: sale.orderItemId,
      billId: inspection.bills[0].id,
      reviewId: inspection.reviewId,
      acceptReferenceMismatch: true,
    }),
  );
  f.store.updateBilling((data) => {
    data.rules[0].reference = 'invoiceNumber';
  });
  const denied = await f.history();
  assert.ok(invoiceRequests > 0);
  assert.equal(denied.check?.complete, false);
  assert.equal(denied.check.groups.find((g) => g.group === 'standard')?.count, 1);
  assert.match(denied.check.groups.find((g) => g.group === 'standard')?.error ?? '', /invoice/i);
  assert.deepEqual(
    denied.orders.map((row) => row.orderItemId),
    [sale.orderItemId],
  );
  assert.equal(denied.orders[0].status, 'review');
  assert.deepEqual(denied.billed, []);

  invoiceResponse = 'pdf';
  const unreadable = await f.history({ retryGroup: 'standard', checkId: denied.check.id });
  assert.equal(unreadable.check?.complete, false);
  assert.equal(unreadable.check.groups.find((g) => g.group === 'standard')?.count, 1);
  assert.equal(unreadable.orders[0].status, 'review');
  assert.deepEqual(unreadable.billed, []);

  invoiceResponse = 'json';
  searches.length = 0;
  const recovered = await f.history({ retryGroup: 'standard', checkId: unreadable.check.id });
  assert.ok(searches.length > 0);
  assert.deepEqual(new Set(searches), new Set(['NON_FBF/NORMAL']));
  assert.equal(recovered.check?.complete, true);
  assert.equal(recovered.check.to, denied.check.to);
  assert.deepEqual(
    recovered.billed.map((row) => row.bill.number),
    ['INV-47'],
  );

  invoiceResponse = 'denied';
  const later = await f.history();
  assert.equal(later.orders[0].status, 'review');
  assert.deepEqual(later.billed, []);
  f.reopenLookup();
  includeShipment = false;
  const retained = await f.history();
  assert.equal(retained.orders[0].orderItemId, sale.orderItemId);
  assert.deepEqual(retained.billed, []);
});

for (const change of ['none', 'token', 'revision', 'stock history'] as const) {
  test(`scheduled peers preserve a failed programme retry only for the same seller evidence (change: ${change})`, async (t) => {
    const f = fixture(t);
    const peer = marketplaceData('peer', 'other-seller');
    f.store.updateMarketplace((market, state) => {
      market.accounts.push(...peer.accounts);
      market.listings.push({ ...peer.listings[0], id: 'peer-listing' });
      state.accounts.push({ ...state.accounts[0], id: 'peer' });
      state.listings.push({ ...state.listings[0], accountId: 'peer', id: 'peer-mapping' });
    });
    f.store.updateBilling((billing) =>
      billing.rules.push({ ...billing.rules[0], accountId: 'peer', ledgerId: 'peer-ledger' }),
    );
    const scope = { companyId: f.companyId, accountId: f.accountId };
    let token = f.accountId;
    let revision = 1;
    const tracked = new TrackedBillingService(f.store, f.sources, async (id) => ({
      token: id === f.accountId ? token : id,
      revision: id === f.accountId ? revision : 1,
      verify: () => {},
    }));
    const reads: string[] = [];
    f.sources.orders.reconcileStockOrders = async (seller, orders, previous) => {
      reads.push(seller);
      return orders.map((order) => ({
        ...order,
        stockFulfilment: 'standard',
        marketplaceHold: previous.length > 0,
      }));
    };
    f.orders.set('standard', [f.sale('sale')]);
    f.errors.add('express');
    const batch = new ScheduledOrderReadBatch();
    const first = await tracked.check(scope, {}, undefined, batch);
    assert.equal(first.check.complete, false);
    if (change === 'revision') revision++;
    if (change === 'token') token = 'renewed';
    if (change === 'stock history') {
      const coverage = f.store.readStockCoverage(f.companyId)!;
      coverage.orders.push({ accountId: f.accountId, order: f.sale('another') });
      f.store.saveStockCoverage(coverage);
    }
    await tracked.check({ ...scope, accountId: 'peer' }, {}, undefined, batch);
    f.errors.clear();
    f.calls.length = 0;
    const retry = tracked.check(scope, { checkId: first.check.id, retryGroup: 'express' });
    if (change === 'none') {
      assert.equal((await retry).check.complete, true);
      assert.deepEqual(
        f.calls.map(({ group }) => group),
        ['express'],
      );
      assert.deepEqual(reads.sort(), ['peer', 'seller']);
    } else {
      await assert.rejects(retry, /changed or expired/);
      assert.equal(reads.filter((seller) => seller !== 'peer').length, 2);
      assert.deepEqual(f.calls, []);
    }
  });
}

test('partial fulfilment results retain verified bills, retry just the failed group and reconcile competing claims', async (t) => {
  const f = fixture(t);
  f.orders.set('standard', [f.sale('standard-line', 'shared-order')]);
  f.orders.set('fbf', [f.sale('warehouse-line')]);
  f.bills.push(f.voucher('TALLY-52', 'shared-order'));
  f.errors.add('express');
  const first = await f.history();
  assert.deepEqual(
    f.calls.map((call) => call.group),
    billingFulfilments,
  );
  assert.equal(first.check?.complete, false);
  assert.equal(first.check.groups.find((row) => row.group === 'express')?.count, null);
  assert.deepEqual(
    first.billed.map((row) => row.bill.number),
    ['TALLY-52'],
  );
  assert.equal(
    first.orders.find((row) => row.orderItemId === 'warehouse-line')?.status,
    'unmatched',
  );
  assert.deepEqual(f.store.readStockCoverage(f.companyId)?.orders, []);
  f.calls.length = 0;
  const partialSearch = (await f.command('find-bill', {
    orderItemId: 'warehouse-line',
    billNumber: 'TALLY-52',
  })) as BillLookup;
  assert.ok(partialSearch.bills[0].issue);
  f.calls.length = 0;
  f.errors.clear();
  f.orders.set('express', [f.sale('express-line', 'shared-order')]);
  const retry = await f.history({ retryGroup: 'express', checkId: first.check.id });
  assert.deepEqual(f.calls, [{ group: 'express', from: first.check.from, to: first.check.to }]);
  assert.equal(retry.check?.complete, true);
  assert.equal(retry.orders.length, 3);
  assert.deepEqual(retry.billed, []);
  assert.equal(retry.orders.find((row) => row.orderItemId === 'standard-line')?.status, 'review');
  await assert.rejects(
    f.history({ retryGroup: 'express', checkId: first.check.id }),
    /changed|expired/,
  );
  assert.deepEqual(f.store.readStockCoverage(f.companyId)?.orders, []);
});

test('a failed shipment retry replaces the earlier read for that fulfilment type only', async (t) => {
  const f = fixture(t);
  f.store.updateBilling((data) => {
    data.rules[0].reference = 'invoiceNumber';
  });
  const offline = { ...f.sale('standard-only'), invoiceNumber: 'FK-100' };
  const shared = { ...f.sale('also-express'), invoiceNumber: 'FK-200' };
  const pending = {
    ...f.sale('unverified-invoice'),
    quantity: 2,
    invoiceLookup: 'failed' as const,
  };
  f.orders.set('standard', [offline, shared, pending]);
  f.orders.set('express', [shared]);
  f.bills.push(f.voucher('TALLY-100', 'FK-100'), f.voucher('TALLY-200', 'FK-200'));
  const initial = await f.history();
  assert.equal(initial.billed.length, 2);
  assert.equal(initial.check?.complete, false);
  f.errors.add('standard');
  const outage = await f.history({ checkId: initial.check.id, retryGroup: 'standard' });
  assert.equal(outage.check?.groups.find((row) => row.group === 'standard')?.count, null);
  assert.deepEqual(
    outage.billed.map((row) => row.bill.number),
    ['TALLY-200'],
  );
  assert.equal(
    outage.orders.find((row) => row.orderItemId === offline.orderItemId)?.status,
    'review',
  );
  f.errors.clear();
  f.orders.set('standard', [offline, shared, { ...pending, invoiceLookup: 'no-number' }]);
  const restored = await f.history({ checkId: outage.check!.id, retryGroup: 'standard' });
  assert.equal(restored.check?.complete, true);
  assert.equal(restored.billed.length, 2);
});

test('a voucher naming a competing order is rejected before saving and invalidates an older seller confirmation', async (t) => {
  const f = fixture(t);
  const target = f.sale('OI-A', 'OD-A');
  const competitor = f.sale('OI-B', 'OD-B');
  f.orders.set('standard', [target, competitor]);
  const bill = f.voucher('SALE-22', '');
  f.bills.push(bill);
  const tally = f.sources.tally('');
  f.sources.tally = () => ({
    ...tally,
    listLedgers: async () => [{ externalId: 'ledger', name: 'Ledger' }],
  });
  const billing = new BillingService(f.store, f.sources);
  const command = (action: string, input: object) =>
    billing.command(
      '/api/billing/' + action,
      { companyId: f.companyId, accountId: f.accountId, ...input },
      async () => f.accountId,
    );
  const preview = () =>
    command('preview', {
      ledgerId: 'ledger',
      field: 'reference',
      reference: 'orderId',
      days: 7,
    }) as Promise<BillingReport>;
  const save = (previewId: string) =>
    command('match', { previewId, orderItemId: target.orderItemId, billId: bill.externalId });
  const original = await preview();
  assert.equal(original.rows[0].candidates.length, 1);
  bill.narration = 'Sale for OD-B';
  await assert.rejects(save(original.previewId), /evidence changed/);
  const disputed = await preview();
  assert.deepEqual(disputed.rows[0].candidates, []);
  await assert.rejects(save(disputed.previewId), /available candidate/);
  assert.deepEqual(f.store.readBilling().links, []);
  bill.narration = '';
  await save((await preview()).previewId);
  assert.equal((await f.history()).billed[0].orderItemId, target.orderItemId);
  bill.narration = 'Sale for OD-B';
  const rechecked = await f.history();
  assert.deepEqual(rechecked.billed, []);
  const stale = rechecked.orders.find((order) => order.orderItemId === target.orderItemId)!;
  assert.equal(stale.status, 'review');
  assert.ok(stale.linkToken);
});

test('a saved manual match waits for complete shipment and invoice evidence while an independent order-ID match stays billed', async (t) => {
  const f = fixture(t);
  const manual = f.sale('manual-line');
  const automatic = f.sale('automatic-line');
  f.orders.set('standard', [manual, automatic]);
  f.bills.push(f.voucher('MANUAL', 'mistyped-reference'), f.voucher('AUTO', automatic.orderId));
  const search = (await f.command('find-bill', {
    orderItemId: manual.orderItemId,
    billNumber: 'MANUAL',
  })) as BillLookup;
  assert.equal(search.bills[0].issue, null);
  await f.command('link-bill', {
    orderItemId: manual.orderItemId,
    billId: search.bills[0].id,
    reviewId: search.reviewId,
    acceptReferenceMismatch: true,
  });
  assert.equal((await f.history()).billed.length, 2);
  f.errors.add('smart');
  const incomplete = await f.history();
  assert.deepEqual(
    incomplete.billed.map((row) => row.bill.number),
    ['AUTO'],
  );
  const previouslyLinked = incomplete.orders.find((row) => row.orderItemId === manual.orderItemId)!;
  assert.equal(previouslyLinked.status, 'review');
  assert.equal(previouslyLinked.manualBillNumber, 'MANUAL');
  assert.match(previouslyLinked.reason, /retry/i);
  f.errors.clear();
  const complete = await f.history({ checkId: incomplete.check!.id, retryGroup: 'smart' });
  assert.equal(complete.billed.length, 2);
  f.orders.set('standard', [{ ...manual, invoiceLookup: 'failed' }, automatic]);
  const denied = await f.history();
  assert.equal(denied.check?.complete, false);
  assert.equal(denied.check.groups.find((g) => g.group === 'standard')?.count, 2);
  assert.deepEqual(
    denied.billed.map((r) => r.bill.number),
    ['AUTO'],
  );
  const pending = denied.orders.find((row) => row.orderItemId === manual.orderItemId)!;
  assert.equal(pending.status, 'review');
  assert.equal(pending.manualBillNumber, 'MANUAL');
  assert.equal(
    denied.orders.find((row) => row.orderItemId === automatic.orderItemId)?.billCheckIncomplete,
    undefined,
  );
  f.orders.set('standard', [{ ...manual, invoiceNumber: 'FK-MANUAL' }, automatic]);
  const retry = await f.history({ checkId: denied.check.id, retryGroup: 'standard' });
  assert.equal(retry.check?.complete, true);
  assert.equal(retry.billed.length, 2);
});

test('retained warehouse receipts survive a shorter read, manual bill links are verified and a failed source cannot present a saved match as current', async (t) => {
  const f = fixture(t);
  f.orders.set('fbf', [f.sale('warehouse-line', 'FK-112')]);
  f.bills.push(f.voucher('TALLY-65', 'FK-121'));
  const first = await f.history();
  assert.equal(first.orders[0].canFindBill, true);
  f.reopenLookup();
  f.orders.clear();
  const search = (await f.command('find-bill', {
    orderItemId: 'warehouse-line',
    billNumber: 'TALLY-65',
  })) as BillLookup;
  assert.equal(search.bills[0].referenceMismatch, true);
  await f.command('link-bill', {
    orderItemId: 'warehouse-line',
    billId: search.bills[0].id,
    reviewId: search.reviewId,
    acceptReferenceMismatch: true,
  });
  const matched = await f.history();
  assert.deepEqual(
    matched.billed.map((row) => [row.method, row.bill.number]),
    [['seller-confirmed', 'TALLY-65']],
  );
  f.errors.add('fbf');
  const partial = await f.history();
  assert.equal(partial.check?.complete, false);
  assert.equal(partial.orders[0].status, 'review');
  assert.deepEqual(partial.billed, []);
  assert.equal(partial.orders[0].manualBillNumber, 'TALLY-65');
  await f.command('release-bill', {
    orderItemId: 'warehouse-line',
    billId: search.bills[0].id,
    linkToken: partial.orders[0].linkToken,
  });
  assert.deepEqual(f.store.readBilling().links, []);
  assert.deepEqual(f.store.readStockCoverage(f.companyId)?.orders, []);
});

test('returns one sale across fulfilment groups and retains a changed identity for review', async (t) => {
  const f = fixture(t);
  const sale = f.sale('duplicate');
  f.orders.set('standard', [sale]);
  f.orders.set('smart', [sale]);
  f.bills.push(f.voucher('TALLY-101', sale.orderId));
  const first = await f.history();
  assert.equal(first.check?.observedOrderCount, 1);
  assert.equal(first.orders.length, 1);
  assert.equal(first.billed.length, 1);
  f.orders.clear();
  f.errors.add('smart');
  assert.equal((await f.history()).billed.length, 0);
  f.orders.set('standard', [sale]);
  assert.equal((await f.history()).billed.length, 1);
  f.errors.clear();
  f.orders.set('smart', [{ ...sale, quantity: 4 }]);
  const conflict = await f.history();
  assert.equal(conflict.orders.length, 1);
  assert.equal(conflict.orders[0].status, 'review');
  assert.equal(conflict.billed.length, 0);
  f.reopenLookup();
  f.orders.clear();
  assert.equal((await f.history()).orders[0].status, 'review');
});

test('Flipkart split shipments automatically match posted Tally vouchers through recent previews and tracked billing', async (t) => {
  const f = fixture(t);
  const sale = f.sale('split-line', 'OD-2048');
  const item = {
    ...sale,
    status: 'APPROVED',
    serviceProfile: 'Seller_Fulfilment',
    is_replacement: false,
    courierReturn: false,
  };
  let omitFromFlipkart = false;
  const shipments = ['first', 'second'].map((shipmentId) => ({
    shipmentId,
    locationId: sale.locationId,
    hold: false,
    shipmentType: 'NORMAL',
    orderItems: [{ ...item }],
  }));
  f.sources.orders = new FlipkartBillingClient({
    request: async (url, options) => {
      const { pathname, searchParams } = new URL(String(url));
      if (pathname === '/sellers/v2/returns')
        return Response.json({ returnItems: [], hasMore: false });
      if (pathname === '/sellers/v2/orders/') {
        assert.equal(searchParams.get('orderItemIds'), sale.orderItemId);
        return Response.json({ orderItems: [{ ...item, quantity: 2 }] });
      }
      if (pathname.endsWith('/invoices'))
        return Response.json({
          invoices: shipments
            .filter(({ shipmentId }) => pathname.split('/').at(-2)?.split(',').includes(shipmentId))
            .map(({ shipmentId }) => ({
              shipmentId,
              invoiceNumber: 'FK-' + shipmentId,
              orderItems: [item],
            })),
        });
      assert.equal(pathname, '/sellers/v3/shipments/filter');
      const { filter } = JSON.parse(String(options?.body));
      // The same Standard shipments can appear in searches for other programmes.
      const found = !omitFromFlipkart && filter.type === 'preDispatch' && filter.hold === false;
      return Response.json({ hasMore: false, shipments: found ? shipments : [] });
    },
  });
  f.store.updateBilling((data) => {
    data.rules[0].reference = 'invoiceNumber';
  });
  const check = async (numbers: (string | undefined)[]) => {
    const covered = numbers.filter(Boolean).length;
    const recent = await f.preview('invoiceNumber');
    const history = await f.history();
    assert.equal(recent.rows.length, 1);
    assert.equal(history.orders.length, 1);
    assert.equal(history.check?.complete, true);
    assert.deepEqual(
      history.check.groups.map((g) => g.count),
      [1, 0, 0, 0, 0],
    );
    for (const row of [recent.rows[0], history.orders[0]]) {
      assert.equal(row.billedQuantity, covered);
      assert.equal(row.remainingBaseUnits, (2 - covered) * 2);
      assert.deepEqual(
        row.shipments?.map((s) => s.bill?.number),
        numbers,
      );
      assert.deepEqual(
        row.shipments?.map((s) => s.method),
        numbers.map((n) => n && 'automatic'),
      );
      assert.equal(row.status === 'matched', covered === 2);
    }
    assert.deepEqual(
      history.billed.map((b) => [b.shipmentId, b.bill.number]),
      numbers.flatMap((number, index) => (number ? [[shipments[index].shipmentId, number]] : [])),
    );
    assert.deepEqual(f.store.readBilling().links, []);
  };
  await check([undefined, undefined]);
  f.bills.push(f.voucher('SALE-B', 'FK-second'));
  await check([undefined, undefined]);
  shipments[1].orderItems[0].status = 'PACKED';
  await check([undefined, 'SALE-B']);
  shipments[0].orderItems[0].status = 'PACKED';
  f.bills.push(f.voucher('SALE-A', 'FK-first'));
  await check(['SALE-A', 'SALE-B']);
  f.reopenLookup();
  omitFromFlipkart = true;
  const retained = await f.history();
  assert.equal(retained.orders[0].savedOnly, true);
  assert.equal(retained.orders[0].status, 'matched');
  assert.deepEqual(
    retained.billed.map((b) => b.bill.number),
    ['SALE-A', 'SALE-B'],
  );
  omitFromFlipkart = false;
  f.store.updateBilling((data) => {
    data.rules[0].reference = 'orderId';
  });
  const combined = f.voucher('SALE-C', sale.orderId);
  combined.lines[0].quantity = 4;
  f.bills.splice(0, 2, combined);
  const tracked = await f.history();
  assert.deepEqual(
    tracked.billed.map((b) => [b.shipmentId, b.bill.number, b.method]),
    [[undefined, 'SALE-C', 'automatic']],
  );
  for (const days of [1, 'tracking'] as const) {
    const report = await f.preview('orderId', days);
    assert.equal(report.rows[0].bill?.number, 'SALE-C');
    assert.equal(report.rows[0].billedQuantity, 2);
    assert.equal(report.rows[0].remainingBaseUnits, 0);
  }
  assert.deepEqual(f.store.readBilling().links, []);
});

test('independent automatic shipment invoices remain billed when an unrelated order invoice needs a retry', async (t) => {
  const f = fixture(t);
  f.store.updateBilling((data) => {
    data.rules[0].reference = 'invoiceNumber';
  });
  const order = {
    ...f.sale('split-line'),
    quantity: 2,
    shipments: ['A', 'B'].map((suffix) => ({
      shipmentId: 'shipment-' + suffix,
      quantity: 1,
      invoiceNumber: 'FK-' + suffix,
      marketplaceStatus: 'APPROVED',
    })),
  };
  f.orders.set('standard', [order]);
  f.orders.set('express', [{ ...f.sale('large-order'), quantity: 4, invoiceLookup: 'failed' }]);
  f.bills.push(f.voucher('SALE-A', 'FK-A'), f.voucher('SALE-B', 'FK-B'));
  const history = await f.history();
  assert.equal(history.check?.complete, false);
  assert.equal(
    history.orders.find((row) => row.orderItemId === order.orderItemId)?.status,
    'matched',
  );
  assert.deepEqual(
    history.billed.map((b) => b.bill.number),
    ['SALE-A', 'SALE-B'],
  );
  // A compatible deduction could belong to the order whose invoice was unavailable.
  f.orders.set('express', [{ ...f.sale('another-line'), invoiceLookup: 'failed' }]);
  assert.deepEqual((await f.history()).billed, []);
});

test('a failed invoice lookup on a billable shipment offers a retry while its sibling is held', async (t) => {
  const f = fixture(t);
  f.store.updateBilling((data) => {
    data.rules[0].reference = 'invoiceNumber';
  });
  const order: FlipkartBillingOrder = {
    ...f.sale('mixed-invoices'),
    quantity: 2,
    stockDisposition: 'uncertain',
    eligibilityUnverified: true,
    marketplaceHold: true,
    invoiceLookup: 'failed',
    shipments: [
      { shipmentId: 'held', quantity: 1, invoiceNumber: null, marketplaceHold: true },
      {
        shipmentId: 'sent',
        quantity: 1,
        invoiceNumber: null,
        invoiceLookup: 'failed',
        marketplaceStatus: 'SHIPPED',
      },
    ],
  };
  f.orders.set('standard', [order]);
  f.bills.push(f.voucher('SALE-SENT', 'FK-SENT'));
  const first = await f.history();
  assert.equal(first.check?.complete, false);
  assert.match(first.check.groups.find((g) => g.group === 'standard')?.error ?? '', /invoice/i);
  delete order.invoiceLookup;
  const sent = order.shipments![1];
  delete sent.invoiceLookup;
  sent.invoiceNumber = 'FK-SENT';
  const retried = await f.history({ retryGroup: 'standard', checkId: first.check.id });
  assert.equal(retried.check?.complete, true);
  assert.deepEqual(
    retried.billed.map((b) => [b.shipmentId, b.bill.number]),
    [['sent', 'SALE-SENT']],
  );
  assert.equal(retried.orders[0].status, 'review');
  assert.equal(
    retried.orders[0].shipments?.find((part) => part.shipmentId === 'held')?.marketplaceHold,
    true,
  );
  assert.equal(retried.orders[0].canFindBill, false);
  const waiting = (await f.command('tracked-page', { filter: 'waiting' })) as TrackedBillPage;
  assert.equal(waiting.orders[0].orderItemId, order.orderItemId);
});

test('single and split Flipkart invoice numbers are searchable independently of the Tally bill numbers', async (t) => {
  const f = fixture(t, true, 'tracked', 'invoiceNumber');
  const single = {
    ...f.sale('one'),
    stockShipmentId: 'first',
    invoiceNumber: 'INV-21',
    marketplaceStatus: 'PACKED',
  };
  const split = summarizeShipments({ ...f.sale('many'), quantity: 2 }, [
    { shipmentId: 'a', quantity: 1, invoiceNumber: 'INV-22', marketplaceStatus: 'PACKED' },
    { shipmentId: 'b', quantity: 1, invoiceNumber: 'INV-23', marketplaceStatus: 'PACKED' },
  ]);
  f.orders.set('standard', [single, split]);
  f.bills.push(f.voucher('TALLY-01', 'INV-21'), f.voucher('TALLY-02', 'INV-22'));
  await f.command('tracked-refresh');
  const page = (search: string) =>
    f.command('tracked-page', { search }) as Promise<TrackedBillPage>;
  const result = await page('inv-21');
  assert.equal(result.total, 1);
  assert.equal(result.orders[0].invoiceNumber, single.invoiceNumber);
  assert.equal(result.billed[0].bill.number, 'TALLY-01');
  for (const search of ['INV-22', 'INV-23']) {
    const saved = await page(search);
    assert.equal(saved.total, 1);
    assert.equal(saved.orders[0].orderItemId, split.orderItemId);
  }
});

test('a fully matched split stays in Billed through a Tally outage until another shipment appears', async (t) => {
  const f = fixture(t, true, 'tracked', 'invoiceNumber');
  const sale = f.sale('split-outage');
  const parts = ['a', 'b'].map((shipmentId) => ({
    shipmentId,
    quantity: 1,
    invoiceNumber: 'INV-' + shipmentId,
    marketplaceStatus: 'PACKED',
  }));
  const report = () =>
    f.orders.set('standard', [summarizeShipments({ ...sale, quantity: parts.length }, parts)]);
  const page = (filter: string) =>
    f.command('tracked-page', { filter, search: 'split-outage' }) as Promise<TrackedBillPage>;
  report();
  f.bills.push(...parts.map((part) => f.voucher('BILL-' + part.shipmentId, part.invoiceNumber)));
  assert.equal((await f.history()).billed.length, 2);
  const tally = f.sources.tally;
  f.sources.tally = () => ({
    ...tally(''),
    readSalesBills: async () => {
      throw new ConnectorUnavailableError('PC offline');
    },
  });
  await f.command('tracked-refresh');
  const billed = await page('billed');
  assert.equal(billed.orders[0]?.previouslyMatched, true);
  assert.deepEqual(billed.orders[0].previousBills?.map((bill) => bill.number).sort(), [
    'BILL-a',
    'BILL-b',
  ]);
  assert.deepEqual(billed.billed, []);
  parts.push({ shipmentId: 'c', quantity: 1, invoiceNumber: 'INV-c', marketplaceStatus: 'PACKED' });
  report();
  for (let attempt = 0; attempt < 2; attempt++) {
    await f.command('tracked-refresh');
    assert.equal((await page('billed')).total, 0);
    assert.equal((await page('waiting')).total, 1);
  }
});

for (const split of [false, true]) {
  test(`a failed ${split ? 'split' : 'single'} invoice lookup preserves only earlier unverified bill references`, async (t) => {
    const f = fixture(t, true, 'tracked', 'invoiceNumber');
    const first = {
      shipmentId: 'a',
      quantity: 1,
      invoiceNumber: 'INV-A',
      marketplaceStatus: 'PACKED',
    };
    const second = {
      shipmentId: 'b',
      quantity: 2,
      invoiceNumber: 'INV-B',
      marketplaceStatus: 'PACKED',
    };
    const sale = f.sale('line');
    const report = (failed: boolean) => {
      const child = failed
        ? { ...first, invoiceNumber: null, invoiceLookup: 'failed' as const }
        : first;
      f.orders.set('standard', [
        split
          ? summarizeShipments({ ...sale, quantity: 3 }, [child, second])
          : { ...sale, ...child, stockShipmentId: first.shipmentId },
      ]);
    };
    const page = (search: string) =>
      f.command('tracked-page', { search }) as Promise<TrackedBillPage>;
    f.bills.push(f.voucher('TALLY-A', 'INV-A'));
    if (split) {
      const sibling = f.voucher('TALLY-B', 'INV-B');
      sibling.lines[0].quantity = 4;
      f.bills.push(sibling);
    }
    report(false);
    const complete = await f.history();
    assert.equal(complete.billed.length, split ? 2 : 1);
    report(true);
    for (let attempt = 0; attempt < 2; attempt++) {
      const partial = await f.history();
      assert.equal(partial.check?.complete, false);
      const saved = await page('TALLY-A');
      assert.equal(saved.total, 1);
      assert.equal(saved.orders[0].billCheckIncomplete, true);
      assert.deepEqual(
        saved.orders[0].previousBills?.map((row) => row.number),
        ['TALLY-A'],
      );
      assert.deepEqual(
        saved.billed.map((row) => row.bill.number),
        split ? ['TALLY-B'] : [],
      );
    }
    report(false);
    await f.history();
    const recovered = await page('TALLY-A');
    assert.equal(recovered.orders[0].previousBills, undefined);
    assert.equal(recovered.billed.length, split ? 2 : 1);
  });
}

test('a verified split bill with a cancelled remainder stays searchable without creating a new open order', async (t) => {
  const f = fixture(t, true, 'tracked', 'invoiceNumber');
  const order = summarizeShipments({ ...f.sale('mixed'), quantity: 2 }, [
    { shipmentId: 'active', quantity: 1, invoiceNumber: 'FK-A', marketplaceStatus: 'PACKED' },
    {
      shipmentId: 'cancel',
      quantity: 1,
      invoiceNumber: null,
      marketplaceStatus: 'CANCELLED',
      stockDisposition: 'cancelled',
    },
  ]);
  f.orders.set('express', [order]);
  f.bills.push(f.voucher('SALE-A', 'FK-A'));
  await f.command('tracked-refresh');
  const page = (filter: string) =>
    f.command('tracked-page', { filter, search: 'SALE-A' }) as Promise<TrackedBillPage>;
  const saved = await page('all');
  assert.equal(saved.billed[0].shipmentId, 'active');
  assert.equal(saved.orders[0].billedQuantity, 1);
  assert.equal(saved.orders[0].remainingBaseUnits, 0);
  assert.doesNotMatch(saved.orders[0].reason, /No verified Tally bill/);
  assert.equal((await page('actionable')).total, 0);
  assert.equal((await page('unresolved')).total, 0);
});

test('an order with two shipments accepts two scoped vouchers and releases only the selected shipment', async (t) => {
  const f = fixture(t);
  const order = {
    ...f.sale('split-line'),
    quantity: 2,
    marketplaceStatus: 'SHIPPED',
    shipments: ['shipment-a', 'shipment-b'].map((shipmentId) => ({
      shipmentId,
      quantity: 1,
      invoiceNumber: null,
      marketplaceStatus: 'SHIPPED',
    })),
  };
  f.orders.set('standard', [order]);
  f.bills.push(f.voucher('FIRST', ''), f.voucher('SECOND', ''));
  const find = (billNumber: string, shipmentId?: string) =>
    f.command('find-bill', {
      orderItemId: order.orderItemId,
      billNumber,
      shipmentId,
    }) as Promise<BillLookup>;
  const first = await find('FIRST', 'shipment-a');
  assert.equal(first.baseUnits, 2);
  assert.equal(first.shipmentId, 'shipment-a');
  assert.equal(first.bills[0].issue, null);
  const confirmFirst = {
    orderItemId: order.orderItemId,
    billId: first.bills[0].id,
    reviewId: first.reviewId,
  };
  await assert.rejects(
    f.command('link-bill', { ...confirmFirst, shipmentId: 'shipment-b' }),
    /expired or changed/,
  );
  await f.command('link-bill', { ...confirmFirst, shipmentId: 'shipment-a' });
  const partial = await f.history();
  assert.equal(partial.orders[0].billedQuantity, 1);
  assert.equal(partial.orders[0].remainingBaseUnits, 2);
  assert.doesNotMatch(partial.orders[0].reason, /No verified Tally bill/);
  assert.deepEqual(
    partial.billed.map((b) => b.shipmentId),
    ['shipment-a'],
  );
  assert.equal(partial.orders[0].canFindBill, true);
  assert.ok((await find('FIRST', 'shipment-b')).bills[0].issue);
  assert.ok((await find('FIRST')).bills[0].issue);
  const second = await find('SECOND', 'shipment-b');
  assert.equal(second.bills[0].issue, null);
  await f.command('link-bill', {
    orderItemId: order.orderItemId,
    billId: second.bills[0].id,
    reviewId: second.reviewId,
    shipmentId: 'shipment-b',
  });
  f.reopenLookup();
  const full = await f.history();
  assert.equal(full.orders[0].billedQuantity, 2);
  assert.equal(full.orders[0].remainingBaseUnits, 0);
  assert.deepEqual(
    full.billed.map((b) => b.shipmentId),
    ['shipment-a', 'shipment-b'],
  );
  const saved = full.orders[0].shipments!.find((s) => s.shipmentId === 'shipment-a')!;
  const release = {
    orderItemId: order.orderItemId,
    billId: saved.manualBillId,
    linkToken: saved.linkToken,
  };
  await assert.rejects(
    f.command('release-bill', { ...release, shipmentId: 'shipment-b' }),
    /changed/,
  );
  await f.command('release-bill', { ...release, shipmentId: 'shipment-a' });
  assert.deepEqual(
    f.store.readBilling().links.map((link) => link.shipmentId),
    ['shipment-b'],
  );
  assert.equal((await f.history()).orders[0].remainingBaseUnits, 2);
});

test('a verified cancellation reported under one programme stays cancelled across the saved memberships after restart', async (t) => {
  const f = fixture(t);
  const sale = f.sale('cancelled-line');
  f.orders.set('standard', [sale]);
  f.orders.set('express', [sale]);
  await f.history();
  f.orders.clear();
  f.orders.set('standard', [{ ...sale, stockDisposition: 'cancelled' }]);
  assert.equal((await f.history()).orders[0].status, 'cancelled');

  f.orders.clear();
  f.reopenLookup();
  const retained = await f.history();
  assert.equal(retained.orders[0].status, 'cancelled');
  assert.equal(retained.orders.length, 1);
  assert.equal(retained.check?.groups.find((group) => group.group === 'express')?.count, 0);
  assert.equal(retained.orders[0].savedOnly, true);
});

test('conflicting invoice results across fulfilment types require a retry in either search order', async (t) => {
  for (const numberedGroup of ['standard', 'smart'] as const) {
    for (const invoiceLookup of ['no-number', 'unsupported-format'] as const) {
      const f = fixture(t);
      f.store.updateBilling((data) => {
        data.rules[0].reference = 'invoiceNumber';
      });
      const sale = { ...f.sale('shared-line'), invoiceNumber: 'FK-17' };
      const otherGroup = numberedGroup === 'smart' ? 'standard' : 'smart';
      f.bills.push(f.voucher('TALLY-17', sale.invoiceNumber));
      f.orders.set(numberedGroup, [sale]);
      f.orders.set(otherGroup, [{ ...sale, invoiceNumber: null, invoiceLookup }]);
      const disputed = await f.history();
      assert.deepEqual(disputed.billed, []);
      assert.equal(disputed.check?.complete, false);
      assert.equal(disputed.orders.length, 1);
      f.orders.set(otherGroup, [sale]);
      const resolved = await f.history({ checkId: disputed.check.id, retryGroup: otherGroup });
      assert.equal(resolved.billed[0]?.bill.number, 'TALLY-17');
    }
  }
});

test('conflicting invoice reads apply to the individual shipment in either order and a fresh success recovers it', async (t) => {
  for (const numberedGroup of ['standard', 'smart'] as const) {
    for (const issue of ['failed', 'no-number', 'unsupported-format'] as const) {
      const f = fixture(t);
      f.store.updateBilling((data) => {
        data.rules[0].reference = 'invoiceNumber';
      });
      const order = { ...f.sale('split-line'), quantity: 3 };
      const first = {
        shipmentId: 'first',
        quantity: 1,
        invoiceNumber: 'FK-A',
        marketplaceStatus: 'SHIPPED',
        stockDispatchObserved: true as const,
        statusVerifiedAt: order.orderDate,
      };
      const second = { ...first, shipmentId: 'second', quantity: 2, invoiceNumber: 'FK-B' };
      const yes = summarizeShipments(order, [first, second]);
      const no = summarizeShipments(order, [
        { ...first, invoiceNumber: null, invoiceLookup: issue },
        second,
      ]);
      const other = numberedGroup === 'standard' ? 'smart' : 'standard';
      f.orders.set(numberedGroup, [yes]);
      f.orders.set(other, [no]);
      const voucherB = f.voucher('TALLY-B', 'FK-B');
      voucherB.lines[0].quantity = 4;
      f.bills.push(f.voucher('TALLY-A', 'FK-A'), voucherB);
      const disputed = await f.history();
      assert.equal(disputed.check?.complete, false);
      assert.deepEqual(
        disputed.billed.map((row) => row.bill.number),
        ['TALLY-B'],
      );

      // A later invoice read may carry an older lifecycle observation.
      const older = new Date(Date.parse(order.orderDate) - 1000).toISOString();
      const recovered = summarizeShipments(order, [
        { ...first, marketplaceStatus: 'PACKED', statusVerifiedAt: older },
        second,
      ]);
      f.orders.set(numberedGroup, [recovered]);
      f.orders.set(other, [recovered]);
      const resolved = await f.history();
      assert.equal(resolved.check?.complete, true);
      assert.deepEqual(
        resolved.billed.map((row) => row.bill.number),
        ['TALLY-A', 'TALLY-B'],
      );
      assert.equal(resolved.orders[0].shipments?.[0].marketplaceStatus, 'SHIPPED');
      const saved = f.store.readBillingOrders(
        f.companyId,
        f.accountId,
        order.orderDate,
        order.orderDate,
        order.orderItemId,
      );
      assert.equal(saved[0].order.shipments?.[0].statusVerifiedAt, order.orderDate);

      const skipped = summarizeShipments(order, [{ ...first, invoiceNumber: null }, second]);
      f.orders.set(numberedGroup, [skipped]);
      f.orders.set(other, [skipped]);
      assert.equal((await f.history()).orders[0].billedQuantity, 3);
    }
  }
});

test('invoice recovery for an order found in two fulfilment types survives a later read that omits it', async (t) => {
  const f = fixture(t);
  f.store.updateBilling((data) => {
    data.rules[0].reference = 'invoiceNumber';
  });
  const sale = { ...f.sale('same-line'), invoiceNumber: 'FK-908' };
  f.bills.push(f.voucher('TALLY-908', sale.invoiceNumber));
  f.orders.set('standard', [sale]);
  f.orders.set('smart', [sale]);
  assert.equal((await f.history()).billed.length, 1);

  const deniedSale: FlipkartBillingOrder = {
    ...sale,
    invoiceNumber: null,
    invoiceLookup: 'failed',
  };
  f.orders.set('standard', [deniedSale]);
  f.orders.set('smart', [deniedSale]);
  const denied = await f.history();
  assert.equal(denied.check?.complete, false);
  assert.deepEqual(denied.billed, []);
  f.orders.set('standard', [sale]);
  f.orders.delete('smart');
  f.calls.length = 0;
  const retry = await f.history({ checkId: denied.check.id, retryGroup: 'standard' });
  assert.deepEqual(
    f.calls.map(({ group }) => group),
    ['standard'],
  );
  assert.equal(retry.billed[0]?.bill.number, 'TALLY-908');

  f.orders.clear();
  f.reopenLookup();
  const retained = await f.history();
  assert.equal(retained.check?.complete, true);
  for (const group of ['standard', 'smart']) {
    assert.equal(retained.check.groups.find((g) => g.group === group)?.count, 0);
  }
  assert.deepEqual(
    retained.orders.map((row) => row.orderItemId),
    [sale.orderItemId],
  );
  assert.deepEqual(
    retained.billed.map((row) => row.bill.number),
    ['TALLY-908'],
  );
});

test('opening, paging and searching saved bill matches never fetch seller orders or Tally bills', async (t) => {
  const f = fixture(t);
  const page = (query: Record<string, unknown> = {}) =>
    f.command('tracked-page', query) as Promise<TrackedBillPage>;
  assert.equal((await page()).hasSnapshot, false);
  f.orders.set('standard', [{ ...f.sale('line-a'), stockShipmentId: 'shipment-a' }]);
  f.bills.push(f.voucher('TALLY-100', 'line-a'));
  assert.deepEqual(await f.command('tracked-refresh'), { saved: true });
  const sourceCalls = f.calls.length;
  assert.ok(sourceCalls > 0);
  f.sources.tally = () => assert.fail('Opening saved history contacted Tally');
  f.reopenLookup();
  for (const search of ['TALLY-100', 'line-a', 'shipment-a']) {
    const result = await page({ filter: 'billed', search, page: 2 });
    assert.deepEqual(
      [result.hasSnapshot, result.page, result.total, result.pageSize],
      [true, 1, 1, 50],
    );
    assert.equal(result.orders[0].orderItemId, 'line-a');
    assert.equal(result.billed[0].bill.number, 'TALLY-100');
  }
  assert.equal(f.calls.length, sourceCalls);
  await assert.rejects(page({ fromDay: '2026-02-30' }), /valid calendar date/);
  await assert.rejects(page({ fromDay: '2026-02-28', toDay: '2026-02-27' }), /end date/);
  f.store.updateBilling((data) => {
    data.rules[0].ledgerId = 'other-ledger';
  });
  assert.equal(
    (await page()).hasSnapshot,
    false,
    'another billing setup must not display old matches',
  );
});

test('saved bill matches survive another company losing a pickup or disputing its package count', async (t) => {
  const f = fixture(t);
  f.store.updateMarketplace((market, state) => {
    const companyId = 'tally:other';
    state.companies.push({ ...state.companies[0], id: companyId, name: 'Other books' });
    state.items.push({ ...state.items[0], id: 'other-tyre', companyId });
    state.listings.push({
      ...state.listings[0],
      id: 'other-mapping',
      sku: 'OTHER',
      itemId: 'other-tyre',
      packSource: 'packages',
      packageCount: 2,
      packageAvailable: true,
    });
    market.listings.push({ ...market.listings[0], id: 'other-offer', sku: 'OTHER' });
  });
  f.orders.set('standard', [f.sale('line-a')]);
  f.bills.push(f.voucher('TALLY-100', 'line-a'));
  await f.command('tracked-refresh');
  const page = () => f.command('tracked-page', { search: 'line-a' }) as Promise<TrackedBillPage>;
  const saved = await page();
  assert.equal(saved.billed[0]?.bill.number, 'TALLY-100');
  f.store.updateMarketplace((market) => {
    market.listings.find((offer) => offer.id === 'other-offer')!.locations = [];
  });
  f.reopenLookup();
  assert.deepEqual(await page(), saved);
  f.store.update((state) => {
    const mapping = state.listings.find((row) => row.id === 'other-mapping')!;
    mapping.packageCount = 3;
    mapping.verified = false;
  });
  assert.deepEqual(await page(), saved);
  f.store.updateMarketplace((market) => {
    market.listings.find((offer) => offer.id === 'remote-listing')!.locations = [];
  });
  assert.equal((await page()).hasSnapshot, false);
});

test('a failed refresh during a pack dispute preserves unrelated bills for the same seller', async (t) => {
  const f = fixture(t);
  f.store.updateMarketplace((market, state) => {
    state.listings.push({
      ...state.listings[0],
      id: 'disputed',
      sku: 'OTHER',
      packSource: 'packages',
      packageCount: 3,
      packageAvailable: true,
      verified: false,
    });
    market.listings.push({
      ...market.listings[0],
      id: 'other-offer',
      sku: 'OTHER',
      packageCount: 3,
    });
  });
  f.orders.set('standard', [f.sale('line-a')]);
  f.bills.push(f.voucher('TALLY-100', 'line-a'));
  await f.command('tracked-refresh');
  const page = () => f.command('tracked-page', { search: 'line-a' }) as Promise<TrackedBillPage>;
  const saved = await page();
  assert.equal(saved.billed[0]?.bill.number, 'TALLY-100');
  f.store.update((state) => expirePackageSuggestions(state, f.accountId));
  assert.deepEqual(await page(), saved);
});

test('a supplemental outage flags saved counts without discarding the primary order search', async (t) => {
  const f = fixture(t);
  const read = f.sources.orders.readFulfilmentOrders!;
  const now = Date.now();
  f.orders.set('standard', [
    {
      ...f.sale('next'),
      marketplaceStatus: 'APPROVED',
      marketplaceHold: false,
      statusVerifiedAt: new Date(now).toISOString(),
      dispatchAfterDate: new Date(now + 60000).toISOString(),
    },
  ]);
  f.sources.orders.readFulfilmentOrders = async (...args) => {
    if (args[3] === 'standard') args[6]?.();
    return read(...args);
  };
  const partial = await f.history();
  assert.equal(partial.check?.replacementCheckIncomplete, true);
  assert.equal(partial.check?.complete, false);
  assert.equal(partial.check?.groups.find((row) => row.group === 'standard')?.count, 1);
  assert.equal(partial.orders[0].dispatchAfterDate, new Date(now + 60000).toISOString());
  f.sources.orders.readFulfilmentOrders = read;
  const refreshed = await f.history();
  assert.equal(refreshed.check?.replacementCheckIncomplete, undefined);
  assert.equal(refreshed.check?.complete, true);
});

test('a failed shipment refresh retains the last verified status and the last complete check across restart', async (t) => {
  const f = fixture(t);
  const original = {
    ...f.sale('shipped'),
    marketplaceStatus: 'SHIPPED',
    statusVerifiedAt: new Date().toISOString(),
  };
  f.orders.set('standard', [original]);
  const first = await f.history();
  assert.ok(first.check?.lastCompleteAt);
  const workspace = (await new BillingService(f.store).command(
    '/api/billing/workspace',
    { companyId: f.companyId, accountId: f.accountId },
    async () => null,
  )) as BillingWorkspace;
  assert.equal(workspace.lastTrackedCheckAt, first.check.lastCompleteAt);
  f.reopenLookup();
  for (const group of billingFulfilments) f.errors.add(group);
  const partial = await f.history();
  assert.equal(partial.check?.lastCompleteAt, first.check.lastCompleteAt);
  assert.ok(partial.check?.groups.every((g) => g.count === null));
  assert.equal(partial.orders[0].marketplaceStatus, 'SHIPPED');
  assert.equal(partial.orders[0].statusVerifiedAt, original.statusVerifiedAt);
  assert.equal(partial.orders[0].savedOnly, true);
  assert.equal(partial.orders[0].canFindBill, false);
});

test('a Tally outage preserves independently verified marketplace counts and status', async (t) => {
  const f = fixture(t);
  f.orders.set('standard', [{ ...f.sale('waiting'), marketplaceStatus: 'PACKED' }]);
  const tally = f.sources.tally('');
  f.sources.tally = () => ({
    ...tally,
    readSalesBills: async () => {
      throw new Error('offline');
    },
  });
  const result = await f.history();
  assert.equal(result.check?.complete, false);
  assert.match(result.check.billingIssue!, /Tally/);
  assert.equal(result.check.groups.find((g) => g.group === 'standard')?.count, 1);
  assert.equal(result.orders[0].marketplaceStatus, 'PACKED');
  assert.equal(result.orders[0].savedOnly, undefined);
  assert.equal(result.orders[0].canFindBill, false);
  assert.equal(result.orders[0].reserved, undefined);
  assert.deepEqual(result.billed, []);
});

for (const change of ['removed', 'replaced', 'renumbered', 'reissued']) {
  test(`an unavailable seller cannot keep a ${change} Tally voucher in Billed`, async (t) => {
    const f = fixture(t);
    f.orders.set('standard', [f.sale('paid')]);
    f.bills.push(f.voucher('SALE-12', 'paid'));
    const first = await f.history();
    assert.equal(first.billed[0]?.bill.number, 'SALE-12');
    f.inaccessible.add(f.accountId);
    await f.command('tracked-refresh');
    const saved = (await f.command('tracked-page', { filter: 'billed' })) as TrackedBillPage;
    assert.equal(saved.orders[0]?.previouslyMatched, true);
    assert.equal(JSON.stringify(saved).includes(f.bills[0].externalId), false);
    if (change === 'removed') f.bills.length = 0;
    if (change === 'replaced') f.bills[0] = f.voucher('SALE-13', 'paid');
    if (change === 'renumbered') f.bills[0].number = 'SALE-13';
    if (change === 'reissued') f.bills[0].externalId = 'different-voucher';
    await f.command('tracked-refresh');
    const waiting = (await f.command('tracked-page', {
      filter: 'waiting',
      search: 'SALE-12',
    })) as TrackedBillPage;
    assert.equal(waiting.orders[0]?.previousBills?.[0].number, 'SALE-12');
    assert.equal(waiting.orders[0]?.previouslyMatched, undefined);
    assert.deepEqual(waiting.billed, []);
  });
}

test('the same two vouchers assigned to different shipments require another seller check', async (t) => {
  const f = fixture(t, true, 'tracked', 'invoiceNumber');
  const parts = ['a', 'b'].map((shipmentId) => ({
    shipmentId,
    quantity: 1,
    invoiceNumber: 'INV-' + shipmentId,
    marketplaceStatus: 'PACKED',
  }));
  f.orders.set('standard', [summarizeShipments({ ...f.sale('split'), quantity: 2 }, parts)]);
  f.bills.push(f.voucher('SALE-1', 'INV-a'), f.voucher('SALE-2', 'INV-b'));
  assert.equal((await f.history()).billed.length, 2);
  f.inaccessible.add(f.accountId);
  await f.command('tracked-refresh');
  const page = (filter: string) =>
    f.command('tracked-page', { filter }) as Promise<TrackedBillPage>;
  assert.equal((await page('billed')).orders[0]?.previouslyMatched, true);
  f.bills[0].reference = 'INV-b';
  f.bills[1].reference = 'INV-a';
  await f.command('tracked-refresh');
  assert.equal((await page('billed')).total, 0);
  assert.equal((await page('waiting')).orders[0]?.previousBills?.length, 2);
});

test('an offline connector leaves new Flipkart orders visible and prior bills awaiting recheck', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-20T08:00:00Z') });
  const f = fixture(t);
  f.orders.set('standard', [f.sale('paid')]);
  f.bills.push(f.voucher('SALE-12', 'paid'));
  const first = await f.history();
  assert.ok(first.check?.lastCompleteAt);
  assert.equal(first.check.lastOrdersAt, first.check.lastCompleteAt);
  assert.equal(first.billed[0].bill.number, 'SALE-12');

  const tally = f.sources.tally('');
  f.sources.tally = () => ({
    ...tally,
    readSalesBills: async () => {
      throw new ConnectorUnavailableError('The designated Tally computer is unavailable.');
    },
  });
  t.mock.timers.tick(60_000);
  f.orders.set('selfShip', [{ ...f.sale('new'), marketplaceStatus: 'PACKED' }]);
  await f.command('tracked-refresh');
  f.reopenLookup();
  const page = (await f.command('tracked-page', { filter: 'waiting' })) as TrackedBillPage;
  assert.equal(page.check?.complete, false);
  assert.equal(page.check.lastCompleteAt, first.check.lastCompleteAt);
  assert.equal(page.check.lastOrdersAt, new Date().toISOString());
  assert.equal(page.check.observedOrderCount, 2);
  assert.ok(page.check.groups.every((group) => group.count !== null && !group.error));
  assert.deepEqual(page.billed, []);
  assert.equal(page.total, 1);
  const priorMatches = (await f.command('tracked-page', {
    filter: 'billed',
    search: 'SALE-12',
  })) as TrackedBillPage;
  const paid = priorMatches.orders.find((order) => order.orderItemId === 'paid');
  assert.equal(paid?.previouslyMatched, true);
  assert.deepEqual(priorMatches.billed, []);
  assert.equal(paid?.previousBills?.[0].number, 'SALE-12');
  assert.equal(paid?.previousBills?.[0].verifiedAt, first.check.lastCompleteAt);
  const added = page.orders.find((order) => order.orderItemId === 'new');
  assert.equal(added?.marketplaceStatus, 'PACKED');
  assert.equal(added.savedOnly, undefined);
  assert.equal(added.billCheckIncomplete, true);
  assert.equal(added.canFindBill, false);
  assert.match(page.check.billingIssue!, /connector|Tally computer/i);
  assert.doesNotMatch(page.check.billingIssue!, /ledger|seller access/i);

  t.mock.timers.tick(60_000);
  f.sources.tally = () => tally;
  f.errors.add('express');
  const partial = await f.history();
  assert.equal(partial.check?.lastOrdersAt, page.check.lastOrdersAt);
  assert.equal(partial.check?.lastCompleteAt, first.check.lastCompleteAt);
  assert.equal(partial.check?.billingIssue, undefined);
  assert.equal(partial.check?.groups.find((group) => group.group === 'express')?.count, null);
  f.errors.clear();
  const recovered = await f.history({ checkId: partial.check!.id, retryGroup: 'express' });
  assert.equal(recovered.check?.complete, true);
  assert.equal(recovered.check.lastOrdersAt, new Date().toISOString());
  assert.equal(recovered.check.lastCompleteAt, new Date().toISOString());
  assert.equal(recovered.billed[0].bill.number, 'SALE-12');
});

test('ledger setup and preview distinguish connector failures from a missing Tally ledger', async (t) => {
  const f = fixture(t);
  const tally = f.sources.tally('');
  const billing = new BillingService(f.store, f.sources);
  const scope = { companyId: f.companyId, accountId: f.accountId };
  const ledgers = () => billing.command('/api/billing/ledgers', scope, async () => f.accountId);
  const missingConnector = async () => {
    throw new ConnectorUnavailableError('The designated Tally computer is unavailable.');
  };
  f.sources.tally = () => ({
    ...tally,
    listLedgers: missingConnector,
    readSalesBills: missingConnector,
  });
  await assert.rejects(ledgers(), /connector.*Connections/i);
  await assert.rejects(f.preview(), /connector.*Connections/i);
  f.sources.tally = () => tally;
  assert.deepEqual(await ledgers(), { ledgers: [] });
  await assert.rejects(
    billing.command(
      '/api/billing/preview',
      { ...scope, ledgerId: 'ledger', field: 'manual', reference: 'orderId', days: 7 },
      async () => f.accountId,
    ),
    /ledger is no longer available/,
  );
});

test('a seller-confirmed bill survives repeated connector outages and verifies again without another manual match', async (t) => {
  const f = fixture(t);
  const order = f.sale('manual-offline');
  f.orders.set('standard', [order]);
  f.bills.push(f.voucher('SHOP-56', 'mistyped-reference'));
  const search = (await f.command('find-bill', {
    orderItemId: order.orderItemId,
    billNumber: 'SHOP-56',
  })) as BillLookup;
  await f.command('link-bill', {
    orderItemId: order.orderItemId,
    billId: search.bills[0].id,
    reviewId: search.reviewId,
    acceptReferenceMismatch: true,
  });
  const first = await f.history();
  assert.equal(first.billed[0].method, 'seller-confirmed');
  const links = f.store.readBilling().links;
  const tally = f.sources.tally;
  f.sources.tally = () => ({
    ...tally(''),
    readSalesBills: async () => {
      throw new ConnectorUnavailableError('PC offline');
    },
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    await f.command('tracked-refresh');
    f.reopenLookup();
    const saved = (await f.command('tracked-page', {
      filter: 'billed',
      search: 'SHOP-56',
    })) as TrackedBillPage;
    assert.equal(saved.orders[0].previouslyMatched, true);
    assert.equal(saved.orders[0].previousBills?.[0].method, 'seller-confirmed');
    assert.equal(saved.orders[0].previousBills?.[0].verifiedAt, first.check?.lastCompleteAt);
    assert.equal(saved.orders[0].canFindBill, false);
    assert.equal(saved.billed.length, 0);
    assert.deepEqual(f.store.readBilling().links, links);
  }
  f.sources.tally = tally;
  const recovered = await f.history();
  assert.equal(recovered.check?.complete, true);
  assert.deepEqual(recovered.billed, first.billed);
  assert.deepEqual(f.store.readBilling().links, links);
});

test('a Tally outage preserves searchable past bill numbers without restoring current deductions or cancellation tasks', async (t) => {
  const f = fixture(t);
  const page = (filter: string, search?: string) =>
    f.command('tracked-page', { filter, search }) as Promise<TrackedBillPage>;
  f.orders.set('standard', [
    { ...f.sale('paid'), marketplaceStatus: 'PACKED' },
    { ...f.sale('cancel'), marketplaceStatus: 'CANCELLED', stockDisposition: 'cancelled' },
  ]);
  const bill = { ...f.voucher('SALE-10', 'paid'), externalId: 'hidden-id' };
  f.bills.push(bill);
  const first = await f.history();
  assert.equal(first.billed[0].bill.number, bill.number);
  assert.equal((await page('all', bill.externalId)).total, 0);
  assert.equal((await page('actionable')).total, 0);
  const tally = f.sources.tally;
  f.sources.tally = () => ({
    ...tally(''),
    readSalesBills: async () => {
      throw new Error('offline');
    },
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    await f.command('tracked-refresh');
    f.reopenLookup();
    assert.equal((await page('billed', 'paid')).total, 1);
    assert.equal((await page('actionable')).total, 0);
    const cancelled = (await page('waiting', 'cancel')).orders[0];
    assert.equal(cancelled.verifiedCancellation, true);
    assert.equal((await page('waiting', 'sale-10')).total, 0);
    const saved = await page('billed', 'sale-10');
    assert.equal(saved.orders[0]?.previouslyMatched, true);
    assert.equal(saved.total, 1);
    assert.equal(saved.orders[0].billCheckIncomplete, true);
    assert.equal(saved.orders[0].reserved, undefined);
    assert.equal(saved.orders[0].canFindBill, false);
    assert.deepEqual(saved.billed, []);
    assert.deepEqual(saved.orders[0].previousBills, [
      {
        number: bill.number,
        date: bill.date,
        method: 'automatic',
        verifiedAt: first.check?.lastCompleteAt,
      },
    ]);
  }
  f.sources.tally = tally;
  f.bills.length = 0;
  await f.command('tracked-refresh');
  assert.equal((await page('all', 'sale-10')).total, 0);
  assert.equal((await page('actionable')).orders[0].orderItemId, 'paid');
  await assert.rejects(page('wrong-filter'), /valid order filter/);
});

test('a shipped sale missing only courier-return can create a paused billing mapping and match its exact bill', async (t) => {
  const f = fixture(t, false, 'tracked', 'orderItemId');
  assert.equal(f.stockStatus().current, true);
  const sale: FlipkartBillingOrder = {
    ...f.sale('shipped-item'),
    stockShipmentId: 'shipment',
    marketplaceStatus: 'SHIPPED',
    postDispatchWithoutCourierReturn: true,
    eligibilityUnverified: true,
    stockDisposition: 'uncertain',
    stockDispatchObserved: true,
  };
  const held = { ...sale, orderId: 'held', orderItemId: 'held', marketplaceHold: true };
  f.orders.set('standard', [sale, held]);
  f.bills.push(f.voucher('BILL-22', sale.orderItemId));
  const history = await f.history();
  assert.equal(
    history.orders.find((row) => row.orderItemId === sale.orderItemId)?.mapping?.purpose,
    'billing',
  );
  assert.equal(
    history.orders.find((row) => row.orderItemId === held.orderItemId)?.mapping,
    undefined,
  );
  const input = {
    listingId: 'mapped',
    itemId: 'tyre',
    packSize: 2,
    confirmPackEvidence: true,
    packSource: 'manual',
    expectedUnit: 'ea',
    listingVersion: 1,
    keepPaused: true,
    sourceScope: null,
    tyreFloor: false,
    orderSource: {
      companyId: f.companyId,
      accountId: f.accountId,
      orderItemId: sale.orderItemId,
      listingId: sale.listingId,
      locationId: sale.locationId,
    },
  };
  assert.throws(() => f.service.mapping({ ...input, sourceScope: 'company' }), /tracked sale/);
  assert.throws(
    () =>
      f.service.mapping({
        ...input,
        orderSource: { ...input.orderSource, orderItemId: held.orderItemId },
      }),
    /tracked sale/,
  );
  const state = await f.service.mapAndCalculate(input);
  const listing = state.listings.find((row) => row.id === 'mapped')!;
  assert.equal(listing.paused, true);
  assert.equal(listing.sourceScope, null);
  assert.deepEqual(state.proposals, []);
  const tracked = await f.history();
  assert.equal(
    tracked.billed.find((row) => row.orderItemId === sale.orderItemId)?.bill.number,
    'BILL-22',
  );
  assert.equal(
    tracked.orders.find((row) => row.orderItemId === sale.orderItemId)?.reserved,
    undefined,
  );
  assert.throws(() => requireStockSource(state, listing), /Confirm the stock source/);
  const tally = f.sources.tally;
  f.sources.tally = () => ({
    ...tally(''),
    readSalesBills: async () => {
      throw new ConnectorUnavailableError('PC offline');
    },
  });
  await f.command('tracked-refresh');
  const previous = (await f.command('tracked-page', {
    filter: 'billed',
    search: 'BILL-22',
  })) as TrackedBillPage;
  assert.equal(previous.orders[0]?.previouslyMatched, true);
  assert.deepEqual(previous.billed, []);
});

test('a shipped order with an omitted return flag can link a blank-narration bill; a new observation time preserves the review', async (t) => {
  const f = fixture(t);
  f.store.updateBilling((data) => {
    data.rules[0].field = 'narration';
  });
  const sale = {
    ...f.sale('ceat-line', 'ceat-order'),
    stockShipmentId: 'shipment-ceat',
    postDispatchWithoutCourierReturn: true as const,
    marketplaceStatus: 'SHIPPED',
    statusVerifiedAt: new Date().toISOString(),
    stockDispatchObserved: true as const,
    eligibilityUnverified: true as const,
    stockDisposition: 'uncertain' as const,
  };
  f.orders.set('standard', [sale]);
  f.bills.push(f.voucher('SALE-42', ''));
  const result = await f.history();
  assert.deepEqual(result.billed, []);
  assert.equal(result.orders[0].canFindBill, true);
  assert.equal(result.orders[0].reserved, undefined);
  const inspected = (await f.command('find-bill', {
    orderItemId: sale.orderItemId,
    billNumber: 'SALE-42',
  })) as BillLookup;
  assert.equal(inspected.baseUnits, 2);
  assert.equal(inspected.courierReturnUnreported, true);
  assert.equal(inspected.bills[0].issue, null);
  sale.statusVerifiedAt = new Date(Date.parse(sale.statusVerifiedAt) + 1000).toISOString();
  await f.command('link-bill', {
    reviewId: inspected.reviewId,
    orderItemId: sale.orderItemId,
    billId: inspected.bills[0].id,
  });
  f.reopenLookup();
  const linked = await f.history();
  assert.equal(linked.billed[0].method, 'seller-confirmed');
  assert.equal(linked.orders[0].marketplaceStatus, 'SHIPPED');
  assert.equal(linked.orders[0].courierReturnUnreported, true);
  assert.equal(linked.orders[0].canFindBill, false);
  assert.equal(linked.orders[0].returnReceipt, undefined);
});

test('the first bill found after cancellation or return needs explicit confirmation and preserves the marketplace outcome', async (t) => {
  for (const status of ['CANCELLED', 'RETURNED'] as const) {
    const f = fixture(t);
    f.store.updateBilling((data) => {
      data.rules[0].reference = 'orderItemId';
    });
    const order: FlipkartBillingOrder = {
      ...f.sale('ceat-line', 'ceat-order'),
      marketplaceStatus: status,
      stockShipmentId: 'shipment-ceat',
      ...(status === 'CANCELLED'
        ? { stockDisposition: 'cancelled' }
        : {
            stockDisposition: 'uncertain',
            eligibilityUnverified: true,
            stockReturnVerified: true,
            stockReturnObserved: true,
            stockDispatchObserved: true,
          }),
    };
    f.orders.set('standard', [order]);
    const bill = f.voucher('SALE-42', order.orderItemId);
    f.bills.push(bill);
    const initial = await f.history();
    assert.equal(initial.billed.length, 0);
    assert.equal(initial.orders[0].canFindBill, true);
    if (status === 'CANCELLED') {
      // The completed shipment search may omit an older, previously verified cancellation.
      f.orders.clear();
      const saved = await f.history();
      assert.equal(saved.orders[0].savedOnly, true);
      assert.equal(saved.orders[0].canFindBill, true);
    }
    const review = (await f.command('find-bill', {
      orderItemId: order.orderItemId,
      billNumber: bill.number,
    })) as BillLookup;
    assert.equal(review.bills[0].issue, null);
    assert.equal(review.marketplaceStatus, status);
    await f.command('link-bill', {
      reviewId: review.reviewId,
      orderItemId: order.orderItemId,
      billId: bill.externalId,
    });
    const linked = await f.history();
    assert.equal(linked.billed[0].method, 'seller-confirmed');
    assert.equal(linked.orders[0].marketplaceStatus, status);
    assert.equal(linked.orders[0].returnReceipt, undefined);
  }
});

test('a warehouse order billed while Approved keeps its automatic link when a later check reports cancellation', async (t) => {
  const f = fixture(t, true, 'verify deductions');
  f.store.updateBilling((data) => {
    data.rules[0].reference = 'orderItemId';
  });
  const order = {
    ...f.sale('ceat-line', 'ceat-order'),
    marketplaceStatus: 'APPROVED',
    stockShipmentId: 'shipment-ceat',
  };
  f.orders.set('fbf', [
    {
      ...order,
      billingPreDispatchWithoutCourierReturn: true,
      eligibilityUnverified: true,
      stockDisposition: 'uncertain',
    },
  ]);
  f.bills.push(f.voucher('SALE-42', order.orderItemId));
  const approved = await f.history();
  assert.equal(approved.billed[0]?.method, 'automatic');
  assert.equal(approved.orders[0].marketplaceStatus, 'APPROVED');
  f.reopenLookup();
  f.orders.set('fbf', [
    { ...order, marketplaceStatus: 'CANCELLED', stockDisposition: 'cancelled' },
  ]);
  const cancelled = await f.history();
  assert.equal(cancelled.billed[0]?.bill.number, 'SALE-42');
  assert.equal(cancelled.orders[0].marketplaceStatus, 'CANCELLED');
  assert.deepEqual(f.store.readStockCoverage(f.companyId)?.orders, []);
});

test('the short setup preview preserves a previously verified bill after cancellation and leaves a different matching voucher for explicit confirmation', async (t) => {
  const f = fixture(t, true, 'verify deductions');
  const order = {
    ...f.sale('preview-item', 'preview-order'),
    marketplaceStatus: 'APPROVED',
    stockShipmentId: 'shipment',
  };
  f.orders.set('standard', [order]);
  f.bills.push(f.voucher('ORIGINAL', order.orderId));
  assert.equal((await f.history()).billed[0]?.bill.number, 'ORIGINAL');
  f.orders.set('standard', [
    { ...order, marketplaceStatus: 'CANCELLED', stockDisposition: 'cancelled' },
  ]);
  const checked = await f.preview();
  assert.equal(checked.rows[0].bill?.number, 'ORIGINAL');
  assert.equal(checked.rows[0].marketplaceStatus, 'CANCELLED');
  f.bills.splice(0, 1, f.voucher('DIFFERENT', order.orderId));
  const amended = await f.preview();
  assert.equal(amended.rows[0].bill, null);
  assert.equal(amended.rows[0].canFindBill, true);
});

for (const reference of ['orderItemId', 'invoiceNumber'] as const) {
  test(`a first ${reference} match in narration checks the other sellerâ€™s invoice when courier-return status is missing`, async (t) => {
    const f = fixture(t);
    const peer = marketplaceData('peer', 'other-seller');
    f.store.updateMarketplace((market, state) => {
      market.accounts.push(...peer.accounts);
      market.listings.push({ ...peer.listings[0], id: 'peer-listing' });
      state.accounts.push({ ...state.accounts[0], id: 'peer' });
      state.listings.push({ ...state.listings[0], accountId: 'peer', id: 'peer-mapping' });
    });
    f.store.updateBilling((billing) => {
      billing.rules.push({ ...billing.rules[0], accountId: 'peer', ledgerId: 'peer-ledger' });
      billing.rules[0].reference = reference;
      billing.rules[0].field = 'narration';
    });
    const order = { ...f.sale('ceat-line', 'ceat-order'), invoiceNumber: 'FK-CEAT' };
    f.orders.set('standard', [
      {
        ...order,
        marketplaceStatus: 'SHIPPED',
        stockShipmentId: 'shipment',
        postDispatchWithoutCourierReturn: true,
        stockDispatchObserved: true,
        stockDisposition: 'uncertain',
        eligibilityUnverified: true,
      },
    ]);
    const read = f.sources.orders.readFulfilmentOrders!;
    f.sources.orders.readFulfilmentOrders = async (token, from, to, group, includeInvoices) => {
      if (token !== 'peer' || group !== 'standard')
        return read(token, from, to, group, includeInvoices);
      assert.equal(includeInvoices, true);
      return [
        {
          ...f.sale('peer-line', 'peer-order'),
          listingId: 'peer-listing',
          invoiceNumber: 'FK-PEER',
        },
      ];
    };
    const bill = f.voucher('SALE-42', 'FK-PEER');
    bill.narration = order[reference];
    f.bills.push(bill);
    const contested = await f.history();
    assert.equal(contested.check?.complete, true);
    assert.deepEqual(contested.billed, []);
    const review = (await f.command('find-bill', {
      orderItemId: order.orderItemId,
      billNumber: bill.number,
    })) as BillLookup;
    assert.match(review.bills[0].issue ?? '', /another known order/);
    bill.reference = '';
    assert.equal((await f.history()).billed[0]?.method, 'automatic');
    f.orders.set('express', [{ ...f.sale('four-tyres'), quantity: 2, invoiceLookup: 'failed' }]);
    const partial = await f.history();
    assert.equal(partial.check?.complete, false);
    assert.equal(partial.billed[0]?.bill.number, 'SALE-42');
  });
}

test('open returns stay seller scoped and do not write to stock or billing history', async (t) => {
  const f = fixture(t);
  const before = f.store.readStockCoverage(f.companyId);
  const sale = f.sale('original', 'old');
  const result = {
    checkedAt: sale.orderDate,
    items: [
      {
        returnId: 'return',
        orderItemId: sale.orderItemId,
        orderId: sale.orderId,
        orderDate: sale.orderDate,
        quantity: 1,
        type: 'courier_return' as const,
        createdDate: sale.orderDate,
        shipmentStatus: 'in_transit',
      },
    ],
  };
  f.sources.orders.readOpenReturns = async (token) => {
    assert.equal(token, f.accountId);
    return result;
  };
  assert.deepEqual(await f.command('open-returns', {}), result);
  f.sources.orders.readOpenReturns = async () => {
    throw Error('private');
  };
  await assert.rejects(f.command('open-returns', {}), /Could not check all/);
  assert.deepEqual(f.store.readStockCoverage(f.companyId), before);
  assert.deepEqual(
    f.store.readBillingOrders(f.companyId, f.accountId, sale.orderDate, sale.orderDate),
    [],
  );
});

test('exact order and handover diagnostics stay within the seller and verified pickup location and never journal stock', async (t) => {
  const f = fixture(t);
  const order = f.sale('line', 'OD1234');
  const before = f.store.readStockCoverage(f.companyId);
  f.sources.orders.readExactOrder = async (token, id) => {
    assert.equal(token, f.accountId);
    return {
      orderId: id,
      checkedAt: order.orderDate,
      items: id === order.orderId ? [{ ...order, marketplaceStatus: 'PACKED' }] : [],
    };
  };
  let counts = 0;
  f.sources.orders.readHandoverCount = async (token, pickup) => {
    assert.equal(token, f.accountId);
    assert.equal(pickup, order.locationId);
    counts++;
    return 4;
  };
  const result = (await f.command('lookup-order', {
    orderId: order.orderId,
  })) as MarketplaceOrderLookup;
  assert.equal(result.items[0].quantity, 1);
  const count = (await f.command('pickup-count', {
    orderId: order.orderId,
    locationId: order.locationId,
  })) as { shipmentCount: number };
  assert.equal(count.shipmentCount, 4);
  await assert.rejects(
    f.command('pickup-count', { orderId: order.orderId, locationId: 'elsewhere' }),
    /location/,
  );
  assert.equal(counts, 1);
  assert.deepEqual(f.store.readStockCoverage(f.companyId), before);
  assert.deepEqual(
    f.store.readBillingOrders(f.companyId, f.accountId, order.orderDate, order.orderDate),
    [],
  );
});

test('a changed bill rule invalidates the earlier partial check before requesting more orders', async (t) => {
  const f = fixture(t);
  f.errors.add('express');
  const first = await f.history();
  f.calls.length = 0;
  f.store.updateBilling((data) => {
    data.rules[0].field = 'narration';
  });
  await assert.rejects(
    f.history({ retryGroup: 'express', checkId: first.check?.id }),
    /changed|expired/,
  );
  assert.deepEqual(f.calls, []);
});

test('a missing warehouse location can be completed, but a different known location conflicts', async (t) => {
  const f = fixture(t);
  const sale = f.sale('warehouse-line');
  f.bills.push(f.voucher('TALLY-112', sale.orderId));
  f.orders.set('fbf', [{ ...sale, locationId: '', eligibilityUnverified: true }]);
  const incomplete = await f.history();
  assert.equal(incomplete.billed.length, 0);
  assert.match(incomplete.orders[0].reason, /location/);
  f.orders.set('fbf', [sale]);
  assert.equal((await f.history()).billed[0].bill.number, 'TALLY-112');
  f.orders.set('fbf', [{ ...sale, locationId: 'other' }]);
  assert.equal((await f.history()).orders[0].status, 'review');
  assert.deepEqual(f.store.readStockCoverage(f.companyId)?.orders, []);
});

test('a saved clean billing observation cannot erase a later uncertain stock receipt when Flipkart omits the sale', async (t) => {
  const f = fixture(t);
  const sale = f.sale('line');
  f.orders.set('standard', [sale]);
  f.bills.push(f.voucher('TALLY-32', sale.orderId));
  assert.equal((await f.history()).billed.length, 1);
  const stock = f.store.readStockCoverage(f.companyId)!;
  stock.orders.push({
    accountId: f.accountId,
    order: {
      ...sale,
      stockDisposition: 'uncertain',
      eligibilityUnverified: true,
    },
  });
  f.store.saveStockCoverage(stock);
  f.orders.clear();
  const current = await f.history();
  assert.equal(current.orders[0].status, 'review');
  assert.equal(current.billed.length, 0);
});

test('a voucher claimed by a second seller moves the earlier match to Waiting during an outage', async (t) => {
  const f = fixture(t);
  const peer = marketplaceData('peer', 'other-seller');
  f.store.updateMarketplace((market, state) => {
    market.accounts.push(...peer.accounts);
    market.listings.push({ ...peer.listings[0], id: 'peer-listing' });
    state.accounts.push({ ...state.accounts[0], id: 'peer' });
    state.listings.push({ ...state.listings[0], accountId: 'peer', id: 'peer-mapped' });
  });
  f.store.updateBilling((billing) =>
    billing.rules.push({ ...billing.rules[0], accountId: 'peer', ledgerId: 'peer-ledger' }),
  );
  f.orders.set('standard', [f.sale('original')]);
  f.bills.push(f.voucher('SALE-12', 'original'));
  const tally = f.sources.tally('');
  let offline = false;
  f.sources.tally = () => ({
    ...tally,
    readSalesBills: async (_, ledgerId) => {
      if (ledgerId === 'peer-ledger') return offline ? [f.voucher('SALE-12', 'another')] : [];
      if (offline) throw new Error('Original ledger unavailable');
      return structuredClone(f.bills);
    },
  });
  assert.equal((await f.history()).billed[0]?.bill.number, 'SALE-12');
  offline = true;
  f.inaccessible.add(f.accountId);
  f.sources.orders.readFulfilmentOrders = async (seller, _from, _to, group) =>
    seller === 'peer' && group === 'standard'
      ? [{ ...f.sale('another'), listingId: 'peer-listing' }]
      : [];
  await f.command('tracked-refresh');
  const saved = (await f.command('tracked-page', { filter: 'waiting' })) as TrackedBillPage;
  assert.equal(saved.orders[0]?.previousBills?.[0].number, 'SALE-12');
  assert.equal(saved.orders[0]?.previouslyMatched, undefined);
  assert.deepEqual(saved.billed, []);
});

test('an inaccessible peer holds shared stock-item bill claims and preserves independent seller matches', async (t) => {
  const f = fixture(t);
  const peerId = 'peer';
  const peer = marketplaceData(peerId, 'other-seller');
  f.store.updateMarketplace((market, state) => {
    const remote = market.listings[0];
    const original = state.listings[0];
    market.accounts.push(...peer.accounts);
    market.listings.push(
      { ...peer.listings[0], id: 'peer-listing' },
      { ...remote, id: 'independent-remote', sku: 'OWN-TYRE' },
    );
    state.accounts.push({ ...state.accounts[0], id: peerId });
    state.items.push({ ...state.items[0], id: 'own-tyre', externalId: 'own-ref' });
    state.listings.push(
      { ...original, accountId: peerId, id: 'peer-mapped' },
      { ...original, id: 'own', sku: 'OWN-TYRE', itemId: 'own-tyre' },
    );
  });
  f.inaccessible.add(peerId);
  f.orders.set('standard', [
    f.sale('shared-line'),
    { ...f.sale('independent-line'), sku: 'OWN-TYRE', listingId: 'independent-remote' },
  ]);
  const ownBill = f.voucher('INDEPENDENT', 'independent-line');
  ownBill.lines[0].itemExternalId = 'own-ref';
  const sharedBill = f.voucher('SHARED', 'shared-line');
  f.bills.push(sharedBill, ownBill);
  const noRule = await f.history();
  assert.equal(noRule.check?.complete, true);
  assert.deepEqual(
    noRule.billed.map((r) => r.bill.number),
    ['INDEPENDENT'],
  );
  assert.match(
    noRule.orders.find((r) => r.orderItemId === 'shared-line')!.reason,
    /Confirm its bill matching rule/,
  );
  sharedBill.reference = 'misspelled';
  const search = (await f.command('find-bill', {
    orderItemId: 'shared-line',
    billNumber: 'SHARED',
  })) as BillLookup;
  assert.match(search.bills[0].issue ?? '', /Confirm its bill matching rule/);
  sharedBill.reference = 'shared-line';
  f.store.updateBilling((billing) =>
    billing.rules.push({ ...billing.rules[0], accountId: peerId, ledgerId: 'peer-ledger' }),
  );
  const first = await f.history();
  assert.equal(first.check?.complete, false);
  assert.deepEqual(
    first.billed.map((r) => r.bill.number),
    ['INDEPENDENT'],
  );
  assert.equal(first.orders.find((r) => r.orderItemId === 'shared-line')?.status, 'review');
  for (const group of first.check.groups) {
    assert.equal(group.count, group.group === 'standard' ? 2 : 0);
    assert.ok(group.error, 'A failed peer check must still offer a retry.');
  }
  f.inaccessible.clear();
  f.calls.length = 0;
  const partial = await f.history({ checkId: first.check.id, retryGroup: 'standard' });
  assert.deepEqual(
    f.calls.map((r) => r.group),
    ['standard'],
  );
  assert.equal(partial.check?.groups.find((r) => r.group === 'standard')?.count, 2);
  assert.ok(first.check.lastOrdersAt);
  assert.equal(partial.check.lastOrdersAt, first.check.lastOrdersAt);
  assert.equal(partial.check.groups.find((r) => r.group === 'standard')?.error, undefined);
  assert.ok(partial.check.groups.find((r) => r.group === 'express')?.error);
  assert.equal(partial.orders.find((r) => r.orderItemId === 'shared-line')?.status, 'review');
  const complete = await f.history();
  assert.equal(complete.check?.complete, true);
  assert.equal(complete.billed.length, 2);
  const tally = f.sources.tally('');
  f.sources.tally = () => ({
    ...tally,
    readSalesBills: async (...args) => {
      if (args[1] === 'peer-ledger') throw new Error('peer ledger unavailable');
      return tally.readSalesBills(...args);
    },
  });
  const peerLedgerOutage = await f.history();
  assert.match(peerLedgerOutage.check!.billingIssue!, /Tally/);
  assert.deepEqual(
    peerLedgerOutage.billed.map((row) => row.bill.number),
    ['INDEPENDENT'],
  );
  assert.match(
    peerLedgerOutage.orders.find((row) => row.orderItemId === 'shared-line')!.reason,
    /Tally bills could not be read/,
  );
  f.sources.tally = () => tally;
  sharedBill.reference = 'misspelled';
  const reviewed = (await f.command('find-bill', {
    orderItemId: 'shared-line',
    billNumber: 'SHARED',
  })) as BillLookup;
  assert.equal(reviewed.bills[0].issue, null);
  await f.command('link-bill', {
    orderItemId: 'shared-line',
    billId: reviewed.bills[0].id,
    reviewId: reviewed.reviewId,
    acceptReferenceMismatch: true,
  });
  await f.preview();
  f.errors.add('express');
  const partialPreview = await f.preview();
  assert.match(
    partialPreview.rows.find((row) => row.orderItemId === 'shared-line')!.reason,
    /check is incomplete/,
  );
  assert.equal(
    partialPreview.rows.find((row) => row.orderItemId === 'independent-line')!.bill?.number,
    'INDEPENDENT',
  );
  f.errors.clear();
  f.store.updateBilling((data) => {
    data.rules = data.rules.filter((rule) => rule.accountId !== peerId);
  });
  const unconfiguredPreview = await f.preview();
  assert.match(
    unconfiguredPreview.rows.find((row) => row.orderItemId === 'shared-line')!.reason,
    /Confirm its bill matching rule/,
  );
});
