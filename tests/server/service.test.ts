import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { MarketplaceService } from '../../src/server/marketplace-service.js';
import { InputError } from '../../src/server/service.js';
import { mappedInventory, recordMappedSale } from '../support/mapped-inventory.js';
import { deferred, serverFixture as fixture } from '../support/server-fixture.js';

test('an edit or unlink opened before a mapping changed cannot alter its replacement', (t) => {
  const f = fixture(t);
  const listing = f.service.snapshot().listings[0];
  f.store.update((state) => {
    const current = state.listings.find((row) => row.id === listing.id)!;
    current.packSize = 2;
    current.version++;
  });
  const before = f.service.snapshot();
  assert.throws(() => f.service.edit('demo-a', listing.id, 1, listing.version), /listing changed/i);
  assert.throws(
    () => f.service.remove('demo-a', listing.id, true, listing.version),
    /listing changed/i,
  );
  assert.deepEqual(f.service.snapshot(), before);
  const current = before.listings.find((row) => row.id === listing.id)!;
  f.service.edit('demo-a', listing.id, 1, current.version, null);
  assert.throws(
    () => f.service.edit('demo-a', listing.id, 2, current.version, null),
    /draft changed/i,
  );
  assert.equal(
    f.service.edit('demo-a', listing.id, 2, current.version, 1).proposals[0].quantity,
    2,
  );
});

test('oversized calculations are blocked while valid manual drafts can still be saved', async (t) => {
  const f = fixture(t);
  const listing = f.service.snapshot().listings[0];
  f.store.update((state) => {
    state.items.find((row) => row.id === listing.itemId)!.physical = 5500;
  });
  const result = await f.service.calculateAvailable('demo-a', [listing.id]);
  assert.equal(result.calculation[0].status, 'blocked');
  assert.match(result.calculation[0].reason ?? '', /5000/);
  assert.equal(result.proposals.length, 0);
  assert.throws(() => f.service.edit('demo-a', listing.id, 5001), /5000/);
  assert.equal(f.service.edit('demo-a', listing.id, 5000).proposals[0].quantity, 5000);
  // This manual draft could be saved in a workspace before the cap was enforced.
  f.store.update((state) => {
    state.proposals[0].quantity = 5100;
  });
  assert.equal(f.service.snapshot().proposals[0].stale, true);
  const legacy = await f.service.calculateAvailable('demo-a', [listing.id]);
  assert.equal(legacy.calculation[0].status, 'blocked');
  assert.match(legacy.calculation[0].reason ?? '', /5000/);
  assert.equal(legacy.proposals[0].quantity, 5100);
  assert.match(f.service.review('demo-a', [listing.id]).rows[0].problem ?? '', /5000/);
  f.service.edit('demo-a', listing.id, 4999, listing.version, 5100);
  assert.equal(
    (await f.service.calculateAvailable('demo-a', [listing.id])).calculation[0].status,
    'blocked',
  );
  assert.equal(f.store.read().proposals[0].quantity, 4999);
});

test('live selectors hide an unused legacy seller without changing its saved name or real companies', (t) => {
  const f = fixture(t, 'live');
  f.store.update((state) => {
    state.accounts.push({
      id: 'flipkart-primary',
      marketplace: 'flipkart',
      name: 'HINGADTYRES',
      status: 'not-connected',
    });
    state.companies.push({
      id: 'tally:actual-company',
      name: 'HINGADTYRES',
      source: 'tally',
      automation: false,
      lastSuccess: null,
    });
  });
  assert.deepEqual(f.service.snapshot().accounts, []);
  assert.equal(f.service.snapshot().companies[0].name, 'HINGADTYRES');
  assert.equal(f.store.read().accounts[0].name, 'HINGADTYRES');
  f.store.updateMarketplace((marketplace) => {
    marketplace.accounts.push({
      id: 'flipkart-primary',
      name: 'HINGADTYRES',
      sellerId: null,
      lastRefreshedAt: null,
    });
  });
  assert.equal(f.service.snapshot().accounts[0].name, 'HINGADTYRES');
});

test('a legacy seller with saved listing records remains available without losing its history', (t) => {
  const f = fixture(t, 'live');
  f.store.update((state) => {
    state.accounts.push({
      id: 'saved-seller',
      marketplace: 'flipkart',
      name: 'Existing business',
      status: 'not-connected',
    });
    state.listings.push({
      id: 'saved-listing',
      accountId: 'saved-seller',
      sku: 'EXISTING-SKU',
      title: 'Existing product',
      location: 'saved-location',
      itemId: null,
      packSize: null,
      packEvidence: '',
      verified: false,
      observed: null,
      observedAt: null,
      policy: 'auto',
      remaining: null,
      paused: false,
      version: 1,
    });
  });
  assert.equal(f.service.snapshot().accounts[0].name, 'Existing business');
  assert.equal(f.service.snapshot().listings[0].sku, 'EXISTING-SKU');
});

test('a verified unmapped listing can use an existing item without creating source records', (t) => {
  const f = fixture(t);
  const before = f.service.snapshot();
  const previous = before.listings.find((row) => row.id === 'listing-9')!;
  const result = f.service.mapping({
    listingId: previous.id,
    itemId: 'item-d',
    confirmPackEvidence: true,
  });
  const mapped = result.listings.find((row) => row.id === previous.id)!;
  assert.deepEqual(mapped, { ...previous, itemId: 'item-d', version: previous.version + 1 });
  assert.deepEqual(result.items, before.items);
  assert.deepEqual(result.accounts, before.accounts);
  assert.equal(result.listings.length, before.listings.length);
  assert.equal(result.activity[0].operation, 'mapping-added');
  assert.equal(result.activity[0].companyId, 'demo-a');
  assert.equal(f.service.calculate('demo-a', [mapped.id]).proposals[0].quantity, 8);
});

test('mapping rejects missing records, existing mappings and unconfirmed pack evidence atomically', (t) => {
  const f = fixture(t);
  const before = f.service.snapshot();
  for (const input of [
    { listingId: 'missing', itemId: 'item-d', confirmPackEvidence: true },
    { listingId: 'listing-9', itemId: 'missing', confirmPackEvidence: true },
    { listingId: 'listing-1', itemId: 'item-d', confirmPackEvidence: true },
    { listingId: 'listing-9', itemId: 'item-d', confirmPackEvidence: false },
    { listingId: 'listing-9', itemId: 'item-d', confirmPackEvidence: 'true' },
  ]) {
    assert.throws(() => f.service.mapping(input), InputError);
    assert.deepEqual(f.service.snapshot(), before);
  }
  for (const change of [{ verified: false }, { packSize: null }]) {
    f.store.update((state) => {
      Object.assign(
        state.listings.find((row) => row.id === 'listing-9')!,
        { verified: true, packSize: 1 },
        change,
      );
    });
    const unverified = f.service.snapshot();
    assert.throws(
      () =>
        f.service.mapping({ listingId: 'listing-9', itemId: 'item-d', confirmPackEvidence: true }),
      /pack evidence/i,
    );
    assert.deepEqual(f.service.snapshot(), unverified);
  }
});

test('commands reject empty, malformed, missing and mixed-company destination sets', async (t) => {
  const f = fixture(t);
  const before = f.service.snapshot();
  for (const ids of [undefined, 'listing-1', [], [1], ['missing'], ['listing-1', 'listing-8']]) {
    assert.throws(() => f.service.calculate('demo-a', ids), InputError);
    assert.throws(() => f.service.review('demo-a', ids), InputError);
    await assert.rejects(f.service.pause('demo-a', ids, true), InputError);
    assert.deepEqual(f.service.snapshot(), before);
  }
  assert.throws(() => f.service.calculate('missing', ['listing-1']), InputError);
  await assert.rejects(f.service.pause('demo-a', ['listing-1'], 'true'), InputError);
  assert.deepEqual(f.service.snapshot(), before);
});

test('manual proposals require a non-negative whole number within available stock', (t) => {
  const f = fixture(t);
  const before = f.service.snapshot();
  for (const quantity of [-1, 0.5, '1', null, Number.NaN, Number.POSITIVE_INFINITY, 6]) {
    assert.throws(() => f.service.edit('demo-a', 'listing-1', quantity), InputError);
    assert.deepEqual(f.service.snapshot(), before);
  }
  assert.equal(f.service.edit('demo-a', 'listing-1', 0).proposals[0].quantity, 0);
});

test('unknown stock and unverified packs cannot produce a zero or normal proposal', (t) => {
  const f = fixture(t);
  for (const problem of ['unknown-stock', 'unverified-pack'] as const) {
    f.store.update((state) => {
      state.items.find((row) => row.id === 'item-a')!.physical =
        problem === 'unknown-stock' ? null : 4;
      state.listings.find((row) => row.id === 'listing-1')!.verified =
        problem !== 'unverified-pack';
    });
    const before = f.service.snapshot();
    assert.throws(() => f.service.calculate('demo-a', ['listing-1']), InputError);
    assert.throws(() => f.service.calculate('demo-a', ['listing-1'], true), InputError);
    assert.throws(() => f.service.edit('demo-a', 'listing-1', 0), InputError);
    assert.deepEqual(f.service.snapshot(), before);
  }
});
test('aged stock blocks proposals and review even while the Tally connection remains online', async (t) => {
  const f = fixture(t, 'live', {
    createTallyReader: () => ({
      async listCompanies() {
        return [{ externalId: 'company-a', name: 'Company A' }];
      },
      async readStock() {
        return [{ externalId: 'item-a', name: 'Tyre A', unit: 'tyres', physical: 4 }];
      },
    }),
  });
  await f.service.refresh();
  f.store.update((state) => {
    state.accounts.push({
      id: 'flipkart-primary',
      name: 'Fixture seller',
      marketplace: 'flipkart',
      status: 'not-connected',
    });
    state.listings.push({
      id: 'live-listing',
      accountId: 'flipkart-primary',
      sku: 'TEST-PAIR',
      title: 'Test pair',
      location: 'Test location',
      itemId: state.items[0].id,
      packSize: 2,
      sourceScope: 'company',
      tyreFloor: true,
      packEvidence: 'Fixture metadata',
      verified: true,
      observed: 5,
      observedAt: state.items[0].observedAt,
      policy: 'auto',
      remaining: null,
      paused: false,
      version: 1,
    });
  });
  const fresh = f.service.calculate('tally:company-a', ['live-listing']);
  assert.equal(fresh.proposals[0].quantity, 5);
  assert.equal(f.service.review('tally:company-a', ['live-listing']).matchedCount, 1);

  f.store.update((state) => {
    state.items[0].observedAt = '2000-01-01T00:00:00.000Z';
  });
  const before = f.service.snapshot();
  assert.equal(before.connection.tally, 'online');
  assert.equal(before.proposals[0].stale, false, 'the captured source version has not changed');
  assert.match(before.proposals[0].reviewProblem!, /Tally stock is stale/);
  assert.throws(
    () => f.service.calculate('tally:company-a', ['live-listing']),
    /Tally stock is stale/,
  );
  assert.throws(
    () => f.service.calculate('tally:company-a', ['live-listing'], true),
    /Tally stock is stale/,
  );
  assert.throws(() => f.service.edit('tally:company-a', 'live-listing', 0), /Tally stock is stale/);
  assert.match(
    f.service.review('tally:company-a', ['live-listing']).rows[0].problem!,
    /Tally stock is stale/,
  );
  assert.deepEqual(f.service.snapshot(), before);
  f.store.update((state) => {
    state.items[0].observedAt = new Date(Date.now() + 3_600_000).toISOString();
  });
  assert.throws(
    () => f.service.calculate('tally:company-a', ['live-listing']),
    /Tally stock is stale/,
  );
});

test('calculation is limited to its explicit company scope and failed scope is atomic', (t) => {
  const f = fixture(t);
  const initial = f.service.snapshot();
  const result = f.service.calculate('demo-a', ['listing-1', 'listing-1', 'listing-3']);
  assert.deepEqual(result.proposals.map((row) => row.listingId).sort(), ['listing-1', 'listing-3']);
  assert.deepEqual(
    result.proposals.map((row) => row.quantity),
    [5, 5],
  );
  assert.deepEqual(
    result.items,
    initial.items,
    'unmapped stock items and physical stock are preserved',
  );
  assert.deepEqual(
    result.listings,
    initial.listings,
    'calculation cannot alter marketplace observations or policies',
  );
  const saved = f.service.snapshot();
  assert.throws(() => f.service.calculate('demo-a', ['listing-2', 'listing-8']), InputError);
  assert.deepEqual(
    f.service.snapshot(),
    saved,
    'an invalid second row cannot partially save the first row',
  );
});

test('bulk Calculate prepares nineteen drafts and identifies the pack that needs confirmation', async (t) => {
  const f = fixture(t);
  const ids = f.store.update((state) => {
    const sample = state.listings.find((listing) => listing.id === 'listing-1')!;
    return Array.from({ length: 20 }, (_, index) => {
      const id = `bulk-${index}`;
      state.listings.push({ ...sample, id, sku: id, verified: index !== 7 });
      return id;
    });
  });
  const result = await f.service.calculateAvailable('demo-a', ids);
  assert.equal(result.calculation.filter((row) => row.status === 'ready').length, 19);
  assert.deepEqual(
    result.calculation.filter((row) => row.status === 'blocked'),
    [
      {
        listingId: 'bulk-7',
        status: 'blocked',
        reason: 'Verify the mapping and pack size first.',
        fix: 'pack',
      },
    ],
  );
  assert.equal(result.proposals.length, 19);
  assert.equal(
    result.proposals.some((row) => row.listingId === 'bulk-7'),
    false,
  );
  assert.deepEqual(f.service.snapshot().proposals, result.proposals);
});

test('the running workspace refreshes only saved calculated drafts after restart and keep-back changes', async (t) => {
  const f = fixture(t);
  f.service.calculate('demo-a', ['listing-1']);
  await f.service.pause('demo-a', ['listing-5', 'listing-6'], false);
  f.service.edit('demo-a', 'listing-2', 0);
  const before = f.store.read();
  const originalDraft = (id: string) => before.proposals.find((draft) => draft.listingId === id);
  f.service.setKeepBack('demo-a', 'item-a', 1, 4);
  f.reopen();
  const history = f.service.snapshot().activity;
  assert.ok(history.length);
  f.service.start();
  await f.service.idle();
  const refreshed = f.service.snapshot();
  assert.deepEqual(refreshed.activity.slice(-history.length), history);
  for (const id of ['listing-1', 'listing-5']) {
    const draft = refreshed.proposals.find((row) => row.listingId === id)!;
    assert.equal(draft.quantity, 0);
    assert.equal(draft.stale, false);
  }
  assert.deepEqual(
    f.store.read().proposals.find((p) => p.listingId === 'listing-2'),
    originalDraft('listing-2'),
  );
  assert.equal(refreshed.proposals.find((p) => p.listingId === 'listing-2')!.stale, true);
  assert.deepEqual(
    refreshed.proposals.find((p) => p.listingId === 'listing-6'),
    originalDraft('listing-6'),
  );
  assert.equal(refreshed.proposals.length, before.proposals.length);
  assert.deepEqual(refreshed.listings, before.listings);
  assert.equal(refreshed.companies[0].automation, false);

  f.service.setKeepBack('demo-a', 'item-a', 2, 0);
  await f.service.idle();
  assert.equal(
    f.service.snapshot().proposals.find((p) => p.listingId === 'listing-5')!.quantity,
    5,
  );
});

test('an unverified stale proposal keeps its old quantity and reason until the background retry succeeds', async (t) => {
  let scheduled!: { run: () => void; delay: number };
  let now = 0;
  const f = fixture(t, 'demo', {
    timers: {
      now: () => now,
      schedule(run, delay) {
        scheduled = { run, delay };
        return () => {};
      },
    },
  });
  async function nextCheck() {
    assert.equal(scheduled.delay, 15_000, 'a blocked listing must not slow down other listings');
    now += scheduled.delay;
    scheduled.run();
    await f.service.idle();
  }
  f.service.calculate('demo-a', ['listing-1']);
  await f.service.pause('demo-a', ['listing-6'], false);
  f.store.update((state) => {
    state.listings[0].verified = false;
    state.listings[0].version++;
    state.items[0].physical = 7;
    state.items[0].version++;
  });
  const activities = f.store.read().activity;
  f.service.start();
  await f.service.idle();
  const waiting = f.service.snapshot();
  assert.equal(waiting.proposals[0].quantity, 5);
  assert.equal(waiting.proposals[0].stale, true);
  assert.match(waiting.listings[0].proposalIssue!, /Verify the mapping and pack size/);
  assert.match(waiting.proposals[0].reviewProblem!, /Verify the mapping and pack size/);
  assert.match(
    f.service.review('demo-a', ['listing-1']).rows[0].problem!,
    /Verify the mapping and pack size/,
  );
  f.store.update((state) => {
    const otherItem = state.items.find((item) => item.id === 'item-b')!;
    otherItem.physical = 0;
    otherItem.version++;
  });
  await nextCheck();
  const other = f.service.snapshot().proposals.find((p) => p.listingId === 'listing-6')!;
  assert.equal(other.quantity, 0);
  assert.equal(other.stale, false);
  const writes = t.mock.method(f.store, 'update');
  await nextCheck();
  assert.equal(writes.mock.callCount(), 0, 'unchanged blocked inputs wait before retrying');
  assert.deepEqual(f.store.read().activity, activities);
  f.store.update((state) => {
    state.listings[0].verified = true;
    state.listings[0].version++;
  });
  await nextCheck();
  const refreshed = f.service.snapshot();
  const recovered = refreshed.proposals.find((p) => p.listingId === 'listing-1')!;
  assert.equal(recovered.quantity, 7);
  assert.equal(recovered.stale, false);
  assert.equal(refreshed.listings[0].proposalIssue, undefined);
});

test('explicit Calculate replaces selected manual quantities including zero and leaves live policies alone', async (t) => {
  const f = fixture(t);
  const original = f.service.snapshot().listings;
  f.service.edit('demo-a', 'listing-1', 1);
  f.service.calculate('demo-a', ['listing-2'], true);
  f.service.edit('demo-a', 'listing-5', 1);
  const result = await f.service.calculateAvailable('demo-a', [
    'listing-1',
    'listing-2',
    'listing-3',
  ]);
  assert.deepEqual(
    result.proposals.map((row) => [row.listingId, row.quantity, row.edited]).sort(),
    [
      ['listing-1', 5, false],
      ['listing-2', 5, false],
      ['listing-3', 5, false],
      ['listing-5', 1, true],
    ],
  );
  assert.deepEqual(result.listings, original);
  assert.equal(result.publishingEnabled, false);
  assert.throws(() => f.service.edit('demo-a', 'listing-1', 6), InputError);
});

test('a changed source marks a manual draft stale until Calculate replaces it', (t) => {
  const f = fixture(t);
  f.service.edit('demo-a', 'listing-1', 1);
  f.store.update((state) => {
    const item = state.items.find((row) => row.id === 'item-a')!;
    item.physical = 0;
    item.version++;
  });
  const review = f.service.review('demo-a', ['listing-1']);
  assert.equal(review.rows[0].stale, true);
  assert.match(review.rows[0].problem!, /changed/i);
  const afterCalculate = f.service.calculate('demo-a', ['listing-1']);
  assert.deepEqual(
    [
      afterCalculate.proposals[0].quantity,
      afterCalculate.proposals[0].edited,
      afterCalculate.proposals[0].stale,
    ],
    [0, false, false],
  );
  assert.equal(f.service.review('demo-a', ['listing-1']).rows[0].problem, null);
});

test('review captures destinations and does not expand when later proposals are added', (t) => {
  const f = fixture(t);
  f.store.update((state) => {
    state.listings.find((row) => row.id === 'listing-1')!.observed = 0;
  });
  const missing = f.service.review('demo-a', ['listing-1']);
  assert.equal(missing.rows[0].quantity, null, 'an absent proposal is not zero');
  f.service.calculate('demo-a', ['listing-1']);
  const captured = f.service.review('demo-a', ['listing-1']);
  f.service.calculate('demo-a', ['listing-2', 'listing-3']);
  assert.deepEqual(
    captured.rows.map((row) => row.listingId),
    ['listing-1'],
  );
  assert.equal(captured.companyId, 'demo-a');
  assert.equal(captured.rows[0].account, 'Sample seller · Flipkart');
  assert.equal(captured.rows[0].location, 'Sample warehouse');
  assert.equal(captured.publishingEnabled, false);
});

test('Calculate skips paused destinations and preserves both manual drafts and pending resumes', async (t) => {
  const f = fixture(t);
  const paused = ['listing-5', 'listing-6'];
  await f.service.pause('demo-a', paused, true);
  f.service.edit('demo-a', paused[0], 0);
  await f.service.pause('demo-a', [paused[1]], false);
  const before = f.store.read();
  const skipped = paused.map((listingId) => ({ listingId, status: 'skipped-paused' }));
  const onlyPaused = await f.service.calculateAvailable('demo-a', paused);
  assert.deepEqual(onlyPaused.calculation, skipped);
  assert.deepEqual(f.store.read(), before);
  const mixed = await f.service.calculateAvailable('demo-a', ['listing-1', ...paused]);
  assert.deepEqual(mixed.calculation, [{ listingId: 'listing-1', status: 'ready' }, ...skipped]);
  assert.deepEqual(
    mixed.proposals.filter((draft) => paused.includes(draft.listingId)),
    before.proposals,
  );
  assert.equal(
    f.service.review('demo-a', [paused[1]]).rows[0].policy,
    'Resume Tally sync · 1 sale remaining',
  );
});

test('bulk Resume stages only selected paused destinations and retains their sales allowances', async (t) => {
  const f = fixture(t);
  f.store.update((state) => {
    for (const row of state.listings) {
      if (row.id === 'listing-5' || row.id === 'listing-6') row.observed = 0;
    }
  });
  const original = f.service.snapshot();
  await f.service.pause('demo-a', ['listing-5', 'listing-6'], true);
  await f.service.pause('demo-a', ['listing-5', 'listing-6'], false);
  const review = f.service.review('demo-a', ['listing-5', 'listing-6']);
  assert.deepEqual(
    review.rows.map((row) => [row.quantity, row.policy, row.problem]),
    [
      [5, 'Resume Tally sync', null],
      [1, 'Resume Tally sync · 1 sale remaining', null],
    ],
  );
  f.service.edit('demo-a', 'listing-5', 0);
  f.service.edit('demo-a', 'listing-6', 0);
  const unrelated = f.service
    .edit('demo-a', 'listing-2', 2)
    .proposals.find((p) => p.listingId === 'listing-2')!;
  const resumed = await f.service.pause('demo-a', ['listing-5', 'listing-2', 'listing-6'], false);
  assert.deepEqual(
    resumed.proposals.find((p) => p.listingId === 'listing-2'),
    unrelated,
  );
  const resumedDrafts = resumed.proposals.filter((p) => p.listingId !== 'listing-2');
  assert.deepEqual(
    resumedDrafts.map((p) => [p.listingId, p.quantity, p.edited, p.stale]),
    [
      ['listing-5', 5, false, false],
      ['listing-6', 1, false, false],
    ],
  );
  for (const id of ['listing-5', 'listing-6']) {
    const before = original.listings.find((row) => row.id === id)!;
    const after = resumed.listings.find((row) => row.id === id)!;
    assert.deepEqual(
      [after.policy, after.remaining, after.observed],
      [before.policy, before.remaining, before.observed],
    );
    assert.equal(after.paused, true);
    assert.equal(resumed.proposals.find((draft) => draft.listingId === id)?.resumeOnPublish, true);
  }
});

test('explicit unlink keeps remote stock unchanged and allows a confirmed remapping', (t) => {
  const f = fixture(t);
  f.service.calculate('demo-a', ['listing-1']);
  const before = f.service.snapshot().listings.find((row) => row.id === 'listing-1')!;
  assert.throws(() => f.service.remove('demo-a', 'listing-1', false), InputError);
  const removed = f.service.remove('demo-a', 'listing-1', true);
  const listing = removed.listings.find((row) => row.id === 'listing-1')!;
  assert.equal(listing.itemId, null);
  assert.equal(listing.observed, before.observed);
  assert.equal(
    removed.proposals.some((row) => row.listingId === 'listing-1'),
    false,
  );
  assert.throws(
    () =>
      f.service.mapping({ listingId: 'listing-1', itemId: 'item-a', confirmPackEvidence: false }),
    InputError,
  );
  const remapped = f.service.mapping({
    listingId: 'listing-1',
    itemId: 'item-a',
    confirmPackEvidence: true,
  });
  assert.equal(remapped.listings.find((row) => row.id === 'listing-1')!.itemId, 'item-a');
  assert.equal(remapped.items.length, removed.items.length);
});

test('Calculate subtracts saved reservations and keep-back for the tracked sample company', async (t) => {
  const { store, service, folder } = fixture(t);
  store.installDemoWorkspace();
  const marketplace = new MarketplaceService(store, folder);
  t.after(async () => {
    marketplace.stop();
    await marketplace.idle();
  });
  const company = 'demo-integration';
  await marketplace.inventoryReservations(company);
  const result = await service.calculateAvailable(company, ['demo-retail-single']);
  assert.equal(result.calculation[0].status, 'ready', result.calculation[0].reason);
  assert.ok(result.calculation[0].inputs?.ordersAt);
  assert.equal(
    result.proposals.find((row) => row.listingId === 'demo-retail-single')?.quantity,
    18,
  );
});

test('Calculate uses only saved evidence and replaces a manual edit only after successful verification', async (t) => {
  const s = await mappedInventory(t);
  const { companyId } = s.item;
  const ids = [s.listing.id];
  const calculate = () => s.service.calculateAvailable(companyId, ids);
  s.service.edit(companyId, s.listing.id, 1);
  const missing = await calculate();
  assert.equal(missing.calculation[0].status, 'blocked');
  assert.match(missing.calculation[0].reason!, /Refresh inventory/);
  assert.equal(missing.proposals[0].quantity, 1);
  assert.equal(missing.proposals[0].edited, true);

  await s.service.inventoryReservations(companyId);
  const before = s.service.snapshot();
  const coverage = s.f.store.readStockCoverage(companyId);
  const inputs = s.f.store.readReservationInputs(companyId);
  const stock = t.mock.method(s.f.service, 'availableStock');
  const orders = t.mock.method(s.f.service, 'inventoryReservations');
  const checks = t.mock.method(s.f.service, 'checkStockOrders');
  recordMappedSale(s);
  for (let i = 0; i < 2; i++) {
    const result = await calculate();
    assert.equal(result.calculation[0].status, 'ready');
    assert.deepEqual(result.calculation[0].inputs, {
      tallyAt: before.items[0].observedAt,
      ordersAt: before.inventoryReservations![companyId].items[s.item.id].checkedAt,
      fallback: false,
    });
    assert.deepEqual([result.proposals[0].quantity, result.proposals[0].edited], [7, false]);
    assert.deepEqual(result.inventoryReservations, before.inventoryReservations);
    assert.deepEqual(s.f.store.readStockCoverage(companyId), coverage);
    assert.deepEqual(s.f.store.readReservationInputs(companyId), inputs);
  }
  for (const spy of [stock, orders, checks]) assert.equal(spy.mock.callCount(), 0);
  assert.deepEqual(s.f.writes, []);
  await s.service.inventoryReservations(companyId);
  assert.equal((await calculate()).proposals[0].quantity, 6);
});

test('old saved stock is available for a draft and review but cannot bypass Publish checks', async (t) => {
  const s = await mappedInventory(t);
  const { companyId } = s.item;
  const ids = [s.listing.id];
  await s.service.inventoryReservations(companyId);
  const old = new Date(Date.now() - 3600000).toISOString();
  s.f.store.update((state) => {
    state.items[0].observedAt = old;
    state.companies[0].lastSuccess = old;
  });
  const result = await s.service.calculateAvailable(companyId, ids);
  assert.equal(result.calculation[0].inputs?.tallyAt, old);
  assert.equal(result.proposals[0].quantity, 7);
  const review = await s.service.prepareReview(companyId, ids);
  assert.equal(review.rows[0].problem, null);
  const published = (await s.service.publish(review.id)).rows[0];
  assert.equal(published.status, 'blocked');
  assert.match(published.message, /Tally stock is stale/);
  assert.deepEqual(s.f.writes, []);
});

test('Calculate can finish from saved data while a scheduled seller check is waiting', async (t) => {
  const s = await mappedInventory(t);
  const { companyId } = s.item;
  await s.service.inventoryReservations(companyId);
  const started = deferred();
  const release = deferred();
  s.onNextOrders(async () => {
    started.resolve();
    await release.promise;
  });
  const check = s.f.service.checkStockOrders(companyId, {});
  await started.promise;
  try {
    const draft = s.service.calculateAvailable(companyId, [s.listing.id]);
    const result = await Promise.race([
      draft,
      new Promise<null>((resolve) => setImmediate(() => resolve(null))),
    ]);
    assert.equal(result?.proposals[0].quantity, 7);
  } finally {
    release.resolve();
    await check;
  }
});

test('a failed discovery keeps the last verified balance available to guarded calculations', async (t) => {
  const s = await mappedInventory(t);
  const ids = [s.listing.id];
  const { companyId } = s.item;
  await s.service.inventoryReservations(companyId);
  await s.service.calculateAvailable(companyId, ids);
  const prior = s.service.snapshot().companies[0].lastSuccess;
  s.setTallyOutage('all');
  const missed = await s.service.discoverCompanies();
  assert.equal(missed.connection.tally, 'offline');
  assert.equal(missed.companies[0].lastSuccess, prior);
  const calculated = await s.service.calculateAvailable(companyId, ids);
  assert.equal(calculated.calculation[0].status, 'ready', calculated.calculation[0].reason);
  assert.equal(calculated.items[0].observedAt, prior);
  assert.equal(s.f.writes.length, 0);
});

async function scheduledInventory(t: TestContext) {
  const s = await mappedInventory(t);
  s.service.automation(s.item.companyId, true);
  s.f.store.update((state) => {
    state.settings.tallySeconds = 300;
    state.settings.marketplaceSeconds = 500;
  });
  const tasks = new Map<() => void, number>();
  const running = s.inventory({
    now: Date.now,
    schedule(callback, delay) {
      tasks.set(callback, delay);
      return () => tasks.delete(callback);
    },
  });
  running.start();
  await running.idle();
  const tick = async () => {
    const next = [...tasks].filter(([, delay]) => delay === 300_000);
    assert.equal(next.length, 1, 'one Tally timer at the configured interval');
    const [[fire]] = next;
    tasks.delete(fire);
    fire();
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  return { s, running, tick };
}

test('a second manual refresh during publication sends the newer zero after confirmation', async (t) => {
  const s = await mappedInventory(t);
  s.service.automation(s.item.companyId, true);
  const firstWrite = deferred();
  const release = deferred();
  const original = s.f.client.updateStock.bind(s.f.client);
  t.mock.method(s.f.client, 'updateStock', async (...args: Parameters<typeof original>) => {
    firstWrite.resolve();
    await release.promise;
    return original(...args);
  });
  const refresh = () =>
    s.service.refreshInventory(s.item.companyId, s.account.id, { background: true });
  try {
    const first = await refresh();
    await firstWrite.promise;
    s.setPhysical(0);
    const next = await refresh();
    assert.notEqual(first.refresh.backgroundId, next.refresh.backgroundId);
    release.resolve();
    await s.service.idle();
    assert.deepEqual(
      s.f.writes.map((row) => row.quantity),
      [7, 0],
    );
  } finally {
    release.resolve();
    await s.service.idle();
  }
});

test('another refresh for the same scope preserves the previous tab’s partial result', async (t) => {
  const s = await mappedInventory(t);
  const refresh = () =>
    s.service.refreshInventory(s.item.companyId, s.account.id, { background: true });
  s.f.setFailImport(true);
  const first = await refresh();
  await s.service.idle();
  s.f.setFailImport(false);
  const second = await refresh();
  await s.service.idle();
  assert.notEqual(first.refresh.backgroundId, second.refresh.backgroundId);
  const reports = s.service.snapshot().inventoryRefreshes!;
  const earlier = reports.find((job) => job.id === first.refresh.backgroundId);
  assert.equal(earlier?.partial, true);
  assert.match(earlier!.message, /Could not refresh listings/);
  assert.equal(reports.find((job) => job.id === second.refresh.backgroundId)?.partial, false);
});

test('background Inventory refresh returns stock first, shares pending work and drains before shutdown', async (t) => {
  const { s, running, tick } = await scheduledInventory(t);
  const { promise: gate, resolve: release } = deferred();
  const original = s.f.service.refreshInventoryCatalogues.bind(s.f.service);
  const imports = t.mock.method(
    s.f.service,
    'refreshInventoryCatalogues',
    async (accounts?: ReadonlySet<string>) => {
      await gate;
      return original(accounts);
    },
  );
  try {
    s.setPhysical(18);
    const refresh = () =>
      running.refreshInventory(s.item.companyId, s.account.id, { background: true });
    const first = await refresh();
    assert.equal(first.items[0].physical, 18);
    assert.equal(first.inventoryRefreshes?.[0].pending, true);
    assert.equal((await refresh()).refresh.backgroundId, first.refresh.backgroundId);
    assert.equal(imports.mock.callCount(), 1);
    s.setPhysical(12);
    await tick();
    assert.equal(running.snapshot().items[0].physical, 12);
    running.stop();
    let finished = false;
    const idle = running.idle().then(() => {
      finished = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(finished, false);
    release();
    await idle;
    const result = running.snapshot().inventoryRefreshes?.[0];
    assert.equal(result?.pending, false);
    assert.match(result!.message, /Refreshed listings/);
  } finally {
    release();
    running.stop();
    await running.idle();
  }
});

test('a failed Tally check retries on schedule while Flipkart is still reading orders', async (t) => {
  const { s, running, tick } = await scheduledInventory(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { promise: gate, resolve: release } = deferred();
  let waiting = false;
  s.onNextOrders(async () => {
    waiting = true;
    await gate;
  });
  try {
    s.setTallyOutage('all');
    await tick();
    assert.ok(waiting);
    assert.equal(running.snapshot().connection.tally, 'offline');
    assert.ok(running.snapshot().connection.nextPoll, 'retry scheduled during marketplace work');
    t.mock.timers.tick(10_000);
    assert.match(running.logs(), /tally-poll still running after 10000 ms, phase pending stock/);
    s.setTallyOutage(null);
    s.setPhysical(10);
    await tick();
    assert.equal(running.snapshot().connection.tally, 'online');
    assert.equal(running.snapshot().items[0].physical, 10);
    await tick();
    assert.equal(s.f.writes.length, 0);
  } finally {
    release();
    await running.idle();
    running.stop();
  }
  assert.match(running.logs(), /tally-poll ended after 10000 ms/);
});

test('Tally zero during an in-flight update is published once after confirmation', async (t) => {
  const { s, running, tick } = await scheduledInventory(t);
  const { promise: gate, resolve: release } = deferred();
  const original = s.f.client.updateStock.bind(s.f.client);
  const writes = t.mock.method(
    s.f.client,
    'updateStock',
    async (...args: Parameters<typeof original>) => {
      await gate;
      return original(...args);
    },
  );
  try {
    await tick();
    assert.equal(writes.mock.callCount(), 1);
    s.setPhysical(0);
    await tick();
    await tick();
    assert.equal(running.snapshot().items[0].physical, 0);
    assert.equal(writes.mock.callCount(), 1);
    release();
    await running.idle();
    assert.deepEqual(
      s.f.writes.map((row) => row.quantity),
      [7, 0],
    );
  } finally {
    release();
    running.stop();
    await running.idle();
  }
});

test('a Tally poll leaves positive work to the active order scan but can still send a new zero', async (t) => {
  const { s, running, tick } = await scheduledInventory(t);
  const entered = deferred();
  const release = deferred();
  s.onNextOrders(async () => {
    entered.resolve();
    await release.promise;
  });
  const publish = t.mock.method(s.f.service, 'publishInventory');
  const refreshing = running.refreshInventory(s.item.companyId);
  try {
    await entered.promise;
    await tick();
    assert.equal(publish.mock.callCount(), 0);
    s.setPhysical(0);
    await tick();
    assert.deepEqual(
      s.f.writes.map((row) => row.quantity),
      [0],
    );
  } finally {
    release.resolve();
    await refreshing;
    running.stop();
    await running.idle();
  }
  assert.equal(publish.mock.callCount(), 1);
});

for (const resolved of [true, false]) {
  test(`Refresh counts a delayed Flipkart readback only after the exact request is confirmed (resolved: ${resolved})`, async (t) => {
    const s = await mappedInventory(t);
    s.service.automation(s.item.companyId, true);
    s.setPhysical(18);
    const read = s.f.client.getListing.bind(s.f.client);
    let stale = true;
    t.mock.method(s.f.client, 'getListing', async (...args: Parameters<typeof read>) => {
      const listing = await read(...args);
      if (stale && s.f.writes.length) listing.locations[0].quantity = 5;
      return listing;
    });
    const publish = s.f.service.publishInventory.bind(s.f.service);
    t.mock.method(s.f.service, 'publishInventory', async (...args: Parameters<typeof publish>) => {
      const result = await publish(...args);
      assert.equal(result.status, 'uncertain');
      // A scheduled read can finish while Refresh processes the remaining listings.
      stale = !resolved;
      await s.f.service.recheckStockSubmissions(Date.now() + 30_000);
      return result;
    });
    const { refresh } = await s.service.refreshInventory(s.item.companyId);
    assert.equal(s.f.writes.length, 1);
    assert.equal(
      s.f.store.readMarketplace().changes[0].state,
      resolved ? 'confirmed' : 'uncertain',
    );
    if (resolved) {
      assert.match(refresh.message, /1 stock update confirmed/);
      assert.doesNotMatch(refresh.message, /needs attention|awaiting stock confirmation/);
      assert.equal(refresh.partial, false);
    } else {
      assert.doesNotMatch(refresh.message, /stock update confirmed/);
      assert.match(refresh.message, /1 stock update needs attention/);
      assert.equal(refresh.partial, true);
    }
  });
}

test('overlapping automatic passes share the same pending listing check', async (t) => {
  const { s, running, tick } = await scheduledInventory(t);
  const entered = deferred();
  const release = deferred();
  const getListing = s.f.client.getListing.bind(s.f.client);
  t.mock.method(s.f.client, 'getListing', async (...args: Parameters<typeof getListing>) => {
    entered.resolve();
    await release.promise;
    return getListing(...args);
  });
  const publish = t.mock.method(s.f.service, 'publishInventory');
  try {
    await tick();
    await entered.promise;
    const refresh = running.refresh(s.item.companyId);
    await new Promise<void>((resolve) => setImmediate(resolve));
    release.resolve();
    await refresh;
    await running.idle();
    assert.equal(publish.mock.callCount(), 1);
    assert.deepEqual(
      s.f.writes.map((row) => row.quantity),
      [7],
    );
  } finally {
    release.resolve();
    running.stop();
    await running.idle();
  }
});

test('a reservation block applies to all positive siblings for one pass and leaves other items eligible', async (t) => {
  const s = await mappedInventory(t, 'manual', {
    coverage: false,
    additionalStock: [{ externalId: 'other', name: 'Other', unit: 'pieces', physical: 16 }],
  });
  const { companyId } = s.item;
  s.f.remote.get('seller-a')!.push({
    ...s.remote,
    id: 'other-offer',
    sku: 'OTHER',
    locations: [{ ...s.remote.locations[0] }],
  });
  await s.f.service.refresh(s.account.id);
  const state = s.service.snapshot();
  const other = state.items.find((row) => row.externalId === 'other')!;
  for (const listing of state.listings.filter((row) => row.id !== s.listing.id)) {
    s.service.mapping({
      listingId: listing.id,
      itemId: listing.sku === 'OTHER' ? other.id : s.item.id,
      listingVersion: listing.version,
      confirmPackEvidence: true,
      packSize: 2,
      packSource: 'manual',
      sourceScope: 'company',
      tyreFloor: false,
    });
  }
  await s.enableCoverage();
  s.service.automation(companyId, true);
  const issue = 'An unresolved sale needs review.';
  const scan = t.mock.method(
    s.f.service,
    'checkStockOrders',
    async (_company: string, _batch: object, blocks?: Map<string, string>) => {
      blocks?.set(s.item.id, issue);
      return issue;
    },
  );
  const publish = t.mock.method(s.f.service, 'publishInventory');
  const first = await s.service.refreshInventory(companyId);
  assert.equal(first.refresh.partial, true);
  assert.match(first.refresh.message, /2 stock updates need attention/);
  const siblings = first.listings.filter((row) => row.itemId === s.item.id);
  assert.equal(siblings.length, 2);
  for (const row of siblings) {
    assert.equal(row.automationStatus, issue);
    assert.equal(row.syncPendingItemVersion, s.item.version);
  }
  assert.equal(publish.mock.callCount(), 1);
  assert.deepEqual(
    s.f.writes.map((row) => row.quantity),
    [8],
  );
  scan.mock.restore();
  const next = await s.service.refreshInventory(companyId);
  assert.equal(next.refresh.partial, false, next.refresh.message);
  assert.deepEqual(
    s.f.writes.map((row) => row.quantity),
    [8, 7, 7],
  );
});
