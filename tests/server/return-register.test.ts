import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { createBackup } from '../../src/server/backups.js';
import { inspectPilotBackup, restorePilotBackup } from '../../src/server/restore.js';
import { initialState } from '../../src/server/seed.js';
import { Store } from '../../src/server/store.js';
import { writeSnapshot } from '../../src/server/storage/records.js';
import { createSchema, schemaVersion } from '../../src/server/storage/schema.js';
import type { ReturnRegister } from '../../src/shared/returns.js';
import { marketplaceData } from '../support/marketplace-fixture.js';
import { queryFile, storageFixture } from '../support/server-fixture.js';

const checkedAt = '2026-12-31T08:00:00.000Z';

function register(sellerId: string, version = 1): ReturnRegister {
  return {
    lastCheck: { from: '2026-12-01', to: '2026-12-31', checkedAt },
    items: [
      {
        sellerId,
        returnId: 'return-1',
        orderId: 'order-1',
        orderItemId: 'line-1',
        type: 'courier_return',
        status: 'completed',
        createdDate: '2026-12-03T08:00:00.000Z',
        quantity: 1,
        sellingPricePaise: 855_000,
        checkedAt,
        version,
        followUp: {
          packages: [{ reference: 'first', receivedOn: '2026-12-10' }, {}],
          manualSellingPricePaise: 850_500,
          orderPayoutPaise: 702_005,
          claim: {
            status: 'settled',
            id: 'claim',
            submittedOn: '2026-12-15',
            nextFollowUpOn: '2027-01-03',
            settledOn: '2026-12-28',
            amountPaise: 520_080,
          },
        },
      },
    ],
  };
}

function seller(store: Store, id: string, sellerId: string | null) {
  store.updateMarketplace((market, state) => {
    state.accounts.push({ id, name: id, marketplace: 'flipkart', status: 'not-connected' });
    market.accounts.push({ id, name: id, sellerId, lastRefreshedAt: null });
  });
}

function restore(dataDirectory: string, backupFile: string) {
  return restorePilotBackup({
    dataDirectory,
    backupFile,
    mode: 'live',
    expectedSha256: inspectPilotBackup(backupFile, 'live').sha256,
    confirmReplace: true,
  });
}

test('the same return ID stays separate across sellers without a company or billing setup', (t) => {
  const f = storageFixture(t);
  const store = new Store(f.file, 'live');
  try {
    seller(store, 'north', 'A');
    seller(store, 'south', null);
    const before = store.read();
    assert.deepEqual(store.returns.read('north', 'A'), { items: [] });
    store.returns.write('north', 'A', register('A'));
    store.returns.write('south', null, register('B'));
    assert.deepEqual(store.returns.read('north', null), { items: [] });
    assert.deepEqual(store.returns.read('north', 'B'), { items: [] });
    assert.throws(() => store.returns.write('north', 'B', register('B')), /seller/);
    assert.throws(() => store.returns.write('north', 'A', register('B')), /seller/);
    assert.deepEqual(store.read(), before);
  } finally {
    store.close();
  }
  const reopened = f.open('live');
  assert.deepEqual(reopened.returns.read('north', 'A'), register('A'));
  assert.deepEqual(reopened.returns.read('south', null), register('B'));
});

test('return history cannot bind an unidentified account to another seller tile', (t) => {
  const f = storageFixture(t);
  const store = f.open('live');
  seller(store, 'known', 'A');
  seller(store, 'north', null);
  seller(store, 'south', null);
  store.returns.write('north', null, register('B'));
  for (const sellerId of ['A', 'B'])
    assert.throws(() => store.returns.write('south', null, register(sellerId)), /already added/);
  assert.deepEqual(store.returns.read('south', null), { items: [] });
  store.returns.write('south', null, register('C'));
  queryFile(f.file, (db) => {
    db.exec(
      `UPDATE flipkart_return_registers SET body=json_set(body,'$.items[0].sellerId','B') WHERE account_id='south'`,
    );
  });
  assert.throws(() => store.backup(join(f.directory, 'conflict.sqlite')), /another seller/);
});

test('an authenticated catalogue can identify a seller without losing earlier returns', (t) => {
  const store = storageFixture(t).open('live');
  seller(store, 'north', null);
  store.updateMarketplace((market) => {
    market.listings.push({ ...marketplaceData('north').listings[0], sellerId: null });
  });
  store.returns.write('north', null, register('A'));
  const identify = (id: string) =>
    store.importCatalogue('north', id, (market) => {
      market.accounts[0].sellerId = id;
      market.listings[0].sellerId = id;
    });
  assert.throws(() => identify('B'), /different seller/);
  assert.equal(store.readMarketplace().accounts[0].sellerId, null);
  identify('A');
  assert.deepEqual(store.returns.read('north', 'A'), register('A'));
  assert.deepEqual(store.returns.read('north', null), { items: [] });
});

function previousSchema(file: string, directory: string) {
  queryFile(file, (db) => {
    createSchema(db, 31);
    db.exec('PRAGMA user_version = 31');
    writeSnapshot(db, initialState('live', join(directory, 'backups')));
  });
}

test('schema 32 keeps a restorable copy of schema 31 and starts with empty returns', async (t) => {
  const f = storageFixture(t);
  previousSchema(f.file, f.directory);
  const upgraded = f.open('live');
  assert.equal(upgraded.schemaVersion, 32);
  const backup = upgraded.migrationBackupPath!;
  assert.equal(inspectPilotBackup(backup, 'live').schemaVersion, 31);
  seller(upgraded, 'north', 'A');
  assert.deepEqual(upgraded.returns.read('north', 'A'), { items: [] });

  const file = join(f.directory, 'live.sqlite');
  const current = new Store(file, 'live');
  try {
    seller(current, 'north', 'A');
    current.returns.write('north', 'A', register('A'));
  } finally {
    current.close();
  }
  const result = await restore(f.directory, backup);
  assert.equal(inspectPilotBackup(result.safetyBackup, 'live').schemaVersion, 32);
  const restored = new Store(file, 'live');
  try {
    assert.deepEqual(restored.returns.read('north', 'A'), { items: [] });
  } finally {
    restored.close();
  }
});

test('a conflicting table leaves the previous schema and its data intact', (t) => {
  const f = storageFixture(t);
  previousSchema(f.file, f.directory);
  queryFile(f.file, (db) => {
    db.exec("CREATE TABLE flipkart_return_registers AS SELECT 'original' AS note");
  });
  assert.throws(() => f.open('live'), /already exists/);
  queryFile(f.file, (db) => {
    assert.equal(schemaVersion(db), 31);
    assert.equal(db.prepare('SELECT note FROM flipkart_return_registers').get()?.note, 'original');
  });
});

test('restore checks seller identity and advances recovered versions past open editors', async (t) => {
  const f = storageFixture(t);
  const source = f.open('live');
  seller(source, 'north', null);
  source.returns.write('north', null, register('A'));
  const { path } = await createBackup(source);
  for (const id of ['A', 'B']) {
    const directory = join(f.directory, id);
    const file = join(directory, 'live.sqlite');
    const current = new Store(file, 'live');
    const prior = register(id, 5);
    delete prior.items[0].followUp;
    try {
      seller(current, 'north', id);
      current.returns.write('north', id, prior);
    } finally {
      current.close();
    }
    if (id === 'A') await restore(directory, path);
    else await assert.rejects(restore(directory, path), /marketplace seller/);
    const restored = new Store(file, 'live');
    try {
      assert.deepEqual(restored.returns.read('north', id), id === 'A' ? register('A', 6) : prior);
    } finally {
      restored.close();
    }
  }
});

test('restore checks the seller from local returns even when the backup has no returns', async (t) => {
  const f = storageFixture(t);
  const source = f.open('live');
  seller(source, 'north', 'B');
  const listing = marketplaceData('north', 'B').listings[0];
  source.updateMarketplace((market) => {
    market.listings.push(listing);
  });
  const { path } = await createBackup(source);
  const file = join(f.directory, 'live.sqlite');
  const current = new Store(file, 'live');
  try {
    seller(current, 'north', null);
    current.updateMarketplace((market) => {
      market.listings.push({ ...listing, sellerId: null });
    });
    current.returns.write('north', null, register('A'));
  } finally {
    current.close();
  }

  await assert.rejects(restore(f.directory, path), /marketplace seller binding/);
  const unchanged = new Store(file, 'live');
  try {
    assert.deepEqual(unchanged.returns.read('north', null), register('A'));
  } finally {
    unchanged.close();
  }
});

test('a backup restores the original shipment and an owner cancellation with its pending claim', async (t) => {
  const f = storageFixture(t);
  const source = f.open('live');
  seller(source, 'north', 'A');
  const data = register('A');
  const row = data.items[0];
  row.shipmentStatus = 'delivered';
  row.originalPackageCount = 4;
  row.originalQuantity = 1;
  row.sku = 'TYRE';
  row.fsn = 'VTETEST123456789';
  row.followUp = {
    beforePickupReason: 'Checked dispatch log',
    claim: { status: 'raised', id: 'SPF-124' },
    packages: [{ reference: 'Label A' }, {}],
  };
  source.returns.write('north', 'A', data);
  const { path } = await createBackup(source);
  const file = join(f.directory, 'live.sqlite');
  new Store(file, 'live').close();
  await restore(f.directory, path);
  const restored = new Store(file, 'live');
  try {
    const saved = restored.returns.read('north', 'A').items[0];
    assert.deepEqual(saved.followUp, row.followUp);
    assert.equal(saved.fsn, row.fsn);
    assert.equal(saved.originalPackageCount, 4);
  } finally {
    restored.close();
  }
});

test('older SPF settlements load and restore as settled claims without inventing amounts', async (t) => {
  const f = storageFixture(t);
  const source = f.open('live');
  seller(source, 'north', 'A');
  source.returns.write('north', 'A', register('A'));
  const packages = [{ receivedOn: '2026-12-10' }, {}];
  const legacy = { packages, settlement: { date: '2026-12-28', reference: 'SPF-25' } };
  queryFile(f.file, (db) => {
    db.prepare(
      "UPDATE flipkart_return_registers SET body = json_set(body, '$.items[0].followUp', json(?))",
    ).run(JSON.stringify(legacy));
  });
  const expected = {
    packages,
    claim: { status: 'settled', settledOn: '2026-12-28', id: 'SPF-25' },
  };
  assert.deepEqual(source.returns.read('north', 'A').items[0].followUp, expected);
  const { path } = await createBackup(source);
  const file = join(f.directory, 'live.sqlite');
  new Store(file, 'live').close();
  await restore(f.directory, path);
  const restored = new Store(file, 'live');
  try {
    assert.deepEqual(restored.returns.read('north', 'A').items[0].followUp, expected);
  } finally {
    restored.close();
  }
});

test('malformed saved returns fail reads, startup and backup verification', (t) => {
  const f = storageFixture(t);
  const store = f.open('live');
  seller(store, 'north', 'A');
  const data = register('A');
  store.returns.write('north', 'A', data);
  for (const followUp of [
    { packages: [{ receivedOn: '2027-02-30' }] },
    { packages: [{ receivedOn: '2026-12-01' }] },
    { cancellationResolved: true },
    { manualSellingPricePaise: -1 },
    { orderPayoutPaise: 1e12 },
    { claim: { status: 'settled' as const } },
    { claim: { status: 'under_review' as const, amountPaise: 4.2 } },
  ])
    assert.throws(
      () => store.returns.write('north', 'A', { items: [{ ...data.items[0], followUp }] }),
      /invalid receipts/,
    );
  assert.throws(
    () =>
      store.returns.write('north', 'A', { items: [{ ...data.items[0], sellingPricePaise: -1 }] }),
    /invalid or duplicate return/,
  );
  assert.throws(
    () => store.returns.write('north', 'A', { items: [...data.items, ...data.items] }),
    /duplicate return/,
  );
  assert.deepEqual(store.returns.read('north', 'A'), data);
  queryFile(f.file, (db) => {
    db.exec(`UPDATE flipkart_return_registers
      SET body = json_set(body, '$.items[0].followUp.packages[0].receivedOn', '2027-02-30')`);
  });
  assert.throws(() => store.returns.read('north', 'A'), /return register/);
  assert.throws(() => f.open('live'), /return register/);
  assert.throws(() => store.backup(join(f.directory, 'copy.sqlite')), /return register/);
});
