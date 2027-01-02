import { websitePools } from './website-reservations.js';
import { channels, readOdooChannel, writeOdooChannel } from './storage/odoo-channel.js';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import {
  billingOnlyMapping,
  type ReservationInputs,
  type Snapshot,
  type VerifiedItemReservations,
} from '../shared/contracts.js';
import type {
  BillingFulfilment,
  BillingPreviewPeriod,
  TrackedBillHistory,
  TrackedBillQuery,
} from '../shared/billing-contracts.js';
import type { FlipkartBillingOrder } from '../adapters/flipkart-billing.js';
import type { MarketplaceChange } from '../shared/marketplace-contracts.js';
import {
  isVerifiedCancellation,
  isVerifiedSale,
  type StockCoverageOrder,
  type StockSyncCoverage,
} from '../shared/stock-coverage.js';
import { backupDatabase } from './storage/backup.js';
import { readBilling, writeBilling, type BillingData } from './storage/billing-records.js';
import { readBillingOrders, saveBillingOrderObservations } from './storage/billing-orders.js';
import {
  readTrackedBillCheck,
  readTrackedBillPage,
  saveTrackedBillHistory,
  type CheckPreviousBills,
} from './storage/tracked-bill-history.js';
import { prepareDatabase } from './storage/migrations.js';
import {
  readMarketplace,
  readMarketplaceAttempt,
  readMarketplaceCatalogue,
  readMarketplaceForListing,
  writeMarketplace,
  writeMarketplaceStatus,
  type MarketplaceData,
} from './storage/marketplace-records.js';
import { prependActivity, readSnapshot, readStock, writeSnapshot } from './storage/records.js';
import {
  readInventoryReservationScope,
  readInventoryReservations,
  readReservationInputs,
  writeReservationInputs,
  writeInventoryReservationCheck,
  retainUnchangedReservationItems,
  captureReservationHistory,
  type InventoryReservationScope,
  type InventoryReservationSaveOptions,
} from './storage/inventory-reservations.js';
export type { InventoryReservationScope } from './storage/inventory-reservations.js';
import { CURRENT_SCHEMA_VERSION } from './storage/schema.js';
import { validatePollingIntervals } from './storage/validation.js';
import {
  checkedOrder,
  readStockCoverage,
  readStockSetupDetails,
  writeStockCoverage,
} from './storage/stock-coverage.js';
import { recordActivity } from './activity.js';
import { InputError } from './validation.js';
import { conflictStockItems, mappedSaleItem, stockConfiguration } from './stock-configuration.js';
import { describeStockSetup, type StockSetupDetails } from './stock-setup-review.js';
import { carrySellerReceipts } from './storage/seller-receipts.js';
import { affectedStockItems, bindHistoricalStockOrders } from './stock-availability.js';
import { invalidateReservationDrafts } from './proposals.js';
import { installDemoWorkspace } from './demo-workspace.js';
import { Quotations } from './quotations.js';
import { Documents } from './documents.js';
import { ReturnRegisters } from './storage/return-register.js';

/** SQLite owns records and transactions; callers receive a detached read model. */
export class Store {
  cutoverManifest(): import('../hosted/cutover.js').CutoverManifest | null {
    if (
      !this.database
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='hosted_cutover'")
        .get()
    )
      return null;
    const row = this.database.prepare('SELECT manifest FROM hosted_cutover WHERE id=1').get();
    return row ? JSON.parse(String(row.manifest)) : null;
  }
  finishCutover(id: string, ready: Set<string>) {
    this.update((state) => {
      const plan = this.cutoverManifest();
      if (plan?.id !== id) throw new Error('Migration already completed or replaced.');
      const companies = new Set<string>();
      const items = new Map(state.items.map((i) => [i.id, i]));
      for (const listing of state.listings) {
        if (!ready.has(listing.id) || !plan.active.includes(listing.id)) continue;
        const item = items.get(listing.itemId ?? '');
        if (!item || !plan.companies.includes(item.companyId))
          throw new Error('Migration mapping changed.');
        listing.paused = false;
        listing.version++;
        listing.syncPendingItemVersion = item.version;
        companies.add(item.companyId);
      }
      for (const company of state.companies) company.automation = companies.has(company.id);
      this.database.exec('DELETE FROM hosted_cutover WHERE id=1');
    });
  }
  readonly schemaVersion = CURRENT_SCHEMA_VERSION;
  readonly migrationBackupPath: string | null;
  private readonly database: DatabaseSync;
  readonly quotations: Quotations;

  readOdoo(): string | undefined {
    return readOdooChannel(this.database);
  }

  readonly preferenceScope: string;
  private summaries?: Snapshot['shops'];
  shopSummaries() {
    return (this.summaries ??= channels(this.readOdoo()).map(
      ({
        host,
        companyId,
        problem,
        enabled,
        syncQuantity,
        links,
        products,
        connectionCheckedAt,
        connectionCheckFailed,
        catalogueCheckedAt,
        catalogueFailed,
        lastOrdersAt,
        ordersProblem,
        checked,
      }) => {
        const ids = new Set(links.map((l) => l.product.id));
        return {
          connectionCheckedAt,
          connectionCheckFailed,
          catalogueCheckedAt,
          catalogueFailed,
          lastOrdersAt,
          ordersCheckedThrough: checked,
          enabled,
          syncQuantity,
          mapped: products.filter((p) => ids.has(p.id)).length,
          total: products.length,
          host,
          companyId,
          problem: problem ?? ordersProblem,
        };
      },
    ));
  }
  private pools?: ReturnType<typeof websitePools>;
  websitePools() {
    return (this.pools ??= websitePools(JSON.parse(this.readOdoo() ?? 'null')));
  }

  saveOdoo(body: string) {
    const previous = this.websitePools();
    const next = websitePools(JSON.parse(body));
    const changed = new Set(
      [...next]
        .filter(
          ([id, pool]) =>
            !pool.invalid &&
            // Record changes during a peer outage too. Publication still requires fresh evidence.
            (pool.units !== (previous.get(id)?.units ?? 0) || previous.get(id)?.invalid),
        )
        .map(([id]) => id),
    );
    let wake: string | undefined;
    if (!changed.size) writeOdooChannel(this.database, body);
    else
      this.update((state) => {
        // Commit the order snapshot and queued work together, including on restart.
        writeOdooChannel(this.database, body);
        invalidateReservationDrafts(state, changed);
        const token = randomUUID();
        const items = new Map(state.items.map((i) => [i.id, i]));
        for (const listing of state.listings) {
          const id = listing.itemId;
          if (
            !id ||
            !changed.has(id) ||
            !listing.verified ||
            listing.paused ||
            billingOnlyMapping(listing)
          )
            continue;
          const pool = next.get(id)!;
          const item = items.get(id);
          if (
            item?.companyId !== pool.companyId ||
            !state.companies.some((c) => c.id === pool.companyId && c.automation)
          )
            continue;
          // New commitments use the sale queue, which can only reduce stock.
          // A release needs a full check so eligible listings can recover.
          if (pool.units < (previous.get(id)?.units ?? 0))
            listing.syncPendingItemVersion = item.version;
          listing.orderSyncPending = token;
          wake = pool.companyId;
        }
      });
    this.summaries = undefined;
    this.pools = next;
    return wake;
  }
  readonly documents: Documents;
  readonly returns: ReturnRegisters;

  constructor(
    readonly file: string,
    readonly mode: Snapshot['mode'],
  ) {
    this.preferenceScope = createHash('sha256').update(file).digest('hex');
    mkdirSync(dirname(file), { recursive: true });
    this.database = new DatabaseSync(file);
    this.quotations = new Quotations(this.database);
    this.returns = new ReturnRegisters(this.database);
    try {
      this.database.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
      this.migrationBackupPath = prepareDatabase(this.database, file, mode);
      this.database.exec('PRAGMA journal_mode = WAL;');
      this.documents = new Documents(this.database);
      this.documents.discardIncomplete();
      this.update((state) => {
        state.connection.nextPoll = null;
        if (mode === 'live') {
          state.connection.tally = 'not-checked';
          state.connection.message = 'Fresh Tally verification required after startup.';
          for (const company of state.companies) company.stockIssue ??= 'not-checked';
        }
      });
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  installDemoWorkspace(): void {
    installDemoWorkspace(this.database);
  }

  read(): Snapshot {
    return this.readTransaction(readSnapshot);
  }

  readPollingIntervals() {
    const row = this.database
      .prepare(
        `SELECT tally_seconds AS tallySeconds, marketplace_seconds AS marketplaceSeconds,
                catalog_seconds AS catalogSeconds FROM settings WHERE id = 1`,
      )
      .get();
    return validatePollingIntervals(row);
  }

  /** Company-wide reservation checks can also need items with no mapping. */
  readStockWithoutActivity() {
    return this.readTransaction((database) => readStock(database, 'all-items'));
  }

  readMappedStock() {
    return this.readTransaction((database) => readStock(database, 'mapped'));
  }

  private readTransaction<T>(read: (database: DatabaseSync) => T): T {
    this.database.exec('BEGIN');
    try {
      const state = read(this.database);
      this.database.exec('COMMIT');
      return state;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  update<T>(change: (state: Snapshot) => T): T {
    // Lock before reading so another Store cannot overwrite a newer commit
    // using an old in-memory snapshot.
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const state = readSnapshot(this.database);
      const result = change(state);
      if (state.mode !== this.mode)
        throw new Error('The workspace mode cannot be changed after creation.');
      writeSnapshot(this.database, state);
      this.database.exec('COMMIT');
      return result;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  readMarketplace(): MarketplaceData {
    return this.readTransaction(readMarketplace);
  }

  readMarketplaceCatalogue() {
    return this.readTransaction(readMarketplaceCatalogue);
  }

  readMarketplaceForListing(accountId: string, listingId: string) {
    return this.readTransaction((database) =>
      readMarketplaceForListing(database, accountId, listingId),
    );
  }

  recordConnectionCheck(accountId: string, checkedAt: string, failed: boolean): void {
    this.database
      .prepare(
        'UPDATE marketplace_accounts SET connection_checked_at = ?, connection_check_failed = ? WHERE account_id = ?',
      )
      .run(checkedAt, failed ? 1 : 0, accountId);
  }

  /** Only the attempt's status and new history entries can change here.
   * Restoring rejected stock work still requires the full Inventory transaction. */
  updateMarketplaceStatus(
    id: string,
    update: (attempt: MarketplaceChange, state: Pick<Snapshot, 'accounts' | 'activity'>) => boolean,
  ): MarketplaceChange {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const { attempt, seller, mode } = readMarketplaceAttempt(this.database, id);
      if (mode !== this.mode)
        throw new Error('The workspace mode cannot be changed after creation.');
      const state: Pick<Snapshot, 'accounts' | 'activity'> = { accounts: [seller], activity: [] };
      if (update(attempt, state)) {
        if (attempt.id !== id) throw new Error('The marketplace request ID cannot be changed.');
        writeMarketplaceStatus(this.database, attempt);
        for (const event of state.activity.reverse()) prependActivity(this.database, event);
      }
      this.database.exec('COMMIT');
      return attempt;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  /** Persist the outbound intention and any Inventory pause in one commit. */
  updateMarketplace<T>(
    change: (market: MarketplaceData, state: Snapshot) => T,
    afterWrite?: () => void,
  ): T {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const state = readSnapshot(this.database);
      const market = readMarketplace(this.database);
      const result = change(market, state);
      if (state.mode !== this.mode)
        throw new Error('The workspace mode cannot be changed after creation.');
      writeSnapshot(this.database, state);
      writeMarketplace(this.database, market);
      afterWrite?.();
      this.database.exec('COMMIT');
      return result;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  /** The authenticated importer rejects a changed seller and requires overlapping
   * listing identities when Flipkart first supplies the provider's seller ID. */
  importCatalogue(
    accountId: string,
    sellerId: string | null,
    change: (market: MarketplaceData, state: Snapshot) => void,
  ): void {
    const restore: Array<() => void> = [];
    this.updateMarketplace(
      (market, state) => {
        const account = market.accounts.find((row) => row.id === accountId);
        if (
          !account ||
          account.sellerId !== null ||
          !sellerId ||
          !market.listings.some((row) => row.accountId === accountId)
        )
          return change(market, state);

        const billing = readBilling(this.database);
        const identified = {
          ...market,
          accounts: market.accounts.map((row) =>
            row.id === accountId ? { ...row, sellerId } : row,
          ),
          listings: market.listings.map((row) =>
            row.accountId === accountId ? { ...row, sellerId } : row,
          ),
        };
        const rules = billing.rules.filter((entry) => entry.accountId === accountId);
        const baselines = new Map<
          string,
          Pick<ReturnType<typeof stockConfiguration>, 'signature' | 'mappingObservations'>
        >();
        for (const rule of rules) {
          const scope = readInventoryReservationScope(this.database, rule.companyId);
          if (!scope) continue;
          const before = stockConfiguration(state, market, billing, rule.companyId);
          if (scope.signature === before.signature) {
            const expected = stockConfiguration(state, identified, billing, rule.companyId);
            baselines.set(rule.companyId, expected);
          }
        }
        change(market, state);
        if (account.sellerId === sellerId) this.returns.identifySeller(accountId, sellerId);
        for (const { companyId } of rules) {
          const current = stockConfiguration(state, market, billing, companyId);
          carrySellerReceipts(this.database, current, accountId);
          const expected = baselines.get(companyId);
          if (current.signature !== expected?.signature) continue;
          const changedItems = new Set<string>();
          for (const listing of current.bindings)
            if (
              listing.itemId &&
              current.items.get(listing.itemId)?.companyId === companyId &&
              current.mappingObservations.get(listing.id) !==
                expected.mappingObservations.get(listing.id)
            )
              changedItems.add(listing.itemId);
          restore.push(
            captureReservationHistory(
              this.database,
              companyId,
              changedItems.size ? changedItems : undefined,
            ),
          );
          this.database
            .prepare(
              'UPDATE stock_coverage SET signature = ?, setup_details = ? WHERE company_id = ?',
            )
            .run(current.signature, JSON.stringify(describeStockSetup(current)), companyId);
        }
      },
      () => {
        for (const restoreCompany of restore) restoreCompany();
      },
    );
  }

  backup(target: string): void {
    backupDatabase(this.database, target);
  }

  /** Extend an already confirmed company's evidence only for a first mapping.
   * The mapping, original baseline, retained orders and pending sibling checks
   * commit together. Existing conversions and stale baselines require review. */
  updateMapping(
    listingId: unknown,
    change: (
      market: MarketplaceData,
      state: Snapshot,
      baselines: { coverage: StockSyncCoverage; current: boolean }[],
    ) => void,
  ): void {
    this.updateMarketplace((market, state) => {
      const listing = state.listings.find((row) => row.id === listingId);
      if (!listing || (listing.itemId && listing.location && !billingOnlyMapping(listing)))
        return change(market, state, []);
      const previous = { ...listing };
      const wasBillingOnly = billingOnlyMapping(previous);
      const billing = readBilling(this.database);
      const baselines: { coverage: StockSyncCoverage; current: boolean }[] = [];
      for (const rule of billing.rules.filter((r) => r.accountId === listing.accountId)) {
        const coverage = readStockCoverage(this.database, rule.companyId);
        if (coverage)
          baselines.push({
            coverage,
            current:
              coverage.signature ===
              stockConfiguration(state, market, billing, rule.companyId).signature,
          });
      }
      change(market, state, baselines);
      if (!listing.itemId || billingOnlyMapping(listing)) return;
      if (wasBillingOnly) {
        if (
          !listing.verified ||
          listing.sourceScope !== 'company' ||
          previous.itemId !== listing.itemId ||
          previous.location !== listing.location ||
          previous.skuMappingId !== listing.skuMappingId
        )
          return;
      } else if (
        previous.itemId &&
        (previous.itemId !== listing.itemId ||
          previous.packSize !== listing.packSize ||
          previous.packSource !== listing.packSource ||
          previous.sourceScope !== listing.sourceScope)
      )
        return;
      for (const { coverage, current } of baselines) {
        const ctx = stockConfiguration(state, market, billing, coverage.companyId);
        if (
          ctx.items.get(listing.itemId)?.companyId !== coverage.companyId ||
          coverage.signature === ctx.signature
        )
          continue;
        let archivedOrderIds: Set<string> | undefined;
        if (current && listing.location && listing.verified) {
          const history = readBillingOrders(
            this.database,
            coverage.companyId,
            listing.accountId,
            coverage.from,
            new Date().toISOString(),
          );
          archivedOrderIds = bindHistoricalStockOrders(coverage, ctx, listing.accountId, history, [
            listing,
          ]);
        }
        const orders = coverage.orders.filter(
          ({ accountId, order }) =>
            accountId === listing.accountId &&
            (archivedOrderIds?.has(order.orderItemId) ||
              (order.sku === listing.sku &&
                order.locationId === listing.location &&
                mappedSaleItem(ctx, accountId, order) === listing.itemId) ||
              (order.stockIdentityConflict &&
                conflictStockItems(ctx, accountId, order, [listing])?.includes(listing.itemId!))),
        );
        const changedItems = new Set([listing.itemId]);
        for (const { accountId, order } of orders) {
          if (order.stockIdentityConflict)
            for (const itemId of affectedStockItems(ctx, accountId, order))
              changedItems.add(itemId);
        }
        const pending =
          wasBillingOnly || orders.some(({ order }) => !isVerifiedCancellation(order));
        if (wasBillingOnly || orders.length) {
          invalidateReservationDrafts(state, changedItems);
          if (pending) listing.orderProposalPending = true;
        }
        // A waiting order can request a local calculation, but only a current
        // baseline can extend its mapping evidence or authorize order-based sync.
        if (!current) continue;
        coverage.signature = ctx.signature;
        for (const { order: o } of orders) {
          o.firstSeenUnmapped = true;
          if (isVerifiedSale(o)) o.stockSyncQueued = true;
        }
        if (pending && ctx.company.automation) {
          const token = randomUUID();
          for (const sibling of state.listings)
            if (
              sibling.itemId &&
              changedItems.has(sibling.itemId) &&
              sibling.verified &&
              !billingOnlyMapping(sibling) &&
              !sibling.paused
            )
              sibling.orderSyncPending = token;
        }
        retainUnchangedReservationItems(this.database, coverage.companyId, changedItems, () =>
          writeStockCoverage(this.database, coverage, describeStockSetup(ctx)),
        );
      }
    });
  }

  readBilling(): BillingData {
    this.database.exec('BEGIN');
    try {
      const result = this.billingWithWebsiteClaims();
      this.database.exec('COMMIT');
      return result;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  private billingWithWebsiteClaims(): BillingData {
    const data = readBilling(this.database);
    for (const shop of channels(this.readOdoo())) {
      for (const match of shop.billMatches ?? []) {
        for (const itemId of match.items) {
          data.links.push({
            websiteClaim: true,
            companyId: shop.companyId,
            accountId: 'odoo:' + shop.host,
            orderItemId: match.orderKey,
            ledgerId: match.ledgerId,
            billId: match.id,
            itemId,
            fingerprint: match.matchedAt,
          });
        }
      }
    }
    return data;
  }

  marketplaceBillClaimed(companyId: string, billId: string) {
    if (
      this.readBilling().links.some(
        (link) => link.companyId === companyId && link.billId === billId,
      )
    )
      return true;
    if (
      this.database
        .prepare(
          `SELECT 1 FROM tracked_bill_items, json_each(bills)
       WHERE company_id = ? AND json_extract(json_each.value, '$.bill.id') = ? LIMIT 1`,
        )
        .get(companyId, billId)
    )
      return true;
    return (
      this.readStockCoverage(companyId)?.orders.some(
        ({ order }) =>
          order.billingDeduction?.billId === billId ||
          order.verifiedDeduction?.billId === billId ||
          order.billingShipmentDeductions?.some((receipt) => receipt.billId === billId) ||
          order.verifiedShipmentDeductions?.some((receipt) => receipt.billId === billId),
      ) ?? false
    );
  }

  readInventoryReservationScope(companyId: string) {
    return readInventoryReservationScope(this.database, companyId);
  }

  readInventoryReservations(itemIds?: string[]) {
    this.database.exec('BEGIN');
    try {
      const history = readInventoryReservations(this.database, itemIds);
      this.database.exec('COMMIT');
      return history;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  readReservationInputs(companyId: string, itemId?: string) {
    return readReservationInputs(this.database, companyId, itemId);
  }

  saveReservationInputs(
    companyId: string,
    scope: InventoryReservationScope,
    inputs: ReservationInputs,
    invalid?: Record<string, string[]>,
    attemptedAt?: string,
  ) {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      writeReservationInputs(this.database, companyId, scope, inputs, invalid, attemptedAt);
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  saveInventoryReservationCheck(
    companyId: string,
    checkedAt: string,
    items: Record<string, VerifiedItemReservations>,
    issues: Record<string, string>,
    options: InventoryReservationSaveOptions,
  ): void {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      writeInventoryReservationCheck(this.database, companyId, checkedAt, items, issues, options);
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  readLastBillingCheck(
    companyId: string,
    accountId: string,
    signature: string,
  ): string | undefined {
    const row = this.database
      .prepare(
        'SELECT completed_at FROM billing_check_receipts WHERE company_id = ? AND account_id = ? AND signature = ?',
      )
      .get(companyId, accountId, signature);
    return row && String(row.completed_at);
  }

  readTrackedBillCheck(companyId: string, accountId: string, signature: string) {
    return readTrackedBillCheck(this.database, companyId, accountId, signature);
  }

  readTrackedBillPage(
    companyId: string,
    accountId: string,
    signature: string,
    query: TrackedBillQuery,
  ) {
    return readTrackedBillPage(this.database, companyId, accountId, signature, query);
  }

  saveTrackedBillHistory(
    companyId: string,
    accountId: string,
    signature: string,
    history: TrackedBillHistory,
    checkPrevious?: CheckPreviousBills,
  ) {
    saveTrackedBillHistory(this.database, companyId, accountId, signature, history, checkPrevious);
  }

  readBillingPreviewCheck(
    companyId: string,
    accountId: string,
    period: BillingPreviewPeriod,
    signature: string,
  ): string | undefined {
    const row = this.database
      .prepare(
        'SELECT completed_at FROM billing_preview_receipts WHERE company_id = ? AND account_id = ? AND period = ? AND signature = ?',
      )
      .get(companyId, accountId, String(period), signature);
    return row && String(row.completed_at);
  }

  saveBillingPreviewCheck(
    companyId: string,
    accountId: string,
    period: BillingPreviewPeriod,
    signature: string,
    completedAt: string,
  ): void {
    this.database
      .prepare(
        `
      INSERT INTO billing_preview_receipts (company_id, account_id, period, signature, completed_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(company_id, account_id, period) DO UPDATE SET signature = excluded.signature, completed_at = excluded.completed_at
      WHERE excluded.completed_at >= completed_at
    `,
      )
      .run(companyId, accountId, String(period), signature, completedAt);
  }

  saveLastBillingCheck(
    companyId: string,
    accountId: string,
    signature: string,
    completedAt: string,
  ): void {
    this.database
      .prepare(
        `
      INSERT INTO billing_check_receipts (company_id, account_id, signature, completed_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(company_id, account_id) DO UPDATE SET signature = excluded.signature, completed_at = excluded.completed_at
    `,
      )
      .run(companyId, accountId, signature, completedAt);
  }

  readBillingOrders(
    companyId: string,
    accountId: string,
    from: string,
    to: string,
    orderItemId?: string,
  ) {
    return readBillingOrders(this.database, companyId, accountId, from, to, orderItemId);
  }

  saveBillingOrders(
    companyId: string,
    accountId: string,
    group: BillingFulfilment,
    orders: FlipkartBillingOrder[],
  ): void {
    this.saveBillingOrderObservations(
      companyId,
      accountId,
      orders.map((order) => ({ group, order })),
    );
  }

  saveBillingOrderObservations(
    companyId: string,
    accountId: string,
    observations: { group: BillingFulfilment; order: FlipkartBillingOrder }[],
  ): void {
    saveBillingOrderObservations(this.database, companyId, accountId, observations);
  }

  updateBilling(change: (data: BillingData, state: Snapshot) => void): void {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const data = this.billingWithWebsiteClaims();
      const state = readSnapshot(this.database);
      change(data, state);
      writeBilling(this.database, {
        ...data,
        links: data.links.filter((link) => !link.websiteClaim),
      });
      writeSnapshot(this.database, state);
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  readStockTrackingStart(companyId: string): string | undefined {
    const row = this.database
      .prepare('SELECT from_at FROM stock_coverage WHERE company_id = ?')
      .get(companyId);
    return row && String(row.from_at);
  }

  readBillingTrackingStart(companyId: string): string | undefined {
    const stockFrom = this.readStockTrackingStart(companyId);
    if (stockFrom) return stockFrom;
    const row = this.database
      .prepare('SELECT from_at FROM billing_tracking_dates WHERE company_id = ?')
      .get(companyId);
    return row && String(row.from_at);
  }

  saveBillingTrackingStart(companyId: string, from: string): void {
    this.database
      .prepare(
        'INSERT INTO billing_tracking_dates(company_id, from_at) VALUES (?, ?) ON CONFLICT(company_id) DO UPDATE SET from_at = excluded.from_at',
      )
      .run(companyId, from);
  }

  hasStockCoverage(companyId: string): boolean {
    return !!this.database
      .prepare('SELECT 1 FROM stock_coverage WHERE company_id = ?')
      .get(companyId);
  }

  readStockCoverage(companyId: string): StockSyncCoverage | null {
    this.database.exec('BEGIN');
    try {
      const result = readStockCoverage(this.database, companyId);
      this.database.exec('COMMIT');
      return result;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  readConfirmedStockSetup(companyId: string, signature: string): StockSetupDetails | undefined {
    return readStockSetupDetails(this.database, companyId, signature);
  }

  saveStockCoverage(
    record: StockSyncCoverage,
    queue?: (state: Snapshot) => void,
    details?: StockSetupDetails,
  ): void {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      writeStockCoverage(this.database, record, details);
      if (queue) {
        const state = readSnapshot(this.database);
        queue(state);
        if (state.mode !== this.mode) throw new Error('The workspace mode cannot be changed.');
        writeSnapshot(this.database, state);
      }
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    this.database.close();
  }

  /** A reviewed correction must reach both journals before another refresh can use either. */
  resolveOrderConflict(
    companyId: string,
    accountId: string,
    orderItemId: string,
    expected: {
      stock?: StockCoverageOrder;
      billing: { group: BillingFulfilment; order: StockCoverageOrder }[];
    },
    correct: (saved: StockCoverageOrder) => StockCoverageOrder,
    affected: string[],
    message: string,
  ): void {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const coverage = readStockCoverage(this.database, companyId);
      const stock = coverage?.orders.find(
        (row) => row.accountId === accountId && row.order.orderItemId === orderItemId,
      );
      const billing = readBillingOrders(
        this.database,
        companyId,
        accountId,
        '0001-01-01',
        '9999-12-31',
        orderItemId,
      );
      if (JSON.stringify({ stock: stock?.order, billing }) !== JSON.stringify(expected))
        throw new InputError('The saved order changed. Review it again.', 409);
      if (stock && coverage) {
        stock.order = correct(stock.order);
        writeStockCoverage(this.database, coverage);
      }
      const update = this.database.prepare(
        'UPDATE billing_orders SET evidence = ? WHERE company_id = ? AND account_id = ? AND fulfilment = ? AND order_item_id = ?',
      );
      for (const row of billing)
        update.run(
          JSON.stringify(checkedOrder(correct(row.order), 'billing')),
          companyId,
          accountId,
          row.group,
          orderItemId,
        );
      const state = readSnapshot(this.database);
      const items = new Set(affected);
      invalidateReservationDrafts(state, items);
      const scope = readInventoryReservationScope(this.database, companyId);
      if (scope)
        writeReservationInputs(
          this.database,
          companyId,
          scope,
          {},
          Object.fromEntries(affected.map((id) => [id, [accountId]])),
          new Date().toISOString(),
        );
      const sync = state.companies.find((c) => c.id === companyId)?.automation;
      const token = randomUUID();
      for (const listing of state.listings)
        if (
          sync &&
          listing.verified &&
          !listing.paused &&
          listing.itemId &&
          items.has(listing.itemId)
        )
          listing.orderSyncPending = token;
      recordActivity(state, 'Review order conflict', message, { companyId });
      writeSnapshot(this.database, state);
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }
}
