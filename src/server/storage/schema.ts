import type { DatabaseSync } from 'node:sqlite';
import { addDocumentCreator, createDocumentTables } from './document-schema.js';

export const CURRENT_SCHEMA_VERSION = 32;

/** Each managed record has an explicit table. Array order is presentation state,
 * so sort_order is retained without making names or positions into identities. */
export function createSchema(
  database: DatabaseSync,
  version:
    | 6
    | 7
    | 8
    | 9
    | 10
    | 11
    | 12
    | 13
    | 14
    | 15
    | 16
    | 17
    | 18
    | 19
    | 20
    | 21
    | 22
    | 23
    | 24
    | 25
    | 26
    | 27
    | 28
    | 29
    | 30
    | 31
    | 32 = CURRENT_SCHEMA_VERSION,
): void {
  database.exec(`
    CREATE TABLE app_metadata (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      mode TEXT NOT NULL CHECK (mode IN ('live', 'demo'))
    );
    CREATE TABLE settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      tally_url TEXT NOT NULL,
      tally_seconds INTEGER NOT NULL CHECK (tally_seconds >= 5),
      marketplace_seconds INTEGER NOT NULL CHECK (marketplace_seconds >= 30),
      catalog_seconds INTEGER NOT NULL CHECK (catalog_seconds >= 60),
      backup_folder TEXT NOT NULL
    );
    CREATE TABLE connection_status (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      tally TEXT NOT NULL CHECK (tally IN ('not-checked', 'online', 'offline')),
      message TEXT NOT NULL,
      last_checked TEXT,
      next_poll TEXT
    );
    CREATE TABLE companies (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      automation INTEGER NOT NULL CHECK (automation IN (0, 1)),
      source TEXT NOT NULL CHECK (source IN ('tally', 'demo')),
      last_success TEXT,
      sort_order INTEGER NOT NULL CHECK (sort_order >= 0)
    );
    CREATE TABLE seller_accounts (
      id TEXT PRIMARY KEY NOT NULL,
      marketplace TEXT NOT NULL CHECK (marketplace = 'flipkart'),
      name TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('not-connected', 'demo')),
      sort_order INTEGER NOT NULL CHECK (sort_order >= 0)
    );
    CREATE TABLE stock_items (
      id TEXT PRIMARY KEY NOT NULL,
      company_id TEXT NOT NULL REFERENCES companies(id) DEFERRABLE INITIALLY DEFERRED,
      external_id TEXT NOT NULL,
      name TEXT NOT NULL,
      brand TEXT NOT NULL,
      unit TEXT NOT NULL,
      physical REAL,
      observed_at TEXT,
      version INTEGER NOT NULL CHECK (version >= 0),
      low_stock_threshold REAL NOT NULL CHECK (low_stock_threshold >= 0),
      sort_order INTEGER NOT NULL CHECK (sort_order >= 0),
      UNIQUE (company_id, external_id)
    );
    CREATE TABLE listings (
      id TEXT PRIMARY KEY NOT NULL,
      account_id TEXT NOT NULL REFERENCES seller_accounts(id) DEFERRABLE INITIALLY DEFERRED,
      sku TEXT NOT NULL,
      title TEXT NOT NULL,
      location TEXT NOT NULL,
      item_id TEXT REFERENCES stock_items(id) DEFERRABLE INITIALLY DEFERRED,
      pack_size INTEGER CHECK (pack_size > 0),
      pack_evidence TEXT NOT NULL,
      verified INTEGER NOT NULL CHECK (verified IN (0, 1)),
      observed INTEGER CHECK (observed >= 0),
      observed_at TEXT,
      policy TEXT NOT NULL CHECK (policy IN ('auto', 'limited', 'hold')),
      remaining INTEGER CHECK (remaining >= 0),
      paused INTEGER NOT NULL CHECK (paused IN (0, 1)),
      version INTEGER NOT NULL CHECK (version >= 0),
      sort_order INTEGER NOT NULL CHECK (sort_order >= 0),
      CHECK (policy != 'limited' OR remaining IS NOT NULL)
    );
    CREATE TABLE proposals (
      listing_id TEXT PRIMARY KEY NOT NULL REFERENCES listings(id) DEFERRABLE INITIALLY DEFERRED,
      quantity INTEGER NOT NULL CHECK (quantity >= 0),
      calculated INTEGER NOT NULL CHECK (calculated >= 0),
      edited INTEGER NOT NULL CHECK (edited IN (0, 1)),
      item_version INTEGER NOT NULL CHECK (item_version >= -1),
      listing_version INTEGER NOT NULL CHECK (listing_version >= 0),
      rule_version TEXT NOT NULL,
      created_at TEXT NOT NULL,
      stale INTEGER NOT NULL CHECK (stale IN (0, 1)),
      sort_order INTEGER NOT NULL CHECK (sort_order >= 0)
    );
    CREATE TABLE activity (
      id TEXT PRIMARY KEY NOT NULL,
      at TEXT NOT NULL,
      level TEXT NOT NULL CHECK (level IN ('info', 'warning', 'error')),
      operation TEXT NOT NULL,
      message TEXT NOT NULL,
      company_id TEXT,
      listing_id TEXT,
      sort_order INTEGER NOT NULL
    );
    CREATE INDEX stock_items_company ON stock_items(company_id);
    CREATE INDEX listings_item ON listings(item_id);
    CREATE INDEX listings_account ON listings(account_id);
    CREATE INDEX activity_company_time ON activity(company_id, at);
    CREATE INDEX activity_listing_time ON activity(listing_id, at);
  `);
  // Activity references deliberately outlive current managed records. They are
  // historical identifiers, so deleting a record must not delete its history.
  createMarketplaceSchema(database);
  createPackSchema(database);
  createBillingSchema(database, version >= 22);
  createStockCoverageSchema(database);
  if (version >= 7) upgradeOrderSyncSchema(database);
  if (version >= 8) addCompanyStockIssue(database);
  if (version >= 10) addProposalIssue(database);
  if (version >= 11) createSkuMappings(database);
  if (version >= 12) addItemKeepBack(database);
  if (version >= 13) addPendingOrderProposal(database);
  if (version >= 14) createBillingOrdersSchema(database);
  if (version >= 15) addKeepBackPreviousUnit(database);
  if (version >= 17) addProposalResumeOnPublish(database);
  if (version >= 18) createBillingCheckReceipts(database);
  if (version >= 19) createInventoryReservationHistory(database);
  if (version >= 20) addRefreshStatus(database);
  if (version >= 21) addTyreAdvertise100(database);
  if (version >= 23) createReservationInputs(database);
  if (version >= 24) createTrackedBillHistory(database);
  if (version >= 26) createStockSetupDetails(database);
  if (version >= 27) createQuotationTables(database);
  if (version >= 28) createDeletedQuotationNumbers(database);
  if (version >= 29) createDocumentTables(database);
  if (version >= 30) addQuotationCreator(database);
  if (version >= 31) addDocumentCreator(database);
  if (version >= 32) createReturnRegisters(database);
}

export function createReturnRegisters(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE flipkart_return_registers (
      account_id TEXT PRIMARY KEY REFERENCES marketplace_accounts(account_id),
      seller_id TEXT CHECK (seller_id <> ''),
      body TEXT NOT NULL CHECK (json_valid(body) AND json_type(body, '$.items') IS 'array')
    ) STRICT;
  `);
}

export function addQuotationCreator(database: DatabaseSync): void {
  database.exec(`
    ALTER TABLE quotations ADD COLUMN created_by TEXT;
    ALTER TABLE quotations ADD COLUMN creator_role TEXT CHECK (creator_role IN ('owner','viewer','local'));
  `);
}

export function createQuotationTables(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS quotation_profiles (
      company_id TEXT PRIMARY KEY, version INTEGER NOT NULL, profile TEXT NOT NULL CHECK(json_valid(profile))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS quotations (
      company_id TEXT NOT NULL, id TEXT NOT NULL, number INTEGER NOT NULL,
      date TEXT NOT NULL, version INTEGER NOT NULL, details TEXT NOT NULL CHECK(json_valid(details)),
      issued INTEGER NOT NULL DEFAULT 0 CHECK(issued IN (0,1)), pdf BLOB, preview_key TEXT,
      PRIMARY KEY(company_id,id), UNIQUE(company_id,number),
      CHECK(issued = 0 OR (pdf IS NOT NULL AND preview_key IS NOT NULL))
    ) STRICT;
  `);
}

export function createDeletedQuotationNumbers(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE deleted_quotation_numbers (
      company_id TEXT NOT NULL, id TEXT NOT NULL, number INTEGER NOT NULL,
      PRIMARY KEY(company_id,id), UNIQUE(company_id,number)
    ) STRICT;
    -- Reserve the number and original request ID in the same statement that removes the draft.
    CREATE TRIGGER reserve_deleted_quotation_number AFTER DELETE ON quotations BEGIN
      INSERT INTO deleted_quotation_numbers(company_id,id,number)
      VALUES (OLD.company_id,OLD.id,OLD.number);
    END;
  `);
}

export function createStockSetupDetails(database: DatabaseSync): void {
  database.exec(
    'ALTER TABLE stock_coverage ADD COLUMN setup_details TEXT CHECK (setup_details IS NULL OR json_valid(setup_details))',
  );
}

export function createTrackedBillHistory(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE tracked_bill_checks (
      company_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      signature TEXT NOT NULL,
      check_result TEXT NOT NULL CHECK (json_valid(check_result) AND
        json_type(check_result, '$.groups') IS 'array' AND
        julianday(json_extract(check_result, '$.to')) IS NOT NULL),
      PRIMARY KEY (company_id, account_id),
      FOREIGN KEY (company_id, account_id) REFERENCES billing_rules(company_id, account_id) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE tracked_bill_items (
      company_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      order_item_id TEXT NOT NULL,
      order_time INTEGER NOT NULL,
      category TEXT NOT NULL CHECK (category IN ('billed','unresolved','closed')),
      search_text TEXT NOT NULL,
      order_result TEXT NOT NULL CHECK (json_valid(order_result) AND
        json_extract(order_result, '$.orderItemId') IS order_item_id),
      bills TEXT NOT NULL CHECK (json_type(bills) IS 'array'),
      PRIMARY KEY (company_id, account_id, order_item_id),
      FOREIGN KEY (company_id, account_id) REFERENCES tracked_bill_checks(company_id, account_id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX tracked_bill_items_time ON tracked_bill_items(company_id, account_id, order_time DESC, order_item_id);
    CREATE INDEX tracked_bill_items_status ON tracked_bill_items(company_id, account_id, category, order_time DESC, order_item_id);
  `);
}

export function createReservationInputs(database: DatabaseSync): void {
  database.exec(`
    ALTER TABLE listing_pack_settings ADD COLUMN fallback_sync_quantity INTEGER
      CHECK (fallback_sync_quantity >= 0);
    CREATE TABLE reservation_inputs (
      company_id TEXT NOT NULL REFERENCES stock_coverage(company_id) ON DELETE CASCADE,
      item_id TEXT NOT NULL REFERENCES stock_items(id) ON DELETE CASCADE,
      account_id TEXT NOT NULL,
      checked_at TEXT NOT NULL CHECK (julianday(checked_at) IS NOT NULL),
      invalidated INTEGER NOT NULL DEFAULT 0 CHECK (invalidated IN (0, 1)),
      unit TEXT NOT NULL,
      units INTEGER NOT NULL CHECK (units >= 0),
      orders TEXT CHECK (orders IS NULL OR (json_valid(orders) AND json_type(orders) = 'object')),
      PRIMARY KEY (company_id, item_id, account_id),
      FOREIGN KEY (company_id, account_id) REFERENCES billing_rules(company_id, account_id) ON DELETE CASCADE
    ) STRICT;
    CREATE TRIGGER clear_reservation_inputs_on_scope_change
      AFTER UPDATE OF reservation_generation ON stock_coverage
      WHEN OLD.reservation_generation <> NEW.reservation_generation BEGIN
        DELETE FROM reservation_inputs WHERE company_id = NEW.company_id;
      END;
    -- Before schema 23 a saved item observation required a successful check of all
    -- participating sellers. Only sellers with a positive reservation appeared in bySeller.
    INSERT INTO reservation_inputs(company_id, item_id, account_id, checked_at, unit, units)
    SELECT h.company_id, h.item_id, r.account_id, h.verified_at, i.unit,
      COALESCE((SELECT json_extract(s.value, '$.units')
        FROM json_each(h.observation, '$.bySeller') s
        WHERE json_extract(s.value, '$.accountId') = r.account_id), 0)
    FROM inventory_reservation_items h JOIN billing_rules r ON r.company_id = h.company_id
      JOIN stock_items i ON i.id = h.item_id AND i.company_id = h.company_id
    WHERE h.observation IS NOT NULL AND json_extract(h.observation, '$.unit') = i.unit;
  `);
}

export function addTyreAdvertise100(database: DatabaseSync): void {
  database.exec(`
    ALTER TABLE listing_pack_settings ADD COLUMN tyre_advertise_100 INTEGER
      CHECK (tyre_advertise_100 IN (0, 1));
  `);
}

export function addRefreshStatus(database: DatabaseSync): void {
  database.exec(`
    ALTER TABLE marketplace_accounts ADD COLUMN last_refresh_failed INTEGER NOT NULL
      DEFAULT 0 CHECK (last_refresh_failed IN (0, 1));
    ALTER TABLE marketplace_accounts ADD COLUMN connection_checked_at TEXT
      CHECK (connection_checked_at IS NULL OR julianday(connection_checked_at) IS NOT NULL);
    ALTER TABLE marketplace_accounts ADD COLUMN connection_check_failed INTEGER NOT NULL
      DEFAULT 0 CHECK (connection_check_failed IN (0, 1));
    CREATE TABLE billing_preview_receipts (
      company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      account_id TEXT NOT NULL REFERENCES seller_accounts(id) ON DELETE CASCADE,
      period TEXT NOT NULL CHECK (period IN ('1', '7', '30', 'tracking')),
      signature TEXT NOT NULL,
      completed_at TEXT NOT NULL CHECK (completed_at GLOB '????-??-??T??:??:??.???Z' AND julianday(completed_at) IS NOT NULL),
      PRIMARY KEY (company_id, account_id, period)
    ) STRICT;
    ALTER TABLE inventory_reservation_checks ADD COLUMN last_successful_at TEXT
      CHECK (last_successful_at IS NULL OR julianday(last_successful_at) IS NOT NULL);
    ALTER TABLE inventory_reservation_checks ADD COLUMN latest_failed INTEGER
      CHECK (latest_failed IN (0, 1));
    UPDATE inventory_reservation_checks SET latest_failed = 1 WHERE issue IS NOT NULL;
  `);
}

export function createInventoryReservationHistory(database: DatabaseSync): void {
  database.exec(`
    ALTER TABLE stock_coverage ADD COLUMN reservation_generation INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE inventory_reservation_checks (
      company_id TEXT PRIMARY KEY REFERENCES stock_coverage(company_id) ON DELETE CASCADE,
      attempted_at TEXT NOT NULL CHECK (julianday(attempted_at) IS NOT NULL),
      issue TEXT
    ) STRICT;
    CREATE TABLE inventory_reservation_items (
      company_id TEXT NOT NULL REFERENCES stock_coverage(company_id) ON DELETE CASCADE,
      item_id TEXT NOT NULL REFERENCES stock_items(id) ON DELETE CASCADE,
      attempted_at TEXT NOT NULL CHECK (julianday(attempted_at) IS NOT NULL),
      issue TEXT,
      verified_at TEXT CHECK (julianday(verified_at) IS NOT NULL OR verified_at IS NULL),
      observation TEXT CHECK (observation IS NULL OR
        (json_valid(observation) AND json_extract(observation, '$.checkedAt') IS verified_at)),
      CHECK ((verified_at IS NULL) = (observation IS NULL)),
      PRIMARY KEY (company_id, item_id)
    ) STRICT;
    CREATE TRIGGER clear_reservations_on_scope_change
      AFTER UPDATE OF reservation_generation ON stock_coverage
      WHEN OLD.reservation_generation <> NEW.reservation_generation BEGIN
        DELETE FROM inventory_reservation_checks WHERE company_id = NEW.company_id;
        DELETE FROM inventory_reservation_items WHERE company_id = NEW.company_id;
      END;
    CREATE TRIGGER change_reservation_scope_on_tally_address
      AFTER UPDATE OF tally_url ON settings WHEN OLD.tally_url <> NEW.tally_url BEGIN
        UPDATE stock_coverage SET reservation_generation = reservation_generation + 1
          WHERE company_id IN (SELECT id FROM companies WHERE source = 'tally');
      END;
    CREATE TRIGGER change_reservation_scope_on_seller
      AFTER UPDATE OF seller_id ON marketplace_accounts WHEN OLD.seller_id IS NOT NEW.seller_id BEGIN
        UPDATE stock_coverage SET reservation_generation = reservation_generation + 1
          WHERE company_id IN (SELECT company_id FROM billing_rules WHERE account_id = NEW.account_id);
      END;
    CREATE TRIGGER change_reservation_scope_on_seller_removal
      AFTER DELETE ON marketplace_accounts BEGIN
        UPDATE stock_coverage SET reservation_generation = reservation_generation + 1
          WHERE company_id IN (SELECT company_id FROM billing_rules WHERE account_id = OLD.account_id);
      END;
    CREATE TRIGGER change_reservation_scope_on_participating_seller
      AFTER INSERT ON billing_rules BEGIN
        UPDATE stock_coverage SET reservation_generation = reservation_generation + 1
          WHERE company_id = NEW.company_id;
      END;
    CREATE TRIGGER change_reservation_scope_on_billing_rule
      AFTER UPDATE OF ledger_id, field, reference ON billing_rules
      WHEN OLD.ledger_id <> NEW.ledger_id OR OLD.field <> NEW.field OR OLD.reference <> NEW.reference BEGIN
        UPDATE stock_coverage SET reservation_generation = reservation_generation + 1
          WHERE company_id = NEW.company_id;
      END;
    CREATE TRIGGER change_reservation_scope_on_removed_rule
      AFTER DELETE ON billing_rules BEGIN
        UPDATE stock_coverage SET reservation_generation = reservation_generation + 1
          WHERE company_id = OLD.company_id;
      END;
  `);
  createReservationBaselineTrigger(database);
}

export function createReservationBaselineTrigger(database: DatabaseSync): void {
  database.exec(`
    CREATE TRIGGER change_reservation_scope_on_baseline
      AFTER UPDATE OF from_at, signature ON stock_coverage
      WHEN OLD.from_at <> NEW.from_at OR OLD.signature <> NEW.signature BEGIN
        UPDATE stock_coverage SET reservation_generation = reservation_generation + 1
          WHERE company_id = NEW.company_id;
      END;
  `);
}

export function createBillingCheckReceipts(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE billing_check_receipts (
      company_id TEXT NOT NULL, account_id TEXT NOT NULL, signature TEXT NOT NULL,
      completed_at TEXT NOT NULL CHECK (completed_at GLOB '????-??-??T??:??:??.???Z' AND julianday(completed_at) IS NOT NULL),
      PRIMARY KEY (company_id, account_id),
      FOREIGN KEY (company_id, account_id) REFERENCES billing_rules(company_id, account_id) ON DELETE CASCADE
    ) STRICT
  `);
}

export function addProposalResumeOnPublish(database: DatabaseSync): void {
  database.exec(`
    ALTER TABLE proposals ADD COLUMN resume_on_publish INTEGER NOT NULL DEFAULT 0
      CHECK (resume_on_publish = 0 OR (resume_on_publish = 1 AND edited = 0 AND quantity = calculated))
  `);
}

export function addKeepBackPreviousUnit(database: DatabaseSync): void {
  database.exec('ALTER TABLE stock_items ADD COLUMN keep_back_previous_unit TEXT');
}

export function createBillingOrdersSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE billing_tracking_dates (
      company_id TEXT PRIMARY KEY NOT NULL REFERENCES companies(id) DEFERRABLE INITIALLY DEFERRED,
      from_at TEXT NOT NULL CHECK (from_at GLOB '????-??-??T18:30:00.000Z' AND julianday(from_at) IS NOT NULL)
    ) STRICT;
    CREATE TABLE billing_orders (
      company_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      fulfilment TEXT NOT NULL CHECK (fulfilment IN ('standard','selfShip','express','smart','fbf')),
      order_item_id TEXT NOT NULL CHECK (length(trim(order_item_id)) > 0),
      evidence TEXT NOT NULL CHECK (json_valid(evidence) AND json_extract(evidence, '$.orderItemId') IS order_item_id),
      PRIMARY KEY (company_id, account_id, fulfilment, order_item_id),
      FOREIGN KEY (company_id, account_id) REFERENCES billing_rules(company_id, account_id) DEFERRABLE INITIALLY DEFERRED
    ) STRICT;
    CREATE INDEX billing_orders_period ON billing_orders(company_id, account_id, julianday(json_extract(evidence, '$.orderDate')));
  `);
}

export function addPendingOrderProposal(database: DatabaseSync): void {
  database.exec(
    'ALTER TABLE listings ADD COLUMN order_proposal_pending INTEGER NOT NULL DEFAULT 0 CHECK (order_proposal_pending IN (0, 1))',
  );
}

export function addItemKeepBack(database: DatabaseSync): void {
  database.exec(
    'ALTER TABLE stock_items ADD COLUMN keep_back_units REAL NOT NULL DEFAULT 0 CHECK (keep_back_units BETWEEN 0 AND 9007199254740991)',
  );
}

export function createSkuMappings(database: DatabaseSync): void {
  database.exec(
    'CREATE TABLE IF NOT EXISTS sku_mappings (listing_id TEXT PRIMARY KEY NOT NULL REFERENCES listings(id) ON DELETE CASCADE, marketplace_listing_id TEXT NOT NULL)',
  );
}

export function addProposalIssue(database: DatabaseSync): void {
  database.exec('ALTER TABLE listings ADD COLUMN proposal_issue TEXT');
}

export function addCompanyStockIssue(database: DatabaseSync): void {
  database.exec(`
    ALTER TABLE companies ADD COLUMN stock_issue TEXT
      CHECK (stock_issue IN ('read-failed', 'unloaded', 'not-checked'));
  `);
}

/** Old uncertain writes have no recorded request finality and must stay that way. */
export function upgradeOrderSyncSchema(database: DatabaseSync): void {
  database.exec(`
    ALTER TABLE listing_pack_settings ADD COLUMN order_sync_pending TEXT
      CHECK (order_sync_pending IS NULL OR length(trim(order_sync_pending)) > 0);
    DROP INDEX marketplace_changes_destination;
    ALTER TABLE marketplace_changes RENAME TO marketplace_changes_before_recovery;
  `);
  createChangeTable(database, true);
  database.exec(`
    INSERT INTO marketplace_changes (id, account_id, listing_id, sku, state, edit, message, created_at, updated_at, sort_order)
      SELECT id, account_id, listing_id, sku, state, edit, message, created_at, updated_at, sort_order
      FROM marketplace_changes_before_recovery;
    DROP TABLE marketplace_changes_before_recovery;
  `);
}

export function createStockCoverageSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE stock_coverage (
      company_id TEXT PRIMARY KEY NOT NULL REFERENCES companies(id) DEFERRABLE INITIALLY DEFERRED,
      from_at TEXT NOT NULL CHECK (from_at GLOB '????-??-??T18:30:00.000Z' AND julianday(from_at) IS NOT NULL),
      signature TEXT NOT NULL CHECK (length(trim(signature)) > 0),
      checked_through TEXT CHECK (checked_through IS NULL OR
        (julianday(checked_through) IS NOT NULL AND julianday(checked_through) >= julianday(from_at)))
    ) STRICT;
    CREATE TABLE stock_coverage_orders (
      company_id TEXT NOT NULL REFERENCES stock_coverage(company_id),
      account_id TEXT NOT NULL CHECK (length(trim(account_id)) > 0),
      order_item_id TEXT NOT NULL CHECK (length(trim(order_item_id)) > 0),
      evidence TEXT NOT NULL CHECK (json_valid(evidence) AND json_extract(evidence, '$.orderItemId') IS order_item_id),
      PRIMARY KEY(company_id, account_id, order_item_id)
    ) STRICT;
  `);
}

export function createBillingSchema(database: DatabaseSync, shipmentLinks = false): void {
  database.exec(`
    CREATE TABLE billing_rules (
      company_id TEXT NOT NULL REFERENCES companies(id) DEFERRABLE INITIALLY DEFERRED,
      account_id TEXT NOT NULL REFERENCES seller_accounts(id) DEFERRABLE INITIALLY DEFERRED,
      ledger_id TEXT NOT NULL CHECK (length(trim(ledger_id)) > 0),
      ledger_name TEXT NOT NULL CHECK (length(trim(ledger_name)) > 0),
      field TEXT NOT NULL CHECK (field IN ('reference','number','narration','manual')),
      reference TEXT NOT NULL CHECK (reference IN ('orderId','orderItemId','invoiceNumber')),
      PRIMARY KEY(company_id, account_id)
    ) STRICT;
  `);
  createBillingLinks(database, shipmentLinks);
}

function createBillingLinks(database: DatabaseSync, shipmentLinks: boolean): void {
  database.exec(`
    CREATE TABLE billing_links (
      company_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      order_item_id TEXT NOT NULL CHECK (length(trim(order_item_id)) > 0),
      bill_id TEXT NOT NULL CHECK (length(trim(bill_id)) > 0),
      item_id TEXT NOT NULL CHECK (length(trim(item_id)) > 0),
      ledger_id TEXT NOT NULL CHECK (length(trim(ledger_id)) > 0),
      fingerprint TEXT NOT NULL CHECK (length(trim(fingerprint)) > 0),
      ${shipmentLinks ? "shipment_id TEXT NOT NULL DEFAULT '' CHECK (shipment_id = '' OR length(trim(shipment_id)) > 0)," : ''}
      PRIMARY KEY(account_id, order_item_id${shipmentLinks ? ', shipment_id' : ''}),
      UNIQUE(company_id, bill_id, item_id),
      FOREIGN KEY(company_id, account_id) REFERENCES billing_rules(company_id, account_id) DEFERRABLE INITIALLY DEFERRED
    ) STRICT;
  `);
}

/** An empty shipment ID identifies a voucher for the entire order item. */
export function upgradeBillingLinks(database: DatabaseSync): void {
  database.exec('ALTER TABLE billing_links RENAME TO previous_billing_links');
  createBillingLinks(database, true);
  database.exec(`
    INSERT INTO billing_links (company_id, account_id, order_item_id, bill_id, item_id, ledger_id, fingerprint)
    SELECT company_id, account_id, order_item_id, bill_id, item_id, ledger_id, fingerprint FROM previous_billing_links;
    DROP TABLE previous_billing_links;
  `);
}

/** Each row belongs to a specific account, seller SKU and inventory location
 * through its listing id. Missing rows preserve legacy mappings without
 * implying that a seller selected a source location or an advertising rule. */
export function createPackSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE listing_pack_settings (
      listing_id TEXT PRIMARY KEY REFERENCES listings(id) DEFERRABLE INITIALLY DEFERRED,
      pack_source TEXT CHECK (pack_source IN ('packages','manual')),
      package_count INTEGER CHECK (package_count > 0),
      package_observed_at TEXT,
      package_available INTEGER CHECK (package_available IN (0,1)),
      pack_confirmed_at TEXT,
      source_scope TEXT CHECK (source_scope = 'company'),
      tyre_floor INTEGER CHECK (tyre_floor IN (0,1)),
      sync_pending_item_version INTEGER CHECK (sync_pending_item_version >= 0)
    );
  `);
}

/** Explicit membership keeps the legacy disconnected account placeholder out of
 * Marketplaces until the seller adds it or adopts saved credentials. */
export function createMarketplaceSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE marketplace_accounts (
      account_id TEXT PRIMARY KEY NOT NULL REFERENCES seller_accounts(id) DEFERRABLE INITIALLY DEFERRED,
      name TEXT NOT NULL,
      seller_id TEXT UNIQUE,
      last_refreshed_at TEXT,
      sort_order INTEGER NOT NULL CHECK (sort_order >= 0)
    );
    CREATE TABLE marketplace_listings (
      account_id TEXT NOT NULL REFERENCES marketplace_accounts(account_id) DEFERRABLE INITIALLY DEFERRED,
      id TEXT NOT NULL,
      seller_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      sku TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version >= 0),
      observed_at TEXT,
      metadata TEXT NOT NULL CHECK (json_valid(metadata)),
      sort_order INTEGER NOT NULL CHECK (sort_order >= 0),
      PRIMARY KEY (account_id, id),
      UNIQUE (account_id, sku)
    );
  `);
  createChangeTable(database, false);
}

function createChangeTable(database: DatabaseSync, recovery: boolean): void {
  database.exec(`
    CREATE TABLE marketplace_changes (
      id TEXT PRIMARY KEY NOT NULL,
      account_id TEXT NOT NULL REFERENCES marketplace_accounts(account_id) DEFERRABLE INITIALLY DEFERRED,
      listing_id TEXT NOT NULL,
      sku TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'sending', 'checking', 'confirmed', 'failed', 'uncertain'${recovery ? ", 'reconciled'" : ''})),
      edit TEXT NOT NULL CHECK (json_valid(edit)),
      ${
        recovery
          ? `stock_request_finality TEXT CHECK (stock_request_finality IS NULL OR
        (json_extract(edit, '$.kind') = 'stock' AND
        ((stock_request_finality = 'not-sent' AND state IN ('pending','uncertain','failed','reconciled')) OR
         (stock_request_finality = 'completed' AND state IN ('checking','uncertain','confirmed','reconciled')))))
         CHECK (state <> 'reconciled' OR stock_request_finality IS NOT NULL),`
          : ''
      }
      message TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      sort_order INTEGER NOT NULL CHECK (sort_order >= 0)
    );
    CREATE INDEX marketplace_changes_destination ON marketplace_changes(account_id, listing_id, state);
  `);
  // Changes retain their destination even when a later refresh no longer sees
  // the listing. Missing catalog observations must not erase publication history.
}

export function schemaVersion(database: DatabaseSync): number {
  const row = database.prepare('PRAGMA user_version').get();
  return Number(row?.user_version);
}
