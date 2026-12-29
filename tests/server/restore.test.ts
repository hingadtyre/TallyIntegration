import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FlipkartListingsClient } from '../../src/adapters/flipkart-listings.js';
import { MarketplacePublication } from '../../src/server/marketplace-publication.js';
import { MarketplaceService } from '../../src/server/marketplace-service.js';
import type { FlipkartConnectionStatus } from '../../src/shared/contracts.js';
import { inspectPilotBackup, restorePilotBackup } from '../../src/server/restore.js';
import { acquireWorkspaceOwnership } from '../../src/server/runtime.js';
import { initialState } from '../../src/server/seed.js';
import { InventoryService } from '../../src/server/service.js';
import { writeOdooChannel, readOdooChannel } from '../../src/server/storage/odoo-channel.js';
import { HostedCredentialProtector } from '../../src/hosted/access.js';
import { ShopKey } from '../../src/server/odoo-key.js';
import { Store } from '../../src/server/store.js';
import { readSnapshot } from '../../src/server/storage/records.js';
import { backupDigest } from '../../src/server/storage/backup.js';
import { CURRENT_SCHEMA_VERSION } from '../../src/server/storage/schema.js';
import {
  readTrackedBillPage,
  saveTrackedBillHistory,
} from '../../src/server/storage/tracked-bill-history.js';
import { readStockCoverage, writeStockCoverage } from '../../src/server/storage/stock-coverage.js';
import {
  readInventoryReservations,
  readInventoryReservationScope,
  writeInventoryReservationCheck,
} from '../../src/server/storage/inventory-reservations.js';
import {
  readBilling,
  writeBilling,
  type BillingData,
} from '../../src/server/storage/billing-records.js';
import { readMarketplace, writeMarketplace } from '../../src/server/storage/marketplace-records.js';
import { marketplaceData } from '../support/marketplace-fixture.js';
import { queryFile } from '../support/server-fixture.js';

async function fixture(t: TestContext, mode: 'live' | 'demo' = 'live') {
  const directory = mkdtempSync(join(tmpdir(), 'stockbridge-restore-'));
  t.after(() => {
    const target = resolve(directory);
    if (
      !target.startsWith(resolve(tmpdir()) + sep) ||
      !basename(target).startsWith('stockbridge-restore-')
    )
      throw new Error('Unsafe restore fixture cleanup path.');
    rmSync(target, { recursive: true, force: true });
  });
  const source = new Store(join(directory, 'source', `${mode}.sqlite`), mode);
  const service = new InventoryService(source);
  let backupFile: string;
  let saved;
  try {
    const sample = initialState('demo', join(directory, 'source', 'backups'));
    sample.mode = mode;
    sample.connection.tally = 'online';
    sample.accounts[0].name = 'Saved seller';
    sample.items[0].keepBackUnits = 0.5;
    sample.accounts[0].status = mode === 'demo' ? 'demo' : 'not-connected';
    for (const company of sample.companies) {
      company.source = mode === 'demo' ? 'demo' : 'tally';
      company.automation = true;
    }
    source.update((state) => Object.assign(state, sample));
    service.edit('demo-a', 'listing-1', 1);
    saved = service.snapshot();
    backupFile = (await service.backup()).path;
  } finally {
    service.stop();
    source.close();
  }
  const dataDirectory = join(directory, 'destination');
  const destination = join(dataDirectory, `${mode}.sqlite`);
  const current = new Store(destination, mode);
  let local;
  try {
    current.update((state) => {
      state.accounts = [
        {
          id: 'flipkart-primary',
          name: 'Current seller',
          marketplace: 'flipkart',
          status: mode === 'demo' ? 'demo' : 'not-connected',
        },
      ];
      state.settings.tallyUrl = 'http://127.0.0.1:9010/';
      state.settings.tallySeconds = 45;
      state.settings.backupFolder = join(directory, 'local-backups');
    });
    local = current.read();
  } finally {
    current.close();
  }
  return { directory, dataDirectory, destination, backupFile, saved, local, mode };
}

function restoreOptions(f: Awaited<ReturnType<typeof fixture>>) {
  return {
    backupFile: f.backupFile,
    dataDirectory: f.dataDirectory,
    mode: f.mode,
    expectedSha256: inspectPilotBackup(f.backupFile, f.mode).sha256,
    confirmReplace: true,
  };
}

test('hosted cutover preserves tracked history and original sync choices through one confirmation', async (t) => {
  const f = await fixture(t);
  const company = f.saved.companies[0].id;
  customizeBackup(f.backupFile, (db) =>
    db
      .prepare(
        'INSERT INTO stock_coverage(company_id,from_at,signature,checked_through) VALUES(?,?,?,NULL)',
      )
      .run(company, '2026-12-01T18:30:00.000Z', 'setup'),
  );
  await restorePilotBackup({ ...restoreOptions(f), hostedCutover: true });
  const migrated = new Store(f.destination, 'live');
  try {
    assert.equal(migrated.readStockCoverage(company)?.signature, 'setup');
    const plan = migrated.cutoverManifest()!;
    const active = f.saved.listings.find((l) => !l.paused && l.itemId)!;
    const paused = f.saved.listings.find((l) => l.paused)!;
    assert.ok(plan.active.includes(active.id));
    assert.ok(!plan.active.includes(paused.id));
    assert.ok(migrated.read().listings.every((l) => l.paused));
    migrated.finishCutover(plan.id, new Set([active.id]));
    assert.equal(migrated.read().listings.find((l) => l.id === active.id)?.paused, false);
    assert.equal(migrated.read().listings.find((l) => l.id === paused.id)?.paused, true);
    assert.equal(migrated.cutoverManifest(), null);
    assert.throws(() => migrated.finishCutover(plan.id, new Set([active.id])));
  } finally {
    migrated.close();
  }
});

// Prepare a matching database and manifest when a scenario needs custom backup records.
function customizeBackup(file: string, edit: (database: DatabaseSync) => void) {
  queryFile(file, edit);
  const manifest = JSON.parse(readFileSync(file + '.json', 'utf8'));
  writeFileSync(file + '.json', JSON.stringify({ ...manifest, sha256: backupDigest(file) }));
}

test('restore keeps current matching decisions in configured scopes and restores the other billing rules and links', async (t) => {
  const f = await fixture(t);
  const [first, second] = f.saved.companies;
  const accountId = f.saved.accounts[0].id;
  const rule = {
    companyId: first.id,
    accountId,
    ledgerId: 'seller-ledger',
    ledgerName: 'Flipkart billed sales',
    field: 'reference',
    reference: 'orderId',
  } as const;
  const link = {
    companyId: first.id,
    accountId,
    orderItemId: 'item-1',
    ledgerId: rule.ledgerId,
    billId: 'voucher-1',
    itemId: 'product',
    fingerprint: 'verified',
  };
  const secondRule = { ...rule, companyId: second.id };
  const secondLink = { ...link, companyId: second.id, orderItemId: 'item-2' };
  const saved: BillingData = { rules: [rule, secondRule], links: [link, secondLink] };
  const coverage = {
    companyId: first.id,
    from: '2026-11-18T18:30:00.000Z',
    signature: 'original',
    checkedThrough: null,
    orders: [],
  };
  customizeBackup(f.backupFile, (db) => {
    writeBilling(db, saved);
    saveTrackedBillHistory(db, first.id, accountId, 'original', {
      check: {
        id: 'old-check',
        from: coverage.from,
        to: coverage.from,
        complete: true,
        groups: [],
      },
      orders: [
        {
          orderItemId: 'item-1',
          orderId: 'order-1',
          orderDate: coverage.from,
          sku: 'sku',
          status: 'matched',
          reason: 'Billed',
          canFindBill: false,
        },
      ],
      billed: [],
    });
    assert.equal(
      readTrackedBillPage(db, first.id, accountId, 'original', { search: 'item-1' }).total,
      1,
    );
    writeStockCoverage(db, coverage);
    const item = f.saved.items.find((row) => row.companyId === first.id)!;
    writeInventoryReservationCheck(
      db,
      first.id,
      coverage.from,
      {
        [item.id]: {
          itemVersion: item.version,
          unit: item.unit,
          physical: 4,
          keepBackUnits: 0,
          units: 2,
          checkedAt: coverage.from,
          bySeller: [{ accountId, units: 2 }],
        },
      },
      {},
      { scope: readInventoryReservationScope(db, first.id)!, complete: true },
    );
    assert.equal(readInventoryReservations(db)[first.id].items[item.id].units, 2);
    assert.equal(readInventoryReservations(db)[first.id].lastSuccessfulAt, coverage.from);
  });
  const currentRule = { ...rule, ledgerName: 'Marketplace sales account' };
  const newLink = { ...link, shipmentId: 'shipment-a', billId: 'subsequent-confirmation' };
  const siblingLink = { ...newLink, shipmentId: 'shipment-b', billId: 'subsequent-second-bill' };
  const store = new Store(f.destination, f.mode);
  try {
    store.update((state) => {
      state.companies.push(first);
    });
    store.updateBilling((data) => {
      data.rules.push(currentRule);
      data.links.push(newLink, siblingLink);
    });
    store.saveStockCoverage({ ...coverage, signature: 'current' });
  } finally {
    store.close();
  }
  const result = await restorePilotBackup(restoreOptions(f));
  const billing = queryFile(result.destination, readBilling);
  assert.deepEqual(billing.rules, [currentRule, secondRule]);
  assert.deepEqual(billing.links, [newLink, siblingLink, secondLink]);
  assert.equal(
    queryFile(result.destination, (db) => readStockCoverage(db, first.id)),
    null,
  );
  assert.equal(result.requiresFreshRead, true);
  assert.deepEqual(queryFile(result.destination, readInventoryReservations), {});
  assert.equal(
    queryFile(result.destination, (db) =>
      readTrackedBillPage(db, first.id, accountId, 'original', {}),
    ).hasSnapshot,
    false,
  );
});

test('schema-four pilot backups restore their mappings with no billing setup', async (t) => {
  const f = await fixture(t);
  customizeBackup(f.backupFile, (db) =>
    db.exec(
      'DROP TABLE reservation_inputs; DROP TABLE stock_coverage_orders; DROP TABLE stock_coverage; DROP TABLE billing_links; DROP TABLE billing_rules; PRAGMA user_version = 4;',
    ),
  );
  const manifest = JSON.parse(readFileSync(f.backupFile + '.json', 'utf8'));
  writeFileSync(f.backupFile + '.json', JSON.stringify({ ...manifest, schemaVersion: 4 }));
  const result = await restorePilotBackup(restoreOptions(f));
  assert.deepEqual(queryFile(result.destination, readBilling), { rules: [], links: [] });
  assert.deepEqual(
    queryFile(result.destination, readSnapshot).listings.map((row) => row.itemId),
    f.saved.listings.map((row) => row.itemId),
  );
});

test('inspection reports date, mode and record counts without changing the backup or destination', async (t) => {
  const f = await fixture(t);
  const before = readFileSync(f.backupFile);
  const manifest = readFileSync(`${f.backupFile}.json`);
  const destination = readFileSync(f.destination);
  const preview = inspectPilotBackup(f.backupFile, 'live');
  assert.equal(preview.mode, 'live');
  assert.equal(preview.schemaVersion, CURRENT_SCHEMA_VERSION);
  assert.equal(preview.publishingEnabled, false);
  assert.ok(Number.isFinite(Date.parse(preview.createdAt)));
  assert.match(preview.sha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(
    preview.companies,
    f.saved.companies.map(({ id, name }) => ({ id, name })),
  );
  assert.deepEqual(
    preview.sellerAccounts,
    f.saved.accounts.map(({ id, name, marketplace }) => ({ id, name, marketplace })),
  );
  assert.deepEqual(preview.counts, {
    companies: 2,
    stockItems: 5,
    listings: 9,
    proposals: 1,
    activity: f.saved.activity.length,
  });
  assert.deepEqual(readFileSync(f.backupFile), before);
  assert.deepEqual(readFileSync(`${f.backupFile}.json`), manifest);
  assert.deepEqual(readFileSync(f.destination), destination);
});

test('offline restore preserves local settings and a verified safety copy while resetting all freshness and automation', async (t) => {
  const f = await fixture(t);
  customizeBackup(f.backupFile, (db) =>
    db
      .prepare(
        'INSERT INTO listing_pack_settings (listing_id, tyre_advertise_100) VALUES (?, 1) ON CONFLICT(listing_id) DO UPDATE SET tyre_advertise_100 = 1',
      )
      .run(f.saved.listings[0].id),
  );
  const before = readFileSync(f.backupFile);
  const result = await restorePilotBackup(restoreOptions(f));
  assert.equal(result.restored, true);
  assert.equal(result.publishingEnabled, false);
  assert.equal(result.requiresFreshRead, true);
  const restored = queryFile(f.destination, readSnapshot);
  assert.equal(restored.listings[0].tyreAdvertise100, true);
  assert.deepEqual(restored.settings, f.local.settings);
  assert.equal(restored.connection.tally, 'not-checked');
  assert.equal(restored.connection.lastChecked, null);
  assert.equal(restored.connection.nextPoll, null);
  assert.ok(
    restored.companies.every((company) => !company.automation && company.lastSuccess === null),
  );
  assert.ok(restored.items.every((item) => item.observedAt === null));
  assert.ok(restored.listings.every((listing) => listing.paused && listing.observedAt === null));
  assert.ok(restored.accounts.every((account) => account.status === 'not-connected'));
  assert.deepEqual(
    restored.items.map((item) => [item.id, item.physical, item.keepBackUnits]),
    f.saved.items.map((item) => [item.id, item.physical, item.keepBackUnits]),
  );
  assert.deepEqual(
    restored.listings.map((listing) => [listing.itemId, listing.policy, listing.remaining]),
    f.saved.listings.map((listing) => [listing.itemId, listing.policy, listing.remaining]),
  );
  assert.equal(restored.proposals[0].quantity, 1);
  assert.equal(restored.proposals[0].stale, true);
  assert.equal(restored.proposals[0].itemVersion, -1);
  assert.equal(restored.activity[0].operation, 'pilot-restore');
  assert.deepEqual(queryFile(result.safetyBackup, readSnapshot), f.local);
  assert.equal(inspectPilotBackup(result.safetyBackup, 'live').mode, 'live');
  assert.deepEqual(readFileSync(f.backupFile), before);
  assert.ok(!readdirSync(f.dataDirectory).some((name) => name.includes('.restore-')));
  for (const suffix of ['-wal', '-shm', '-journal'])
    assert.equal(existsSync(f.destination + suffix), false);
});

test('offline restore keeps a calculated proposal for review and clears the instruction to resume', async (t) => {
  const f = await fixture(t);
  customizeBackup(f.backupFile, (db) => {
    db.exec('UPDATE listings SET paused = 1');
    db.exec('UPDATE proposals SET quantity = calculated, edited = 0, resume_on_publish = 1');
  });
  const saved = queryFile(f.backupFile, readSnapshot).proposals[0];
  assert.equal(saved.resumeOnPublish, true);
  await restorePilotBackup(restoreOptions(f));
  const restored = queryFile(f.destination, readSnapshot);
  assert.equal(restored.proposals[0].quantity, saved.quantity);
  assert.equal(restored.proposals[0].resumeOnPublish, undefined);
  assert.equal(restored.proposals[0].stale, true);
  assert.equal(restored.listings.find((row) => row.id === saved.listingId)?.paused, true);
});

test('confirmation and the inspected digest are required before any replacement', async (t) => {
  const f = await fixture(t);
  const options = restoreOptions(f);
  const original = readFileSync(f.destination);
  await assert.rejects(
    restorePilotBackup({ ...options, confirmReplace: false }),
    /Inspect the backup first/,
  );
  await assert.rejects(
    restorePilotBackup({ ...options, expectedSha256: '0'.repeat(64) }),
    /differs from the inspected preview/,
  );
  queryFile(f.backupFile, (database) => database.exec('UPDATE stock_items SET physical = 99;'));
  assert.throws(() => inspectPilotBackup(f.backupFile, f.mode), /SHA-256 in its manifest/);
  await assert.rejects(restorePilotBackup(options), /SHA-256 in its manifest/);
  assert.deepEqual(readFileSync(f.destination), original);
});

test('a running workspace refuses restore before its database is touched', async (t) => {
  const f = await fixture(t);
  const original = readFileSync(f.destination);
  const owner = await acquireWorkspaceOwnership(f.dataDirectory, 'live');
  try {
    await assert.rejects(restorePilotBackup(restoreOptions(f)), /already running/);
    assert.deepEqual(readFileSync(f.destination), original);
  } finally {
    await owner.release();
  }
});

test('invalid, incompatible and mismatched backup files are rejected without replacing the destination', async (t) => {
  for (const invalid of [
    'missing-manifest',
    'broken-database',
    'newer-schema',
    'wrong-mode',
    'broken-relationship',
  ] as const) {
    await t.test(invalid, async (nested) => {
      const f = await fixture(nested);
      const options = restoreOptions(f);
      const original = readFileSync(f.destination);
      if (invalid === 'missing-manifest') rmSync(`${f.backupFile}.json`);
      if (invalid === 'broken-database') writeFileSync(f.backupFile, 'Not a database.');
      if (invalid === 'newer-schema')
        queryFile(f.backupFile, (database) => database.exec('PRAGMA user_version = 99;'));
      if (invalid === 'wrong-mode') {
        const manifest = JSON.parse(readFileSync(`${f.backupFile}.json`, 'utf8'));
        writeFileSync(`${f.backupFile}.json`, JSON.stringify({ ...manifest, mode: 'demo' }));
      }
      if (invalid === 'broken-relationship')
        queryFile(f.backupFile, (database) =>
          database.exec("PRAGMA foreign_keys = OFF; UPDATE listings SET account_id = 'missing';"),
        );
      await assert.rejects(restorePilotBackup(options));
      assert.deepEqual(readFileSync(f.destination), original);
    });
  }
});

test('working SQLite files and WAL-mode sources are not accepted as completed backups', async (t) => {
  const f = await fixture(t);
  writeFileSync(`${f.backupFile}-wal`, 'working data');
  assert.throws(() => inspectPilotBackup(f.backupFile, 'live'), /working files/);
  rmSync(`${f.backupFile}-wal`);
  queryFile(f.backupFile, (database) => database.exec('PRAGMA journal_mode = WAL;'));
  const filesBefore = readdirSync(dirname(f.backupFile));
  assert.throws(() => inspectPilotBackup(f.backupFile, 'live'), /active WAL/);
  assert.deepEqual(readdirSync(dirname(f.backupFile)), filesBefore);
});

test('another SQLite reader prevents replacement without losing the current workspace', async (t) => {
  const f = await fixture(t);
  const reader = new DatabaseSync(f.destination);
  try {
    reader.exec('PRAGMA journal_mode = WAL; BEGIN;');
    reader.prepare('SELECT * FROM settings').get();
    await assert.rejects(restorePilotBackup(restoreOptions(f)), /locked|busy|self-contained/);
    assert.deepEqual(readSnapshot(reader), f.local);
  } finally {
    reader.close();
  }
  assert.deepEqual(queryFile(f.destination, readSnapshot), f.local);
});

test('a staging failure retains the original database and its verified safety copy', async (t) => {
  const f = await fixture(t);
  customizeBackup(f.backupFile, (database) =>
    database.prepare('UPDATE stock_items SET version = ?').run(Number.MAX_SAFE_INTEGER),
  );
  await assert.rejects(
    restorePilotBackup(restoreOptions(f)),
    /did not replace.*Safety copy retained/s,
  );
  assert.deepEqual(queryFile(f.destination, readSnapshot), f.local);
  const safetyFiles = readdirSync(join(f.dataDirectory, 'restore-backups')).filter((file) =>
    file.endsWith('.sqlite'),
  );
  assert.equal(safetyFiles.length, 1);
  const safety = join(f.dataDirectory, 'restore-backups', safetyFiles[0]);
  assert.deepEqual(queryFile(safety, readSnapshot), f.local);
  assert.equal(inspectPilotBackup(safety, 'live').mode, 'live');
  assert.ok(!readdirSync(f.dataDirectory).some((name) => name.includes('.restore-')));
});

test('older schema-two backup manifests remain eligible and restore into the current schema', async (t) => {
  const f = await fixture(t);
  queryFile(f.backupFile, (database) =>
    database.exec(
      'DROP TABLE reservation_inputs; DROP TABLE stock_coverage_orders; DROP TABLE stock_coverage; DROP TABLE billing_links; DROP TABLE billing_rules; DROP TABLE listing_pack_settings; DROP TABLE marketplace_changes; DROP TABLE marketplace_listings; DROP TABLE marketplace_accounts; PRAGMA user_version = 2;',
    ),
  );
  const manifest = JSON.parse(readFileSync(`${f.backupFile}.json`, 'utf8'));
  manifest.schemaVersion = 2;
  delete manifest.sha256;
  delete manifest.restoreScope;
  manifest.restoreSupported = false;
  writeFileSync(`${f.backupFile}.json`, JSON.stringify(manifest));
  assert.equal(inspectPilotBackup(f.backupFile, 'live').schemaVersion, 2);
  await restorePilotBackup(restoreOptions(f));
  queryFile(f.destination, (database) => {
    assert.equal(
      database.prepare('PRAGMA user_version').get()?.user_version,
      CURRENT_SCHEMA_VERSION,
    );
    assert.deepEqual(readMarketplace(database), { accounts: [], listings: [], changes: [] });
  });
});

test('restoring marketplace data retains seller binding, invalidates observations and never replays unfinished edits', async (t) => {
  const f = await fixture(t);
  const saved = marketplaceData(f.saved.accounts[0].id);
  saved.changes = ['pending', 'sending', 'checking', 'uncertain', 'confirmed', 'failed'].map(
    (state, index) => ({
      ...saved.changes[0],
      id: `change-${index}`,
      state: state as (typeof saved.changes)[number]['state'],
    }),
  );
  customizeBackup(f.backupFile, (database) => {
    database.exec('PRAGMA foreign_keys = ON; BEGIN IMMEDIATE');
    writeMarketplace(database, saved);
    database.exec('COMMIT');
  });
  const original = readFileSync(f.backupFile);
  await restorePilotBackup(restoreOptions(f));
  const restored = queryFile(f.destination, readMarketplace);
  assert.equal(restored.accounts[0].sellerId, saved.accounts[0].sellerId);
  assert.equal(restored.accounts[0].lastRefreshedAt, null);
  assert.equal(restored.listings[0].observedAt, null);
  assert.equal(restored.listings[0].version, saved.listings[0].version + 1);
  assert.deepEqual(restored.listings[0].locations, saved.listings[0].locations);
  assert.deepEqual(
    restored.changes.map((row) => row.state),
    ['uncertain', 'uncertain', 'uncertain', 'uncertain', 'confirmed', 'failed'],
  );
  assert.match(restored.changes[0].message, /do not resend.*automatically/);
  assert.deepEqual(readFileSync(f.backupFile), original);
});

test('an older backup cannot erase newer seller binding or unfinished update barriers', async (t) => {
  const f = await fixture(t);
  const current = marketplaceData(f.local.accounts[0].id);
  current.changes = ['pending', 'sending', 'checking', 'uncertain', 'confirmed', 'failed'].map(
    (state, index) => ({
      ...current.changes[0],
      id: `newer-change-${index}`,
      state: state as (typeof current.changes)[number]['state'],
    }),
  );
  queryFile(f.destination, (database) => writeMarketplace(database, current));
  customizeBackup(f.backupFile, (database) =>
    writeMarketplace(database, {
      accounts: [{ ...current.accounts[0], sellerId: null, lastRefreshedAt: null }],
      listings: [],
      changes: [],
    }),
  );
  const result = await restorePilotBackup(restoreOptions(f));
  const restored = queryFile(f.destination, readMarketplace);
  assert.equal(restored.accounts[0].sellerId, current.accounts[0].sellerId);
  assert.equal(restored.accounts[0].lastRefreshedAt, null);
  assert.equal(restored.listings[0].observedAt, null);
  assert.deepEqual(
    restored.changes.map((row) => [row.id, row.state]),
    current.changes.slice(0, 4).map((row) => [row.id, 'uncertain']),
  );
  assert.deepEqual(queryFile(result.safetyBackup, readMarketplace), current);

  const store = new Store(f.destination, 'live');
  try {
    // A fresh observation alone must not clear the retained update barrier.
    store.updateMarketplace((data) => {
      data.listings[0].observedAt = new Date().toISOString();
    });
    let requests = 0;
    const publisher = new MarketplacePublication(
      store,
      new FlipkartListingsClient({
        request: async () => {
          requests++;
          throw new Error('A retained unfinished update must block another request.');
        },
      }),
    );
    const listing = store.readMarketplace().listings[0];
    await assert.rejects(
      publisher.apply(
        listing.accountId,
        {
          listingId: listing.id,
          version: listing.version,
          edit: { kind: 'price', field: 'sellingPrice', value: 3600 },
        },
        'fixture-token',
      ),
      /Check the previous update result/,
    );
    assert.equal(requests, 0);
  } finally {
    store.close();
  }
});

test('restore keeps a later recovery and never promotes a backup-only prepared request into proof of non-dispatch', async (t) => {
  const f = await fixture(t);
  const saved = marketplaceData(f.saved.accounts[0].id);
  const prepared = {
    ...saved.changes[0],
    state: 'pending' as const,
    stockRequestFinality: 'not-sent' as const,
  };
  saved.changes = [
    { ...prepared, id: 'later-recovered' },
    { ...prepared, id: 'only-in-backup' },
  ];
  customizeBackup(f.backupFile, (db) => writeMarketplace(db, saved));
  const current = {
    ...saved,
    changes: [
      {
        ...prepared,
        id: 'later-recovered',
        state: 'reconciled' as const,
        stockRequestFinality: 'completed' as const,
      },
      { ...prepared, id: 'prepared-here' },
    ],
  };
  queryFile(f.destination, (db) => writeMarketplace(db, current));
  await restorePilotBackup(restoreOptions(f));
  const changes = queryFile(f.destination, readMarketplace).changes;
  assert.equal(changes.find((c) => c.id === 'later-recovered')?.state, 'reconciled');
  assert.equal(changes.find((c) => c.id === 'only-in-backup')?.stockRequestFinality, undefined);
  assert.equal(changes.find((c) => c.id === 'prepared-here')?.stockRequestFinality, 'not-sent');
});

test('schema-two restore keeps later account identities needed for unfinished updates', async (t) => {
  const f = await fixture(t);
  customizeBackup(f.backupFile, (database) =>
    database.exec(
      'DROP TABLE reservation_inputs; DROP TABLE stock_coverage_orders; DROP TABLE stock_coverage; DROP TABLE billing_links; DROP TABLE billing_rules; DROP TABLE listing_pack_settings; DROP TABLE marketplace_changes; DROP TABLE marketplace_listings; DROP TABLE marketplace_accounts; PRAGMA user_version = 2;',
    ),
  );
  const manifest = JSON.parse(readFileSync(`${f.backupFile}.json`, 'utf8'));
  writeFileSync(`${f.backupFile}.json`, JSON.stringify({ ...manifest, schemaVersion: 2 }));
  const current = marketplaceData('added-after-backup');
  const store = new Store(f.destination, 'live');
  try {
    store.updateMarketplace((data, state) => {
      state.accounts.push({
        id: 'added-after-backup',
        name: 'Later seller',
        marketplace: 'flipkart',
        status: 'not-connected',
      });
      Object.assign(data, current);
    });
  } finally {
    store.close();
  }
  await restorePilotBackup(restoreOptions(f));
  const restored = queryFile(f.destination, readMarketplace);
  assert.equal(restored.accounts[0].id, 'added-after-backup');
  assert.equal(restored.accounts[0].sellerId, current.accounts[0].sellerId);
  assert.equal(restored.listings[0].accountId, 'added-after-backup');
  assert.equal(restored.listings[0].observedAt, null);
  assert.equal(restored.changes[0].state, 'uncertain');
  assert.ok(
    queryFile(f.destination, readSnapshot).accounts.some((row) => row.id === 'added-after-backup'),
  );
});

test('old editors remain stale after restore and fresh import for existing and newer listings', async (t) => {
  for (const includedInBackup of [true, false]) {
    await t.test(
      includedInBackup ? 'older listing version' : 'listing added after backup',
      async (nested) => {
        const f = await fixture(nested);
        const current = marketplaceData(f.local.accounts[0].id);
        current.changes = [];
        current.listings[0].version = 3;
        current.listings[0].locations[0].status = 'ENABLED';
        queryFile(f.destination, (database) => writeMarketplace(database, current));
        const backup = structuredClone(current);
        backup.listings[0].version = 1;
        if (!includedInBackup) backup.listings = [];
        customizeBackup(f.backupFile, (database) => writeMarketplace(database, backup));
        await restorePilotBackup(restoreOptions(f));
        const recovered = queryFile(f.destination, readMarketplace).listings[0];
        assert.equal(recovered.version, 4);
        assert.equal(recovered.observedAt, null);

        const remote = structuredClone(current.listings[0]);
        remote.locations[0].quantity = 1;
        remote.observedAt = new Date().toISOString();
        let writes = 0;
        const status = async (): Promise<FlipkartConnectionStatus> => ({
          state: 'verified',
          applicationIdHint: 'fixture',
          checkedAt: null,
          expiresAt: null,
          message: 'Fixture access',
        });
        const store = new Store(f.destination, 'live');
        const service = new MarketplaceService(store, f.dataDirectory, {
          createConnection: () => ({
            status,
            save: status,
            connect: status,
            check: status,
            disconnect: status,
            getAccessToken: async () => 'fixture-token',
            stop() {},
            async idle() {},
          }),
          client: {
            listListings: async () => [structuredClone(remote)],
            getListing: async (_token, listing) => ({
              ...structuredClone(remote),
              version: listing.version,
            }),
            async updateStock() {
              writes++;
            },
            async updatePrice() {
              writes++;
            },
          },
        });
        try {
          await service.refresh(remote.accountId);
          const refreshed = service.page(new URLSearchParams({ accountId: remote.accountId }))
            .listings[0];
          assert.equal(refreshed.version, 5);
          assert.equal(refreshed.locations[0].quantity, 1);
          await assert.rejects(
            service.apply({
              accountId: remote.accountId,
              listingId: remote.id,
              version: 3,
              edit: { kind: 'stock', locationId: 'warehouse-1', quantity: 4, automation: 'once' },
            }),
            /listing has changed/,
          );
          assert.equal(writes, 0);
        } finally {
          service.stop();
          await service.idle();
          store.close();
        }
      },
    );
  }
});

test('conflicting seller bindings refuse restore and retain the current marketplace records', async (t) => {
  const f = await fixture(t);
  const current = marketplaceData(f.local.accounts[0].id, 'current-seller');
  queryFile(f.destination, (database) => writeMarketplace(database, current));
  customizeBackup(f.backupFile, (database) =>
    writeMarketplace(database, marketplaceData(f.saved.accounts[0].id, 'backup-seller')),
  );
  await assert.rejects(
    restorePilotBackup(restoreOptions(f)),
    /conflicts with a current marketplace seller binding/,
  );
  assert.deepEqual(queryFile(f.destination, readMarketplace), current);
  assert.deepEqual(queryFile(f.destination, readSnapshot), f.local);
});

test('a backup with disjoint catalogue ownership cannot attach its listings to an existing account', async (t) => {
  const f = await fixture(t);
  const current = marketplaceData(f.local.accounts[0].id);
  current.accounts[0].sellerId = null;
  current.listings[0].sellerId = null;
  current.changes = [];
  const other = structuredClone(current);
  other.listings[0].id = 'a-different-authenticated-listing';
  queryFile(f.destination, (database) => writeMarketplace(database, current));
  customizeBackup(f.backupFile, (database) => writeMarketplace(database, other));
  await assert.rejects(
    restorePilotBackup(restoreOptions(f)),
    /conflicts with the current authenticated listing identities/,
  );
  assert.deepEqual(queryFile(f.destination, readMarketplace), current);
});

test('restore refuses to remove a destination allowance or reopen a consumed sales allowance', async (t) => {
  for (const includedInBackup of [true, false]) {
    await t.test(
      includedInBackup ? 'consumed allowance' : 'missing destination',
      async (nested) => {
        const f = await fixture(nested, 'demo');
        const store = new Store(f.destination, 'demo');
        let current;
        try {
          store.update((state) => {
            const listing = state.listings[0];
            listing.policy = 'limited';
            listing.remaining = 0;
            if (!includedInBackup) listing.location = 'newer-location';
          });
          current = store.read();
        } finally {
          store.close();
        }
        await assert.rejects(
          restorePilotBackup(restoreOptions(f)),
          /remove or weaken a current stock restriction.*Reconcile marketplace policies/s,
        );
        assert.deepEqual(queryFile(f.destination, readSnapshot), current);
      },
    );
  }
});

test('restoring an older backup converts a hold to a pause without changing its last observed quantity', async (t) => {
  const f = await fixture(t, 'demo');
  customizeBackup(f.backupFile, (db) => {
    db.exec('PRAGMA user_version = 8');
    db.prepare(
      "UPDATE listings SET policy = 'hold', remaining = 0, observed = 3, paused = 0 WHERE id = ?",
    ).run('listing-1');
  });
  const manifest = JSON.parse(readFileSync(`${f.backupFile}.json`, 'utf8'));
  writeFileSync(`${f.backupFile}.json`, JSON.stringify({ ...manifest, schemaVersion: 8 }));
  const result = await restorePilotBackup(restoreOptions(f));
  const state = queryFile(result.destination, readSnapshot);
  const listing = state.listings.find((entry) => entry.id === 'listing-1')!;
  assert.equal(listing.policy, 'auto');
  assert.equal(listing.remaining, null);
  assert.equal(listing.paused, true);
  assert.equal(listing.observed, 3);
  assert.equal(state.proposals.find((entry) => entry.listingId === listing.id)?.stale, true);
  assert.equal(queryFile(result.destination, readMarketplace).changes.length, 0);
  assert.equal(
    queryFile(
      f.backupFile,
      (db) => db.prepare('SELECT policy FROM listings WHERE id = ?').get(listing.id)?.policy,
    ),
    'hold',
  );
});

test('restore preserves existing paused destinations and refuses to discard a newer paused destination', async (t) => {
  for (const includedInBackup of [true, false]) {
    await t.test(
      includedInBackup ? 'existing destination' : 'newer destination',
      async (nested) => {
        const f = await fixture(nested, 'demo');
        const store = new Store(f.destination, 'demo');
        let current;
        try {
          store.update((state) => {
            const listing = state.listings[0];
            listing.policy = 'auto';
            listing.remaining = null;
            listing.paused = true;
            if (!includedInBackup) listing.location = 'newer-paused-location';
          });
          current = store.read();
        } finally {
          store.close();
        }
        if (includedInBackup) {
          await restorePilotBackup(restoreOptions(f));
          assert.equal(queryFile(f.destination, readSnapshot).listings[0].paused, true);
        } else {
          await assert.rejects(
            restorePilotBackup(restoreOptions(f)),
            /remove a currently paused stock destination.*Reconcile marketplace policies/s,
          );
          assert.deepEqual(queryFile(f.destination, readSnapshot), current);
        }
      },
    );
  }
});

test('a backup manifest must match its database schema and marketplace payloads must validate', async (t) => {
  const f = await fixture(t);
  const manifest = JSON.parse(readFileSync(`${f.backupFile}.json`, 'utf8'));
  writeFileSync(`${f.backupFile}.json`, JSON.stringify({ ...manifest, schemaVersion: 2 }));
  assert.throws(() => inspectPilotBackup(f.backupFile, 'live'), /does not match its manifest/);
  writeFileSync(`${f.backupFile}.json`, JSON.stringify(manifest));
  customizeBackup(f.backupFile, (database) => {
    writeMarketplace(database, marketplaceData(f.saved.accounts[0].id));
    database
      .prepare('UPDATE marketplace_changes SET edit = ?')
      .run('{"kind":"stock","quantity":-1}');
  });
  assert.throws(() => inspectPilotBackup(f.backupFile, 'live'), /Invalid stored state/);
});

test('restored sample data can be refreshed locally without changing quantities or saved drafts', async (t) => {
  const f = await fixture(t, 'demo');
  const current = new Store(f.destination, 'demo');
  current.update((state) => {
    state.items[0].version = 12;
    state.listings[0].version = 24;
    state.items[0].keepBackUnits = 4;
  });
  current.close();
  await restorePilotBackup(restoreOptions(f));
  const store = new Store(f.destination, 'demo');
  assert.equal(store.read().items[0].version, 13);
  assert.equal(store.read().listings[0].version, 25);
  assert.equal(store.read().items[0].keepBackUnits, 0.5);
  const service = new InventoryService(store, {
    createTallyReader() {
      throw new Error('Sample refresh must not create an external reader.');
    },
  });
  try {
    const before = service.snapshot();
    assert.ok(before.items.every((item) => item.observedAt === null));
    const refreshed = await service.refresh();
    assert.ok(refreshed.items.every((item) => item.observedAt !== null));
    assert.ok(refreshed.companies.every((company) => company.lastSuccess !== null));
    assert.deepEqual(
      refreshed.items.map((item) => item.physical),
      before.items.map((item) => item.physical),
    );
    assert.deepEqual(refreshed.proposals, before.proposals);
    assert.deepEqual(refreshed.listings, before.listings);
    service.edit('demo-a', 'listing-1', 1);
    assert.equal(service.review('demo-a', ['listing-1']).rows[0].problem, null);
    assert.equal(service.snapshot().publishingEnabled, false);
  } finally {
    service.stop();
    store.close();
  }
});

test('the technician command inspects and restores from another working folder with explicit confirmation', async (t) => {
  const f = await fixture(t);
  const script = fileURLToPath(new URL('../../../scripts/restore-pilot.mjs', import.meta.url));
  const inspected = spawnSync(
    process.execPath,
    [script, 'inspect', '--backup', f.backupFile, '--mode', 'live'],
    { cwd: tmpdir(), encoding: 'utf8', windowsHide: true },
  );
  assert.equal(inspected.status, 0, inspected.stderr);
  const digest = inspectPilotBackup(f.backupFile, 'live').sha256;
  assert.ok(inspected.stdout.includes(digest));
  assert.match(inspected.stdout, /Preview only/);
  const args = [
    script,
    'restore',
    '--backup',
    f.backupFile,
    '--mode',
    'live',
    '--data-dir',
    f.dataDirectory,
    '--expected-sha256',
    digest,
  ];
  const unconfirmed = spawnSync(process.execPath, args, {
    cwd: tmpdir(),
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(unconfirmed.status, 1);
  assert.deepEqual(queryFile(f.destination, readSnapshot), f.local);
  const restored = spawnSync(process.execPath, [...args, '--confirm-replace'], {
    cwd: tmpdir(),
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(restored.status, 0, restored.stderr);
  assert.match(restored.stdout, /Offline pilot restore completed/);
  assert.equal(queryFile(f.destination, readSnapshot).items.length, f.saved.items.length);
});

for (const local of [false, true]) {
  test(
    'restore preserves Odoo commitments with all writes paused, local shop ' + local,
    async (t) => {
      const f = await fixture(t);
      const item = f.saved.items[0];
      const product = {
        id: 12,
        name: 'Test tyre',
        reference: 'Test',
        variant: 13,
        unit: 1,
        published: true,
        quantity: 1,
        canPublish: true,
        edited: 'v1',
        url: '',
      };
      const shop = {
        host: 'sample.odoo.com',
        companyId: item.companyId,
        syncQuantity: true,
        enabled: true,
        products: [product],
        links: [
          {
            product,
            packSize: 2,
            paused: false,
            hidden: false,
            webOnly: false,
            itemId: item.id,
            itemName: item.name,
            unit: item.unit,
            checked: 'today',
            draft: { id: 'old' },
          },
        ],
        orders: [{ id: 5, order: 'SO5', variant: 13, version: 'v5', units: 1 }],
        confirmed: [],
        checked: 'today',
        history: [],
      };
      customizeBackup(f.backupFile, (db) => writeOdooChannel(db, JSON.stringify(shop)));
      if (local) {
        shop.orders[0].units = 2;
        queryFile(f.destination, (db) => writeOdooChannel(db, JSON.stringify(shop)));
      }
      await restorePilotBackup(restoreOptions(f));
      const result = JSON.parse(queryFile(f.destination, readOdooChannel)!);
      assert.equal(result.enabled, false);
      assert.equal(result.checked, undefined);
      assert.equal(result.links[0].draft, undefined);
      assert.equal(result.links[0].checked, undefined);
      assert.equal(result.links[0].paused, true);
      assert.deepEqual(result.orders, shop.orders);
    },
  );
}
test('restore keeps current shops and recovers missing shops paused without mixing their histories', async (t) => {
  const f = await fixture(t);
  const base = {
    companyId: f.saved.companies[0].id,
    enabled: true,
    links: [],
    products: [],
    orders: [],
    confirmed: [],
    syncQuantity: false,
    history: [],
  };
  const local = { ...base, host: 'local.odoo.com' };
  const shared = { ...base, host: 'shared.odoo.com' };
  const missing = { ...base, host: 'missing.odoo.com' };
  customizeBackup(f.backupFile, (db) => writeOdooChannel(db, JSON.stringify([shared, missing])));
  queryFile(f.destination, (db) =>
    writeOdooChannel(db, JSON.stringify([local, { ...shared, confirmed: ['newer'] }])),
  );
  await restorePilotBackup(restoreOptions(f));
  const result = JSON.parse(queryFile(f.destination, readOdooChannel)!) as (typeof shared)[];
  assert.deepEqual(result.map((s) => s.host).sort(), [local.host, missing.host, shared.host]);
  assert.ok(result.every((s) => !s.enabled));
  assert.deepEqual(result.find((s) => s.host === shared.host)?.confirmed, ['newer']);
});
test('restore refuses conflicting company assignments for the same Odoo host before replacement', async (t) => {
  const f = await fixture(t);
  const shop = { companyId: f.saved.companies[0].id, host: 'sample.odoo.com', links: [] };
  customizeBackup(f.backupFile, (db) => writeOdooChannel(db, JSON.stringify(shop)));
  shop.companyId = 'other-company';
  queryFile(f.destination, (db) => writeOdooChannel(db, JSON.stringify(shop)));
  await assert.rejects(restorePilotBackup(restoreOptions(f)), /conflicts with the current Odoo/);
  assert.equal(queryFile(f.destination, readOdooChannel), JSON.stringify(shop));
});

test('offline restore before first upgraded startup retains the legacy key only for the current host', async (t) => {
  const f = await fixture(t);
  const current = {
    companyId: f.saved.companies[0].id,
    host: 'local.odoo.com',
    enabled: true,
    links: [],
    products: [],
    orders: [],
    confirmed: [],
    history: [],
    syncQuantity: false,
  };
  const missing = { ...current, host: 'missing.odoo.com' };
  customizeBackup(f.backupFile, (db) => writeOdooChannel(db, JSON.stringify(missing)));
  queryFile(f.destination, (db) => writeOdooChannel(db, JSON.stringify(current)));
  const protector = new HostedCredentialProtector(Buffer.alloc(32, 5));
  const context = Buffer.from(
    JSON.stringify(['stockbridge-odoo', current.host, current.companyId]),
  );
  writeFileSync(
    join(dirname(f.destination), 'live.odoo.key'),
    await protector.protect(Buffer.from('sample'), context),
  );
  await restorePilotBackup(restoreOptions(f));
  const store = new Store(f.destination, f.mode);
  try {
    const keys = new ShopKey(store, protector);
    assert.equal(await keys.read(current.host, current.companyId), 'sample');
    await assert.rejects(keys.read(missing.host, missing.companyId), /Reconnect/);
  } finally {
    store.close();
  }
});
