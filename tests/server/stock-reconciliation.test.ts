import assert from 'node:assert/strict';
import test from 'node:test';
import { mappedInventory, recordMappedSale } from '../support/mapped-inventory.js';

test('ten listings sharing eleven tyres publish the remaining complete sets after two replacement cancellations', async (t) => {
  const s = await mappedInventory(t, 'manual', {
    packSize: 1,
    physical: 11,
    tyreFloor: false,
    coverage: false,
  });
  const sizes = [1, 1, 1, 1, 2, 2, 3, 3, 4, 4];
  const remote = s.f.remote.get('seller-a')!;
  s.remote.locations[0].quantity = 15;
  for (const [index, size] of sizes.entries()) {
    if (!index) continue;
    remote.push({
      ...s.remote,
      id: 'offer-' + index,
      sku: 'SKU-' + index,
      productId: 'tyre-' + index,
      locations: [{ ...s.remote.locations[0], quantity: Math.floor(15 / size) }],
    });
  }
  await s.f.service.refresh(s.account.id);
  const snapshot = await s.service.refresh();
  for (const [index, row] of remote.entries()) {
    if (!index) continue;
    const listing = snapshot.listings.find((l) => l.sku === row.sku)!;
    s.service.mapping({
      itemId: s.item.id,
      listingId: listing.id,
      listingVersion: listing.version,
      confirmPackEvidence: true,
      packSize: sizes[index],
      packSource: 'manual',
      sourceScope: 'company',
      tyreFloor: false,
    });
  }
  await s.enableCoverage();
  recordMappedSale(s);
  const [sale] = s.orders;
  const at = new Date().toISOString();
  for (const id of ['one', 'two']) {
    s.orders.push({
      ...sale,
      orderItemId: id,
      stockShipmentId: id,
      stockReplacement: true,
      marketplaceStatus: 'APPROVED',
      marketplaceHold: true,
      statusVerifiedAt: at,
      stockDisposition: 'uncertain',
      eligibilityUnverified: true,
    });
  }
  Object.assign(sale, {
    stockShipmentId: 'original',
    marketplaceStatus: 'RETURN_REQUESTED',
    stockReturnObserved: true,
    stockDispatchObserved: true,
    stockDisposition: 'uncertain',
    stockReconciliationRequired: true,
    eligibilityUnverified: true,
    statusVerifiedAt: at,
  });
  await s.service.refresh();
  const later = new Date().toISOString();
  s.orders[0] = {
    ...sale,
    marketplaceStatus: 'DELIVERED',
    statusVerifiedAt: later,
    stockReconciliationRequired: undefined,
    stockReturnObserved: undefined,
    postDispatchWithoutCourierReturn: true,
  };
  for (const index of [1, 2]) {
    s.orders[index] = {
      ...s.orders[index],
      marketplaceHold: false,
      marketplaceStatus: 'CANCELLED',
      stockReplacementCancelled: true,
      stockDisposition: 'cancelled',
      eligibilityUnverified: undefined,
      statusVerifiedAt: later,
    };
  }
  s.service.automation(s.item.companyId, true);
  await s.service.refresh();
  assert.deepEqual(
    remote.map((row) => row.locations[0].quantity),
    [10, 10, 10, 10, 5, 5, 3, 3, 2, 2],
  );
  assert.equal(s.f.writes.length, 10);
  await s.service.refresh();
  assert.equal(s.f.writes.length, 10);
});
