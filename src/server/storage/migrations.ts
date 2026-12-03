import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Snapshot } from '../../shared/contracts.js';
import { initialState } from '../seed.js';
import { updateInventoryObservations } from '../marketplace-catalog.js';
import { backupDatabase, writeBackupManifest } from './backup.js';
import { markLegacyKeepBackForReview, readSnapshot, writeSnapshot } from './records.js';
import { readMarketplace } from './marketplace-records.js';
import { readBilling } from './billing-records.js';
import { verifyStockCoverage } from './stock-coverage.js';
import { verifyBillingOrders } from './billing-orders.js';
import { readInventoryReservations, verifyReservationInputs } from './inventory-reservations.js';
import {
  createSchema,
  createMarketplaceSchema,
  createPackSchema,
  createBillingSchema,
  createBillingOrdersSchema,
  createBillingCheckReceipts,
  createTrackedBillHistory,
  createInventoryReservationHistory,
  createReservationInputs,
  addRefreshStatus,
  addTyreAdvertise100,
  upgradeBillingLinks,
  createStockCoverageSchema,
  addCompanyStockIssue,
  addProposalIssue,
  addItemKeepBack,
  addKeepBackPreviousUnit,
  addPendingOrderProposal,
  addProposalResumeOnPublish,
  createSkuMappings,
  upgradeOrderSyncSchema,
  CURRENT_SCHEMA_VERSION,
  schemaVersion,
} from './schema.js';
import { parseLegacySnapshot } from './validation.js';

function requireMode(state: Snapshot, mode: Snapshot['mode']): void {
  if (state.mode !== mode)
    throw new Error('Sample and real company data must use separate databases.');
}

function inTransaction(database: DatabaseSync, change: () => void): void {
  database.exec('BEGIN IMMEDIATE');
  try {
    change();
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function legacyJson(database: DatabaseSync): string {
  const row = database.prepare('SELECT data FROM app_state WHERE id = 1').get();
  if (typeof row?.data !== 'string')
    throw new Error('The legacy database has no valid application state.');
  return row.data;
}

/** Upgrade known schemas only. Require a validated, verified safety copy before
 * removing the legacy JSON table. Concurrent changes abort the upgrade. */
export function prepareDatabase(
  database: DatabaseSync,
  file: string,
  mode: Snapshot['mode'],
  upgradingExisting = false,
): string | null {
  const version = schemaVersion(database);
  if (version > CURRENT_SCHEMA_VERSION) throw new Error('This database needs a newer application.');
  if (version === CURRENT_SCHEMA_VERSION) {
    requireMode(readSnapshot(database), mode);
    readMarketplace(database);
    readBilling(database);
    verifyStockCoverage(database);
    verifyBillingOrders(database);
    readInventoryReservations(database);
    verifyReservationInputs(database);
    return upgradingExisting ? migrationBackup(database, file, mode, version) : null;
  }
  if (version === 0) {
    if (upgradingExisting) throw new Error('Choose an existing, versioned Stockbridge workspace.');
    const tables = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all();
    if (tables.length > 0)
      throw new Error('Unversioned database contains existing tables. It was not changed.');
    inTransaction(database, () => {
      createSchema(database);
      database.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION}`);
      writeSnapshot(database, initialState(mode, join(dirname(file), 'backups')));
    });
    return null;
  }
  if (version < 1 || version >= CURRENT_SCHEMA_VERSION)
    throw new Error(`Unsupported database schema ${version}.`);

  const revision = database.prepare('PRAGMA data_version').get()?.data_version;
  if (version >= 6) verifyStockCoverage(database);
  if (version >= 14) verifyBillingOrders(database);
  if (version >= 19) readInventoryReservations(database);
  if (version >= 23) verifyReservationInputs(database);
  const original = version === 1 ? legacyJson(database) : JSON.stringify(readSnapshot(database));
  const state = version === 1 ? parseLegacySnapshot(original) : readSnapshot(database);
  requireMode(state, mode);
  const originalMarket = version >= 3 ? JSON.stringify(readMarketplace(database)) : null;
  const originalBilling = version >= 5 ? JSON.stringify(readBilling(database)) : null;
  const backupPath = migrationBackup(database, file, mode, version);
  inTransaction(database, () => {
    if (
      schemaVersion(database) !== version ||
      database.prepare('PRAGMA data_version').get()?.data_version !== revision ||
      (originalMarket !== null && JSON.stringify(readMarketplace(database)) !== originalMarket) ||
      (originalBilling !== null && JSON.stringify(readBilling(database)) !== originalBilling) ||
      (version === 1 ? legacyJson(database) : JSON.stringify(readSnapshot(database))) !== original
    ) {
      throw new Error('The database changed during upgrade. Stop other app processes and retry.');
    }
    if (version === 1) {
      markLegacyKeepBackForReview(state, version);
      createSchema(database);
      database.exec('DROP TABLE app_state;');
    } else {
      if (version === 2) createMarketplaceSchema(database);
      if (version < 4) createPackSchema(database);
      if (version < 5) createBillingSchema(database);
      if (version < 6) createStockCoverageSchema(database);
      if (version < 7) upgradeOrderSyncSchema(database);
      if (version < 8) addCompanyStockIssue(database);
      if (version < 10) addProposalIssue(database);
      if (version < 11) createSkuMappings(database);
      if (version < 12) addItemKeepBack(database);
      if (version < 13) addPendingOrderProposal(database);
      if (version < 14) createBillingOrdersSchema(database);
      if (version < 15) addKeepBackPreviousUnit(database);
      if (version < 17) addProposalResumeOnPublish(database);
      if (version < 18) createBillingCheckReceipts(database);
      if (version < 19) createInventoryReservationHistory(database);
      if (version < 20) addRefreshStatus(database);
      if (version < 21) addTyreAdvertise100(database);
      if (version < 22) upgradeBillingLinks(database);
      if (version < 23) createReservationInputs(database);
      if (version < 24) createTrackedBillHistory(database);
    }
    database.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};`);
    // The old-schema reader converted holds to pauses with their drafts and queued work.
    for (const listing of readMarketplace(database).listings) {
      if (listing.observedAt && !listing.locations.length)
        updateInventoryObservations(state, listing);
    }
    writeSnapshot(database, state);
  });
  return backupPath;
}

function migrationBackup(
  database: DatabaseSync,
  file: string,
  mode: Snapshot['mode'],
  version: number,
): string {
  const createdAt = new Date().toISOString();
  const stamp = createdAt.replaceAll(':', '-');
  const path = join(
    dirname(file),
    'migration-backups',
    `before-schema-v${CURRENT_SCHEMA_VERSION}-${stamp}-${randomUUID().slice(0, 8)}.sqlite`,
  );
  backupDatabase(database, path);
  if (version >= 2) writeBackupManifest(path, version, mode, createdAt, 'before-upgrade');
  return path;
}
