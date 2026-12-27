import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { automaticRetryAt, blocksListing } from '../../../src/server/marketplace-publication.js';
import {
  readMarketplace,
  writeMarketplace,
} from '../../../src/server/storage/marketplace-records.js';
import { marketplaceData } from '../../support/marketplace-fixture.js';
import { queryFile, storageFixture as fixture } from '../../support/server-fixture.js';

test('a legacy account placeholder is not a marketplace account until explicitly added', (t) => {
  const store = fixture(t).open('live');
  store.update((state) => {
    state.accounts.push({
      id: 'flipkart-primary',
      name: 'Legacy seller',
      marketplace: 'flipkart',
      status: 'not-connected',
    });
  });
  assert.equal(store.read().accounts[0].id, 'flipkart-primary');
  assert.deepEqual(store.readMarketplace(), { accounts: [], listings: [], changes: [] });
});

test('stock configuration reads the current catalogue without loading or replacing change history', (t) => {
  const f = fixture(t);
  const store = f.open();
  const expected = marketplaceData(store.read().accounts[0].id);
  store.updateMarketplace((market) => Object.assign(market, expected));
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  const catalogue = store.readMarketplaceCatalogue();
  const queries = prepare.mock.calls.map(({ arguments: [sql] }) => sql).join('\n');
  prepare.mock.restore();
  assert.doesNotMatch(queries, /\bmarketplace_changes\b/i);
  assert.deepEqual(catalogue, { accounts: expected.accounts, listings: expected.listings });
  queryFile(f.file, (db) => {
    // @ts-expect-error A partial read cannot replace the marketplace's durable attempts.
    assert.throws(() => writeMarketplace(db, catalogue), /Invalid stored state/);
  });
  assert.deepEqual(store.readMarketplace(), expected);
  store.updateMarketplace((market) => {
    market.listings[0].locations[0].quantity = 3;
  });
  assert.equal(store.readMarketplaceCatalogue().listings[0].locations[0].quantity, 3);
  assert.equal(catalogue.listings[0].locations[0].quantity, 5);
});

test('listing checks keep old unresolved attempts, pickup scope and retry order across sellers', (t) => {
  const f = fixture(t);
  const store = f.open();
  const first = marketplaceData(store.read().accounts[0].id);
  const second = marketplaceData('second-account', 'seller-b');
  const [listing] = first.listings;
  const [attempt] = first.changes;
  const edit = attempt.edit;
  assert.equal(edit.kind, 'stock');
  const history = [
    { ...attempt, id: 'latest', state: 'failed' as const },
    {
      ...attempt,
      id: 'other-pickup',
      state: 'confirmed' as const,
      edit: { ...edit, locationId: 'warehouse-2' },
    },
    { ...attempt, id: 'prior', state: 'failed' as const },
    ...Array.from({ length: 120 }, (_, i) => ({
      ...attempt,
      id: 'success-' + i,
      state: 'confirmed' as const,
    })),
    { ...attempt, id: 'old-failure', state: 'failed' as const },
    { ...attempt, id: 'unresolved', state: 'uncertain' as const },
  ];
  store.updateMarketplace((market, state) => {
    state.accounts.push({
      id: 'second-account',
      marketplace: 'flipkart',
      name: 'Second seller',
      status: 'demo',
    });
    market.accounts.push(...first.accounts, ...second.accounts);
    market.listings.push(listing, ...second.listings);
    market.changes.push(
      second.changes[0],
      { ...attempt, id: 'other-listing', listingId: 'other' },
      ...history,
    );
  });
  const before = store.readMarketplace();
  const prepare = t.mock.method(DatabaseSync.prototype, 'prepare');
  const selected = store.readMarketplaceForListing(listing.accountId, listing.id);
  const queries = prepare.mock.calls.map(({ arguments: [sql] }) => sql).join('\n');
  prepare.mock.restore();
  assert.match(queries, /FROM marketplace_changes\s+WHERE account_id = \? AND listing_id = \?/i);
  assert.doesNotMatch(queries, /FROM marketplace_changes\s+ORDER BY/i);
  assert.deepEqual(selected.listings, before.listings);
  assert.deepEqual(selected.changes, history);
  assert.equal(
    selected.changes.find((change) => blocksListing(change, listing.accountId, listing.id))?.id,
    'unresolved',
  );
  assert.equal(
    automaticRetryAt(selected.changes, listing, edit),
    Date.parse(attempt.updatedAt) + 60_000,
  );
  assert.deepEqual(
    store.readMarketplaceForListing('second-account', listing.id).changes,
    second.changes,
  );
  queryFile(f.file, (db) => {
    // @ts-expect-error The scoped history cannot overwrite attempts for other sellers or listings.
    assert.throws(() => writeMarketplace(db, selected), /Invalid stored state/);
  });
  assert.deepEqual(store.readMarketplace(), before);
});

test('marketplace observations and changes survive restart and Inventory updates without shared mutable reads', (t) => {
  const f = fixture(t);
  const store = f.open();
  const expected = marketplaceData(store.read().accounts[0].id);
  expected.accounts[0].lastRefreshFailed = true;
  expected.accounts[0].connectionCheckedAt = '2026-11-18T09:00:00.000Z';
  expected.accounts[0].connectionCheckFailed = true;
  expected.listings[0].productUrl = 'https://www.flipkart.com/tyre/p/itm123?pid=product-1';
  const result = store.updateMarketplace((market, state) => {
    Object.assign(market, expected);
    state.listings[0].paused = true;
    return 'saved';
  });
  assert.equal(result, 'saved');
  store.update((state) => {
    state.settings.tallySeconds = 45;
  });
  const detached = store.readMarketplace();
  detached.listings[0].locations[0].quantity = 999;
  detached.changes[0].state = 'confirmed';
  const reopened = f.open();
  assert.deepEqual(reopened.readMarketplace(), expected);
  assert.equal(reopened.read().listings[0].paused, true);
  const backup = join(f.directory, 'marketplace.sqlite');
  reopened.backup(backup);
  assert.deepEqual(queryFile(backup, readMarketplace), expected);
});

test('missing or unsafe saved product links leave the catalogue readable', (t) => {
  const f = fixture(t);
  const store = f.open();
  const expected = marketplaceData(store.read().accounts[0].id);
  store.updateMarketplace((market) => Object.assign(market, expected));
  assert.deepEqual(f.open().readMarketplace(), expected);
  queryFile(f.file, (database) =>
    database
      .prepare("UPDATE marketplace_listings SET metadata = json_set(metadata, '$.productUrl', ?)")
      .run('https://outside.example/tyre/p/itm123'),
  );
  assert.deepEqual(f.open().readMarketplace(), expected);
});

test('a failed marketplace update rolls back the change and its Inventory pause together', (t) => {
  const store = fixture(t).open();
  const before = store.read();
  assert.throws(
    () =>
      store.updateMarketplace((market, state) => {
        Object.assign(market, marketplaceData(state.accounts[0].id));
        state.listings[0].paused = true;
        market.listings[0].sellerId = 'another-seller';
      }),
    /does not match its account/,
  );
  assert.deepEqual(store.read(), before);
  assert.deepEqual(store.readMarketplace(), { accounts: [], listings: [], changes: [] });
  assert.throws(
    () =>
      store.updateMarketplace((market, state) => {
        Object.assign(market, marketplaceData(state.accounts[0].id));
        state.listings[0].paused = true;
        throw new Error('Interrupted command');
      }),
    /Interrupted command/,
  );
  assert.deepEqual(store.read(), before);
});

test('listing and SKU identities are account-scoped and verified sellers cannot be duplicated', (t) => {
  const store = fixture(t).open();
  const first = marketplaceData(store.read().accounts[0].id);
  const second = marketplaceData('second-account', 'seller-b');
  second.changes[0].id = 'change-2';
  store.updateMarketplace((market, state) => {
    state.accounts.push({
      id: 'second-account',
      marketplace: 'flipkart',
      name: 'Second seller',
      status: 'demo',
    });
    market.accounts.push(...first.accounts, ...second.accounts);
    market.listings.push(...first.listings, ...second.listings);
    market.changes.push(...first.changes, ...second.changes);
  });
  const before = store.readMarketplace();
  assert.equal(before.listings.length, 2);
  assert.throws(
    () =>
      store.updateMarketplace((market) => {
        market.accounts[1].sellerId = 'seller-a';
      }),
    /duplicate identities/,
  );
  assert.throws(
    () =>
      store.updateMarketplace((market) => {
        market.listings.push({ ...market.listings[0], id: 'another-listing' });
      }),
    /duplicate identities/,
  );
  assert.throws(
    () =>
      store.updateMarketplace((market) => {
        market.changes[0].accountId = 'missing-account';
      }),
    /missing account/,
  );
  assert.throws(
    () =>
      store.updateMarketplace((market) => {
        market.accounts.push({
          id: 'missing-parent',
          name: 'Missing parent',
          sellerId: null,
          lastRefreshedAt: null,
        });
      }),
    /FOREIGN KEY/,
  );
  assert.deepEqual(store.readMarketplace(), before);
});

test('change history survives a listing disappearing and corrupt persisted metadata is rejected', (t) => {
  const f = fixture(t);
  const store = f.open();
  store.updateMarketplace((market, state) =>
    Object.assign(market, marketplaceData(state.accounts[0].id)),
  );
  store.updateMarketplace((market) => {
    market.listings = [];
  });
  assert.equal(store.readMarketplace().changes[0].listingId, 'remote-listing');
  store.updateMarketplace((market, state) =>
    Object.assign(market, marketplaceData(state.accounts[0].id)),
  );
  queryFile(f.file, (database) =>
    database.prepare('UPDATE marketplace_listings SET metadata = ?').run('{"locations":[]}'),
  );
  assert.throws(() => store.readMarketplace(), /Invalid stored state/);
  assert.throws(() => f.open(), /Invalid stored state/);
});
