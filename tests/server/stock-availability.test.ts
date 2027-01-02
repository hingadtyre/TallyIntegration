import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  FlipkartBillingClient,
  summarizeShipments,
  type FlipkartBillingShipment,
  type FlipkartBillingOrder,
} from '../../src/adapters/flipkart-billing.js';
import {
  TallyIdentityError,
  type TallySalesBill,
  type TallyStockItem,
} from '../../src/adapters/tally.js';
import { BillingService, type BillingSources } from '../../src/server/billing-service.js';
import { TrackedBillingService } from '../../src/server/tracked-billing.js';
import { BillLookupService } from '../../src/server/bill-lookup.js';
import type { BillLookup, TrackedBillHistory } from '../../src/shared/billing-contracts.js';
import { saleDay } from '../../src/server/billing-matcher.js';
import {
  mergeOrders,
  reconcileOrders,
  StockAvailabilityService,
  stockIdentityToken,
} from '../../src/server/stock-availability.js';
import { stockConfiguration } from '../../src/server/stock-configuration.js';
import { ConnectorUnavailableError } from '../../src/shared/connector.js';
import type { StockCoverageOrder } from '../../src/shared/stock-coverage.js';
import { desiredStock } from '../../src/server/proposals.js';
import { mappedInventory } from '../support/mapped-inventory.js';
import { marketplaceData } from '../support/marketplace-fixture.js';
import { serverFixture } from '../support/server-fixture.js';

function setup(t: TestContext, sellerPacks = [1], flipkart?: FlipkartBillingClient) {
  const f = serverFixture(t, 'live');
  const companyId = 'tally:books';
  const itemId = 'local-tyre';
  const now = new Date().toISOString();
  const yesterday = saleDay(new Date(Date.now() - 86_400_000).toISOString());
  const orders = new Map<string, FlipkartBillingOrder[]>();
  const bills = new Map<string, TallySalesBill[]>();
  let physical = 6;
  const dates: (string | undefined)[] = [];
  const source = {
    orderReads: 0,
    reconcile: undefined as FlipkartBillingClient['reconcileStockOrders'] | undefined,
    unavailable: '',
    unavailableLedger: '',
    revoked: '',
    dates,
    stockRead: () => physical,
    beforeBills: undefined as (() => Promise<void>) | undefined,
  };
  const otherStock: TallyStockItem[] = [];
  f.store.updateMarketplace((market, state) => {
    state.companies.push({
      id: companyId,
      name: 'Books',
      source: 'tally',
      lastSuccess: now,
      automation: true,
    });
    state.items.push({
      id: itemId,
      companyId,
      externalId: 'tyre',
      name: 'Tyre',
      brand: '',
      unit: 'ea',
      physical,
      version: 1,
      observedAt: now,
      lowStockThreshold: 1,
      keepBackUnits: 0,
    });
    sellerPacks.forEach((packSize, index) => {
      const id = 'seller-' + index;
      const data = marketplaceData(id, 'bound-' + id);
      data.listings[0].id += index;
      market.accounts.push(...data.accounts);
      market.listings.push(...data.listings);
      state.accounts.push({ id, name: id, marketplace: 'flipkart', status: 'not-connected' });
      state.listings.push({
        id: 'map-' + index,
        accountId: id,
        sku: 'TYRE-PAIR',
        title: 'Tyres',
        location: 'warehouse-1',
        itemId,
        packSize,
        packSource: 'manual',
        packEvidence: 'seller',
        sourceScope: 'company',
        verified: true,
        observed: 3,
        observedAt: now,
        policy: 'auto',
        remaining: null,
        paused: false,
        version: 1,
      });
      orders.set(id, [
        {
          orderItemId: 'line',
          orderId: 'purchase-' + index,
          invoiceNumber: null,
          listingId: data.listings[0].id,
          sku: 'TYRE-PAIR',
          locationId: 'warehouse-1',
          orderDate: now,
          quantity: 1,
        },
      ]);
    });
  });
  f.store.updateBilling((data) => {
    for (const accountId of orders.keys())
      data.rules.push({
        companyId,
        accountId,
        ledgerId: accountId,
        ledgerName: accountId,
        field: 'reference',
        reference: 'orderId',
      });
  });
  const sources: BillingSources = {
    orders: flipkart ?? {
      async readFulfilmentOrders(token, from, to, group) {
        if (source.unavailable === token) throw new Error('Offline');
        return group === 'standard'
          ? structuredClone(
              orders.get(token)!.filter((o) => o.orderDate >= from && o.orderDate <= to),
            )
          : [];
      },
      async readOrders() {
        throw new Error('Preview is not a stock source');
      },
      async reconcileStockOrders(...args) {
        return source.reconcile ? source.reconcile(...args) : args[1];
      },
      async readStockOrders(token, from, to, includeInvoices) {
        source.orderReads++;
        if (source.unavailable === token) throw new Error('Offline');
        return structuredClone(
          orders
            .get(token)!
            .filter((o) => o.orderDate >= from && o.orderDate <= to)
            .map((o) => ({ ...o, invoiceNumber: includeInvoices ? o.invoiceNumber : null })),
        );
      },
    },
    tally: () => ({
      async listLedgers() {
        return [];
      },
      async readStock(_company, asOf) {
        dates.push(asOf);
        return [
          { externalId: 'tyre', name: 'Tyre', unit: 'ea', physical: source.stockRead() },
          ...otherStock,
        ];
      },
      async readSalesBills(_company, ledger) {
        await source.beforeBills?.();
        if (source.unavailableLedger === ledger) throw new Error('Ledger offline');
        return structuredClone(bills.get(ledger) ?? []);
      },
    }),
  };
  const access = async (id: string) => ({
    token: id,
    verify: () => {
      if (source.revoked === id) throw new Error('Seller access changed');
    },
  });
  const makeService = () => new StockAvailabilityService(f.store, sources, access);
  let service = makeService();
  const lookup = new BillLookupService(f.store, service, new BillingService(f.store));
  const scope = { companyId, accountId: 'seller-0' };
  const coverage = () => service.coverageCommand('/api/billing/coverage', scope);
  const confirm = (date = yesterday, setupVersion = coverage().setupVersion) =>
    service.coverageCommand('/api/billing/coverage/start', {
      ...scope,
      setupVersion,
      fromDate: date,
      confirmed: true,
    });
  return {
    f,
    orders,
    bills,
    source,
    otherStock,
    companyId,
    itemId,
    confirm,
    coverage,
    reviewSetup: (setupVersion = coverage().setupVersion, confirmed = true) =>
      service.reviewChangedSetup({ ...scope, setupVersion, confirmed }),
    billCommand: (action: string, input: Record<string, unknown> = {}, seller = 'seller-0') =>
      lookup.command('/api/billing/' + action, { companyId, ...input }, seller),
    available: (batch?: object, target = itemId) => service.forItem(companyId, target, batch),
    preview: () => service.forItem(companyId, itemId, undefined, 'preview'),
    checkForResume: () => service.forItem(companyId, itemId, undefined, 'resume'),
    review: () => service.reviewOrders(companyId, 'seller-0'),
    trackedHistory: () =>
      new BillLookupService(
        f.store,
        service,
        new BillingService(f.store),
        new TrackedBillingService(f.store, sources, access, service),
      ).command(
        '/api/billing/tracked-bills',
        { companyId },
        scope.accountId,
      ) as Promise<TrackedBillHistory>,
    track: () => new TrackedBillingService(f.store, sources, access, service).check(scope),
    returnRow: async () =>
      (await service.readBillEvidence(companyId, 'seller-0', 'line')).orders[0].result,
    receive: (token: string, accountId = 'seller-0', confirmed = true) =>
      service.confirmSellableReturn(
        { companyId, orderItemId: 'line', token, confirmed },
        accountId,
        new TrackedBillingService(f.store, sources, access),
      ),
    pendingGroups: (accountId = 'seller-0') =>
      new BillingService(f.store).pendingOrders(
        service,
        { companyId, savedOnly: true },
        accountId,
        false,
      ),
    pending: () => service.pendingHistory(companyId, 'seller-0').orders,
    listingCheck: (input: Record<string, unknown>, recheck: boolean) =>
      new BillingService(f.store).pendingOrders(
        service,
        { companyId, ...input },
        'seller-0',
        recheck,
      ),
    refreshHistory: (accountId?: string) => service.refreshPendingOrders(companyId, accountId),
    scan: (blocks?: Map<string, string>) => service.checkOrders(companyId, {}, blocks),
    inventoryBalance: async () => (await service.inventoryReservations(companyId))[itemId],
    restoreService() {
      f.reopen();
      service = makeService();
    },
    setStock(n: number) {
      physical = n;
      f.store.update((s) => {
        s.items[0].physical = n;
        s.items[0].version++;
      });
    },
    bill(index = 0, id = 'voucher'): TallySalesBill {
      return {
        externalId: id,
        number: 'B1',
        date: saleDay(now),
        reference: 'purchase-' + index,
        narration: '',
        lines: [{ itemExternalId: 'tyre', unit: 'ea', quantity: sellerPacks[index] }],
      };
    },
  };
}

function returned(order: FlipkartBillingOrder): FlipkartBillingOrder {
  return {
    ...order,
    stockShipmentId: 'shipment',
    stockDisposition: 'uncertain',
    stockDispatchObserved: true,
    eligibilityUnverified: true,
    stockReturnObserved: true,
    stockReturnVerified: true,
    marketplaceStatus: 'RETURNED',
    statusVerifiedAt: new Date().toISOString(),
  };
}

test('Publish shares verified books until two minutes from the order cutoff, including bill time', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-20T08:00Z') });
  const s = setup(t);
  s.confirm();
  s.source.beforeBills = async () => t.mock.timers.tick(21_000);
  const batch = {};
  for (let listing = 0; listing < 3; listing++)
    assert.equal((await s.available(batch)).reservedUnits, 1);
  assert.equal(s.source.orderReads, 1);
  t.mock.timers.tick(99_000);
  await s.available(batch);
  assert.equal(s.source.orderReads, 1);
  t.mock.timers.tick(1);
  await s.available(batch);
  assert.equal(s.source.orderReads, 2);
});

test('overlapping publications share a single renewal and never extend the original cutoff', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-20T08:00Z') });
  const s = setup(t);
  s.confirm();
  const batches = [{}, {}, {}];
  s.source.beforeBills = async () => t.mock.timers.tick(30_000);
  for (const batch of batches) await s.available(batch);
  assert.equal(s.source.orderReads, 3, 'each new Publish starts fresh');
  for (const batch of batches) await s.available(batch);
  assert.equal(s.source.orderReads, 3);
  t.mock.timers.tick(90_001);
  for (const batch of batches) await s.available(batch);
  assert.equal(s.source.orderReads, 4);
  assert.equal(s.source.dates.length, 8, 'two Tally reads per order scan');
});

test('Publish follows a newer reservation scan and rechecks a later Tally balance change', async (t) => {
  const s = setup(t);
  s.confirm();
  await s.scan();
  const batch = {};
  const initial = await s.available(batch);
  assert.equal(s.source.orderReads, 2);
  s.orders.get('seller-0')!.push({
    ...s.orders.get('seller-0')![0],
    orderItemId: 'another',
    orderId: 'second',
  });
  await s.scan();
  assert.throws(initial.verify, /changed/);
  assert.equal((await s.available(batch)).available, 4);
  assert.equal(s.source.orderReads, 3);
  s.setStock(5);
  assert.equal((await s.available(batch)).available, 3);
  assert.equal(s.source.orderReads, 4);
});

function billedDelivery(t: TestContext) {
  const s = setup(t);
  s.f.store.updateBilling((data) => {
    data.rules[0].field = 'narration';
    data.rules[0].reference = 'invoiceNumber';
  });
  s.confirm();
  const seller = 'seller-0';
  const sale: FlipkartBillingOrder = {
    ...s.orders.get(seller)![0],
    invoiceNumber: 'INV-001',
    stockShipmentId: 'shipment',
    stockDisposition: 'uncertain',
    stockDispatchObserved: true,
    eligibilityUnverified: true,
    postDispatchWithoutCourierReturn: true,
    marketplaceStatus: 'DELIVERED',
    marketplaceHold: false,
    statusVerifiedAt: new Date(Date.now() - 2000).toISOString(),
  };
  const voucher = { ...s.bill(), reference: '', narration: 'INV-001' };
  s.bills.set(seller, [voucher]);
  s.orders.set(seller, [sale]);
  const disputed: FlipkartBillingOrder = {
    ...returned(sale),
    marketplaceStatus: 'RETURN_REQUESTED',
    statusVerifiedAt: new Date(Date.now() - 1000).toISOString(),
    stockReturnVerified: undefined,
    stockReconciliationRequired: true,
  };
  return { s, sale, seller, voucher, disputed };
}

for (const billed of [true, false]) {
  test(
    'return, cancelled replacement and held replacement reserve only outstanding packs, billed=' +
      billed,
    async (t) => {
      const { s, sale, seller, disputed } = billedDelivery(t);
      s.setStock(11);
      if (!billed) s.bills.clear();
      assert.equal((await s.available()).reservedUnits, billed ? 0 : 1);
      const held: FlipkartBillingOrder = {
        ...sale,
        orderItemId: 'held',
        stockShipmentId: 'next',
        invoiceNumber: null,
        postDispatchWithoutCourierReturn: undefined,
        stockReplacement: true,
        marketplaceStatus: 'APPROVED',
        marketplaceHold: true,
      };
      delete held.stockDispatchObserved;
      const cancelled: FlipkartBillingOrder = {
        ...held,
        orderItemId: 'cancelled',
        stockShipmentId: 'first',
        stockDisposition: 'cancelled',
        marketplaceStatus: 'CANCELLED',
        marketplaceHold: false,
        stockReplacementCancelled: true,
        eligibilityUnverified: undefined,
      };
      s.orders.set(seller, [disputed, cancelled, held]);
      await s.track();
      const blocks = new Map<string, string>();
      await s.scan(blocks);
      assert.deepEqual([...blocks], []);
      assert.equal((await s.available()).available, billed ? 10 : 9);
      s.restoreService();
      assert.equal((await s.available()).reservedUnits, billed ? 1 : 2);
      const tracked = await s.trackedHistory();
      assert.equal(tracked.orders.find((o) => o.orderItemId === 'held')?.reserved?.quantity, 1);
      assert.equal(tracked.orders.find((o) => o.orderItemId === 'held')?.canFindBill, false);
      s.source.unavailableLedger = seller;
      assert.equal((await s.available()).reservedUnits, billed ? 1 : 2);
      s.source.unavailableLedger = '';
      const uncertain: FlipkartBillingOrder = {
        ...cancelled,
        orderItemId: 'unverified',
        stockShipmentId: 'other',
        stockDisposition: 'uncertain',
        stockReconciliationRequired: true,
        eligibilityUnverified: true,
        stockReplacementCancelled: undefined,
        invoiceLookup: 'failed',
      };
      s.orders.set(seller, [disputed, cancelled, held, uncertain]);
      assert.equal((await s.available()).reservedUnits, billed ? 2 : 3);
    },
  );
}

test('a delivered original and two replacement cancellations reconcile independently after restart', async (t) => {
  const { s, sale, seller, disputed } = billedDelivery(t);
  s.setStock(11);
  assert.equal((await s.available()).reservedUnits, 0);
  const replacement: FlipkartBillingOrder = {
    ...sale,
    stockReplacement: true,
    marketplaceStatus: 'APPROVED',
    postDispatchWithoutCourierReturn: undefined,
    marketplaceHold: true,
    invoiceNumber: null,
    orderItemId: 'next',
    stockShipmentId: 'next-box',
  };
  delete replacement.stockDispatchObserved;
  const first: FlipkartBillingOrder = {
    ...replacement,
    marketplaceHold: false,
    marketplaceStatus: 'CANCELLED',
    orderItemId: 'first',
    stockShipmentId: 'first-box',
    stockReconciliationRequired: true,
  };
  s.orders.set(seller, [disputed, first, replacement]);
  await s.track();
  assert.equal((await s.available()).reservedUnits, 2);
  s.restoreService();
  const statusVerifiedAt = new Date().toISOString();
  const delivered = { ...sale, statusVerifiedAt };
  const cancelled: FlipkartBillingOrder = {
    ...replacement,
    marketplaceHold: false,
    marketplaceStatus: 'CANCELLED',
    stockReplacementCancelled: true,
    stockDisposition: 'cancelled',
    eligibilityUnverified: undefined,
    statusVerifiedAt,
  };
  s.orders.set(seller, [delivered, first, cancelled]);
  const blocks = new Map<string, string>();
  await s.scan(blocks);
  assert.deepEqual([...blocks], []);
  assert.equal((await s.available()).available, 10);
  s.restoreService();
  assert.equal((await s.available()).available, 10);
});

test('a cancelled customer return without an earlier bill keeps the original sale reserved', async (t) => {
  const { s, sale, seller, voucher } = billedDelivery(t);
  s.bills.clear();
  s.orders.set(seller, [{ ...sale, stockCancelledReturn: true }]);
  assert.equal((await s.available()).reservedUnits, 1);
  s.bills.set(seller, [voucher]);
  assert.equal((await s.available()).reservedUnits, 0);
});

test('a cancelled return requires the exact delivered sale and its original current deduction', async (t) => {
  const { s, sale, seller, voucher, disputed } = billedDelivery(t);
  assert.equal((await s.available()).reservedUnits, 0);
  s.orders.set(seller, [disputed]);
  await s.track();
  const blocks = new Map<string, string>();
  await s.scan(blocks);
  assert.equal(blocks.size, 0);
  assert.equal((await s.available()).reservedUnits, 0);
  s.bills.clear();
  await assert.rejects(s.available(), /unresolved sale/);
  s.bills.set(seller, [voucher]);
  s.restoreService();
  const delivery = { ...sale, statusVerifiedAt: new Date().toISOString() };
  s.orders.set(seller, [delivery]);
  assert.equal((await s.available()).reservedUnits, 0);
  s.bills.clear();
  assert.equal((await s.available()).reservedUnits, 1);
  s.bills.set(seller, [voucher]);
  const confirmed = {
    ...delivery,
    statusVerifiedAt: new Date().toISOString(),
    stockCancelledReturn: true as const,
  };
  s.orders.set(seller, [confirmed]);
  s.bills.clear();
  await assert.rejects(s.available(), /original Tally/);
  s.bills.set(seller, [{ ...voucher, externalId: 'different' }]);
  await assert.rejects(s.available(), /original Tally/);
  s.bills.set(seller, [voucher]);
  assert.equal((await s.available()).reservedUnits, 0);
  s.source.unavailableLedger = seller;
  await assert.rejects(s.available(), /original Tally/);
  s.source.unavailableLedger = '';
  s.restoreService();
  s.orders.set(seller, [{ ...delivery, statusVerifiedAt: new Date().toISOString() }]);
  assert.equal((await s.available()).reservedUnits, 0);
});

for (const conflict of [false, true]) {
  test(`a ledger outage cannot reuse a saved zero when ${conflict ? 'the return conflicts with delivery' : 'the next delivery omits cancelled-return proof'}`, async (t) => {
    const { s, sale, seller, disputed } = billedDelivery(t);
    assert.equal((await s.available()).reservedUnits, 0);
    if (!conflict) {
      s.orders.set(seller, [disputed]);
      assert.equal((await s.available()).reservedUnits, 0);
      s.orders.set(seller, [
        { ...sale, stockCancelledReturn: true, statusVerifiedAt: new Date().toISOString() },
      ]);
      assert.equal((await s.available()).reservedUnits, 0);
    }
    s.restoreService();
    // The first outage and the changed order must coincide while the saved zero is still valid.
    const saved = () => s.f.store.readReservationInputs(s.companyId)[s.itemId]?.[seller];
    assert.equal(saved()?.units, 0);
    s.source.unavailableLedger = seller;
    s.orders.set(seller, [
      {
        ...(conflict ? disputed : sale),
        statusVerifiedAt: new Date().toISOString(),
        ...(conflict && { marketplaceStatus: 'CANCELLED', stockReturnConflict: true }),
      },
    ]);
    if (conflict) await assert.rejects(s.available(), /unresolved sale/);
    else assert.equal((await s.available()).reservedUnits, 1);
    const order = s.f.store.readStockCoverage(s.companyId)!.orders[0].order;
    assert.equal(order.stockCancelledReturn, undefined);
    assert.equal(order.stockReturnConflict, conflict ? true : undefined);
    assert.equal(order.stockReconciliationRequired, true);
    assert.equal(order.stockReturnObserved, true);
    if (conflict) assert.equal(saved(), undefined);
  });
}

test('a confirmed courier return resolves the cancellation search conflict without adding stock', async (t) => {
  const { s, sale, seller, disputed } = billedDelivery(t);
  assert.equal((await s.available()).reservedUnits, 0);
  s.orders.set(seller, [
    { ...disputed, marketplaceStatus: 'CANCELLED', stockReturnConflict: true },
  ]);
  await s.track();
  await assert.rejects(s.available(), /unresolved sale/);
  s.orders.set(seller, [
    { ...returned(sale), marketplaceStatus: 'RETURN_REQUESTED', stockConfirmedReturn: true },
  ]);
  assert.equal((await s.available()).available, 6);
  assert.equal(
    s.f.store.readStockCoverage(s.companyId)!.orders[0].order.sellableReturnToken,
    undefined,
  );
});

test('a replacement shares an order ID but reserves its own pack until its verified cancellation', async (t) => {
  const { s, sale, seller } = billedDelivery(t);
  assert.equal((await s.available()).reservedUnits, 0);
  const replacement: FlipkartBillingOrder = {
    ...sale,
    orderItemId: 'replacement',
    stockShipmentId: 'replacement-shipment',
    invoiceNumber: null,
    postDispatchWithoutCourierReturn: undefined,
    marketplaceStatus: 'READY_TO_DISPATCH',
    stockReplacement: true,
    stockReplacementVerified: true,
    billingPreDispatchWithoutCourierReturn: true,
  };
  delete replacement.stockDispatchObserved;
  s.orders.set(seller, [sale, replacement]);
  await s.track();
  assert.equal((await s.available()).reservedUnits, 1);
  await s.scan();
  const check = s.f.store.readInventoryReservations()[s.companyId];
  assert.deepEqual(check.items[s.itemId].reservedOrders, [
    { accountId: seller, orderId: sale.orderId, units: 1 },
  ]);
  s.restoreService();
  s.orders.set(seller, [sale]);
  assert.equal((await s.available()).reservedUnits, 1);
  s.orders.set(seller, [
    sale,
    {
      ...replacement,
      marketplaceStatus: 'CANCELLED',
      stockReplacementCancelled: true,
      stockReplacementVerified: undefined,
      billingPreDispatchWithoutCourierReturn: undefined,
      stockDisposition: 'cancelled',
      eligibilityUnverified: undefined,
      statusVerifiedAt: new Date().toISOString(),
    },
  ]);
  assert.equal((await s.available()).reservedUnits, 0);
});

test('a pending replacement cancellation survives restart until later verified on the same shipment', async (t) => {
  const { s, sale, seller } = billedDelivery(t);
  const replacement: FlipkartBillingOrder = {
    ...sale,
    orderItemId: 'retry',
    stockShipmentId: 'child-box',
    invoiceNumber: null,
    postDispatchWithoutCourierReturn: undefined,
    marketplaceStatus: 'READY_TO_DISPATCH',
    stockReplacement: true,
    stockReplacementVerified: true,
    billingPreDispatchWithoutCourierReturn: true,
  };
  delete replacement.stockDispatchObserved;
  s.orders.set(seller, [sale, replacement]);
  await s.track();
  assert.equal((await s.available()).reservedUnits, 1);
  const cancelled: FlipkartBillingOrder = {
    ...replacement,
    marketplaceStatus: 'CANCELLED',
    stockReplacementVerified: undefined,
    billingPreDispatchWithoutCourierReturn: undefined,
    statusVerifiedAt: new Date().toISOString(),
  };
  const pending: FlipkartBillingOrder = {
    ...cancelled,
    stockDisposition: 'uncertain',
    eligibilityUnverified: true,
    stockReconciliationRequired: true,
    stockReplacementCancellationPending: true,
  };
  s.orders.set(seller, [sale, pending]);
  await s.scan();
  await s.track();
  s.restoreService();
  const child = () =>
    s.f.store
      .readStockCoverage(s.companyId)!
      .orders.find((row) => row.order.orderItemId === 'retry')!.order;
  assert.equal(child().stockReplacementCancellationPending, true);
  // A second outage leaves only the ordinary cancellation search available.
  s.orders.set(seller, [
    sale,
    {
      ...cancelled,
      statusVerifiedAt: new Date().toISOString(),
      stockDisposition: 'uncertain',
      eligibilityUnverified: true,
    },
  ]);
  await s.scan();
  s.restoreService();
  assert.equal(child().stockReplacementCancellationPending, true);
  assert.equal(child().stockReconciliationRequired, true);
  assert.equal(child().stockReplacementCancelled, undefined);
  s.orders.set(seller, [
    sale,
    {
      ...cancelled,
      statusVerifiedAt: new Date().toISOString(),
      stockDisposition: 'cancelled',
      stockReplacementCancelled: true,
      eligibilityUnverified: undefined,
    },
  ]);
  assert.equal((await s.available()).reservedUnits, 0);
  assert.equal(child().stockReplacementCancellationPending, undefined);
  s.restoreService();
  assert.equal((await s.available()).reservedUnits, 0);
});

test('an omitted replacement is observed by the stock scan and tracked review and needs a separate deduction', async (t) => {
  const { s, sale, seller, voucher } = billedDelivery(t);
  assert.equal((await s.available()).reservedUnits, 0);
  const replacement: FlipkartBillingOrder = {
    ...sale,
    orderItemId: 'child',
    stockShipmentId: 'parcel',
    stockFulfilment: 'standard',
    stockReplacement: true,
    stockReplacementVerified: true,
    invoiceNumber: 'INV-002',
    marketplaceStatus: 'SHIPPED',
  };
  s.source.reconcile = async (token, orders, previous, includeInvoices, period) => {
    assert.equal(token, seller);
    assert.equal(includeInvoices, true);
    assert.ok(period && period.from <= sale.orderDate && period.to >= sale.orderDate);
    assert.ok(previous.some((o) => o.orderItemId === sale.orderItemId));
    return [...orders, replacement];
  };
  await s.scan();
  const tracked = await s.track();
  assert.ok(tracked.observed.has('child'));
  assert.equal((await s.available()).reservedUnits, 1);
  s.bills.set(seller, [
    voucher,
    { ...voucher, externalId: 'own-bill', number: 'B2', narration: 'INV-002' },
  ]);
  assert.equal((await s.available()).reservedUnits, 0);
  const proofs = Object.fromEntries(
    s.f.store
      .readStockCoverage(s.companyId)!
      .orders.map(({ order }) => [order.orderItemId, order.verifiedDeduction?.billId]),
  );
  assert.deepEqual(proofs, { line: 'voucher', child: 'own-bill' });
});

test('reservation verification rereads stock without history and rejects a changed balance', async (t) => {
  const s = setup(t);
  s.confirm();
  const checked = await s.available();
  const full = t.mock.method(s.f.store, 'read');
  const stock = t.mock.method(s.f.store, 'readStockWithoutActivity');
  checked.verify();
  s.setStock(4);
  assert.throws(() => checked.verify(), /Tally stock changed during this check/);
  assert.equal(stock.mock.callCount(), 2);
  assert.equal(full.mock.callCount(), 0);
});

test('Calculate requires a valid saved check even for a shared seller with zero reservations', async (t) => {
  const s = setup(t, [1, 2]);
  s.orders.set('seller-1', []);
  s.confirm();
  await s.inventoryBalance();
  const calculate = () => s.f.service.calculateAvailable(s.companyId, ['map-0', 'map-1']);
  const first = await calculate();
  assert.deepEqual(
    first.proposals.map((row) => row.quantity),
    [5, 2],
  );
  s.f.store.saveReservationInputs(
    s.companyId,
    s.f.store.readInventoryReservationScope(s.companyId)!,
    {},
    { [s.itemId]: ['seller-1'] },
    new Date().toISOString(),
  );
  const blocked = await calculate();
  assert.deepEqual(
    blocked.calculation.map((row) => row.status),
    ['blocked', 'blocked'],
  );
  assert.ok(blocked.proposals.every((row) => row.stale));
});

test('Calculate holds an omitted pickup and accepts the confirmed pickup for a first write', async (t) => {
  const s = setup(t, [1, 1]);
  for (const id of s.orders.keys()) s.orders.set(id, []);
  s.confirm();
  await s.checkForResume();
  const calculate = () => s.f.service.calculateAvailable(s.companyId, ['map-0', 'map-1']);
  s.f.store.updateMarketplace((market, state) => {
    state.connection.tally = 'online';
    const listing = state.listings.find((row) => row.id === 'map-0')!;
    listing.observedAt = null;
    listing.observed = null;
    const offer = market.listings.find((row) => row.accountId === listing.accountId)!;
    offer.locations = [{ id: 'other-pickup', status: 'ENABLED', quantity: 3 }];
    listing.skuMappingId = offer.id;
  });
  const missing = await calculate();
  assert.equal(missing.calculation[0].status, 'blocked');
  assert.match(missing.calculation[0].reason!, /seller-0.*TYRE-PAIR.*warehouse-1/);
  assert.equal(missing.calculation[1].status, 'ready');
  assert.ok(!missing.proposals.some((draft) => draft.listingId === 'map-0'));

  s.f.store.updateMarketplace((market) => {
    market.listings.find((row) => row.accountId === 'seller-0')!.locations = [];
  });
  const firstWrite = await calculate();
  assert.equal(firstWrite.calculation[0].status, 'ready');
});

test('the Inventory snapshot shows the saved catalogue check for each seller', (t) => {
  const s = setup(t, [1, 2]);
  const first = '2026-11-04T01:00:00.000Z';
  const second = '2026-11-04T02:00:00.000Z';
  s.f.store.updateMarketplace(({ accounts }) => {
    accounts.find((a) => a.id === 'seller-0')!.lastRefreshedAt = first;
    const other = accounts.find((a) => a.id === 'seller-1')!;
    other.lastRefreshedAt = second;
    other.lastRefreshFailed = true;
  });
  s.f.reopen();
  const accounts = s.f.service.snapshot().accounts;
  assert.deepEqual(
    Object.fromEntries(accounts.map((a) => [a.id, [a.lastRefreshedAt, a.lastRefreshFailed]])),
    { 'seller-0': [first, undefined], 'seller-1': [second, true] },
  );
});

test('a new order with an unclear status holds one pack, queues the shared stock and remains under review across retries', async (t) => {
  const s = setup(t, [4, 2]);
  s.setStock(16);
  const [sale] = s.orders.get('seller-0')!;
  const ambiguous: FlipkartBillingOrder = {
    ...sale,
    stockDisposition: 'uncertain',
    stockShipmentId: 'parcel',
    eligibilityUnverified: true,
  };
  s.orders.set('seller-0', [ambiguous]);
  s.orders.set('seller-1', []);
  s.confirm();
  await s.scan();
  const queue = s.f.store.read().listings[0].orderSyncPending;
  assert.ok(queue);
  assert.ok(s.f.store.read().listings.every((listing) => listing.orderSyncPending === queue));
  assert.equal((await s.available()).available, 12);
  const review = await s.returnRow();
  assert.equal(review.status, 'review');
  assert.equal(review.reviewHoldUnits, 4);
  s.restoreService();
  s.setStock(10);
  s.orders.set('seller-0', [ambiguous, ambiguous]);
  assert.equal((await s.checkForResume()).available, 6);
  assert.equal(s.f.store.read().listings[0].orderSyncPending, queue);
  s.orders.set('seller-0', [{ ...sale, stockShipmentId: 'parcel', stockDisposition: 'cancelled' }]);
  assert.equal((await s.available()).available, 10);
});

test('a held approved order without an invoice reserves once and keeps shared listings syncing', async (t) => {
  const s = setup(t, [4, 2]);
  s.setStock(16);
  s.f.store.updateBilling((data) => {
    data.rules[0].reference = 'invoiceNumber';
    data.rules[0].field = 'number';
  });
  const [sale] = s.orders.get('seller-0')!;
  const held: FlipkartBillingOrder = {
    ...sale,
    marketplaceStatus: 'APPROVED',
    marketplaceHold: true,
    stockDisposition: 'uncertain',
    eligibilityUnverified: true,
    invoiceLookup: 'failed',
    stockShipmentId: 'held',
  };
  s.orders.set('seller-0', [held]);
  s.orders.set('seller-1', []);
  s.confirm();
  await s.scan();
  assert.equal((await s.available()).available, 12);
  assert.equal((await s.returnRow()).reviewHoldUnits, 4);
  s.restoreService();
  assert.equal((await s.available()).reservedUnits, 4);
});

test('a split order holds an uncertain shipment and releases verified cancelled and billed siblings', async (t) => {
  const s = setup(t, [2]);
  s.f.store.updateBilling((data) => {
    data.rules[0].field = 'number';
    data.rules[0].reference = 'invoiceNumber';
  });
  s.confirm();
  const [sale] = s.orders.get('seller-0')!;
  const parts: FlipkartBillingShipment[] = [
    {
      shipmentId: 'unclear',
      quantity: 2,
      invoiceNumber: null,
      stockDisposition: 'uncertain',
      eligibilityUnverified: true,
    },
    { shipmentId: 'cancelled', quantity: 1, invoiceNumber: null, stockDisposition: 'cancelled' },
    { shipmentId: 'billed', quantity: 1, invoiceNumber: 'INV-1', marketplaceStatus: 'PACKED' },
  ];
  s.bills.set('seller-0', [{ ...s.bill(), number: 'INV-1', reference: '' }]);
  const order = summarizeShipments({ ...sale, quantity: 4 }, parts);
  s.orders.set('seller-0', [order]);
  assert.equal((await s.available()).reservedUnits, 4);
  const review = await s.returnRow();
  assert.equal(review.status, 'review');
  assert.equal(review.reviewHoldUnits, 4);
  assert.equal(review.shipments?.find((part) => part.shipmentId === 'billed')?.bill?.id, 'voucher');
  s.restoreService();
  s.source.unavailableLedger = 'seller-0';
  assert.equal((await s.available()).reservedUnits, 4);
  s.source.unavailableLedger = '';
  assert.equal((await s.available()).reservedUnits, 4);
  s.orders.set('seller-0', [{ ...order, quantity: 5 }]);
  await assert.rejects(s.available(), /recorded order changed/);
});

test('a newly found backdated order adds its pack once to a legacy seller total during a bill outage', async (t) => {
  const s = setup(t, [4]);
  s.confirm();
  const [sale] = s.orders.get('seller-0')!;
  assert.equal((await s.available()).reservedUnits, 4);
  const scope = s.f.store.readInventoryReservationScope(s.companyId)!;
  const old = s.f.store.readReservationInputs(s.companyId)[s.itemId]['seller-0'];
  const { unit, units, checkedAt } = old;
  s.f.store.saveReservationInputs(s.companyId, scope, {
    [s.itemId]: { 'seller-0': { unit, units, checkedAt } },
  });
  s.orders.set('seller-0', [
    sale,
    {
      ...sale,
      orderItemId: 'found-late',
      stockDisposition: 'uncertain',
      eligibilityUnverified: true,
    },
  ]);
  s.source.unavailableLedger = 'seller-0';
  assert.equal((await s.available()).reservedUnits, 8);
  s.restoreService();
  assert.equal((await s.available()).reservedUnits, 8);
});

test('releasing a seller-confirmed bill prevents the old zero reservation from being reused in a ledger outage', async (t) => {
  const s = setup(t);
  s.confirm();
  const bill = { ...s.bill(), reference: 'counter-sale' };
  s.bills.set('seller-0', [bill]);
  const found = (await s.billCommand('find-bill', {
    orderItemId: 'line',
    billNumber: bill.number,
  })) as BillLookup;
  await s.billCommand('link-bill', {
    orderItemId: 'line',
    billId: bill.externalId,
    reviewId: found.reviewId,
    acceptReferenceMismatch: true,
  });
  const history = (await s.billCommand('tracked-bills')) as TrackedBillHistory;
  assert.equal((await s.available()).reservedUnits, 0);
  s.source.unavailableLedger = 'seller-0';
  assert.equal((await s.available()).reservedUnits, 0);
  await s.billCommand('release-bill', {
    orderItemId: 'line',
    billId: bill.externalId,
    linkToken: history.orders[0].linkToken,
  });
  const draft = await s.f.service.calculateAvailable(s.companyId, ['map-0']);
  assert.equal(draft.calculation[0].status, 'blocked');
  assert.match(draft.calculation[0].reason!, /Refresh inventory/);
  await assert.rejects(s.available(), /bill assignment changed/);
  s.source.unavailableLedger = '';
  s.bills.clear();
  assert.equal((await s.available()).reservedUnits, 1);
});

test('a split cancellation releases only its own units and retained dispatch evidence holds that release', async (t) => {
  const s = setup(t);
  s.confirm();
  const original = s.orders.get('seller-0')![0];
  const active = {
    shipmentId: 'active',
    quantity: 1,
    invoiceNumber: null,
    marketplaceStatus: 'APPROVED',
  };
  const cancelled = {
    shipmentId: 'changed',
    quantity: 1,
    invoiceNumber: null,
    marketplaceStatus: 'CANCELLED',
    stockDisposition: 'cancelled' as const,
  };
  const split: FlipkartBillingOrder = {
    ...original,
    quantity: 2,
    shipments: [active, cancelled],
    stockDisposition: 'uncertain',
    eligibilityUnverified: true,
  };
  s.orders.set('seller-0', [split]);
  assert.equal((await s.available()).reservedUnits, 1);
  const shipped = {
    shipmentId: 'changed',
    quantity: 1,
    invoiceNumber: null,
    marketplaceStatus: 'SHIPPED',
    stockDispatchObserved: true as const,
  };
  s.f.store.saveBillingOrderObservations(s.companyId, 'seller-0', [
    {
      group: 'standard',
      order: {
        ...original,
        quantity: 2,
        stockDispatchObserved: true,
        shipments: [active, shipped],
      },
    },
  ]);
  await assert.rejects(s.available(), /shipment bills or cancellations|conflict|recorded order/i);
});

test('an unbilled whole order item returns to shared stock exactly once, including after restart', async (t) => {
  const s = setup(t, [2]);
  s.confirm();
  s.setStock(10);
  const sale = {
    ...s.orders.get('seller-0')![0],
    stockShipmentId: 'shipment',
    stockDispatchObserved: true as const,
  };
  s.orders.set('seller-0', [sale]);
  assert.equal((await s.available()).available, 8);
  assert.equal((await s.returnRow()).returnReceipt, undefined);
  s.orders.set('seller-0', [returned(sale)]);
  assert.equal((await s.available()).available, 8);
  const action = (await s.returnRow()).returnReceipt!;
  assert.deepEqual([action.quantity, action.unit], [2, 'ea']);
  await assert.rejects(s.receive(action.token, 'seller-0', false), /full quantity/);
  await assert.rejects(s.receive('wrong-token'), /changed/);
  s.bills.set('seller-0', [{ ...s.bill(), reference: 'unrelated-shop-sale' }]);
  assert.deepEqual(await s.receive(action.token), { saved: true });
  assert.equal((await s.available()).available, 10);
  assert.deepEqual(await s.receive(action.token), { saved: true });
  s.restoreService();
  s.orders.set('seller-0', []);
  assert.equal((await s.available()).available, 10);
  assert.equal((await s.returnRow()).status, 'received');
  s.source.unavailable = 'seller-0';
  assert.deepEqual(await s.receive(action.token), { saved: true });
});

for (const reverseBeforeReceipt of [true, false]) {
  test(`a whole split return releases only the unbilled shipment with the billed reversal ${reverseBeforeReceipt ? 'before' : 'after'} receipt`, async (t) => {
    const s = setup(t, [2]);
    s.f.store.updateBilling((data) => {
      data.rules[0].field = 'narration';
      data.rules[0].reference = 'invoiceNumber';
    });
    s.confirm();
    const parent = { ...s.orders.get('seller-0')![0], quantity: 2 };
    const parts: FlipkartBillingShipment[] = ['A', 'B'].map((shipmentId) => ({
      shipmentId,
      quantity: 1,
      marketplaceStatus: 'SHIPPED',
      stockDispatchObserved: true,
      invoiceNumber: 'FK-' + shipmentId,
    }));
    const update = () => s.orders.set('seller-0', [summarizeShipments(parent, parts)]);
    const reportReturn = (index: number) => {
      Object.assign(parts[index], {
        marketplaceStatus: 'RETURNED',
        stockReturnObserved: true,
        stockReturnVerified: true,
        eligibilityUnverified: true,
        stockDisposition: 'uncertain',
      });
      update();
    };
    update();
    s.bills.set('seller-0', [{ ...s.bill(), reference: '', narration: 'FK-A' }]);
    s.setStock(8);
    assert.equal((await s.track()).evidence.orders[0].result.billedQuantity, 1);
    assert.equal((await s.available()).available, 6);
    reportReturn(1);
    assert.equal((await s.returnRow()).returnReceipt, undefined);
    reportReturn(0);
    const action = (await s.returnRow()).returnReceipt!;
    assert.deepEqual([action.quantity, action.reservedQuantity, action.unit], [4, 2, 'ea']);
    await assert.rejects(s.receive(action.token.split('.')[0]), /changed/);
    const reverse = () => {
      s.bills.clear();
      s.setStock(10);
    };
    if (reverseBeforeReceipt) reverse();
    assert.equal((await s.available()).reservedUnits, 2);
    assert.deepEqual(await s.receive(action.token), { saved: true });
    assert.equal((await s.available()).available, reverseBeforeReceipt ? 10 : 8);
    const received = await s.returnRow();
    assert.equal(received.status, 'received');
    assert.equal(received.remainingBaseUnits, 0);
    assert.equal(received.returnReceipt, undefined);
    if (!reverseBeforeReceipt) {
      assert.equal(received.shipments?.[0].bill?.id, 'voucher');
      reverse();
    }
    s.restoreService();
    s.orders.set('seller-0', []);
    assert.equal((await s.available()).available, 10);
    assert.equal((await s.returnRow()).returnReceipt, undefined);
    assert.deepEqual(await s.receive(action.token), { saved: true });
  });
}

for (const missingPickup of [false, true])
  test(`an authenticated seller ID keeps confirmed return and bill receipts with the pickup ${missingPickup ? 'missing during import' : 'available during import'}`, async (t) => {
    const s = setup(t, [2]);
    const seller = 'seller-0';
    s.f.store.updateMarketplace((market) => {
      market.accounts[0].sellerId = null;
      market.listings[0].sellerId = null;
    });
    s.confirm();
    s.setStock(10);
    const original = s.orders.get(seller)![0];
    s.orders.set(seller, [returned(original)]);
    await s.available();
    const action = (await s.returnRow()).returnReceipt!;
    await s.receive(action.token);
    const billed = { ...original, orderId: 'sale-billed', orderItemId: 'line-billed' };
    const unbilled = { ...original, orderId: 'sale-unbilled', orderItemId: 'line-unbilled' };
    s.orders.get(seller)!.push(billed, unbilled);
    s.bills.set(seller, [{ ...s.bill(), reference: billed.orderId }]);
    assert.equal((await s.available()).available, 8);
    await s.track();
    const scope = s.f.store.readInventoryReservationScope(s.companyId)!;
    const inputs = s.f.store.readReservationInputs(s.companyId);
    assert.equal(inputs[s.itemId][seller].units, 2);
    const proofs = () => {
      const rows = s.f.store.readStockCoverage(s.companyId)!.orders;
      return [
        rows.find((row) => row.order.orderItemId === 'line')!.order.sellableReturnToken,
        rows.find((row) => row.order.orderItemId === 'line-billed')!.order.verifiedDeduction
          ?.stockToken,
      ];
    };
    const previous = proofs();
    assert.ok(previous.every(Boolean));
    s.f.store.importCatalogue(seller, 'known', (market) => {
      market.accounts[0].sellerId = 'known';
      market.listings[0].sellerId = 'known';
      if (missingPickup) market.listings[0].locations = [];
    });
    assert.equal(s.coverage().current, true);
    assert.ok(s.f.store.readInventoryReservationScope(s.companyId)!.generation > scope.generation);
    assert.ok(proofs().every((token, i) => token && token !== previous[i]));
    s.restoreService();
    if (missingPickup) {
      await assert.rejects(s.available(), /pickup|mapping|listing/i);
      s.f.store.updateMarketplace((market) => {
        market.listings[0].locations = [{ id: 'warehouse-1', status: 'ENABLED', quantity: 5 }];
      });
    } else {
      assert.deepEqual(s.f.store.readReservationInputs(s.companyId), inputs);
      s.source.unavailable = seller;
      assert.equal((await s.available()).available, 8);
      s.source.unavailable = '';
    }
    s.orders.set(seller, []);
    assert.equal((await s.returnRow()).status, 'received');
    assert.equal((await s.available()).available, 8);
  });

test('a bill first found during a return needs confirmation and its later reversal follows the Tally balance', async (t) => {
  const s = setup(t, [2]);
  s.confirm();
  s.setStock(10);
  const sale = returned(s.orders.get('seller-0')![0]);
  s.orders.set('seller-0', [sale]);
  assert.equal((await s.available()).available, 8);
  const action = (await s.returnRow()).returnReceipt!;
  s.bills.set('seller-0', [s.bill()]);
  s.setStock(8);
  await assert.rejects(s.receive(action.token), /incomplete order and bill evidence/);
  const review = (await s.billCommand('find-bill', {
    orderItemId: 'line',
    billNumber: 'B1',
  })) as BillLookup;
  assert.equal(review.bills[0]?.issue, null);
  await s.billCommand('link-bill', {
    orderItemId: 'line',
    billId: 'voucher',
    reviewId: review.reviewId,
  });
  assert.deepEqual(await s.receive(action.token), { saved: true });
  assert.equal(
    s.f.store.readStockCoverage(s.companyId)!.orders[0].order.sellableReturnToken,
    undefined,
  );
  assert.equal((await s.available()).available, 8);
  assert.equal((await s.returnRow()).status, 'matched');
  s.restoreService();
  s.setStock(10);
  assert.equal((await s.available()).available, 10);
  s.bills.set('seller-0', [{ ...s.bill(), lines: [] }]);
  assert.equal((await s.available()).available, 10);
  assert.equal((await s.returnRow()).status, 'accounted');
});

test('stock can use the exact order-item bill when a shipped order lacks only the courier-return flag', async (t) => {
  const s = setup(t, [2]);
  s.f.store.updateBilling((data) => {
    data.rules[0].reference = 'orderItemId';
  });
  s.confirm();
  const sale: FlipkartBillingOrder = {
    ...s.orders.get('seller-0')![0],
    stockShipmentId: 'shipment',
    stockDisposition: 'uncertain',
    stockDispatchObserved: true,
    eligibilityUnverified: true,
    postDispatchWithoutCourierReturn: true,
    marketplaceStatus: 'SHIPPED',
    marketplaceHold: false,
    statusVerifiedAt: new Date().toISOString(),
  };
  s.orders.set('seller-0', [sale]);
  s.bills.set('seller-0', [s.bill()]);
  assert.equal((await s.available()).reservedUnits, 2);
  s.bills.set('seller-0', [{ ...s.bill(), reference: 'line' }]);
  s.setStock(4);
  assert.equal((await s.available()).available, 4);
  assert.equal((await s.returnRow()).status, 'matched');
  s.restoreService();
  s.orders.set('seller-0', [returned(sale)]);
  assert.equal((await s.returnRow()).status, 'matched');
  assert.equal((await s.available()).reservedUnits, 0);
  s.bills.clear();
  s.setStock(6);
  assert.equal((await s.available()).available, 6);
  s.restoreService();
  s.orders.set('seller-0', []);
  assert.equal((await s.returnRow()).status, 'accounted');
  assert.equal(
    s.f.store.readStockCoverage(s.companyId)!.orders[0].order.sellableReturnToken,
    undefined,
  );
});

for (const recordedIn of ['stock', 'billing']) {
  test(`a bill originally matched on order ID in ${recordedIn} survives a later courier-return omission`, async (t) => {
    const s = setup(t, [2]);
    s.confirm();
    const approved: FlipkartBillingOrder = {
      ...s.orders.get('seller-0')![0],
      marketplaceStatus: 'APPROVED',
      marketplaceHold: false,
      stockShipmentId: 'shipment',
      statusVerifiedAt: new Date().toISOString(),
    };
    s.orders.set('seller-0', [approved]);
    s.bills.set('seller-0', [s.bill()]);
    s.setStock(4);
    if (recordedIn === 'billing') {
      s.source.stockRead = () => {
        throw new Error('Tally stock unavailable');
      };
      assert.equal((await s.track()).evidence.orders[0].result.status, 'matched');
      assert.equal(
        s.f.store.readStockCoverage(s.companyId)!.orders[0].order.verifiedDeduction,
        undefined,
      );
      s.source.stockRead = () => 4;
    } else {
      assert.equal((await s.available()).available, 4);
    }
    s.restoreService();
    s.orders.set('seller-0', [
      {
        ...approved,
        marketplaceStatus: 'SHIPPED',
        stockDisposition: 'uncertain',
        stockDispatchObserved: true,
        postDispatchWithoutCourierReturn: true,
        eligibilityUnverified: true,
        statusVerifiedAt: new Date().toISOString(),
      },
    ]);
    assert.equal((await s.available()).available, 4);
    assert.equal((await s.returnRow()).status, 'matched');
    s.bills.set('seller-0', [s.bill(0, 'another-voucher')]);
    await assert.rejects(s.available(), /unresolved sale/);
    s.bills.set('seller-0', [{ ...s.bill(), reference: 'amended-order-reference' }]);
    await assert.rejects(s.available(), /unresolved sale/);
  });
}

test('a bill verified while packing survives cancellation and reversal without reinstating the reservation', async (t) => {
  const s = setup(t, [2]);
  s.confirm();
  const sale = {
    ...s.orders.get('seller-0')![0],
    stockShipmentId: 'shipment',
    marketplaceStatus: 'PACKED',
    marketplaceHold: false,
  };
  s.orders.set('seller-0', [sale]);
  assert.equal((await s.available()).reservedUnits, 2);
  s.bills.set('seller-0', [s.bill()]);
  s.setStock(4);
  assert.equal((await s.available()).available, 4);
  s.restoreService();
  s.orders.set('seller-0', [
    { ...sale, stockDisposition: 'cancelled', marketplaceStatus: 'CANCELLED' },
  ]);
  assert.equal((await s.available()).available, 4);
  assert.equal((await s.returnRow()).status, 'matched');
  s.bills.clear();
  s.setStock(6);
  assert.equal((await s.available()).available, 6);
  s.restoreService();
  s.orders.set('seller-0', []);
  assert.equal((await s.returnRow()).status, 'accounted');
  assert.equal((await s.available()).reservedUnits, 0);
});

for (const reference of ['orderItemId', 'invoiceNumber'] as const) {
  test(`a first ${reference} match in narration checks the invoice of a seller using order ID before releasing stock`, async (t) => {
    const s = setup(t, [1, 1]);
    s.f.store.updateBilling((data) => {
      data.rules[0].reference = reference;
      data.rules[0].field = 'narration';
    });
    s.confirm();
    const sale: FlipkartBillingOrder = {
      ...s.orders.get('seller-0')![0],
      invoiceNumber: 'FK-SALE',
      marketplaceStatus: 'SHIPPED',
      marketplaceHold: false,
      postDispatchWithoutCourierReturn: true,
      stockShipmentId: 'first-shipment',
      stockDispatchObserved: true,
      stockDisposition: 'uncertain',
      eligibilityUnverified: true,
    };
    s.orders.set('seller-0', [sale]);
    s.orders.set('seller-1', [
      { ...s.orders.get('seller-1')![0], orderItemId: 'peer-line', invoiceNumber: 'FK-PEER' },
    ]);
    const bill = { ...s.bill(), reference: 'FK-PEER', narration: sale[reference]! };
    s.bills.set('seller-0', [bill]);
    await assert.rejects(s.available(), /unresolved|another known order/);
    const coverage = s.f.store.readStockCoverage(s.companyId)!;
    assert.equal(coverage.orders[0].order.verifiedDeduction, undefined);
    assert.equal(
      coverage.orders.find((row) => row.accountId === 'seller-1')?.order.invoiceNumber,
      'FK-PEER',
    );
    bill.reference = '';
    const available = await s.available();
    assert.equal(available.reservedUnits, 1);
    assert.equal(available.available, 5);
    assert.equal(
      s.f.store.readStockCoverage(s.companyId)!.orders[0].order.verifiedDeduction?.billId,
      bill.externalId,
    );
  });
}

test('an old or simultaneous missing-only observation cannot qualify a newer unresolved shipment', async (t) => {
  const s = setup(t);
  s.f.store.updateBilling((data) => {
    data.rules[0].reference = 'orderItemId';
  });
  s.confirm();
  const latest = new Date().toISOString();
  const blocked: FlipkartBillingOrder = {
    ...s.orders.get('seller-0')![0],
    marketplaceStatus: 'SHIPPED',
    marketplaceHold: false,
    stockDisposition: 'uncertain',
    eligibilityUnverified: true,
    stockDispatchObserved: true,
    stockShipmentId: 'same-shipment',
    statusVerifiedAt: latest,
  };
  s.orders.set('seller-0', [blocked]);
  s.bills.set('seller-0', [{ ...s.bill(), reference: blocked.orderItemId }]);
  assert.equal((await s.available()).reservedUnits, 1);
  for (const time of [Date.parse(latest) - 1000, Date.parse(latest)]) {
    s.orders.set('seller-0', [
      {
        ...blocked,
        postDispatchWithoutCourierReturn: true,
        statusVerifiedAt: new Date(time).toISOString(),
      },
    ]);
    assert.equal((await s.available()).reservedUnits, 1);
    assert.equal(
      s.f.store.readStockCoverage(s.companyId)!.orders[0].order.postDispatchWithoutCourierReturn,
      undefined,
    );
  }
  s.restoreService();
  s.orders.set('seller-0', [
    {
      ...blocked,
      postDispatchWithoutCourierReturn: true,
      statusVerifiedAt: new Date(Date.parse(latest) + 1000).toISOString(),
    },
  ]);
  assert.equal((await s.available()).reservedUnits, 0);
});

test('an incomplete seller read, changed quantity or partial bill cannot release a returned pair', async (t) => {
  const s = setup(t, [2]);
  s.confirm();
  const sale = returned(s.orders.get('seller-0')![0]);
  s.orders.set('seller-0', [sale]);
  assert.equal((await s.available()).available, 4);
  const action = (await s.returnRow()).returnReceipt!;
  s.source.unavailable = 'seller-0';
  await assert.rejects(s.receive(action.token), /incomplete/);
  s.source.unavailable = '';
  const bill = s.bill();
  bill.lines[0].quantity = 1;
  s.bills.set('seller-0', [bill]);
  await assert.rejects(s.receive(action.token), /evidence/);
  await assert.rejects(s.available(), /different quantity/);
  s.bills.clear();
  s.orders.set('seller-0', [{ ...sale, quantity: 3 }]);
  await assert.rejects(s.receive(action.token), /evidence|changed/);
  assert.equal(
    s.f.store.readStockCoverage(s.companyId)!.orders[0].order.sellableReturnToken,
    undefined,
  );
});

for (const stable of [false, true]) {
  test(`a bill seen first in tracked history uses independent stock proof when balances are ${stable ? 'stable' : 'unavailable'}`, async (t) => {
    const s = setup(t, [2]);
    s.confirm();
    const sale = s.orders.get('seller-0')![0];
    s.bills.set('seller-0', [s.bill()]);
    if (!stable)
      s.source.stockRead = () => {
        throw new Error('Tally stock offline');
      };
    const check = await s.track();
    assert.equal(check.evidence.orders[0].result.status, 'matched');
    assert.equal(
      !!s.f.store.readStockCoverage(s.companyId)?.orders[0]?.order.verifiedDeduction,
      stable,
    );
    s.restoreService();
    s.source.stockRead = () => 6;
    s.orders.set('seller-0', [returned(sale)]);
    s.bills.clear();
    if (stable) assert.equal((await s.available()).available, 6);
    else await assert.rejects(s.available(), /stock deduction could not be verified/);
  });
}

test('a bill matched before return can provide stock proof later when Tally is available', async (t) => {
  const s = setup(t, [2]);
  s.confirm();
  const sale = s.orders.get('seller-0')![0];
  s.bills.set('seller-0', [s.bill()]);
  s.source.stockRead = () => {
    throw new Error('Tally stock offline');
  };
  assert.equal((await s.track()).evidence.orders[0].result.status, 'matched');
  assert.equal(
    s.f.store.readStockCoverage(s.companyId)?.orders[0]?.order.verifiedDeduction,
    undefined,
  );
  s.restoreService();
  s.orders.set('seller-0', [returned(sale)]);
  s.source.stockRead = () => 4;
  s.setStock(4);
  assert.equal((await s.available()).available, 4);
  assert.equal(
    s.f.store.readStockCoverage(s.companyId)?.orders[0]?.order.verifiedDeduction?.billId,
    'voucher',
  );
  assert.equal((await s.returnRow()).returnReceipt, undefined);
});

test('a complete shipment check records an independently matched bill while another optional invoice needs retry', async (t) => {
  const s = setup(t);
  s.f.store.updateBilling((data) => {
    data.rules[0].reference = 'orderItemId';
  });
  s.confirm();
  const [sale] = s.orders.get('seller-0')!;
  s.orders.set('seller-0', [
    sale,
    {
      ...sale,
      orderItemId: 'other-line',
      orderId: 'other-order',
      invoiceLookup: 'failed',
    },
  ]);
  s.bills.set('seller-0', [{ ...s.bill(), reference: sale.orderItemId }]);
  const check = await s.track();
  assert.equal(check.check.complete, false);
  assert.equal(
    check.evidence.orders.find(({ order }) => order.orderItemId === sale.orderItemId)?.match
      ?.method,
    'automatic',
  );
  assert.equal(
    s.f.store
      .readBillingOrders(s.companyId, 'seller-0', check.check.from, check.check.to)
      .find(({ order }) => order.orderItemId === sale.orderItemId)?.order.billingDeduction?.billId,
    'voucher',
  );
  assert.equal(
    s.f.store
      .readStockCoverage(s.companyId)!
      .orders.find(({ order }) => order.orderItemId === sale.orderItemId)?.order.verifiedDeduction
      ?.billId,
    'voucher',
  );
});

test('return confirmations distinguish sellers sharing stock and order-item IDs', async (t) => {
  const s = setup(t, [2, 2]);
  s.confirm();
  for (const [id, orders] of s.orders) s.orders.set(id, orders.map(returned));
  assert.equal((await s.available()).reservedUnits, 4);
  const action = (await s.returnRow()).returnReceipt!;
  await assert.rejects(s.receive(action.token, 'seller-1'), /changed/);
  assert.deepEqual(await s.receive(action.token), { saved: true });
  assert.equal((await s.available()).reservedUnits, 2);
  assert.deepEqual((await s.inventoryBalance())!.bySeller, [{ accountId: 'seller-1', units: 2 }]);
});

test('fresh cancellation evidence settles a legacy seller-cancellation hold only on the same shipment', async (t) => {
  const s = setup(t);
  s.confirm();
  const sale = { ...s.orders.get('seller-0')![0], stockShipmentId: 'shipment' };
  s.orders.set('seller-0', [
    {
      ...sale,
      stockDisposition: 'uncertain',
      eligibilityUnverified: true,
      stockReconciliationRequired: true,
    },
  ]);
  assert.equal((await s.available()).reservedUnits, 1);
  s.restoreService();
  const cancellation = {
    ...sale,
    stockDisposition: 'cancelled' as const,
    marketplaceStatus: 'CANCELLED',
    marketplaceHold: false,
    statusVerifiedAt: new Date().toISOString(),
  };
  s.orders.set('seller-0', [cancellation]);
  assert.equal((await s.available()).reservedUnits, 0);
  s.orders.set('seller-0', [{ ...cancellation, stockShipmentId: 'another-shipment' }]);
  await assert.rejects(s.available(), /identity/);
});

test('older marketplace observations cannot replace the latest verified status, hold or verification time', async (t) => {
  const s = setup(t);
  s.confirm();
  const sale = s.orders.get('seller-0')![0];
  const recent = new Date().toISOString();
  s.orders.set('seller-0', [
    { ...sale, marketplaceStatus: 'SHIPPED', marketplaceHold: false, statusVerifiedAt: recent },
  ]);
  await s.scan();
  s.orders.set('seller-0', [
    {
      ...sale,
      marketplaceStatus: 'PACKED',
      marketplaceHold: true,
      statusVerifiedAt: new Date(Date.parse(recent) - 60000).toISOString(),
    },
  ]);
  await s.scan();
  s.restoreService();
  s.orders.set('seller-0', [sale]);
  await s.scan();
  assert.partialDeepStrictEqual(s.f.store.readStockCoverage(s.companyId)!.orders[0].order, {
    marketplaceStatus: 'SHIPPED',
    marketplaceHold: false,
    statusVerifiedAt: recent,
  });
});

test('a forward starting date cannot discard a newly observed sale using an old review', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-08-01T08:00:00Z') });
  const s = setup(t);
  s.confirm();
  const before = s.coverage();
  const order = s.orders.get('seller-0')![0];
  order.orderDate = '2026-07-31T12:00:00Z';
  await s.scan();
  const updated = s.coverage();
  assert.notEqual(updated.setupVersion, before.setupVersion);
  assert.throws(() => s.confirm('2026-08-01', before.setupVersion), /recorded orders/);
  assert.equal(s.f.store.readStockCoverage(s.companyId)?.orders.length, 1);

  t.mock.timers.tick(60_000);
  await s.scan();
  assert.equal(s.coverage().setupVersion, updated.setupVersion);
  s.confirm('2026-08-01', updated.setupVersion);
  assert.equal(s.f.store.readStockCoverage(s.companyId)?.orders.length, 0);
});

test('an older mapped sale can be looked up, linked across previews, revalidated and released', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-08-01T08:00:00Z') });
  const s = setup(t);
  s.confirm();
  await s.available();
  const order = s.orders.get('seller-0')![0];
  const bill = { ...s.bill(), reference: 'purchase-typo' };
  s.orders.set('seller-0', []);
  t.mock.timers.setTime(Date.parse('2026-08-25T08:00:00Z'));
  await s.refreshHistory();
  t.mock.timers.setTime(Date.parse('2026-09-08T08:00:00Z'));
  s.bills.set('seller-0', [bill]);
  const history = () => s.billCommand('tracked-bills') as Promise<TrackedBillHistory>;
  const tracked = async () => (await history()).orders[0];
  const search = async () =>
    s.billCommand('find-bill', {
      orderItemId: order.orderItemId,
      billNumber: bill.number,
    }) as Promise<BillLookup>;
  const confirm = (review: BillLookup, acceptReferenceMismatch: boolean) =>
    s.billCommand('link-bill', {
      orderItemId: order.orderItemId,
      billId: bill.externalId,
      reviewId: review.reviewId,
      acceptReferenceMismatch,
    });
  const release = (linkToken: string, seller?: string) =>
    s.billCommand(
      'release-bill',
      {
        orderItemId: order.orderItemId,
        billId: bill.externalId,
        linkToken,
      },
      seller,
    );
  const coverage = s.f.store.readStockCoverage(s.companyId);
  const original = s.f.store.read();
  assert.equal((await tracked()).status, 'reserved');
  assert.deepEqual((await history()).billed, []);
  const first = await search();
  assert.deepEqual(first.bills[0], {
    id: bill.externalId,
    number: bill.number,
    date: bill.date,
    recordedReference: bill.reference,
    lines: [{ itemName: 'Tyre', unit: 'ea', quantity: 1 }],
    referenceMismatch: true,
    issue: null,
  });
  assert.equal(first.expectedReference, order.orderId);
  await assert.rejects(confirm(first, false), /Confirm the different/);
  s.bills.set('seller-0', [{ ...bill, narration: 'changed between requests' }]);
  await assert.rejects(confirm(first, true), /changed/);
  assert.equal(s.f.store.readBilling().links.length, 0);
  await confirm(await search(), true);
  const linked = await tracked();
  assert.equal(linked.status, 'matched');
  assert.equal(linked.manualBillId, bill.externalId);
  assert.equal(linked.canFindBill, false);
  assert.equal(linked.manualBillNumber, bill.number);
  assert.equal(linked.manualBillDate, bill.date);
  assert.ok(linked.linkToken);
  assert.deepEqual((await history()).billed, [
    {
      orderId: order.orderId,
      orderItemId: order.orderItemId,
      orderDate: order.orderDate,
      sku: order.sku,
      bill: { id: bill.externalId, number: bill.number, date: bill.date },
      method: 'seller-confirmed',
    },
  ]);
  assert.deepEqual(s.f.store.readStockCoverage(s.companyId), coverage);
  assert.deepEqual(s.f.store.read(), original);
  assert.equal((await s.available()).reservedUnits, 0);
  await assert.rejects(release(linked.linkToken, 'seller-1'), /match changed/);
  s.bills.set('seller-0', []);
  assert.equal((await tracked()).status, 'review');
  assert.deepEqual((await history()).billed, []);
  await assert.rejects(s.available(), /confirmation needs review/);
  await release(linked.linkToken);
  assert.equal((await tracked()).status, 'reserved');
  s.bills.set('seller-0', [{ ...bill, narration: 'changed between requests' }]);
  await confirm(await search(), true);
  await assert.rejects(release(linked.linkToken), /match changed/);
});

test('Billed verifies retained automatic matches per seller and per order item beyond 30 days', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-08-01T08:00:00Z') });
  const s = setup(t, [1, 1]);
  s.f.store.updateBilling((data) => {
    for (const rule of data.rules) rule.reference = 'orderItemId';
  });
  const sale = s.orders.get('seller-0')![0];
  s.orders
    .get('seller-0')!
    .push(
      { ...sale, orderItemId: 'unbilled-sibling' },
      { ...sale, orderItemId: 'held', stockDisposition: 'uncertain', eligibilityUnverified: true },
      { ...sale, orderItemId: 'returned', stockReconciliationRequired: true },
      { ...sale, orderItemId: 'cancelled', stockDisposition: 'cancelled' },
      { ...sale, orderItemId: 'unknown-listing', listingId: 'unknown', sku: 'other-sku' },
    );
  const first = { ...s.bill(0, 'voucher-a'), number: 'FK/1001', reference: sale.orderItemId };
  const second = { ...s.bill(1, 'voucher-b'), number: 'FK/1002', reference: sale.orderItemId };
  s.bills.set('seller-0', [first]);
  s.bills.set('seller-1', [second]);
  const history = (seller = 'seller-0') =>
    s.billCommand('tracked-bills', {}, seller) as Promise<TrackedBillHistory>;
  assert.deepEqual(await history(), { orders: [], billed: [] });
  s.confirm();
  await s.refreshHistory();
  s.orders.clear();
  s.orders.set('seller-0', []);
  s.orders.set('seller-1', []);
  t.mock.timers.setTime(Date.parse('2026-08-22T08:00:00Z'));
  await s.refreshHistory();
  t.mock.timers.setTime(Date.parse('2026-09-08T08:00:00Z'));
  const saved = s.f.store.readStockCoverage(s.companyId);
  const selected = await history();
  assert.deepEqual(selected.billed, [
    {
      orderItemId: sale.orderItemId,
      orderId: sale.orderId,
      orderDate: sale.orderDate,
      sku: sale.sku,
      bill: { id: first.externalId, number: first.number, date: first.date },
      method: 'automatic',
    },
  ]);
  assert.deepEqual(
    selected.orders.map((o) => [o.orderItemId, o.status]),
    [
      ['cancelled', 'cancelled'],
      ['held', 'review'],
      ['line', 'matched'],
      ['returned', 'review'],
      ['unbilled-sibling', 'reserved'],
      ['unknown-listing', 'unmapped'],
    ],
  );
  assert.deepEqual(
    selected.orders.filter((o) => o.canFindBill).map((o) => o.orderItemId),
    ['cancelled', 'unbilled-sibling'],
  );
  assert.deepEqual(
    (await history('seller-1')).billed.map((row) => row.bill.number),
    [second.number],
  );
  assert.deepEqual(s.f.store.readStockCoverage(s.companyId), saved);
  // Each seller's own match can initially look exact, but a competing claim
  // on the same voucher/item downgrades both when the company reconciles them.
  s.bills.set('seller-1', [first]);
  assert.deepEqual((await history()).billed, []);
  assert.deepEqual((await history('seller-1')).billed, []);
  s.bills.set('seller-1', [second]);
  s.bills.set('seller-0', [{ ...first, lines: [{ ...first.lines[0], quantity: 2 }] }]);
  assert.deepEqual((await history()).billed, []);
});

test('voucher assignment checks competing sellers, new evidence, and expiry before saving', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-08-01T08:00:00Z') });
  const s = setup(t, [1, 1]);
  s.confirm();
  const bill = { ...s.bill(), reference: 'mistyped' };
  const other = s.orders.get('seller-1')![0];
  const search = async () =>
    s.billCommand('find-bill', {
      orderItemId: 'line',
      billNumber: bill.number,
    }) as Promise<BillLookup>;
  const confirm = (review: BillLookup) =>
    s.billCommand('link-bill', {
      orderItemId: 'line',
      billId: bill.externalId,
      reviewId: review.reviewId,
      acceptReferenceMismatch: true,
    });
  s.bills.set('seller-0', [bill]);
  s.source.unavailable = 'seller-1';
  await assert.rejects(search(), /could not verify/i);
  s.source.unavailable = '';
  const review = await search();
  s.bills.set('seller-0', [{ ...bill, narration: 'Order ' + other.orderId }]);
  await assert.rejects(confirm(review), /changed/);
  assert.match((await search()).bills[0].issue ?? '', /another known order/);
  s.bills.set('seller-0', [bill]);
  const expires = await search();
  t.mock.timers.tick(600_001);
  await assert.rejects(confirm(expires), /expired/);
  assert.equal(s.f.store.readBilling().links.length, 0);
  await confirm(await search());
  assert.equal((await s.available()).reservedUnits, 1);
  other.invoiceNumber = bill.reference;
  await assert.rejects(s.available(), /review/);
  assert.equal(
    s.f.store.readStockCoverage(s.companyId)!.orders.find((e) => e.accountId === 'seller-1')!.order
      .invoiceNumber,
    bill.reference,
  );
  other.invoiceNumber = null;
  await assert.rejects(s.available(), /review/);
});

test('a stock check holds a previously matched bill when the Flipkart invoice disappears and releases it on verification', async (t) => {
  let invoice: 'issued' | 'missing' | 'pdf' = 'issued';
  const flipkart = new FlipkartBillingClient({
    request: async (url, options) => {
      if (String(url).endsWith('/invoices')) {
        if (invoice === 'pdf')
          return new Response(null, { headers: { 'Content-Type': 'application/pdf' } });
        return Response.json({
          invoices:
            invoice === 'missing'
              ? []
              : [
                  {
                    shipmentId: 'shipment',
                    invoiceNumber: 'FK-17',
                    orderItems: [{ orderItemId: sale.orderItemId }],
                  },
                ],
        });
      }
      const { filter } = JSON.parse(String(options?.body));
      const included =
        filter.type === 'preDispatch' && !filter.hold && filter.shipmentTypes[0] === 'NORMAL';
      return Response.json({
        hasMore: false,
        shipments: included
          ? [
              {
                shipmentId: 'shipment',
                shipmentType: 'NORMAL',
                locationId: sale.locationId,
                hold: false,
                orderItems: [
                  {
                    ...sale,
                    status: 'PACKED',
                    is_replacement: false,
                    courierReturn: false,
                    serviceProfile: 'NON_FBF',
                  },
                ],
              },
            ]
          : [],
      });
    },
  });
  const s = setup(t, [1], flipkart);
  const [sale] = s.orders.get('seller-0')!;
  s.f.store.updateBilling((data) => {
    data.rules[0].reference = 'invoiceNumber';
  });
  s.confirm();
  s.bills.set('seller-0', [{ ...s.bill(), reference: 'FK-17' }]);
  s.f.store.update((state) => {
    state.connection.tally = 'online';
  });
  s.f.service.calculate(s.companyId, ['map-0']);
  const draft = () => s.f.store.read().proposals.find((row) => row.listingId === 'map-0');
  for (const unavailable of ['missing', 'pdf'] as const) {
    assert.equal((await s.available()).reservedUnits, 0);
    await s.scan();
    assert.equal(draft()?.quantity, 6);
    assert.ok(!draft()?.stale);
    invoice = unavailable;
    await assert.rejects(s.available(), /Retry the invoice check/);
    await s.scan();
    assert.equal(draft()?.stale, true);
    assert.match(s.f.store.read().listings[0].proposalIssue ?? '', /Retry the invoice check/);
    invoice = 'issued';
  }
  assert.equal((await s.available()).reservedUnits, 0);
});

test('a denied optional peer-invoice lookup preserves an ordinary deduction and holds a provisional match', async (t) => {
  let returnedByFlipkart = false;
  let invoiceReads = 0;
  const flipkart = new FlipkartBillingClient({
    request: async (url, options) => {
      if (String(url).endsWith('/invoices')) {
        invoiceReads++;
        return new Response(null, { status: 403 });
      }
      const { filter } = JSON.parse(String(options?.body));
      const included =
        filter.type === 'postDispatch' &&
        filter.shipmentTypes[0] === 'NORMAL' &&
        filter.states[0] === 'SHIPPED';
      return Response.json({
        hasMore: false,
        shipments: included
          ? [
              {
                shipmentId: 'shipment',
                shipmentType: 'NORMAL',
                locationId: sale.locationId,
                hold: false,
                orderItems: [
                  {
                    ...sale,
                    status: returnedByFlipkart ? 'RETURNED' : 'SHIPPED',
                    is_replacement: false,
                    courierReturn: returnedByFlipkart,
                    serviceProfile: 'NON_FBF',
                  },
                ],
              },
            ]
          : [],
      });
    },
  });
  const s = setup(t, [1], flipkart);
  const [sale] = s.orders.get('seller-0')!;
  s.confirm();
  s.bills.set('seller-0', [s.bill()]);
  assert.equal((await s.available()).reservedUnits, 0);
  assert.equal(invoiceReads, 0);
  assert.equal((await s.available()).reservedUnits, 0);
  assert.ok(invoiceReads > 0);
  assert.equal(s.f.store.readStockCoverage(s.companyId)!.orders[0].order.invoiceLookup, 'failed');
  returnedByFlipkart = true;
  await assert.rejects(s.available(), /Retry the invoice check/);
  assert.ok(s.f.store.readStockCoverage(s.companyId)!.orders[0].order.stockReturnObserved);
});

test('a restock can publish five and the matching Tally sale leaves five available', async (t) => {
  const s = setup(t);
  await assert.rejects(s.available(), /Order matching, choose Set starting stock/);
  s.confirm();
  s.setStock(4);
  assert.equal((await s.available()).available, 3);
  s.setStock(6);
  const restocked = await s.available();
  assert.equal(restocked.available, 5);
  s.setStock(5);
  assert.throws(restocked.verify, /changed/);
  s.bills.set('seller-0', [s.bill()]);
  assert.equal((await s.available()).available, 5);
  // A shop bill with the same quantity and a different reference never releases this sale.
  s.bills.set('seller-0', [{ ...s.bill(), reference: 'SHOP-1' }]);
  assert.equal((await s.available()).available, 4);
});

test('order checks keep calculated proposals current across sellers with sync off and paused listings', async (t) => {
  const s = setup(t, [1, 2, 1, 1]);
  const first = s.orders.get('seller-0')![0];
  const second = { ...first, orderItemId: 'second', orderId: 'second-order' };
  for (const id of s.orders.keys()) s.orders.set(id, []);
  s.confirm();
  s.f.store.update((state) => {
    state.connection.tally = 'online';
    state.companies.find((c) => c.id === s.companyId)!.automation = false;
  });
  s.f.service.calculate(s.companyId, ['map-0', 'map-1']);
  await s.f.service.pause(s.companyId, ['map-1'], true);
  s.f.service.edit(s.companyId, 'map-2', 4);
  const originalEdit = s.f.store.read().proposals.find((row) => row.listingId === 'map-2');
  const calculated = () => {
    const state = s.f.store.read();
    assert.deepEqual(
      state.proposals.find((row) => row.listingId === 'map-2'),
      originalEdit,
    );
    assert.ok(!state.proposals.some((row) => row.listingId === 'map-3'));
    assert.ok(state.listings.every((row) => !row.orderSyncPending && !row.syncPendingItemVersion));
    assert.equal(state.listings[1].paused, true);
    assert.ok(!state.proposals.find((row) => row.listingId === 'map-1')?.resumeOnPublish);
    return ['map-0', 'map-1'].map((id) => state.proposals.find((row) => row.listingId === id));
  };
  const quantities = () => calculated().map((row) => row?.quantity);
  assert.deepEqual(quantities(), [6, 3]);
  s.orders.set('seller-0', [first]);
  const baseline = s.f.store.readStockCoverage(s.companyId);
  assert.equal((await s.preview()).available, 5);
  assert.deepEqual(s.f.store.readStockCoverage(s.companyId), baseline);
  assert.deepEqual(quantities(), [6, 3]);
  await s.scan();
  assert.deepEqual(quantities(), [5, 2]);
  const stable = calculated();
  const writes = t.mock.method(s.f.store, 'update');
  await s.scan();
  assert.deepEqual(calculated(), stable, 'identical evidence preserves the reviewed calculations');
  assert.equal(writes.mock.callCount(), 0, 'unchanged calculations require no snapshot write');
  writes.mock.restore();
  s.orders.set('seller-0', [first, second]);
  await s.scan();
  assert.deepEqual(quantities(), [4, 2]);
  s.orders.set('seller-0', [{ ...second, stockDisposition: 'cancelled' }]);
  await s.scan();
  assert.deepEqual(quantities(), [5, 2], 'a verified cancellation releases only its units');
  s.bills.set('seller-0', [s.bill()]);
  await s.scan();
  assert.deepEqual(quantities(), [6, 3], 'a newly matched bill releases the remaining reservation');
  assert.equal(s.f.store.read().items[0].version, 1);
  s.source.unavailable = 'seller-0';
  assert.match((await s.scan()) ?? '', /Using saved stock inputs/);
  assert.deepEqual(quantities(), [6, 3]);
  assert.ok(calculated().every((draft) => !draft?.stale));
  s.source.unavailable = '';
  s.bills.set('seller-0', []);
  s.restoreService();
  s.f.store.update((state) => {
    state.connection.tally = 'online';
    delete state.companies.find((company) => company.id === s.companyId)!.stockIssue;
  });
  await s.scan();
  assert.deepEqual(quantities(), [5, 2], 'saved receipts remain available after restart');
});

test('Inventory reports each seller’s reserved units and carries a checked seller through an outage', async (t) => {
  const s = setup(t, [3, 1]);
  s.confirm();
  await s.scan();
  assert.equal((await s.inventoryBalance()).units, 4);
  assert.deepEqual((await s.inventoryBalance()).bySeller, [
    { accountId: 'seller-0', units: 3 },
    { accountId: 'seller-1', units: 1 },
  ]);
  s.bills.set('seller-0', [s.bill(0)]);
  await s.scan();
  assert.equal((await s.inventoryBalance()).units, 1);
  assert.deepEqual((await s.inventoryBalance()).bySeller, [{ accountId: 'seller-1', units: 1 }]);
  s.source.unavailable = 'seller-1';
  assert.match((await s.scan()) ?? '', /Using saved stock inputs/);
  assert.equal((await s.inventoryBalance()).units, 1);
  s.source.unavailable = '';
  s.bills.set('seller-1', [s.bill(1, 'other-voucher')]);
  await s.scan();
  assert.equal((await s.inventoryBalance()).units, 0);
  assert.deepEqual((await s.inventoryBalance()).bySeller, []);
  s.setStock(2);
  assert.equal((await s.inventoryBalance()).physical, 2);
});

test('a sale first seen in Inventory stays reserved across a restart and a shorter seller response', async (t) => {
  const s = setup(t, [3, 1]);
  s.confirm();
  assert.equal((await s.inventoryBalance()).units, 4);
  s.restoreService();
  s.orders.set('seller-0', []);
  assert.deepEqual((await s.inventoryBalance()).bySeller, [
    { accountId: 'seller-0', units: 3 },
    { accountId: 'seller-1', units: 1 },
  ]);
  s.bills.set('seller-0', [s.bill(0)]);
  assert.equal((await s.inventoryBalance()).units, 1);
});

test('a scheduled check saves each verified balance and keeps prior figures for incomplete items', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-20T08:00:00Z') });
  const s = setup(t, [3, 1]);
  const otherId = 'spare';
  s.f.store.update((state) => {
    state.items[0].keepBackUnits = 1;
    state.items.push({ ...state.items[0], id: otherId, externalId: otherId, physical: 7 });
  });
  s.otherStock.push({ externalId: otherId, name: 'Spare', unit: 'ea', physical: 7 });
  s.confirm();
  const saved = () => s.f.store.readInventoryReservations()[s.companyId];
  const cutoff = new Date().toISOString();
  s.source.stockRead = () => {
    t.mock.timers.tick(1_000);
    return 6;
  };
  assert.equal(await s.scan(), undefined);
  assert.equal(saved().lastSuccessfulAt, cutoff);
  const { evidenceVersion, ...balance } = saved().items[s.itemId];
  assert.ok(evidenceVersion);
  assert.deepEqual(balance, {
    checkedAt: cutoff,
    physical: 6,
    itemVersion: 1,
    unit: 'ea',
    keepBackUnits: 1,
    units: 4,
    reservedOrders: [
      { accountId: 'seller-0', orderId: 'purchase-0', units: 3 },
      { accountId: 'seller-1', orderId: 'purchase-1', units: 1 },
    ],
    bySeller: [
      { accountId: 'seller-0', units: 3 },
      { accountId: 'seller-1', units: 1 },
    ],
  });
  const oldSpare = saved().items[otherId];
  assert.equal(oldSpare.units, 0, 'items without listings also receive a verified balance');
  assert.equal((await s.inventoryBalance()).checkedAt, cutoff);
  assert.equal(s.source.dates.length, 2, 'drafts and the Inventory read share both Tally reads');

  s.otherStock.length = 0;
  s.bills.set('seller-0', [s.bill()]);
  assert.match((await s.scan()) ?? '', /1 stock item/);
  assert.equal(saved().lastSuccessfulAt, cutoff);
  assert.equal(saved().latestWholeCheckFailed, true);
  assert.equal(saved().items[s.itemId].units, 1);
  assert.deepEqual(saved().items[otherId], oldSpare);
  assert.match(saved().issues[otherId], /Tally balance changed/);
  const lastGood = saved().items;

  s.source.unavailableLedger = 'seller-0';
  assert.match((await s.scan()) ?? '', /Could not verify/);
  assert.match(saved().issues[s.itemId], /sales bill read failed/);
  assert.equal(saved().items[s.itemId].units, lastGood[s.itemId].units);
  assert.deepEqual(saved().items[otherId], oldSpare);
  const mixed = saved().items;
  s.restoreService();
  assert.deepEqual(saved().items, mixed);
});

test('Resume sync and publication save their verified observations and reject expired evidence', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-20T08:00:00Z') });
  const s = setup(t, [2]);
  s.confirm();
  const saved = () => s.f.store.readInventoryReservations()[s.companyId];
  await s.preview();
  assert.equal(saved(), undefined);
  const initial = await s.checkForResume();
  assert.equal(initial.available, 4);
  assert.equal(saved().items[s.itemId].units, 2);
  assert.equal(saved().lastSuccessfulAt, undefined);
  assert.equal(saved().attemptedAt, undefined, 'an item calculation is not a company-wide check');

  t.mock.timers.tick(5 * 60_000);
  s.bills.set('seller-0', [s.bill()]);
  assert.equal((await s.available()).available, 6);
  const latest = saved().items[s.itemId];
  assert.equal(latest.units, 0);
  assert.equal(latest.checkedAt, new Date().toISOString());
  assert.throws(initial.verify, /two-minute/);

  t.mock.timers.tick(1_000);
  s.source.stockRead = () => {
    t.mock.timers.tick(70_000);
    return 6;
  };
  await assert.rejects(s.available(), /two-minute/);
  assert.deepEqual(saved().items[s.itemId], latest);
  assert.match(saved().issues[s.itemId], /two-minute/);
});

test('a stock item imported during a company scan leaves that check incomplete', async (t) => {
  const s = setup(t);
  s.confirm();
  s.source.stockRead = () => {
    s.source.stockRead = () => 6;
    s.f.store.update((state) => {
      state.items.push({ ...state.items[0], id: 'new-item', externalId: 'new-item' });
    });
    return 6;
  };
  assert.match((await s.scan()) ?? '', /1 stock item/);
  const saved = s.f.store.readInventoryReservations()[s.companyId];
  assert.equal(saved.latestWholeCheckFailed, true);
  assert.equal(saved.lastSuccessfulAt, undefined);
  assert.match(saved.issues['new-item'], /Tally stock changed/);
  assert.ok(saved.items[s.itemId]);
});

test('a sale first seen by Resume sync stays reserved when later checks omit it', async (t) => {
  const s = setup(t, [2]);
  s.confirm();
  assert.equal((await s.checkForResume()).available, 4);
  assert.equal(s.f.store.read().listings[0].orderSyncPending, undefined);

  s.orders.set('seller-0', []);
  s.restoreService();
  assert.equal(
    (await s.checkForResume()).available,
    4,
    'another resume check retains the unbilled pair',
  );
  const order = s.f.store.readStockCoverage(s.companyId)!.orders[0].order;
  assert.equal(order.orderItemId, 'line');
  assert.ok(!order.stockSyncQueued, 'Resume sync records a reservation without dispatching a sale');
  assert.equal(
    (await s.available()).available,
    4,
    'protected publication sees the same reservation',
  );
  s.bills.set('seller-0', [s.bill()]);
  s.setStock(4);
  assert.equal(
    (await s.checkForResume()).reservedUnits,
    0,
    'the matching Tally deduction releases it',
  );
});

test('sum pack units across accounts even when both sellers use the same order-item ID', async (t) => {
  const s = setup(t, [1, 2]);
  s.confirm();
  const checked = await s.available();
  assert.equal(checked.available, 3);
  s.source.revoked = 'seller-1';
  assert.throws(checked.verify, /access/);
  s.source.revoked = '';
  s.orders.set('seller-0', []);
  s.orders.set('seller-1', []);
  s.restoreService();
  assert.equal((await s.available()).available, 3);
  s.bills.set('seller-1', [s.bill(1)]);
  assert.equal((await s.available()).available, 5);
});

test('one item keep-back precedes pack size, the tyre minimum and the allowance across sellers', async (t) => {
  const s = setup(t, [1, 2]);
  s.orders.set('seller-1', []);
  s.confirm();
  s.setStock(8);
  s.f.store.update((state) => {
    state.connection.tally = 'online';
    state.items[0].keepBackUnits = 2;
    state.items[0].version++;
    state.listings[1].tyreFloor = false;
  });
  const state = s.f.store.read();
  const [single, pair] = state.listings;
  const checked = await s.available();
  assert.deepEqual([checked.physical, checked.reservedUnits, checked.available], [8, 1, 5]);
  assert.equal(
    desiredStock(state, single),
    6,
    'the local estimate uses keep-back before verified orders',
  );
  assert.equal(desiredStock(state, single, 'current', checked.available), 5);
  assert.equal(desiredStock(state, pair, 'current', checked.available), 2);
  assert.equal(desiredStock(state, { ...pair, tyreFloor: true }, 'current', checked.available), 5);
  assert.equal(
    desiredStock(
      state,
      { ...pair, tyreFloor: true, policy: 'limited', remaining: 1 },
      'current',
      checked.available,
    ),
    1,
  );
  s.setStock(7);
  s.bills.set('seller-0', [s.bill()]);
  assert.equal((await s.available()).available, 5, 'a matched bill accounts for the sale once');
  s.setStock(2);
  const exhausted = await s.available();
  assert.equal(exhausted.available, 0);
  assert.equal(
    desiredStock(s.f.store.read(), { ...pair, tyreFloor: true }, 'current', exhausted.available),
    0,
  );
});

test('a failed seller check keeps already observed sales and cannot advance verified coverage', async (t) => {
  const s = setup(t, [1, 2]);
  s.confirm();
  s.source.unavailable = 'seller-1';
  await assert.rejects(s.available(), /verify/);
  assert.equal(s.f.store.readStockCoverage(s.companyId)?.checkedThrough, null);
  s.orders.set('seller-0', []);
  s.source.unavailable = 'seller-0';
  assert.equal(
    (await s.available()).available,
    3,
    'the first seller’s successful input survived its peer’s first failure',
  );
  assert.equal(s.f.store.readStockCoverage(s.companyId)?.checkedThrough, null);
  s.source.unavailable = '';
  assert.equal((await s.available()).available, 3);
});

test('a fresh Tally sale uses the earlier four-unit reservation and the matching bill releases it once', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-03T08:00:00Z') });
  const s = setup(t, [4]);
  s.setStock(16);
  s.confirm();
  assert.equal((await s.checkForResume()).available, 12);
  const savedAt = new Date().toISOString();
  t.mock.timers.tick(3 * 60 * 60_000);
  s.setStock(14);
  s.source.unavailable = 'seller-0';
  const mixed = await s.available();
  assert.equal(mixed.available, 10);
  assert.match(mixed.fallback!, /Flipkart order read failed/);
  const observation = s.f.store.readInventoryReservations()[s.companyId].items[s.itemId];
  assert.equal(observation.checkedAt, savedAt);
  assert.equal(observation.sources?.tallyAt, new Date().toISOString());
  assert.deepEqual(observation.bySeller, [{ accountId: 'seller-0', units: 4 }]);
  await assert.rejects(s.preview(), /verify/);
  const observedAt = s.f.store.read().items[0].observedAt;
  s.f.store.update((state) => {
    state.items[0].observedAt = null;
  });
  assert.throws(mixed.verify, /Tally stock changed/);
  s.f.store.update((state) => {
    state.items[0].observedAt = observedAt;
  });
  s.source.stockRead = () => {
    throw new TallyIdentityError('The stock belongs to another company.');
  };
  await assert.rejects(s.checkForResume(), /verify|company/);
  s.source.stockRead = () => s.f.store.read().items[0].physical!;
  s.restoreService();
  assert.equal((await s.checkForResume()).available, 10);
  s.source.unavailable = '';
  s.setStock(10);
  s.bills.set('seller-0', [s.bill()]);
  const recovered = await s.available();
  assert.deepEqual(
    [recovered.available, recovered.reservedUnits, recovered.fallback],
    [10, 0, undefined],
  );
});

test('partial seller reads combine a new order with a saved reservation across retries and restart', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-03T08:00:00Z') });
  const s = setup(t, [2, 4]);
  const orderA = s.orders.get('seller-0')![0];
  s.orders.set('seller-0', []);
  s.setStock(14);
  s.confirm();
  await s.scan();
  const firstCheck = new Date().toISOString();
  t.mock.timers.tick(60_000);
  s.orders.set('seller-0', [orderA]);
  s.source.unavailable = 'seller-1';
  assert.match((await s.scan())!, /Using saved/);
  const snapshot = s.f.store.readInventoryReservations()[s.companyId];
  assert.equal(snapshot.lastSuccessfulAt, firstCheck);
  const item = snapshot.items[s.itemId];
  assert.deepEqual(item.bySeller, [
    { accountId: 'seller-0', units: 2 },
    { accountId: 'seller-1', units: 4 },
  ]);
  assert.deepEqual(
    item.sources?.sellers.map((seller) => [seller.accountId, seller.checkedAt]),
    [
      ['seller-0', new Date().toISOString()],
      ['seller-1', firstCheck],
    ],
  );
  s.restoreService();
  assert.equal((await s.available()).available, 8);
  s.orders.set('seller-0', []);
  assert.equal((await s.available()).available, 8);
});

test('a first failed check preserves independently verified zeroes and blocks only the dependent item', async (t) => {
  const s = setup(t, [1, 1]);
  const otherId = 'wheel';
  s.f.store.update((state) => {
    state.items.push({ ...state.items[0], id: otherId, externalId: otherId, physical: 7 });
    state.listings[1].itemId = otherId;
  });
  s.otherStock.push({ externalId: otherId, name: 'Wheel', unit: 'ea', physical: 7 });
  s.orders.set('seller-0', []);
  s.orders.set('seller-1', []);
  s.confirm();
  s.source.unavailable = 'seller-1';
  assert.equal((await s.checkForResume()).available, 6);
  await assert.rejects(s.available(undefined, otherId), /no successful reservation check/);
  s.source.unavailable = 'seller-0';
  assert.equal((await s.checkForResume()).available, 6);
  assert.equal((await s.available(undefined, otherId)).available, 7);
  assert.deepEqual(Object.keys(s.f.store.readReservationInputs(s.companyId, otherId)), [otherId]);
  assert.deepEqual(
    Object.keys(s.f.store.readReservationInputs(s.companyId)).sort(),
    [s.itemId, otherId].sort(),
  );
});

for (const problem of ['pickup', 'package'] as const) {
  test(`a disputed ${problem} keeps a saved seller sale with its shared item across an order outage`, async (t) => {
    const s = setup(t, [2, 1, 1]);
    const sale = s.orders.get('seller-0')![0];
    for (const seller of s.orders.keys()) s.orders.set(seller, []);
    const wheel = 'wheel';
    s.f.store.updateMarketplace((market, state) => {
      const source = state.listings[0];
      source.packSource = 'packages';
      source.packageAvailable = true;
      source.packageCount = 2;
      market.listings[0].packageCount = 2;
      state.items.push({ ...state.items[0], id: wheel, externalId: wheel, physical: 7 });
      state.listings[2].itemId = wheel;
    });
    s.otherStock.push({ externalId: wheel, name: 'Wheel', unit: 'ea', physical: 7 });
    const start = s.confirm().from;
    await s.scan();
    assert.equal((await s.available()).available, 6);
    s.f.store.updateMarketplace((market, state) => {
      if (problem === 'pickup') market.listings[0].observedAt = null;
      else {
        market.listings[0].packageCount = 3;
        state.listings[0].packageCount = 3;
        state.listings[0].verified = false;
      }
    });
    assert.equal(s.coverage().current, true);
    const reason = /seller-0, SKU TYRE-PAIR, pickup warehouse-1/;
    assert.equal(
      (await s.available()).available,
      6,
      'a complete check with no sale allows a healthy sibling',
    );
    s.source.unavailable = 'seller-0';
    await assert.rejects(s.available(), reason, 'an earlier zero cannot cover a missed sale');
    assert.equal((await s.available({}, wheel)).available, 7);
    s.f.store.saveBillingOrders(s.companyId, 'seller-0', 'standard', [sale]);
    await assert.rejects(s.available(), reason);
    assert.equal(
      s.f.store.readStockCoverage(s.companyId)?.orders[0].order.orderItemId,
      sale.orderItemId,
    );
    s.restoreService();
    s.source.unavailable = '';
    await assert.rejects(s.available(), reason, 'a later empty order read retains the known sale');
    assert.equal((await s.available({}, wheel)).available, 7);
    s.f.store.updateMarketplace((market, state) => {
      market.listings[0].observedAt = new Date().toISOString();
      market.listings[0].packageCount = 2;
      state.listings[0].packageCount = 2;
      state.listings[0].verified = true;
    });
    assert.equal((await s.available()).available, 4);
    assert.equal(s.coverage().from, start);
  });
}

test('a verified cancellation releases only its unbilled reservation during a Tally outage', async (t) => {
  const s = setup(t, [2]);
  const sale = s.orders.get('seller-0')![0];
  sale.stockShipmentId = 'A';
  const second = { ...sale, orderId: 'second', orderItemId: 'second-line', stockShipmentId: 'B' };
  s.orders.set('seller-0', [sale, second]);
  s.confirm();
  assert.equal((await s.available()).reservedUnits, 4);
  s.source.unavailableLedger = 'seller-0';
  s.source.stockRead = () => {
    throw new Error('Tally offline');
  };
  s.orders.set('seller-0', [{ ...sale, stockDisposition: 'cancelled' }]);
  assert.equal((await s.checkForResume()).reservedUnits, 2);
  s.restoreService();
  s.orders.set('seller-0', []);
  assert.equal((await s.available()).reservedUnits, 2);
});

for (const group of ['standard', 'selfShip', 'express'] as const) {
  test(`a retained ${group} sale omitted by the stock search respects its reservation scope`, async (t) => {
    const s = setup(t, [2]);
    const sale = s.orders.get('seller-0')![0];
    s.orders.set('seller-0', []);
    s.setStock(10);
    s.confirm();
    await s.scan();
    s.f.store.saveBillingOrders(s.companyId, 'seller-0', group, [sale]);
    const covered = group !== 'express';
    assert.equal((await s.checkForResume()).available, covered ? 8 : 10);
    assert.equal((await s.available()).available, covered ? 8 : 10);
    assert.equal(!!s.f.store.read().listings[0].orderSyncPending, covered);
    if (covered) {
      s.orders.set('seller-0', [sale]);
      assert.equal((await s.available()).reservedUnits, 2);
      assert.equal(s.f.store.readStockCoverage(s.companyId)?.orders.length, 1);
    }
  });
}

for (const omitted of [false, true]) {
  test(`a sale seen in billing first creates its proposal once when stock ${omitted ? 'omits' : 'repeats'} it`, async (t) => {
    const s = setup(t, [2]);
    s.f.store.update((state) => {
      state.connection.tally = 'online';
      state.companies[0].automation = false;
    });
    s.confirm();
    await s.track();
    if (omitted) s.orders.set('seller-0', []);
    await s.scan();
    const state = s.f.store.read();
    assert.deepEqual(
      state.proposals.map((draft) => draft.quantity),
      [2],
    );
    assert.equal(state.listings[0].orderProposalPending, undefined);
    assert.equal(state.listings[0].orderSyncPending, undefined);
    s.f.store.update((state) => {
      state.proposals = [];
    });
    await s.scan();
    assert.deepEqual(s.f.store.read().proposals, [], 'a discarded proposal stays discarded');
  });
}

test('billing-first sales keep a single sync and proposal request across a failed stock search and restart', async (t) => {
  const s = setup(t, [2]);
  s.f.store.update((state) => {
    state.connection.tally = 'online';
  });
  s.confirm();
  await s.track();
  s.source.unavailable = 'seller-0';
  await s.scan();
  const pending = s.f.store.read().listings[0];
  assert.equal(pending.orderProposalPending, true);
  assert.ok(pending.orderSyncPending);
  assert.equal(s.f.store.readStockCoverage(s.companyId)?.checkedThrough, null);
  s.restoreService();
  await s.scan();
  assert.equal(s.f.store.read().listings[0].orderSyncPending, pending.orderSyncPending);
  s.source.unavailable = '';
  s.f.store.update((state) => {
    state.connection.tally = 'online';
    delete state.companies[0].stockIssue;
  });
  s.orders.set('seller-0', []);
  await s.scan();
  const recovered = s.f.store.read();
  assert.equal(recovered.listings[0].orderProposalPending, undefined);
  assert.equal(recovered.listings[0].orderSyncPending, pending.orderSyncPending);
  assert.deepEqual(
    recovered.proposals.map((draft) => draft.quantity),
    [2],
  );
});

for (const split of [false, true]) {
  test(`a verified sale after a cancellation restores the ${split ? 'split' : 'single'} hold and queues one decrease during a bill outage`, async (t) => {
    const s = setup(t, [2]);
    const sale = s.orders.get('seller-0')![0];
    const observe = (cancelled: boolean, offset: number) => {
      const part = {
        shipmentId: 'B',
        quantity: 1,
        invoiceNumber: null,
        marketplaceStatus: cancelled ? 'CANCELLED' : 'PACKED',
        statusVerifiedAt: new Date(Date.parse(sale.orderDate) + offset).toISOString(),
        ...(cancelled && { stockDisposition: 'cancelled' as const }),
      };
      s.orders.set('seller-0', [
        split
          ? summarizeShipments({ ...sale, quantity: 2 }, [
              { shipmentId: 'A', quantity: 1, invoiceNumber: null },
              part,
            ])
          : { ...sale, ...part, stockShipmentId: part.shipmentId },
      ]);
    };
    observe(false, 0);
    s.confirm();
    assert.equal((await s.available()).reservedUnits, split ? 4 : 2);
    observe(true, 1);
    assert.equal((await s.available()).reservedUnits, split ? 2 : 0);
    s.f.store.update((state) => {
      delete state.listings[0].orderSyncPending;
    });
    s.source.unavailableLedger = 'seller-0';
    observe(false, 2);
    let duringCheck: Awaited<ReturnType<typeof s.f.service.calculateAvailable>> | undefined;
    s.source.beforeBills = async () => {
      duringCheck = await s.f.service.calculateAvailable(s.companyId, ['map-0']);
    };
    assert.equal((await s.available()).reservedUnits, split ? 4 : 2);
    s.source.beforeBills = undefined;
    assert.equal(duringCheck?.calculation[0].status, 'blocked');
    const after = await s.f.service.calculateAvailable(s.companyId, ['map-0']);
    assert.equal(after.proposals[0].quantity, split ? 1 : 2);
    const queued = s.f.store.read().listings[0].orderSyncPending;
    assert.ok(queued);
    await s.available();
    assert.equal(s.f.store.read().listings[0].orderSyncPending, queued);
  });
}

for (const expanded of [true, false]) {
  test(`a reversed bill stays reserved when a split is ${expanded ? 'first seen' : 'repeated'} offline`, async (t) => {
    const s = setup(t, [2]);
    s.f.store.updateBilling((data) => {
      data.rules[0].field = 'number';
      data.rules[0].reference = 'invoiceNumber';
    });
    const sale = s.orders.get('seller-0')![0];
    sale.stockShipmentId = 'A';
    sale.invoiceNumber = 'invoice-A';
    const split = summarizeShipments({ ...sale, quantity: 2 }, [
      { shipmentId: 'A', quantity: 1, invoiceNumber: 'invoice-A' },
      { shipmentId: 'B', quantity: 1, invoiceNumber: 'invoice-B' },
    ]);
    if (!expanded) s.orders.set('seller-0', [split]);
    s.bills.set('seller-0', [{ ...s.bill(), number: 'invoice-A', reference: '' }]);
    s.confirm();
    assert.equal((await s.available()).reservedUnits, expanded ? 0 : 2);
    s.bills.set('seller-0', []);
    assert.equal((await s.available()).reservedUnits, expanded ? 2 : 4);
    s.source.unavailableLedger = 'seller-0';
    s.orders.set('seller-0', [split]);
    assert.equal((await s.available()).reservedUnits, 4);
    s.restoreService();
    s.orders.set('seller-0', []);
    assert.equal((await s.available()).reservedUnits, 4);
  });

  test(`a cancelled child ${expanded ? 'first seen' : 'updated'} offline does not signal another sale`, async (t) => {
    const s = setup(t, [2]);
    const sale = s.orders.get('seller-0')![0];
    sale.stockShipmentId = 'A';
    const first = { shipmentId: 'A', quantity: 1, invoiceNumber: null };
    const second = { shipmentId: 'B', quantity: 1, invoiceNumber: null };
    const parent = { ...sale, quantity: 2 };
    if (!expanded) s.orders.set('seller-0', [summarizeShipments(parent, [first, second])]);
    s.confirm();
    assert.equal((await s.available()).reservedUnits, expanded ? 2 : 4);
    s.f.store.update((state) => {
      delete state.listings[0].orderSyncPending;
      delete state.listings[0].orderProposalPending;
    });
    s.source.unavailableLedger = 'seller-0';
    s.orders.set('seller-0', [
      summarizeShipments(parent, [first, { ...second, stockDisposition: 'cancelled' }]),
    ]);
    assert.equal((await s.available()).reservedUnits, 2);
    const listing = s.f.store.read().listings[0];
    assert.equal(listing.orderProposalPending, undefined);
    assert.equal(listing.orderSyncPending, undefined);
  });
}

test('a split seen offline reserves new units without counting billed or cancelled shipments again', async (t) => {
  const s = setup(t, [2]);
  s.f.store.updateBilling((data) => {
    data.rules[0].field = 'number';
    data.rules[0].reference = 'invoiceNumber';
  });
  const sale = s.orders.get('seller-0')![0];
  sale.stockShipmentId = 'A';
  sale.invoiceNumber = 'invoice-A';
  s.bills.set('seller-0', [{ ...s.bill(), number: 'invoice-A', reference: '' }]);
  s.confirm();
  assert.equal((await s.available()).reservedUnits, 0);
  s.source.unavailableLedger = 'seller-0';
  s.orders.set('seller-0', [
    summarizeShipments({ ...sale, quantity: 4 }, [
      { shipmentId: 'A', quantity: 1, invoiceNumber: 'invoice-A' },
      { shipmentId: 'B', quantity: 2, invoiceNumber: 'invoice-B' },
      { shipmentId: 'C', quantity: 1, invoiceNumber: null, stockDisposition: 'cancelled' },
    ]),
  ]);
  assert.equal((await s.available()).reservedUnits, 4);
  s.restoreService();
  s.orders.set('seller-0', []);
  assert.equal((await s.available()).reservedUnits, 4);
  s.source.unavailableLedger = '';
  assert.equal((await s.available()).reservedUnits, 4);
});

test('a Tally or ledger outage retains the old deduction, adds a newly known order once and requires stable books to release it', async (t) => {
  const s = setup(t, [2]);
  const original = s.orders.get('seller-0')![0];
  s.setStock(14);
  s.confirm();
  assert.equal((await s.checkForResume()).reservedUnits, 2);
  const second = { ...original, orderId: 'second', orderItemId: 'second-line' };
  s.orders.set('seller-0', [original, second]);
  s.source.unavailableLedger = 'seller-0';
  assert.equal((await s.available()).reservedUnits, 4);
  s.restoreService();
  assert.equal((await s.available()).reservedUnits, 4);
  s.bills.set('seller-0', [s.bill()]);
  s.source.unavailableLedger = '';
  s.source.stockRead = () => {
    throw new Error('Offline');
  };
  assert.equal((await s.available()).reservedUnits, 4);
  assert.equal(
    s.f.store.readStockCoverage(s.companyId)!.orders[0].order.verifiedDeduction,
    undefined,
  );
  s.setStock(12);
  s.source.stockRead = () => 12;
  const now = await s.checkForResume();
  assert.deepEqual([now.physical, now.reservedUnits, now.available], [12, 2, 10]);
});

function simulateInventoryRead(s: ReturnType<typeof setup>, balance: number | 'offline') {
  if (balance === 'offline') {
    const unavailable = () => {
      throw new ConnectorUnavailableError('Tally computer offline');
    };
    s.source.stockRead = unavailable;
    s.source.beforeBills = unavailable;
    s.f.store.update((state) => {
      state.connection.tally = 'not-checked';
      state.companies[0].stockIssue = 'read-failed';
    });
    return;
  }
  s.source.beforeBills = undefined;
  s.source.stockRead = () => balance;
  s.setStock(balance);
  s.f.store.update((state) => {
    state.connection.tally = 'online';
    delete state.companies[0].stockIssue;
    const at = new Date().toISOString();
    state.companies[0].lastSuccess = at;
    state.items[0].observedAt = at;
  });
}

for (const split of [false, true]) {
  test(`a tracked ${split ? 'shipment' : 'whole order'} bill cannot release stock from an older balance during an outage`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-03T08:00:00Z') });
    const s = setup(t, [2]);
    const [sale] = s.orders.get('seller-0')!;
    const bill = s.bill();
    if (split) {
      s.f.store.updateBilling((data) => {
        data.rules[0].field = 'number';
        data.rules[0].reference = 'invoiceNumber';
      });
      sale.quantity = 2;
      sale.shipments = [
        { shipmentId: 'A', quantity: 1, invoiceNumber: 'invoice-A', marketplaceStatus: 'PACKED' },
        { shipmentId: 'B', quantity: 1, invoiceNumber: 'invoice-B', marketplaceStatus: 'PACKED' },
      ];
      sale.marketplaceStatus = 'PACKED';
      bill.number = 'invoice-A';
      bill.reference = '';
    }
    s.orders.set('seller-0', []);
    s.confirm();
    assert.equal((await s.available()).available, 6);

    // Order matching reads the posted pair before Inventory sees the new balance.
    t.mock.timers.tick(1_000);
    s.orders.set('seller-0', [{ ...sale, orderDate: new Date().toISOString() }]);
    s.bills.set('seller-0', [bill]);
    s.source.stockRead = () => {
      if (!split) {
        // An overlapping Inventory poll confirms six while the first reply is in
        // flight. The second balance read must still retire that newer observation.
        t.mock.timers.tick(1_000);
        s.f.store.update((state) => {
          const at = new Date().toISOString();
          state.companies[0].lastSuccess = at;
          state.items[0].observedAt = at;
        });
      }
      s.source.stockRead = () => 4;
      return 4;
    };
    await s.track();
    const order = s.f.store.readStockCoverage(s.companyId)!.orders[0].order;
    const proof = split ? order.verifiedShipmentDeductions?.[0] : order.verifiedDeduction;
    assert.equal(proof?.billId, bill.externalId);
    assert.equal(s.f.store.read().items[0].physical, 6);

    t.mock.timers.tick(1_000);
    s.restoreService();
    simulateInventoryRead(s, 'offline');
    await assert.rejects(s.available(), /Refresh the current Tally stock item/);
    t.mock.timers.tick(1_000);
    simulateInventoryRead(s, 4);
    const recovered = await s.available();
    assert.deepEqual([recovered.available, recovered.reservedUnits], split ? [2, 2] : [4, 0]);
  });
}

test('a balance contradicted by a live stock check stays blocked through a restart and an outage', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-03T08:00:00Z') });
  const s = setup(t, [1, 1]);
  s.f.store.update((state) => {
    state.items.push({ ...state.items[0], id: 'wheel', externalId: 'wheel', physical: 7 });
    state.listings[1].itemId = 'wheel';
  });
  s.otherStock.push({ externalId: 'wheel', name: 'Wheel', unit: 'ea', physical: 7 });
  s.orders.set('seller-0', []);
  s.confirm();
  const earlier = await s.available();
  assert.equal(earlier.available, 6);
  const peer = await s.available(undefined, 'wheel');
  assert.equal(peer.available, 6);
  t.mock.timers.tick(1_000);
  s.source.stockRead = () => 1;
  await assert.rejects(s.available(), /Tally balance changed/);
  assert.throws(earlier.verify, /Tally stock changed/);
  peer.verify();

  t.mock.timers.tick(1_000);
  s.restoreService();
  simulateInventoryRead(s, 'offline');
  await assert.rejects(s.available(), /Refresh the current Tally stock item/);
  const offlinePeer = await s.available(undefined, 'wheel');
  assert.equal(offlinePeer.available, 6);
  assert.ok(offlinePeer.fallback);

  t.mock.timers.tick(1_000);
  simulateInventoryRead(s, 1);
  assert.equal((await s.available()).available, 1);
});

test('a contradicted balance blocks calculated drafts and publication until Inventory verifies it again', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 6, packSize: 1, tyreFloor: false });
  const { companyId, id } = s.item;
  const ids = [s.listing.id];
  await s.service.inventoryReservations(companyId);
  const ready = await s.service.calculateAvailable(companyId, ids);
  assert.equal(ready.proposals[0].quantity, 6);
  const review = await s.service.prepareReview(companyId, ids);

  s.setPhysical(1);
  await assert.rejects(s.f.service.availableStock(companyId, id), /Tally balance changed/);
  s.setTallyOutage('all');
  await s.service.refresh(companyId);
  const held = s.service.snapshot();
  assert.equal(held.inventoryReservations?.[companyId].items[id].physical, 6);
  assert.equal(held.proposals[0].stale, true);
  assert.equal((await s.service.publish(review.id)).rows[0].status, 'blocked');
  const blocked = await s.service.calculateAvailable(companyId, ids);
  assert.equal(blocked.calculation[0].status, 'blocked');
  s.service.automation(companyId, true);
  await s.service.refresh(companyId);
  assert.equal(s.f.writes.length, 0);

  s.setTallyOutage(null);
  s.setPhysical(6);
  await s.service.refresh(companyId);
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [6],
  );
});

test('a late stock reply cannot retire a newer Inventory observation of the same quantity', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-03T08:00:00Z') });
  const s = setup(t);
  s.confirm();
  assert.equal((await s.available()).available, 5);
  s.source.stockRead = () => {
    t.mock.timers.tick(1_000);
    simulateInventoryRead(s, 6);
    return 1;
  };
  await assert.rejects(s.available(), /Tally balance changed/);
  const latest = new Date().toISOString();
  assert.equal(s.f.store.read().items[0].observedAt, latest);
  simulateInventoryRead(s, 'offline');
  assert.equal((await s.available()).available, 5);
});

test('a delayed final balance cannot attach a bill deduction to newer conflicting stock', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-03T08:00:00Z') });
  const s = setup(t, [2]);
  const [sale] = s.orders.get('seller-0')!;
  s.orders.set('seller-0', []);
  s.confirm();
  assert.equal((await s.available()).available, 6);
  t.mock.timers.tick(1_000);
  s.orders.set('seller-0', [{ ...sale, orderDate: new Date().toISOString() }]);
  s.bills.set('seller-0', [s.bill()]);
  let reads = 0;
  s.source.stockRead = () => {
    if (++reads === 2) {
      t.mock.timers.tick(1_000);
      simulateInventoryRead(s, 6);
    }
    return 4;
  };
  assert.equal((await s.track()).evidence.orders[0].result.status, 'matched');
  assert.equal(reads, 2);
  const order = s.f.store.readStockCoverage(s.companyId)!.orders[0].order;
  assert.equal(order.verifiedDeduction, undefined);
  simulateInventoryRead(s, 'offline');
  assert.equal((await s.available()).available, 4);
});

test('a conflicting bill invalidates the seller input until a complete recheck resolves it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-03T08:00:00Z') });
  const s = setup(t, [2]);
  s.confirm();
  assert.equal((await s.checkForResume()).reservedUnits, 2);
  t.mock.timers.tick(1_000);
  const badBill = s.bill();
  badBill.lines[0].quantity = 1;
  s.bills.set('seller-0', [badBill]);
  await assert.rejects(s.checkForResume(), /quantity|review/i);
  s.restoreService();
  s.source.unavailableLedger = 'seller-0';
  await assert.rejects(s.checkForResume(), /no successful reservation check/i);
  assert.equal(s.f.store.readInventoryReservations()[s.companyId].items[s.itemId].units, 2);
  t.mock.timers.tick(1_000);
  s.source.unavailableLedger = '';
  s.bills.set('seller-0', [s.bill()]);
  assert.equal((await s.checkForResume()).reservedUnits, 0);
});

test('saved pending listings report only a current complete company check for participating sellers', async (t) => {
  const s = setup(t, [1, 2]);
  s.confirm();
  await s.refreshHistory('seller-0');
  assert.deepEqual(await s.pendingGroups(), { trackingStarted: true, listings: [] });
  await s.refreshHistory();
  const checkedThrough = s.f.store.readStockCoverage(s.companyId)!.checkedThrough;
  assert.ok(checkedThrough);
  await s.refreshHistory('seller-1');
  assert.deepEqual(await s.pendingGroups('seller-1'), {
    trackingStarted: true,
    listings: [],
    checkedThrough,
  });
  assert.deepEqual(await s.pendingGroups('other-seller'), { trackingStarted: false, listings: [] });
  s.f.store.update((state) => {
    state.listings[0].packSize = 4;
  });
  assert.deepEqual(await s.pendingGroups(), { trackingStarted: true, listings: [] });
});

test('a newly verified receipt durably queues all active destinations once even if a later seller read fails', async (t) => {
  const s = setup(t, [1, 2]);
  s.confirm();
  const sale = s.orders.get('seller-0')![0];
  s.orders.set('seller-0', []);
  s.orders.set('seller-1', []);
  await s.scan();
  assert.equal(s.source.dates.length, 2);
  assert.ok(s.f.store.read().listings.every((l) => !l.orderSyncPending));
  s.orders.set('seller-0', [sale]);
  s.source.unavailable = 'seller-1';
  assert.match((await s.scan()) ?? '', /Using saved stock inputs/);
  assert.equal(
    s.source.dates.length,
    4,
    'the partial scan checks current Tally stock and the responding seller',
  );
  const receipt = s.f.store.read().listings[0].orderSyncPending;
  assert.ok(receipt);
  s.restoreService();
  assert.ok(s.f.store.read().listings.every((l) => l.orderSyncPending === receipt));
  s.f.store.update((state) => {
    for (const row of state.listings) row.orderSyncPending = null;
  });
  s.source.unavailable = '';
  await s.scan();
  assert.ok(s.f.store.read().listings.every((l) => !l.orderSyncPending));
  assert.equal(s.source.dates.length, 6, 'each scan verifies Inventory balances once');
});

test('a later normal forward status cannot activate stock for a previously observed return', async (t) => {
  const s = setup(t);
  s.confirm();
  const sale = s.orders.get('seller-0')![0];
  s.orders.set('seller-0', [
    { ...sale, stockReconciliationRequired: true, stockDisposition: 'uncertain' },
  ]);
  await s.scan();
  s.orders.set('seller-0', [sale]);
  await s.scan();
  assert.ok(s.f.store.read().listings.every((l) => l.orderSyncPending));
  assert.equal((await s.available()).reservedUnits, 1);
  assert.equal((await s.returnRow()).status, 'review');
});

test('a pre-dispatch courier omission after known dispatch stays under review across later reads and restart', async (t) => {
  const s = setup(t);
  s.confirm();
  const sale = { ...s.orders.get('seller-0')![0], stockShipmentId: 'shipment-a' };
  const shipped: FlipkartBillingOrder = { ...sale, stockDispatchObserved: true };
  s.orders.set('seller-0', [
    { ...shipped, eligibilityUnverified: true, stockDisposition: 'uncertain' },
  ]);
  await s.scan();
  s.restoreService();
  s.orders.set('seller-0', [{ ...sale, preDispatchWithoutCourierReturn: true }]);
  assert.equal((await s.available()).reservedUnits, 1);
  assert.ok(s.f.store.read().listings.every((row) => row.orderSyncPending));
  s.restoreService();
  s.orders.set('seller-0', [shipped]);
  assert.equal((await s.available()).reservedUnits, 1);
});

test('a pre-dispatch courier omission can progress to dispatch only for the same recorded shipment', async (t) => {
  const s = setup(t);
  s.confirm();
  const sale = { ...s.orders.get('seller-0')![0], stockShipmentId: 'shipment-a' };
  const ready: FlipkartBillingOrder = { ...sale, preDispatchWithoutCourierReturn: true };
  s.orders.set('seller-0', [ready]);
  const available = (await s.available()).available;
  s.restoreService();
  s.orders.set('seller-0', [{ ...sale, stockDispatchObserved: true }]);
  assert.equal((await s.available()).available, available);
  s.orders.set('seller-0', [{ ...ready, stockShipmentId: 'other-shipment' }]);
  await assert.rejects(s.available(), /recorded order changed/);
});

test('a later explicit courier flag cannot release an order on a different shipment’s cancellation', async (t) => {
  const s = setup(t);
  s.confirm();
  const sale = { ...s.orders.get('seller-0')![0], stockShipmentId: 'shipment-a' };
  s.orders.set('seller-0', [{ ...sale, preDispatchWithoutCourierReturn: true }]);
  assert.equal((await s.available()).reservedUnits, 1);
  s.orders.set('seller-0', [sale]);
  assert.equal((await s.available()).reservedUnits, 1);
  s.restoreService();

  s.orders.set('seller-0', [
    { ...sale, stockShipmentId: 'shipment-b', stockDisposition: 'cancelled' },
  ]);
  await assert.rejects(s.available(), /recorded order changed/);
  const recorded = s.f.store.readStockCoverage(s.companyId)!.orders[0].order;
  assert.equal(recorded.stockShipmentId, 'shipment-a');
  assert.equal(recorded.stockIdentityConflict, true);
  s.orders.set('seller-0', [sale]);
  await assert.rejects(s.available(), /recorded order changed/);
});

test('an older order without a shipment ID acquires and retains the first known shipment', async (t) => {
  const s = setup(t);
  s.confirm();
  const legacy = s.orders.get('seller-0')![0];
  assert.equal((await s.available()).reservedUnits, 1);
  s.restoreService();
  const identified = { ...legacy, stockShipmentId: 'shipment-a' };
  s.orders.set('seller-0', [identified]);
  assert.equal((await s.available()).reservedUnits, 1);
  s.orders.set('seller-0', [legacy]);
  assert.equal((await s.available()).reservedUnits, 1);
  const recorded = s.f.store.readStockCoverage(s.companyId)!.orders[0].order;
  assert.equal(recorded.stockShipmentId, 'shipment-a');
  s.orders.set('seller-0', [{ ...identified, stockDisposition: 'cancelled' }]);
  assert.equal((await s.available()).reservedUnits, 0);
});

test('a forward sale can be cancelled but a missing courier-return flag cannot reopen a verified cancellation', async (t) => {
  const s = setup(t);
  s.confirm();
  const sale = { ...s.orders.get('seller-0')![0], stockShipmentId: 'shipment-a' };
  const ready: FlipkartBillingOrder = { ...sale, preDispatchWithoutCourierReturn: true };
  s.orders.set('seller-0', [ready]);
  assert.equal((await s.available()).available, 5);
  s.orders.set('seller-0', [{ ...sale, stockDisposition: 'cancelled' }]);
  assert.equal((await s.available()).available, 6);
  s.restoreService();
  s.orders.set('seller-0', [ready]);
  assert.equal((await s.available()).reservedUnits, 1);
  const receipt = s.f.store.readStockCoverage(s.companyId)!.orders[0].order;
  assert.equal(receipt.stockReconciliationRequired, true);
  assert.equal(receipt.stockIdentityConflict, undefined);
});

for (const cleanFirst of [false, true]) {
  test(`an identified cancellation/return conflict stays with its item when a clean cancellation is seen ${cleanFirst ? 'first' : 'later'}`, async (t) => {
    const s = setup(t);
    const wheelId = 'local-wheel';
    s.f.store.updateMarketplace((market, state) => {
      state.items.push({
        ...state.items[0],
        id: wheelId,
        externalId: 'wheel',
        name: 'Wheel',
        physical: 8,
      });
      market.listings.push({
        ...market.listings[0],
        id: 'wheel-listing',
        productId: 'wheel-product',
        sku: 'WHEEL',
      });
      state.listings.push({ ...state.listings[0], id: 'map-wheel', itemId: wheelId, sku: 'WHEEL' });
    });
    s.otherStock.push({ externalId: 'wheel', name: 'Wheel', unit: 'ea', physical: 8 });
    s.confirm();
    const sale = { ...s.orders.get('seller-0')![0], stockShipmentId: 'shipment-a' };
    const cancelled = { ...sale, stockDisposition: 'cancelled' as const };
    const conflict: FlipkartBillingOrder = {
      ...sale,
      stockReturnConflict: true,
      stockReconciliationRequired: true,
      stockDispatchObserved: true,
      stockDisposition: 'uncertain',
      eligibilityUnverified: true,
    };
    if (cleanFirst) {
      s.orders.set('seller-0', [cancelled]);
      assert.equal((await s.available()).available, 6);
    }
    for (const observations of [[conflict], [cancelled], []]) {
      s.orders.set('seller-0', observations);
      if (!observations.length) s.restoreService();
      const batch = {};
      assert.equal((await s.available(batch)).reservedUnits, 1);
      const other = await s.available(batch, wheelId);
      assert.equal(other.available, 8);
      other.verify();
    }
    if (cleanFirst) {
      s.f.store.update((state) => {
        state.listings[0].itemId = wheelId;
      });
      await assert.rejects(s.available({}, wheelId), /Order matching, choose Review changed setup/);
    } else {
      s.orders.set('seller-0', [{ ...cancelled, quantity: 2 }]);
      await assert.rejects(s.available(), /recorded order changed/);
      assert.equal((await s.available({}, wheelId)).available, 8);
    }
  });
}

test('an unmapped conflict follows its possible destinations across restarts and a later first mapping', async (t) => {
  const s = setup(t, [1, 1]);
  const original = s.orders.get('seller-0')![0];
  const wheelId = 'spare-wheel';
  const red = { ...original, sku: 'RED', listingId: 'red-listing' };
  const blue = { ...original, sku: 'BLUE', listingId: 'blue-listing' };
  s.f.store.updateMarketplace((market, state) => {
    state.items.push({
      ...state.items[0],
      id: wheelId,
      externalId: 'wheel',
      name: 'Wheel',
      physical: 8,
    });
    const source = market.listings[0];
    for (const { sku, listingId } of [red, blue])
      market.listings.push({ ...source, sku, id: listingId, productId: listingId + '-product' });
    state.listings.push({
      ...state.listings[0],
      id: 'pending-blue',
      sku: blue.sku,
      itemId: null,
      paused: true,
    });
  });
  s.otherStock.push({ externalId: 'wheel', name: 'Wheel', unit: 'ea', physical: 8 });
  s.orders.set('seller-0', [red]);
  const from = s.confirm().from;
  assert.equal((await s.available()).reservedUnits, 1, 'the other seller has one mapped sale');
  s.orders.set('seller-0', [blue]);
  assert.equal((await s.available()).reservedUnits, 1);
  const record = () =>
    s.f.store.readStockCoverage(s.companyId)!.orders.find((e) => e.accountId === 'seller-0')!.order;
  assert.deepEqual(
    record().stockConflictDestinations?.map((entry) => entry.sku),
    ['RED', 'BLUE'],
  );
  assert.equal((await s.review())[0].result.status, 'review');
  s.orders.set('seller-0', []);
  s.restoreService();
  assert.equal((await s.available({}, wheelId)).available, 8);
  const listing = s.f.store.read().listings.find((row) => row.id === 'pending-blue')!;
  s.f.service.mapping({
    listingId: listing.id,
    listingVersion: listing.version,
    itemId: wheelId,
    packSize: 1,
    packSource: 'manual',
    sourceScope: 'company',
    confirmPackEvidence: true,
    tyreFloor: false,
  });
  assert.equal(s.coverage().from, from);
  assert.equal(s.coverage().current, true);
  assert.ok(s.f.store.read().listings.find((row) => row.id === listing.id)?.orderProposalPending);
  await assert.rejects(s.available({}, wheelId), /recorded order changed/);
  assert.equal((await s.available()).reservedUnits, 1);

  // Billing may have seen the alternate identity even when stock reads omit the item.
  s.f.store.saveBillingOrders(s.companyId, 'seller-0', 'standard', [original]);
  await assert.rejects(s.available(), /recorded order changed/);
  await assert.rejects(s.available({}, wheelId), /recorded order changed/);

  // Another observation can widen the potential pool even after the conflict was recorded.
  s.orders.set('seller-0', [original]);
  await assert.rejects(s.available(), /recorded order changed/);
  assert.deepEqual(
    record().stockConflictDestinations?.map((entry) => entry.sku),
    ['RED', 'BLUE', original.sku],
  );
  await assert.rejects(s.available({}, wheelId), /recorded order changed/);
});

test('an older unresolved identity conflict cannot be scoped from its surviving version alone', async (t) => {
  const s = setup(t);
  s.confirm();
  const red = { ...s.orders.get('seller-0')![0], sku: 'RED', listingId: 'red-listing' };
  const coverage = s.f.store.readStockCoverage(s.companyId)!;
  coverage.orders.push({
    accountId: 'seller-0',
    order: {
      ...red,
      stockIdentityConflict: true,
      stockDisposition: 'uncertain',
      eligibilityUnverified: true,
    },
  });
  s.f.store.saveStockCoverage(coverage);
  s.orders.set('seller-0', [red]);
  await assert.rejects(s.available(), /recorded order changed/);
  assert.equal(
    s.f.store.readStockCoverage(s.companyId)!.orders[0].order.stockConflictDestinations,
    undefined,
  );
});

test('an uncertain order holds its known units while ambiguous billing and mappings require reconciliation', async (t) => {
  const s = setup(t);
  s.confirm();
  const original = s.orders.get('seller-0')![0];
  s.orders.set('seller-0', [{ ...original, stockDisposition: 'uncertain' }]);
  assert.equal((await s.available()).reservedUnits, 1);
  s.orders.set('seller-0', [{ ...original, stockDisposition: 'cancelled' }]);
  assert.equal((await s.available()).available, 6);
  s.orders.set('seller-0', [original]);
  s.bills.set('seller-0', [s.bill(), s.bill(0, 'another-bill')]);
  await assert.rejects(s.available(), /billing or pack review/);
  s.bills.clear();
  s.orders.set('seller-0', [{ ...original, orderItemId: 'unassigned', sku: 'UNKNOWN' }]);
  await assert.rejects(s.available(), /stock mapping/);
});

test('a single bill/item cannot discharge orders from two accounts', async (t) => {
  const s = setup(t, [1, 1]);
  s.confirm();
  s.bills.set('seller-0', [s.bill(0)]);
  s.bills.set('seller-1', [s.bill(1)]);
  await assert.rejects(s.available(), /same Tally bill/);
});

for (const dependency of ['independent', 'shared item', 'shared ledger']) {
  test(`a seller's saved order recheck includes the other account only when needed: ${dependency}`, async (t) => {
    const s = setup(t, [1, 1]);
    s.f.store.update((state) => {
      state.listings[0].itemId = null;
      if (dependency !== 'shared item') {
        state.items.push({ ...state.items[0], id: 'another-item', externalId: 'another-product' });
        state.listings[1].itemId = 'another-item';
      }
    });
    if (dependency === 'shared ledger') {
      s.f.store.updateBilling((data) => {
        data.rules.find((rule) => rule.accountId === 'seller-1')!.ledgerId = 'seller-0';
      });
    }
    s.confirm();
    s.source.unavailable = 'seller-1';
    const list = await s.listingCheck({}, false);
    assert.ok('listings' in list);
    assert.ok(!list.refreshIssue);
    const [group] = list.listings;
    assert.deepEqual(group.orderItemIds, ['line']);
    assert.equal(s.f.store.readStockCoverage(s.companyId)!.checkedThrough, null);

    const row = s.f.store.read().listings[0];
    s.f.service.mapping({
      listingId: row.id,
      listingVersion: row.version,
      itemId: s.itemId,
      packSize: 1,
      packSource: 'manual',
      sourceScope: 'company',
      confirmPackEvidence: true,
      tyreFloor: false,
    });
    const check = () => s.listingCheck({ ...group }, true);
    s.bills.set('seller-0', [s.bill()]);
    if (dependency === 'independent') {
      assert.deepEqual(
        (await check()).rows?.map((r) => r.status),
        ['matched'],
      );
      s.bills.set('seller-0', []);
      s.source.unavailable = '';
      s.source.unavailableLedger = 'seller-1';
      assert.deepEqual(
        (await check()).rows?.map((r) => r.status),
        ['reserved'],
      );
      assert.equal(s.f.store.readStockCoverage(s.companyId)!.checkedThrough, null);
      assert.equal(
        (await s.available()).reservedUnits,
        1,
        'an independent ledger cannot block this item',
      );
    } else {
      await assert.rejects(check(), /Could not verify/);
      s.source.unavailable = '';
      if (dependency === 'shared item') s.bills.set('seller-1', [s.bill(1)]);
      assert.deepEqual(
        (await check()).rows?.map((r) => r.status),
        ['review'],
      );
    }
  });
}

test('a newly verified split keeps each shipment’s latest status and independently checked invoice', async (t) => {
  const s = setup(t);
  s.confirm();
  const sale = s.orders.get('seller-0')![0];
  const latest = new Date().toISOString();
  const earlier = new Date(Date.parse(latest) - 60000).toISOString();
  const part = {
    shipmentId: 'first',
    quantity: 1,
    marketplaceStatus: 'APPROVED',
    statusVerifiedAt: earlier,
    invoiceNumber: 'FK-FIRST',
  };
  s.orders.set('seller-0', [{ ...sale, ...part, stockShipmentId: part.shipmentId }]);
  await s.scan();
  const second = { ...part, shipmentId: 'second', invoiceNumber: null };
  s.orders.set('seller-0', [
    {
      ...sale,
      quantity: 2,
      shipments: [part, second],
      marketplaceStatus: 'APPROVED',
      statusVerifiedAt: earlier,
    },
  ]);
  await s.scan();
  s.orders.set('seller-0', [
    {
      ...sale,
      quantity: 2,
      shipments: [
        {
          ...part,
          invoiceNumber: null,
          marketplaceStatus: 'SHIPPED',
          stockDispatchObserved: true,
          statusVerifiedAt: latest,
        },
        second,
      ],
    },
  ]);
  await s.scan();
  s.restoreService();
  const order = s.f.store.readStockCoverage(s.companyId)!.orders[0].order;
  assert.equal(order.marketplaceStatus, undefined);
  assert.equal(order.stockIdentityConflict, undefined);
  assert.equal(order.stockReconciliationRequired, undefined);
  assert.equal(order.quantity, 2);
  assert.deepEqual(
    order.shipments?.map((child) => [
      child.shipmentId,
      child.marketplaceStatus,
      child.invoiceNumber,
    ]),
    [
      ['first', 'SHIPPED', 'FK-FIRST'],
      ['second', 'APPROVED', null],
    ],
  );
});

test('rediscovering one child of a verified split keeps sibling reservations, bills and status times', async (t) => {
  const s = setup(t);
  s.f.store.updateBilling((data) => {
    data.rules[0].field = 'number';
    data.rules[0].reference = 'invoiceNumber';
  });
  const sale = s.orders.get('seller-0')![0];
  const firstCheck = new Date(Date.now() - 60000).toISOString();
  const children = ['A', 'B', 'C'].map((shipmentId) => ({
    shipmentId,
    invoiceNumber: 'invoice-' + shipmentId,
    quantity: 1,
    marketplaceStatus: 'PACKED',
    statusVerifiedAt: firstCheck,
  }));
  const full = summarizeShipments({ ...sale, quantity: 3 }, children);
  s.orders.set('seller-0', [full]);
  s.bills.set('seller-0', [{ ...s.bill(0, 'v-B'), number: 'invoice-B', reference: '' }]);
  s.confirm();
  assert.equal((await s.inventoryBalance()).units, 2);
  const saved = () => s.f.store.readStockCoverage(s.companyId)!.orders[0].order;
  const proofs = saved().verifiedShipmentDeductions;
  assert.deepEqual(
    proofs?.map((p) => p.shipmentId),
    ['B'],
  );
  await s.track();
  s.restoreService();

  const observed = {
    ...sale,
    ...children[0],
    stockShipmentId: 'A',
    marketplaceStatus: 'SHIPPED',
    stockDispatchObserved: true as const,
    statusVerifiedAt: new Date().toISOString(),
  };
  s.orders.set('seller-0', [observed]);
  await s.track();
  assert.equal((await s.inventoryBalance()).units, 2);
  assert.equal((await s.available()).reservedUnits, 2);
  const current = saved();
  assert.equal(current.stockIdentityConflict, undefined);
  assert.equal(current.quantity, 3);
  assert.deepEqual(current.verifiedShipmentDeductions, proofs);
  assert.equal(current.shipments?.[0].marketplaceStatus, 'SHIPPED');
  assert.deepEqual(current.shipments?.slice(1), children.slice(1));
  s.restoreService();
  assert.equal((await s.available()).reservedUnits, 2);

  // A second multi-shipment result has its own verified item total. A lower
  // total is a real contradiction even when its two IDs are both familiar.
  s.orders.set('seller-0', [summarizeShipments({ ...sale, quantity: 2 }, children.slice(0, 2))]);
  await assert.rejects(s.available());
  assert.equal(saved().stockIdentityConflict, true);
});

test('a saved bill keeps its original shipment coverage when reconciling different journals', (t) => {
  const s = setup(t);
  s.confirm();
  const accountId = 'seller-0';
  const sale = s.orders.get(accountId)![0];
  const billed = { billId: 'bill', stockToken: 'a'.repeat(64) };
  const single: StockCoverageOrder = { ...sale, stockShipmentId: 'A', billingDeduction: billed };
  const split: StockCoverageOrder = {
    ...summarizeShipments(
      { ...sale, quantity: 2 },
      ['A', 'B'].map((shipmentId) => ({
        shipmentId,
        quantity: 1,
        invoiceNumber: null,
      })),
    ),
    billingShipmentDeductions: [{ ...billed, shipmentId: 'B' }],
  };
  const coverage = s.f.store.readStockCoverage(s.companyId)!;
  const ctx = stockConfiguration(
    s.f.store.read(),
    s.f.store.readMarketplace(),
    s.f.store.readBilling(),
    s.companyId,
  );
  const merge = (prior: StockCoverageOrder, observed: StockCoverageOrder) =>
    mergeOrders({ ...coverage, orders: [{ accountId, order: prior }] }, accountId, [observed], ctx)
      .orders[0].order;
  const retainedSplit = merge(split, single);
  assert.equal(retainedSplit.billingDeduction, undefined);
  assert.deepEqual(retainedSplit.billingShipmentDeductions, split.billingShipmentDeductions);
  const retainedConflict = merge({ ...single, stockIdentityConflict: true }, split);
  assert.equal(retainedConflict.stockIdentityConflict, true);
  assert.deepEqual(retainedConflict.billingDeduction, billed);
  assert.equal(retainedConflict.billingShipmentDeductions, undefined);
});

test('split shipment bills release only the covered base units across stock refreshes and restart', async (t) => {
  const s = setup(t, [2]);
  s.f.store.updateBilling((data) => {
    data.rules[0].field = 'number';
    data.rules[0].reference = 'invoiceNumber';
  });
  const order = s.orders.get('seller-0')![0];
  order.quantity = 2;
  order.marketplaceStatus = 'PACKED';
  order.shipments = ['A', 'B'].map((suffix) => ({
    shipmentId: 'shipment-' + suffix,
    quantity: 1,
    invoiceNumber: 'invoice-' + suffix,
    marketplaceStatus: 'PACKED',
  }));
  const a = { ...s.bill(0, 'v-A'), number: 'invoice-A', reference: '' };
  const b = { ...s.bill(0, 'v-B'), number: 'invoice-B', reference: '' };
  s.confirm();
  assert.equal((await s.inventoryBalance()).units, 4);
  s.bills.set('seller-0', [a]);
  s.setStock(4);
  assert.equal((await s.inventoryBalance()).units, 2);
  assert.equal((await s.available()).available, 2);
  s.restoreService();
  assert.equal((await s.inventoryBalance()).units, 2);
  s.bills.set('seller-0', [a, b]);
  s.setStock(2);
  assert.equal((await s.inventoryBalance()).units, 0);
  assert.equal((await s.available()).available, 2);
});

for (const stable of [true, false]) {
  test(`a split shipment's automatic bill survives a return and a restart with ${stable ? 'verified' : 'unavailable'} stock evidence`, async (t) => {
    const s = setup(t, [2]);
    s.f.store.updateBilling((data) => {
      data.rules[0].field = 'narration';
      data.rules[0].reference = 'invoiceNumber';
    });
    s.confirm();
    const parent = { ...s.orders.get('seller-0')![0], quantity: 2 };
    const shipped: FlipkartBillingShipment = {
      shipmentId: 'A',
      quantity: 1,
      invoiceNumber: 'FK-A',
      marketplaceStatus: 'SHIPPED',
      stockDispatchObserved: true,
    };
    const open: FlipkartBillingShipment = {
      shipmentId: 'B',
      quantity: 1,
      invoiceNumber: 'FK-B',
      marketplaceStatus: 'PACKED',
    };
    const report = (child: FlipkartBillingShipment) =>
      s.orders.set('seller-0', [summarizeShipments(parent, [child, open])]);
    report(shipped);
    const voucher = {
      ...s.bill(0, 'voucher-A'),
      narration: 'Flipkart invoice FK-A',
      reference: '',
    };
    s.bills.set('seller-0', [voucher]);
    if (!stable)
      s.source.stockRead = () => {
        throw new Error('Balances unavailable');
      };
    const first = await s.track();
    assert.equal(first.evidence.orders[0].result.billedQuantity, 1);
    assert.equal(first.evidence.orders[0].result.shipments?.[0].method, 'automatic');
    const archived = s.f.store.readBillingOrders(
      s.companyId,
      'seller-0',
      first.check.from,
      first.check.to,
    )[0].order;
    assert.deepEqual(
      archived.billingShipmentDeductions?.map(({ shipmentId, billId }) => [shipmentId, billId]),
      [['A', 'voucher-A']],
    );
    assert.equal(
      !!s.f.store.readStockCoverage(s.companyId)?.orders[0]?.order.verifiedShipmentDeductions
        ?.length,
      stable,
    );
    s.restoreService();
    report({
      ...shipped,
      marketplaceStatus: 'RETURNED',
      stockReturnObserved: true,
      stockReturnVerified: true,
      stockDisposition: 'uncertain',
      eligibilityUnverified: true,
    });
    if (stable) {
      const retained = await s.track();
      assert.equal(retained.evidence.orders[0].result.shipments?.[0].method, 'automatic');
      assert.equal((await s.available()).reservedUnits, 2);
      s.bills.set('seller-0', [{ ...voucher, narration: 'amended', reference: '' }]);
      await assert.rejects(s.available(), /bill|deduction/i);
    }
    s.bills.clear();
    s.source.stockRead = () => 6;
    if (stable) assert.equal((await s.available()).reservedUnits, 2);
    else await assert.rejects(s.available(), /bill|deduction/i);
  });
}

test('the original combined voucher survives one shipment returning, and its reversal reopens only the forward quantity', async (t) => {
  const s = setup(t);
  s.confirm();
  const parent = { ...s.orders.get('seller-0')![0], quantity: 2 };
  const a: FlipkartBillingShipment = {
    shipmentId: 'A',
    quantity: 1,
    invoiceNumber: null,
    marketplaceStatus: 'SHIPPED',
    stockDispatchObserved: true,
  };
  const b: FlipkartBillingShipment = {
    shipmentId: 'B',
    quantity: 1,
    invoiceNumber: null,
    marketplaceStatus: 'PACKED',
  };
  s.orders.set('seller-0', [summarizeShipments(parent, [a, b])]);
  const voucher = s.bill();
  voucher.lines[0].quantity = 2;
  s.bills.set('seller-0', [voucher]);
  const first = await s.track();
  assert.equal(first.evidence.orders[0].match?.method, 'automatic');
  s.restoreService();
  const returnedA = {
    ...a,
    marketplaceStatus: 'RETURNED',
    stockDisposition: 'uncertain',
    eligibilityUnverified: true,
    stockReturnObserved: true,
    stockReturnVerified: true,
  } as const;
  s.orders.set('seller-0', [summarizeShipments(parent, [returnedA, b])]);
  assert.equal((await s.track()).evidence.orders[0].match?.method, 'automatic');
  assert.equal((await s.available()).reservedUnits, 0);
  s.bills.clear();
  assert.equal((await s.available()).reservedUnits, 1);
});

for (const replacement of ['whole item', 'shipment B'] as const) {
  test(`a newer bill for ${replacement} supersedes stock receipts of a different scope after a return`, (t) => {
    const s = setup(t);
    s.f.store.updateBilling((billing) => {
      billing.rules[0].reference = 'invoiceNumber';
    });
    const accountId = 'seller-0';
    const ctx = stockConfiguration(
      s.f.store.read(),
      s.f.store.readMarketplace(),
      s.f.store.readBilling(),
      s.companyId,
    );
    const parent = { ...s.orders.get(accountId)![0], quantity: 2 };
    const whole = replacement === 'whole item';
    const order: StockCoverageOrder = summarizeShipments(parent, [
      {
        shipmentId: 'A',
        quantity: 1,
        invoiceNumber: 'FK-A',
        marketplaceStatus: 'RETURNED',
        stockReturnObserved: true,
        stockReturnVerified: true,
        stockDispatchObserved: true,
        stockDisposition: 'uncertain',
        eligibilityUnverified: true,
      },
      {
        shipmentId: 'B',
        quantity: 1,
        invoiceNumber: whole ? 'FK-A' : 'FK-B',
        marketplaceStatus: 'PACKED',
      },
    ]);
    const stockToken = stockIdentityToken(ctx, accountId, order, ctx.items.get(s.itemId)!, 2)!;
    assert.ok(stockToken);
    const old = { stockToken, billId: 'older-voucher' };
    const newer = { stockToken, billId: 'replacement-voucher' };
    if (whole) {
      order.verifiedShipmentDeductions = [{ ...old, shipmentId: 'A' }];
      order.billingDeduction = newer;
    } else {
      order.verifiedDeduction = old;
      order.billingShipmentDeductions = [{ ...newer, shipmentId: 'B' }];
    }
    const coverage = {
      companyId: s.companyId,
      from: parent.orderDate,
      checkedThrough: null,
      signature: ctx.signature,
      orders: [{ accountId, order }],
    };
    const check = (bills: TallySalesBill[]) =>
      reconcileOrders(ctx, coverage, new Map([[accountId, bills]]))[0].result;
    const missing = check([]);
    assert.equal(missing.status, 'review');
    assert.equal(missing.remainingBaseUnits, undefined);
    assert.ok(missing.shipments?.every((part) => !part.bill));

    const voucher = s.bill(0, newer.billId);
    voucher.reference = whole ? 'FK-A' : 'FK-B';
    voucher.lines[0].quantity = whole ? 2 : 1;
    const recovered = check([voucher]);
    assert.equal(recovered.status, whole ? 'matched' : 'reserved');
    assert.equal(recovered.remainingBaseUnits, whole ? 0 : 1);
    assert.deepEqual(
      recovered.shipments?.map((part) => part.bill?.id),
      [whole ? newer.billId : undefined, newer.billId],
    );
  });
}

test('a partially billed pack waits for reconciliation before setting stock', async (t) => {
  const s = setup(t, [2]);
  s.confirm();
  const bill = s.bill();
  bill.lines[0].quantity = 1;
  s.bills.set('seller-0', [bill]);
  await assert.rejects(s.available(), /billing or pack review/);
  bill.lines[0].quantity = 2;
  s.setStock(4);
  assert.equal((await s.available()).available, 4);
});

test('changing only the advertising floor keeps historical pack conversions valid', async (t) => {
  const s = setup(t);
  s.confirm();
  assert.equal((await s.available()).available, 5);
  const row = s.f.store.read().listings[0];
  s.f.service.mapping({
    listingId: row.id,
    itemId: s.itemId,
    listingVersion: row.version,
    packSize: 1,
    packSource: 'manual',
    sourceScope: 'company',
    confirmPackEvidence: true,
    tyreFloor: true,
  });
  assert.equal((await s.available()).available, 5);
});

test('stock and bills use one Indian business day, and the next day invalidates the result', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-20T18:29:55.000Z') });
  const s = setup(t);
  s.confirm();
  const result = await s.available();
  assert.deepEqual(s.source.dates, ['2026-11-20', '2026-11-20']);
  t.mock.timers.tick(10_000);
  assert.throws(result.verify, /business date changed/);
});

test('a partial scan cannot replace another publication’s complete reservation check', async (t) => {
  const s = setup(t);
  s.confirm();
  const batch = {};
  const complete = await s.available(batch);
  s.source.unavailable = 'seller-0';
  const offline = await s.available({});
  assert.ok(offline.fallback);
  assert.equal((await s.available(batch)).scan, complete.scan);
  assert.equal(s.source.orderReads, 2);
});

test('a new Indian business day forces a fresh check within an active publication', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-20T18:29:55Z') });
  const s = setup(t);
  s.confirm();
  const batch = {};
  const old = await s.available(batch);
  t.mock.timers.tick(10_000);
  assert.throws(old.verify, /business date changed/);
  assert.equal((await s.available(batch)).available, 5);
  assert.equal(s.source.orderReads, 2);
  assert.deepEqual(s.source.dates.slice(-2), ['2026-11-21', '2026-11-21']);
});

test('each publication starts fresh and earlier passes adopt the new check', async (t) => {
  const s = setup(t);
  s.confirm();
  let balanceReads = 0;
  s.source.stockRead = () => {
    balanceReads++;
    return 6;
  };
  const batch = {};
  assert.equal((await s.available(batch)).available, 5);
  assert.equal((await s.available(batch)).available, 5);
  assert.equal(balanceReads, 2);
  s.orders
    .get('seller-0')!
    .push({ ...s.orders.get('seller-0')![0], orderItemId: 'another', orderId: 'another-order' });
  assert.equal((await s.available({})).available, 4);
  assert.equal(balanceReads, 4);
  assert.equal((await s.available(batch)).available, 4);
  assert.equal(balanceReads, 4, 'an active pass follows the newer verified result');
});

test('a later cancellation cannot free previously dispatched stock; a long gap requires reconciliation', async (t) => {
  const s = setup(t);
  s.confirm();
  const original = s.orders.get('seller-0')![0];
  s.orders.set('seller-0', [{ ...original, stockDispatchObserved: true }]);
  assert.equal((await s.available()).available, 5);
  s.orders.set('seller-0', [{ ...original, stockDisposition: 'cancelled' }]);
  await assert.rejects(s.available(), /dispatch history/);
  const coverage = s.f.store.readStockCoverage(s.companyId)!;
  const old = new Date(Date.parse(coverage.from) - 31 * 86_400_000).toISOString();
  s.f.store.saveStockCoverage({ ...coverage, from: old, checkedThrough: old });
  await assert.rejects(s.available(), /gap in order coverage/);
});

test('changing a different company’s mapped pack for the same seller keeps this company’s stock active', async (t) => {
  const s = setup(t);
  s.f.store.updateMarketplace((market, state) => {
    state.companies.push({ ...state.companies[0], id: 'tally:other', name: 'Other books' });
    state.items.push({
      ...state.items[0],
      id: 'other-stock',
      companyId: 'tally:other',
      externalId: 'other-tyre',
    });
    market.listings.push({ ...market.listings[0], id: 'other-listing', sku: 'OTHER' });
    state.listings.push({
      ...state.listings[0],
      id: 'other-mapping',
      itemId: 'other-stock',
      sku: 'OTHER',
    });
  });
  s.confirm();
  assert.equal((await s.available()).reservedUnits, 1);
  const previous = s.f.store.readStockCoverage(s.companyId)!;
  const mapping = s.f.store.read().listings.find((row) => row.id === 'other-mapping')!;
  s.f.service.mapping({
    listingId: mapping.id,
    listingVersion: mapping.version,
    itemId: mapping.itemId,
    packSize: 3,
    packSource: 'manual',
    sourceScope: 'company',
    confirmPackEvidence: true,
    tyreFloor: false,
  });
  s.restoreService();
  assert.deepEqual(s.f.store.readStockCoverage(s.companyId), previous);
  assert.equal(s.coverage().current, true);
  assert.equal((await s.available()).available, 5);
});

test('reviewing a changed setup keeps its date and sales, rechecks providers and replaces old reservation inputs', async (t) => {
  const s = setup(t);
  s.confirm();
  await s.scan();
  const prior = s.f.store.readStockCoverage(s.companyId)!;
  const stale = s.coverage().setupVersion;
  s.f.store.update((state) => {
    state.listings[0].packSize = 2;
  });
  const status = s.coverage();
  assert.equal(status.setupReview?.orderCount, 1);
  assert.equal(status.setupReview?.mappings[0].pack, 2);
  assert.match(status.issue ?? '', /Set of changed from 1 to 2/);
  assert.match(
    status.setupReview?.changes?.join(' ') ?? '',
    /TYRE-PAIR.*warehouse-1.*Set of changed from 1 to 2/,
  );
  await assert.rejects(s.reviewSetup(stale), /latest setup/);
  await assert.rejects(s.reviewSetup(status.setupVersion, false), /Confirm/);
  s.orders.set('seller-0', []); // Shorter fresh search still retains the saved sale.
  s.source.unavailable = 'seller-0';
  await assert.rejects(s.reviewSetup());
  s.source.unavailable = '';
  s.source.unavailableLedger = 'seller-0';
  await assert.rejects(s.reviewSetup());
  s.source.unavailableLedger = '';
  s.source.stockRead = () => {
    throw new Error('No Tally');
  };
  await assert.rejects(s.reviewSetup());
  assert.deepEqual(s.f.store.readStockCoverage(s.companyId), prior);
  s.source.stockRead = () => 6;
  const reviewed = await s.reviewSetup();
  assert.equal(reviewed.current, true);
  assert.equal(reviewed.from, prior.from);
  assert.deepEqual(s.f.store.readStockCoverage(s.companyId)!.orders, prior.orders);
  assert.equal(s.f.store.read().listings[0].syncPendingItemVersion, 1);
  s.restoreService();
  s.source.unavailable = 'seller-0';
  await assert.rejects(s.available(), /no successful reservation check/);
  s.source.unavailable = '';
  assert.equal((await s.available()).reservedUnits, 2);
});

test('setup approval retires its own stock mismatch and rejects an intervening Inventory change', async (t) => {
  const s = setup(t);
  s.confirm();
  await s.available();
  s.f.store.update((state) => {
    state.listings[0].packSize = 2;
  });
  const prior = s.f.store.readStockCoverage(s.companyId);
  s.source.beforeBills = async () => {
    s.setStock(5);
  };
  await assert.rejects(s.reviewSetup(), /stock changed during the setup review/);
  assert.deepEqual(s.f.store.readStockCoverage(s.companyId), prior);
  const fresh = s.f.store.read().items[0];
  assert.ok(fresh.observedAt);

  s.source.beforeBills = undefined;
  s.source.stockRead = () => 4;
  assert.equal((await s.reviewSetup()).current, true);
  const held = s.f.store.read();
  assert.equal(held.items[0].observedAt, null);
  assert.equal(held.items[0].version, fresh.version + 1);
  assert.equal(held.listings[0].syncPendingItemVersion, held.items[0].version);
});

test('a changed pack rechecks the old billed quantity before releasing the retained sale', async (t) => {
  const s = setup(t);
  s.confirm();
  const voucher = s.bill();
  s.bills.set('seller-0', [voucher]);
  assert.equal((await s.available()).reservedUnits, 0);
  const receipt = () => s.f.store.readStockCoverage(s.companyId)!.orders[0].order.verifiedDeduction;
  const original = receipt();
  assert.ok(original);
  s.f.store.update((state) => {
    state.listings[0].packSize = 2;
  });
  await s.reviewSetup();
  assert.deepEqual(receipt(), original);
  await assert.rejects(s.available(), /quantity|review/i);
  voucher.lines[0].quantity = 2;
  assert.equal((await s.available()).reservedUnits, 0);
  assert.equal(receipt()?.billId, original.billId);
  assert.notEqual(receipt()?.stockToken, original.stockToken);
});

test('accepting a changed setup preserves an existing conflicting stock order', async (t) => {
  const s = setup(t);
  s.confirm();
  await s.available();
  s.orders.get('seller-0')![0].quantity = 3;
  await assert.rejects(s.available(), /recorded order changed/i);
  s.f.store.update((state) => {
    state.listings[0].packSize = 2;
  });
  const original = s.f.store.readStockCoverage(s.companyId)!.orders[0].order;
  assert.equal(original.stockIdentityConflict, true);
  await s.reviewSetup();
  s.restoreService();
  const saved = s.f.store.readStockCoverage(s.companyId)!.orders[0].order;
  assert.equal(saved.stockIdentityConflict, true);
  assert.equal(saved.quantity, original.quantity);
  await assert.rejects(s.available(), /recorded order changed/i);
});

test('reviewing a changed setup can retain an older tracking date only with continuous order coverage', async (t) => {
  const s = setup(t);
  s.confirm();
  await s.scan();
  const saved = s.f.store.readStockCoverage(s.companyId)!;
  const old = new Date(Date.parse(saved.from) - 45 * 86_400_000).toISOString();
  s.f.store.saveStockCoverage({ ...saved, from: old });
  s.f.store.update((state) => {
    state.listings[0].packSize = 2;
  });
  assert.equal((await s.reviewSetup()).from, old);
  s.f.store.saveStockCoverage({ ...saved, from: old, checkedThrough: old });
  assert.equal(s.coverage().setupReview, undefined);
  await assert.rejects(s.reviewSetup(), /latest setup/);
});

test('reconfirming the current date preserves the last check, recorded sales and fresh proposals', async (t) => {
  const s = setup(t);
  s.confirm();
  s.f.store.update((state) => {
    state.connection.tally = 'online';
  });
  await s.scan();
  const coverage = s.f.store.readStockCoverage(s.companyId)!;
  assert.ok(coverage.checkedThrough);
  assert.equal(coverage.orders.length, 1);
  const drafts = s.f.store.read().proposals;
  assert.ok(drafts.some((draft) => draft.listingId === 'map-0' && !draft.stale));
  assert.equal(s.confirm().checkedThrough, coverage.checkedThrough);
  assert.deepEqual(s.f.store.readStockCoverage(s.companyId), coverage);
  assert.deepEqual(s.f.store.read().proposals, drafts);
  const today = saleDay(new Date().toISOString());
  assert.equal(s.confirm(today).checkedThrough, null);
  assert.ok(s.f.store.read().proposals.find((draft) => draft.listingId === 'map-0')?.stale);
});

test('source balance, changed conversions, baseline dates and changed order identities guard publication', async (t) => {
  const s = setup(t);
  assert.throws(() => s.confirm('2000-01-01'), /previous 29 days/);
  assert.throws(() => s.confirm('2026-02-31'), /valid starting/);
  s.confirm();
  let reads = 0;
  s.source.stockRead = () => (++reads === 1 ? 6 : 5);
  await assert.rejects(s.available(), /balance changed/);
  s.source.stockRead = () => 6;
  const check = await s.available();
  s.f.store.update((state) => {
    state.listings[0].packSize = 2;
  });
  assert.throws(check.verify, /changed/);
  await assert.rejects(s.available(), /Order matching, choose Review changed setup/);
  assert.throws(() => s.confirm(), /after those sales/);
  s.f.store.update((state) => {
    state.listings[0].packSize = 1;
  });
  s.orders.get('seller-0')![0].quantity = 3;
  await assert.rejects(s.available(), /recorded order changed/);
  s.orders.set('seller-0', []);
  s.restoreService();
  await assert.rejects(s.available(), /recorded order changed/);
});

function billingPromotion(t: TestContext) {
  const s = setup(t, [2]);
  const [sale] = s.orders.get('seller-0')!;
  const otherId = 'other-item';
  s.f.store.updateMarketplace((market, state) => {
    const listing = state.listings[0];
    const remote = market.listings[0];
    for (const [sku, itemId] of [
      ['SHARED', s.itemId],
      ['OTHER', otherId],
    ]) {
      market.listings.push({ ...remote, sku, id: sku });
      state.listings.push({ ...listing, sku, id: sku, itemId, packSize: 1 });
    }
    state.items.push({ ...state.items[0], id: otherId, externalId: 'wheel' });
    Object.assign(listing, {
      sourceScope: null,
      skuMappingId: sale.listingId,
      packConfirmedAt: sale.orderDate,
      paused: true,
      packageAvailable: true,
      packageCount: 2,
    });
  });
  s.otherStock.push({ externalId: 'wheel', name: 'Wheel', unit: 'ea', physical: 6 });
  s.orders.set('seller-0', []);
  s.confirm();
  const promote = (options: Record<string, unknown> = {}) =>
    s.f.service.mapping({
      listingId: 'map-0',
      listingVersion: 1,
      itemId: s.itemId,
      packSize: 2,
      packSource: 'packages',
      expectedUnit: 'ea',
      sourceScope: 'company',
      confirmPackEvidence: true,
      confirmTrackedOrderPack: true,
      expectedStockTrackingFrom: s.coverage().from,
      tyreFloor: false,
      ...options,
    });
  return { ...s, sale, otherId, promote };
}

test('a saved package count cannot start a new stock source after a failed catalogue refresh', (t) => {
  const s = billingPromotion(t);
  s.f.store.updateMarketplace((market) => {
    market.accounts.find((row) => row.id === 'seller-0')!.lastRefreshFailed = true;
  });
  assert.throws(() => s.promote(), /Refresh the reported package count/);
  assert.equal(s.f.store.read().listings.find((row) => row.id === 'map-0')?.sourceScope, null);
});

test('a first stock source accounts for earlier seller-fulfilled orders and preserves unrelated saved checks through an outage', async (t) => {
  const s = billingPromotion(t);
  const { sale, otherId } = s;
  const from = s.coverage().from;
  assert.equal((await s.available()).reservedUnits, 0);
  const old = await s.available({}, otherId);
  await s.inventoryBalance();
  const display = s.f.store.readInventoryReservations()[s.companyId].items[otherId];
  assert.ok(display);
  const unaffected = s.f.store.readReservationInputs(s.companyId)[otherId];
  const oldScope = s.f.store.readInventoryReservationScope(s.companyId)!;
  s.f.store.saveBillingOrderObservations(s.companyId, 'seller-0', [
    { group: 'standard', order: sale },
    { group: 'selfShip', order: { ...sale, orderId: 'paid', orderItemId: 'paid' } },
    {
      group: 'standard',
      order: {
        ...sale,
        orderId: 'cancelled',
        orderItemId: 'cancelled',
        stockDisposition: 'cancelled',
      },
    },
    { group: 'fbf', order: { ...sale, orderId: 'warehouse', orderItemId: 'warehouse' } },
    { group: 'express', order: { ...sale, orderId: 'express', orderItemId: 'express' } },
    { group: 'smart', order: { ...sale, orderId: 'smart', orderItemId: 'smart' } },
    {
      group: 'selfShip',
      order: { ...sale, orderId: 'other-pickup', orderItemId: 'other-pickup', locationId: 'other' },
    },
    {
      group: 'standard',
      order: {
        ...sale,
        orderId: 'older',
        orderItemId: 'older',
        orderDate: new Date(Date.parse(from!) - 1).toISOString(),
      },
    },
  ]);
  s.bills.set('seller-0', [{ ...s.bill(), reference: 'paid' }]);
  s.promote();
  assert.throws(old.verify, /changed/);
  assert.equal(s.coverage().current, true);
  assert.equal(s.coverage().from, from);
  const coverage = s.f.store.readStockCoverage(s.companyId)!;
  assert.deepEqual(coverage.orders.map((row) => row.order.orderItemId).sort(), [
    'cancelled',
    'line',
    'paid',
  ]);
  const listings = s.f.store.read().listings;
  assert.equal(listings.find((row) => row.id === 'map-0')?.orderProposalPending, true);
  assert.ok(listings.find((row) => row.id === 'SHARED')?.orderSyncPending);
  assert.ok(!listings.find((row) => row.id === 'OTHER')?.orderSyncPending);
  s.f.store.saveReservationInputs(s.companyId, oldScope, {
    [s.itemId]: { 'seller-0': { checkedAt: sale.orderDate, unit: 'ea', units: 0 } },
  });
  assert.equal(s.f.store.readReservationInputs(s.companyId)[s.itemId], undefined);
  assert.deepEqual(s.f.store.readReservationInputs(s.companyId)[otherId], unaffected);
  assert.deepEqual(s.f.store.readInventoryReservations()[s.companyId].items[otherId], display);
  assert.equal(s.f.store.readInventoryReservations()[s.companyId].items[s.itemId], undefined);
  s.source.unavailable = 'seller-0';
  s.restoreService();
  await assert.rejects(s.available(), /no successful reservation check/);
  assert.equal((await s.available({}, otherId)).available, 6);
  s.source.unavailable = '';
  assert.equal((await s.available()).reservedUnits, 2);
  s.orders.set('seller-0', [sale]);
  assert.equal((await s.available()).reservedUnits, 2);
});

test('a changed historical pack is limited to its item only after explicit confirmation', async (t) => {
  const s = billingPromotion(t);
  s.orders.set('seller-0', [s.sale]);
  s.bills.set('seller-0', [s.bill()]);
  await s.track();
  assert.equal((await s.available()).reservedUnits, 0);
  const from = s.coverage().from;
  const previous = s.f.store.read().listings;
  assert.throws(
    () =>
      s.promote({
        packSource: 'manual',
        packSize: 3,
        confirmTrackedOrderPack: undefined,
        keepPaused: false,
      }),
    /reopen|confirm/i,
  );
  assert.throws(
    () => s.promote({ expectedStockTrackingFrom: null, keepPaused: false }),
    /reopen|date|changed/i,
  );
  assert.deepEqual(s.f.store.read().listings, previous);
  assert.equal(s.coverage().current, true);
  s.promote({ packSource: 'manual', packSize: 3, keepPaused: true });
  assert.equal(s.coverage().from, from);
  assert.equal(s.coverage().current, true);
  await assert.rejects(s.available(), /quantity|quantities|units/i);
  assert.equal((await s.available({}, s.otherId)).available, 6);
  s.bills.set('seller-0', [
    { ...s.bill(), lines: [{ itemExternalId: 'tyre', unit: 'ea', quantity: 3 }] },
  ]);
  assert.equal((await s.available()).reservedUnits, 0);
});

test('another company tracking the same seller keeps its orders, reservations and setup', async (t) => {
  const s = billingPromotion(t);
  const elsewhere = 'tally:elsewhere';
  s.f.store.update((state) => {
    state.companies.push({ ...state.companies[0], id: elsewhere, name: 'Elsewhere' });
  });
  s.f.store.updateBilling((data) => {
    data.rules.push({ ...data.rules[0], companyId: elsewhere });
  });
  const stock = s.f.store.readStockCoverage(s.companyId)!;
  const otherCoverage = {
    ...stock,
    companyId: elsewhere,
    signature: stockConfiguration(
      s.f.store.read(),
      s.f.store.readMarketplace(),
      s.f.store.readBilling(),
      elsewhere,
    ).signature,
    orders: [{ accountId: 'seller-0', order: { ...s.sale, quantity: 6 } }],
  };
  s.f.store.saveStockCoverage(otherCoverage);
  s.f.store.saveBillingOrders(elsewhere, 'seller-0', 'standard', [s.sale]);
  const scope = s.f.store.readInventoryReservationScope(elsewhere);
  s.promote({ keepPaused: true });
  assert.deepEqual(s.f.store.readInventoryReservationScope(elsewhere), scope);
  assert.deepEqual(s.f.store.readStockCoverage(elsewhere), otherCoverage);
  assert.deepEqual(s.f.store.readStockCoverage(s.companyId)!.orders, []);
  assert.equal((await s.available()).reservedUnits, 0);
});

test('a first stock source waits for a pending setup review and counts archived seller-fulfilled sales when approved', async (t) => {
  const s = billingPromotion(t);
  const old = s.f.store.readStockCoverage(s.companyId)!;
  s.f.store.saveBillingOrderObservations(s.companyId, 'seller-0', [
    { group: 'standard', order: s.sale },
    { group: 'fbf', order: { ...s.sale, orderId: 'warehouse', orderItemId: 'warehouse' } },
  ]);
  s.f.store.updateBilling((data) => {
    data.rules[0].field = 'number';
  });
  assert.equal(s.coverage().current, false);
  s.promote({ confirmTrackedOrderPack: true, keepPaused: true });
  assert.equal(s.coverage().current, false);
  assert.match(
    s.coverage().setupReview?.changes?.join(' ') ?? '',
    /Bill field changed from Voucher reference to Voucher number/,
  );
  assert.deepEqual(s.f.store.readStockCoverage(s.companyId), old);
  s.restoreService();
  const reviewed = await s.reviewSetup();
  assert.equal(reviewed.from, old.from);
  assert.equal(reviewed.current, true);
  assert.deepEqual(
    s.f.store.readStockCoverage(s.companyId)!.orders.map(({ order }) => order.orderItemId),
    [s.sale.orderItemId],
  );
  assert.equal((await s.available()).reservedUnits, 2);
  assert.equal((await s.available({}, s.otherId)).reservedUnits, 0);
});

test('a later verified split in billing protects both shipments on first stock confirmation after the stock feed omits the sale', async (t) => {
  const s = billingPromotion(t);
  const first = { ...s.sale, stockShipmentId: 'first' };
  s.orders.set('seller-0', [first]);
  assert.equal((await s.available()).reservedUnits, 0);
  const split = summarizeShipments({ ...s.sale, quantity: 2 }, [
    { shipmentId: 'first', quantity: 1, invoiceNumber: null },
    { shipmentId: 'second', quantity: 1, invoiceNumber: null },
  ]);
  s.f.store.saveBillingOrders(s.companyId, 'seller-0', 'standard', [split]);
  s.orders.set('seller-0', []);
  s.promote({ keepPaused: true });
  s.restoreService();
  assert.equal(s.f.store.readStockCoverage(s.companyId)!.orders[0].order.shipments?.length, 2);
  assert.equal((await s.available()).reservedUnits, 4);
});

test('conflicting fulfilment holds both recorded destinations when an existing stock receipt gains its first source', async (t) => {
  const s = billingPromotion(t);
  s.orders.set('seller-0', [s.sale]);
  assert.equal((await s.available()).reservedUnits, 0);
  const before = s.f.store.readStockCoverage(s.companyId)!.orders[0].order;
  s.f.store.saveBillingOrders(s.companyId, 'seller-0', 'fbf', [
    { ...s.sale, sku: 'OTHER', listingId: 'OTHER' },
  ]);
  s.promote({ confirmTrackedOrderPack: true, keepPaused: true });
  const after = s.f.store.readStockCoverage(s.companyId)!.orders[0].order;
  assert.equal(after.firstStockObservedAt, before.firstStockObservedAt);
  assert.deepEqual(
    after.stockConflictDestinations?.map((d) => d.sku).sort(),
    ['OTHER', s.sale.sku].sort(),
  );
  await assert.rejects(s.available(), /recorded order changed/);
  await assert.rejects(s.available({}, s.otherId), /recorded order changed/);
});

test('an unmapped order is retained, then reserved across sibling listings and matched once after late mapping', async (t) => {
  const s = setup(t);
  const sale = {
    ...s.orders.get('seller-0')![0],
    orderItemId: 'late-line',
    orderId: 'late-sale',
    listingId: 'late-listing',
    sku: 'NEW-PAIR',
  };
  s.f.store.updateMarketplace((market, state) => {
    market.listings.push({ ...market.listings[0], id: sale.listingId, sku: sale.sku });
    state.listings.push({
      ...state.listings[0],
      id: 'pair-mapping',
      itemId: null,
      sku: sale.sku,
      paused: true,
    });
  });
  s.orders.set('seller-0', [sale]);
  s.confirm();
  await s.refreshHistory();
  assert.ok(s.f.store.read().listings.every((l) => !l.orderSyncPending));
  assert.equal((await s.available()).available, 6);
  assert.deepEqual(
    s.pending().map((e) => [e.order.orderItemId, e.mapped]),
    [['late-line', false]],
  );
  const from = s.f.store.readStockCoverage(s.companyId)!.from;
  s.orders.set('seller-0', []); // A short later read cannot erase the sale.
  s.restoreService();
  const previous = await s.available();
  s.f.store.update((state) => {
    state.connection.tally = 'online';
    delete state.companies.find((company) => company.id === s.companyId)!.stockIssue;
  });
  s.f.service.calculate(s.companyId, ['map-0']);
  const row = s.f.store.read().listings.find((l) => l.id === 'pair-mapping')!;
  s.f.service.mapping({
    listingId: row.id,
    listingVersion: row.version,
    itemId: s.itemId,
    packSize: 2,
    packSource: 'manual',
    sourceScope: 'company',
    confirmPackEvidence: true,
    tyreFloor: false,
  });
  assert.throws(previous.verify, /changed/);
  const coverage = s.f.store.readStockCoverage(s.companyId)!;
  assert.equal(coverage.from, from);
  assert.equal(coverage.orders.length, 1);
  assert.equal(
    s.f.service.snapshot().proposals.find((draft) => draft.listingId === 'map-0')?.stale,
    true,
  );
  await s.scan();
  assert.equal(
    s.f.service.snapshot().proposals.find((draft) => draft.listingId === 'map-0')?.quantity,
    4,
  );
  assert.deepEqual(
    s.pending().map((e) => [e.order.orderItemId, e.mapped]),
    [['late-line', true]],
  );
  const listings = s.f.store.read().listings;
  const pending = listings.find((l) => l.id === 'map-0')!.orderSyncPending;
  assert.ok(pending);
  assert.ok(!listings.find((l) => l.id === row.id)!.orderSyncPending);
  assert.equal((await s.available()).available, 4);
  assert.equal((await s.review())[0].result.status, 'reserved');
  assert.equal(s.f.store.read().listings.find((l) => l.id === 'map-0')!.orderSyncPending, pending);
  const bill = {
    ...s.bill(),
    reference: sale.orderId,
    lines: [{ itemExternalId: 'tyre', unit: 'ea', quantity: 2 }],
  };
  s.bills.set('shop-ledger', [bill]);
  assert.equal((await s.review())[0].result.status, 'reserved');
  s.setStock(4);
  s.bills.set('seller-0', [bill]);
  assert.equal((await s.review())[0].result.status, 'matched');
  assert.equal((await s.available()).available, 4);
  s.f.store.update((state) => {
    state.listings.find((l) => l.id === row.id)!.packSize = 3;
  });
  await assert.rejects(s.available(), /Order matching, choose Review changed setup/);
});

test('a paused first mapping retries its initial proposal after restart with sync off', async (t) => {
  const s = setup(t);
  s.setStock(8);
  s.f.store.update((state) => {
    state.companies[0].automation = false;
    state.connection.tally = 'online';
    state.listings[0].itemId = null;
    state.listings[0].observed = 5;
  });
  s.confirm();
  await s.refreshHistory();
  const original = s.f.store.read().listings[0];
  s.f.service.mapping({
    listingId: original.id,
    listingVersion: original.version,
    itemId: s.itemId,
    confirmPackEvidence: true,
    packSource: 'manual',
    packSize: 4,
    sourceScope: 'company',
    tyreFloor: false,
    keepPaused: true,
  });
  s.source.unavailableLedger = 'seller-0';
  await s.scan();
  const waiting = s.f.store.read();
  assert.equal(waiting.proposals.length, 0);
  assert.equal(waiting.listings[0].orderProposalPending, true);
  assert.match(waiting.listings[0].proposalIssue!, /Could not verify/);
  s.restoreService();
  s.f.store.update((state) => {
    state.connection.tally = 'online';
    delete state.companies[0].stockIssue;
  });
  s.source.unavailableLedger = '';
  s.orders.set('seller-0', []);
  await s.scan();
  const checked = s.f.store.read();
  assert.equal(checked.listings[0].observed, 5);
  assert.equal(checked.items[0].physical, 8);
  assert.equal((await s.available()).reservedUnits, 4);
  assert.equal(checked.proposals[0].quantity, 1);
  assert.equal(checked.listings[0].orderProposalPending, undefined);
  assert.equal(checked.listings[0].proposalIssue, undefined);
  assert.equal(checked.listings[0].paused, true);
  assert.ok(!checked.listings[0].orderSyncPending && !checked.listings[0].syncPendingItemVersion);
  s.f.store.update((state) => {
    state.proposals = [];
  });
  await s.scan();
  assert.equal(
    s.f.store.read().proposals.length,
    0,
    'handled orders cannot recreate a completed draft',
  );
});

test('a retained order verified for the first time in Order matching queues a draft and preserves a seller edit', async (t) => {
  const s = setup(t);
  const original = s.orders.get('seller-0')![0];
  s.f.store.update((state) => {
    state.connection.tally = 'online';
  });
  s.orders.set('seller-0', [
    { ...original, eligibilityUnverified: true, stockDisposition: 'uncertain' },
  ]);
  s.confirm();
  await s.refreshHistory();
  s.orders.set('seller-0', [original]);
  const queued = s.f.store.read().listings[0].orderProposalPending;
  assert.equal(queued, true);
  await s.preview();
  assert.equal(
    s.f.store.read().listings[0].orderProposalPending,
    queued,
    'preview leaves the journal untouched',
  );
  await s.refreshHistory();
  assert.equal(s.f.store.read().listings[0].orderProposalPending, true);
  s.f.service.edit(s.companyId, 'map-0', 2);
  await s.scan();
  const done = s.f.store.read();
  assert.equal(done.listings[0].orderProposalPending, undefined);
  assert.equal(done.proposals[0].quantity, 2);
  assert.equal(done.proposals[0].edited, true);
});

test('a pre-dispatch order discovered just after mapping prepares its first proposal only at its own destination', async (t) => {
  const s = setup(t, [4, 1]);
  s.setStock(8);
  s.f.store.update((state) => {
    state.connection.tally = 'online';
  });
  const sale = s.orders.get('seller-0')![0];
  s.orders.set('seller-0', [
    {
      ...sale,
      stockShipmentId: 'forward-shipment',
      preDispatchWithoutCourierReturn: true,
    },
  ]);
  s.orders.set('seller-1', []);
  s.confirm();
  await s.scan();
  const drafts = s.f.store.read().proposals;
  assert.deepEqual(
    drafts.map((draft) => [draft.listingId, draft.quantity]),
    [['map-0', 1]],
  );
  s.f.store.update((state) => {
    state.proposals = [];
  });
  await s.scan();
  assert.equal(s.f.store.read().proposals.length, 0);
});

test('a stale tracking baseline holds the initial order proposal even below one pack', async (t) => {
  const s = setup(t);
  s.setStock(3);
  s.f.store.update((state) => {
    state.connection.tally = 'online';
    state.listings[0].itemId = null;
  });
  s.confirm();
  await s.refreshHistory();
  const coverage = s.f.store.readStockCoverage(s.companyId)!;
  s.f.store.saveStockCoverage({ ...coverage, signature: 'previous-stock-setup' });
  const row = s.f.store.read().listings[0];
  s.f.service.mapping({
    listingId: row.id,
    listingVersion: row.version,
    itemId: s.itemId,
    confirmPackEvidence: true,
    packSource: 'manual',
    packSize: 4,
    sourceScope: 'company',
    tyreFloor: false,
  });
  await assert.rejects(s.scan(), /Review changed setup/);
  const state = s.f.store.read();
  assert.equal(state.proposals.length, 0);
  assert.equal(state.listings[0].orderProposalPending, true);
  assert.match(state.listings[0].proposalIssue!, /Review changed setup/);
  assert.equal(s.f.store.readStockCoverage(s.companyId)?.signature, 'previous-stock-setup');
});

test('a sale billed before the first mapping is matched on the first recheck with sync off', async (t) => {
  const s = setup(t);
  s.f.store.update((state) => {
    state.companies.find((c) => c.id === s.companyId)!.automation = false;
    state.listings[0].itemId = null;
  });
  s.confirm();
  await s.scan();
  s.restoreService();
  assert.equal(s.pending().length, 1);
  assert.equal(s.pending()[0].mapped, false);
  s.bills.set('seller-0', [s.bill()]);
  // The bill is already in Tally, but the next inventory stock poll has not run.
  s.source.stockRead = () => 5;
  const row = s.f.store.read().listings[0];
  s.f.service.mapping({
    listingId: row.id,
    listingVersion: row.version,
    itemId: s.itemId,
    packSize: 1,
    packSource: 'manual',
    sourceScope: 'company',
    confirmPackEvidence: true,
    tyreFloor: false,
  });
  assert.equal((await s.review())[0].result.status, 'matched');
  await assert.rejects(s.available(), /balance changed/);
  let stockReads = 0;
  s.source.stockRead = () => (++stockReads === 1 ? 5 : 4);
  await assert.rejects(s.review(), /balance changed/);
  s.source.stockRead = () => 5;
  s.setStock(5);
  assert.equal((await s.available()).available, 5);
  assert.ok(s.f.store.read().listings.every((l) => !l.orderSyncPending));
});

test('a warehouse order claiming the same voucher blocks a stock release after mapping without reserving warehouse units', async (t) => {
  const s = setup(t, [2]);
  s.f.store.update((state) => {
    state.companies.find((company) => company.id === s.companyId)!.automation = false;
    state.listings[0].itemId = null;
  });
  s.confirm();
  await s.scan();
  const [sale] = s.orders.get('seller-0')!;
  const mapping = s.f.store.read().listings[0];
  s.f.service.mapping({
    listingId: mapping.id,
    listingVersion: mapping.version,
    itemId: s.itemId,
    packSize: 2,
    packSource: 'manual',
    sourceScope: 'company',
    confirmPackEvidence: true,
    tyreFloor: false,
  });
  s.bills.set('seller-0', [s.bill()]);
  assert.equal((await s.review())[0].result.status, 'matched');
  const available = await s.available();
  const warehouse = { ...sale, orderItemId: 'warehouse-line' };
  s.f.store.saveBillingOrders(s.companyId, 'seller-0', 'fbf', [warehouse]);
  assert.throws(available.verify, /changed during this check/);
  const reviewed = await s.review();
  assert.equal(reviewed.length, 1);
  assert.equal(reviewed[0].result.status, 'review');
  assert.equal(reviewed[0].result.bill, undefined);
  await assert.rejects(s.available(), /unique match/);
  s.bills.set('seller-0', []);
  assert.equal((await s.available()).reservedUnits, 2);
  assert.deepEqual(
    s.f.store.readStockCoverage(s.companyId)?.orders.map(({ order }) => order.orderItemId),
    [sale.orderItemId],
  );
});

test('a missing warehouse invoice holds a compatible deduction until verified and leaves other pack quantities available', async (t) => {
  const s = setup(t, [2]);
  s.f.store.updateBilling((data) => {
    data.rules[0].reference = 'invoiceNumber';
  });
  const [sale] = s.orders.get('seller-0')!;
  sale.invoiceNumber = 'FK-STANDARD';
  s.confirm();
  s.bills.set('seller-0', [{ ...s.bill(), reference: sale.invoiceNumber }]);
  const archive = (quantity: number, invoiceNumber: string | null, invoiceLookup?: 'failed') =>
    s.f.store.saveBillingOrders(s.companyId, 'seller-0', 'fbf', [
      {
        ...sale,
        orderItemId: 'warehouse-line',
        orderId: 'warehouse-order',
        quantity,
        invoiceNumber,
        invoiceLookup,
      },
    ]);
  archive(2, null, 'failed');
  assert.equal((await s.available()).reservedUnits, 0);
  // A previously reported shared invoice still disputes a match, including
  // when the bill might represent only part of the combined deduction.
  archive(2, sale.invoiceNumber, 'failed');
  await assert.rejects(s.available(), /unique match/);
  archive(1, null, 'failed');
  await assert.rejects(s.available(), /unique match/);
  archive(1, 'FK-WAREHOUSE');
  assert.equal((await s.available()).reservedUnits, 0);
  assert.deepEqual(
    s.f.store.readStockCoverage(s.companyId)?.orders.map(({ order }) => order.orderItemId),
    [sale.orderItemId],
  );
});

test('a cancellation cannot release stock after billing observed dispatch of the same seller order', async (t) => {
  const s = setup(t);
  const [sale] = s.orders.get('seller-0')!;
  const cancellation = {
    ...sale,
    stockShipmentId: 'shipment',
    stockDisposition: 'cancelled' as const,
  };
  s.orders.set('seller-0', [cancellation]);
  s.confirm();
  const archive = (order: FlipkartBillingOrder) =>
    s.f.store.saveBillingOrders(s.companyId, 'seller-0', 'standard', [order]);
  // An earlier forward sale can be cancelled before dispatch.
  archive({ ...sale, stockShipmentId: 'shipment' });
  const checked = await s.available();
  assert.equal(checked.reservedUnits, 0);
  s.f.store.update((state) => {
    state.connection.tally = 'online';
  });
  s.f.service.calculate(s.companyId, ['map-0']);
  assert.equal(s.f.store.read().proposals[0].quantity, 6);
  archive({ ...sale, stockShipmentId: 'shipment', stockDispatchObserved: true });
  assert.throws(checked.verify, /changed during this check/);
  await assert.rejects(s.available(), /dispatch|cancellation/i);
  await s.scan();
  assert.equal(s.f.store.read().proposals[0].stale, true);
});

test('a verified cancellation alone needs no mapping and remains in the journal and same-destination audit', async (t) => {
  const s = setup(t);
  const original = s.orders.get('seller-0')![0];
  const clean = {
    ...original,
    sku: 'NEW',
    listingId: 'NEW-LISTING',
    stockDisposition: 'cancelled' as const,
  };
  s.orders.set('seller-0', [clean]);
  s.confirm();
  await s.scan();
  assert.deepEqual(await s.pendingGroups(), {
    trackingStarted: true,
    listings: [],
    checkedThrough: s.f.store.readStockCoverage(s.companyId)!.checkedThrough,
  });
  assert.equal(s.f.store.readStockCoverage(s.companyId)!.orders.length, 1);
  assert.deepEqual(
    (await s.review()).map((row) => row.result.status),
    ['cancelled'],
  );
  const uncertain = {
    ...clean,
    orderItemId: 'return',
    stockDisposition: 'uncertain' as const,
    eligibilityUnverified: true as const,
  };
  s.orders.set('seller-0', [uncertain]);
  await s.scan();
  assert.deepEqual(await s.pendingGroups(), {
    trackingStarted: true,
    checkedThrough: s.f.store.readStockCoverage(s.companyId)!.checkedThrough,
    listings: [
      {
        listingId: clean.listingId,
        sku: clean.sku,
        location: clean.locationId,
        orderItemIds: [clean.orderItemId, uncertain.orderItemId],
        mapped: false,
      },
    ],
  });
  // Keep the sale in review without holding a different mapped stock item.
  s.orders.set('seller-0', [{ ...clean, quantity: 2 }]);
  await s.scan();
  const journal = s.f.store.readStockCoverage(s.companyId)!;
  assert.ok(
    journal.orders.find((e) => e.order.orderItemId === clean.orderItemId)?.order
      .stockIdentityConflict,
  );
  const conflict = (await s.review()).find((row) => row.order.orderItemId === clean.orderItemId)!;
  assert.equal(conflict.result.status, 'review');
  assert.match(conflict.result.reason, /does not reserve stock/);
  assert.equal((await s.available()).reservedUnits, 0);
});

test('an older active pair survives an offline bill check, repeat polls and restart without double counting', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-27T10:00:00Z') });
  let visible = false;
  const reader = new FlipkartBillingClient({
    request: async (input, options) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/returns'))
        return Response.json({ returnItems: [], hasMore: false });
      if (url.pathname.endsWith('/shipments')) return Response.json({ shipments: [] });
      const { filter } = JSON.parse(String(options?.body));
      const found =
        visible &&
        !filter.orderDate &&
        filter.type === 'preDispatch' &&
        !filter.hold &&
        filter.shipmentTypes[0] === 'NORMAL' &&
        filter.serviceProfiles[0] === 'NON_FBF';
      return Response.json({
        hasMore: false,
        shipments: found
          ? [
              {
                shipmentId: 'new-box',
                dispatchAfterDate: '2026-12-28T10:00:00Z',
                locationId: 'warehouse-1',
                shipmentType: 'NORMAL',
                hold: false,
                orderItems: [
                  {
                    ...older,
                    status: 'APPROVED',
                    serviceProfile: 'NON_FBF',
                    is_replacement: true,
                    courierReturn: false,
                  },
                ],
              },
            ]
          : [],
      });
    },
  });
  const s = setup(t, [2], reader);
  s.setStock(5);
  const seller = 'seller-0';
  const older = {
    ...s.orders.get(seller)![0],
    orderDate: '2026-12-04T06:17:00.000Z',
    orderItemId: 'replacement',
  };
  s.confirm('2026-12-05');
  assert.equal((await s.available()).available, 5);
  const start = s.f.store.readBillingTrackingStart(s.companyId)!;
  t.mock.timers.tick(60000);
  visible = true;
  s.source.unavailableLedger = seller;
  s.source.stockRead = () => {
    throw new ConnectorUnavailableError('offline');
  };
  const tracked = await s.track();
  assert.ok(tracked.observed.has('replacement'));
  assert.equal(tracked.check.replacementCheckIncomplete, true);
  assert.equal(tracked.check.from, start);
  assert.match((await s.scan()) ?? '', /returns and replacements/);
  assert.equal(
    s.f.store.readBillingOrders(s.companyId, seller, start, new Date().toISOString()).length,
    1,
  );
  for (const missing of [false, true]) {
    visible = !missing;
    t.mock.timers.tick(60000);
    const balance = await s.available();
    assert.deepEqual([balance.reservedUnits, balance.available], [2, 3]);
    s.restoreService();
  }
  assert.equal((await s.available()).available, 3);
});
