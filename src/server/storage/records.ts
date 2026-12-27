import type { DatabaseSync, SQLOutputValue, StatementSync } from 'node:sqlite';
import type { Activity, ListingStock, Snapshot } from '../../shared/contracts.js';
import { activityCutoff } from '../activity.js';
import { CURRENT_SCHEMA_VERSION, schemaVersion } from './schema.js';
import { InvalidStoredState, validateActivity, validateSnapshot } from './validation.js';

type ColumnValue = string | number | null;
type Row = Record<string, ColumnValue>;
type TableName =
  | 'app_metadata'
  | 'settings'
  | 'connection_status'
  | 'companies'
  | 'seller_accounts'
  | 'stock_items'
  | 'listings'
  | 'sku_mappings'
  | 'listing_pack_settings'
  | 'proposals'
  | 'activity';

/** Older workspaces stored the latest observed item unit, which can differ from
 * the unit used when the seller entered a keep-back. Version 15 also saved
 * pending unit reviews, but did not distinguish confirmed and inherited amounts. */
export function markLegacyKeepBackForReview(state: Snapshot, version: number): void {
  if (version >= 16) return;
  for (const item of state.items) {
    if (item.keepBackUnits === 0) {
      delete item.keepBackPreviousUnit;
    } else if (version < 15 || item.keepBackPreviousUnit === undefined) {
      item.keepBackPreviousUnit = '';
      item.version++;
    }
  }
}

/** Reconstruct the API read model from explicit records. Store supplies a read
 * transaction so all these queries observe the same committed database state. */
export function readSnapshot(database: DatabaseSync): Snapshot {
  return readRecords(database, 'snapshot');
}

type StockScope = 'all-items' | 'mapped';

/** Omit activity entirely so even an untyped attempt to save this read fails validation. */
export function readStock(database: DatabaseSync, scope: StockScope): ListingStock {
  const { mode, companies, items, accounts, listings, proposals, settings, connection } =
    readRecords(database, scope);
  return { mode, companies, items, accounts, listings, proposals, settings, connection };
}

/** Use arrays only for known projections. Older schemas and changed queries
 * keep SQLite's named rows so values never shift into another field. */
function readRows(
  statement: StatementSync,
  version: number,
  expected: string[],
): Record<string, SQLOutputValue | undefined>[] {
  if (
    version !== CURRENT_SCHEMA_VERSION ||
    typeof statement.setReturnArrays !== 'function' ||
    typeof statement.columns !== 'function'
  )
    return statement.all();
  const columns = statement.columns();
  if (
    columns.length !== expected.length ||
    columns.some((column, i) => column.name !== expected[i])
  )
    return statement.all();

  statement.setReturnArrays(true);
  // Node's type for all() only describes its default named rows.
  const rows = statement.all() as unknown as SQLOutputValue[][];
  return rows.map((values) => {
    const row: Record<string, SQLOutputValue> = {};
    for (let i = 0; i < expected.length; i++) row[expected[i]] = values[i];
    return row;
  });
}

function readActivity(database: DatabaseSync, version: number) {
  const statement = database.prepare(`
    SELECT id, at, level, operation, message, company_id AS companyId, listing_id AS listingId
    FROM activity ORDER BY sort_order
  `);
  const rows = readRows(statement, version, [
    'id',
    'at',
    'level',
    'operation',
    'message',
    'companyId',
    'listingId',
  ]);
  for (const row of rows) {
    row.companyId ??= undefined;
    row.listingId ??= undefined;
  }
  return rows;
}

function readRecords(database: DatabaseSync, scope: 'snapshot' | StockScope): Snapshot {
  const version = schemaVersion(database);
  const metadata = database.prepare('SELECT mode FROM app_metadata WHERE id = 1').get();
  const settings = database
    .prepare(
      `
    SELECT tally_url AS tallyUrl, tally_seconds AS tallySeconds,
      marketplace_seconds AS marketplaceSeconds, catalog_seconds AS catalogSeconds,
      backup_folder AS backupFolder FROM settings WHERE id = 1
  `,
    )
    .get();
  const connection = database
    .prepare(
      `
    SELECT tally, message, last_checked AS lastChecked, next_poll AS nextPoll
    FROM connection_status WHERE id = 1
  `,
    )
    .get();
  const companies = database
    .prepare(
      `
    SELECT id, name, automation, source, last_success AS lastSuccess
      ${version >= 8 ? ', stock_issue AS stockIssue' : ''}
    FROM companies ORDER BY sort_order
  `,
    )
    .all()
    .map((row) => ({ ...row, automation: row.automation === 1 }));
  const accounts = database
    .prepare('SELECT id, marketplace, name, status FROM seller_accounts ORDER BY sort_order')
    .all();
  const itemQuery = database.prepare(`
    SELECT id, company_id AS companyId, external_id AS externalId, name, brand, unit,
      physical, observed_at AS observedAt, version, low_stock_threshold AS lowStockThreshold,
      ${version >= 12 ? 'keep_back_units' : '0'} AS keepBackUnits
      ${version >= 15 ? ', keep_back_previous_unit AS keepBackPreviousUnit' : ''}
    FROM stock_items
    ${scope === 'mapped' ? 'WHERE id IN (SELECT item_id FROM listings WHERE item_id IS NOT NULL)' : ''}
    ORDER BY sort_order
  `);
  const items = readRows(itemQuery, version, [
    'id',
    'companyId',
    'externalId',
    'name',
    'brand',
    'unit',
    'physical',
    'observedAt',
    'version',
    'lowStockThreshold',
    'keepBackUnits',
    'keepBackPreviousUnit',
  ]);
  const packs = new Map(
    (version >= 4 ? database.prepare('SELECT * FROM listing_pack_settings').all() : []).map(
      (row) => [row.listing_id, row],
    ),
  );
  const skuMappings = new Map(
    version >= 11
      ? database
          .prepare('SELECT * FROM sku_mappings')
          .all()
          .map((row) => [row.listing_id, row.marketplace_listing_id] as const)
      : [],
  );
  const listings = database
    .prepare(
      `
    SELECT id, account_id AS accountId, sku, title, location, item_id AS itemId,
      pack_size AS packSize, pack_evidence AS packEvidence, verified, observed,
      observed_at AS observedAt, policy, remaining, paused, version
      ${version >= 10 ? ', proposal_issue AS proposalIssue' : ''}
      ${version >= 13 ? ', order_proposal_pending AS orderProposalPending' : ''}
    FROM listings ORDER BY sort_order
  `,
    )
    .all()
    .map((row) => {
      const pack = packs.get(row.id);
      return {
        ...row,
        ...(skuMappings.has(row.id) && { skuMappingId: skuMappings.get(row.id) }),
        verified: row.verified === 1,
        paused: row.paused === 1,
        orderProposalPending: row.orderProposalPending === 1,
        ...(pack && {
          packSource: pack.pack_source,
          packageCount: pack.package_count,
          packageObservedAt: pack.package_observed_at,
          packageAvailable: pack.package_available === 1,
          packConfirmedAt: pack.pack_confirmed_at,
          sourceScope: pack.source_scope,
          ...(pack.tyre_floor != null && { tyreFloor: pack.tyre_floor === 1 }),
          ...(pack.tyre_advertise_100 != null && {
            tyreAdvertise100: pack.tyre_advertise_100 === 1,
          }),
          syncPendingItemVersion: pack.sync_pending_item_version,
          orderSyncPending: pack.order_sync_pending,
          ...(pack.fallback_sync_quantity != null && {
            fallbackSyncQuantity: pack.fallback_sync_quantity,
          }),
        }),
      };
    });
  const proposals = database
    .prepare(
      `
    SELECT listing_id AS listingId, quantity, calculated, edited,
      item_version AS itemVersion, listing_version AS listingVersion,
      rule_version AS ruleVersion, created_at AS createdAt, stale
      ${version >= 17 ? ', resume_on_publish AS resumeOnPublish' : ''}
    FROM proposals ORDER BY sort_order
  `,
    )
    .all()
    .map((row) => ({
      ...row,
      edited: row.edited === 1,
      stale: row.stale === 1,
      resumeOnPublish: row.resumeOnPublish === 1 ? true : undefined,
    }));
  const activity = scope === 'snapshot' ? readActivity(database, version) : [];
  const state = validateSnapshot(
    {
      mode: metadata?.mode,
      publishingEnabled: false,
      companies,
      items,
      accounts,
      listings,
      proposals,
      activity,
      settings,
      connection,
    },
    version,
  );
  markLegacyKeepBackForReview(state, version);
  return state;
}

/** Identifiers come only from the explicit mappings below, never from user input.
 * Values use parameters. This leaves unchanged records untouched. */
function syncTable(database: DatabaseSync, table: TableName, key: string, rows: Row[]): void {
  const previous = database.prepare(`SELECT * FROM ${table}`).all();
  const previousById = new Map(previous.map((row) => [row[key], row]));
  const nextIds = new Set(rows.map((row) => row[key]));
  const remove = database.prepare(`DELETE FROM ${table} WHERE ${key} = ?`);
  for (const row of previous) {
    if (!nextIds.has(row[key] as ColumnValue)) remove.run(row[key]!);
  }
  if (rows.length === 0) return;
  const columns = Object.keys(rows[0]);
  const updates = columns
    .filter((column) => column !== key)
    .map((column) => `${column} = excluded.${column}`);
  const upsert = database.prepare(`
    INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})
    ON CONFLICT (${key}) DO UPDATE SET ${updates.join(', ')}
  `);
  for (const row of rows) {
    const old = previousById.get(row[key]);
    if (!old || columns.some((column) => old[column] !== row[column]))
      upsert.run(...columns.map((column) => row[column]!));
  }
}

/** Append to history without loading its messages or renumbering existing entries. */
export function prependActivity(database: DatabaseSync, input: Activity): void {
  const event = validateActivity(input, 'activity');
  database
    .prepare(
      `INSERT INTO activity (id, at, level, operation, message, company_id, listing_id, sort_order)
       SELECT ?, ?, ?, ?, ?, ?, ?, COALESCE(MIN(sort_order), 0) - 1 FROM activity`,
    )
    .run(
      event.id,
      event.at,
      event.level,
      event.operation,
      event.message,
      event.companyId ?? null,
      event.listingId ?? null,
    );

  // New events use sortable UTC timestamps. Older backups can have offsets or
  // omit milliseconds, so apply the same Date.parse cutoff as recordActivity.
  const cutoff = activityCutoff();
  const utc = '????-??-??T??:??:??.???Z';
  database
    .prepare('DELETE FROM activity WHERE at < ? AND at GLOB ?')
    .run(new Date(cutoff).toISOString(), utc);
  const legacy = database.prepare('SELECT id, at FROM activity WHERE at NOT GLOB ?').all(utc);
  for (const row of legacy) {
    const time = Date.parse(String(row.at));
    if (!Number.isFinite(time))
      throw new InvalidStoredState('activity.at', 'must be a valid timestamp');
    if (time < cutoff) database.prepare('DELETE FROM activity WHERE id = ?').run(row.id!);
  }
}

/** New activity is normally prepended. Stable order keys avoid rewriting the
 * complete history on every poll. An explicit reorder renumbers this table. */
function activityOrder(database: DatabaseSync, ids: string[]): Map<string, number> {
  const existing = database
    .prepare('SELECT id, sort_order FROM activity ORDER BY sort_order')
    .all();
  const positions = new Map(existing.map((row) => [String(row.id), Number(row.sort_order)]));
  const retainedIds = new Set(ids);
  const retained = existing
    .filter((row) => retainedIds.has(String(row.id)))
    .map((row) => String(row.id));
  const firstExistingIndex = ids.findIndex((id) => positions.has(id));
  const prefixLength = firstExistingIndex === -1 ? ids.length : firstExistingIndex;
  const existingSuffix = ids.slice(prefixLength);
  if (
    existingSuffix.length !== retained.length ||
    existingSuffix.some((id, index) => id !== retained[index])
  ) {
    return new Map(ids.map((id, index) => [id, index]));
  }
  const firstOrder = existing.length ? Number(existing[0].sort_order) : 0;
  ids
    .slice(0, prefixLength)
    .forEach((id, index) => positions.set(id, firstOrder - prefixLength + index));
  return positions;
}

/** The caller owns the transaction. Deferred foreign keys allow related records
 * to change together but still require a consistent state when committing. */
export function writeSnapshot(database: DatabaseSync, input: Snapshot): void {
  const state = validateSnapshot(input);
  syncTable(database, 'app_metadata', 'id', [{ id: 1, mode: state.mode }]);
  syncTable(database, 'settings', 'id', [
    {
      id: 1,
      tally_url: state.settings.tallyUrl,
      tally_seconds: state.settings.tallySeconds,
      marketplace_seconds: state.settings.marketplaceSeconds,
      catalog_seconds: state.settings.catalogSeconds,
      backup_folder: state.settings.backupFolder,
    },
  ]);
  syncTable(database, 'connection_status', 'id', [
    {
      id: 1,
      tally: state.connection.tally,
      message: state.connection.message,
      last_checked: state.connection.lastChecked,
      next_poll: state.connection.nextPoll,
    },
  ]);
  const version = schemaVersion(database);
  syncTable(
    database,
    'companies',
    'id',
    state.companies.map((company, index) => ({
      id: company.id,
      name: company.name,
      automation: Number(company.automation),
      source: company.source,
      last_success: company.lastSuccess,
      ...(version >= 8 && { stock_issue: company.stockIssue ?? null }),
      sort_order: index,
    })),
  );
  syncTable(
    database,
    'seller_accounts',
    'id',
    state.accounts.map((account, index) => ({
      id: account.id,
      marketplace: account.marketplace,
      name: account.name,
      status: account.status,
      sort_order: index,
    })),
  );
  syncTable(
    database,
    'stock_items',
    'id',
    state.items.map((item, index) => ({
      id: item.id,
      company_id: item.companyId,
      external_id: item.externalId,
      name: item.name,
      brand: item.brand,
      unit: item.unit,
      physical: item.physical,
      observed_at: item.observedAt,
      version: item.version,
      low_stock_threshold: item.lowStockThreshold,
      ...(version >= 12 && { keep_back_units: item.keepBackUnits }),
      ...(version >= 15 && { keep_back_previous_unit: item.keepBackPreviousUnit ?? null }),
      sort_order: index,
    })),
  );
  syncTable(
    database,
    'listings',
    'id',
    state.listings.map((listing, index) => ({
      id: listing.id,
      account_id: listing.accountId,
      sku: listing.sku,
      title: listing.title,
      location: listing.location,
      item_id: listing.itemId,
      pack_size: listing.packSize,
      pack_evidence: listing.packEvidence,
      verified: Number(listing.verified),
      observed: listing.observed,
      observed_at: listing.observedAt,
      policy: listing.policy,
      remaining: listing.remaining,
      paused: Number(listing.paused),
      ...(version >= 10 && { proposal_issue: listing.proposalIssue ?? null }),
      ...(version >= 13 && { order_proposal_pending: Number(!!listing.orderProposalPending) }),
      version: listing.version,
      sort_order: index,
    })),
  );
  if (version >= 11)
    syncTable(
      database,
      'sku_mappings',
      'listing_id',
      state.listings
        .filter((row) => row.skuMappingId)
        .map((row) => ({ listing_id: row.id, marketplace_listing_id: row.skuMappingId! })),
    );
  syncTable(
    database,
    'listing_pack_settings',
    'listing_id',
    state.listings
      .filter(
        (row) =>
          row.packSource !== undefined ||
          row.packageCount !== undefined ||
          row.packageObservedAt !== undefined ||
          row.packConfirmedAt !== undefined ||
          row.packageAvailable !== undefined ||
          row.syncPendingItemVersion != null ||
          row.orderSyncPending != null ||
          row.fallbackSyncQuantity !== undefined ||
          row.sourceScope != null ||
          row.tyreFloor !== undefined ||
          row.tyreAdvertise100 !== undefined,
      )
      .map((row) => ({
        listing_id: row.id,
        pack_source: row.packSource ?? null,
        package_count: row.packageCount ?? null,
        package_observed_at: row.packageObservedAt ?? null,
        package_available: Number(row.packageAvailable ?? false),
        pack_confirmed_at: row.packConfirmedAt ?? null,
        source_scope: row.sourceScope ?? null,
        tyre_floor: row.tyreFloor === undefined ? null : Number(row.tyreFloor),
        ...(version >= 21 && {
          tyre_advertise_100:
            row.tyreAdvertise100 === undefined ? null : Number(row.tyreAdvertise100),
        }),
        sync_pending_item_version: row.syncPendingItemVersion ?? null,
        order_sync_pending: row.orderSyncPending ?? null,
        ...(version >= 23 && { fallback_sync_quantity: row.fallbackSyncQuantity ?? null }),
      })),
  );
  syncTable(
    database,
    'proposals',
    'listing_id',
    state.proposals.map((proposal, index) => ({
      listing_id: proposal.listingId,
      quantity: proposal.quantity,
      calculated: proposal.calculated,
      edited: Number(proposal.edited),
      ...(version >= 17 && { resume_on_publish: Number(proposal.resumeOnPublish === true) }),
      item_version: proposal.itemVersion,
      listing_version: proposal.listingVersion,
      rule_version: proposal.ruleVersion,
      created_at: proposal.createdAt,
      stale: Number(proposal.stale),
      sort_order: index,
    })),
  );
  const activityPositions = activityOrder(
    database,
    state.activity.map((event) => event.id),
  );
  syncTable(
    database,
    'activity',
    'id',
    state.activity.map((event) => ({
      id: event.id,
      at: event.at,
      level: event.level,
      operation: event.operation,
      message: event.message,
      company_id: event.companyId ?? null,
      listing_id: event.listingId ?? null,
      sort_order: activityPositions.get(event.id)!,
    })),
  );
}
