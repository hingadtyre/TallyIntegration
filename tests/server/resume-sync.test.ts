import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mappedInventory, recordMappedSale } from '../support/mapped-inventory.js';
import { deferred } from '../support/server-fixture.js';

async function pausedInventory(t: TestContext, now = '2026-11-20T08:00:00Z') {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(now) });
  const s = await mappedInventory(t, 'manual', { physical: 10, packSize: 2, tyreFloor: false });
  const { companyId } = s.item;
  const ids = [s.listing.id];
  s.f.store.update((state) => {
    state.settings.marketplaceSeconds = 300;
    state.settings.tallySeconds = 180;
  });
  await s.service.pause(companyId, ids, true);
  return {
    ...s,
    scan: () => s.f.service.checkStockOrders(companyId, {}),
    resume: () => s.service.calculateAvailable(companyId, ids, 'resume'),
    review: () => s.service.review(companyId, ids),
  };
}

test('Resume reuses the scheduled interval beyond two minutes and Publish catches a sale during review', async (t) => {
  const s = await pausedInventory(t);
  await s.scan();
  const checkedAt = new Date().toISOString();
  t.mock.timers.tick(180_000);
  let reads = 0;
  s.onNextOrders(async () => {
    reads++;
  });
  const draft = await s.resume();
  assert.equal(reads, 0);
  assert.equal(draft.calculation[0].inputs?.ordersAt, checkedAt);
  assert.equal(draft.proposals[0].quantity, 5);
  assert.equal(draft.proposals[0].resumeOnPublish, true);
  assert.equal(draft.listings.find((row) => row.id === s.listing.id)?.paused, true);
  const review = s.review();
  recordMappedSale(s);
  const [result] = (await s.service.publish(review.id)).rows;
  assert.equal(reads, 1);
  assert.deepEqual([result.status, result.latestQuantity], ['blocked', 4], result.message);
  assert.equal(s.review().rows[0].quantity, 4);
  assert.equal(s.review().rows[0].paused, true);
  assert.deepEqual(s.f.writes, []);
});

test('Resume waits for an in-flight order scan and uses its new sale exactly once', async (t) => {
  const s = await pausedInventory(t);
  await s.scan();
  t.mock.timers.tick(1_000);
  const started = deferred();
  const release = deferred();
  let repeated = false;
  s.onNextOrders(async () => {
    started.resolve();
    await release.promise;
    s.onNextOrders(async () => {
      repeated = true;
    });
  });
  const scan = s.scan();
  await started.promise;
  const request = s.resume();
  recordMappedSale(s);
  release.resolve();
  const [, draft] = await Promise.all([scan, request]);
  assert.equal(repeated, false);
  assert.equal(draft.proposals[0].quantity, 4);
  assert.deepEqual(s.f.writes, []);
});

test('Resume counts an unbilled sale found by Order matching after the stock check', async (t) => {
  const s = await pausedInventory(t);
  await s.scan();
  t.mock.timers.tick(1_000);
  recordMappedSale(s);
  // Only Order matching saw this sale. The next stock search no longer returns it.
  const [sale] = s.orders.splice(0);
  function refreshOrder() {
    s.f.store.saveBillingOrders(s.item.companyId, s.account.id, 'standard', [
      { ...sale, marketplaceStatus: 'APPROVED', statusVerifiedAt: new Date().toISOString() },
    ]);
  }
  refreshOrder();
  let reads = 0;
  s.onNextOrders(async () => {
    reads++;
    s.onNextOrders(async () => {
      reads++;
    });
  });
  assert.equal((await s.resume()).proposals[0].quantity, 4);
  // A new verification time for the same evidence should still allow reuse.
  t.mock.timers.tick(1_000);
  refreshOrder();
  assert.equal((await s.resume()).proposals[0].quantity, 4);
  assert.equal(reads, 1);
  assert.deepEqual(s.f.writes, []);
});

for (const [reason, now, advance] of [
  ['the scheduled interval elapsed', '2026-11-20T08:00:00Z', 300_001],
  ['the sale day changed', '2026-11-20T18:29:59Z', 2_000],
] as const) {
  test(`Resume checks orders again when ${reason}`, async (t) => {
    const s = await pausedInventory(t, now);
    await s.scan();
    t.mock.timers.tick(advance);
    recordMappedSale(s);
    const draft = await s.resume();
    assert.equal(draft.proposals[0].quantity, 4);
    assert.deepEqual(s.f.writes, []);
  });
}

test('Resume rechecks after a partial supplemental lookup even inside the scheduled interval', async (t) => {
  const s = await pausedInventory(t);
  await s.scan();
  t.mock.timers.tick(1000);
  s.setPartialOrders(true);
  await s.scan();
  s.setPartialOrders(false);
  recordMappedSale(s);
  let reads = 0;
  s.onNextOrders(async () => {
    reads++;
  });
  const draft = await s.resume();
  assert.equal(reads, 1);
  assert.equal(draft.proposals[0].quantity, 4);
  assert.deepEqual(s.f.writes, []);
});

test('a failed seller check cannot make old reservations recent for Resume', async (t) => {
  const s = await pausedInventory(t);
  await s.scan();
  t.mock.timers.tick(1_000);
  s.setOrdersOffline(true);
  await s.scan();
  s.setOrdersOffline(false);
  recordMappedSale(s);
  const draft = await s.resume();
  assert.equal(draft.proposals[0].quantity, 4);
  assert.deepEqual(s.f.writes, []);
});

test('Resume keeps the original verified Tally time during an outage and reuses a successful order check', async (t) => {
  const s = await pausedInventory(t);
  await s.scan();
  const tallyAt = s.item.observedAt;
  t.mock.timers.tick(5_000);
  s.setTallyOutage('all');
  await s.service.refresh(s.item.companyId);
  recordMappedSale(s);
  await s.scan();
  let repeated = false;
  s.onNextOrders(async () => {
    repeated = true;
  });
  const draft = await s.resume();
  assert.equal(repeated, false);
  assert.equal(draft.calculation[0].inputs?.fallback, true);
  assert.equal(draft.calculation[0].inputs?.tallyAt, tallyAt);
  assert.equal(draft.proposals[0].quantity, 4);
  assert.deepEqual(s.f.writes, []);
});

test('a changed Tally balance invalidates the previous check inside the order interval', async (t) => {
  const s = await pausedInventory(t);
  await s.scan();
  t.mock.timers.tick(5_000);
  s.setPhysical(8);
  // Simulate the independent Tally poll. A manual Refresh also checks orders.
  s.f.store.update((state) => {
    const item = state.items.find((row) => row.id === s.item.id)!;
    item.physical = 8;
    item.observedAt = new Date().toISOString();
    item.version++;
  });
  recordMappedSale(s);
  const draft = await s.resume();
  assert.equal(draft.proposals[0].quantity, 3);
  assert.deepEqual(s.f.writes, []);
});

async function twoPickups(t: TestContext) {
  const s = await mappedInventory(t, 'manual', { coverage: false, tyreFloor: false });
  const other = s.service.snapshot().listings.find((row) => row.location === 'warehouse-b')!;
  s.service.mapping({
    listingId: other.id,
    itemId: s.item.id,
    listingVersion: other.version,
    confirmPackEvidence: true,
    packSize: 1,
    packSource: 'manual',
    sourceScope: 'company',
    tyreFloor: false,
  });
  await s.enableCoverage();
  return { s, other, companyId: s.item.companyId };
}

test('simultaneous Resume requests for two packs of one item share a single check', async (t) => {
  const { s, other, companyId } = await twoPickups(t);
  const ids = [s.listing.id, other.id];
  await s.service.pause(companyId, ids, true);
  let reads = 0;
  s.onNextOrders(async () => {
    reads++;
    s.onNextOrders(async () => {
      reads++;
    });
  });
  await Promise.all(ids.map((id) => s.service.pause(companyId, [id], false)));
  assert.equal(reads, 1);
  assert.deepEqual(
    s.service.review(companyId, ids).rows.map((row) => row.quantity),
    [7, 14],
  );
  assert.deepEqual(s.f.writes, []);
});

test('Publish progress counts eligible listings, rejects duplicate requests and ends with the review', async (t) => {
  const { s, other, companyId } = await twoPickups(t);
  s.service.edit(companyId, s.listing.id, 1);
  const review = s.service.review(companyId, [other.id, s.listing.id]);
  assert.equal(s.service.publicationProgress(review.id), null);
  const running = s.service.publish(review.id);
  assert.deepEqual(s.service.publicationProgress(review.id), { current: 1, total: 1 });
  assert.equal(s.service.publicationProgress('other'), null);
  await assert.rejects(s.service.publish(review.id), /fresh Inventory review/);
  const result = await running;
  assert.deepEqual(
    result.rows.map((row) => row.status),
    ['blocked', 'confirmed'],
  );
  assert.equal(s.service.publicationProgress(review.id), null);
  assert.equal(s.f.writes.length, 1);
});
