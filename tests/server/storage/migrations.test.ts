import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Snapshot } from '../../../src/shared/contracts.js';
import { initialState } from '../../../src/server/seed.js';
import { inspectPilotBackup } from '../../../src/server/restore.js';
import { InvalidStoredState } from '../../../src/server/storage/validation.js';
import { createSchema, CURRENT_SCHEMA_VERSION } from '../../../src/server/storage/schema.js';
import { readSnapshot, writeSnapshot } from '../../../src/server/storage/records.js';
import {
  readMarketplace,
  writeMarketplace,
} from '../../../src/server/storage/marketplace-records.js';
import { readBilling } from '../../../src/server/storage/billing-records.js';
import {
  stockConfiguration,
  trackedBillCheckSignature,
} from '../../../src/server/stock-configuration.js';
import { saveTrackedBillHistory } from '../../../src/server/storage/tracked-bill-history.js';
import { writeStockCoverage } from '../../../src/server/storage/stock-coverage.js';
import {
  writeInventoryReservationCheck,
  readInventoryReservationScope,
  writeReservationInputs,
} from '../../../src/server/storage/inventory-reservations.js';
import { queryFile, storageFixture as fixture } from '../../support/server-fixture.js';
import { marketplaceData } from '../../support/marketplace-fixture.js';

function legacyState(directory: string): Snapshot {
  const state = initialState('demo', join(directory, 'customer-backups'));
  state.listings[0].policy = 'limited';
  state.listings[0].remaining = 0;
  state.listings[0].paused = true;
  state.proposals.push({
    listingId: state.listings[0].id,
    quantity: 1,
    calculated: 5,
    edited: true,
    itemVersion: -1,
    listingVersion: 1,
    ruleVersion: 'flipkart-tyres-v1',
    createdAt: '2026-11-07T08:00:00.000Z',
    stale: true,
  });
  state.activity.push(
    {
      id: 'event-newer',
      at: '2026-11-07T08:00:00.000Z',
      level: 'info',
      operation: 'edit-proposal',
      message: 'A seller draft was retained.',
      companyId: 'demo-a',
      listingId: 'listing-1',
    },
    {
      id: 'event-older',
      at: '2026-11-06T08:00:00.000Z',
      level: 'warning',
      operation: 'mapping-removed',
      message: 'Historical references may outlive managed records.',
      companyId: 'removed-company',
      listingId: 'removed-listing',
    },
  );
  state.settings.tallySeconds = 45;
  return state;
}

function createLegacy(file: string, value: unknown): void {
  const database = new DatabaseSync(file);
  try {
    database.exec(
      'CREATE TABLE app_state (id INTEGER PRIMARY KEY, data TEXT NOT NULL); PRAGMA user_version = 1;',
    );
    database
      .prepare('INSERT INTO app_state VALUES (1, ?)')
      .run(typeof value === 'string' ? value : JSON.stringify(value));
  } finally {
    database.close();
  }
}

for (const sharedSeller of [false, true]) {
  test(`schema 24 retains verified reservations, cutoffs and tracked pages when a seller uses ${sharedSeller ? 'two companies' : 'one company'}`, (t) => {
    const f = fixture(t);
    const state = legacyState(f.directory);
    const [company, other] = state.companies;
    const seller = state.accounts[0].id;
    if (!sharedSeller) {
      state.accounts.push({ ...state.accounts[0], id: 'other-seller' });
      for (const listing of state.listings)
        if (state.items.find((item) => item.id === listing.itemId)?.companyId === other.id)
          listing.accountId = 'other-seller';
    }
    const from = '2026-11-03T18:30:00.000Z';
    const checkedAt = '2026-11-20T08:00:00.000Z';
    const order = {
      orderItemId: 'sale',
      orderId: 'order',
      listingId: 'listing',
      sku: 'SKU',
      locationId: 'shop',
      orderDate: checkedAt,
      quantity: 1,
      invoiceNumber: null,
    };
    const item = state.items.find((item) => item.companyId === company.id)!;
    const input = { checkedAt, unit: item.unit, units: 2, orders: { sale: 2 } };
    let generation: number;
    let oldSignature: string;
    queryFile(f.file, (db) => {
      createSchema(db, 24);
      db.exec('PRAGMA user_version = 24');
      writeSnapshot(db, state);
      db.prepare('INSERT INTO billing_rules VALUES (?, ?, ?, ?, ?, ?)').run(
        company.id,
        seller,
        'ledger',
        'Sales',
        'manual',
        'orderItemId',
      );
      const ctx = stockConfiguration(
        readSnapshot(db),
        readMarketplace(db),
        readBilling(db),
        company.id,
        'legacy-shared-seller',
      );
      oldSignature = ctx.signature;
      writeStockCoverage(db, {
        companyId: company.id,
        from,
        signature: ctx.signature,
        checkedThrough: checkedAt,
        orders: [{ accountId: seller, order }],
      });
      writeStockCoverage(db, {
        companyId: other.id,
        from,
        signature: 'unverified-previous-setup',
        checkedThrough: checkedAt,
        orders: [],
      });
      const scope = readInventoryReservationScope(db, company.id)!;
      generation = scope.generation;
      writeReservationInputs(db, company.id, scope, { [item.id]: { [seller]: input } });
      const check = {
        id: 'saved-check',
        from,
        to: checkedAt,
        lastCompleteAt: checkedAt,
        complete: true,
        groups: [],
      };
      const signature = trackedBillCheckSignature(ctx, from);
      saveTrackedBillHistory(db, company.id, seller, signature, {
        check,
        orders: [{ ...order, status: 'unmatched', canFindBill: true, reason: 'No bill' }],
        billed: [],
      });
      db.prepare('INSERT INTO billing_check_receipts VALUES (?, ?, ?, ?)').run(
        company.id,
        seller,
        signature,
        checkedAt,
      );
    });
    const upgraded = f.open();
    const current = stockConfiguration(
      upgraded.read(),
      upgraded.readMarketplace(),
      upgraded.readBilling(),
      company.id,
    );
    assert.notEqual(current.signature, oldSignature!);
    assert.deepEqual(upgraded.readStockCoverage(company.id), {
      companyId: company.id,
      from,
      signature: current.signature,
      checkedThrough: checkedAt,
      orders: [{ accountId: seller, order }],
    });
    assert.equal(upgraded.readInventoryReservationScope(company.id)?.generation, generation!);
    assert.deepEqual(upgraded.readReservationInputs(company.id)[item.id][seller], input);
    assert.equal(upgraded.readStockCoverage(other.id)?.signature, 'unverified-previous-setup');
    const newCheck = trackedBillCheckSignature(current, from);
    const page = upgraded.readTrackedBillPage(company.id, seller, newCheck, { search: 'sale' });
    assert.equal(page.check?.lastCompleteAt, checkedAt);
    assert.equal(page.orders[0]?.orderItemId, 'sale');
    assert.equal(upgraded.readLastBillingCheck(company.id, seller, newCheck), checkedAt);
    assert.equal(inspectPilotBackup(upgraded.migrationBackupPath!, 'demo').schemaVersion, 24);
    // A real change after the upgrade must still invalidate the saved reservation inputs.
    upgraded.saveStockCoverage({
      ...upgraded.readStockCoverage(company.id)!,
      signature: 'different-setup',
    });
    assert.equal(upgraded.readReservationInputs(company.id)[item.id], undefined);
  });
}

for (const change of [
  'seller',
  'pickup',
  'pickup and disputed package count',
  'seller and new Set of',
  'different seller',
  'different listing',
] as const) {
  test(`schema 25 checks the original catalogue evidence before carrying forward a ${change} change`, (t) => {
    const f = fixture(t);
    const state = legacyState(f.directory);
    const market = marketplaceData();
    const offer = market.listings[0];
    const listing = state.listings[0];
    const company = state.items.find((item) => item.id === listing.itemId)!.companyId;
    const from = '2026-11-01T18:30:00.000Z';
    const checkedAt = '2026-11-02T06:00:00.000Z';
    offer.sku = listing.sku;
    offer.locations[0].id = listing.location;
    market.changes = [];
    listing.packSource = change === 'pickup and disputed package count' ? 'packages' : 'manual';
    listing.packEvidence = 'Seller confirmed 1 Tally unit per sale.';
    listing.packageCount = 1;
    listing.sourceScope = 'company';
    listing.packConfirmedAt = from;
    if (change === 'seller' || change === 'seller and new Set of')
      market.accounts[0].sellerId = offer.sellerId = null;
    let confirmed: string;
    queryFile(f.file, (db) => {
      createSchema(db, 25);
      db.exec('PRAGMA user_version = 25');
      writeSnapshot(db, state);
      writeMarketplace(db, market);
      const ctx = stockConfiguration(
        readSnapshot(db),
        readMarketplace(db),
        readBilling(db),
        company,
        'legacy-company',
      );
      confirmed = ctx.signature;
      writeStockCoverage(db, {
        companyId: company,
        signature: confirmed,
        from,
        checkedThrough: checkedAt,
        orders: [],
      });
      if (change === 'pickup' || change === 'pickup and disputed package count') {
        offer.locations = [];
        listing.verified = false;
        if (change === 'pickup and disputed package count') {
          listing.packageCount = 2;
          listing.packEvidence = 'Reported package count changed from 1 to 2. Review Set of.';
        }
      } else if (change === 'different listing') offer.id = 'replacement';
      else {
        market.accounts[0].sellerId = offer.sellerId = 'known-seller';
        if (change === 'seller and new Set of') listing.packSize = 4;
      }
      writeMarketplace(db, market);
      writeSnapshot(db, state);
    });
    const store = f.open();
    const ctx = stockConfiguration(
      store.read(),
      store.readMarketplace(),
      store.readBilling(),
      company,
    );
    const saved = store.readStockCoverage(company)!;
    const recovered = change === 'seller' || change.startsWith('pickup');
    assert.equal(store.read().listings[0].verified, change !== 'pickup and disputed package count');
    assert.equal(saved.signature, recovered ? ctx.signature : confirmed!);
    assert.equal(saved.from, from);
    assert.equal(saved.checkedThrough, checkedAt);
    const scope = store.readInventoryReservationScope(company)!;
    if (recovered)
      assert.ok(scope.generation > 0, 'changed observations require fresh reservations');
    queryFile(f.file, (db) => {
      const raw = db
        .prepare('SELECT setup_details FROM stock_coverage WHERE company_id = ?')
        .get(company)?.setup_details;
      assert.equal(
        typeof raw === 'string' ? JSON.parse(raw).signature : null,
        recovered ? ctx.signature : null,
      );
    });
  });
}

test('schema 23 retains its billing setup, raw observations and completion time and requires a new matched snapshot', (t) => {
  const f = fixture(t);
  const state = legacyState(f.directory);
  const company = state.companies[0].id;
  const account = state.accounts[0].id;
  const time = '2026-11-30T08:00:00.000Z';
  const order = {
    orderItemId: 'line-1',
    orderId: 'order-1',
    sku: 'sku',
    listingId: 'listing',
    locationId: 'store',
    orderDate: time,
    quantity: 1,
    invoiceNumber: null,
  };
  queryFile(f.file, (db) => {
    createSchema(db, 23);
    db.exec('PRAGMA user_version = 23');
    writeSnapshot(db, state);
    db.prepare('INSERT INTO billing_rules VALUES (?, ?, ?, ?, ?, ?)').run(
      company,
      account,
      'ledger',
      'Sales',
      'manual',
      'orderItemId',
    );
    db.prepare('INSERT INTO billing_orders VALUES (?, ?, ?, ?, ?)').run(
      company,
      account,
      'standard',
      order.orderItemId,
      JSON.stringify(order),
    );
    db.prepare('INSERT INTO billing_check_receipts VALUES (?, ?, ?, ?)').run(
      company,
      account,
      'setup',
      time,
    );
  });
  const store = f.open();
  assert.equal(store.readTrackedBillPage(company, account, 'setup', {}).hasSnapshot, false);
  assert.equal(store.readLastBillingCheck(company, account, 'setup'), time);
  assert.equal(
    store.readBillingOrders(company, account, time, time)[0].order.orderItemId,
    order.orderItemId,
  );
  assert.ok(store.migrationBackupPath);
  assert.equal(inspectPilotBackup(store.migrationBackupPath, 'demo').schemaVersion, 23);
});

test('schema 22 preserves seller reservations and checked zeros without inventing order-level evidence', (t) => {
  const f = fixture(t);
  const state = legacyState(f.directory);
  const [item, unchecked] = state.items;
  const company = item.companyId;
  const first = state.accounts[0];
  const second = { ...first, id: 'second-seller' };
  state.accounts.push(second);
  const checkedAt = '2026-11-04T01:00:00.000Z';
  queryFile(f.file, (db) => {
    createSchema(db, 22);
    db.exec('PRAGMA user_version = 22');
    writeSnapshot(db, state);
    for (const seller of [first, second])
      db.prepare('INSERT INTO billing_rules VALUES (?, ?, ?, ?, ?, ?)').run(
        company,
        seller.id,
        'ledger',
        'Sales',
        'manual',
        'orderItemId',
      );
    writeStockCoverage(db, {
      companyId: company,
      from: '2026-11-03T18:30:00.000Z',
      signature: 'mapping',
      checkedThrough: checkedAt,
      orders: [],
    });
    writeInventoryReservationCheck(
      db,
      company,
      checkedAt,
      {
        [item.id]: {
          checkedAt,
          physical: 16,
          unit: item.unit,
          keepBackUnits: 0,
          itemVersion: item.version,
          units: 4,
          bySeller: [{ accountId: first.id, units: 4 }],
        },
      },
      {},
      { scope: readInventoryReservationScope(db, company)! },
    );
  });
  const store = f.open();
  const inputs = store.readReservationInputs(company);
  assert.deepEqual(inputs[item.id][first.id], { checkedAt, unit: item.unit, units: 4 });
  assert.deepEqual(inputs[item.id][second.id], { checkedAt, unit: item.unit, units: 0 });
  assert.equal(inputs[unchecked.id], undefined);
  assert.ok(store.migrationBackupPath);
  assert.equal(inspectPilotBackup(store.migrationBackupPath, 'demo').schemaVersion, 22);
  const scope = store.readInventoryReservationScope(company)!;
  const newer = {
    checkedAt: '2026-11-04T02:00:00.000Z',
    unit: item.unit,
    units: 2,
    orders: { sale: 2 },
  };
  store.saveReservationInputs(company, scope, { [item.id]: { [second.id]: newer } });
  store.saveReservationInputs(company, scope, {
    [item.id]: { [second.id]: inputs[item.id][second.id] },
  });
  assert.deepEqual(f.open().readReservationInputs(company)[item.id][second.id], newer);
  store.saveStockCoverage({
    companyId: company,
    from: '2026-11-03T18:30:00.000Z',
    signature: 'changed',
    checkedThrough: null,
    orders: [],
  });
  store.saveReservationInputs(company, scope, { [item.id]: { [second.id]: newer } });
  assert.equal(Object.keys(store.readReservationInputs(company)).length, 0);
});

test('schema 21 retains whole-order bill links and verifies the backup with the old layout', (t) => {
  const f = fixture(t);
  const state = legacyState(f.directory);
  const scope = { companyId: state.companies[0].id, accountId: state.accounts[0].id };
  const rule = {
    ...scope,
    ledgerId: 'ledger',
    ledgerName: 'Sales',
    field: 'manual',
    reference: 'orderItemId',
  };
  const link = {
    ...scope,
    orderItemId: 'line',
    billId: 'voucher',
    itemId: 'stock-item',
    fingerprint: 'inspected-evidence',
    ledgerId: rule.ledgerId,
  };
  queryFile(f.file, (db) => {
    createSchema(db, 21);
    db.exec('PRAGMA user_version = 21');
    writeSnapshot(db, state);
    db.prepare('INSERT INTO billing_rules VALUES (?, ?, ?, ?, ?, ?)').run(
      scope.companyId,
      scope.accountId,
      rule.ledgerId,
      rule.ledgerName,
      rule.field,
      rule.reference,
    );
    db.prepare('INSERT INTO billing_links VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      scope.companyId,
      scope.accountId,
      link.orderItemId,
      link.billId,
      link.itemId,
      link.ledgerId,
      link.fingerprint,
    );
  });
  const migrated = f.open();
  assert.deepEqual(migrated.readBilling(), { rules: [rule], links: [link] });
  assert.ok(migrated.migrationBackupPath);
  assert.equal(inspectPilotBackup(migrated.migrationBackupPath, 'demo').schemaVersion, 21);
});

test('schema 17 upgrades without inventing a previous successful billing check', (t) => {
  const f = fixture(t);
  const state = legacyState(f.directory);
  queryFile(f.file, (db) => {
    createSchema(db, 17);
    db.exec('PRAGMA user_version = 17');
    writeSnapshot(db, state);
  });
  const store = f.open();
  assert.ok(store.migrationBackupPath);
  assert.deepEqual(store.read(), state);
  assert.equal(store.readLastBillingCheck('demo-a', 'flipkart-primary', 'signature'), undefined);
  queryFile(store.migrationBackupPath, (db) =>
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 17),
  );
});

test('schema 18 upgrades with empty reservation history and keeps its versioned safety copy', (t) => {
  const f = fixture(t);
  const state = legacyState(f.directory);
  queryFile(f.file, (db) => {
    createSchema(db, 18);
    db.exec('PRAGMA user_version = 18');
    writeSnapshot(db, state);
  });
  const store = f.open();
  assert.ok(store.migrationBackupPath);
  assert.deepEqual(store.read(), state);
  assert.deepEqual(store.readInventoryReservations(), {});
  assert.equal(inspectPilotBackup(store.migrationBackupPath, 'demo').schemaVersion, 18);
});

test('schema 19 keeps known reservation failures without treating an old attempt as a complete success', (t) => {
  const f = fixture(t);
  const state = legacyState(f.directory);
  const at = '2026-11-04T01:00:00.000Z';
  const [first, second] = state.companies;
  queryFile(f.file, (db) => {
    createSchema(db, 19);
    db.exec('PRAGMA user_version = 19');
    writeSnapshot(db, state);
    for (const company of [first, second]) {
      writeStockCoverage(db, {
        companyId: company.id,
        from: '2026-11-01T18:30:00.000Z',
        signature: 'baseline',
        orders: [],
        checkedThrough: null,
      });
      db.prepare(
        'INSERT INTO inventory_reservation_checks(company_id, attempted_at, issue) VALUES (?, ?, ?)',
      ).run(company.id, at, company.id === first.id ? null : 'Could not verify seller orders.');
    }
  });
  const store = f.open();
  assert.ok(store.migrationBackupPath);
  assert.equal(inspectPilotBackup(store.migrationBackupPath, 'demo').schemaVersion, 19);
  assert.deepEqual(store.readInventoryReservations(), {
    [first.id]: { items: {}, issues: {}, attemptedAt: at },
    [second.id]: {
      items: {},
      issues: {},
      attemptedAt: at,
      error: 'Could not verify seller orders.',
      latestWholeCheckFailed: true,
    },
  });
});

for (const mode of ['demo', 'live'] as const) {
  test(`schema 20 ${mode} listings keep the existing tyre rule and opt into advertising 100 independently`, (t) => {
    const f = fixture(t);
    const state = legacyState(f.directory);
    state.mode = mode;
    state.listings[0].tyreFloor = true;
    const oldSnapshot = queryFile(f.file, (db) => {
      createSchema(db, 20);
      db.exec('PRAGMA user_version = 20');
      writeSnapshot(db, state);
      return readSnapshot(db);
    });
    const store = f.open(mode);
    assert.deepEqual(store.read().listings, oldSnapshot.listings);
    assert.ok(store.migrationBackupPath);
    assert.equal(inspectPilotBackup(store.migrationBackupPath, mode).schemaVersion, 20);
    assert.ok(store.read().listings.every((row) => row.tyreAdvertise100 !== true));
    store.update((current) => {
      current.listings[0].tyreAdvertise100 = true;
      current.listings[1].tyreAdvertise100 = false;
    });
    const reopened = f.open(mode);
    assert.equal(reopened.read().listings[0].tyreAdvertise100, true);
    assert.equal(reopened.read().listings[1].tyreAdvertise100, false);
    assert.equal(reopened.read().listings[0].tyreFloor, true);
    assert.throws(
      () =>
        reopened.update((current) =>
          Object.assign(current.listings[0], { tyreAdvertise100: 'yes' }),
        ),
      /tyreAdvertise100 must be true or false/,
    );
    assert.equal(reopened.read().listings[0].tyreAdvertise100, true);
  });
}

test('legacy migration preserves policies, drafts, identities and history with a verified safety copy', (t) => {
  const f = fixture(t);
  const original = legacyState(f.directory);
  createLegacy(f.file, original);
  const store = f.open();
  assert.equal(store.schemaVersion, CURRENT_SCHEMA_VERSION);
  assert.deepEqual(store.read(), original);
  assert.ok(store.migrationBackupPath);
  assert.ok(existsSync(store.migrationBackupPath));
  queryFile(store.migrationBackupPath, (copy) => {
    assert.equal(copy.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    assert.equal(copy.prepare('PRAGMA user_version').get()?.user_version, 1);
    const value = copy.prepare('SELECT data FROM app_state WHERE id = 1').get()?.data;
    assert.equal(typeof value, 'string');
    assert.deepEqual(JSON.parse(value as string), original);
  });
  queryFile(f.file, (database) => {
    assert.equal(
      database.prepare('PRAGMA user_version').get()?.user_version,
      CURRENT_SCHEMA_VERSION,
    );
    assert.equal(
      database.prepare("SELECT name FROM sqlite_master WHERE name = 'app_state'").get(),
      undefined,
    );
    assert.equal(
      database.prepare('SELECT remaining FROM listings WHERE id = ?').get('listing-1')?.remaining,
      0,
    );
    assert.equal(
      database.prepare('SELECT count(*) AS count FROM stock_items').get()?.count,
      original.items.length,
    );
    assert.equal(database.prepare('PRAGMA foreign_key_check').all().length, 0);
  });
  const reopened = f.open();
  assert.equal(reopened.migrationBackupPath, null);
  assert.deepEqual(reopened.read(), original);
  assert.equal(readdirSync(join(f.directory, 'migration-backups')).length, 1);
});

test('an imported JSON keep-back retains its amount and needs the current unit confirmed', (t) => {
  const f = fixture(t);
  const state = legacyState(f.directory);
  state.items[0].keepBackUnits = 1.5;
  state.items[0].keepBackPreviousUnit = 'unsupported field in an old file';
  createLegacy(f.file, state);
  const migrated = f.open().read();
  assert.deepEqual(migrated.items[0], {
    ...state.items[0],
    keepBackPreviousUnit: '',
    version: state.items[0].version + 1,
  });
  assert.deepEqual(migrated.items.slice(1), state.items.slice(1));
});

function createVersionTwo(file: string, state: Snapshot): void {
  const database = new DatabaseSync(file);
  try {
    createSchema(database, 6);
    writeSnapshot(database, state);
    database.exec(
      'DROP TABLE stock_coverage_orders; DROP TABLE stock_coverage; DROP TABLE billing_links; DROP TABLE billing_rules; DROP TABLE listing_pack_settings; DROP TABLE marketplace_changes; DROP TABLE marketplace_listings; DROP TABLE marketplace_accounts; PRAGMA user_version = 2;',
    );
  } finally {
    database.close();
  }
}

test('schema sixteen drafts retain no resume instruction and an explicit calculated resume survives restart', (t) => {
  const f = fixture(t);
  const original = legacyState(f.directory);
  original.proposals.push({
    ...original.proposals[0],
    listingId: original.listings[1].id,
    quantity: 5,
    edited: false,
  });
  original.listings[1].paused = true;
  queryFile(f.file, (db) => {
    createSchema(db, 16);
    db.exec('PRAGMA user_version = 16');
    writeSnapshot(db, original);
  });
  const store = f.open();
  assert.deepEqual(store.read(), original);
  assert.ok(store.migrationBackupPath);
  assert.deepEqual(queryFile(store.migrationBackupPath, readSnapshot), original);
  store.update((state) => {
    state.proposals[1].resumeOnPublish = true;
  });
  const reopened = f.open().read();
  assert.deepEqual(reopened.proposals[0], original.proposals[0]);
  assert.deepEqual(reopened.proposals[1], { ...original.proposals[1], resumeOnPublish: true });
  assert.equal(reopened.listings[1].paused, true);
  assert.throws(
    () =>
      store.update((state) => {
        state.proposals[0].resumeOnPublish = true;
      }),
    /resumeOnPublish/,
  );
  assert.throws(
    () =>
      store.update((state) => {
        state.proposals[1].quantity++;
      }),
    /resumeOnPublish/,
  );
  assert.deepEqual(store.read(), reopened);
});

test('unknown fields in legacy JSON cannot authorize a resume or advertising 100', (t) => {
  const f = fixture(t);
  const original = legacyState(f.directory);
  original.proposals[0].edited = false;
  original.proposals[0].quantity = original.proposals[0].calculated;
  const imported = structuredClone(original);
  imported.proposals[0].resumeOnPublish = true;
  imported.listings[0].tyreAdvertise100 = true;
  createLegacy(f.file, imported);
  assert.deepEqual(f.open().read(), original);
});

test('schema eleven items start with zero keep-back without changing drafts or queued stock', (t) => {
  const f = fixture(t);
  const original = legacyState(f.directory);
  queryFile(f.file, (db) => {
    createSchema(db, 11);
    db.exec('PRAGMA user_version = 11');
    writeSnapshot(db, original);
  });
  const store = f.open();
  assert.ok(store.migrationBackupPath);
  assert.deepEqual(store.read(), original);
  queryFile(store.migrationBackupPath, (db) => {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 11);
    assert.deepEqual(readSnapshot(db), original);
  });
});

for (const version of [12, 13, 14, 15] as const) {
  test(`schema ${version} flags positive legacy keep-backs once across backup and upgrade`, (t) => {
    const f = fixture(t);
    const original = legacyState(f.directory);
    original.items[0].keepBackUnits = 3;
    original.items[1].keepBackUnits = 0.5;
    if (version === 15) original.items[1].keepBackPreviousUnit = 'cartons';
    queryFile(f.file, (db) => {
      createSchema(db, version);
      db.exec(`PRAGMA user_version = ${version}`);
      writeSnapshot(db, original);
    });
    const upgraded = f.open();
    assert.ok(upgraded.migrationBackupPath);
    const items = upgraded.read().items;
    assert.deepEqual(items[0], {
      ...original.items[0],
      keepBackPreviousUnit: '',
      version: original.items[0].version + 1,
    });
    assert.deepEqual(items[1], {
      ...original.items[1],
      keepBackPreviousUnit: version === 15 ? 'cartons' : '',
      version: original.items[1].version + (version === 15 ? 0 : 1),
    });
    assert.deepEqual(items.slice(2), original.items.slice(2));
    assert.deepEqual(queryFile(upgraded.migrationBackupPath, readSnapshot).items, items);
    assert.deepEqual(f.open().read().items, items);

    upgraded.update((state) => {
      delete state.items[0].keepBackPreviousUnit;
    });
    const confirmed = upgraded.read().items;
    assert.equal(confirmed[0].keepBackUnits, 3);
    assert.equal(confirmed[0].keepBackPreviousUnit, undefined);
    assert.deepEqual(f.open().read().items, confirmed);
    const backup = join(f.directory, 'after-confirmation.sqlite');
    upgraded.backup(backup);
    assert.deepEqual(queryFile(backup, readSnapshot).items, confirmed);
  });
}

test('schema twelve preserves existing stock policy and saves a pending order calculation independently', (t) => {
  const f = fixture(t);
  const original = legacyState(f.directory);
  original.items[0].keepBackUnits = 1.25;
  original.listings[0].proposalIssue = 'Stock verification is incomplete.';
  queryFile(f.file, (db) => {
    createSchema(db, 12);
    db.exec('PRAGMA user_version = 12');
    writeSnapshot(db, original);
  });
  const store = f.open();
  original.items[0].keepBackPreviousUnit = '';
  original.items[0].version++;
  assert.deepEqual(store.read(), original);
  assert.ok(store.migrationBackupPath);
  queryFile(store.migrationBackupPath, (db) => {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 12);
    assert.deepEqual(readSnapshot(db), original);
  });
  store.update((state) => {
    state.listings[1].orderProposalPending = true;
    state.listings[1].proposalIssue = 'Could not verify Tally stock.';
  });
  const reopened = f.open();
  assert.equal(reopened.migrationBackupPath, null);
  assert.equal(reopened.read().listings[0].orderProposalPending, undefined);
  assert.equal(reopened.read().listings[1].orderProposalPending, true);
});

test('schema four upgrades retain the stock mapping and start billing unconfigured', (t) => {
  const f = fixture(t);
  const original = legacyState(f.directory);
  queryFile(f.file, (db) => {
    createSchema(db, 6);
    writeSnapshot(db, original);
    db.exec(
      'DROP TABLE stock_coverage_orders; DROP TABLE stock_coverage; DROP TABLE billing_links; DROP TABLE billing_rules; PRAGMA user_version = 4;',
    );
  });
  const store = f.open();
  assert.deepEqual(store.read(), original);
  assert.deepEqual(store.readBilling(), { rules: [], links: [] });
  assert.ok(store.migrationBackupPath);
  queryFile(store.migrationBackupPath, (db) => {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 4);
    assert.deepEqual(readSnapshot(db), original);
  });
});

test('version three mapping records migrate without opting live records into calculated publication', (t) => {
  const f = fixture(t);
  const original = legacyState(f.directory);
  queryFile(f.file, (db) => {
    createSchema(db, 6);
    writeSnapshot(db, original);
    db.exec(
      'DROP TABLE stock_coverage_orders; DROP TABLE stock_coverage; DROP TABLE billing_links; DROP TABLE billing_rules; DROP TABLE listing_pack_settings; PRAGMA user_version = 3',
    );
  });
  const store = f.open();
  assert.deepEqual(store.read(), original);
  assert.ok(store.migrationBackupPath);
  queryFile(store.migrationBackupPath, (db) => {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 3);
    assert.equal(
      db.prepare("SELECT name FROM sqlite_master WHERE name='listing_pack_settings'").get(),
      undefined,
    );
  });
});

test('version two upgrades preserve all records and a verified version-two safety copy without adopting placeholders', (t) => {
  const f = fixture(t);
  const original = legacyState(f.directory);
  createVersionTwo(f.file, original);
  const store = f.open();
  assert.equal(store.schemaVersion, CURRENT_SCHEMA_VERSION);
  assert.deepEqual(store.read(), original);
  assert.deepEqual(store.readMarketplace(), { accounts: [], listings: [], changes: [] });
  assert.ok(store.migrationBackupPath);
  queryFile(store.migrationBackupPath, (database) => {
    assert.equal(database.prepare('PRAGMA user_version').get()?.user_version, 2);
    assert.deepEqual(readSnapshot(database), original);
    assert.equal(
      database.prepare("SELECT name FROM sqlite_master WHERE name = 'marketplace_accounts'").get(),
      undefined,
    );
  });
  assert.equal(f.open().migrationBackupPath, null);
  assert.equal(inspectPilotBackup(store.migrationBackupPath, 'demo').schemaVersion, 2);
  assert.equal(readdirSync(join(f.directory, 'migration-backups')).length, 2);
});

test('schema five preserves saved billing setup and leaves the stock baseline unconfirmed', (t) => {
  const f = fixture(t);
  const original = legacyState(f.directory);
  const companyId = original.companies[0].id;
  const accountId = original.accounts[0].id;
  queryFile(f.file, (db) => {
    createSchema(db, 6);
    writeSnapshot(db, original);
    db.prepare('INSERT INTO billing_rules VALUES (?, ?, ?, ?, ?, ?)').run(
      companyId,
      accountId,
      'ledger',
      'Seller sales',
      'reference',
      'orderItemId',
    );
    db.prepare('INSERT INTO billing_links VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      companyId,
      accountId,
      'order',
      'bill',
      'item',
      'ledger',
      'fingerprint',
    );
    db.exec('DROP TABLE stock_coverage_orders; DROP TABLE stock_coverage; PRAGMA user_version = 5');
  });
  const store = f.open();
  assert.ok(store.migrationBackupPath);
  assert.equal(store.readBilling().rules[0].ledgerId, 'ledger');
  assert.equal(store.readBilling().links[0].billId, 'bill');
  assert.equal(store.readStockCoverage(companyId), null);
  assert.deepEqual(store.read(), original);
});

test('upgrading a version-seven live company retains its last read and requires a fresh check on restart', (t) => {
  const f = fixture(t);
  const state = initialState('live', join(f.directory, 'backups'));
  const lastSuccess = '2026-11-07T08:00:00.000Z';
  state.companies.push({
    id: 'tally:a',
    name: 'Company A',
    source: 'tally',
    automation: false,
    lastSuccess,
  });
  queryFile(f.file, (db) => {
    createSchema(db, 7);
    db.exec('PRAGMA user_version = 7');
    writeSnapshot(db, state);
  });
  const store = f.open('live');
  assert.ok(store.migrationBackupPath);
  assert.deepEqual(store.read().companies, [{ ...state.companies[0], stockIssue: 'not-checked' }]);
  assert.equal(f.open('live').read().companies[0].lastSuccess, lastSuccess);
});

test('upgrading schema nine retains paused listings and drafts and can persist a later calculation issue', (t) => {
  const f = fixture(t);
  const state = legacyState(f.directory);
  queryFile(f.file, (db) => {
    createSchema(db, 9);
    db.exec('PRAGMA user_version = 9');
    writeSnapshot(db, state);
  });
  const store = f.open();
  assert.equal(store.schemaVersion, CURRENT_SCHEMA_VERSION);
  assert.ok(store.migrationBackupPath);
  assert.deepEqual(store.read(), state);
  queryFile(store.migrationBackupPath, (db) => {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 9);
    assert.deepEqual(readSnapshot(db), state);
  });
  const reason = 'Refresh stock for this company to calculate the proposal.';
  store.update((saved) => {
    saved.listings[1].proposalIssue = reason;
  });
  const reopened = f.open();
  assert.equal(reopened.read().listings[1].proposalIssue, reason);
  assert.equal(reopened.migrationBackupPath, null);
});

test('existing out-of-stock holds become paused exactly once, retaining stock and invalidating their drafts', (t) => {
  const f = fixture(t);
  const state = legacyState(f.directory);
  const listing = state.listings[0];
  listing.observed = 3;
  listing.syncPendingItemVersion = 4;
  listing.orderSyncPending = 'sale-to-check';
  state.proposals[0].stale = false;
  const allowance = state.listings[1];
  allowance.policy = 'limited';
  allowance.remaining = 0;
  queryFile(f.file, (db) => {
    createSchema(db, 8);
    db.exec('PRAGMA user_version = 8');
    writeSnapshot(db, state);
    db.prepare("UPDATE listings SET policy = 'hold', paused = 0 WHERE id = ?").run(listing.id);
  });
  const store = f.open();
  const converted = store.read();
  assert.equal(converted.listings[0].policy, 'auto');
  assert.equal(converted.listings[0].remaining, null);
  assert.equal(converted.listings[0].paused, true);
  assert.equal(converted.listings[0].observed, 3);
  assert.equal(converted.listings[0].observedAt, listing.observedAt);
  assert.equal(converted.listings[0].version, listing.version + 1);
  assert.equal(converted.listings[0].syncPendingItemVersion, null);
  assert.equal(converted.listings[0].orderSyncPending, undefined);
  assert.deepEqual(converted.proposals, [{ ...state.proposals[0], stale: true }]);
  assert.deepEqual(converted.listings[1], allowance);
  assert.deepEqual(store.readMarketplace().changes, []);
  assert.ok(store.migrationBackupPath);
  queryFile(store.migrationBackupPath, (db) =>
    assert.equal(
      db.prepare('SELECT policy FROM listings WHERE id = ?').get(listing.id)?.policy,
      'hold',
    ),
  );
  const reopened = f.open();
  assert.equal(reopened.migrationBackupPath, null);
  assert.deepEqual(reopened.read(), converted);
});

test('version-one JSON holds migrate to pauses while preserving a seller draft for review', (t) => {
  const f = fixture(t);
  const state = legacyState(f.directory);
  const previous = {
    ...state,
    listings: [{ ...state.listings[0], policy: 'hold', paused: false }, ...state.listings.slice(1)],
  };
  createLegacy(f.file, previous);
  const converted = f.open().read();
  assert.equal(converted.listings[0].policy, 'auto');
  assert.equal(converted.listings[0].paused, true);
  assert.equal(converted.listings[0].version, state.listings[0].version + 1);
  assert.deepEqual(converted.proposals, state.proposals);
});

test('a version-two migration failure rolls back new tables and preserves its pre-upgrade backup', (t) => {
  const f = fixture(t);
  const original = legacyState(f.directory);
  createVersionTwo(f.file, original);
  queryFile(f.file, (database) =>
    database.exec('CREATE TABLE marketplace_listings (retained TEXT);'),
  );
  assert.throws(() => f.open(), /already exists/);
  queryFile(f.file, (database) => {
    assert.equal(database.prepare('PRAGMA user_version').get()?.user_version, 2);
    assert.deepEqual(readSnapshot(database), original);
    assert.equal(
      database.prepare("SELECT name FROM sqlite_master WHERE name = 'marketplace_accounts'").get(),
      undefined,
    );
  });
  assert.equal(readdirSync(join(f.directory, 'migration-backups')).length, 2);
});

test('schema six keeps observed orders and treats every older uncertain request as lacking proof', (t) => {
  const f = fixture(t);
  const state = legacyState(f.directory);
  const { id: companyId } = state.companies[0];
  const { id: accountId } = state.accounts[0];
  const from = '2026-11-18T18:30:00.000Z';
  const order = {
    orderItemId: 'previous-line',
    orderId: 'O1',
    sku: 'A',
    listingId: 'L',
    locationId: 'W',
    orderDate: from,
    invoiceNumber: null,
    quantity: 1,
  };
  queryFile(f.file, (db) => {
    createSchema(db, 6);
    writeSnapshot(db, state);
    db.exec('PRAGMA user_version = 6');
    db.prepare('INSERT INTO stock_coverage VALUES (?, ?, ?, ?)').run(
      companyId,
      from,
      'confirmed',
      from,
    );
    db.prepare('INSERT INTO stock_coverage_orders VALUES (?, ?, ?, ?)').run(
      companyId,
      accountId,
      order.orderItemId,
      JSON.stringify(order),
    );
    db.prepare('INSERT INTO marketplace_accounts VALUES (?, ?, ?, ?, ?)').run(
      accountId,
      'Seller',
      'owner',
      from,
      0,
    );
    db.prepare('INSERT INTO marketplace_changes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'old-attempt',
      accountId,
      'L',
      'A',
      'uncertain',
      JSON.stringify({ kind: 'stock', quantity: 5, locationId: 'W', automation: 'once' }),
      'Original outcome unknown',
      from,
      from,
      0,
    );
  });
  const store = f.open();
  assert.ok(store.migrationBackupPath);
  assert.deepEqual(store.readStockCoverage(companyId)?.orders, [{ accountId, order }]);
  const change = store.readMarketplace().changes[0];
  assert.equal(change.state, 'uncertain');
  assert.equal(change.stockRequestFinality, undefined);
  const coverage = store.readStockCoverage(companyId)!;
  coverage.orders[0].order.stockSyncQueued = true;
  assert.throws(
    () =>
      store.saveStockCoverage(coverage, () => {
        throw new Error('interrupted');
      }),
    /interrupted/,
  );
  assert.equal(store.readStockCoverage(companyId)?.orders[0].order.stockSyncQueued, undefined);
  store.saveStockCoverage(coverage, (current) => {
    current.listings[0].orderSyncPending = 'new-sale';
  });
  const reopened = f.open();
  assert.equal(reopened.readStockCoverage(companyId)?.orders[0].order.stockSyncQueued, true);
  assert.equal(reopened.read().listings[0].orderSyncPending, 'new-sale');
  assert.equal(reopened.read().listings[0].tyreFloor, state.listings[0].tyreFloor);
});

test('schema thirteen retains the stock start and keeps billing-only observations across a restart', (t) => {
  const f = fixture(t);
  const state = legacyState(f.directory);
  const [first, second] = state.companies;
  const accountId = state.accounts[0].id;
  const from = '2026-10-31T18:30:00.000Z';
  queryFile(f.file, (db) => {
    createSchema(db, 13);
    db.exec('PRAGMA user_version = 13');
    writeSnapshot(db, state);
    db.prepare('INSERT INTO stock_coverage VALUES (?, ?, ?, NULL)').run(first.id, from, 'stock');
    db.prepare('INSERT INTO billing_rules VALUES (?, ?, ?, ?, ?, ?)').run(
      second.id,
      accountId,
      'ledger',
      'Sales',
      'reference',
      'orderId',
    );
  });
  const store = f.open();
  assert.ok(store.migrationBackupPath);
  queryFile(store.migrationBackupPath, (db) =>
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 13),
  );
  assert.equal(store.readBillingTrackingStart(first.id), from);
  store.saveBillingTrackingStart(second.id, from);
  const order = {
    orderItemId: 'warehouse-item',
    orderId: 'buyer-order',
    listingId: 'listing',
    sku: 'SKU',
    locationId: '',
    quantity: 1,
    invoiceNumber: null,
    orderDate: '2026-11-01T01:00:00.000Z',
    eligibilityUnverified: true as const,
  };
  assert.throws(
    () =>
      store.saveBillingOrders(second.id, accountId, 'fbf', [
        order,
        { ...order, orderItemId: 'bad', quantity: 0 },
      ]),
    InvalidStoredState,
  );
  assert.deepEqual(store.readBillingOrders(second.id, accountId, from, order.orderDate), []);
  store.saveBillingOrders(second.id, accountId, 'fbf', [order, order]);
  const reopened = f.open();
  assert.equal(reopened.readBillingTrackingStart(second.id), from);
  assert.equal(reopened.readStockCoverage(second.id), null);
  assert.deepEqual(reopened.readBillingOrders(second.id, accountId, from, order.orderDate), [
    { group: 'fbf', order },
  ]);
  assert.deepEqual(reopened.readBillingOrders(first.id, accountId, from, order.orderDate), []);
  assert.deepEqual(reopened.readBillingOrders(second.id, accountId, from, from), []);
});

test('invalid legacy data is rejected before changing or backing up the source', (t) => {
  const f = fixture(t);
  const invalid = legacyState(f.directory);
  invalid.listings[0].accountId = 'missing-account';
  createLegacy(f.file, invalid);
  const before = readFileSync(f.file);
  assert.throws(() => f.open(), InvalidStoredState);
  assert.deepEqual(readFileSync(f.file), before);
  assert.equal(existsSync(join(f.directory, 'migration-backups')), false);
  queryFile(f.file, (database) => {
    assert.equal(database.prepare('PRAGMA user_version').get()?.user_version, 1);
    assert.equal(
      database.prepare("SELECT name FROM sqlite_master WHERE name = 'listings'").get(),
      undefined,
    );
  });
});

test('malformed JSON and unknown future versions fail without rewriting the source', (t) => {
  const f = fixture(t);
  createLegacy(f.file, '{broken-json');
  const malformed = readFileSync(f.file);
  assert.throws(() => f.open(), /valid JSON/);
  assert.deepEqual(readFileSync(f.file), malformed);
  queryFile(f.file, (database) => database.exec('PRAGMA user_version = 99'));
  const future = readFileSync(f.file);
  assert.throws(() => f.open(), /newer application/);
  assert.deepEqual(readFileSync(f.file), future);
});

test('a migration failure rolls back new tables and leaves the original schema readable', (t) => {
  const f = fixture(t);
  const original = legacyState(f.directory);
  createLegacy(f.file, original);
  // Simulate an unexpected pre-existing table: creation fails after the first
  // statements, exercising rollback of schema changes rather than only validation.
  queryFile(f.file, (database) => database.exec('CREATE TABLE companies (original_value TEXT);'));
  assert.throws(() => f.open(), /already exists/);
  queryFile(f.file, (database) => {
    assert.equal(database.prepare('PRAGMA user_version').get()?.user_version, 1);
    assert.equal(
      database.prepare("SELECT name FROM sqlite_master WHERE name = 'app_metadata'").get(),
      undefined,
    );
    assert.equal(
      database.prepare('SELECT data FROM app_state WHERE id = 1').get()?.data,
      JSON.stringify(original),
    );
  });
  assert.equal(readdirSync(join(f.directory, 'migration-backups')).length, 1);
});

test('an unavailable safety-backup directory prevents migration', (t) => {
  const f = fixture(t);
  createLegacy(f.file, legacyState(f.directory));
  writeFileSync(join(f.directory, 'migration-backups'), 'This is a file, not a directory.');
  assert.throws(() => f.open());
  queryFile(f.file, (database) => {
    assert.equal(database.prepare('PRAGMA user_version').get()?.user_version, 1);
    assert.equal(
      database.prepare("SELECT name FROM sqlite_master WHERE name = 'app_metadata'").get(),
      undefined,
    );
  });
});
