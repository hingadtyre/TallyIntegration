import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import {
  FlipkartListingError,
  FlipkartListingReadUnavailable,
} from '../../src/adapters/flipkart-listings.js';
import type { FlipkartBillingOrder } from '../../src/adapters/flipkart-billing.js';
import type { TallySalesBill, TallyStockItem } from '../../src/adapters/tally.js';
import type { FlipkartConnectionStatus } from '../../src/shared/contracts.js';
import type { MarketplaceListing } from '../../src/shared/marketplace-contracts.js';
import {
  MarketplaceService,
  type AccountConnection,
} from '../../src/server/marketplace-service.js';
import type { ListingTransport } from '../../src/server/marketplace-publication.js';
import { InventoryService } from '../../src/server/service.js';
import type { PollingTimers } from '../../src/server/polling.js';
import type { BillingSources } from '../../src/server/billing-service.js';
import { serverFixture } from './server-fixture.js';

export function fixture(
  t: TestContext,
  mode: 'live' | 'demo' = 'live',
  billingSources?: BillingSources,
  refreshWebsite?: (companyId: string) => Promise<void>,
) {
  const base = serverFixture(t, mode);
  const credentials = new Map<string, string>();
  const statusChecks: string[] = [];
  const transportCalls: string[] = [];
  const listingReadStatusChecks: boolean[] = [];
  const remote = new Map<string, MarketplaceListing[]>();
  const writes: Array<{
    token: string;
    kind: string;
    quantity?: number;
    mrp?: number;
    price?: number;
  }> = [];
  let failWrite: 'no' | 'before' | 'after' | 'lost-readback' = 'no';
  let failRead = false;
  let failImport = false;
  let afterRead: (() => void) | undefined;
  function createConnection(id: string): AccountConnection {
    const status = async (): Promise<FlipkartConnectionStatus> => {
      statusChecks.push(id);
      return {
        state: credentials.has(id) ? 'verified' : 'not-configured',
        applicationIdHint: credentials.has(id) ? '***test' : null,
        checkedAt: null,
        expiresAt: null,
        message: 'Fixture status',
      };
    };
    const save = async (input: unknown) => {
      credentials.set(id, (input as { applicationId: string }).applicationId);
      return status();
    };
    return {
      status,
      save,
      connect: async (input, verify) => {
        await verify?.((input as { applicationId: string }).applicationId);
        return save(input);
      },
      check: status,
      disconnect: async () => {
        credentials.delete(id);
        return status();
      },
      getAccessToken: async () => {
        const token = credentials.get(id);
        if (!token) throw new Error('Not connected');
        return token;
      },
      stop() {},
      async idle() {},
    };
  }
  const client: ListingTransport = {
    async listListings(token, accountId) {
      transportCalls.push('listListings');
      if (failImport) throw new FlipkartListingError('Import failed.');
      return structuredClone(remote.get(token) ?? []).map((row) => ({ ...row, accountId }));
    },
    async getListing(token, listing, options) {
      transportCalls.push('getListing');
      listingReadStatusChecks.push(options?.requireCurrentStatus === true);
      if (failRead) throw new FlipkartListingReadUnavailable('Read failed.');
      const result = remote.get(token)?.find((row) => row.id === listing.id);
      if (!result) throw new FlipkartListingError('Listing unavailable.');
      const observed = afterRead;
      afterRead = undefined;
      observed?.();
      return {
        ...structuredClone(result),
        accountId: listing.accountId,
        version: listing.version,
        observedAt: new Date().toISOString(),
      };
    },
    async updateStock(token, listing, locationId, quantity, confirmedPickup) {
      transportCalls.push('updateStock');
      writes.push({ token, kind: 'stock', quantity });
      if (failWrite === 'before') throw new FlipkartListingError('Flipkart rejected this stock.');
      const target = remote.get(token)!.find((row) => row.id === listing.id)!;
      if (confirmedPickup && !target.locations.length)
        target.locations.push({ id: locationId, quantity, status: 'ENABLED' });
      else target.locations.find((row) => row.id === locationId)!.quantity = quantity;
      if (failWrite === 'after') {
        failRead = true;
        throw new FlipkartListingError('Connection interrupted.', true);
      }
      if (failWrite === 'lost-readback') failRead = true;
    },
    async updatePrice(token, listing, mrp, price) {
      transportCalls.push('updatePrice');
      writes.push({ token, kind: 'price', mrp, price });
      const result = remote.get(token)!.find((row) => row.id === listing.id)!;
      result.mrp = mrp;
      result.sellingPrice = price;
    },
  };
  let service = new MarketplaceService(base.store, base.folder, {
    refreshWebsite,
    client,
    createConnection,
    billingSources,
  });
  t.after(async () => {
    service.stop();
    await service.idle();
  });
  async function add(seller = 'seller-a', reportedSellerId: string | null = seller) {
    const account = await service.add({
      marketplace: 'flipkart',
      name: seller,
      applicationId: seller,
      applicationSecret: 'test-only',
      verify: false,
    });
    remote.set(seller, [
      {
        id: 'listing-one',
        accountId: account.id,
        sellerId: reportedSellerId,
        productId: 'product-one',
        sku: 'SAME-SKU',
        title: 'Fixture tyre',
        imageUrl: null,
        status: 'ACTIVE',
        mrp: 5000,
        sellingPrice: 4000,
        version: 1,
        observedAt: new Date().toISOString(),
        locations: [
          { id: 'warehouse-a', quantity: 5, status: 'ENABLED' },
          { id: 'warehouse-b', quantity: 3, status: 'ENABLED' },
        ],
      },
    ]);
    await service.refresh(account.id);
    return account;
  }
  function listing(accountId: string) {
    return service.page(new URLSearchParams({ accountId })).listings[0];
  }
  function stock(accountId: string, quantity: number, automation?: 'once' | 'pause') {
    const current = listing(accountId);
    return service.apply({
      accountId,
      listingId: current.id,
      version: current.version,
      edit: { kind: 'stock', locationId: 'warehouse-a', quantity, automation },
    });
  }
  return {
    ...base,
    get service() {
      return service;
    },
    credentials,
    statusChecks,
    transportCalls,
    client,
    listingReadStatusChecks,
    remote,
    writes,
    add,
    listing,
    stock,
    setFailWrite(value: typeof failWrite) {
      failWrite = value;
    },
    setFailRead(value: boolean) {
      failRead = value;
    },
    onNextRead(callback: () => void) {
      afterRead = callback;
    },
    setFailImport(value: boolean) {
      failImport = value;
    },
    async restart() {
      service.stop();
      await service.idle();
      service = new MarketplaceService(base.store, base.folder, {
        client,
        createConnection,
        billingSources,
      });
    },
  };
}

export async function mappedInventory(
  t: TestContext,
  packSource: 'manual' | 'packages' = 'manual',
  options: {
    coverage?: boolean;
    packSize?: number;
    tyreFloor?: boolean;
    physical?: number;
    reportedSellerId?: string | null;
    additionalStock?: TallyStockItem[];
    refreshWebsite?: (companyId: string) => Promise<void>;
    orderReader?: BillingSources['orders'];
    onLedgerRead?: () => void;
  } = {},
) {
  let physical = options.physical ?? 14;
  let tallyOutage: 'stock' | 'all' | null = null;
  function checkTallyConnection() {
    if (tallyOutage === 'all') throw new Error('Tally fixture unreachable');
  }
  const readStock = async () => {
    if (tallyOutage) throw new Error('Tally fixture stock unavailable');
    return [
      { externalId: 'item', name: 'Tyres', unit: 'pieces', physical },
      ...(options.additionalStock ?? []),
    ];
  };
  const orders: FlipkartBillingOrder[] = [];
  const ordersBySeller = new Map([['seller-a', orders]]);
  const bills: TallySalesBill[] = [];
  let failOrders = false;
  let partialOrders = false;
  let beforeOrders: (() => Promise<void>) | undefined;
  const f = fixture(
    t,
    'live',
    {
      tally: () => ({
        listLedgers: async () => {
          checkTallyConnection();
          return [{ externalId: 'flipkart-ledger', name: 'Flipkart sales' }];
        },
        readStock,
        readSalesBills: async () => {
          options.onLedgerRead?.();
          checkTallyConnection();
          return structuredClone(bills);
        },
      }),
      orders: options.orderReader ?? {
        readOrders: async () => structuredClone(orders),
        async readStockOrders(token, _from, _to, _invoices, _history, _follow, onIncomplete) {
          if (partialOrders) onIncomplete?.();
          if (failOrders) throw new Error('Order read unavailable');
          const action = beforeOrders;
          beforeOrders = undefined;
          await action?.();
          return structuredClone(ordersBySeller.get(token) ?? []);
        },
      },
    },
    options.refreshWebsite,
  );
  const account = await f.add('seller-a', options.reportedSellerId);
  const remote = f.remote.get('seller-a')![0];
  remote.packageCount = 2;
  await f.service.refresh(account.id);
  const inventory = (timers?: PollingTimers) =>
    new InventoryService(f.store, {
      timers,
      marketplaces: f.service,
      createTallyReader: () => ({
        async listCompanies() {
          checkTallyConnection();
          return [{ externalId: 'a', name: 'Tally company' }];
        },
        readStock,
      }),
    });
  const service = inventory();
  const first = await service.refresh();
  const listing = first.listings.find((entry) => entry.location === 'warehouse-a')!;
  const item = first.items.find((row) => row.externalId === 'item')!;
  service.mapping({
    itemId: item.id,
    listingId: listing.id,
    listingVersion: listing.version,
    confirmPackEvidence: true,
    packSize: options.packSize ?? 2,
    packSource,
    sourceScope: 'company',
    tyreFloor: options.tyreFloor ?? true,
  });
  const scope = { companyId: item.companyId, accountId: account.id };
  async function enableCoverage() {
    f.store.updateBilling((data) => {
      data.rules.push({
        ...scope,
        ledgerId: 'flipkart-ledger',
        ledgerName: 'Flipkart sales',
        field: 'reference',
        reference: 'orderItemId',
      });
    });
    const status = await f.service.billingCommand('/api/billing/coverage', scope);
    assert.ok(status && typeof status === 'object' && 'setupVersion' in status);
    await f.service.billingCommand('/api/billing/coverage/start', {
      ...scope,
      setupVersion: status.setupVersion,
      fromDate: new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10),
      confirmed: true,
    });
  }
  if (options.coverage !== false) await enableCoverage();
  function prepare() {
    service.calculate(item.companyId, [listing.id]);
    return service.review(item.companyId, [listing.id]);
  }
  return {
    f,
    account,
    remote,
    service,
    inventory,
    item,
    listing,
    prepare,
    orders,
    bills,
    enableCoverage,
    setPartialOrders(value: boolean) {
      partialOrders = value;
    },
    onNextOrders(action: () => Promise<void>) {
      beforeOrders = action;
    },
    setOrdersOffline(offline: boolean) {
      failOrders = offline;
    },
    setPhysical(value: number) {
      physical = value;
    },
    setTallyOutage(value: typeof tallyOutage) {
      tallyOutage = value;
    },
  };
}

export function recordMappedSale(s: Awaited<ReturnType<typeof mappedInventory>>, quantity = 1) {
  s.orders.push({
    orderItemId: 'sale-line',
    orderId: 'sale',
    invoiceNumber: null,
    listingId: s.remote.id,
    sku: s.remote.sku,
    locationId: s.listing.location,
    quantity,
    orderDate: new Date().toISOString(),
  });
}
