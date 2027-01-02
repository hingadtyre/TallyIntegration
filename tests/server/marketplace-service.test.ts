import assert from 'node:assert/strict';
import { saleDay } from '../../src/domain/sale-day.js';
import { saveCutover, CutoverReview } from '../../src/hosted/cutover.js';
import { deferred, queryFile } from '../support/server-fixture.js';
import { test, type TestContext } from 'node:test';
import {
  FlipkartListingError,
  FlipkartListingReadUnavailable,
} from '../../src/adapters/flipkart-listings.js';
import {
  FlipkartBillingClient,
  summarizeShipments,
  type FlipkartBillingOrder,
} from '../../src/adapters/flipkart-billing.js';
import type { InventoryRefreshResult, Snapshot } from '../../src/shared/contracts.js';
import type { MarketplaceListing } from '../../src/shared/marketplace-contracts.js';
import type { TrackedBillPage } from '../../src/shared/billing-contracts.js';
import type { StockCoverageStatus } from '../../src/shared/stock-coverage.js';
import { MarketplaceService } from '../../src/server/marketplace-service.js';
import { InventoryService } from '../../src/server/service.js';
import { Store } from '../../src/server/store.js';
import { createApp } from '../../src/server/http.js';
import { close, listen } from '../support/server-fixture.js';
import { fixture, mappedInventory, recordMappedSale } from '../support/mapped-inventory.js';
import { marketplaceData } from '../support/marketplace-fixture.js';

test('account mapping totals count a listing once across pickups and stay seller scoped', async (t) => {
  const { f, listing, account } = await mappedInventory(t);
  f.store.update((s) => s.listings.push({ ...listing, id: 'second-pickup', location: 'second' }));
  const other = await f.add('seller-b');
  const { accounts } = await f.service.accounts();
  const first = accounts.find((a) => a.id === account.id)!;
  assert.equal(first.mapped, 1);
  assert.equal(first.total, 1);
  assert.equal(accounts.find((a) => a.id === other.id)?.mapped, 0);
});

test('slow billing reads allow stock corrections and discard results after seller verification changes', async (t) => {
  let started!: () => void;
  let resume!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const release = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const f = fixture(t, 'live', {
    tally: () => ({
      listLedgers: async () => [{ externalId: 'ledger', name: 'Sales' }],
      readSalesBills: async () => [],
      readStock: async () => [],
    }),
    orders: {
      async readOrders() {
        started();
        await release;
        return [];
      },
    },
  });
  const account = await f.add();
  f.store.update((s) =>
    s.companies.push({
      id: 'tally:books',
      name: 'Books',
      source: 'tally',
      automation: false,
      lastSuccess: null,
    }),
  );
  const review = f.service.billingCommand('/api/billing/preview', {
    companyId: 'tally:books',
    accountId: account.id,
    ledgerId: 'ledger',
    field: 'reference',
    reference: 'orderId',
    days: 7,
  });
  await entered;
  // Always release the simulated provider even if the write queue regresses.
  const fallback = setTimeout(resume, 2000);
  try {
    assert.equal((await f.stock(account.id, 0)).change.state, 'confirmed');
    f.service.invalidate(account.id);
    resume();
    await assert.rejects(review, /verification changed/);
    assert.deepEqual(f.store.readBilling().rules, []);
  } finally {
    clearTimeout(fallback);
    resume();
  }
});

test('verified connections import immediately, while saved-only credentials require an explicit verification', async (t) => {
  const f = fixture(t);
  const connect = (seller: string, verify: boolean) =>
    f.service.add({
      marketplace: 'flipkart',
      name: seller,
      applicationId: seller,
      applicationSecret: 'test-only',
      verify,
    });
  function products(seller: string) {
    return marketplaceData('unused', seller).listings.map((row) => ({
      ...row,
      id: seller + '-listing',
      packageCount: 3,
    }));
  }
  f.remote.set('first', products('first'));
  const first = await connect('first', true);
  assert.equal(first.catalogOwnershipVerified, true);
  assert.equal(f.listing(first.id).packageCount, 3);
  const second = await connect('second', false);
  const calls = f.transportCalls.length;
  await f.service.refreshInventoryAccounts();
  assert.equal(f.transportCalls.length, calls + 1); // Only the first account.
  assert.equal(f.listing(second.id), undefined);

  const empty = await f.service.changeConnection({ accountId: second.id, action: 'check' });
  assert.ok(empty.lastRefreshedAt);
  assert.equal(empty.catalogOwnershipVerified, false);
  f.remote.set('second', products('second'));
  await f.service.refreshInventoryAccounts();
  assert.equal(f.listing(second.id).id, 'second-listing');

  f.setFailImport(true);
  const third = await connect('third', true);
  assert.equal(third.connection.state, 'verified');
  assert.match(third.catalogImportError!, /Import failed/);
  assert.equal(third.lastRefreshedAt, null);
  assert.equal(f.credentials.get(third.id), 'third');
  f.setFailImport(false);
  f.remote.set('third', products('third'));
  await f.service.refreshInventoryAccounts();
  assert.equal(f.listing(third.id).id, 'third-listing');
  assert.equal(
    (await f.service.accounts()).accounts.find((row) => row.id === third.id)?.catalogImportError,
    undefined,
  );

  f.setFailImport(true);
  const lastImport = f.store
    .readMarketplace()
    .accounts.find((row) => row.id === third.id)!.lastRefreshedAt;
  const checked = await f.service.changeConnection({ accountId: third.id, action: 'check' });
  assert.equal(checked.lastRefreshedAt, lastImport);
  assert.equal(checked.lastRefreshFailed, true);
  await f.restart();
  const reopened = (await f.service.accounts()).accounts.find((row) => row.id === third.id)!;
  assert.equal(reopened.lastRefreshedAt, lastImport);
  assert.equal(reopened.lastRefreshFailed, true);
  await f.service.changeConnection({
    accountId: third.id,
    action: 'save',
    applicationId: 'unverified',
    applicationSecret: 'test-only',
  });
  f.setFailImport(false);
  const prior = f.transportCalls.length;
  await f.service.refreshInventoryAccounts();
  assert.equal(f.transportCalls.length, prior + 2); // Skip saved-only replacement credentials.
});

test('authenticated catalogue ownership survives restarts, rejects duplicate accounts and requires listing overlap', async (t) => {
  const f = fixture(t);
  await f.add();
  const addTile = (name: string) =>
    f.service.add({
      name,
      marketplace: 'flipkart',
      applicationId: 'standard-access',
      applicationSecret: 'test-only',
      verify: false,
    });
  const primary = await addTile('Catalogue seller');
  const duplicate = await addTile('Duplicate seller');
  const listing: MarketplaceListing = {
    ...f.remote.get('seller-a')![0],
    id: 'authenticated-listing',
    sellerId: null,
    packageCount: 2,
  };
  f.remote.set('standard-access', [listing]);
  const first = (await f.service.refresh(primary.id)).account;
  assert.equal(first.catalogOwnershipVerified, true);
  assert.equal(first.sellerId, null);
  assert.equal(f.listing(primary.id).sellerId, null);
  await assert.rejects(f.service.refresh(duplicate.id), /already added/);
  const inventory = () => f.store.read().listings.find((row) => row.accountId === primary.id)!;
  assert.equal(inventory().packageAvailable, true);
  await f.restart();
  assert.equal(inventory().packageCount, 2);
  assert.equal(inventory().packageAvailable, false);
  assert.equal((await f.service.refresh(primary.id)).account.catalogOwnershipVerified, true);
  f.setFailImport(true);
  await assert.rejects(f.service.refresh(primary.id));
  assert.equal(inventory().packageAvailable, false);
  assert.equal(inventory().packageCount, 2);
  f.setFailImport(false);
  f.remote.set('standard-access', [{ ...listing, id: 'different-listing' }]);
  await assert.rejects(f.service.refresh(primary.id), /no listing identities in common/);
  assert.equal(f.listing(primary.id).id, listing.id);
});

async function twoMappedItems(
  t: TestContext,
  options: { reportedSellerId?: string | null; packSource?: 'manual' | 'packages' } = {},
) {
  const otherStock = { externalId: 'other', name: 'Other tyres', unit: 'pieces', physical: 11 };
  const packSize = options.packSource === 'packages' ? 2 : 1;
  const s = await mappedInventory(t, options.packSource ?? 'manual', {
    physical: 8,
    packSize,
    tyreFloor: false,
    reportedSellerId: options.reportedSellerId,
    additionalStock: [otherStock],
    coverage: false,
  });
  const catalogue = s.f.remote.get('seller-a')!;
  const sibling = {
    ...s.remote,
    id: 'same-item',
    sku: 'SHARED',
    locations: [{ ...s.remote.locations[0] }],
  };
  const other = {
    ...s.remote,
    id: 'other-item',
    sku: 'OTHER',
    locations: [{ ...s.remote.locations[0] }],
  };
  catalogue.push(sibling, other);
  await s.f.service.refresh(s.account.id);
  const state = s.service.snapshot();
  const otherItem = state.items.find((row) => row.externalId === otherStock.externalId)!;
  for (const [sku, pickup, item] of [
    [s.remote.sku, 'warehouse-b', s.item],
    [sibling.sku, 'warehouse-a', s.item],
    [other.sku, 'warehouse-a', otherItem],
  ] as const) {
    const listing = state.listings.find((row) => row.sku === sku && row.location === pickup)!;
    s.service.mapping({
      itemId: item.id,
      listingId: listing.id,
      listingVersion: listing.version,
      confirmPackEvidence: true,
      packSize: 1,
      packSource: 'manual',
      sourceScope: 'company',
      tyreFloor: false,
    });
  }
  await s.enableCoverage();
  const companyId = s.item.companyId;
  const coverage = async () =>
    (await s.f.service.billingCommand('/api/billing/coverage', {
      companyId,
      accountId: s.account.id,
    })) as StockCoverageStatus;
  s.service.automation(companyId, true);
  await s.service.refresh();
  const quantities = () =>
    [s.remote, sibling, other].map((listing) => listing.locations[0]?.quantity);
  assert.deepEqual(quantities(), [8 / packSize, 8, 11]);
  const siblingId = state.listings.find((row) => row.sku === sibling.sku)!.id;
  return { ...s, catalogue, coverage, otherStock, siblingId, quantities };
}

test('learning the seller ID on the same catalogue keeps both mapped items syncing through a new order', async (t) => {
  const s = await twoMappedItems(t, { reportedSellerId: null });
  assert.equal(
    s.f.store.readMarketplace().accounts.find((row) => row.id === s.account.id)!.sellerId,
    null,
  );
  const start = (await s.coverage()).from;
  recordMappedSale(s);
  for (const row of s.catalogue) row.sellerId = 'seller-a';
  assert.equal((await s.f.service.refresh(s.account.id)).account.sellerId, 'seller-a');
  const status = await s.coverage();
  assert.equal(status.current, true, status.issue);
  assert.equal(status.from, start);
  s.otherStock.physical = 10;
  await s.service.refresh();
  assert.deepEqual(s.quantities(), [7, 7, 10]);
  assert.equal(
    s.f.store.readStockCoverage(s.item.companyId)!.orders[0].order.orderItemId,
    s.orders[0].orderItemId,
  );

  for (const row of s.catalogue) row.sellerId = 'another-seller';
  await assert.rejects(s.f.service.refresh(s.account.id), /different seller/);
  assert.equal(
    s.f.store.readMarketplace().accounts.find((row) => row.id === s.account.id)!.sellerId,
    'seller-a',
  );
});

async function catalogueTimeout(): Promise<never> {
  throw new FlipkartListingReadUnavailable('Catalogue timeout');
}

test('checking saved access keeps a verified seller through a catalogue timeout only', async (t) => {
  const f = fixture(t);
  const { id } = await f.add();
  f.client.listListings = catalogueTimeout;
  const check = () => f.service.changeConnection({ accountId: id, action: 'check' });
  const result = await check();
  assert.equal(result.catalogOwnershipVerified, true);
  assert.equal(result.lastRefreshFailed, true);
  await assert.rejects(f.stock(id, 0), /Refresh listings/);
  f.credentials.delete(id);
  assert.equal((await check()).catalogOwnershipVerified, false);
  assert.equal(f.writes.length, 0);
});

test('the original seller connection keeps ownership on a timeout and revokes it on access failure', async (t) => {
  const f = fixture(t);
  const id = 'flipkart-primary';
  f.credentials.set(id, 'seller-a');
  f.remote.set('seller-a', marketplaceData(id).listings);
  await f.service.initialize();
  await f.service.refresh(id);
  const account = (await f.service.accounts()).accounts.find((row) => row.id === id)!;
  f.client.listListings = catalogueTimeout;
  await f.service.runLegacyCommand(async () => account.connection, 'check');
  assert.equal(f.service.catalogVerified(id), true);
  await assert.rejects(
    f.service.runLegacyCommand(async () => {
      throw new Error('Access rejected');
    }, 'check'),
    /Access rejected/,
  );
  assert.equal(f.service.catalogVerified(id), false);
});

test('a failed catalogue read before a Tally outage keeps the previous bill for an unchanged sale', async (t) => {
  const orders: FlipkartBillingOrder[] = [];
  const s = await mappedInventory(t, 'packages', {
    reportedSellerId: null,
    orderReader: {
      readOrders: async () => structuredClone(orders),
      readStockOrders: async () => structuredClone(orders),
      readFulfilmentOrders: async (_token, _from, _to, group) =>
        group === 'standard' ? structuredClone(orders) : [],
    },
  });
  const scope = { companyId: s.item.companyId, accountId: s.account.id };
  const refresh = () => s.f.service.billingCommand('/api/billing/tracked-refresh', scope);
  const page = () =>
    s.f.service.billingCommand('/api/billing/tracked-page', {
      ...scope,
      search: 'SALE-12',
    }) as Promise<TrackedBillPage>;
  recordMappedSale(s);
  orders.push(s.orders[0]);
  s.bills.push({
    externalId: 'voucher',
    number: 'SALE-12',
    reference: orders[0].orderItemId,
    narration: '',
    date: saleDay(orders[0].orderDate),
    lines: [{ itemExternalId: 'item', quantity: 2, unit: 'pieces' }],
  });
  await refresh();
  const initial = await page();
  assert.equal(initial.billed[0]?.bill.number, 'SALE-12');
  assert.ok(initial.check?.lastCompleteAt);

  s.f.setFailImport(true);
  await assert.rejects(s.f.service.refresh(scope.accountId), /Import failed/);
  await refresh();
  assert.equal((await page()).orders[0]?.previousBills?.[0].number, 'SALE-12');
  s.setTallyOutage('all');
  await s.f.restart();
  assert.equal(s.f.service.catalogVerified(scope.accountId), false);
  await refresh();
  s.f.setFailImport(false);
  await s.f.service.refresh(scope.accountId);
  await refresh();
  const saved = await page();
  assert.equal(saved.check?.lastCompleteAt, initial.check.lastCompleteAt);
  assert.equal(saved.orders[0]?.previouslyMatched, true);
  assert.equal(saved.orders[0]?.previousBills?.[0].verifiedAt, initial.check.lastCompleteAt);
  assert.deepEqual(saved.billed, []);
  assert.equal(s.f.writes.length, 0);

  s.remote.packageCount = 3;
  await s.f.service.refresh(scope.accountId);
  assert.equal((await page()).hasSnapshot, false);
});

test('a catalogue timeout keeps verified pack conversions and syncs new sales while Tally is offline', async (t) => {
  const s = await twoMappedItems(t, { packSource: 'packages', reportedSellerId: null });
  const { companyId, id } = s.item;
  const refresh = () => s.service.refreshInventory(companyId, s.account.id);
  const mapped = () => s.f.store.read().listings.find((row) => row.id === s.listing.id)!;
  const original = mapped();
  const account = () =>
    s.f.store.readMarketplace().accounts.find((row) => row.id === s.account.id)!;
  const importedAt = account().lastRefreshedAt;
  s.f.client.listListings = catalogueTimeout;
  s.setTallyOutage('all');
  recordMappedSale(s);
  const result = await refresh();
  const check = result.inventoryReservations![companyId];
  assert.equal(result.refresh.partial, true);
  assert.equal(result.accounts.find((row) => row.id === s.account.id)?.lastRefreshFailed, true);
  assert.equal(s.f.service.catalogVerified(s.account.id), true);
  assert.equal(mapped().packConfirmedAt, original.packConfirmedAt);
  assert.equal(check.blockers?.[id], undefined);
  assert.equal(check.items[id].units, 2);
  assert.deepEqual(s.quantities(), [3, 6, 11]);
  const writes = s.f.writes.length;
  await refresh();
  assert.equal(s.f.writes.length, writes);
  assert.equal(account().lastRefreshedAt, importedAt);
  await assert.rejects(s.f.stock(s.account.id, 0), /Refresh listings/);

  // A fresh detail read still stops a write when the pack really changed.
  s.remote.packageCount = 3;
  s.orders.push({ ...s.orders[0], orderId: 'another', orderItemId: 'another-line' });
  await refresh();
  assert.equal(mapped().verified, false);
  assert.equal(mapped().packageCount, 3);
  assert.equal(s.remote.locations[0].quantity, 3);
  await assert.rejects(s.f.service.refresh(s.account.id), /Catalogue timeout/);
  const setPack = (packSource: 'manual' | 'packages', packSize: number) =>
    s.service.mapping({
      listingId: mapped().id,
      listingVersion: mapped().version,
      itemId: id,
      confirmPackEvidence: true,
      packSize,
      packSource,
      sourceScope: 'company',
      tyreFloor: false,
    });
  assert.throws(() => setPack('packages', 3), /Refresh the reported package count/);
  setPack('manual', 2);
  assert.equal(mapped().packageAvailable, false);
  assert.throws(() => setPack('packages', 3), /Refresh the reported package count/);
});

test('a count retained through a timeout cannot be reused after unlinking the mapping', async (t) => {
  const s = await mappedInventory(t, 'packages');
  s.f.client.listListings = catalogueTimeout;
  await assert.rejects(s.f.service.refresh(s.account.id), /Catalogue timeout/);
  const state = s.service.remove(s.item.companyId, s.listing.id, true);
  const removed = state.listings.find((row) => row.id === s.listing.id)!;
  assert.equal(removed.packageAvailable, false);
  assert.equal(removed.packSize, null);
});

test('a returned listing without package details holds verification until the count returns', async (t) => {
  const s = await twoMappedItems(t, { packSource: 'packages' });
  const { companyId, id } = s.item;
  const saved = () => s.f.store.readReservationInputs(companyId)[id]?.[s.account.id];
  const baseline = saved();
  s.setTallyOutage('all');
  recordMappedSale(s);
  s.remote.packageCount = null;
  const result = await s.service.refreshInventory(companyId, s.account.id);
  assert.match(result.inventoryReservations![companyId].blockers![id][0].reason, /package count/);
  assert.deepEqual(s.quantities(), [4, 8, 11]);
  assert.deepEqual(saved(), baseline);
  s.remote.packageCount = 2;
  await s.service.refreshInventory(companyId, s.account.id);
  assert.deepEqual(s.quantities(), [3, 6, 11]);
});

test('a rejected catalogue keeps the reservation but cannot authorize a stock update', async (t) => {
  const s = await twoMappedItems(t, { packSource: 'packages' });
  const { companyId, id } = s.item;
  const saved = () => s.f.store.readReservationInputs(companyId)[id]?.[s.account.id];
  const refresh = () => s.service.refreshInventory(companyId, s.account.id);
  const baseline = saved();
  assert.equal(baseline?.units, 0);
  s.setTallyOutage('all');
  recordMappedSale(s);
  await refresh();
  assert.deepEqual(s.quantities(), [3, 6, 11]);
  s.f.setFailImport(true);
  const failure = await refresh();
  assert.equal(failure.refresh.partial, true);
  assert.equal(s.f.service.catalogVerified(s.account.id), false);
  assert.equal(failure.inventoryReservations![companyId].blockers?.[id], undefined);
  assert.deepEqual(saved(), baseline);
  assert.deepEqual(s.quantities(), [3, 6, 11]);
  s.f.setFailImport(false);
  s.orders.push({ ...s.orders[0], orderId: 'next', orderItemId: 'next-line' });
  await refresh();
  await refresh();
  assert.deepEqual(saved(), baseline);
  assert.deepEqual(s.quantities(), [2, 4, 11]);
  s.remote.packageCount = 3;
  await refresh();
  assert.equal(saved(), undefined, 'a changed package count still requires review');
});

for (const offline of [true, false]) {
  test(`a previously synchronized shipment expands once while Tally is ${offline ? 'offline' : 'online'}`, async (t) => {
    const s = await twoMappedItems(t);
    const { companyId, id } = s.item;
    const refresh = () => s.service.refreshInventory(companyId, s.account.id);
    recordMappedSale(s);
    s.orders[0].stockShipmentId = 'A';
    await refresh();
    assert.deepEqual(s.quantities(), [7, 7, 11]);
    if (offline) s.setTallyOutage('all');
    s.remote.locations[0].quantity = 5;
    s.orders[0] = summarizeShipments({ ...s.orders[0], quantity: 3 }, [
      { shipmentId: 'A', quantity: 1, invoiceNumber: null },
      { shipmentId: 'B', quantity: 2, invoiceNumber: null },
    ]);
    const expanded = await refresh();
    assert.equal(expanded.inventoryReservations?.[companyId].items[id].units, 3);
    assert.deepEqual(s.quantities(), [5, 5, 11]);
    const writes = s.f.writes.length;
    await refresh();
    s.setTallyOutage(null);
    await refresh();
    assert.equal(s.f.writes.length, writes);
    assert.deepEqual(s.quantities(), [5, 5, 11]);
  });
}

test('a reported package change holds a shared sale until its conversion is verified', async (t) => {
  const s = await twoMappedItems(t, { packSource: 'packages' });
  const start = (await s.coverage()).from;
  recordMappedSale(s);
  const writesBefore = s.f.writes.length;
  s.remote.packageCount = 3;
  await s.f.service.refresh(s.account.id);
  s.setPhysical(10);
  s.otherStock.physical = 9;
  const state = await s.service.refresh();
  assert.equal((await s.coverage()).current, true);
  assert.equal((await s.coverage()).from, start);
  const sibling = state.listings.find((row) => row.id === s.siblingId)!;
  assert.match(sibling.automationStatus!, /SAME-SKU, pickup warehouse-a changed from 2 to 3/);
  assert.match(sibling.automationStatus!, /Review Set of/);
  assert.deepEqual(s.quantities(), [4, 8, 9]);
  assert.deepEqual(
    s.f.writes.slice(writesBefore).map((write) => write.quantity),
    [9],
  );

  const confirmPack = (size: number) => {
    const listing = s.service.snapshot().listings.find((row) => row.id === s.listing.id)!;
    s.service.mapping({
      listingId: listing.id,
      listingVersion: listing.version,
      itemId: s.item.id,
      confirmPackEvidence: true,
      packSource: 'packages',
      packSize: size,
      sourceScope: 'company',
      tyreFloor: false,
    });
  };
  s.remote.packageCount = 2;
  await s.f.service.refresh(s.account.id);
  confirmPack(2);
  assert.equal((await s.coverage()).current, true);
  await s.service.refresh();
  assert.deepEqual(s.quantities(), [4, 8, 9]);
  s.remote.packageCount = 3;
  await s.f.service.refresh(s.account.id);
  confirmPack(3);
  const changed = await s.coverage();
  assert.equal(changed.from, start);
  assert.equal(changed.current, false);
  assert.ok(changed.setupReview);
});

test('a pickup lost during the last check before publishing holds the shared item on subsequent writes', async (t) => {
  const s = await twoMappedItems(t);
  const writesBefore = s.f.writes.length;
  const start = (await s.coverage()).from;
  recordMappedSale(s);
  s.setPhysical(10);
  s.otherStock.physical = 6;
  s.remote.locations.shift();
  // The stock worker learns about this omission from a single-listing read, before catalogue import.
  await s.service.refresh();
  assert.deepEqual(s.quantities().slice(1), [8, 6]);
  const readback = s.f.store
    .readMarketplace()
    .listings.find((listing) => listing.id === s.remote.id)!;
  assert.equal(
    readback.locations.some((pickup) => pickup.id === s.listing.location),
    false,
  );
  const retried = await s.service.refresh();
  const sibling = retried.listings.find((row) => row.id === s.siblingId)!;
  assert.match(sibling.automationStatus!, /SAME-SKU/);
  assert.match(sibling.automationStatus!, /warehouse-a/);
  assert.deepEqual(s.quantities().slice(1), [8, 6]);
  assert.deepEqual(
    s.f.writes.slice(writesBefore).map((write) => write.quantity),
    [6],
  );
  assert.equal((await s.coverage()).from, start);
});

for (const change of ['missing pickup', 'changed package count'] as const) {
  test(`a write to another pickup checks a ${change} for a shared sale before sending stock`, async (t) => {
    const s = await twoMappedItems(t, {
      packSource: change === 'changed package count' ? 'packages' : 'manual',
    });
    await s.service.pause(s.item.companyId, [s.listing.id], true);
    recordMappedSale(s);
    const warehouseB = s.remote.locations.find((pickup) => pickup.id === 'warehouse-b')!;
    assert.equal(warehouseB.quantity, 8);
    s.setPhysical(12);
    s.otherStock.physical = 6;
    if (change === 'missing pickup') s.remote.locations.shift();
    else s.remote.packageCount = 3;
    // The catalogue still reports the old facts. Only B's final detail read sees A's change.
    for (let pass = 0; pass < 2; pass++) {
      const state = await s.service.refresh();
      assert.equal(warehouseB.quantity, 8);
      assert.equal(s.quantities()[2], 6);
      const sibling = state.listings.find(
        (row) => row.sku === s.remote.sku && row.location === 'warehouse-b',
      )!;
      assert.match(sibling.automationStatus!, /SAME-SKU.*warehouse-a/);
    }
    assert.equal((await s.coverage()).current, true);
  });
}

test('a write to another pickup can continue when no sale relies on the missing pickup', async (t) => {
  const s = await twoMappedItems(t);
  await s.service.pause(s.item.companyId, [s.listing.id], true);
  const warehouseB = s.remote.locations.find((pickup) => pickup.id === 'warehouse-b')!;
  s.remote.locations.shift();
  s.setPhysical(12);
  await s.service.refresh();
  assert.equal(warehouseB.quantity, 12);
});

for (const missing of ['pickup', 'listing'] as const) {
  test(`a missing mapped ${missing} holds only the stock shared with its unbilled order`, async (t) => {
    const s = await twoMappedItems(t);
    const start = (await s.coverage()).from;
    const pickup = s.remote.locations[0];
    if (missing === 'pickup') s.remote.locations.shift();
    else s.catalogue.splice(s.catalogue.indexOf(s.remote), 1);
    await s.f.service.refresh(s.account.id);
    recordMappedSale(s);
    s.setPhysical(10);
    s.otherStock.physical = 9;
    const writesBefore = s.f.writes.length;
    const publish = t.mock.method(s.f.service, 'publishInventory');
    const state = await s.service.refresh();
    const status = await s.coverage();
    assert.equal(status.current, true, status.issue);
    assert.equal(status.from, start);
    const sibling = state.listings.find((row) => row.id === s.siblingId)!;
    assert.match(sibling.automationStatus!, /SAME-SKU/);
    assert.match(sibling.automationStatus!, /warehouse-a/);
    assert.ok(sibling.syncPendingItemVersion != null);
    assert.equal(
      publish.mock.calls.some((call) => call.arguments[0].listingId === sibling.id),
      false,
      'the company scan already blocked this shared stock for the current pass',
    );
    assert.deepEqual(s.quantities().slice(1), [8, 9]);
    assert.deepEqual(
      s.f.writes.slice(writesBefore).map((write) => write.quantity),
      [9],
    );

    if (missing === 'pickup') s.remote.locations.unshift(pickup);
    else s.catalogue.push(s.remote);
    await s.f.service.refresh(s.account.id);
    await s.service.refresh();
    assert.deepEqual(s.quantities(), [9, 9, 9]);
    assert.equal((await s.coverage()).from, start);
  });
}

// Independent workers may use the same interval. Fire only the timers already due.
function marketplaceClock() {
  const pending = new Map<() => void, number>();
  return {
    now: Date.now,
    schedule(run: () => void, delay: number) {
      pending.set(run, delay);
      return () => pending.delete(run);
    },
    tick(delay: number) {
      const due = [...pending].filter(([, ms]) => ms === delay);
      assert.ok(due.length, 'expected a pending timer at ' + delay);
      for (const [run] of due) {
        pending.delete(run);
        run();
      }
      return due.length;
    },
  };
}

async function offlineSale(t: TestContext) {
  const s = await mappedInventory(t, 'manual', {
    physical: 5,
    packSize: 2,
    tyreFloor: false,
    coverage: false,
  });
  const catalogue = s.f.remote.get('seller-a')!;
  for (let i = 1; i < 6; i++)
    catalogue.push({ ...structuredClone(s.remote), id: 'pair-' + i, sku: 'PAIR-' + i });
  await s.f.service.refresh(s.account.id);
  for (const listing of s.service.snapshot().listings) {
    if (listing.location !== s.listing.location || listing.itemId) continue;
    s.service.mapping({
      itemId: s.item.id,
      listingId: listing.id,
      listingVersion: listing.version,
      confirmPackEvidence: true,
      packSize: 2,
      packSource: 'manual',
      sourceScope: 'company',
      tyreFloor: false,
    });
  }
  await s.enableCoverage();
  const clock = marketplaceClock();
  const running = s.inventory(clock);
  running.automation(s.item.companyId, true);
  await running.refresh();
  assert.deepEqual(
    catalogue.map((row) => row.locations[0].quantity),
    Array(6).fill(2),
  );
  s.setTallyOutage('all');
  recordMappedSale(s);
  await running.refresh();
  assert.deepEqual(
    catalogue.map((row) => row.locations[0].quantity),
    Array(6).fill(1),
  );
  const groups: string[][] = [];
  s.f.client.getStockListings = async (token, rows) => {
    assert.equal(token, 'seller-a');
    groups.push(rows.map((row) => row.sku));
    return rows.map((row) => ({
      ...structuredClone(catalogue.find((entry) => entry.id === row.id)!),
      accountId: row.accountId,
      version: row.version,
      observedAt: new Date().toISOString(),
    }));
  };
  s.f.transportCalls.length = 0;
  s.f.writes.length = 0;
  return { ...s, catalogue, running, groups, clock };
}

test('failed Tally polls defer only verified sale retries while order checks and recovery continue', async (t) => {
  const s = await offlineSale(t);
  const { running } = s;
  const listing = () => running.snapshot().listings.find((row) => row.id === s.listing.id)!;
  const tallyTick = async () => {
    s.clock.tick(s.f.store.read().settings.tallySeconds * 1000);
    await running.idle();
  };
  running.start();
  try {
    await running.idle();
    const pending = listing().orderSyncPending;
    assert.ok(pending);
    const checks = t.mock.method(s.f.service, 'publishInventory');
    await tallyTick();
    await tallyTick();
    assert.equal(checks.mock.callCount(), 0);
    assert.equal(listing().orderSyncPending, pending);
    await running.refresh();
    assert.equal(checks.mock.callCount(), 6);
    assert.equal(s.groups.length, 1);
    assert.equal(s.groups[0].length, 6);
    assert.equal(s.f.transportCalls.filter((call) => call === 'getListing').length, 0);
    assert.equal(s.f.writes.length, 0);
    s.orders.push({ ...s.orders[0], orderId: 'second', orderItemId: 'second-line' });
    s.clock.tick(s.f.store.read().settings.marketplaceSeconds * 1000);
    await running.idle();
    assert.deepEqual(
      s.f.writes.map((write) => write.quantity),
      Array(6).fill(0),
    );
    assert.ok(listing().orderSyncPending);
    assert.notEqual(listing().orderSyncPending, pending);
    s.setTallyOutage(null);
    await tallyTick();
    assert.equal(listing().orderSyncPending ?? null, null);
    assert.equal(s.f.writes.length, 6);
  } finally {
    running.stop();
    await running.idle();
  }
});

test('a sale saved by Order matching breaks an offline retry out of its wait on the same Tally tick', async (t) => {
  const s = await offlineSale(t);
  s.running.start();
  try {
    await s.running.idle();
    // Only the independent Order matching check found this new sale.
    s.f.store.saveBillingOrderObservations(s.item.companyId, s.account.id, [
      {
        group: 'standard',
        order: {
          ...s.orders[0],
          orderId: 'sale-2',
          orderItemId: 'sale-line-2',
          orderDate: new Date().toISOString(),
          marketplaceStatus: 'APPROVED',
        },
      },
    ]);
    s.clock.tick(s.f.store.read().settings.tallySeconds * 1000);
    await s.running.idle();
    assert.equal(
      s.running.snapshot().inventoryReservations?.[s.item.companyId].items[s.item.id].units,
      4,
    );
    assert.deepEqual(
      s.f.writes.map((row) => row.quantity),
      Array(6).fill(0),
    );
    assert.equal(s.groups.length, 0);
  } finally {
    s.running.stop();
    await s.running.idle();
  }
});

test('a full update using saved Tally stock is checked again on recovery without refilling a sale', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 5, packSize: 2, tyreFloor: false });
  const clock = marketplaceClock();
  const running = s.inventory(clock);
  await running.refresh(); // Establish a verified zero reservation before losing Tally.
  running.automation(s.item.companyId, true);
  s.setTallyOutage('all');
  await running.refresh();
  const marker = () =>
    running.snapshot().listings.find((row) => row.id === s.listing.id)?.fallbackSyncQuantity;
  assert.equal(marker(), 2);
  const checks = t.mock.method(s.f.service, 'publishInventory');
  running.start();
  try {
    await running.idle();
    const interval = s.f.store.read().settings.tallySeconds * 1000;
    clock.tick(interval);
    await running.idle();
    assert.equal(checks.mock.callCount(), 0);
    assert.equal(marker(), 2);
    s.remote.locations[0].quantity = 1;
    s.setTallyOutage(null);
    clock.tick(interval);
    await running.idle();
    assert.equal(checks.mock.callCount(), 1);
    assert.equal(marker(), undefined);
    assert.equal(s.remote.locations[0].quantity, 1);
    assert.deepEqual(
      s.f.writes.map((row) => row.quantity),
      [2],
    );
  } finally {
    running.stop();
    await running.idle();
  }
});

test('a failed Tally tick leaves the entire equivalent queue to the active order check after restart', async (t) => {
  const s = await offlineSale(t);
  const running = s.inventory(s.clock);
  const entered = deferred();
  const release = deferred();
  const get = s.f.client.getStockListings!;
  s.f.client.getStockListings = async (...args) => {
    entered.resolve();
    await release.promise;
    return get(...args);
  };
  running.start();
  const checks = t.mock.method(s.f.service, 'publishInventory');
  try {
    await running.idle();
    const refresh = running.refresh();
    await entered.promise;
    s.clock.tick(s.f.store.read().settings.tallySeconds * 1000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    release.resolve();
    await refresh;
    await running.idle();
    assert.equal(checks.mock.callCount(), 6);
    assert.equal(s.groups.length, 1);
    assert.equal(s.f.writes.length, 0);
  } finally {
    release.resolve();
    running.stop();
    await running.idle();
  }
});

test('a failed Tally poll checks expired reservations and still lowers externally raised stock', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const s = await offlineSale(t);
  s.running.start();
  try {
    await s.running.idle();
    s.catalogue[0].locations[0].quantity = 4;
    const settings = s.f.store.read().settings;
    t.mock.timers.tick(settings.marketplaceSeconds * 1000 + 1);
    s.clock.tick(settings.tallySeconds * 1000);
    await s.running.idle();
    assert.deepEqual(
      s.f.writes.map((write) => write.quantity),
      [1],
    );
    assert.equal(s.groups.length, 1);
  } finally {
    s.running.stop();
    await s.running.idle();
  }
});

test('grouped stock reads never authorize a write or refill a lower quantity', async (t) => {
  const s = await offlineSale(t);
  s.catalogue[1].locations[0].quantity = 3;
  s.catalogue[2].locations[0].quantity = 0;
  s.catalogue[3].locations[0].quantity = 3;
  const single = s.f.client.getListing.bind(s.f.client);
  const reads = t.mock.method(
    s.f.client,
    'getListing',
    async (...args: Parameters<typeof single>) => {
      if (args[1].id === s.catalogue[3].id) s.catalogue[3].locations[0].quantity = 0;
      return single(...args);
    },
  );
  await s.running.refresh();
  assert.equal(s.groups.length, 1);
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [1],
  );
  assert.deepEqual(
    s.catalogue.map((row) => row.locations[0].quantity),
    [1, 1, 0, 0, 1, 1],
  );
  assert.equal(reads.mock.callCount(), 4, 'three changed listings and one write confirmation');
  assert.deepEqual(s.f.transportCalls.slice(0, 3), ['getListing', 'updateStock', 'getListing']);
});

test('a failed group check falls back to single stock reads and retries the group next time', async (t) => {
  const s = await offlineSale(t);
  const batch = t.mock.fn(s.f.client.getStockListings!);
  s.f.client.getStockListings = batch;
  batch.mock.mockImplementationOnce(async () => {
    throw new Error('incomplete details');
  });
  await s.running.refresh();
  assert.equal(batch.mock.callCount(), 1);
  assert.equal(s.f.transportCalls.filter((call) => call === 'getListing').length, 6);
  await s.running.refresh();
  assert.equal(batch.mock.callCount(), 2);
  assert.equal(s.f.transportCalls.filter((call) => call === 'getListing').length, 6);
  assert.equal(s.f.writes.length, 0);
});

async function trackedStock(t: TestContext) {
  const sales: FlipkartBillingOrder[] = [];
  const stockSales: FlipkartBillingOrder[] = [];
  const release = deferred();
  let waiting = false;
  // Release the worker before the fixture closes its database.
  t.after(async () => {
    release.resolve();
    running.stop();
    await running.idle();
  });
  const s = await mappedInventory(t, 'manual', {
    physical: 5,
    tyreFloor: false,
    orderReader: {
      readOrders: async () => [],
      async readStockOrders() {
        if (waiting) await release.promise;
        return structuredClone(stockSales);
      },
      readFulfilmentOrders: async (_token, _from, _to, group) =>
        group === 'standard' ? structuredClone(sales) : [],
    },
  });
  const companyId = s.item.companyId;
  const scope = { companyId, accountId: s.account.id };
  const page = () =>
    s.f.service.billingCommand('/api/billing/tracked-page', scope) as Promise<TrackedBillPage>;
  s.service.automation(companyId, true);
  const clock = marketplaceClock();
  const interval = s.f.store.read().settings.marketplaceSeconds * 1000;
  const running = s.inventory(clock);
  return {
    s,
    scope,
    page,
    running,
    interval,
    release,
    waitForMatching() {
      waiting = true;
    },
    addSale(alsoInStockSearch = false) {
      recordMappedSale(s);
      const order = {
        ...s.orders.at(-1)!,
        orderItemId: 'sale-' + (sales.length + 1),
        orderId: 'order-' + (sales.length + 1),
        marketplaceStatus: 'APPROVED',
      };
      sales.push(order);
      if (alsoInStockSearch) stockSales.push(order);
    },
    async tick() {
      const count = clock.tick(interval);
      await new Promise<void>((resolve) => setImmediate(resolve));
      return count;
    },
  };
}

test('Order matching saves successive checks while an automatic stock write is still waiting', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { s, running, release, page, tick, interval, addSale } = await trackedStock(t);
  const original = s.f.client.updateStock.bind(s.f.client);
  const writes = t.mock.method(
    s.f.client,
    'updateStock',
    async (...args: Parameters<typeof original>) => {
      await release.promise;
      return original(...args);
    },
  );
  running.start();
  await running.idle();
  await tick();
  assert.equal(writes.mock.callCount(), 1);
  assert.equal((await page()).hasSnapshot, true);
  addSale();
  t.mock.timers.tick(interval);
  assert.equal(await tick(), 1, 'only the matching timer is due during publication');
  const saved = await page();
  assert.equal(saved.stageCounts?.accept, 1);
  assert.equal(saved.orders[0].orderItemId, 'sale-1');
  assert.equal(writes.mock.callCount(), 1, 'no duplicate publication');
  assert.equal(s.f.writes.length, 0, 'the first write is still pending');
  release.resolve();
  await running.idle();
});

test('a manual Inventory refresh waiting for zero stock does not delay Order matching', async (t) => {
  const { s, scope, running, tick, release, page, addSale } = await trackedStock(t);
  running.start();
  await running.idle();
  s.setPhysical(0);
  const original = s.f.client.updateStock.bind(s.f.client);
  const writes = t.mock.method(
    s.f.client,
    'updateStock',
    async (...args: Parameters<typeof original>) => {
      await release.promise;
      return original(...args);
    },
  );
  await running.refreshInventory(scope.companyId, scope.accountId, { background: true });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(writes.mock.calls[0].arguments[3], 0);
  addSale();
  await tick();
  assert.equal((await page()).stageCounts?.accept, 1);
  assert.equal(s.f.writes.length, 0);
  release.resolve();
  await running.idle();
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [0],
  );
});

test('a sale saved by Order matching during a stock scan is reserved before publishing', async (t) => {
  const { s, running, release, page, tick, scope, addSale, waitForMatching } =
    await trackedStock(t);
  await s.service.refresh(scope.companyId);
  assert.equal(s.remote.locations[0].quantity, 2);
  s.setTallyOutage('all');
  running.start();
  await running.idle();
  addSale();
  waitForMatching();
  await tick();
  assert.equal((await page()).stageCounts?.accept, 1);
  release.resolve();
  await running.idle();
  assert.equal(
    running.snapshot().inventoryReservations?.[scope.companyId].items[s.item.id].units,
    2,
  );
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [2, 1],
  );
});

for (const trigger of ['stock change', 'earlier sale'] as const) {
  test(`a sale during the final listing read replaces the target before dispatch (${trigger})`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { s, running, release, page, tick, scope, addSale } = await trackedStock(t);
    if (trigger === 'earlier sale') {
      await s.service.refresh(scope.companyId);
      addSale(true);
    }
    const original = s.f.client.getListing.bind(s.f.client);
    const reads = t.mock.method(
      s.f.client,
      'getListing',
      async (...args: Parameters<typeof original>) => {
        await release.promise;
        return original(...args);
      },
    );
    running.start();
    await running.idle();
    await tick();
    assert.equal(reads.mock.callCount(), 1);
    const before = s.f.writes.length;
    t.mock.timers.tick(1000);
    addSale();
    await s.f.service.billingCommand('/api/billing/tracked-refresh', scope);
    assert.equal((await page()).stageCounts?.accept, trigger === 'earlier sale' ? 2 : 1);
    release.resolve();
    await running.idle();
    assert.deepEqual(
      s.f.writes.slice(before).map((write) => write.quantity),
      [trigger === 'earlier sale' ? 0 : 1],
    );
  });
}

test('the order timer checks billing-only sellers with sync off, shares competing reads and serves saved pages during refresh', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const groups: string[] = [];
  let ledgerReads = 0;
  let unavailable = false;
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const pause = new Promise<void>((resolve) => {
    release = resolve;
  });
  const s = await mappedInventory(t, 'manual', {
    coverage: false,
    onLedgerRead: () => {
      ledgerReads++;
    },
    orderReader: {
      readOrders: async () => [],
      async readFulfilmentOrders(token, _from, _to, group) {
        groups.push(token + ':' + group);
        entered();
        await pause;
        if (unavailable && token === 'seller-a' && group === 'smart') throw new Error('offline');
        return [];
      },
    },
  });
  const second = await s.f.add('seller-b');
  const companyId = s.item.companyId;
  s.f.store.updateBilling((data) => {
    for (const account of [s.account, second])
      data.rules.push({
        companyId,
        accountId: account.id,
        ledgerId: 'shared',
        ledgerName: 'Sales',
        field: 'reference',
        reference: 'orderItemId',
      });
  });
  const first = { companyId, accountId: s.f.store.readBilling().rules[0].accountId };
  const priorDay = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  s.f.store.saveBillingTrackingStart(companyId, priorDay + 'T18:30:00.000Z');
  assert.equal(s.f.store.readStockCoverage(companyId), null);
  assert.equal(s.f.store.read().companies.find((c) => c.id === companyId)?.automation, false);
  const timers = marketplaceClock();
  const orderDelay = s.f.store.read().settings.marketplaceSeconds * 1000;
  const inventory = s.inventory(timers);
  const page = (accountId: string) =>
    s.f.service.billingCommand('/api/billing/tracked-page', {
      companyId,
      accountId,
    }) as Promise<TrackedBillPage>;
  inventory.start();
  try {
    await inventory.idle();
    const tick = () => timers.tick(orderDelay);
    assert.equal(tick(), 2);
    await started;
    const foreground = s.f.service.billingCommand('/api/billing/tracked-refresh', first);
    assert.equal((await page(first.accountId)).hasSnapshot, false);
    assert.ok(await s.f.service.billingCommand('/api/billing/workspace', first));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(tick(), 1, 'reservation polling continues during a slow billing read');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(tick(), 1);
    assert.equal(groups.length, 1, 'the timer leaves the in-flight billing sweep in charge');
    release();
    await foreground;
    await inventory.idle();
    for (const account of [s.account, second]) {
      const saved = await page(account.id);
      assert.equal(saved.hasSnapshot, true);
      assert.equal(saved.check?.complete, true);
    }
    assert.equal(groups.length, 10);
    assert.equal(new Set(groups).size, 10);
    assert.equal(ledgerReads, 1, 'both sellers reconcile against the same fresh Tally ledger');
    const savedCheck = (await page(first.accountId)).check;
    t.mock.timers.tick(orderDelay - 1);
    tick();
    await inventory.idle();
    assert.equal(groups.length, 10, 'a recent complete check covers this scheduled poll');
    assert.deepEqual((await page(first.accountId)).check, savedCheck);
    t.mock.timers.tick(1);
    tick();
    await inventory.idle();
    assert.equal(
      groups.length,
      20,
      'the next tick reads all five programmes again for both sellers',
    );
    unavailable = true;
    t.mock.timers.tick(orderDelay);
    tick();
    await inventory.idle();
    const partial = await page(first.accountId);
    assert.equal(partial.check?.complete, false);
    unavailable = false;
    await s.f.service.billingCommand('/api/billing/tracked-refresh', {
      ...first,
      checkId: partial.check!.id,
      retryGroup: 'smart',
    });
    assert.equal((await page(first.accountId)).check?.complete, true);
    assert.equal(groups.length, 31, 'retry reads just the failed seller programme');
    tick();
    await inventory.idle();
    assert.equal(
      groups.length,
      41,
      'a recently incomplete seller still receives a scheduled check',
    );
    await s.f.service.billingCommand('/api/billing/tracked-refresh', first);
    assert.equal(groups.length, 51, 'a standalone manual refresh always reads the sources');
    s.f.store.updateBilling((data) => {
      data.rules.find((rule) => rule.accountId === first.accountId)!.field = 'narration';
    });
    tick();
    await inventory.idle();
    assert.equal(
      groups.length,
      61,
      'changed bill matching makes the company setup due immediately',
    );
    assert.equal((await page(first.accountId)).check?.complete, true);
    assert.equal(s.f.writes.length, 0);
  } finally {
    release();
    inventory.stop();
    await inventory.idle();
  }
});

test('opening Inventory shares one background verification and keeps the previous reading through failure and restart', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 4, packSize: 4, tyreFloor: false });
  const { companyId, id } = s.item;
  await s.service.inventoryReservations(s.item.companyId);
  const prior = await s.service.calculateAvailable(companyId, [s.listing.id]);
  const saved = prior.inventoryReservations?.[companyId].items[id];
  assert.ok(saved);
  assert.equal(saved.units, 0);
  let started!: () => void;
  let resume!: () => void;
  const checking = new Promise<void>((resolve) => (started = resolve));
  const continueCheck = new Promise<void>((resolve) => (resume = resolve));
  s.onNextOrders(async () => {
    started();
    await continueCheck;
  });
  const scans = t.mock.method(s.f.service, 'inventoryReservations');
  const first = s.service.openInventoryReservations(companyId);
  await checking;
  const second = s.service.openInventoryReservations(companyId);
  const pending = s.service.snapshot();
  assert.equal(
    pending.companies.find((company) => company.id === companyId)?.checkingReservations,
    true,
  );
  assert.deepEqual(pending.inventoryReservations?.[companyId].items[id], saved);
  resume();
  await Promise.all([first, second]);
  await s.service.openInventoryReservations(companyId);
  assert.equal(scans.mock.callCount(), 1);
  const verified = s.service.snapshot().inventoryReservations?.[companyId].items[id];
  assert.ok(verified);

  const restarted = s.inventory();
  assert.ok(
    restarted.snapshot().companies.find((company) => company.id === companyId)
      ?.reservationCheckOnOpen,
  );
  s.setOrdersOffline(true);
  await restarted.openInventoryReservations(companyId);
  const failed = restarted.snapshot().inventoryReservations?.[companyId];
  assert.equal(failed?.items[id].units, verified.units);
  assert.equal(failed?.items[id].sources?.sellers[0].checkedAt, verified.checkedAt);
  assert.ok(failed?.items[id].sources?.sellers[0].issue);
  assert.equal(scans.mock.callCount(), 2);
});

test('a reopened live database shows its saved balance if the first Tally read fails', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 4, packSize: 4, tyreFloor: false });
  const { companyId, id } = s.item;
  await s.service.inventoryReservations(s.item.companyId);
  const prior = await s.service.calculateAvailable(companyId, [s.listing.id]);
  const saved = prior.inventoryReservations?.[companyId].items[id];
  assert.ok(saved);
  const reopened = new Store(s.f.file, 'live');
  try {
    const inventory = new InventoryService(reopened, {
      marketplaces: s.f.service,
      createTallyReader: () => ({
        async listCompanies() {
          throw new Error('Offline fixture');
        },
        async readStock() {
          return [];
        },
      }),
    });
    assert.deepEqual(inventory.snapshot().inventoryReservations?.[companyId].items[id], saved);
    s.setTallyOutage('stock');
    await inventory.openInventoryReservations(companyId);
    const after = inventory.snapshot().inventoryReservations?.[companyId];
    assert.equal(after?.items[id].physical, saved.physical);
    assert.equal(after?.items[id].sources?.tallyAt, prior.items[0].observedAt);
    assert.match(after?.items[id].sources?.tallyIssue ?? '', /Tally/i);
  } finally {
    reopened.close();
  }
  s.setTallyOutage(null);
  const recovery = await s.service.refreshInventory(companyId);
  assert.equal(recovery.refresh.partial, false, recovery.refresh.message);
  assert.equal(recovery.inventoryReservations?.[companyId].error, undefined);
});

test('Inventory refresh shares concurrent reads and verifies eligible stock after the catalogue import', async (t) => {
  const s = await mappedInventory(t);
  const { companyId } = s.item;
  s.service.automation(companyId, true);
  s.setPhysical(18);
  s.f.transportCalls.length = 0;
  const checkOrders = t.mock.method(s.f.service, 'checkStockOrders');
  const [first, concurrent] = await Promise.all([
    s.service.refreshInventory(companyId, s.account.id),
    s.service.refreshInventory(companyId),
  ]);
  assert.equal(concurrent.refresh.partial, false, concurrent.refresh.message);
  assert.equal(first.refresh.partial, false, first.refresh.message);
  assert.match(first.refresh.message, /Checked marketplace orders/);
  assert.match(first.refresh.message, /1 stock update confirmed/);
  assert.equal(checkOrders.mock.callCount(), 2);
  assert.equal(s.f.transportCalls[0], 'listListings');
  assert.equal(s.f.transportCalls.filter((call) => call === 'listListings').length, 1);
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [9],
  );

  s.remote.locations[0].quantity = 3;
  const repeated = await s.service.refreshInventory(companyId);
  assert.equal(repeated.listings.find((row) => row.id === s.listing.id)?.observed, 3);
  assert.match(repeated.refresh.message, /No eligible stock updates/);
  assert.equal(checkOrders.mock.callCount(), 3);
  assert.equal(s.f.writes.length, 1);
});

test('Inventory refresh imports mapped, billing and selected sellers while Connections only discovers Tally', async (t) => {
  const s = await mappedInventory(t, 'manual', { coverage: false });
  const selected = await s.f.add('selected-seller');
  const billing = await s.f.add('billing-seller');
  await s.f.add('unrelated-seller');
  const { companyId } = s.item;
  s.f.store.updateBilling((data) =>
    data.rules.push({
      companyId,
      accountId: billing.id,
      ledgerId: 'ledger-b',
      ledgerName: 'Billing',
      field: 'manual',
      reference: 'orderItemId',
    }),
  );
  const app = createApp(s.service, s.f.folder, undefined, undefined, s.f.service);
  const address = await listen(app);
  t.after(() => close(app));
  const post = (path: string, body: Record<string, unknown>) =>
    fetch(address + '/api/' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Stockbridge-Request': '1' },
      body: JSON.stringify(body),
    });
  s.f.transportCalls.length = 0;
  s.setPhysical(37);
  const discovery = await post('refresh', { discoveryOnly: true });
  assert.equal(discovery.status, 200);
  assert.equal((await discovery.json()).items[0].physical, s.item.physical);
  assert.equal((await post('inventory/refresh', { companyId, accountId: 'missing' })).status, 400);
  assert.deepEqual(s.f.transportCalls, []);
  const reply = await post('inventory/refresh', { companyId, accountId: selected.id });
  assert.equal(reply.status, 200);
  const { refresh } = (await reply.json()) as InventoryRefreshResult;
  assert.equal(refresh.partial, false, refresh.message);
  for (const name of ['seller-a', selected.name, billing.name])
    assert.ok(refresh.message.includes(name));
  assert.doesNotMatch(refresh.message, /unrelated-seller/);
  assert.match(refresh.message, /Order tracking for stock is off/);
  assert.deepEqual(s.f.transportCalls, ['listListings', 'listListings', 'listListings']);
});

test('Inventory refresh distinguishes unknown unmapped Tally stock from a failed seller order check', async (t) => {
  const spare = {
    externalId: 'spare',
    name: 'Spare',
    unit: 'pieces',
    physical: null as number | null,
  };
  const s = await mappedInventory(t, 'manual', { additionalStock: [spare] });
  const { companyId } = s.item;
  const partial = await s.service.refreshInventory(companyId);
  const id = partial.items.find((row) => row.externalId === spare.externalId)!.id;
  assert.equal(partial.refresh.partial, true);
  assert.match(partial.refresh.message, /Checked marketplace orders/);
  assert.match(partial.refresh.message, /1 unmapped Tally item has unknown stock/);
  assert.doesNotMatch(partial.refresh.message, /order check incomplete/);
  const check = partial.inventoryReservations![companyId];
  assert.equal(check.latestWholeCheckFailed, true);
  assert.equal(check.lastSuccessfulAt, undefined);
  assert.deepEqual(check.summary, { verified: 1, saved: 0, mappedIssues: 0, unmappedUnknown: 1 });
  assert.ok(check.items[s.item.id]);
  assert.equal(check.items[id], undefined);
  assert.match(check.issues[id], /Tally stock item/);

  spare.physical = 4;
  const complete = await s.service.refreshInventory(companyId);
  assert.equal(complete.refresh.partial, false, complete.refresh.message);
  const verified = complete.inventoryReservations![companyId];
  assert.ok(verified.lastSuccessfulAt);
  assert.equal(verified.items[id].physical, 4);
  spare.physical = null;
  const retry = await s.service.refreshInventory(companyId);
  assert.equal(retry.refresh.partial, true);
  const saved = retry.inventoryReservations![companyId];
  assert.equal(saved.latestWholeCheckFailed, true);
  assert.equal(saved.lastSuccessfulAt, verified.lastSuccessfulAt);
  assert.deepEqual(saved.items[id], verified.items[id]);
  assert.match(saved.issues[id], /Tally stock item/);

  s.setOrdersOffline(true);
  const offline = await s.service.refreshInventory(companyId);
  assert.equal(offline.refresh.partial, true);
  assert.match(offline.refresh.message, /order check incomplete/);
  assert.doesNotMatch(offline.refresh.message, /Checked marketplace orders/);
  assert.equal(s.f.writes.length, 0);
});

test('an offline Tally PC does not turn successful Flipkart reads into failed order checks', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 14, packSize: 4, tyreFloor: false });
  const { companyId, id } = s.item;
  const refresh = () => s.service.refreshInventory(companyId, s.account.id);
  const before = await refresh();
  const complete = before.inventoryReservations![companyId].lastSuccessfulAt;
  assert.ok(complete);
  s.setTallyOutage('all');
  recordMappedSale(s);
  const result = await refresh();
  const check = result.inventoryReservations![companyId];
  assert.equal(result.refresh.partial, true);
  assert.equal(check.lastSuccessfulAt, complete);
  assert.equal(check.items[id].physical, 14);
  assert.equal(check.items[id].units, 4);
  assert.ok(check.usingSaved?.[id]);
  assert.equal(check.summary?.saved, 1);
  assert.equal(check.summary?.mappedIssues, 0);
  assert.equal(check.ordersCheckedThrough, check.attemptedAt);
  assert.match(result.refresh.message, /Refreshed listings for seller-a/);
  assert.match(result.refresh.message, /Checked marketplace orders/);
  assert.doesNotMatch(
    result.refresh.message,
    /order check incomplete|Could not verify reservations for/,
  );
  assert.equal(s.f.writes.length, 0);
  s.setOrdersOffline(true);
  const missed = await refresh();
  assert.equal(
    missed.inventoryReservations![companyId].ordersCheckedThrough,
    check.ordersCheckedThrough,
  );
  assert.match(missed.refresh.message, /order check incomplete/);
  s.setOrdersOffline(false);
  s.setTallyOutage(null);
  const recovered = await refresh();
  assert.equal(recovered.refresh.partial, false, recovered.refresh.message);
  assert.equal(recovered.inventoryReservations![companyId].items[id].units, 4);
});

test('Refresh inventory can raise eligible stock and then reduce it for a new order with the Tally PC off', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 16, packSize: 2, tyreFloor: false });
  const { companyId, id } = s.item;
  const refresh = () => s.service.refreshInventory(companyId, s.account.id);
  const baseline = await refresh();
  const observed = baseline.items.find((item) => item.id === id)!.observedAt;
  assert.ok(observed);
  assert.equal(s.remote.locations[0].quantity, 5);
  s.service.automation(companyId, true);
  s.setTallyOutage('all');
  const higher = await refresh();
  assert.equal(higher.refresh.partial, true);
  assert.equal(s.remote.locations[0].quantity, 8, higher.refresh.message);
  recordMappedSale(s);
  const lower = await refresh();
  assert.equal(s.remote.locations[0].quantity, 7, lower.refresh.message);
  const reservation = lower.inventoryReservations![companyId].items[id];
  assert.equal(reservation.sources?.tallyAt, observed);
  assert.equal(reservation.units, 2);
  await refresh();
  s.setTallyOutage(null);
  const fresh = await refresh();
  assert.equal(fresh.refresh.partial, false, fresh.refresh.message);
  assert.equal(fresh.inventoryReservations![companyId].items[id].units, 2);
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [8, 7],
  );
});

test('an incomplete Inventory refresh keeps fresh Tally stock, cached listings and guarded updates', async (t) => {
  const s = await mappedInventory(t);
  const { companyId } = s.item;
  s.service.automation(companyId, true);
  s.setPhysical(18);
  s.f.setFailImport(true);
  const failed = await s.service.refreshInventory(companyId);
  assert.equal(failed.refresh.partial, true);
  assert.match(failed.refresh.message, /Could not refresh listings for seller-a/);
  assert.match(failed.refresh.message, /order check incomplete/);
  assert.match(failed.refresh.message, /1 stock update needs attention/);
  assert.equal(failed.items.find((row) => row.id === s.item.id)?.physical, 18);
  assert.equal(failed.listings.find((row) => row.id === s.listing.id)?.observed, 5);
  assert.equal(s.f.writes.length, 0);
  s.f.setFailImport(false);
  s.setOrdersOffline(true);
  const ordersOffline = await s.service.refreshInventory(companyId);
  assert.equal(ordersOffline.refresh.partial, true);
  assert.match(ordersOffline.refresh.message, /Refreshed listings for seller-a/);
  assert.match(ordersOffline.refresh.message, /order check incomplete/);
  assert.equal(s.f.writes.length, 0);
  s.setOrdersOffline(false);
  const retry = await s.service.refreshInventory(companyId);
  assert.equal(retry.refresh.partial, false, retry.refresh.message);
  assert.deepEqual(
    s.f.writes.map((row) => row.quantity),
    [9],
  );
});

test('a direct stock override needs confirmation for its quantity and current keep-back evidence', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 8, packSize: 2, tyreFloor: true });
  const setKeepBack = (units: number) =>
    s.f.store.update((state) => {
      const item = state.items.find((entry) => entry.id === s.item.id)!;
      item.keepBackUnits = units;
      item.version++;
    });
  setKeepBack(2);
  const input = {
    accountId: s.account.id,
    listingId: s.remote.id,
    locationId: s.listing.location,
    version: s.f.listing(s.account.id).version,
  };
  const apply = (
    quantity: number,
    keepBackConfirmation?: { reviewKey: string; quantity: number },
  ) =>
    s.f.service.apply({
      ...input,
      edit: { kind: 'stock', locationId: input.locationId, quantity },
      keepBackConfirmation,
    });
  const first = await s.f.service.reviewKeepBack(input);
  assert.equal(first?.completePacks, 3);
  await assert.rejects(apply(6), /Keep back from marketplaces/);
  await assert.rejects(
    apply(6, { reviewKey: first.reviewKey, quantity: 4 }),
    /Keep back from marketplaces/,
  );
  setKeepBack(4);
  await assert.rejects(
    apply(6, { reviewKey: first.reviewKey, quantity: 6 }),
    /Keep back from marketplaces/,
  );
  assert.equal(s.f.writes.length, 0);
  assert.equal(s.f.store.read().listings.find((row) => row.id === s.listing.id)?.paused, false);
  const fresh = await s.f.service.reviewKeepBack(input);
  assert.equal(fresh?.completePacks, 2);
  const sent = await apply(6, { reviewKey: fresh.reviewKey, quantity: 6 });
  assert.equal(sent.change.state, 'confirmed');
  assert.equal(s.f.writes.length, 1);
});

test('unverified order coverage warns on positive manual overrides and leaves zero available', async (t) => {
  const s = await mappedInventory(t, 'manual', { coverage: false });
  s.f.store.update((state) => {
    state.items[0].keepBackUnits = 1;
  });
  const input = {
    accountId: s.account.id,
    listingId: s.remote.id,
    locationId: s.listing.location,
    version: s.f.listing(s.account.id).version,
  };
  const review = await s.f.service.reviewKeepBack(input);
  assert.equal(review?.completePacks, null);
  await assert.rejects(s.f.stock(s.account.id, 2), /Keep back from marketplaces/);
  assert.equal((await s.f.stock(s.account.id, 0)).change.state, 'confirmed');
});

test('a keep-back with an unknown unit holds stock updates until the seller confirms its quantity once', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 14, packSize: 2, tyreFloor: false });
  const { companyId, id: itemId } = s.item;
  s.f.store.update((state) => {
    const item = state.items.find((row) => row.id === itemId)!;
    item.keepBackUnits = 2;
    item.keepBackPreviousUnit = '';
  });
  s.service.automation(companyId, true);
  const blocked = await s.service.calculateAvailable(companyId, [s.listing.id]);
  assert.equal(blocked.calculation[0].status, 'blocked');
  assert.match(blocked.calculation[0].reason ?? '', /keep back/i);
  await s.service.refresh();
  await assert.rejects(s.f.stock(s.account.id, 6), /keep back/i);
  assert.equal(s.f.writes.length, 0);
  assert.equal(s.remote.locations[0].quantity, 5);

  const currentItem = s.service.snapshot().items.find((row) => row.id === itemId)!;
  const confirmed = s.service.setKeepBack(companyId, itemId, currentItem.version, 2);
  assert.equal(confirmed.items.find((row) => row.id === itemId)?.keepBackPreviousUnit, undefined);
  await s.service.inventoryReservations(s.item.companyId);
  assert.equal(
    (await s.service.calculateAvailable(companyId, [s.listing.id])).calculation[0].status,
    'ready',
  );
  await s.service.refresh();
  await s.service.refresh();
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [6],
  );
});

test('a lost stock edit response can be recovered while its keep-back check is still running', async (t) => {
  const s = await mappedInventory(t);
  s.service.setKeepBack(s.item.companyId, s.item.id, s.item.version, 2);
  const accountId = s.account.id;
  const listingId = s.remote.id;
  const requestId = '94dab8aa-53ea-4b22-9d1d-540da6f2f51d';
  const input = {
    accountId,
    listingId,
    requestId,
    version: s.f.listing(accountId).version,
    edit: { kind: 'stock', locationId: s.listing.location, quantity: 1 },
  };
  let lookup: ReturnType<MarketplaceService['savedResult']> | undefined;
  s.onNextOrders(async () => {
    lookup = s.f.service.savedResult({ accountId, listingId, changeId: requestId });
    assert.equal(await s.f.service.savedResult({ accountId, listingId, changeId: 'other' }), null);
    await assert.rejects(s.f.service.apply(input), /already in progress/);
    assert.equal(s.f.writes.length, 0);
  });
  const applied = await s.f.service.apply(input);
  assert.ok(lookup);
  const saved = await lookup;
  assert.equal(saved?.change.id, requestId);
  assert.equal(saved?.change.state, 'confirmed');
  assert.deepEqual(saved?.change, applied.change);
  assert.equal(s.f.writes.length, 1);
});

test('an urgent zero takes effect during a positive manual keep-back check', async (t) => {
  const s = await mappedInventory(t);
  s.service.setKeepBack(s.item.companyId, s.item.id, s.item.version, 2);
  s.onNextOrders(async () => {
    assert.equal((await s.f.stock(s.account.id, 0)).change.state, 'confirmed');
  });
  await assert.rejects(s.f.stock(s.account.id, 1), /changed|refresh/i);
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [0],
  );
});

test('the Inventory publisher rechecks a manual keep-back approval after a new order', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 8, packSize: 2, tyreFloor: true });
  const companyId = s.item.companyId;
  s.service.setKeepBack(companyId, s.item.id, s.item.version, 2);
  const edited = s.service.edit(companyId, s.listing.id, 4);
  const draft = edited.proposals.find((row) => row.listingId === s.listing.id)!;
  const intent = {
    companyId,
    listingId: s.listing.id,
    itemVersion: draft.itemVersion,
    listingVersion: draft.listingVersion,
    draft,
  };
  const input = {
    accountId: s.account.id,
    listingId: s.remote.id,
    locationId: s.listing.location,
    version: s.f.listing(s.account.id).version,
  };
  const first = await s.f.service.reviewKeepBack(input);
  assert.equal(first?.completePacks, 3);
  assert.equal((await s.f.service.publishInventory(intent)).status, 'blocked');
  s.orders.push({
    orderItemId: 'new-sale',
    orderId: 'new-order',
    invoiceNumber: null,
    listingId: s.remote.id,
    sku: s.remote.sku,
    locationId: s.listing.location,
    quantity: 1,
    orderDate: new Date().toISOString(),
  });
  const publish = (reviewKey: string) =>
    s.f.service.publishInventory({
      ...intent,
      keepBackConfirmation: { reviewKey, quantity: 4 },
    });
  const stale = await publish(first.reviewKey);
  assert.equal(stale.status, 'blocked');
  assert.match(stale.message, /Keep back from marketplaces/);
  assert.equal(s.f.writes.length, 0);
  assert.equal(
    s.f.store.read().proposals.some((row) => row.listingId === s.listing.id),
    true,
  );
  const current = await s.f.service.reviewKeepBack(input);
  assert.equal(current?.completePacks, 2);
  assert.equal((await publish(current.reviewKey)).status, 'confirmed');
  assert.equal(s.f.writes.length, 1);
  assert.equal(s.f.store.read().listings.find((row) => row.id === s.listing.id)?.paused, true);
});

test('Inventory and Marketplaces report the same automatic stock state as setup and pending work change', async (t) => {
  const s = await mappedInventory(t, 'manual', { coverage: false });
  const status = () => {
    const inventory = s.service.snapshot().listings.find((row) => row.id === s.listing.id)!;
    const listing = s.f.service
      .page(new URLSearchParams({ accountId: s.account.id }))
      .listings.find((row) => row.id === s.remote.id)!;
    assert.equal(listing.status, 'ACTIVE');
    assert.equal(
      listing.stockPolicies.find((row) => row.locationId === s.listing.location)?.automationStatus,
      inventory.automationStatus,
    );
    return inventory.automationStatus!;
  };
  assert.equal(status(), 'Company updates off');
  s.service.automation(s.item.companyId, true);
  assert.match(status(), /Order matching, choose Set starting stock/);
  await s.service.pause(s.item.companyId, [s.listing.id], true);
  assert.equal(status(), 'Paused');
  await s.enableCoverage();
  await s.service.pause(s.item.companyId, [s.listing.id], false);
  assert.equal(status(), 'Paused');
  await s.service.publish(s.service.review(s.item.companyId, [s.listing.id]).id);
  await s.service.refresh(s.item.companyId);
  assert.equal(status(), 'Ready for the next Tally change or verified sale');
  const coverage = s.f.store.readStockCoverage(s.item.companyId)!;
  const lastCheck = new Date(Date.parse(coverage.from) - 31 * 86_400_000).toISOString();
  s.f.store.saveStockCoverage({ ...coverage, from: lastCheck, checkedThrough: lastCheck });
  assert.match(status(), /gap in order coverage.*Change tracking date/);
  s.f.store.saveStockCoverage({ ...coverage, signature: 'previous-stock-setup' });
  assert.match(status(), /setup changed.*Review changed setup/);
  s.f.store.saveStockCoverage(coverage);
  s.f.store.updateMarketplace((market) => {
    market.listings.find((entry) => entry.id === s.remote.id)!.locations[0].quantity = null;
  });
  assert.equal(status(), 'Ready for the next Tally change or verified sale');
  s.f.store.updateMarketplace((market) => {
    const previous = market.changes[0];
    previous.state = 'uncertain';
    previous.stockRequestFinality = 'completed';
    previous.message = 'Flipkart accepted the update. Stockbridge will check again automatically.';
  });
  assert.match(status(), /Flipkart accepted the update/);
  s.f.store.updateMarketplace((market) => {
    delete market.changes[0].stockRequestFinality;
  });
  assert.match(status(), /previous update result/);
});

test('company preview holds the mapped order’s four units while its status needs review', async (t) => {
  const { s, dest, sale, mapped } = await mapUnresolvedFourPack(t);
  const { companyId } = s.item;
  assert.equal(mapped.proposals.find((row) => row.listingId === dest.id)?.quantity, 0);
  s.service.automation(companyId, false);
  const previewRow = async () =>
    (await s.service.automationReviews.preview(companyId)).rows.find(
      (row) => row.listingId === dest.id,
    )!;
  const held = await previewRow();
  assert.equal(held.status, 'ready');
  assert.equal(held.proposed, 0);

  s.orders[0] = sale;
  const verified = await previewRow();
  assert.equal(verified.status, 'ready');
  assert.equal(verified.proposed, 0);
  assert.equal(s.f.writes.length, 0);
});

test('company preview estimates saved stock without making a sale receipt or allowing a trial', async (t) => {
  const s = await mappedInventory(t, 'manual', { packSize: 1, physical: 10, tyreFloor: false });
  const { companyId, id } = s.item;
  await s.service.refresh(companyId);
  s.setTallyOutage('all');
  await s.service.refresh(companyId);
  const before = s.f.store.readStockCoverage(companyId);
  const inputs = s.f.store.readReservationInputs(companyId);
  const observations = s.f.store.readInventoryReservations();
  const first = await s.service.automationReviews.preview(companyId);
  const [row] = first.rows;
  assert.deepEqual(
    [row.status, row.observed, row.proposed],
    ['saved', 5, 10],
    row.reason ?? undefined,
  );
  assert.ok(row.oldestSavedAt);
  assert.ok(Date.parse(row.oldestSavedAt) <= Date.parse(first.createdAt));
  await assert.rejects(
    s.service.automationReviews.trial(companyId, first.id, row.listingId),
    /ready listing/,
  );
  const reviewed = await s.service.automationReviews.preview(companyId);
  recordMappedSale(s);
  await assert.rejects(
    s.service.automationReviews.enable(companyId, reviewed.id, () =>
      s.service.automation(companyId, true),
    ),
    /scope or stock changed/,
  );
  const next = await s.service.automationReviews.preview(companyId);
  assert.equal(next.rows[0].proposed, 9);
  const keepBack = await s.service.previewKeepBack(companyId, id);
  assert.deepEqual(
    [keepBack.physical, keepBack.reservedUnits, keepBack.savedInputs],
    [10, 1, true],
  );
  assert.equal(s.f.writes.length, 0);
  assert.deepEqual(s.f.store.readStockCoverage(companyId), before);
  assert.deepEqual(s.f.store.readReservationInputs(companyId), inputs);
  assert.deepEqual(s.f.store.readInventoryReservations(), observations);
  await s.service.automationReviews.enable(companyId, next.id, () =>
    s.service.automation(companyId, true),
  );
  assert.equal(s.service.snapshot().companies.find((c) => c.id === companyId)?.automation, true);
});

test('a saved-input calculation and a newer blocked reservation show different states on both screens', async (t) => {
  const s = await mappedInventory(t);
  const { companyId, id } = s.item;
  await s.service.refresh(companyId);
  s.service.automation(companyId, true);
  s.setOrdersOffline(true);
  await s.f.service.checkStockOrders(companyId, {});
  await s.service.calculateAvailable(companyId, [s.listing.id]);
  const status = () => {
    const snapshot = s.service.snapshot();
    const inventory = snapshot.listings.find((row) => row.id === s.listing.id)!;
    const listing = s.f.service
      .page(new URLSearchParams({ accountId: s.account.id }))
      .listings.find((row) => row.id === s.remote.id)!;
    assert.equal(
      listing.stockPolicies.find((row) => row.locationId === s.listing.location)?.automationStatus,
      inventory.automationStatus,
    );
    return inventory.automationStatus!;
  };
  assert.match(status(), /Last calculation used saved inputs/);
  s.f.store.saveInventoryReservationCheck(
    companyId,
    new Date(Date.now() + 100).toISOString(),
    {},
    { [id]: 'Confirm the item quantity.' },
    { scope: s.f.store.readInventoryReservationScope(companyId)! },
  );
  assert.match(status(), /Last reservation check blocked. Confirm the item quantity/);
  assert.doesNotMatch(status(), /Ready|used saved inputs/);
});

test('company preview and trial use calculated stock, preserve drafts, and require fresh approval for each destination', async (t) => {
  const s = await mappedInventory(t, 'manual', { packSize: 1, physical: 8, tyreFloor: false });
  const companyId = s.item.companyId;
  s.orders.push({
    orderItemId: 'trial-sale',
    orderId: 'trial-order',
    invoiceNumber: null,
    listingId: s.remote.id,
    sku: s.remote.sku,
    locationId: s.listing.location,
    quantity: 2,
    orderDate: new Date().toISOString(),
  });
  s.service.edit(companyId, s.listing.id, 0);
  const previous = s.service.snapshot();
  const journal = s.f.store.readStockCoverage(companyId);
  const review = await s.service.automationReviews.preview(companyId);
  assert.deepEqual(
    review.rows.map((r) => [r.status, r.observed, r.proposed]),
    [['ready', 5, 6]],
  );
  assert.deepEqual(s.service.snapshot(), previous);
  assert.deepEqual(s.f.store.readStockCoverage(companyId), journal);
  assert.equal(s.f.writes.length, 0);
  const trial = () => s.service.automationReviews.trial(companyId, review.id, s.listing.id);
  assert.equal((await trial()).status, 'confirmed');
  assert.equal(s.remote.locations[0].quantity, 6);
  assert.equal(s.remote.locations[1].quantity, 3);
  const after = s.service.snapshot();
  assert.equal(after.companies[0].automation, false);
  assert.deepEqual(
    after.proposals,
    previous.proposals.map((draft) => ({ ...draft, stale: true })),
  );
  const row = after.listings.find((l) => l.id === s.listing.id)!;
  assert.equal(row.policy, 'auto');
  assert.equal(row.paused, false);
  await assert.rejects(trial, /fresh company preview/);
  const matching = await s.service.automationReviews.preview(companyId);
  assert.equal(
    (await s.service.automationReviews.trial(companyId, matching.id, s.listing.id)).status,
    'unchanged',
  );
  assert.deepEqual(
    s.f.writes.map((w) => w.quantity),
    [6],
  );
});

test('hosted migration rechecks a reviewed destination and resumes it once without replaying its old stock', async (t) => {
  const s = await mappedInventory(t);
  const before = s.f.store.read();
  before.companies.find((c) => c.id === s.item.companyId)!.automation = true;
  queryFile(s.f.store.file, (db) => saveCutover(db, before));
  s.f.store.update((state) => {
    for (const l of state.listings) l.paused = true;
  });
  const migration = new CutoverReview();
  const first = await migration.preview(s.service);
  assert.equal(first.rows.find((r) => r.listingId === s.listing.id)?.status, 'ready');
  s.remote.locations[0].quantity = 1;
  await assert.rejects(migration.confirm(s.service, first.id), /changed/);
  assert.equal(s.f.store.read().listings.find((l) => l.id === s.listing.id)?.paused, true);
  const reviewed = await migration.preview(s.service);
  await migration.confirm(s.service, reviewed.id);
  assert.equal(s.f.store.read().companies.find((c) => c.id === s.item.companyId)?.automation, true);
  assert.equal(s.f.store.read().listings.find((l) => l.id === s.listing.id)?.paused, false);
  assert.equal(s.f.writes.length, 0);
  await assert.rejects(migration.confirm(s.service, reviewed.id), /again/);
});

test('a trial refuses changed stock and uncertain updates; company approval includes hidden sellers and waiting rows', async (t) => {
  const s = await mappedInventory(t);
  const companyId = s.item.companyId;
  const preview = () => s.service.automationReviews.preview(companyId);
  const trial = (id: string) => s.service.automationReviews.trial(companyId, id, s.listing.id);
  const enable = (id: string) =>
    s.service.automationReviews.enable(companyId, id, () => s.service.automation(companyId, true));
  const changed = await preview();
  s.remote.locations[0].quantity = 1;
  assert.equal((await trial(changed.id)).status, 'blocked');
  assert.equal(s.f.writes.length, 0);
  const stale = await preview();
  s.remote.locations[0].quantity = 2;
  await assert.rejects(enable(stale.id), /scope or stock changed/);
  assert.equal(s.service.snapshot().companies[0].automation, false);
  const beforeMapping = await preview();
  const seller = await s.f.add('seller-b');
  const other = s.service.snapshot().listings.find((l) => l.accountId === seller.id)!;
  s.service.mapping({
    itemId: s.item.id,
    listingId: other.id,
    listingVersion: other.version,
    confirmPackEvidence: true,
    packSource: 'manual',
    packSize: 1,
    sourceScope: 'company',
    tyreFloor: false,
  });
  await assert.rejects(enable(beforeMapping.id), /mappings or stock evidence changed/);
  await s.service.pause(companyId, [other.id], true);
  const waiting = await preview();
  assert.equal(waiting.rows.length, 2);
  assert.equal(waiting.rows.find((r) => r.listingId === other.id)?.status, 'paused');
  assert.equal(waiting.rows.find((r) => r.listingId === s.listing.id)?.status, 'waiting');
  assert.ok((await enable(waiting.id)).companies[0].automation);
  assert.deepEqual(s.f.writes, []);
  s.service.automation(companyId, false);
  // A pending or uncertain previous request blocks a trial even for a calculated zero.
  s.setPhysical(0);
  await s.service.refresh();
  const zero = await preview();
  s.f.setFailWrite('after');
  assert.equal((await trial(zero.id)).status, 'uncertain');
  s.f.setFailRead(false);
  const blocked = await preview();
  assert.equal(blocked.rows.find((r) => r.listingId === s.listing.id)?.status, 'waiting');
  assert.match(blocked.rows.find((r) => r.listingId === s.listing.id)!.reason!, /previous update/);
  await assert.rejects(trial(blocked.id), /ready listing/);
  assert.equal(s.f.writes.length, 1);
});

test('a trial rechecks its selected destination when another stock item changes after company preview', async (t) => {
  const other = { externalId: 'other', name: 'Another tyre', physical: 0, unit: 'pieces' };
  const s = await mappedInventory(t, 'manual', { coverage: false, additionalStock: [other] });
  const companyId = s.item.companyId;
  const secondItem = s.service.snapshot().items.find((row) => row.externalId === 'other')!;
  const second = s.service.snapshot().listings.find((l) => l.location === 'warehouse-b')!;
  s.service.mapping({
    itemId: secondItem.id,
    listingId: second.id,
    listingVersion: second.version,
    confirmPackEvidence: true,
    packSize: 1,
    packSource: 'manual',
    sourceScope: 'company',
    tyreFloor: false,
  });
  await s.enableCoverage();
  const preview = await s.service.automationReviews.preview(companyId);
  assert.equal(preview.rows.filter((r) => r.status === 'ready').length, 2);
  other.physical = 4;
  await s.service.refresh(companyId);
  const trial = await s.service.automationReviews.trial(companyId, preview.id, s.listing.id);
  assert.equal(trial.status, 'confirmed', trial.message);
  assert.deepEqual(
    s.remote.locations.map((l) => l.quantity),
    [7, 3],
  );
  assert.equal(s.service.snapshot().companies[0].automation, false);
});

test('the automation API requires the reviewed company before enabling and invalidates competing approvals', async (t) => {
  const s = await mappedInventory(t);
  const app = createApp(s.service, s.f.folder, undefined, undefined, s.f.service);
  const address = await listen(app);
  t.after(() => close(app));
  const post = (path: string, fields: Record<string, unknown>) =>
    fetch(address + '/api/automation' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Stockbridge-Request': '1' },
      body: JSON.stringify({ companyId: s.item.companyId, ...fields }),
    });
  assert.equal((await post('', { enabled: true })).status, 409);
  const first = (await (await post('/preview', {})).json()) as { id: string };
  assert.equal(
    (await post('/trial', { previewId: first.id, listingId: 'outside-review' })).status,
    409,
  );
  const a = (await (await post('/preview', {})).json()) as { id: string };
  const b = (await (await post('/preview', {})).json()) as { id: string };
  assert.equal(
    (await post('', { enabled: true, previewId: a.id, companyId: 'another' })).status,
    409,
  );
  assert.equal((await post('', { enabled: true, previewId: a.id })).status, 200);
  assert.equal((await post('', { enabled: false })).status, 200);
  assert.equal((await post('', { enabled: true, previewId: b.id })).status, 409);
  assert.equal(s.service.snapshot().companies[0].automation, false);
  assert.deepEqual(s.f.writes, []);
});

test('reviewed Inventory publication sends only the captured destination, confirms it, and rejects replay or stale proposals', async (t) => {
  const s = await mappedInventory(t);
  const review = s.prepare();
  assert.equal(review.publishingEnabled, true);
  assert.equal(review.rows[0].quantity, 7);
  const sent = await s.service.publish(review.id);
  assert.equal(sent.rows[0].status, 'confirmed');
  assert.deepEqual(
    s.f.listingReadStatusChecks,
    [true, true],
    'the Inventory preflight and stock readback require fresh, validated listing details',
  );
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [7],
  );
  assert.equal(s.remote.locations[1].quantity, 3);
  await assert.rejects(s.service.publish(review.id), /fresh Inventory review/);
  const matched = s.prepare();
  assert.equal(matched.matchedCount, 1);
  assert.deepEqual(matched.rows, []);
  s.remote.locations[0].quantity = 6;
  await s.f.service.refresh(s.account.id);
  const earlier = s.prepare();
  s.setPhysical(1);
  await s.service.refresh();
  assert.equal((await s.service.publish(earlier.id)).rows[0].status, 'blocked');
  assert.equal(s.f.writes.length, 1);
});

test('automatic publication agrees with full reads and rechecks a pause during the listing read', async (t) => {
  async function exercise(fullReads: boolean) {
    const s = await mappedInventory(t, 'manual', {
      physical: 10,
      additionalStock: [{ externalId: 'spare', name: 'Spare', unit: 'pieces', physical: 7 }],
    });
    const store = s.f.store;
    const reads = fullReads
      ? t.mock.method(store, 'readMappedStock', () => store.read())
      : t.mock.method(store, 'readMappedStock');
    const history = store.read().activity;
    s.service.automation(s.item.companyId, true);
    await s.service.refresh();
    assert.equal(s.f.writes.length, 0);
    assert.ok(store.read().activity.some((event) => event.operation === 'inventory-confirmed'));
    assert.ok(reads.mock.callCount() >= 2);
    s.setPhysical(12);
    await s.service.refresh();
    s.setPhysical(14);
    s.f.onNextRead(() => {
      store.update((state) => {
        const row = state.listings.find((entry) => entry.id === s.listing.id)!;
        row.paused = true;
        row.version++;
      });
    });
    await s.service.refresh();
    const saved = store.read();
    const listing = saved.listings.find((row) => row.id === s.listing.id)!;
    assert.equal(listing.paused, true);
    assert.deepEqual(
      s.f.writes.map((write) => write.quantity),
      [6],
    );
    assert.equal(saved.items.find((item) => item.externalId === 'spare')?.physical, 7);
    assert.deepEqual(saved.activity.slice(-history.length), history);
    return {
      calls: s.f.transportCalls,
      writes: s.f.writes,
      pending: listing.syncPendingItemVersion,
      observed: listing.observed,
      events: saved.activity.map((event) => event.operation),
    };
  }
  assert.deepEqual(await exercise(false), await exercise(true));
});

test('automatic Inventory follows Tally and saved mappings across restart; it does not replenish a marketplace-only reduction', async (t) => {
  const s = await mappedInventory(t);
  s.service.automation(s.item.companyId, true);
  await s.service.refresh();
  s.setPhysical(12);
  await s.service.refresh();
  s.remote.locations[0].quantity = 3;
  await s.f.service.refresh(s.account.id);
  await s.service.refresh();
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [7, 6],
  );
  await s.f.restart();
  const restarted = s.inventory();
  s.setPhysical(1);
  await restarted.refresh();
  assert.equal(s.f.writes.length, 2, 'account requires a new complete import');
  await s.f.service.refreshInventoryAccounts();
  await restarted.refresh();
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [7, 6, 0],
  );
  await restarted.pause(s.item.companyId, [s.listing.id], true);
  s.setPhysical(16);
  await restarted.refresh();
  assert.equal(s.f.writes.length, 3);
  await restarted.pause(s.item.companyId, [s.listing.id], false);
  await restarted.refresh();
  assert.equal(s.f.writes.length, 3);
  await restarted.publish(restarted.review(s.item.companyId, [s.listing.id]).id);
  assert.equal(s.f.writes.at(-1)?.quantity, 8);
});

for (const trigger of ['unrelated sale', 'expiry', 'related sale'] as const) {
  test(`Publish rechecks once before dispatch after ${trigger} during the final listing read`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-20T08:00Z') });
    const s = await twoMappedItems(t);
    const { companyId } = s.item;
    s.service.automation(companyId, false);
    s.f.writes.length = 0;
    const related = trigger === 'related sale';
    const target = related ? s.remote : s.catalogue.find((listing) => listing.sku === 'OTHER')!;
    target.locations[0].quantity = 1;
    await s.f.service.refresh(s.account.id);
    const listing = s.service
      .snapshot()
      .listings.find((row) => row.sku === target.sku && row.location === 'warehouse-a')!;
    await s.service.calculateAvailable(companyId, [listing.id]);
    const review = await s.service.prepareReview(companyId, [listing.id]);
    const get = s.f.client.getListing.bind(s.f.client);
    const reads = t.mock.method(s.f.client, 'getListing', get);
    reads.mock.mockImplementationOnce(async (...args: Parameters<typeof get>) => {
      if (trigger === 'expiry') t.mock.timers.tick(120_001);
      else {
        recordMappedSale(s);
        await s.f.service.checkStockOrders(companyId, {});
      }
      return get(...args);
    });
    const [result] = (await s.service.publish(review.id)).rows;
    assert.equal(result.status, related ? 'blocked' : 'confirmed', result.message);
    assert.equal(result.latestQuantity, related ? 7 : undefined);
    assert.deepEqual(
      s.f.writes.map((write) => write.quantity),
      related ? [] : [11],
    );
  });
}

test('a scheduled sale during Publish holds the changed sibling and lets unrelated stock through', async (t) => {
  const s = await twoMappedItems(t);
  const { companyId } = s.item;
  s.service.automation(companyId, false);
  s.f.writes.length = 0;
  for (const listing of s.catalogue) listing.locations[0].quantity = 1;
  await s.f.service.refresh(s.account.id);
  const other = s.service.snapshot().listings.find((row) => row.sku === 'OTHER')!;
  const ids = [s.listing.id, s.siblingId, other.id];
  await s.service.calculateAvailable(companyId, ids);
  const review = await s.service.prepareReview(companyId, ids);
  assert.deepEqual(
    review.rows.map((row) => row.listingId),
    ids,
  );
  const publish = s.f.service.publishInventory.bind(s.f.service);
  let repeatedRead = false;
  t.mock.method(s.f.service, 'publishInventory', async (...args: Parameters<typeof publish>) => {
    const result = await publish(...args);
    if (result.listingId === s.listing.id) {
      recordMappedSale(s);
      await s.f.service.checkStockOrders(companyId, {});
      s.onNextOrders(async () => {
        repeatedRead = true;
      });
    }
    return result;
  });
  const { rows } = await s.service.publish(review.id);
  assert.deepEqual(
    rows.map((row) => row.status),
    ['confirmed', 'blocked', 'confirmed'],
  );
  assert.equal(rows[1].latestQuantity, 7);
  assert.equal(repeatedRead, false, 'a completed timer check is already available');
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [8, 11],
  );
});

test('a fixed bulk review rechecks each pack and saves only changed quantities for a fresh decision', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 14, coverage: false, tyreFloor: false });
  const companyId = s.item.companyId;
  const second = s.service.snapshot().listings.find((row) => row.location === 'warehouse-b')!;
  s.service.mapping({
    listingId: second.id,
    itemId: s.item.id,
    listingVersion: second.version,
    confirmPackEvidence: true,
    packSize: 1,
    packSource: 'manual',
    sourceScope: 'company',
    tyreFloor: false,
  });
  await s.enableCoverage();
  const ids = [s.listing.id, second.id];
  await s.service.inventoryReservations(s.item.companyId);
  await s.service.calculateAvailable(companyId, ids);
  const review = await s.service.prepareReview(companyId, ids);
  assert.deepEqual(
    review.rows.map((row) => row.quantity),
    [7, 14],
  );
  s.setPhysical(15);
  await s.service.refresh();
  s.f.store.update((state) => {
    const row = state.listings.find((entry) => entry.id === second.id)!;
    row.syncPendingItemVersion = state.items[0].version;
    row.orderSyncPending = 'pending-newer-work';
  });
  const [same, changed] = (await s.service.publish(review.id)).rows;
  assert.deepEqual(
    [same.status, changed.status, changed.latestQuantity],
    ['confirmed', 'blocked', 15],
  );
  assert.deepEqual(
    s.f.writes.map((entry) => entry.quantity),
    [7],
  );
  const snapshot = s.service.snapshot();
  const pending = snapshot.listings.find((entry) => entry.id === second.id)!;
  assert.equal(pending.syncPendingItemVersion, snapshot.items[0].version);
  assert.equal(pending.orderSyncPending, 'pending-newer-work');
  assert.deepEqual(
    snapshot.proposals.map((draft) => [draft.listingId, draft.quantity, draft.stale]),
    [[second.id, 15, false]],
  );
  const retry = await s.service.prepareReview(companyId, [second.id]);
  assert.equal((await s.service.publish(retry.id)).rows[0].status, 'confirmed');
  assert.deepEqual(
    s.f.writes.map((entry) => entry.quantity),
    [7, 15],
  );
});

test('Calculate keeps matching stock visible and repeated bulk reviews publish only changes', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 0, coverage: false });
  const company = s.item.companyId;
  const second = s.service.snapshot().listings.find((row) => row.location === 'warehouse-b')!;
  s.service.mapping({
    listingId: second.id,
    itemId: s.item.id,
    listingVersion: second.version,
    confirmPackEvidence: true,
    packSize: 2,
    packSource: 'manual',
    sourceScope: 'company',
    tyreFloor: false,
  });
  s.remote.locations[0].quantity = 0;
  await s.f.service.refresh(s.account.id);
  const ids = [s.listing.id, second.id];
  const first = await s.service.calculateAvailable(company, ids);
  assert.deepEqual(
    first.proposals.map((draft) => draft.quantity),
    [0, 0],
  );
  const review = await s.service.prepareReview(company, ids);
  assert.equal(review.matchedCount, 1);
  assert.deepEqual(
    review.rows.map((row) => row.listingId),
    [second.id],
  );
  assert.equal((await s.service.publish(review.id)).rows[0].status, 'confirmed');
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [0],
  );

  const reads = s.f.listingReadStatusChecks.length;
  for (let attempt = 0; attempt < 2; attempt++) {
    await s.service.calculateAvailable(company, ids);
    const repeated = await s.service.prepareReview(company, ids);
    assert.equal(repeated.matchedCount, 2);
    assert.deepEqual(repeated.rows, []);
    assert.deepEqual((await s.service.publish(repeated.id)).rows, []);
  }
  assert.equal(s.f.listingReadStatusChecks.length, reads);
  assert.equal(s.f.writes.length, 1);
});

test('a calculated match still shows an earlier stock update that needs its result checked', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 0, coverage: false });
  s.remote.locations[0].quantity = 0;
  await s.f.service.refresh(s.account.id);
  s.f.setFailWrite('lost-readback');
  const previous = await s.f.stock(s.account.id, 2);
  assert.equal(previous.change.state, 'uncertain');

  const company = s.item.companyId;
  const ids = [s.listing.id];
  const state = await s.service.pause(company, ids, false);
  const draft = state.proposals.find((entry) => entry.listingId === s.listing.id)!;
  assert.equal(state.listings.find((entry) => entry.id === s.listing.id)?.observed, 0);
  assert.equal(draft.quantity, 0);
  assert.match(draft.reviewProblem ?? '', /previous update|earlier update/i);
  const review = await s.service.prepareReview(company, ids);
  assert.equal(review.rows[0].problem, draft.reviewProblem);
  assert.equal((await s.service.publish(review.id)).rows[0].status, 'blocked');
  assert.equal(s.f.store.readMarketplace().changes[0].state, 'uncertain');
  assert.deepEqual(
    s.f.writes.map((entry) => entry.quantity),
    [2],
  );
});

test('mixed Calculate distinguishes a normal match from a blocked live Limited sales increase', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 10, coverage: false });
  const second = s.service.snapshot().listings.find((row) => row.location === 'warehouse-b')!;
  s.service.mapping({
    listingId: second.id,
    itemId: s.item.id,
    listingVersion: second.version,
    confirmPackEvidence: true,
    packSize: 2,
    packSource: 'manual',
    sourceScope: 'company',
    tyreFloor: false,
  });
  s.f.store.update((state) => {
    const row = state.listings.find((entry) => entry.id === second.id)!;
    row.policy = 'limited';
    row.remaining = 2;
  });
  s.remote.locations[1].quantity = 1;
  await s.f.service.refresh(s.account.id);
  await s.enableCoverage();
  const company = s.item.companyId;
  const ids = [s.listing.id, second.id];
  await s.service.inventoryReservations(s.item.companyId);
  const state = await s.service.calculateAvailable(company, ids);
  const limited = state.proposals.find((draft) => draft.listingId === second.id)!;
  assert.equal(limited.quantity, 2);
  assert.match(limited.reviewProblem ?? '', /order reconciliation/i);
  const review = await s.service.prepareReview(company, ids);
  assert.equal(review.matchedCount, 1);
  assert.deepEqual(
    review.rows.map((row) => [row.listingId, row.observed, row.quantity, row.problem]),
    [[second.id, 1, 2, limited.reviewProblem]],
  );
  assert.equal((await s.service.publish(review.id)).rows[0].status, 'blocked');
  assert.deepEqual(s.f.writes, []);
});

test('a fixed review verifies a newer automatic sync without resending or consuming newer pending work', async (t) => {
  const s = await mappedInventory(t);
  s.service.automation(s.item.companyId, true);
  await s.service.refresh();
  s.remote.locations[0].quantity = 5;
  await s.f.service.refresh(s.account.id);
  const review = s.prepare();
  assert.deepEqual([review.rows[0].observed, review.rows[0].quantity], [5, 7]);
  s.setPhysical(12);
  await s.service.refresh();
  s.f.store.update((state) => {
    state.listings.find((entry) => entry.id === s.listing.id)!.orderSyncPending = 'new-sale';
  });
  const reads = s.f.listingReadStatusChecks.length;
  const result = (await s.service.publish(review.id)).rows[0];
  assert.deepEqual([result.status, result.latestQuantity], ['unchanged', undefined]);
  assert.match(result.message, /latest calculated quantity of 6/);
  assert.deepEqual(s.f.listingReadStatusChecks.slice(reads), [true]);
  assert.deepEqual(
    s.f.writes.map((entry) => entry.quantity),
    [7, 6],
  );
  const current = s.service.snapshot();
  assert.equal(
    current.listings.find((entry) => entry.id === s.listing.id)!.orderSyncPending,
    'new-sale',
  );
  assert.equal(current.proposals[0].quantity, 6);
});

test('a keep-back change and reversal or a superseding seller edit blocks the fixed review', async (t) => {
  const s = await mappedInventory(t);
  const companyId = s.item.companyId;
  const first = s.prepare();
  s.service.setKeepBack(companyId, s.item.id, s.item.version, 1);
  s.service.setKeepBack(companyId, s.item.id, s.item.version + 1, 0);
  const blocked = (await s.service.publish(first.id)).rows[0];
  assert.deepEqual([blocked.status, blocked.latestQuantity], ['blocked', undefined]);
  const second = s.prepare();
  s.f.onNextRead(() => s.service.edit(companyId, s.listing.id, 7));
  assert.equal((await s.service.publish(second.id)).rows[0].status, 'blocked');
  assert.equal(s.service.snapshot().proposals[0].edited, true);
  assert.equal(s.f.writes.length, 0);
});

test('a reviewed no-op preserves a newly discovered sale even when the tyre floor keeps the same quantity', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 11, packSize: 2, tyreFloor: true });
  s.service.automation(s.item.companyId, true);
  await s.service.refresh();
  s.remote.locations[0].quantity = 6;
  await s.f.service.refresh(s.account.id);
  const review = s.prepare();
  assert.deepEqual([review.rows[0].observed, review.rows[0].quantity], [6, 5]);
  s.orders.push({
    orderItemId: 'floor-sale',
    orderId: 'floor-order',
    invoiceNumber: null,
    listingId: s.remote.id,
    sku: s.remote.sku,
    locationId: s.listing.location,
    quantity: 1,
    orderDate: new Date().toISOString(),
  });
  s.remote.locations[0].quantity = 5;
  const [row] = (await s.service.publish(review.id)).rows;
  assert.equal(row.status, 'unchanged');
  assert.deepEqual(s.f.writes, []);
  const snapshot = s.service.snapshot();
  assert.ok(snapshot.listings.find((entry) => entry.id === s.listing.id)!.orderSyncPending);
  assert.equal(snapshot.proposals[0].quantity, 5);
});

test('a match in review leaves a queued stock check for automation to verify', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 10 });
  s.service.automation(s.item.companyId, true);
  const review = s.prepare();
  const before = s.service.snapshot().listings.find((entry) => entry.id === s.listing.id)!;
  assert.equal(before.syncPendingItemVersion, s.item.version);
  assert.equal(review.matchedCount, 1);
  assert.deepEqual(review.rows, []);
  const reads = s.f.listingReadStatusChecks.length;
  assert.deepEqual((await s.service.publish(review.id)).rows, []);
  assert.equal(s.f.listingReadStatusChecks.length, reads);
  assert.equal(
    s.service.snapshot().listings.find((entry) => entry.id === s.listing.id)!
      .syncPendingItemVersion,
    s.item.version,
  );
  await s.service.refresh();
  assert.deepEqual(s.f.listingReadStatusChecks.slice(reads), [true]);
  const snapshot = s.service.snapshot();
  assert.equal(
    snapshot.listings.find((entry) => entry.id === s.listing.id)!.syncPendingItemVersion,
    null,
  );
  assert.equal(snapshot.proposals.find((draft) => draft.listingId === s.listing.id)?.quantity, 5);
  assert.deepEqual(s.f.writes, []);
});

test('a sale changing both the calculated and remote quantities offers the verified draft without writing', async (t) => {
  for (const importBeforePublish of [false, true]) {
    const s = await mappedInventory(t, 'manual', { physical: 5, packSize: 1, tyreFloor: false });
    s.remote.locations[0].quantity = 4;
    await s.f.service.refresh(s.account.id);
    const review = s.prepare();
    s.orders.push({
      orderItemId: 'sale',
      orderId: 'order',
      invoiceNumber: null,
      listingId: s.remote.id,
      sku: s.remote.sku,
      locationId: s.listing.location,
      quantity: 1,
      orderDate: new Date().toISOString(),
    });
    s.remote.locations[0].quantity = 3;
    if (importBeforePublish) await s.f.service.refresh(s.account.id);
    const [changed] = (await s.service.publish(review.id)).rows;
    assert.deepEqual([changed.status, changed.latestQuantity], ['blocked', 4]);
    assert.deepEqual(s.f.writes, []);
    const latest = (await s.service.prepareReview(s.item.companyId, [s.listing.id])).rows[0];
    assert.deepEqual([latest.quantity, latest.observed, latest.problem], [4, 3, null]);
  }
});

test('a missing live quantity cannot erase a known Flipkart stock change after review', async (t) => {
  const s = await mappedInventory(t);
  const review = s.prepare();
  assert.deepEqual([review.rows[0].observed, review.rows[0].quantity], [5, 7]);
  s.remote.locations[0].quantity = 3;
  await s.f.service.refresh(s.account.id);
  s.remote.locations[0].quantity = null;
  const [result] = (await s.service.publish(review.id)).rows;
  assert.equal(result.status, 'blocked');
  assert.match(result.message, /listing changed/i);
  assert.deepEqual(s.f.writes, []);
});

test('a listing change invalidates an older review and a new review can publish with saved order evidence', async (t) => {
  const s = await mappedInventory(t);
  const review = s.prepare();
  s.remote.locations[0].quantity = 3;
  await s.f.service.refresh(s.account.id);
  const [conflict] = (await s.service.publish(review.id)).rows;
  assert.deepEqual([conflict.status, conflict.latestQuantity], ['blocked', undefined]);
  assert.match(conflict.message, /The listing changed/);
  const fresh = s.prepare();
  s.setOrdersOffline(true);
  const [sent] = (await s.service.publish(fresh.id)).rows;
  assert.equal(sent.status, 'confirmed', sent.message);
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [7],
  );
});

test('restocking from four to six publishes five until the Flipkart order is billed', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 4, packSize: 1, tyreFloor: false });
  s.service.automation(s.item.companyId, true);
  await s.service.refresh();
  s.orders.push({
    orderItemId: 'order-line-1',
    orderId: 'order-1',
    invoiceNumber: null,
    listingId: s.remote.id,
    sku: s.remote.sku,
    locationId: s.listing.location,
    quantity: 1,
    orderDate: new Date().toISOString(),
  });
  s.remote.locations[0].quantity = 3;
  await s.f.service.refresh(s.account.id);
  await s.service.refresh();
  assert.equal(s.remote.locations[0].quantity, 3);
  s.setPhysical(6);
  await s.service.refresh();
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [4, 5],
  );
  const review = s.prepare();
  assert.equal(review.rows[0].quantity, 6);
  const result = (await s.service.publish(review.id)).rows[0];
  assert.equal(result.status, 'unchanged');
  assert.match(result.message, /latest calculated quantity of 5/);
  s.bills.push({
    externalId: 'bill-1',
    number: '1',
    date: new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10),
    reference: 'order-line-1',
    narration: '',
    lines: [{ itemExternalId: 'item', quantity: 1, unit: 'pieces' }],
  });
  s.setPhysical(5);
  await s.service.refresh();
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [4, 5],
    'billing keeps five available',
  );
  assert.equal(
    s.service.snapshot().listings.find((row) => row.id === s.listing.id)!.syncPendingItemVersion,
    null,
  );
});

test('a billing-only pickup starts counting its tracked orders and syncing from the same form', async (t) => {
  const orders: FlipkartBillingOrder[] = [];
  const s = await mappedInventory(t, 'manual', {
    physical: 6,
    packSize: 1,
    tyreFloor: false,
    orderReader: {
      readOrders: async () => structuredClone(orders),
      readStockOrders: async () => structuredClone(orders),
      readFulfilmentOrders: async (_token, _from, _to, group) =>
        group === 'standard' ? structuredClone(orders) : [],
    },
  });
  const { companyId } = s.item;
  const pickup = s.service.snapshot().listings.find((row) => row.location === 'warehouse-b')!;
  const sale: FlipkartBillingOrder = {
    orderId: 'shipped',
    orderItemId: 'shipped-line',
    stockShipmentId: 'shipment',
    listingId: s.remote.id,
    sku: pickup.sku,
    locationId: pickup.location,
    orderDate: new Date().toISOString(),
    quantity: 1,
    invoiceNumber: null,
    marketplaceStatus: 'SHIPPED',
    postDispatchWithoutCourierReturn: true,
    stockDispatchObserved: true,
    eligibilityUnverified: true,
    stockDisposition: 'uncertain',
  };
  orders.push(sale);
  const scope = { companyId, accountId: s.account.id };
  await s.f.service.billingCommand('/api/billing/tracked-refresh', scope);
  await s.service.mapAndCalculate({
    listingId: pickup.id,
    listingVersion: pickup.version,
    itemId: s.item.id,
    confirmPackEvidence: true,
    packSize: 1,
    packSource: 'manual',
    expectedUnit: s.item.unit,
    sourceScope: null,
    keepPaused: true,
    tyreFloor: false,
    orderSource: {
      ...scope,
      orderItemId: sale.orderItemId,
      listingId: sale.listingId,
      locationId: pickup.location,
    },
  });
  const calculate = () => s.service.calculateAvailable(companyId, [s.listing.id, pickup.id]);
  await s.service.inventoryReservations(s.item.companyId);
  const first = await calculate();
  assert.equal(first.calculation.find((row) => row.listingId === s.listing.id)?.status, 'ready');
  assert.equal(first.proposals.find((row) => row.listingId === s.listing.id)?.quantity, 6);
  assert.equal(
    first.calculation.find((row) => row.listingId === pickup.id)?.status,
    'skipped-paused',
  );
  orders.push({
    orderId: 'covered',
    orderItemId: 'covered-line',
    stockShipmentId: 'covered-shipment',
    listingId: s.remote.id,
    sku: s.listing.sku,
    locationId: s.listing.location,
    orderDate: new Date().toISOString(),
    quantity: 2,
    invoiceNumber: null,
  });
  await s.service.inventoryReservations(companyId);
  const next = await calculate();
  assert.equal(next.proposals.find((row) => row.listingId === s.listing.id)?.quantity, 4);
  assert.equal(
    next.proposals.some((row) => row.listingId === pickup.id),
    false,
  );
  assert.deepEqual(s.f.writes, []);

  const trackedFrom = s.f.store.readStockCoverage(companyId)!.from;
  s.remote.locations[1].quantity = 1;
  await s.f.service.refresh(s.account.id);
  delete sale.postDispatchWithoutCourierReturn;
  delete sale.eligibilityUnverified;
  delete sale.stockDisposition;
  await s.f.service.checkStockOrders(companyId, {});
  s.service.automation(companyId, true);
  const running = s.inventory({
    now: Date.now,
    schedule: () => () => {},
  });
  running.start();
  try {
    await running.idle();
    const before = running.snapshot().listings.find((row) => row.id === pickup.id)!;
    assert.equal(before.paused, true);
    const linked = await running.mapAndCalculate({
      listingId: pickup.id,
      listingVersion: before.version,
      itemId: s.item.id,
      expectedUnit: s.item.unit,
      confirmPackEvidence: true,
      confirmTrackedOrderPack: true,
      expectedStockTrackingFrom: trackedFrom,
      packSize: 1,
      packSource: 'manual',
      tyreFloor: false,
      sourceScope: 'company',
      keepPaused: false,
    });
    assert.equal(linked.listings.find((row) => row.id === pickup.id)!.paused, false);
    await running.idle();
    assert.equal(s.f.store.readStockCoverage(companyId)!.from, trackedFrom);
    assert.deepEqual(
      s.remote.locations.map((loc) => loc.quantity),
      [3, 3],
    );
  } finally {
    running.stop();
    await running.idle();
  }
});

test('the stock worker publishes an unrelated item during an order outage and retries the first stock source when Flipkart recovers', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const orders: FlipkartBillingOrder[] = [];
  let offline = false;
  const readOrders = async () => {
    if (offline) throw new Error('Order search unavailable');
    return structuredClone(orders);
  };
  const s = await mappedInventory(t, 'manual', {
    physical: 8,
    packSize: 1,
    tyreFloor: false,
    additionalStock: [
      { externalId: 'other-tyres', name: 'Other tyres', unit: 'pieces', physical: 6 },
    ],
    orderReader: {
      readOrders,
      readStockOrders: readOrders,
      readFulfilmentOrders: async (_token, _from, _to, group) =>
        group === 'standard' ? readOrders() : [],
    },
  });
  const { companyId } = s.item;
  const state = s.service.snapshot();
  const other = state.items.find((row) => row.externalId === 'other-tyres')!;
  const pickup = state.listings.find((row) => row.location === 'warehouse-b')!;
  const sale: FlipkartBillingOrder = {
    orderId: 'order-b',
    orderItemId: 'sale-b',
    stockShipmentId: 'shipment-b',
    listingId: s.remote.id,
    sku: pickup.sku,
    locationId: pickup.location,
    orderDate: new Date().toISOString(),
    quantity: 1,
    invoiceNumber: null,
    marketplaceStatus: 'SHIPPED',
    postDispatchWithoutCourierReturn: true,
    stockDispatchObserved: true,
    eligibilityUnverified: true,
    stockDisposition: 'uncertain',
  };
  orders.push(sale);
  const scope = { companyId, accountId: s.account.id };
  await s.f.service.billingCommand('/api/billing/tracked-refresh', scope);
  const pack = {
    listingId: pickup.id,
    itemId: other.id,
    expectedUnit: other.unit,
    confirmPackEvidence: true,
    packSource: 'manual',
    packSize: 1,
    tyreFloor: false,
  };
  await s.service.mapAndCalculate({
    ...pack,
    listingVersion: pickup.version,
    sourceScope: null,
    keepPaused: true,
    orderSource: {
      ...scope,
      orderItemId: sale.orderItemId,
      listingId: sale.listingId,
      locationId: pickup.location,
    },
  });
  delete sale.eligibilityUnverified;
  delete sale.stockDisposition;
  delete sale.postDispatchWithoutCourierReturn;
  s.remote.locations[1].quantity = 9;
  await s.f.service.refresh(s.account.id);
  s.service.automation(companyId, true);
  const running = s.inventory();
  const advance = async (seconds: number) => {
    // Let each due worker finish and schedule its next check on the simulated clock.
    for (let remaining = seconds; remaining > 0; remaining -= 15) {
      t.mock.timers.tick(Math.min(remaining, 15) * 1000);
      await running.idle();
    }
  };
  const remoteStock = () => s.remote.locations.map((row) => row.quantity);
  running.start();
  try {
    await running.idle();
    await advance(state.settings.tallySeconds);
    assert.deepEqual(remoteStock(), [8, 9]);
    const start = s.f.store.readStockCoverage(companyId)!.from;
    offline = true;
    const saved = await running.mapAndCalculate({
      ...pack,
      listingVersion: running.snapshot().listings.find((row) => row.id === pickup.id)!.version,
      sourceScope: 'company',
      keepPaused: false,
      confirmTrackedOrderPack: true,
      expectedStockTrackingFrom: start,
    });
    await running.idle();
    assert.equal(saved.listings.find((row) => row.id === pickup.id)?.paused, false);
    const before = s.f.writes.length;
    s.setPhysical(7);
    await advance(state.settings.tallySeconds);
    assert.deepEqual(remoteStock(), [7, 9]);
    assert.deepEqual(
      s.f.writes.slice(before).map((write) => write.quantity),
      [7],
    );
    const waiting = running.snapshot().listings.find((row) => row.id === pickup.id)!;
    assert.ok(
      waiting.orderProposalPending || waiting.orderSyncPending || waiting.syncPendingItemVersion,
    );

    offline = false;
    await advance(state.settings.marketplaceSeconds + state.settings.tallySeconds);
    assert.deepEqual(remoteStock(), [7, 5]);
    assert.deepEqual(
      s.f.writes.slice(before).map((write) => write.quantity),
      [7, 5],
    );
    assert.equal(running.snapshot().inventoryReservations?.[companyId].items[other.id]?.units, 1);
    assert.equal(s.f.store.readStockCoverage(companyId)!.from, start);
  } finally {
    running.stop();
    await running.idle();
  }
});

test('Calculate and reviewed Publish use the last successful Tally balance while Tally is offline', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 16, packSize: 4, tyreFloor: false });
  const company = s.item.companyId;
  const ids = [s.listing.id];
  recordMappedSale(s);
  await s.service.inventoryReservations(s.item.companyId);
  assert.equal((await s.service.calculateAvailable(company, ids)).proposals[0].quantity, 3);
  const prior = s.service.snapshot().items[0].observedAt;
  s.setTallyOutage('stock');
  await s.service.refresh(company);
  const calculated = await s.service.calculateAvailable(company, ids);
  assert.equal(calculated.calculation[0].status, 'ready', calculated.calculation[0].reason);
  assert.equal(calculated.items[0].observedAt, prior);
  assert.equal(calculated.proposals[0].quantity, 3);
  const review = await s.service.prepareReview(company, ids);
  const [result] = (await s.service.publish(review.id)).rows;
  assert.equal(result.status, 'confirmed', result.message);
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [3],
  );
});

for (const outage of ['stock', 'all'] as const) {
  test(`the order poll publishes a new four-pack sale while Tally fails (${outage})`, async (t) => {
    const s = await mappedInventory(t, 'manual', { physical: 14, packSize: 4, tyreFloor: false });
    const { companyId, id } = s.item;
    s.service.automation(companyId, true);
    const timers = marketplaceClock();
    const running = s.inventory(timers);
    running.start();
    try {
      await running.idle();
      const healthy = await running.refresh(companyId);
      const tallyAt = healthy.items.find((item) => item.id === id)!.observedAt;
      assert.ok(tallyAt);
      assert.equal(healthy.inventoryReservations?.[companyId].items[id].units, 0);
      assert.equal(s.remote.locations[0].quantity, 3);

      s.setTallyOutage(outage);
      const failed = await running.refresh(companyId);
      assert.equal(failed.connection.tally, outage === 'all' ? 'offline' : 'online');
      assert.equal(
        failed.companies.find((company) => company.id === companyId)?.stockIssue,
        'read-failed',
      );
      const writesBeforeSale = s.f.writes.length;
      recordMappedSale(s);
      async function pollOrders() {
        timers.tick(healthy.settings.marketplaceSeconds * 1000);
        await running.idle();
      }
      await pollOrders();
      const balance = running.snapshot().inventoryReservations?.[companyId].items[id];
      assert.deepEqual([balance?.physical, balance?.units, balance?.keepBackUnits], [14, 4, 0]);
      assert.equal(balance?.sources?.tallyAt, tallyAt);
      assert.equal(s.remote.locations[0].quantity, 2);
      await pollOrders();
      assert.deepEqual(
        s.f.writes.slice(writesBeforeSale).map((write) => write.quantity),
        [2],
      );
      assert.equal(running.snapshot().inventoryReservations?.[companyId].items[id].units, 4);
    } finally {
      running.stop();
      await running.idle();
    }
  });
}

test('company sync carries a four-tyre reservation forward, respects a later sale and retries its inputs', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 16, packSize: 4, tyreFloor: false });
  const company = s.item.companyId;
  const marker = () =>
    s.service.snapshot().listings.find((row) => row.id === s.listing.id)?.fallbackSyncQuantity;
  recordMappedSale(s);
  s.service.automation(company, true);
  await s.service.refresh(company);
  assert.equal(s.remote.locations[0].quantity, 3);
  s.setOrdersOffline(true);
  s.setPhysical(14);
  await s.service.refresh(company);
  assert.equal(s.remote.locations[0].quantity, 2);
  assert.equal(marker(), 2);
  s.remote.locations[0].quantity = 1;
  await s.f.service.refresh(s.account.id);
  await s.service.refresh(company);
  assert.equal(
    s.remote.locations[0].quantity,
    1,
    'unchanged fallback cannot refill a marketplace sale',
  );
  s.setOrdersOffline(false);
  await s.service.refresh(company);
  assert.equal(marker(), undefined);
  assert.equal(
    s.remote.locations[0].quantity,
    1,
    'recovery alone with the same target cannot refill stock',
  );
  s.bills.push({
    externalId: 'posted-sale',
    number: 'F1',
    date: new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10),
    reference: 'sale-line',
    narration: '',
    lines: [{ itemExternalId: 'item', quantity: 4, unit: 'pieces' }],
  });
  s.setPhysical(10);
  await s.service.refresh(company);
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [3, 2, 2],
  );
  assert.equal(s.service.snapshot().inventoryReservations?.[company].items[s.item.id].units, 0);
});

test('sync reconciles a billed reservation after the order feed recovers without another Tally change', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 16, packSize: 4, tyreFloor: false });
  const company = s.item.companyId;
  recordMappedSale(s);
  s.service.automation(company, true);
  await s.service.refresh(company);
  s.setOrdersOffline(true);
  s.setPhysical(12);
  await s.service.refresh(company);
  assert.equal(s.remote.locations[0].quantity, 2);
  s.bills.push({
    externalId: 'bill',
    number: 'F1',
    date: new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10),
    reference: 'sale-line',
    narration: '',
    lines: [{ itemExternalId: 'item', quantity: 4, unit: 'pieces' }],
  });
  s.setOrdersOffline(false);
  await s.service.refresh(company);
  await s.service.refresh(company);
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [3, 2, 3],
  );
});

test('fallback Tally changes can advertise 100 at five packs and five below the threshold', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 4, packSize: 1 });
  const company = s.item.companyId;
  const row = s.service.snapshot().listings.find((listing) => listing.id === s.listing.id)!;
  s.service.mapping({
    itemId: s.item.id,
    listingId: row.id,
    listingVersion: row.version,
    confirmPackEvidence: true,
    packSource: 'manual',
    packSize: 1,
    sourceScope: 'company',
    tyreFloor: true,
    tyreAdvertise100: true,
  });
  s.service.automation(company, true);
  await s.service.refresh(company);
  s.setOrdersOffline(true);
  s.setPhysical(5);
  await s.service.refresh(company);
  s.setPhysical(4);
  await s.service.refresh(company);
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [100, 5],
  );
});

test('Tally sync retries a missing Flipkart quantity once and uses the available pack count', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 10, packSize: 1, tyreFloor: false });
  s.service.automation(s.item.companyId, true);
  s.setPhysical(9);
  recordMappedSale(s);
  s.remote.locations[0].quantity = null;
  s.f.transportCalls.length = 0;
  await s.service.refresh();
  assert.deepEqual(s.f.transportCalls, ['getListing', 'getListing', 'updateStock', 'getListing']);
  assert.deepEqual(s.f.listingReadStatusChecks.slice(-3, -1), [true, true]);
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [8],
  );
  assert.equal(s.f.store.readMarketplace().changes[0].state, 'confirmed');
});

test('a zero Tally target can be sent on the first verified listing read with no quantity', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 0, coverage: false });
  s.remote.locations[0].quantity = null;
  await s.f.service.refresh(s.account.id);
  s.service.automation(s.item.companyId, true);
  s.f.transportCalls.length = 0;
  await s.service.refresh();
  assert.deepEqual(s.f.transportCalls, ['getListing', 'updateStock', 'getListing']);
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [0],
  );
});

test('Tally sync includes a sale first reported during the second listing check', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 8, packSize: 1, tyreFloor: false });
  s.service.automation(s.item.companyId, true);
  s.remote.locations[0].quantity = null;
  s.f.onNextRead(() => s.f.onNextRead(() => recordMappedSale(s)));
  s.f.transportCalls.length = 0;
  await s.service.refresh();
  assert.deepEqual(s.f.transportCalls, ['getListing', 'getListing', 'updateStock', 'getListing']);
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [7],
  );
  assert.equal(s.f.store.readMarketplace().changes[0].state, 'confirmed');
});

test('a second listing read already matching the available stock completes Tally work without a write', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 8, packSize: 1, tyreFloor: false });
  s.service.automation(s.item.companyId, true);
  s.remote.locations[0].quantity = null;
  s.f.onNextRead(() =>
    s.f.onNextRead(() => {
      s.remote.locations[0].quantity = 8;
    }),
  );
  s.f.transportCalls.length = 0;
  await s.service.refresh();
  const row = s.service.snapshot().listings.find((entry) => entry.id === s.listing.id)!;
  assert.equal(row.syncPendingItemVersion, null);
  assert.equal(row.observed, 8);
  assert.deepEqual(s.f.transportCalls, ['getListing', 'getListing']);
  assert.deepEqual(s.f.store.readMarketplace().changes, []);
});

test('an unavailable listing read keeps Tally work queued until its destination can be verified', async (t) => {
  for (const failFirstRead of [true, false]) {
    await t.test(failFirstRead ? 'first read fails' : 'retry fails', async (t) => {
      const s = await mappedInventory(t);
      s.service.automation(s.item.companyId, true);
      s.remote.locations[0].quantity = null;
      if (failFirstRead) s.f.setFailRead(true);
      else s.f.onNextRead(() => s.f.setFailRead(true));
      s.f.transportCalls.length = 0;
      await s.service.refresh();
      assert.deepEqual(
        s.f.transportCalls,
        failFirstRead ? ['getListing'] : ['getListing', 'getListing'],
      );
      assert.deepEqual(s.f.store.readMarketplace().changes, []);
      const row = s.service.snapshot().listings.find((entry) => entry.id === s.listing.id)!;
      assert.ok(row.syncPendingItemVersion);
      assert.match(row.automationStatus!, /waiting for Flipkart listing details/i);
      assert.match(row.automationStatus!, /automatic stock check will retry/i);
      s.f.setFailRead(false);
      await s.service.refresh();
      assert.deepEqual(
        s.f.writes.map((write) => write.quantity),
        [7],
      );
    });
  }
});

test('a missing quantity never excuses a changed listing, pickup status or package count on retry', async (t) => {
  const changes: Record<string, (remote: MarketplaceListing) => void> = {
    'different product': (remote) => {
      remote.productId = 'another-product';
    },
    'inactive listing': (remote) => {
      remote.status = 'INACTIVE';
    },
    'removed pickup': (remote) => {
      remote.locations.shift();
    },
    'disabled pickup': (remote) => {
      remote.locations[0].status = 'DISABLED';
    },
    'changed Set of': (remote) => {
      remote.packageCount = 3;
    },
  };
  for (const [description, change] of Object.entries(changes)) {
    await t.test(description, async (t) => {
      const s = await mappedInventory(t, 'packages');
      s.service.automation(s.item.companyId, true);
      s.remote.locations[0].quantity = null;
      s.f.onNextRead(() => s.f.onNextRead(() => change(s.remote)));
      s.f.transportCalls.length = 0;
      await s.service.refresh();
      assert.deepEqual(s.f.transportCalls, ['getListing', 'getListing']);
      assert.deepEqual(s.f.store.readMarketplace().changes, []);
    });
  }
});

test('a sale after eight were sent checks the new target of seven and avoids a duplicate write', async (t) => {
  for (const observed of [8, 7]) {
    await t.test(`Flipkart now reports ${observed}`, async (t) => {
      const s = await mappedInventory(t, 'manual', { physical: 8, packSize: 1, tyreFloor: false });
      s.service.automation(s.item.companyId, true);
      s.remote.locations[0].quantity = null;
      await s.service.refresh();
      assert.equal(s.remote.locations[0].quantity, 8);
      recordMappedSale(s);
      s.remote.locations[0].quantity = observed;
      await s.service.refresh();
      await s.service.refresh();
      assert.equal(s.remote.locations[0].quantity, 7);
      assert.deepEqual(
        s.f.writes.map((write) => write.quantity),
        observed === 8 ? [8, 7] : [8],
      );
    });
  }
});

test('a sale alone waits for a known quantity even at zero and never raises lower Flipkart stock', async (t) => {
  for (const sold of [1, 8]) {
    await t.test(`${sold} sold`, async (t) => {
      const s = await mappedInventory(t, 'manual', { physical: 8, packSize: 1, tyreFloor: false });
      s.service.automation(s.item.companyId, true);
      await s.service.refresh();
      s.remote.locations[0].quantity = null;
      await s.f.service.refresh(s.account.id);
      recordMappedSale(s, sold);
      await s.service.refresh();
      const row = () => s.service.snapshot().listings.find((entry) => entry.id === s.listing.id)!;
      assert.equal(row().syncPendingItemVersion, null);
      assert.ok(row().orderSyncPending);
      assert.deepEqual(
        s.f.writes.map((write) => write.quantity),
        [8],
      );
      // Recover from a missing catalogue quantity on the next pending check.
      s.remote.locations[0].quantity = 3;
      await s.service.refresh();
      assert.equal(row().orderSyncPending ?? null, null);
      assert.equal(row().observed, sold === 8 ? 0 : 3);
      assert.deepEqual(
        s.f.writes.map((write) => write.quantity),
        sold === 8 ? [8, 0] : [8],
      );
    });
  }
});

test('a sale first reported during the second listing check needs approval of the new reviewed quantity', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 8, packSize: 1, tyreFloor: false });
  const { companyId } = s.item;
  const ids = [s.listing.id];
  s.remote.locations[0].quantity = null;
  await s.f.service.refresh(s.account.id);
  await s.service.inventoryReservations(s.item.companyId);
  await s.service.calculateAvailable(companyId, ids);
  const first = s.service.review(companyId, ids);
  assert.deepEqual([first.rows[0].quantity, first.rows[0].problem], [8, null]);
  s.f.onNextRead(() => s.f.onNextRead(() => recordMappedSale(s)));
  s.f.transportCalls.length = 0;
  const [changed] = (await s.service.publish(first.id)).rows;
  assert.deepEqual([changed.status, changed.latestQuantity], ['blocked', 7], changed.message);
  assert.deepEqual(s.f.transportCalls, ['getListing', 'getListing']);
  assert.equal(s.f.writes.length, 0);
  const renewed = s.service.review(companyId, ids);
  assert.deepEqual([renewed.rows[0].quantity, renewed.rows[0].problem], [7, null]);
  s.f.transportCalls.length = 0;
  const [accepted] = (await s.service.publish(renewed.id)).rows;
  assert.equal(accepted.status, 'confirmed', accepted.message);
  assert.deepEqual(s.f.transportCalls, ['getListing', 'getListing', 'updateStock', 'getListing']);
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [7],
  );
});

test('a calculated review stays eligible if a later catalogue import omits only the quantity', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 8, packSize: 1, tyreFloor: false });
  const { companyId } = s.item;
  const ids = [s.listing.id];
  await s.service.inventoryReservations(s.item.companyId);
  await s.service.calculateAvailable(companyId, ids);
  const review = s.service.review(companyId, ids);
  assert.deepEqual([review.rows[0].observed, review.rows[0].quantity], [5, 8]);
  s.remote.locations[0].quantity = null;
  await s.f.service.refresh(s.account.id);
  const [result] = (await s.service.publish(review.id)).rows;
  assert.equal(result.status, 'confirmed', result.message);
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [8],
  );
});

test('missing marketplace stock cannot authorize a manual Inventory change or a calculated resume', async (t) => {
  for (const resume of [false, true]) {
    await t.test(resume ? 'resume' : 'manual change', async (t) => {
      const s = await mappedInventory(t);
      const { companyId } = s.item;
      const ids = [s.listing.id];
      if (resume) {
        await s.service.pause(companyId, ids, true);
        await s.service.pause(companyId, ids, false);
      } else s.service.edit(companyId, s.listing.id, 4);
      const review = s.service.review(companyId, ids);
      s.remote.locations[0].quantity = null;
      const [result] = (await s.service.publish(review.id)).rows;
      assert.equal(result.status, 'blocked', result.message);
      assert.deepEqual(s.f.writes, []);
      assert.equal(
        s.service.snapshot().listings.find((row) => row.id === s.listing.id)!.paused,
        resume,
      );
    });
  }
});

test('the Tally poll publishes a healthy company while its peer fails and blocks a reviewed write after a company failure', async (t) => {
  const s = await mappedInventory(t);
  const due = new Map<number, () => void>();
  let failing = 'b';
  let slowReadStarted!: () => void;
  let releaseRead!: () => void;
  const readingPeer = new Promise<void>((resolve) => {
    slowReadStarted = resolve;
  });
  const released = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  const running = new InventoryService(s.f.store, {
    marketplaces: s.f.service,
    timers: {
      now: Date.now,
      schedule(callback, delay) {
        due.set(delay, callback);
        return () => due.delete(delay);
      },
    },
    createTallyReader: () => ({
      listCompanies: async () => [
        { externalId: 'a', name: 'Tally company' },
        { externalId: 'b', name: 'Other company' },
      ],
      async readStock(company) {
        if (company.externalId === failing) throw new Error('Company unavailable');
        if (company.externalId !== 'a') {
          slowReadStarted();
          await released;
          return [];
        }
        const { externalId, name, unit, physical } = s.item;
        return [{ externalId, name, unit, physical }];
      },
    }),
  });
  running.automation(s.item.companyId, true);
  running.start();
  try {
    await running.idle();
    const interval = s.service.snapshot().settings.tallySeconds * 1000;
    due.get(interval)!();
    await running.idle();
    assert.deepEqual(
      s.f.writes.map((write) => write.quantity),
      [7],
    );
    assert.ok(due.has(interval), 'a working company keeps its normal interval');
    running.edit(s.item.companyId, s.listing.id, 0);
    const review = running.review(s.item.companyId, [s.listing.id]);
    failing = 'a';
    due.get(interval)!();
    await readingPeer;
    const [result] = (await running.publish(review.id)).rows;
    assert.equal(result.status, 'blocked');
    assert.match(result.message, /stale|refresh/i);
    assert.equal(s.f.writes.length, 1);
  } finally {
    releaseRead();
    running.stop();
    await running.idle();
  }
});

test('the order poll takes another seller’s pair offline after one single sells, without waiting for Tally', async (t) => {
  const s = await mappedInventory(t, 'manual', {
    physical: 2,
    packSize: 1,
    tyreFloor: false,
    coverage: false,
  });
  const sellerB = await s.f.add('seller-b');
  const catalogue = s.f.remote.get('seller-b')!;
  const pair = {
    ...structuredClone(catalogue[0]),
    id: 'pair-listing',
    productId: 'pair-product',
    sku: 'TYRE-PAIR',
  };
  catalogue.push(pair);
  await s.f.service.refresh(sellerB.id);
  const mapping = s.service
    .snapshot()
    .listings.find(
      (l) => l.accountId === sellerB.id && l.sku === pair.sku && l.location === 'warehouse-a',
    )!;
  s.service.mapping({
    listingId: mapping.id,
    itemId: s.item.id,
    listingVersion: mapping.version,
    packSize: 2,
    packSource: 'manual',
    sourceScope: 'company',
    tyreFloor: true,
    confirmPackEvidence: true,
  });
  s.f.store.updateBilling((data) =>
    data.rules.push({
      accountId: sellerB.id,
      companyId: s.item.companyId,
      ledgerId: 'ledger-b',
      ledgerName: 'Seller B sales',
      field: 'reference',
      reference: 'orderItemId',
    }),
  );
  await s.enableCoverage();
  s.service.automation(s.item.companyId, true);
  await s.service.refresh();
  assert.equal(s.remote.locations[0].quantity, 2);
  assert.equal(pair.locations[0].quantity, 5);
  const due = marketplaceClock();
  const running = s.inventory(due);
  running.start();
  try {
    await running.idle();
    const order = {
      orderItemId: 'single-sale',
      orderId: 'O1',
      invoiceNumber: null,
      listingId: s.remote.id,
      sku: s.remote.sku,
      locationId: s.listing.location,
      quantity: 1,
      orderDate: new Date().toISOString(),
    };
    s.orders.push(order);
    s.remote.locations[0].quantity = 1;
    const before = s.f.writes.length;
    const interval = s.service.snapshot().settings.marketplaceSeconds * 1000;
    due.tick(interval);
    await running.idle();
    assert.equal(s.service.snapshot().items[0].physical, 2);
    assert.equal(s.remote.locations[0].quantity, 1);
    assert.equal(pair.locations[0].quantity, 0);
    assert.deepEqual(
      s.f.writes.slice(before).map((w) => [w.token, w.quantity]),
      [['seller-b', 0]],
    );
    const reads = s.f.listingReadStatusChecks.length;
    due.tick(interval);
    await running.idle();
    assert.equal(
      s.f.listingReadStatusChecks.length,
      reads,
      'a duplicate receipt schedules no new checks',
    );
    s.bills.push({
      externalId: 'bill',
      number: '1',
      date: new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10),
      reference: order.orderItemId,
      narration: '',
      lines: [{ itemExternalId: 'item', quantity: 1, unit: 'pieces' }],
    });
    s.setPhysical(1);
    await s.service.refresh();
    assert.equal(s.f.writes.length, before + 1, 'billing cannot deduct the same sale again');
  } finally {
    running.stop();
    await running.idle();
  }
});

test('a new order never raises lower fresh remote stock, and a duplicate cannot override a later seller edit', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 8, packSize: 1, tyreFloor: false });
  s.service.automation(s.item.companyId, true);
  await s.service.refresh();
  s.orders.push({
    orderItemId: 'first',
    orderId: 'first',
    invoiceNumber: null,
    listingId: s.remote.id,
    sku: s.remote.sku,
    locationId: s.listing.location,
    quantity: 1,
    orderDate: new Date().toISOString(),
  });
  s.remote.locations[0].quantity = 3;
  await s.service.refresh();
  const row = s.service.snapshot().listings.find((l) => l.id === s.listing.id)!;
  assert.equal(row.observed, 3);
  assert.equal(row.orderSyncPending ?? null, null);
  assert.deepEqual(
    s.f.writes.map((w) => w.quantity),
    [8],
  );
  const input = {
    accountId: s.account.id,
    listingId: s.remote.id,
    locationId: s.listing.location,
    version: s.f.listing(s.account.id).version,
  };
  const review = await s.f.service.reviewKeepBack(input);
  assert.equal(review?.completePacks, 7);
  await s.f.service.apply({
    ...input,
    edit: { kind: 'stock', locationId: input.locationId, quantity: 8 },
    keepBackConfirmation: { reviewKey: review.reviewKey, quantity: 8 },
  });
  await s.service.refresh();
  assert.deepEqual(
    s.f.writes.map((w) => w.quantity),
    [8, 8],
  );
});

test('scheduled polling drains sales while Calculate only prepares the reviewed quantity', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 6, packSize: 1, tyreFloor: false });
  s.service.automation(s.item.companyId, true);
  await s.service.refresh();
  const sale = {
    orderItemId: 'sale',
    orderId: 'sale',
    invoiceNumber: null,
    listingId: s.remote.id,
    sku: s.remote.sku,
    locationId: s.listing.location,
    quantity: 1,
    orderDate: new Date().toISOString(),
  };
  const red = {
    ...sale,
    orderItemId: 'red-sale',
    orderId: 'red-order',
    sku: 'Red',
    listingId: 'unmapped-red',
  };
  s.orders.push(red);
  await s.f.service.checkStockOrders(s.item.companyId, {});
  s.orders[0] = { ...red, quantity: 2 };
  s.orders.push(sale);
  // Simulate discovery before the publishing worker starts.
  await s.f.service.checkStockOrders(s.item.companyId, {});
  assert.ok(s.service.snapshot().listings.find((l) => l.id === s.listing.id)!.orderSyncPending);
  const recorded = s.f.store
    .readStockCoverage(s.item.companyId)!
    .orders.find((e) => e.order.orderItemId === red.orderItemId)!.order;
  assert.equal(
    recorded.stockIdentityConflict,
    true,
    'the unrelated unmapped conflict is active during publication',
  );
  const callbacks = marketplaceClock();
  const running = s.inventory(callbacks);
  running.start();
  try {
    await running.idle();
    callbacks.tick(s.service.snapshot().settings.tallySeconds * 1000);
    await running.idle();
    assert.equal(s.remote.locations[0].quantity, 5);
    s.orders.push({ ...sale, orderItemId: 'another', orderId: 'another' });
    const draft = await running.calculateAvailable(s.item.companyId, [s.listing.id]);
    assert.equal(
      draft.proposals[0].quantity,
      5,
      'Calculate uses the last verified sale and leaves the next one for polling',
    );
    await running.idle();
    assert.equal(s.remote.locations[0].quantity, 5, 'Calculate only prepares a proposal');
    callbacks.tick(s.service.snapshot().settings.marketplaceSeconds * 1000);
    await running.idle();
    assert.equal(s.remote.locations[0].quantity, 4, 'the next order poll handles the new sale');
    assert.deepEqual(
      s.f.writes.map((w) => w.quantity),
      [6, 5, 4],
    );
  } finally {
    running.stop();
    await running.idle();
  }
});

function readyFourPackOrders(locationId: string, courierReturn?: false) {
  const orderDate = new Date().toISOString();
  return new FlipkartBillingClient({
    request: async (_url, options) => {
      const { filter } = JSON.parse(String(options?.body));
      const include =
        filter.type === 'preDispatch' && !filter.hold && filter.shipmentTypes[0] === 'NORMAL';
      const shipment = {
        shipmentId: 'four-pack-shipment',
        locationId,
        shipmentType: 'NORMAL',
        hold: false,
        orderItems: [
          {
            orderItemId: 'four-pack-line',
            orderId: 'four-pack-order',
            orderDate,
            listingId: 'listing-one',
            sku: 'SAME-SKU',
            quantity: 1,
            status: 'READY_TO_DISPATCH',
            serviceProfile: 'Seller_Fulfilment',
            is_replacement: false,
            courierReturn,
          },
        ],
      };
      return Response.json({ hasMore: false, shipments: include ? [shipment] : [] });
    },
  });
}

test('a verified four-pack order observed after mapping creates the first draft with company sync off', async (t) => {
  const s = await mappedInventory(t, 'manual', {
    physical: 8,
    packSize: 4,
    tyreFloor: false,
    orderReader: readyFourPackOrders('warehouse-a', false),
  });
  assert.deepEqual(s.service.snapshot().proposals, []);
  await s.f.service.checkStockOrders(s.item.companyId, {});
  const proposals = s.service.snapshot().proposals;
  assert.deepEqual(
    proposals.map((draft) => [draft.listingId, draft.quantity]),
    [[s.listing.id, 1]],
  );
  assert.equal(s.f.writes.length, 0);
});

test('mapping a ready-to-dispatch four-pack with no courier-return flag reserves four tyres, shows one pack and automatically syncs', async (t) => {
  const s = await mappedInventory(t, 'manual', {
    physical: 8,
    packSize: 1,
    tyreFloor: false,
    orderReader: readyFourPackOrders('warehouse-b'),
  });
  const { companyId } = s.item;
  const dest = s.service.snapshot().listings.find((row) => row.location === 'warehouse-b')!;
  s.remote.locations[1].quantity = 5;
  await s.f.service.refresh(s.account.id);
  await s.f.service.checkStockOrders(companyId, {});
  const savedOrder = s.f.store.readStockCoverage(companyId)!.orders[0].order;
  assert.equal(savedOrder.firstSeenUnmapped, true);
  assert.equal(savedOrder.eligibilityUnverified, undefined);

  s.service.automation(companyId, true);
  const scheduled = new Map<number, () => void>();
  const running = s.inventory({
    now: Date.now,
    schedule(callback, delay) {
      scheduled.set(delay, callback);
      return () => scheduled.delete(delay);
    },
  });
  running.start();
  const app = createApp(running, s.f.folder, undefined, undefined, s.f.service);
  const address = await listen(app);
  try {
    await running.idle();
    const row = running.snapshot().listings.find((entry) => entry.id === dest.id)!;
    const response = await fetch(address + '/api/mappings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Stockbridge-Request': '1' },
      body: JSON.stringify({
        listingId: row.id,
        listingVersion: row.version,
        itemId: s.item.id,
        confirmPackEvidence: true,
        packSize: 4,
        packSource: 'manual',
        sourceScope: 'company',
        tyreFloor: false,
      }),
    });
    assert.equal(response.status, 200);
    const afterMapping = (await response.json()) as Snapshot;
    assert.equal(afterMapping.proposals.find((draft) => draft.listingId === row.id)?.quantity, 1);
    await running.idle();
    scheduled.get(afterMapping.settings.tallySeconds * 1000)!();
    await running.idle();
    assert.equal(
      s.remote.locations[1].quantity,
      1,
      'the newly mapped four-pack follows company sync',
    );
    assert.equal(
      s.remote.locations[0].quantity,
      4,
      'the single-tyre listing shares the four remaining tyres',
    );
    assert.equal(
      running.snapshot().proposals.find((draft) => draft.listingId === row.id)?.quantity,
      1,
    );
  } finally {
    running.stop();
    await running.idle();
    await close(app);
  }
});

async function mapUnresolvedFourPack(t: TestContext, disputedBill = false) {
  const s = await mappedInventory(t, 'manual', { physical: 3, packSize: 1, tyreFloor: false });
  const dest = s.service.snapshot().listings.find((listing) => listing.location === 'warehouse-b')!;
  const sale = {
    orderItemId: 'held-line',
    orderId: 'held-order',
    invoiceNumber: null,
    listingId: s.remote.id,
    sku: dest.sku,
    locationId: dest.location,
    quantity: 1,
    orderDate: new Date().toISOString(),
  };
  s.orders.push({ ...sale, stockDisposition: 'uncertain', eligibilityUnverified: true });
  if (disputedBill)
    s.bills.push({
      externalId: 'incorrect-deduction',
      number: 'B1',
      reference: sale.orderItemId,
      narration: '',
      date: new Date(Date.parse(sale.orderDate) + 330 * 60_000).toISOString().slice(0, 10),
      lines: [{ itemExternalId: s.item.externalId, quantity: 2, unit: s.item.unit }],
    });
  await s.f.service.checkStockOrders(s.item.companyId, {});
  s.service.automation(s.item.companyId, true);
  const mapped = await s.service.mapAndCalculate({
    listingId: dest.id,
    listingVersion: dest.version,
    itemId: s.item.id,
    packSize: 4,
    packSource: 'manual',
    sourceScope: 'company',
    confirmPackEvidence: true,
    tyreFloor: false,
  });
  return { s, dest, sale, mapped };
}

test('a newly mapped four-pack with uncertain status can reduce advertised stock to zero', async (t) => {
  const { s, dest, sale, mapped } = await mapUnresolvedFourPack(t);
  assert.equal(mapped.proposals.find((draft) => draft.listingId === dest.id)?.quantity, 0);
  await s.service.refresh();
  assert.equal(s.remote.locations[1].quantity, 0);

  s.orders[0] = sale;
  await s.service.refresh();
  const recovered = s.service.snapshot();
  assert.equal(recovered.proposals.find((draft) => draft.listingId === dest.id)?.quantity, 0);
  assert.equal(s.remote.locations[1].quantity, 0);
});

for (const save of ['individual', 'bulk'] as const) {
  test(`a zero draft saved through the ${save} action preserves the pending check for a disputed bill`, async (t) => {
    const { s, dest, sale } = await mapUnresolvedFourPack(t, true);
    const { companyId } = s.item;
    const saved =
      save === 'individual'
        ? s.service.edit(companyId, dest.id, 0)
        : s.service.calculate(companyId, [dest.id], true);
    const draft = saved.proposals.find((entry) => entry.listingId === dest.id)!;
    assert.equal(draft.edited, true);
    const checked = await s.service.refresh();
    const listing = checked.listings.find((entry) => entry.id === dest.id)!;
    assert.equal(listing.orderProposalPending, true);
    assert.match(listing.proposalIssue!, /unresolved/);
    assert.equal(listing.paused, false);
    assert.deepEqual(
      checked.proposals.find((entry) => entry.listingId === dest.id),
      draft,
    );
    assert.deepEqual(s.f.writes, []);

    if (save === 'individual') {
      const review = s.service.review(companyId, [dest.id]);
      const published = await s.service.publish(review.id);
      assert.equal(published.rows[0].status, 'confirmed');
      const paused = s.service.snapshot().listings.find((entry) => entry.id === dest.id)!;
      assert.equal(paused.paused, true);
      assert.equal(paused.orderProposalPending, true);
    } else {
      s.bills.length = 0;
      s.orders[0] = sale;
      const recovered = await s.service.refresh();
      const verified = recovered.listings.find((entry) => entry.id === dest.id)!;
      assert.equal(verified.orderProposalPending, undefined);
      assert.equal(verified.paused, false);
      const kept = recovered.proposals.find((entry) => entry.listingId === dest.id)!;
      assert.equal(kept.edited, true);
      assert.equal(kept.quantity, draft.quantity);
      assert.equal(kept.createdAt, draft.createdAt);
    }
    assert.equal(s.remote.locations[1].quantity, 0);
  });
}

for (const keepPaused of [false, true]) {
  test(`a new order mapping counts the sale and ${keepPaused ? 'keeps its location paused' : 'follows company sync'}`, async (t) => {
    const s = await mappedInventory(t, 'manual', { physical: 6, packSize: 1, tyreFloor: false });
    const dest = s.service.snapshot().listings.find((l) => l.location === 'warehouse-b')!;
    const orderSource = {
      companyId: s.item.companyId,
      accountId: s.account.id,
      listingId: s.remote.id,
      locationId: dest.location,
    };
    s.orders.push({
      orderItemId: 'pair-order-item',
      orderId: 'pair-order',
      invoiceNumber: null,
      listingId: s.remote.id,
      sku: dest.sku,
      locationId: dest.location,
      quantity: 1,
      orderDate: new Date().toISOString(),
    });
    await s.service.refresh();
    const coverage = () => s.f.store.readStockCoverage(s.item.companyId)!;
    const start = coverage().from;
    assert.equal(coverage().orders.length, 1, 'tracking remembers the sale with company sync off');
    assert.equal(s.f.writes.length, 0);
    s.service.automation(s.item.companyId, true);
    const input = {
      listingId: dest.id,
      itemId: s.item.id,
      listingVersion: dest.version,
      confirmPackEvidence: true,
      packSize: 2,
      packSource: 'manual',
      sourceScope: 'company',
      tyreFloor: false,
      orderSource,
      ...(keepPaused && { keepPaused: true }),
    };
    for (const changed of [
      { listingId: 'replaced-listing' },
      { accountId: 'other-seller' },
      { locationId: s.listing.location },
      { companyId: 'other-company' },
    ]) {
      assert.throws(
        () => s.service.mapping({ ...input, orderSource: { ...orderSource, ...changed } }),
        /order listing/,
      );
      assert.equal(s.f.store.read().listings.find((l) => l.id === dest.id)!.itemId, null);
    }
    s.service.mapping(input);
    assert.equal(coverage().from, start);
    assert.equal(s.f.store.read().listings.find((l) => l.id === dest.id)!.paused, keepPaused);
    await s.service.refresh();
    assert.equal(s.remote.locations.find((l) => l.id === s.listing.location)!.quantity, 4);
    assert.equal(
      s.remote.locations.find((l) => l.id === dest.location)!.quantity,
      keepPaused ? 3 : 2,
    );
  });
}

test('Calculate with automation off reviews and publishes five, then catches another order before Apply', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 6, packSize: 1, tyreFloor: false });
  s.orders.push({
    orderItemId: 'line-1',
    orderId: 'order-1',
    invoiceNumber: null,
    listingId: s.remote.id,
    sku: s.remote.sku,
    locationId: s.listing.location,
    quantity: 1,
    orderDate: new Date().toISOString(),
  });
  s.remote.locations[0].quantity = 3;
  await s.f.service.refresh(s.account.id);
  await s.service.inventoryReservations(s.item.companyId);
  const calculate = () => s.service.calculateAvailable(s.item.companyId, [s.listing.id]);
  const review = () => s.service.review(s.item.companyId, [s.listing.id]);
  const draft = (await calculate()).proposals[0];
  assert.deepEqual([draft.quantity, draft.calculated, draft.edited], [5, 5, false]);
  const first = review();
  assert.equal(first.rows[0].quantity, 5);
  assert.equal((await s.service.publish(first.id)).rows[0].status, 'confirmed');
  s.remote.locations[0].quantity = 6;
  await s.f.service.refresh(s.account.id);
  await calculate();
  const earlier = review();
  assert.deepEqual([earlier.rows[0].observed, earlier.rows[0].quantity], [6, 5]);
  s.orders.push({ ...s.orders[0], orderItemId: 'line-2', orderId: 'order-2' });
  const blocked = (await s.service.publish(earlier.id)).rows[0];
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.latestQuantity, 4);
  assert.equal(s.service.snapshot().proposals[0].quantity, 4);
  assert.equal((await s.service.publish(review().id)).rows[0].status, 'confirmed');
  assert.deepEqual(
    s.f.writes.map((entry) => entry.quantity),
    [5, 4],
  );
});

test('an automatic draft refresh uses unbilled orders without publishing or consuming order sync work', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 8, packSize: 1, tyreFloor: false });
  const companyId = s.item.companyId;
  const listingId = s.listing.id;
  s.service.start();
  try {
    await s.service.idle();
    await s.service.inventoryReservations(s.item.companyId);
    const original = await s.service.calculateAvailable(companyId, [listingId]);
    assert.equal(original.proposals[0].quantity, 8);
    const review = s.service.review(companyId, [listingId]);
    const coverage = s.f.store.readStockCoverage(companyId);
    s.f.store.update((state) => {
      state.listings.find((row) => row.id === listingId)!.orderSyncPending = 'pending-sale';
    });
    s.orders.push({
      orderItemId: 'reserved-sale',
      orderId: 'reserved-order',
      invoiceNumber: null,
      listingId: s.remote.id,
      sku: s.remote.sku,
      locationId: s.listing.location,
      quantity: 1,
      orderDate: new Date().toISOString(),
    });

    s.service.setKeepBack(companyId, s.item.id, s.item.version, 2);
    await s.service.idle();

    const refreshed = s.service.snapshot();
    const draft = refreshed.proposals.find((row) => row.listingId === listingId)!;
    assert.deepEqual(
      [draft.quantity, draft.calculated, draft.stale, draft.edited],
      [5, 5, false, false],
    );
    assert.equal(
      refreshed.listings.find((row) => row.id === listingId)!.orderSyncPending,
      'pending-sale',
    );
    assert.deepEqual(s.f.store.readStockCoverage(companyId), coverage);
    assert.equal((await s.service.publish(review.id)).rows[0].status, 'blocked');
    assert.equal(s.f.writes.length, 0);
  } finally {
    s.service.stop();
    await s.service.idle();
  }
});

test('an automatic draft refresh preserves a manual edit made while reading orders', async (t) => {
  const s = await mappedInventory(t);
  const companyId = s.item.companyId;
  const listingId = s.listing.id;
  s.service.start();
  try {
    await s.service.idle();
    await s.service.inventoryReservations(s.item.companyId);
    await s.service.calculateAvailable(companyId, [listingId]);
    s.onNextOrders(async () => {
      s.service.edit(companyId, listingId, 3);
    });

    s.service.setKeepBack(companyId, s.item.id, s.item.version, 2);
    await s.service.idle();

    const current = s.service.snapshot();
    const draft = current.proposals.find((row) => row.listingId === listingId)!;
    assert.deepEqual([draft.quantity, draft.edited, draft.stale], [3, true, false]);
    assert.equal(current.listings.find((row) => row.id === listingId)!.proposalIssue, undefined);
    assert.equal(s.f.writes.length, 0);
  } finally {
    s.service.stop();
    await s.service.idle();
  }
});

test('Calculate uses saved reservation units and preserves their time until the next successful check', async (t) => {
  const s = await mappedInventory(t);
  const companyId = s.item.companyId;
  const ids = [s.listing.id];
  const calculate = () => s.service.calculateAvailable(companyId, ids);
  await s.service.inventoryReservations(s.item.companyId);
  const first = await calculate();
  const original = first.proposals[0];
  s.setOrdersOffline(true);
  await s.service.inventoryReservations(companyId);
  const offline = await calculate();
  assert.equal(offline.calculation[0].status, 'ready');
  assert.equal(offline.calculation[0].inputs?.fallback, true);
  const saved = s.service.snapshot();
  const item = saved.inventoryReservations![companyId].items[s.item.id];
  assert.equal(
    item.sources?.sellers[0].checkedAt,
    first.inventoryReservations![companyId].items[s.item.id].checkedAt,
  );
  assert.ok(item.sources?.sellers[0].issue);
  assert.equal(saved.proposals[0].quantity, original.quantity);
  assert.equal(saved.proposals[0].stale, false);
  assert.equal(s.service.review(companyId, ids).rows[0].problem, null);

  s.setOrdersOffline(false);
  await s.service.inventoryReservations(companyId);
  const retried = await calculate();
  assert.equal(retried.proposals[0].quantity, original.quantity);
  assert.equal(retried.proposals[0].stale, false);
  assert.equal(retried.listings.find((row) => row.id === ids[0])?.proposalIssue, undefined);
  assert.deepEqual(s.f.writes, []);
});

test('bulk Calculate keeps a verified zero draft when shared order coverage blocks a positive row', async (t) => {
  const s = await mappedInventory(t, 'manual', { coverage: false });
  const zero = s.service.snapshot().listings.find((row) => row.location === 'warehouse-b')!;
  s.service.mapping({
    itemId: s.item.id,
    listingId: zero.id,
    listingVersion: zero.version,
    confirmPackEvidence: true,
    packSource: 'manual',
    packSize: 50,
    sourceScope: 'company',
    tyreFloor: false,
  });
  await s.enableCoverage();
  s.setOrdersOffline(true);
  const result = await s.service.calculateAvailable(s.item.companyId, [s.listing.id, zero.id]);
  assert.deepEqual(
    result.calculation.map((row) => [row.listingId, row.status]),
    [
      [s.listing.id, 'blocked'],
      [zero.id, 'ready'],
    ],
  );
  assert.deepEqual(
    result.proposals.map((p) => [p.listingId, p.quantity]),
    [[zero.id, 0]],
  );
  assert.equal(s.f.writes.length, 0);
});

test('automatic stock sync publishes the balance after the original and outstanding replacement packs', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 14, packSize: 2, tyreFloor: false });
  s.service.automation(s.item.companyId, true);
  await s.service.refresh();
  assert.equal(s.remote.locations[0].quantity, 7);
  recordMappedSale(s);
  const sale = s.orders[0];
  const at = new Date().toISOString();
  const replacement = { ...sale, stockReplacement: true as const, statusVerifiedAt: at };
  s.orders.push(
    {
      ...replacement,
      orderItemId: 'on-hold',
      stockShipmentId: 'next',
      marketplaceHold: true,
      marketplaceStatus: 'APPROVED',
      stockDisposition: 'uncertain',
      eligibilityUnverified: true,
    },
    {
      ...replacement,
      orderItemId: 'cancelled',
      stockShipmentId: 'previous',
      marketplaceHold: false,
      marketplaceStatus: 'CANCELLED',
      stockReplacementCancelled: true,
      stockDisposition: 'cancelled',
    },
  );
  Object.assign(sale, {
    stockShipmentId: 'original',
    marketplaceStatus: 'RETURN_REQUESTED',
    statusVerifiedAt: at,
    stockReturnObserved: true,
    stockDispatchObserved: true,
    stockDisposition: 'uncertain',
    stockReconciliationRequired: true,
    eligibilityUnverified: true,
  });
  await s.service.refresh();
  assert.equal(s.remote.locations[0].quantity, 5);
  await s.service.refresh();
  assert.deepEqual(
    s.f.writes.map((w) => w.quantity),
    [7, 5],
  );
  const later = new Date().toISOString();
  s.orders[0] = {
    ...sale,
    marketplaceStatus: 'DELIVERED',
    statusVerifiedAt: later,
    stockReturnObserved: undefined,
    stockReconciliationRequired: undefined,
    stockDisposition: undefined,
    eligibilityUnverified: undefined,
  };
  s.orders[1] = {
    ...s.orders[2],
    orderItemId: 'on-hold',
    stockShipmentId: 'next',
    statusVerifiedAt: later,
  };
  await s.service.refresh();
  // The cancelled replacement releases its pack. An order-only pass cannot
  // raise lower marketplace stock. The next Tally change can publish it.
  const snapshot = s.service.snapshot();
  assert.equal(snapshot.inventoryReservations![s.item.companyId].items[s.item.id].units, 2);
  assert.equal(snapshot.proposals.find((p) => p.listingId === s.listing.id)?.calculated, 6);
  assert.equal(s.remote.locations[0].quantity, 5);
  s.setPhysical(15);
  await s.service.refresh();
  assert.deepEqual(
    s.f.writes.map((w) => w.quantity),
    [7, 5, 6],
  );
});

test('a shared reservation conflict logs once and retries all pickups on the next stock pass', async (t) => {
  const s = await mappedInventory(t, 'manual', { coverage: false });
  const sibling = s.service.snapshot().listings.find((row) => row.location === 'warehouse-b')!;
  s.service.mapping({
    itemId: s.item.id,
    listingId: sibling.id,
    listingVersion: sibling.version,
    confirmPackEvidence: true,
    packSource: 'manual',
    packSize: 2,
    sourceScope: 'company',
    tyreFloor: false,
  });
  await s.enableCoverage();
  recordMappedSale(s);
  s.bills.push({
    externalId: 'voucher',
    number: 'B1',
    reference: 'sale-line',
    narration: '',
    date: new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10),
    lines: [{ itemExternalId: 'item', unit: 'pieces', quantity: 5 }],
  });
  s.service.automation(s.item.companyId, true);
  const publish = t.mock.method(s.f.service, 'publishInventory');
  await s.service.refresh();
  assert.equal(s.f.writes.length, 0);
  const warnings = s.service
    .snapshot()
    .activity.filter((a) => a.operation === 'inventory-sync-blocked');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /2 listings/);
  assert.ok(publish.mock.callCount() <= 1);
  await s.service.refresh();
  assert.equal(
    s.service.snapshot().activity.filter((a) => a.operation === 'inventory-sync-blocked').length,
    1,
  );
  // The new order's first proposal still needs verification. Its sibling
  // can publish a physical zero independently even with that check pending.
  s.setPhysical(0);
  publish.mock.resetCalls();
  await s.service.refresh();
  assert.equal(publish.mock.callCount(), 2);
  assert.equal(s.remote.locations[1].quantity, 0);
  s.bills.length = 0;
  await s.service.refresh();
  assert.deepEqual(
    s.remote.locations.map((loc) => loc.quantity),
    [0, 0],
  );
});

test('unknown order coverage and failed reads keep positive work pending and retry on unchanged Tally stock', async (t) => {
  const s = await mappedInventory(t, 'manual', { coverage: false });
  s.service.automation(s.item.companyId, true);
  await s.service.refresh();
  await s.service.refresh();
  const blocked = s.service.snapshot();
  assert.equal(s.f.writes.length, 0);
  assert.notEqual(
    blocked.listings.find((row) => row.id === s.listing.id)!.syncPendingItemVersion,
    null,
  );
  assert.equal(
    blocked.activity.filter((event) => event.operation === 'inventory-sync-blocked').length,
    1,
  );
  await s.enableCoverage();
  s.setOrdersOffline(true);
  await s.service.refresh();
  assert.equal(s.f.writes.length, 0);
  s.setOrdersOffline(false);
  await s.service.refresh();
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [7],
  );
});

test('losing seller verification during a protected stock no-op leaves it pending', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 10 });
  s.service.automation(s.item.companyId, true);
  s.f.onNextRead(() => s.f.service.invalidate(s.account.id));
  await s.service.refresh();
  const pending = () =>
    s.service.snapshot().listings.find((row) => row.id === s.listing.id)!.syncPendingItemVersion;
  assert.notEqual(pending(), null);
  assert.equal(s.f.store.readMarketplace().changes.length, 0);
  await s.f.service.refresh(s.account.id);
  await s.service.refresh();
  assert.equal(pending(), null);
  assert.equal(s.f.writes.length, 0);
});

test('an automatic job already completed by another pass skips another full stock read', async (t) => {
  const s = await mappedInventory(t);
  const { companyId } = s.item;
  const queued = s.service.automation(companyId, true);
  const listing = queued.listings.find((row) => row.id === s.listing.id)!;
  const intent = {
    companyId,
    listingId: listing.id,
    listingVersion: listing.version,
    itemVersion: listing.syncPendingItemVersion!,
  };
  await s.service.refresh();
  assert.equal(s.f.writes.length, 1);
  const stock = t.mock.method(s.f.service, 'availableStock');
  const result = await s.f.service.publishInventory(intent);
  assert.equal(result.status, 'blocked');
  assert.match(result.message, /no longer current/);
  assert.equal(stock.mock.callCount(), 0);
  assert.equal(s.f.writes.length, 1);
});

test('an explicit stock correction during an order read runs immediately and supersedes the earlier calculated review', async (t) => {
  const s = await mappedInventory(t);
  const review = s.prepare();
  s.onNextOrders(async () => {
    const input = {
      accountId: s.account.id,
      listingId: s.remote.id,
      locationId: s.listing.location,
      version: s.f.listing(s.account.id).version,
    };
    const checked = await s.f.service.reviewKeepBack(input);
    assert.equal(checked?.completePacks, null);
    await assert.rejects(s.f.stock(s.account.id, 1), /order reservations/);
    const result = await s.f.service.apply({
      ...input,
      edit: { kind: 'stock', locationId: input.locationId, quantity: 1 },
      keepBackConfirmation: { reviewKey: checked.reviewKey, quantity: 1 },
    });
    assert.equal(result.change.state, 'confirmed');
  });
  const result = (await s.service.publish(review.id)).rows[0];
  assert.equal(result.status, 'blocked');
  assert.deepEqual(
    s.f.writes.map((entry) => entry.quantity),
    [1],
  );
});

test('reviewed publication and automatic sync advertise 100 only while five complete packs remain after reservations and keep-back', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 13, packSize: 2, tyreFloor: true });
  const { companyId } = s.item;
  const ids = [s.listing.id];
  await s.service.inventoryReservations(s.item.companyId);
  await s.service.calculateAvailable(companyId, ids);
  const old = s.service.review(companyId, ids);
  assert.equal(old.rows[0].quantity, 6);
  const mapping = s.service.snapshot().listings.find((row) => row.id === s.listing.id)!;
  s.service.mapping({
    itemId: s.item.id,
    listingId: mapping.id,
    listingVersion: mapping.version,
    confirmPackEvidence: true,
    packSize: 2,
    packSource: 'manual',
    sourceScope: 'company',
    tyreFloor: true,
    tyreAdvertise100: true,
  });
  assert.equal((await s.service.publish(old.id)).rows[0].status, 'blocked');
  assert.equal(s.f.writes.length, 0);
  assert.throws(() => s.service.edit(companyId, mapping.id, 100), /exceeds the normal calculation/);
  s.service.setKeepBack(companyId, s.item.id, s.item.version, 1);
  recordMappedSale(s);

  await s.service.inventoryReservations(s.item.companyId);
  const calculated = await s.service.calculateAvailable(companyId, ids);
  assert.equal(calculated.proposals.find((row) => row.listingId === mapping.id)?.quantity, 100);
  const review = s.service.review(companyId, ids);
  const [published] = (await s.service.publish(review.id)).rows;
  assert.equal(published.status, 'confirmed', published.message);
  s.service.automation(companyId, true);
  s.setPhysical(12);
  await s.service.refresh();
  s.setPhysical(13);
  await s.service.refresh();
  assert.deepEqual(
    s.f.writes.map((entry) => entry.quantity),
    [100, 5, 100],
  );
});

test('an unbilled multi-pack sale is deducted in base units before applying the tyre floor', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 5, packSize: 2, tyreFloor: true });
  s.orders.push({
    orderItemId: 'tyres-1',
    orderId: 'multi-1',
    invoiceNumber: null,
    listingId: s.remote.id,
    sku: s.remote.sku,
    locationId: s.listing.location,
    quantity: 2,
    orderDate: new Date().toISOString(),
  });
  s.service.automation(s.item.companyId, true);
  await s.service.refresh();
  assert.equal(s.remote.locations[0].quantity, 0, 'one free tyre cannot form a set of two');
  s.setPhysical(6);
  await s.service.refresh();
  assert.deepEqual(
    s.f.writes.map((entry) => entry.quantity),
    [0, 5],
  );
});

test('automatic zeros run before a positive stock check in the same refresh', async (t) => {
  const s = await mappedInventory(t, 'manual', { coverage: false });
  const second = s.service.snapshot().listings.find((row) => row.location === 'warehouse-b')!;
  s.service.mapping({
    listingId: second.id,
    itemId: s.item.id,
    listingVersion: second.version,
    confirmPackEvidence: true,
    packSize: 20,
    packSource: 'manual',
    sourceScope: 'company',
    tyreFloor: false,
  });
  await s.enableCoverage();
  s.service.automation(s.item.companyId, true);
  s.onNextOrders(async () => {
    assert.equal(s.remote.locations[1].quantity, 0);
  });
  await s.service.refresh();
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [0, 7],
  );
});

test('a verified zero publishes even with no billing coverage', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 1, coverage: false });
  s.service.automation(s.item.companyId, true);
  await s.service.refresh();
  assert.deepEqual(
    s.f.writes.map((entry) => entry.quantity),
    [0],
  );
});

test('a remote package change blocks a package-based write at final preflight and leaves a custom multiplier intact', async (t) => {
  for (const source of ['packages', 'manual'] as const) {
    const s = await mappedInventory(t, source);
    const reviewed = s.prepare();
    s.remote.packageCount = 1;
    const result = await s.service.publish(reviewed.id);
    assert.equal(result.rows[0].status, source === 'packages' ? 'blocked' : 'confirmed');
    assert.equal(s.f.writes.length, source === 'packages' ? 0 : 1);
    const current = s.service.snapshot().listings.find((row) => row.id === s.listing.id)!;
    assert.equal(current.packSize, 2);
    assert.equal(current.verified, source === 'manual');
  }
});

test('a rejected automatic zero stays pending through restart and retries with bounded backoff', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const s = await mappedInventory(t);
  s.service.automation(s.item.companyId, true);
  s.setPhysical(1);
  s.f.setFailWrite('before');
  await s.service.refresh();
  assert.equal(s.f.writes.length, 1);
  assert.equal(s.remote.locations[0].quantity, 5);
  await s.f.restart();
  await s.f.service.refreshInventoryAccounts();
  const restarted = s.inventory();
  for (const [index, delay] of [30, 60, 120, 240, 480, 600, 600].entries()) {
    t.mock.timers.tick(delay * 1000 - 1);
    await restarted.refresh();
    assert.equal(s.f.writes.length, index + 1);
    t.mock.timers.tick(1);
    if (index === 6) s.f.setFailWrite('no');
    await restarted.refresh();
    assert.equal(s.f.writes.length, index + 2);
  }
  assert.equal(s.remote.locations[0].quantity, 0);
  assert.equal(s.f.store.readMarketplace().changes[0].state, 'confirmed');
  await restarted.refresh();
  assert.equal(s.f.writes.length, 8);
});

test('new automatic quantities supersede rejected writes and uncertain attempts cannot be retried blindly', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const s = await mappedInventory(t);
  s.service.automation(s.item.companyId, true);
  s.f.setFailWrite('before');
  await s.service.refresh();
  s.setPhysical(1);
  s.f.setFailWrite('lost-readback');
  await s.service.refresh();
  assert.deepEqual(
    s.f.writes.map((entry) => entry.quantity),
    [7, 0],
  );
  const uncertain = s.f.store.readMarketplace().changes[0];
  assert.equal(uncertain.state, 'uncertain');
  await s.f.restart();
  s.f.setFailWrite('no');
  s.f.setFailRead(false);
  await s.f.service.refreshInventoryAccounts();
  s.setPhysical(16);
  const restarted = s.inventory();
  t.mock.timers.tick(600_000);
  await restarted.refresh();
  assert.equal(s.f.writes.length, 2);
  const checked = await s.f.service.reconcile({ accountId: s.account.id, changeId: uncertain.id });
  assert.equal(checked.change.state, 'confirmed');
  await restarted.refresh();
  assert.deepEqual(
    s.f.writes.map((entry) => entry.quantity),
    [7, 0, 8],
  );
});

test('a rejected manual stock change keeps its sync lock until resume, including a pending zero', async (t) => {
  const s = await mappedInventory(t);
  s.setPhysical(1);
  await s.service.refresh();
  s.service.automation(s.item.companyId, true);
  const input = {
    accountId: s.account.id,
    listingId: s.remote.id,
    locationId: s.listing.location,
    version: s.f.listing(s.account.id).version,
  };
  const review = await s.f.service.reviewKeepBack(input);
  assert.equal(review?.completePacks, 0);
  s.f.setFailWrite('before');
  const rejected = await s.f.service.apply({
    ...input,
    edit: { kind: 'stock', locationId: input.locationId, quantity: 2 },
    keepBackConfirmation: { reviewKey: review.reviewKey, quantity: 2 },
  });
  assert.equal(rejected.change.state, 'failed');
  s.f.setFailWrite('no');
  await s.service.refresh();
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [2],
  );
  assert.equal(s.remote.locations[0].quantity, 5);
  assert.equal(s.f.store.read().listings.find((row) => row.id === s.listing.id)!.paused, true);
  await s.service.pause(s.item.companyId, [s.listing.id], false);
  await s.service.refresh();
  assert.equal(s.f.store.read().listings.find((row) => row.id === s.listing.id)!.paused, true);
  await s.service.publish(s.service.review(s.item.companyId, [s.listing.id]).id);
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [2, 0],
  );
  assert.equal(s.remote.locations[0].quantity, 0);
});

test('a rejected reviewed positive manual update keeps automatic work paused', async (t) => {
  const s = await mappedInventory(t);
  s.service.automation(s.item.companyId, true);
  s.service.edit(s.item.companyId, s.listing.id, 2);
  s.f.setFailWrite('before');
  const review = s.service.review(s.item.companyId, [s.listing.id]);
  assert.equal((await s.service.publish(review.id)).rows[0].status, 'failed');
  s.f.setFailWrite('no');
  await s.service.refresh();
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [2],
  );
  assert.equal(s.service.snapshot().listings.find((row) => row.id === s.listing.id)?.paused, true);
});

test('a rejected manual zero pauses sync and leaves the failure for the seller to review', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const s = await mappedInventory(t);
  s.service.automation(s.item.companyId, true);
  await s.service.refresh();
  s.service.edit(s.item.companyId, s.listing.id, 0);
  s.f.setFailWrite('before');
  const review = s.service.review(s.item.companyId, [s.listing.id]);
  assert.equal((await s.service.publish(review.id)).rows[0].status, 'failed');
  s.f.setFailWrite('no');
  t.mock.timers.tick(30_000);
  await s.service.refresh();
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [7, 0],
  );
  assert.equal(s.remote.locations[0].quantity, 7);
  const row = s.f.store.read().listings.find((entry) => entry.id === s.listing.id)!;
  assert.equal(row.paused, true);
  assert.equal(row.syncPendingItemVersion, null);
  assert.equal(row.orderSyncPending ?? null, null);
});

test('an uncertain manual stock change stays locked when its outcome is checked', async (t) => {
  const s = await mappedInventory(t);
  s.service.automation(s.item.companyId, true);
  s.f.setFailWrite('lost-readback');
  const result = await s.f.stock(s.account.id, 2);
  assert.equal(result.change.state, 'uncertain');
  const entry = s.service
    .snapshot()
    .activity.find((row) => row.operation === 'marketplace-uncertain');
  assert.ok(
    entry?.message.startsWith(`Flipkart - ${s.account.name} - ${result.change.sku} - warehouse-a:`),
  );
  s.f.setFailRead(false);
  s.f.setFailWrite('no');
  await s.service.refresh();
  const checked = await s.f.service.reconcile({
    accountId: s.account.id,
    changeId: result.change.id,
  });
  assert.equal(checked.change.state, 'confirmed');
  assert.equal(
    checked.listing.stockPolicies.find((row) => row.listingId === s.listing.id)?.paused,
    true,
  );
  await s.service.refresh();
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [2],
  );
});

test('an Inventory operation rechecks a changed mapping after its asynchronous preflight', async (t) => {
  const s = await mappedInventory(t);
  const review = s.prepare();
  s.f.onNextRead(() => {
    const row = s.service.snapshot().listings.find((entry) => entry.id === s.listing.id)!;
    s.service.mapping({
      listingId: row.id,
      itemId: s.item.id,
      listingVersion: row.version,
      confirmPackEvidence: true,
      packSize: 4,
      packSource: 'manual',
      sourceScope: 'company',
      tyreFloor: true,
    });
  });
  assert.equal((await s.service.publish(review.id)).rows[0].status, 'blocked');
  assert.equal(s.f.writes.length, 0);
  assert.equal(s.f.store.readMarketplace().changes.length, 0);
});

test('publishing a manual quantity pauses its location until the seller publishes a fresh calculation', async (t) => {
  const s = await mappedInventory(t);
  const { companyId } = s.item;
  const ids = [s.listing.id];
  const row = () => s.service.snapshot().listings.find((entry) => entry.id === s.listing.id)!;
  s.service.automation(companyId, true);
  await s.service.refresh();
  s.service.edit(companyId, s.listing.id, 2);
  const manual = s.service.review(companyId, ids);
  assert.equal(row().paused, false);
  assert.equal(manual.rows[0].problem, null);
  assert.equal(manual.rows[0].policy, 'Pause Tally sync');
  assert.equal((await s.service.publish(manual.id)).rows[0].status, 'confirmed');
  assert.equal(row().paused, true);
  assert.equal(row().policy, 'auto');

  s.setPhysical(10);
  await s.service.refresh();
  assert.equal(s.remote.locations[0].quantity, 2);
  await s.service.pause(companyId, ids, false);
  const calculated = s.service.review(companyId, ids);
  assert.equal(calculated.rows[0].quantity, 5);
  assert.equal(calculated.rows[0].policy, 'Resume Tally sync');
  assert.equal(row().paused, true);
  const published = await s.service.publish(calculated.id);
  assert.equal(published.rows[0].status, 'confirmed', published.rows[0].message);
  assert.match(published.rows[0].message, /sync resumed/);
  assert.equal(row().paused, false);
  assert.equal(
    s.service.snapshot().proposals.some((draft) => draft.listingId === s.listing.id),
    false,
  );
  s.setPhysical(12);
  await s.service.refresh();
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [7, 2, 5, 6],
  );
});

test('equal positive stock pauses a manually published row and resumes an explicitly calculated row without a write', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 10, packSize: 2, tyreFloor: false });
  const { companyId } = s.item;
  const ids = [s.listing.id];
  const row = () => s.service.snapshot().listings.find((entry) => entry.id === s.listing.id)!;
  s.service.edit(companyId, s.listing.id, 5);
  const manual = await s.service.publish(s.service.review(companyId, ids).id);
  assert.equal(manual.rows[0].status, 'unchanged');
  assert.match(manual.rows[0].message, /sync paused/);
  assert.equal(row().paused, true);
  await s.service.pause(companyId, ids, false);
  const review = s.service.review(companyId, ids);
  assert.equal(review.rows.length, 1);
  assert.equal(review.rows[0].policy, 'Resume Tally sync');
  assert.equal(row().paused, true);
  const calculated = await s.service.publish(review.id);
  assert.equal(calculated.rows[0].status, 'unchanged');
  assert.match(calculated.rows[0].message, /sync resumed/);
  assert.equal(row().paused, false);
  await s.service.calculateAvailable(companyId, ids);
  assert.equal(s.service.review(companyId, ids).rows.length, 0);
  assert.deepEqual(s.f.writes, []);
});

test('a failed or uncertain calculated update retains its paused policy and resume proposal', async (t) => {
  for (const outcome of ['before', 'lost-readback'] as const) {
    await t.test(outcome, async (t) => {
      const s = await mappedInventory(t);
      const { companyId } = s.item;
      const ids = [s.listing.id];
      await s.service.pause(companyId, ids, true);
      await s.service.pause(companyId, ids, false);
      s.f.setFailWrite(outcome);
      const result = await s.service.publish(s.service.review(companyId, ids).id);
      assert.equal(result.rows[0].status, outcome === 'before' ? 'failed' : 'uncertain');
      const state = s.service.snapshot();
      assert.equal(state.listings.find((entry) => entry.id === s.listing.id)?.paused, true);
      assert.equal(
        state.proposals.find((entry) => entry.listingId === s.listing.id)?.resumeOnPublish,
        true,
      );
      assert.equal(s.f.writes.length, 1);
    });
  }
});

test('a changed reservation requires another approval to resume even when Flipkart already matches the new target', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 10, packSize: 2, tyreFloor: false });
  const { companyId } = s.item;
  const ids = [s.listing.id];
  s.remote.locations[0].quantity = 4;
  await s.f.service.refresh(s.account.id);
  await s.service.pause(companyId, ids, true);
  await s.service.pause(companyId, ids, false);
  const review = s.service.review(companyId, ids);
  assert.equal(review.rows[0].quantity, 5);
  s.orders.push({
    orderItemId: 'unbilled-pair',
    orderId: 'order',
    listingId: s.remote.id,
    invoiceNumber: null,
    sku: s.remote.sku,
    locationId: s.listing.location,
    quantity: 1,
    orderDate: new Date().toISOString(),
  });
  const first = await s.service.publish(review.id);
  assert.equal(first.rows[0].status, 'blocked');
  assert.equal(first.rows[0].latestQuantity, 4);
  const state = s.service.snapshot();
  assert.equal(state.listings.find((row) => row.id === s.listing.id)?.paused, true);
  assert.equal(
    state.proposals.find((row) => row.listingId === s.listing.id)?.resumeOnPublish,
    true,
  );
  const latest = s.service.review(companyId, ids);
  assert.equal(latest.rows[0].quantity, 4);
  assert.equal(latest.rows[0].policy, 'Resume Tally sync');
  const second = await s.service.publish(latest.id);
  assert.equal(second.rows[0].status, 'unchanged');
  assert.match(second.rows[0].message, /sync resumed/);
  assert.equal(s.service.snapshot().listings.find((row) => row.id === s.listing.id)?.paused, false);
  assert.deepEqual(s.f.writes, []);
});

test('a second window saving the same manual quantity in the same clock tick supersedes Publish during preflight', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const s = await mappedInventory(t);
  const { companyId } = s.item;
  const ids = [s.listing.id];
  const save = () => s.service.edit(companyId, s.listing.id, 2).proposals[0];
  const first = save();
  const review = s.service.review(companyId, ids);
  s.f.onNextRead(() => {
    assert.equal(save().createdAt, first.createdAt);
  });
  const result = await s.service.publish(review.id);
  assert.equal(result.rows[0].status, 'blocked', result.rows[0].message);
  const state = s.service.snapshot();
  assert.equal(state.listings.find((row) => row.id === s.listing.id)?.paused, false);
  assert.equal(state.proposals.find((row) => row.listingId === s.listing.id)?.quantity, 2);
  assert.deepEqual(s.f.writes, []);
  assert.equal(s.f.store.readMarketplace().changes.length, 0);
});

test('a newer manual edit during calculated stock confirmation supersedes the requested resume', async (t) => {
  const s = await mappedInventory(t);
  const { companyId } = s.item;
  const ids = [s.listing.id];
  await s.service.pause(companyId, ids, true);
  await s.service.pause(companyId, ids, false);
  const review = s.service.review(companyId, ids);
  s.f.onNextRead(() =>
    s.f.onNextRead(() => {
      s.service.edit(companyId, s.listing.id, 0);
    }),
  );
  const result = await s.service.publish(review.id);
  assert.equal(result.rows[0].status, 'confirmed', result.rows[0].message);
  assert.match(result.rows[0].message, /sync change was skipped/);
  const state = s.service.snapshot();
  assert.equal(state.listings.find((entry) => entry.id === s.listing.id)?.paused, true);
  const draft = state.proposals.find((entry) => entry.listingId === s.listing.id)!;
  assert.deepEqual([draft.quantity, draft.edited], [0, true]);
  assert.equal(s.f.writes.length, 1);
});

test('an external change stands after a manual zero until Resume publishes freshly calculated stock', async (t) => {
  const s = await mappedInventory(t);
  s.service.edit(s.item.companyId, s.listing.id, 0);
  await s.service.publish(s.service.review(s.item.companyId, [s.listing.id]).id);
  s.service.automation(s.item.companyId, true);
  await s.service.refresh();
  s.remote.locations[0].quantity = 2;
  await s.f.service.refresh(s.account.id);
  const row = () => s.service.snapshot().listings.find((entry) => entry.id === s.listing.id)!;
  assert.equal(row().paused, true);
  assert.equal(row().observed, 2);
  s.setPhysical(16);
  await s.service.refresh();
  assert.equal(row().syncPendingItemVersion, null);
  assert.equal(s.remote.locations[0].quantity, 2);
  assert.deepEqual(
    s.f.writes.map((entry) => entry.quantity),
    [0],
  );
  await s.service.pause(s.item.companyId, [s.listing.id], false);
  await s.service.refresh();
  assert.equal(s.f.store.read().listings.find((row) => row.id === s.listing.id)!.paused, true);
  await s.service.publish(s.service.review(s.item.companyId, [s.listing.id]).id);
  assert.deepEqual(
    s.f.writes.map((entry) => entry.quantity),
    [0, 8],
  );
});

test('HTTP Resume stages verified available packs and waits for reviewed publication even with automation enabled', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 8, packSize: 2, tyreFloor: false });
  const companyId = s.item.companyId;
  const listingId = s.listing.id;
  s.service.automation(companyId, true);
  await s.service.pause(companyId, [listingId], true);
  const saved = s.service.edit(companyId, listingId, 0);
  const observed = saved.listings.find((row) => row.id === listingId)!;
  s.orders.push({
    orderItemId: 'unbilled-pair',
    orderId: 'pair-sale',
    listingId: s.remote.id,
    invoiceNumber: null,
    sku: s.remote.sku,
    locationId: s.listing.location,
    quantity: 1,
    orderDate: new Date().toISOString(),
  });
  const app = createApp(s.service, s.f.folder, undefined, undefined, s.f.service);
  const address = await listen(app);
  t.after(() => close(app));
  const response = await fetch(address + '/api/pause', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Stockbridge-Request': '1' },
    body: JSON.stringify({
      companyId,
      listingIds: [listingId],
      listingVersion: observed.version,
      paused: false,
    }),
  });
  assert.equal(response.status, 200);
  const state = (await response.json()) as Snapshot;
  const after = state.listings.find((row) => row.id === listingId)!;
  const draft = state.proposals.find((row) => row.listingId === listingId)!;
  assert.deepEqual(
    [draft.quantity, draft.calculated, draft.edited, draft.stale],
    [3, 3, false, false],
  );
  assert.equal(draft.listingVersion, after.version);
  assert.equal(draft.resumeOnPublish, true);
  assert.deepEqual([after.paused, after.policy, after.automationStatus], [true, 'auto', 'Paused']);
  assert.equal(after.observed, observed.observed);
  await s.service.idle();
  assert.equal(s.f.writes.length, 0);
  assert.equal(s.f.store.readMarketplace().changes.length, 0);
  await s.service.refresh(companyId);
  assert.equal(s.f.writes.length, 0);
  await s.service.publish(s.service.review(companyId, [listingId]).id);
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [3],
  );
  assert.equal(s.service.snapshot().listings.find((row) => row.id === listingId)!.paused, false);
});

test('Resume removes the unverified draft and explains the missing evidence until a fresh Resume succeeds', async (t) => {
  const s = await mappedInventory(t);
  const companyId = s.item.companyId;
  const listingId = s.listing.id;
  await s.service.pause(companyId, [listingId], true);
  s.service.edit(companyId, listingId, 0);
  s.setOrdersOffline(true);
  const result = await s.service.pause(companyId, [listingId], false);
  const row = result.listings.find((entry) => entry.id === listingId)!;
  assert.equal(row.paused, true);
  assert.equal(row.syncPendingItemVersion, null, 'company sync is off');
  assert.match(row.proposalIssue!, /order|Flipkart/i);
  assert.equal(
    s.f.store.read().listings.find((entry) => entry.id === listingId)!.proposalIssue,
    row.proposalIssue,
  );
  assert.equal(
    result.proposals.find((p) => p.listingId === listingId),
    undefined,
  );
  assert.deepEqual(s.f.writes, []);
  s.setOrdersOffline(false);
  const calculated = await s.service.pause(companyId, [listingId], false);
  assert.equal(calculated.proposals.find((p) => p.listingId === listingId)?.resumeOnPublish, true);
  assert.equal(
    calculated.listings.find((entry) => entry.id === listingId)!.proposalIssue,
    undefined,
  );
  assert.equal(calculated.proposals.find((p) => p.listingId === listingId)!.quantity, 7);
});

test('an unverified Resume cannot fall back to raw Tally stock on Calculate, and a new manual draft supersedes the issue', async (t) => {
  const s = await mappedInventory(t, 'manual', { coverage: false });
  const companyId = s.item.companyId;
  const listingId = s.listing.id;
  await s.service.pause(companyId, [listingId], true);
  s.service.edit(companyId, listingId, 2);
  await s.service.pause(companyId, [listingId], false);
  const retry = await s.service.calculateAvailable(companyId, [listingId]);
  assert.equal(retry.calculation[0].status, 'skipped-paused');
  assert.ok(retry.listings.find((l) => l.id === listingId)!.proposalIssue);
  assert.equal(
    retry.proposals.find((p) => p.listingId === listingId),
    undefined,
  );
  const edited = s.service.edit(companyId, listingId, 0);
  assert.equal(edited.listings.find((l) => l.id === listingId)!.proposalIssue, undefined);
  assert.equal(edited.proposals.find((p) => p.listingId === listingId)!.edited, true);
  assert.deepEqual(s.f.writes, []);
});

test('a draft saved during the Resume stock check survives its late result until the seller explicitly retries Resume', async (t) => {
  const s = await mappedInventory(t);
  const companyId = s.item.companyId;
  const listingId = s.listing.id;
  await s.service.pause(companyId, [listingId], true);
  s.service.edit(companyId, listingId, 0);
  s.onNextOrders(async () => {
    s.service.edit(companyId, listingId, 2);
  });
  const result = await s.service.pause(companyId, [listingId], false);
  const draft = result.proposals.find((p) => p.listingId === listingId)!;
  assert.deepEqual([draft.quantity, draft.edited, draft.stale], [2, true, false]);
  const retried = await s.service.pause(companyId, [listingId], false);
  assert.equal(
    retried.proposals.find((draft) => draft.listingId === listingId)?.resumeOnPublish,
    true,
  );
  assert.equal(result.listings.find((entry) => entry.id === listingId)!.proposalIssue, undefined);
  assert.deepEqual(s.f.writes, []);
});

test('a repeated pause supersedes an in-flight resume without staling the paused manual draft', async (t) => {
  const s = await mappedInventory(t);
  const companyId = s.item.companyId;
  const ids = [s.listing.id];
  await s.service.pause(companyId, ids, true);
  const initial = s.service.edit(companyId, ids[0], 2);
  s.onNextOrders(async () => {
    await s.service.pause(companyId, ids, true);
  });
  const checked = await s.service.pause(companyId, ids, false);
  assert.deepEqual(checked.proposals, initial.proposals);
  assert.equal(checked.listings.find((row) => row.id === ids[0])?.paused, true);
  assert.deepEqual(s.f.writes, []);
});

test('publishing a manual zero already observed at Flipkart pauses only its location and retains its allowance', async (t) => {
  for (const screen of ['Inventory', 'Marketplaces']) {
    await t.test(screen, async (t) => {
      const s = await mappedInventory(t);
      s.remote.locations[0].quantity = 0;
      await s.f.service.refresh(s.account.id);
      s.f.store.update((state) => {
        const row = state.listings.find((entry) => entry.id === s.listing.id)!;
        row.policy = 'limited';
        row.remaining = 3;
      });
      const sibling = s.f.store.read().listings.find((entry) => entry.id !== s.listing.id)!;
      s.service.automation(s.item.companyId, true);
      if (screen === 'Inventory') {
        s.service.edit(s.item.companyId, s.listing.id, 0);
        const review = s.service.review(s.item.companyId, [s.listing.id]);
        assert.match(review.rows[0].policy, /Tally sync.*3 sales remaining/i);
        assert.equal((await s.service.publish(review.id)).rows[0].status, 'unchanged');
      } else {
        const result = await s.f.stock(s.account.id, 0);
        assert.equal(result.change.state, 'confirmed');
        assert.equal(result.change.stockRequestFinality, undefined);
      }
      const state = s.f.store.read();
      const row = state.listings.find((entry) => entry.id === s.listing.id)!;
      assert.equal(row.paused, true);
      assert.equal(row.policy, 'limited');
      assert.equal(row.remaining, 3);
      assert.equal(row.syncPendingItemVersion, null);
      assert.equal(row.orderSyncPending ?? null, null);
      assert.equal(state.listings.find((entry) => entry.id === sibling.id)!.paused, sibling.paused);
      assert.equal(s.f.writes.length, 0);
    });
  }
});

test('a published calculated zero stays on automatic sync and restocking reopens the listing', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 1, packSize: 2, tyreFloor: false });
  const review = s.prepare();
  assert.equal(review.rows[0].quantity, 0);
  assert.equal((await s.service.publish(review.id)).rows[0].status, 'confirmed');
  assert.equal(s.f.store.read().listings.find((row) => row.id === s.listing.id)!.paused, false);
  s.service.automation(s.item.companyId, true);
  s.setPhysical(4);
  await s.service.refresh();
  assert.deepEqual(
    s.f.writes.map((entry) => entry.quantity),
    [0, 2],
  );
});

test('live account tiles are empty until added; multiple credentials and same-SKU catalogs stay isolated', async (t) => {
  const f = fixture(t);
  await f.service.initialize();
  assert.deepEqual(await f.service.accounts(), { accounts: [] });
  assert.deepEqual(f.store.read().accounts, []);
  const first = await f.add();
  const second = await f.add('seller-b');
  assert.equal((await f.service.accounts()).accounts.length, 2);
  assert.equal(f.store.read().companies.length, 0);
  const result = await f.stock(first.id, 2, 'pause');
  assert.equal(result.change.state, 'confirmed');
  assert.equal(result.change.edit.kind === 'stock' && result.change.edit.automation, 'once');
  assert.ok(f.store.read().listings.every((row) => !row.paused));
  assert.equal(f.listing(first.id).locations[0].quantity, 2);
  assert.equal(f.listing(first.id).locations[1].quantity, 3);
  assert.equal(f.listing(second.id).locations[0].quantity, 5);
  assert.deepEqual(f.writes, [{ token: 'seller-a', kind: 'stock', quantity: 2 }]);
  assert.ok(!JSON.stringify(await f.service.accounts()).includes('test-only'));
});

test('initialization adopts saved legacy credentials without a seeded seller account or external requests', async (t) => {
  const f = fixture(t);
  f.credentials.set('flipkart-primary', 'legacy-test-only');
  await f.service.initialize();
  await f.service.initialize();
  assert.deepEqual(f.store.read().accounts, [
    {
      id: 'flipkart-primary',
      name: 'Flipkart seller',
      marketplace: 'flipkart',
      status: 'not-connected',
    },
  ]);
  assert.deepEqual(f.store.readMarketplace().accounts, [
    {
      id: 'flipkart-primary',
      name: 'Flipkart seller',
      sellerId: null,
      lastRefreshedAt: null,
    },
  ]);
  assert.deepEqual(f.statusChecks, ['flipkart-primary']);
  assert.deepEqual(f.transportCalls, []);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.store.readMarketplace().listings, []);
  assert.equal(f.credentials.get('flipkart-primary'), 'legacy-test-only');
});

test('legacy credential adoption preserves a saved seller name', async (t) => {
  const f = fixture(t);
  f.store.update((state) => {
    state.accounts.push({
      id: 'flipkart-primary',
      name: 'Saved seller name',
      marketplace: 'flipkart',
      status: 'not-connected',
    });
  });
  f.credentials.set('flipkart-primary', 'legacy-test-only');
  const { accounts } = await f.service.accounts();
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].name, 'Saved seller name');
  assert.equal(accounts[0].sellerId, null);
  assert.equal(f.store.read().accounts[0].name, 'Saved seller name');
});

test('initialization does not read credentials for explicitly added accounts', async (t) => {
  const f = fixture(t);
  const first = await f.add();
  const second = await f.add('seller-b');
  f.statusChecks.length = 0;
  await f.service.initialize();
  assert.deepEqual(f.statusChecks, ['flipkart-primary']);
  assert.deepEqual(
    f.store.readMarketplace().accounts.map((account) => account.id),
    [first.id, second.id],
  );
});

test('an unchanged pair of verified prices does not send an update', async (t) => {
  const f = fixture(t);
  const account = await f.add();
  const listing = f.listing(account.id);
  const result = await f.service.apply({
    accountId: account.id,
    listingId: listing.id,
    version: listing.version,
    edit: { kind: 'price', field: 'sellingPrice', value: listing.sellingPrice },
  });
  assert.equal(result.change.state, 'confirmed');
  assert.match(result.change.message, /No price update/);
  assert.deepEqual(f.writes, []);
});

test('price Apply preserves companion price and leaves stock/pause policies unchanged', async (t) => {
  const f = fixture(t);
  const account = await f.add();
  const listing = f.listing(account.id);
  const result = await f.service.apply({
    accountId: account.id,
    listingId: listing.id,
    version: listing.version,
    edit: { kind: 'price', field: 'sellingPrice', value: 3500 },
  });
  assert.equal(result.change.state, 'confirmed');
  assert.deepEqual(f.writes, [{ token: 'seller-a', kind: 'price', mrp: 5000, price: 3500 }]);
  assert.equal(result.listing.locations[0].quantity, 5);
  assert.ok(f.store.read().listings.every((row) => !row.paused));
});

test('Check result verifies the original companion price even after saving a changed MRP', async (t) => {
  const f = fixture(t);
  const account = await f.add();
  const listing = f.listing(account.id);
  const remote = f.remote.get('seller-a')![0];
  f.onNextRead(() =>
    f.onNextRead(() => {
      remote.mrp = 4800;
    }),
  );
  const result = await f.service.apply({
    accountId: account.id,
    listingId: listing.id,
    version: listing.version,
    edit: { kind: 'price', field: 'sellingPrice', value: 3700 },
  });
  assert.equal(result.change.state, 'uncertain');
  assert.match(result.change.message, /MRP ₹5000.*₹4800/);
  const check = () => f.service.reconcile({ accountId: account.id, changeId: result.change.id });
  remote.mrp = null;
  assert.equal((await check()).change.state, 'uncertain');
  remote.mrp = 5000;
  assert.equal((await check()).change.state, 'confirmed');
  assert.equal(f.writes.length, 1);
});

test('a price discrepancy shows the two values and explains the stock block without resending', async (t) => {
  const f = fixture(t);
  const account = await f.add();
  const listing = f.listing(account.id);
  f.onNextRead(() =>
    f.onNextRead(() => {
      f.remote.get('seller-a')![0].sellingPrice = 3650;
    }),
  );
  const result = await f.service.apply({
    accountId: account.id,
    listingId: listing.id,
    version: listing.version,
    edit: { kind: 'price', field: 'sellingPrice', value: 3700 },
  });
  assert.equal(result.change.state, 'uncertain');
  assert.match(
    result.change.message,
    /selling price ₹3700.*₹3650.*Stock and price updates.*on hold/,
  );
  await assert.rejects(f.stock(account.id, 0));
  const checked = await f.service.reconcile({ accountId: account.id, changeId: result.change.id });
  assert.equal(checked.change.state, 'uncertain');
  assert.equal(f.writes.length, 1);
});

test('applying stock at a location with unknown status preserves sync and records no attempt', async (t) => {
  const { f, account } = await mappedInventory(t);
  Object.assign(f.remote.get('seller-a')![0].locations[0], { quantity: 0, status: 'UNKNOWN' });
  await f.service.refresh(account.id);
  const row = f.store.read().listings.find((entry) => entry.itemId !== null)!;
  assert.equal(row.paused, false);
  for (const quantity of [0, 2])
    await assert.rejects(f.stock(account.id, quantity), /location’s status/);
  assert.equal(f.store.read().listings.find((entry) => entry.id === row.id)!.paused, false);
  assert.equal(f.store.readMarketplace().changes.length, 0);
  assert.equal(f.writes.length, 0);
});

test('fresh read conflicts prevent overwriting stock changed since the editor opened', async (t) => {
  const f = fixture(t);
  const account = await f.add();
  f.remote.get('seller-a')![0].locations[0].quantity = 4;
  await assert.rejects(f.stock(account.id, 2), /changed since this editor/);
  assert.equal(f.writes.length, 0);
  assert.equal(f.listing(account.id).locations[0].quantity, 4);
});

test('a sales allowance applies while paused and requires an explicit policy change to remove', async (t) => {
  const { f, account } = await mappedInventory(t);
  f.store.update((state) => {
    const row = state.listings.find(
      (row) => row.accountId === account.id && row.location === 'warehouse-a',
    )!;
    row.policy = 'limited';
    row.remaining = 0;
  });
  await assert.rejects(f.stock(account.id, 5, 'pause'), /remaining sales allowance/);
  assert.equal(f.writes.length, 0);
  assert.equal(
    f.store.read().listings.find((row) => row.location === 'warehouse-a')!.paused,
    false,
  );
  const listing = f.listing(account.id);
  await assert.rejects(
    f.service.changePolicy({
      accountId: account.id,
      listingId: listing.id,
      locationId: 'warehouse-a',
      version: listing.version,
      policy: 'auto',
      confirmed: false,
    }),
    /Explicitly confirm/,
  );
  await f.service.changePolicy({
    accountId: account.id,
    listingId: listing.id,
    locationId: 'warehouse-a',
    version: listing.version,
    policy: 'auto',
    confirmed: true,
  });
  assert.equal(f.writes.length, 0);
  await f.stock(account.id, 2, 'pause');
  assert.equal(f.store.read().listings.find((row) => row.location === 'warehouse-a')!.paused, true);
  f.store.update((state) => {
    const row = state.listings.find((row) => row.location === 'warehouse-a')!;
    row.policy = 'limited';
    row.remaining = 1;
  });
  await assert.rejects(f.stock(account.id, 5), /remaining sales allowance/);
  await assert.rejects(f.stock(account.id, 1), /order reconciliation/);
  await f.stock(account.id, 0);
  const after = f.store.read().listings.find((row) => row.location === 'warehouse-a')!;
  assert.equal(after.policy, 'limited');
  assert.equal(after.remaining, 1);
  assert.equal(after.paused, true);
});

test('a failed sending history entry rolls back the attempt and prevents dispatch across restart', async (t) => {
  const f = fixture(t);
  const account = await f.add();
  queryFile(f.store.file, (db) => {
    db.exec(`
      CREATE TRIGGER reject_sending BEFORE INSERT ON activity
      WHEN NEW.operation = 'marketplace-sending'
      BEGIN SELECT RAISE(ABORT, 'Could not save sending history'); END;
    `);
  });
  await assert.rejects(f.stock(account.id, 2), /Could not save sending history/);
  const [pending] = f.store.readMarketplace().changes;
  assert.equal(pending.state, 'pending');
  assert.equal(pending.stockRequestFinality, 'not-sent');
  assert.equal(f.store.read().activity[0].operation, 'marketplace-apply');
  await f.restart();
  const [interrupted] = f.store.readMarketplace().changes;
  assert.equal(interrupted.state, 'uncertain');
  assert.equal(interrupted.stockRequestFinality, 'not-sent');
  assert.deepEqual(f.writes, []);
});

test('an acknowledged write with missing readback blocks replay and can be confirmed after restart', async (t) => {
  const f = fixture(t);
  const account = await f.add();
  f.setFailWrite('lost-readback');
  const result = await f.stock(account.id, 2);
  assert.equal(result.change.state, 'uncertain');
  assert.equal(result.change.stockRequestFinality, 'completed');
  assert.deepEqual(
    f.store
      .read()
      .activity.slice(0, 4)
      .map((event) => event.operation),
    ['marketplace-uncertain', 'marketplace-checking', 'marketplace-sending', 'marketplace-apply'],
  );
  await assert.rejects(f.stock(account.id, 2), /previous update result/);
  await f.restart();
  await assert.rejects(
    f.service.reconcile({ accountId: account.id, changeId: result.change.id }),
    /Refresh listings/,
  );
  f.setFailRead(false);
  await f.service.refresh(account.id);
  const reconciled = await f.service.reconcile({
    accountId: account.id,
    changeId: result.change.id,
  });
  assert.equal(reconciled.change.state, 'confirmed');
  assert.equal(f.writes.length, 1);
});

test('a manual stock edit locks only its mapped warehouse until the latest Tally stock is reviewed and published', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 7, packSize: 1, tyreFloor: false });
  s.service.automation(s.item.companyId, true);
  await s.service.refresh();
  const otherSeller = await s.f.add('seller-b');
  const sibling = s.f.store
    .read()
    .listings.find((row) => row.accountId === s.account.id && row.location === 'warehouse-b')!;
  const other = s.f.store
    .read()
    .listings.find(
      (row) => row.accountId === otherSeller.id && row.location === s.listing.location,
    )!;
  for (const row of [sibling, other]) {
    s.service.mapping({
      itemId: s.item.id,
      listingId: row.id,
      listingVersion: row.version,
      confirmPackEvidence: true,
      packSize: 1,
      packSource: 'manual',
      sourceScope: 'company',
      tyreFloor: false,
    });
  }
  const staleVersion = s.f.store.read().listings.find((row) => row.id === s.listing.id)!.version;
  // The new seller mapping needs a coverage review. Confirm the manual override
  // while still sending the one-time edit requested by older clients.
  const input = {
    accountId: s.account.id,
    listingId: s.remote.id,
    locationId: s.listing.location,
    version: s.f.listing(s.account.id).version,
  };
  const review = await s.f.service.reviewKeepBack(input);
  assert.equal(review?.completePacks, null);
  const edit = await s.f.service.apply({
    ...input,
    edit: { kind: 'stock', locationId: input.locationId, quantity: 2, automation: 'once' },
    keepBackConfirmation: { reviewKey: review.reviewKey, quantity: 2 },
  });
  assert.equal(edit.change.state, 'confirmed');
  assert.equal(edit.change.edit.kind === 'stock' && edit.change.edit.automation, 'pause');
  const destination = edit.listing.stockPolicies.find((row) => row.listingId === s.listing.id)!;
  assert.equal(destination.companyId, s.item.companyId);
  assert.equal(destination.paused, true);
  assert.deepEqual(
    s.f.store
      .read()
      .listings.filter((row) => row.paused)
      .map((row) => row.id),
    [s.listing.id],
  );
  await assert.rejects(
    s.service.pause(destination.companyId, [destination.listingId], false, staleVersion),
    /listing changed/i,
  );
  s.setPhysical(0);
  await s.service.refresh();
  assert.equal(s.remote.locations[0].quantity, 2);
  assert.equal(s.remote.locations[1].quantity, 0);
  await s.service.pause(
    destination.companyId,
    [destination.listingId],
    false,
    destination.listingVersion,
  );
  const pending = s.f.store.read().listings.find((row) => row.id === s.listing.id)!;
  assert.equal(pending.paused, true);
  assert.equal(pending.syncPendingItemVersion, null);
  assert.equal(s.remote.locations[0].quantity, 2);
  await s.service.publish(s.service.review(s.item.companyId, [s.listing.id]).id);
  await s.service.refresh();
  assert.equal(s.remote.locations[0].quantity, 0);
});

test('seller recovery via HTTP rereads Tally and unbilled orders and resumes at four without resending five', async (t) => {
  const s = await mappedInventory(t, 'manual', { packSize: 1, tyreFloor: false, physical: 5 });
  s.remote.locations[0].quantity = 6;
  await s.f.service.refresh(s.account.id);
  s.f.setFailWrite('lost-readback');
  const old = await s.f.stock(s.account.id, 5);
  assert.equal(old.change.state, 'uncertain');
  s.remote.locations[0].quantity = 4;
  s.orders.push({
    orderId: 'order-after-write',
    orderItemId: 'unbilled-1',
    invoiceNumber: null,
    listingId: s.remote.id,
    sku: s.remote.sku,
    locationId: s.listing.location,
    quantity: 1,
    orderDate: new Date().toISOString(),
  });
  s.f.setFailRead(false);
  s.f.setFailWrite('no');
  const app = createApp(s.service, s.f.folder, undefined, undefined, s.f.service);
  const address = await listen(app);
  t.after(() => close(app));
  const post = (action: string, extra: Record<string, unknown> = {}) =>
    fetch(address + '/api/marketplaces/recovery/' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Stockbridge-Request': '1' },
      body: JSON.stringify({ accountId: s.account.id, changeId: old.change.id, ...extra }),
    });
  const preview = await post('review');
  assert.equal(preview.status, 200);
  const review = (await preview.json()) as { reviewId: string; quantity: number; observed: number };
  assert.deepEqual([review.quantity, review.observed], [4, 4]);
  s.setOrdersOffline(true);
  assert.notEqual((await post('approve', { reviewId: review.reviewId })).status, 200);
  assert.equal(s.f.store.readMarketplace().changes[0].state, 'uncertain');
  s.setOrdersOffline(false);
  const again = (await (await post('review')).json()) as { reviewId: string };
  const result = await post('approve', { reviewId: again.reviewId });
  assert.equal(result.status, 200);
  assert.equal(((await result.json()) as { change: { state: string } }).change.state, 'reconciled');
  assert.deepEqual(
    s.f.writes.map((w) => w.quantity),
    [5],
  );
});

test('Connect verifies seller ownership before rotating a bound account and imports once', async (t) => {
  const f = fixture(t);
  const account = await f.add();
  const connect = (applicationId: string) =>
    f.service.changeConnection({
      accountId: account.id,
      action: 'connect',
      applicationId,
      applicationSecret: 'fixture',
    });
  const original = f.remote.get('seller-a')!;
  f.remote.set(
    'other',
    original.map((row) => ({ ...row, sellerId: 'other' })),
  );
  await assert.rejects(connect('other'), /different seller/);
  await assert.rejects(connect('empty'), /empty/);
  f.setFailImport(true);
  await assert.rejects(connect('next'), /Saved access has not changed/);
  f.setFailImport(false);
  assert.equal(f.credentials.get(account.id), 'seller-a');
  assert.equal((await f.stock(account.id, 2)).change.state, 'confirmed');
  f.remote.set('next', structuredClone(original));
  const count = f.transportCalls.length;
  await connect('next');
  assert.deepEqual(f.transportCalls.slice(count), ['listListings']);
  assert.equal(f.credentials.get(account.id), 'next');
  assert.equal((await f.stock(account.id, 1)).change.state, 'confirmed');
  assert.deepEqual(
    f.writes.map((row) => row.token),
    ['seller-a', 'next'],
  );
});

test('Connect needs a previously owned listing when the seller ID is missing', async (t) => {
  const f = fixture(t);
  const account = await f.add('seller-a', null);
  f.remote.set(
    'new',
    f.remote.get('seller-a')!.map((row) => ({ ...row, id: 'other-listing' })),
  );
  await assert.rejects(
    f.service.changeConnection({
      accountId: account.id,
      action: 'connect',
      applicationId: 'new',
      applicationSecret: 'fixture',
    }),
    /no listing identities/,
  );
  assert.equal(f.credentials.get(account.id), 'seller-a');
});

test('replacing credentials cannot change a bound seller and failed imports preserve prior catalog', async (t) => {
  const f = fixture(t);
  const account = await f.add();
  f.setFailImport(true);
  await assert.rejects(f.service.refresh(account.id), /Import failed/);
  assert.equal(f.listing(account.id).title, 'Fixture tyre');
  f.setFailImport(false);
  await f.service.changeConnection({
    accountId: account.id,
    action: 'save',
    applicationId: 'wrong-seller',
    applicationSecret: 'fixture',
  });
  f.remote.set('wrong-seller', [{ ...f.remote.get('seller-a')![0], sellerId: 'wrong-seller' }]);
  await assert.rejects(f.stock(account.id, 2), /Refresh listings/);
  await assert.rejects(f.service.refresh(account.id), /different seller/);
  assert.equal(f.listing(account.id).sellerId, 'seller-a');
  assert.equal(f.writes.length, 0);
});

test('unknown destinations, negative stock, bad prices and stale versions never reach transport', async (t) => {
  const f = fixture(t);
  const account = await f.add();
  const row = f.listing(account.id);
  for (const input of [
    {
      version: row.version,
      edit: { kind: 'stock', locationId: 'other', quantity: 1, automation: 'once' },
    },
    {
      version: row.version,
      edit: { kind: 'stock', locationId: 'warehouse-a', quantity: -1, automation: 'once' },
    },
    { version: row.version, edit: { kind: 'price', field: 'mrp', value: 1 } },
    { version: row.version - 1, edit: { kind: 'price', field: 'sellingPrice', value: 3000 } },
  ])
    await assert.rejects(f.service.apply({ accountId: account.id, listingId: row.id, ...input }));
  assert.equal(f.writes.length, 0);
});

test('demo edits simulate confirmation without credentials or external transport', async (t) => {
  const f = fixture(t, 'demo');
  const account = (await f.service.accounts()).accounts[0];
  const listing = f.listing(account.id);
  const sample = new InventoryService(f.store)
    .snapshot()
    .listings.find(
      (row) =>
        row.accountId === account.id &&
        row.sku === listing.sku &&
        row.location === listing.locations[0].id,
    )!;
  assert.equal(sample.productId, listing.productId);
  assert.equal(sample.marketplaceListingId, listing.id);
  const result = await f.service.apply({
    accountId: account.id,
    listingId: listing.id,
    version: listing.version,
    edit: { kind: 'price', field: 'sellingPrice', value: 4000 },
  });
  assert.equal(result.change.state, 'confirmed');
  assert.match(result.change.message, /Sample/);
  assert.equal(f.writes.length, 0);
  assert.equal(f.credentials.size, 0);
});

test('simultaneous Apply actions for the same observation send only once', async (t) => {
  const f = fixture(t);
  const account = await f.add();
  const results = await Promise.allSettled([f.stock(account.id, 2), f.stock(account.id, 2)]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(f.writes.length, 1);
});

test('saved listings match every search word across title and identifiers in any order', async (t) => {
  const f = fixture(t);
  const account = await f.add();
  f.store.updateMarketplace((data) => {
    data.listings[0].title = 'Milaze X5 Tyre';
  });
  const page = (search: string) =>
    f.service.page(new URLSearchParams({ accountId: account.id, search }));
  const listing = page('').listings[0];
  assert.equal(page('TYRE   ' + listing.id + ' milaze').total, 1);
  assert.equal(page('Milaze missing-word').total, 0);
});

test('an unresolved listing omitted by refresh and older than the history preview stays visible', async (t) => {
  const f = fixture(t);
  const account = await f.add();
  f.setFailWrite('after');
  const result = await f.stock(account.id, 2);
  f.store.updateMarketplace((data) => {
    for (let index = 0; index < 210; index++)
      data.changes.unshift({ ...result.change, id: `older-preview-${index}`, state: 'confirmed' });
  });
  f.remote.set('seller-a', []);
  f.setFailRead(false);
  await f.service.refresh(account.id);
  const page = f.service.page(new URLSearchParams({ accountId: account.id }));
  assert.equal(page.listings.length, 1);
  assert.equal(page.listings[0].observedAt, null);
  assert.equal(page.listings[0].locations[0].quantity, null);
  assert.ok(
    page.changes.some((change) => change.id === result.change.id && change.state === 'uncertain'),
  );
  assert.equal(f.writes.length, 1);
});

test('zero keep-back still warns about reserved packs in Inventory and direct Apply', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 8, packSize: 2, tyreFloor: false });
  const company = s.item.companyId;
  s.orders.push({
    orderItemId: 'sale',
    orderId: 'order',
    invoiceNumber: null,
    listingId: s.remote.id,
    sku: s.remote.sku,
    locationId: s.listing.location,
    quantity: 3,
    orderDate: new Date().toISOString(),
  });
  const input = {
    accountId: s.account.id,
    listingId: s.remote.id,
    locationId: s.listing.location,
    version: s.f.listing(s.account.id).version,
  };
  const check = await s.f.service.reviewKeepBack(input);
  assert.equal(check?.keepBackUnits, 0);
  assert.equal(check.completePacks, 1);
  await assert.rejects(s.f.stock(s.account.id, 4), /order reservations/);
  s.service.edit(company, s.listing.id, 4);
  const review = await s.service.prepareReview(company, [s.listing.id]);
  assert.equal(review.rows[0].keepBackWarning?.completePacks, 1);
  assert.equal(s.f.writes.length, 0);
  const sent = await s.service.publish(review.id, [s.listing.id]);
  assert.equal(sent.rows[0].status, 'confirmed');
});

test('Inventory review requests a per-listing keep-back override only for a manual quantity above available packs', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 8, packSize: 2, tyreFloor: true });
  const company = s.item.companyId;
  s.service.setKeepBack(company, s.item.id, s.item.version, 2);
  const review = () => s.service.prepareReview(company, [s.listing.id]);
  s.remote.locations[0].quantity = 3;
  await s.f.service.refresh(s.account.id);
  await s.service.inventoryReservations(s.item.companyId);
  await s.service.calculateAvailable(company, [s.listing.id]);
  const calculated = (await review()).rows[0];
  assert.equal(calculated.quantity, 5);
  assert.equal(calculated.keepBackWarning, undefined);

  s.service.edit(company, s.listing.id, 3);
  assert.equal((await review()).rows[0].keepBackWarning, undefined);
  s.service.edit(company, s.listing.id, 4);
  assert.throws(() => s.service.edit(company, s.listing.id, 6), /exceeds/);
  const unconfirmed = await review();
  assert.equal(unconfirmed.rows[0].keepBackWarning?.completePacks, 3);
  assert.equal(unconfirmed.rows[0].keepBackWarning?.keepBackUnits, 2);
  const blocked = await s.service.publish(unconfirmed.id, ['another-listing']);
  assert.equal(blocked.rows[0].status, 'blocked');
  assert.equal(s.f.writes.length, 0);
  const confirmed = await review();
  const sent = await s.service.publish(confirmed.id, [s.listing.id]);
  assert.equal(sent.rows[0].status, 'confirmed');
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [4],
  );
});

test('Inventory keeps its original manual ceiling and checks even fully held-back stock', async (t) => {
  const s = await mappedInventory(t, 'manual', { physical: 8, packSize: 1, tyreFloor: false });
  const company = s.item.companyId;
  const ids = [s.listing.id];
  const updated = s.service.setKeepBack(company, s.item.id, s.item.version, 2);
  await s.service.inventoryReservations(s.item.companyId);
  const quantity = (await s.service.calculateAvailable(company, ids)).proposals[0].quantity;
  assert.equal(quantity, 6);
  assert.throws(() => s.service.edit(company, s.listing.id, 9), /exceeds/);
  s.service.edit(company, s.listing.id, 7);
  const above = await s.service.prepareReview(company, ids);
  assert.equal(above.rows[0].keepBackWarning?.completePacks, 6);
  assert.equal((await s.service.publish(above.id, ids)).rows[0].status, 'confirmed');

  s.service.setKeepBack(
    company,
    s.item.id,
    updated.items.find((item) => item.id === s.item.id)!.version,
    8,
  );
  assert.equal((await s.service.pause(company, ids, false)).proposals[0].quantity, 0);
  s.service.edit(company, s.listing.id, 1);
  const held = await s.service.prepareReview(company, ids);
  assert.equal(held.rows[0].keepBackWarning?.completePacks, 0);
  assert.equal((await s.service.publish(held.id)).rows[0].status, 'blocked');
  const approved = await s.service.prepareReview(company, ids);
  assert.equal((await s.service.publish(approved.id, ids)).rows[0].status, 'confirmed');
  assert.deepEqual(
    s.f.writes.map((write) => write.quantity),
    [7, 1],
  );
});

test('Inventory reads saved Flipkart identifiers and product links by seller, SKU and location without refreshing the catalogue', async (t) => {
  const f = fixture(t);
  const sellerA = await f.add();
  const sellerB = await f.add('seller-b');
  const remoteB = f.remote.get('seller-b')![0];
  remoteB.id = 'listing-b';
  remoteB.productId = 'VTEHKARHWFSTGEPZ';
  const productUrl =
    'https://www.flipkart.com/fixture-tyre/p/itma260cf9358121?pid=VTEHKARHWFSTGEPZ';
  remoteB.productUrl = productUrl;
  await f.service.refresh(sellerB.id);
  await f.restart();
  f.setFailImport(true);
  await assert.rejects(f.service.refresh(sellerA.id));
  const inventory = new InventoryService(f.store, { marketplaces: f.service });
  const calls = f.transportCalls.length;
  const rows = inventory.snapshot().listings;
  assert.deepEqual(
    rows
      .filter((row) => row.accountId === sellerA.id)
      .map((row) => [row.marketplaceListingId, row.productId, row.productUrl]),
    [
      ['listing-one', 'product-one', undefined],
      ['listing-one', 'product-one', undefined],
    ],
  );
  assert.deepEqual(
    rows
      .filter((row) => row.accountId === sellerB.id)
      .map((row) => [row.marketplaceListingId, row.productId, row.productUrl]),
    [
      ['listing-b', remoteB.productId, productUrl],
      ['listing-b', remoteB.productId, productUrl],
    ],
  );
  assert.equal(f.transportCalls.length, calls);
  assert.ok(
    f.store
      .read()
      .listings.every(
        (row) =>
          !('marketplaceListingId' in row) && !('productId' in row) && !('productUrl' in row),
      ),
  );

  f.setFailImport(false);
  remoteB.locations.shift();
  await f.service.refresh(sellerB.id);
  const remaining = inventory.snapshot().listings.filter((row) => row.accountId === sellerB.id);
  assert.deepEqual(
    remaining.map((row) => [row.location, row.marketplaceListingId, row.productId, row.productUrl]),
    [
      ['warehouse-a', undefined, undefined, undefined],
      ['warehouse-b', 'listing-b', remoteB.productId, productUrl],
    ],
  );
  remoteB.locations = [];
  await f.service.refresh(sellerB.id);
  const pending = inventory
    .snapshot()
    .listings.find((row) => row.accountId === sellerB.id && row.location === '')!;
  assert.equal(pending.marketplaceListingId, remoteB.id);
  assert.equal(pending.productUrl, productUrl);
  assert.deepEqual(pending.pickupChoices, []);
  f.remote.set('seller-b', []);
  await f.service.refresh(sellerB.id);
  assert.ok(
    inventory
      .snapshot()
      .listings.filter((row) => row.accountId === sellerB.id)
      .every((row) => !row.productId && !row.marketplaceListingId && !row.productUrl),
  );
});

test('map a SKU before choosing its pickup location, then publish and verify its first positive stock', async (t) => {
  const s = await mappedInventory(t, 'manual', { coverage: false });
  const remote = {
    ...s.remote,
    id: 'single-id',
    productId: 'single-product',
    sku: '155/65R14',
    locations: [],
    packageCount: 1,
  };
  s.f.remote.get('seller-a')!.push(remote);
  await s.f.service.refresh(s.account.id);
  const row = () => s.service.snapshot().listings.find((row) => row.sku === remote.sku)!;
  assert.deepEqual(row().pickupChoices, ['warehouse-a', 'warehouse-b']);
  const map = (pickupLocation: string) =>
    s.service.mapping({
      listingId: row().id,
      itemId: s.item.id,
      listingVersion: row().version,
      confirmPackEvidence: true,
      packSource: 'packages',
      packSize: 1,
      sourceScope: 'company',
      tyreFloor: false,
      pickupLocation,
    });
  map('');
  assert.equal(row().itemId, s.item.id);
  assert.throws(() => map('foreign-warehouse'), /current pickup location/);
  map('warehouse-b');
  await s.f.service.refresh(s.account.id);
  assert.equal(row().verified, true);
  assert.equal(row().observed, null);
  await s.enableCoverage();
  s.service.calculate(s.item.companyId, [row().id]);
  const review = s.service.review(s.item.companyId, [row().id]);
  const result = await s.service.publish(review.id);
  assert.equal(result.rows[0].status, 'confirmed', result.rows[0].message);
  assert.deepEqual(remote.locations, [{ id: 'warehouse-b', quantity: 14, status: 'ENABLED' }]);
  assert.equal(row().observed, 14);
});

test('a recreated unprotected SKU imports with fresh Inventory identities and rejects the old listing editor', async (t) => {
  const f = fixture(t);
  const account = await f.add();
  const otherAccount = await f.add('seller-b');
  const otherInventory = f.store.read().listings.filter((row) => row.accountId === otherAccount.id);
  const completed = await f.stock(account.id, 2);
  const old = structuredClone(f.remote.get('seller-a')![0]);
  const oldInventory = f.store.read().listings.filter((row) => row.accountId === account.id);
  f.store.update((state) => {
    const row = state.listings.find((row) => row.id === oldInventory[0].id)!;
    row.packSize = 2;
    row.packEvidence = 'Evidence for the old listing';
    row.verified = true;
  });
  f.remote.set('seller-a', []);
  await f.service.refresh(account.id);
  f.remote.set('seller-a', [
    {
      ...old,
      id: 'different-listing',
      productId: 'different-product',
      locations: [old.locations[0], { id: 'warehouse-c', quantity: 8, status: 'ENABLED' }],
    },
  ]);
  await f.service.refresh(account.id);
  const imported = f.listing(account.id);
  assert.equal(imported.id, 'different-listing');
  assert.equal(imported.productId, 'different-product');
  assert.equal(f.service.page(new URLSearchParams({ accountId: account.id })).total, 1);
  const inventory = f.store.read().listings.filter((row) => row.accountId === account.id);
  assert.deepEqual(
    inventory.map((row) => row.location),
    ['warehouse-a', 'warehouse-c'],
  );
  assert.ok(inventory.every((row) => !oldInventory.some((oldRow) => oldRow.id === row.id)));
  const recreated = new InventoryService(f.store)
    .snapshot()
    .listings.filter((row) => row.accountId === account.id);
  assert.ok(
    recreated.every(
      (row) =>
        row.productId === 'different-product' && row.marketplaceListingId === 'different-listing',
    ),
  );
  assert.ok(
    inventory.every((row) => row.itemId === null && row.packSize === null && !row.verified),
  );
  assert.deepEqual(
    f.store.read().listings.filter((row) => row.accountId === otherAccount.id),
    otherInventory,
  );
  assert.equal(
    f.store.readMarketplace().changes.find((row) => row.id === completed.change.id)?.listingId,
    old.id,
  );
  await assert.rejects(
    f.service.apply({
      accountId: account.id,
      listingId: old.id,
      version: old.version,
      edit: { kind: 'stock', locationId: 'warehouse-a', quantity: 4, automation: 'once' },
    }),
    /not in the selected account/,
  );
  assert.equal(f.writes.length, 1);
  assert.equal((await f.stock(account.id, 4)).change.state, 'confirmed');
});

test('a recreated SKU cannot inherit mappings, policies, pause or unresolved updates after an empty refresh', async (t) => {
  for (const protection of ['mapped', 'limited', 'paused', 'uncertain'] as const) {
    await t.test(protection, async (t) => {
      const f = fixture(t);
      const account = await f.add();
      const old = structuredClone(f.remote.get('seller-a')![0]);
      if (protection === 'uncertain') {
        f.setFailWrite('after');
        await f.stock(account.id, 2);
      } else {
        f.store.update((state) => {
          const row = state.listings.find((row) => row.accountId === account.id)!;
          if (protection === 'mapped') {
            state.companies.push({
              id: 'company',
              name: 'Fixture company',
              automation: false,
              source: 'tally',
              lastSuccess: null,
            });
            state.items.push({
              id: 'item',
              companyId: 'company',
              externalId: 'item',
              name: 'Fixture item',
              brand: '',
              unit: 'unit',
              physical: 5,
              observedAt: null,
              version: 1,
              lowStockThreshold: 1,
              keepBackUnits: 0,
            });
            row.itemId = 'item';
          } else if (protection === 'paused') row.paused = true;
          else {
            row.policy = protection;
            row.remaining = 1;
          }
        });
      }
      f.remote.set('seller-a', []);
      await f.service.refresh(account.id);
      const before = f.store.readMarketplace();
      const inventoryBefore = f.store.read().listings;
      f.remote.set('seller-a', [
        { ...old, id: 'different-listing', productId: 'different-product' },
      ]);
      await assert.rejects(f.service.refresh(account.id), /listing identity changed/);
      before.accounts[0].lastRefreshFailed = true;
      assert.deepEqual(f.store.readMarketplace(), before);
      assert.deepEqual(f.store.read().listings, inventoryBefore);
    });
  }
});

test('a protected identity failure rolls back earlier safe replacements in the same import', async (t) => {
  const f = fixture(t);
  const account = await f.add();
  const old = structuredClone(f.remote.get('seller-a')![0]);
  const protectedListing = { ...old, id: 'protected-listing', sku: 'PROTECTED-SKU' };
  f.remote.set('seller-a', [old, protectedListing]);
  await f.service.refresh(account.id);
  f.store.update((state) => {
    state.listings.find((row) => row.sku === protectedListing.sku)!.paused = true;
  });
  const before = f.store.readMarketplace();
  const inventoryBefore = f.store.read();
  f.remote.set('seller-a', [
    { ...old, id: 'replacement-one' },
    { ...protectedListing, id: 'replacement-two' },
  ]);
  await assert.rejects(f.service.refresh(account.id), /listing identity changed/);
  before.accounts[0].lastRefreshFailed = true;
  assert.deepEqual(f.store.readMarketplace(), before);
  assert.deepEqual(f.store.read(), inventoryBefore);
});

test('a quantity-only Flipkart refresh preserves a staged resume until Publish or a newer pause', async (t) => {
  for (const newerPause of [false, true]) {
    await t.test(newerPause ? 'seller paused again' : 'same reviewed resume', async (t) => {
      const s = await mappedInventory(t, 'packages', { physical: 8, tyreFloor: false });
      const { companyId } = s.item;
      const ids = [s.listing.id];
      await s.service.pause(companyId, ids, true);
      await s.service.pause(companyId, ids, false);
      const review = s.service.review(companyId, ids);
      assert.equal(review.rows[0].quantity, 4);
      assert.equal(review.rows[0].policy, 'Resume Tally sync');
      if (newerPause) await s.service.pause(companyId, ids, true);
      s.remote.locations[0].quantity = 4;
      const refreshed = await s.service.refreshInventory(companyId, s.account.id);
      const listing = refreshed.listings.find((row) => row.id === s.listing.id)!;
      const draft = refreshed.proposals.find((row) => row.listingId === s.listing.id)!;
      assert.equal(listing.paused, true);
      assert.equal(listing.observed, 4);
      assert.equal(!!draft.resumeOnPublish, !newerPause);
      if (!newerPause) {
        assert.equal(draft.stale, false);
        assert.equal(draft.listingVersion, listing.version);
      }
      const result = await s.service.publish(review.id);
      assert.equal(
        result.rows[0].status,
        newerPause ? 'blocked' : 'unchanged',
        result.rows[0].message,
      );
      assert.equal(
        s.service.snapshot().listings.find((row) => row.id === s.listing.id)?.paused,
        newerPause,
      );
      assert.deepEqual(s.f.writes, []);
    });
  }
});

test('a simultaneous Flipkart stock and package-count change cannot carry a reviewed resume forward', async (t) => {
  const s = await mappedInventory(t, 'packages', { physical: 8, tyreFloor: false });
  const { companyId } = s.item;
  const ids = [s.listing.id];
  await s.service.pause(companyId, ids, true);
  await s.service.pause(companyId, ids, false);
  const review = s.service.review(companyId, ids);
  s.remote.locations[0].quantity = 4;
  s.remote.packageCount = 3;
  await s.f.service.refresh(s.account.id);
  // A second numeric-only observation must not revive the stale setup.
  s.remote.locations[0].quantity = 3;
  await s.f.service.refresh(s.account.id);
  const current = s.service.snapshot();
  const listing = current.listings.find((row) => row.id === s.listing.id)!;
  const draft = current.proposals.find((row) => row.listingId === s.listing.id)!;
  assert.equal(listing.verified, false);
  assert.ok(draft.listingVersion < listing.version);
  const result = await s.service.publish(review.id);
  assert.equal(result.rows[0].status, 'blocked', result.rows[0].message);
  assert.equal(s.service.snapshot().listings.find((row) => row.id === s.listing.id)?.paused, true);
  assert.deepEqual(s.f.writes, []);
});

test('the scheduled stock check confirms an acknowledged update after restart with company sync off', async (t) => {
  const f = fixture(t);
  const account = await f.add();
  f.setFailWrite('lost-readback');
  const sent = await f.stock(account.id, 2);
  assert.equal(sent.change.stockRequestFinality, 'completed');
  assert.equal(sent.waitingForStockReadback, true);
  assert.match(sent.change.message, /accepted the update to 2/i);
  f.store.updateMarketplace((market) => {
    market.changes[0].state = 'checking';
  });
  await f.restart();
  const now = Date.now() + 30_000;
  f.setFailRead(false);
  const before = f.transportCalls.length;
  await f.service.recheckStockSubmissions(now);
  assert.equal(f.transportCalls.length, before, 'seller ownership must be verified after restart');
  const timers = new Map<number, () => void>();
  const running = new InventoryService(f.store, {
    marketplaces: f.service,
    timers: {
      now: () => now,
      schedule(callback, delay) {
        timers.set(delay, callback);
        return () => timers.delete(delay);
      },
    },
  });
  running.start();
  try {
    await running.idle();
    assert.equal(
      f.store.readMarketplace().changes[0].state,
      'uncertain',
      'catalogue import alone does not confirm',
    );
    timers.get(30_000)!();
    await running.idle();
    const checked = f.store.readMarketplace().changes[0];
    assert.equal(checked.id, sent.change.id);
    assert.equal(checked.state, 'confirmed');
    assert.deepEqual(f.transportCalls.slice(before), ['listListings', 'getListing']);
    assert.equal(f.writes.length, 1);
  } finally {
    running.stop();
    await running.idle();
  }
});

test('conflicting stock is recorded without replay and unchanged rechecks preserve a recovery review', async (t) => {
  const s = await mappedInventory(t);
  s.f.setFailWrite('lost-readback');
  const sent = await s.f.stock(s.account.id, 2);
  s.f.setFailRead(false);
  s.remote.locations[0].quantity = 1;
  const now = Date.now() + 30_000;
  await s.f.service.recheckStockSubmissions(now);
  const change = s.f.store.readMarketplace().changes[0];
  assert.equal(change.state, 'uncertain');
  assert.match(change.message, /accepted the update to 2.*found 1/i);
  assert.equal(s.f.listing(s.account.id).locations[0].quantity, 1);
  const activity = s.f.store.read().activity.length;
  const version = s.f.listing(s.account.id).version;
  const reads = s.f.transportCalls.length;
  await s.f.service.recheckStockSubmissions(now + 29_999);
  assert.equal(s.f.transportCalls.length, reads);
  await s.f.service.recheckStockSubmissions(now + 30_000);
  assert.equal(s.f.transportCalls.length, reads + 1);
  assert.equal(s.f.listing(s.account.id).version, version);
  assert.equal(s.f.store.read().activity.length, activity);
  assert.equal(s.f.store.readMarketplace().changes[0].updatedAt, change.updatedAt);
  s.remote.locations[0].quantity = 2;
  await s.f.service.recheckStockSubmissions(now + 89_999);
  assert.equal(s.f.store.readMarketplace().changes[0].state, 'uncertain');
  await s.f.service.recheckStockSubmissions(now + 90_000);
  assert.equal(s.f.store.readMarketplace().changes[0].state, 'confirmed');
  assert.equal(s.f.store.readMarketplace().changes[0].id, sent.change.id);
  assert.deepEqual(
    s.f.writes.map((row) => row.quantity),
    [2],
  );
  assert.equal(s.f.store.read().listings.find((row) => row.id === s.listing.id)!.paused, true);
});

test('matching stock cannot settle a lost submission reply or a known unsent request', async (t) => {
  const f = fixture(t);
  const account = await f.add();
  f.setFailWrite('after');
  const sent = await f.stock(account.id, 2);
  assert.equal(sent.change.stockRequestFinality, undefined);
  assert.equal(sent.waitingForStockReadback, undefined);
  await f.restart();
  f.setFailRead(false);
  await f.service.refresh(account.id);
  const now = Date.now() + 30_000;
  const before = f.transportCalls.length;
  await f.service.recheckStockSubmissions(now);
  assert.equal(f.transportCalls.length, before + 1);
  assert.equal(f.listing(account.id).locations[0].quantity, 2);
  assert.equal(f.store.readMarketplace().changes[0].state, 'uncertain');
  assert.match(f.store.readMarketplace().changes[0].message, /may still apply/i);
  await assert.rejects(f.stock(account.id, 3), /previous update/);
  f.store.updateMarketplace((market) => {
    market.changes[0].stockRequestFinality = 'not-sent';
  });
  await f.service.recheckStockSubmissions(now + 60_000);
  assert.equal(f.transportCalls.length, before + 1);
  const manual = await f.service.reconcile({ accountId: account.id, changeId: sent.change.id });
  assert.equal(manual.change.state, 'uncertain');
  assert.match(manual.change.message, /never sent/);
  assert.equal(f.writes.length, 1);
});

test('a bounded readback pass reaches later listings even while earlier reads remain unresolved', async (t) => {
  const f = fixture(t);
  const account = await f.add();
  const source = f.remote.get('seller-a')![0];
  const rows = Array.from({ length: 6 }, (_, index) => ({
    ...structuredClone(source),
    id: 'listing-' + index,
    sku: 'SKU-' + index,
    productId: 'product-' + index,
  }));
  f.remote.get('seller-a')!.push(...rows);
  await f.service.refresh(account.id);
  const now = Date.now();
  f.store.updateMarketplace((market) => {
    for (const [i, row] of rows.entries()) {
      const at = new Date(now - 6000 + i * 1000).toISOString();
      market.changes.push({
        id: 'write-' + i,
        accountId: account.id,
        listingId: row.id,
        sku: row.sku,
        state: 'uncertain',
        stockRequestFinality: 'completed',
        edit: {
          kind: 'stock',
          quantity: i < 4 ? 4 : 5,
          locationId: 'warehouse-a',
          automation: 'once',
        },
        createdAt: at,
        updatedAt: at,
        message: 'Awaiting readback.',
      });
    }
  });
  const before = f.transportCalls.length;
  await f.service.recheckStockSubmissions(now);
  assert.equal(f.transportCalls.length, before + 4);
  assert.ok(f.store.readMarketplace().changes.every((change) => change.state === 'uncertain'));
  await f.service.recheckStockSubmissions(now + 30_000);
  assert.equal(f.transportCalls.length, before + 8);
  assert.deepEqual(
    f.store
      .readMarketplace()
      .changes.filter((change) => change.state === 'confirmed')
      .map((change) => change.sku),
    ['SKU-4', 'SKU-5'],
  );
  assert.deepEqual(f.writes, []);
});

test('invalidating the seller during background readback discards a matching quantity', async (t) => {
  const f = fixture(t);
  const account = await f.add();
  f.setFailWrite('lost-readback');
  await f.stock(account.id, 2);
  f.setFailRead(false);
  f.onNextRead(() => f.service.invalidate(account.id));
  await f.service.recheckStockSubmissions(Date.now());
  assert.equal(f.listing(account.id).locations[0].quantity, 5);
  assert.equal(f.store.readMarketplace().changes[0].state, 'uncertain');
  assert.equal(f.writes.length, 1);
});

test('stock readback distinguishes malformed details and missing or unverified pickups from a missing quantity', async (t) => {
  const f = fixture(t);
  const account = await f.add();
  f.setFailWrite('lost-readback');
  const original = await f.stock(account.id, 2);
  f.setFailRead(false);
  const current = f.remote.get('seller-a')![0];
  const pickup = current.locations[0];
  const check = () => f.service.reconcile({ accountId: account.id, changeId: original.change.id });
  f.onNextRead(() => {
    throw new FlipkartListingError(
      'Flipkart returned incomplete or inconsistent listing data. Refresh again before editing.',
    );
  });
  const invalid = await check();
  assert.match(invalid.change.message, /inconsistent listing data/);
  assert.equal(invalid.waitingForStockReadback, undefined);
  current.locations = current.locations.filter((location) => location.id !== pickup.id);
  const missing = await check();
  assert.match(missing.change.message, /did not return pickup warehouse-a/);
  assert.equal(missing.waitingForStockReadback, undefined);
  current.locations.push({ ...pickup, status: 'UNKNOWN' });
  const unverified = await check();
  assert.equal(unverified.change.state, 'uncertain');
  assert.match(unverified.change.message, /did not verify the status/);
  assert.equal(unverified.waitingForStockReadback, undefined);
  Object.assign(current.locations.at(-1)!, { status: 'ENABLED', quantity: null });
  const omitted = await check();
  assert.equal(omitted.change.state, 'uncertain');
  assert.equal(omitted.waitingForStockReadback, true);
  assert.ok(f.listingReadStatusChecks.slice(1).every(Boolean));
  assert.equal(f.writes.length, 1);
});
