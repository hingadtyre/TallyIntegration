import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  FlipkartListingError,
  FlipkartListingReadUnavailable,
  type FlipkartListingsClient,
} from '../adapters/flipkart-listings.js';
import type { ListingStock, Snapshot } from '../shared/contracts.js';
import {
  isKnownMarketplaceLocationStatus,
  marketplaceEditLimits,
  type MarketplaceApplyResult,
  type MarketplaceChange,
  type MarketplaceEdit,
  type MarketplaceListing,
} from '../shared/marketplace-contracts.js';
import { marketplaceName } from '../shared/marketplaces.js';
import { recordActivity } from './activity.js';
import {
  checkManualKeepBack,
  keepBackSource,
  type CheckedAvailability,
} from './marketplace-keep-back.js';
import {
  findMarketplaceListing,
  hasConfirmedPickup,
  hasObservedStockPickup,
  listingView,
  updateInventoryObservations,
} from './marketplace-catalog.js';
import type { Store } from './store.js';
import { isStaleProposal, prepareProposal, stockMappingIssue } from './proposals.js';
import { InputError, isRecentObservation, requireText, requireWholeNumber } from './validation.js';
import {
  activateInventoryIntent,
  inventoryTarget,
  readPublicationStock,
  type InventoryIntent,
} from './inventory-publication.js';

function publicationDestination(state: Pick<Snapshot, 'accounts'>, change: MarketplaceChange) {
  const seller = state.accounts.find((account) => account.id === change.accountId);
  return [
    marketplaceName(seller?.marketplace),
    seller?.name ?? change.accountId,
    change.sku,
    change.edit.kind === 'stock' ? change.edit.locationId : undefined,
  ]
    .filter(Boolean)
    .join(' - ');
}

export type ListingTransport = Pick<
  FlipkartListingsClient,
  'listListings' | 'getListing' | 'updatePrice' | 'updateStock'
> &
  Partial<Pick<FlipkartListingsClient, 'resetSearch' | 'getStockListings'>>;

type PendingStockSync = {
  listingId: string;
  listingVersion: number;
  itemVersion: number;
  tallyPending: boolean;
  orderPending?: string | null;
  fallbackQuantity?: number;
};
type PublicationEvidence = {
  available?: number;
  orderScan?: object;
  fallbackTarget?: number;
  verify: () => void;
  keepBack?: Awaited<ReturnType<typeof checkManualKeepBack>>;
  /** A second, seller-verified detail read whose only missing field was stock. */
  stockRecheck?: { destination?: MarketplaceListing };
};
type RecheckedQuantity = { latestQuantity: number; alreadyCurrent: boolean };
type StockRecheck = { recheckStock: MarketplaceListing };
type ReviewedResume = { intent: InventoryIntent; evidence?: PublicationEvidence };

/** A fresh Flipkart read changed the evidence shared by subsequent stock calculations. */
export class StockMappingObservationChanged extends InputError {
  constructor(
    message: string,
    readonly affectsOtherPickup = false,
  ) {
    super(message, 409);
  }
}

export function blocksListing(change: MarketplaceChange, accountId: string, listingId: string) {
  return (
    change.accountId === accountId &&
    change.listingId === listingId &&
    ['pending', 'sending', 'checking', 'uncertain'].includes(change.state)
  );
}

export function sameListingIdentity(a: MarketplaceListing, b: MarketplaceListing) {
  return (
    a.accountId === b.accountId &&
    a.id === b.id &&
    a.productId === b.productId &&
    a.sellerId === b.sellerId &&
    a.sku === b.sku
  );
}

export function recoverableStockChange(
  changes: MarketplaceChange[],
  accountId: string,
  id: string,
) {
  const old = changes.find((c) => c.accountId === accountId && c.id === id);
  if (!old || old.edit.kind !== 'stock' || old.state !== 'uncertain')
    throw new InputError('This stock update is no longer awaiting recovery in this account.', 409);
  if (!old.stockRequestFinality)
    throw new InputError(
      'The marketplace has not established whether the earlier request can still take effect. The listing remains blocked; contact seller support with this update’s details.',
      409,
    );
  if (changes.some((c) => c !== old && blocksListing(c, accountId, old.listingId)))
    throw new InputError(
      'Another unresolved update also affects this listing. Check its history before continuing.',
      409,
    );
  return { old, edit: old.edit };
}

function parseEdit(input: unknown): MarketplaceEdit {
  if (!input || typeof input !== 'object') throw new InputError('Choose a stock or price edit.');
  const edit = input as Record<string, unknown>;
  if (edit.kind === 'stock') {
    if (edit.automation !== undefined && edit.automation !== 'once' && edit.automation !== 'pause')
      throw new InputError('Invalid Tally synchronization setting.');
    return {
      kind: 'stock',
      locationId: requireText(edit.locationId, 'Location'),
      quantity: requireWholeNumber(
        edit.quantity,
        'Stock',
        marketplaceEditLimits.stock.min,
        marketplaceEditLimits.stock.max,
      ),
      automation: 'once',
    };
  }
  if (edit.kind === 'price' && (edit.field === 'mrp' || edit.field === 'sellingPrice'))
    return {
      kind: 'price',
      field: edit.field,
      value: requireWholeNumber(
        edit.value,
        'Price',
        marketplaceEditLimits.price.min,
        marketplaceEditLimits.price.max,
      ),
    };
  throw new InputError('Choose a stock or price edit.');
}

function policyRows(state: ListingStock, listing: MarketplaceListing, locationId: string) {
  return state.listings.filter(
    (row) =>
      row.accountId === listing.accountId && row.sku === listing.sku && row.location === locationId,
  );
}

function captureStockMapping(state: Snapshot, destinations: Snapshot['listings']) {
  const mapped = destinations.filter((row) => row.itemId !== null);
  if (!mapped.length) return null;
  const item = state.items.find((row) => row.id === mapped[0].itemId);
  if (mapped.length === 1 && item) return { listingId: mapped[0].id, companyId: item.companyId };
  return undefined;
}

function validateStockPolicy(
  state: ListingStock,
  listing: MarketplaceListing,
  edit: MarketplaceEdit,
): void {
  if (edit.kind !== 'stock') return;
  const location = listing.locations.find((row) => row.id === edit.locationId);
  if (!location || location.quantity === null)
    throw new InputError(
      'Refresh the listing to obtain a known stock quantity for this location.',
      409,
    );
  if (!isKnownMarketplaceLocationStatus(location.status))
    throw new InputError('Refresh the listing to verify this stock location’s status.', 409);
  for (const row of policyRows(state, listing, edit.locationId)) {
    if (row.policy === 'limited' && (row.remaining === null || edit.quantity > row.remaining))
      throw new InputError(
        'This quantity exceeds the remaining sales allowance. Change stock policy explicitly first.',
        409,
      );
    if (state.mode === 'live' && row.policy === 'limited' && edit.quantity > 0)
      throw new InputError(
        'Limited sales needs verified order reconciliation before positive stock can be updated. Use zero or explicitly return this listing to automatic policy.',
        409,
      );
  }
}

function expectedListing(listing: MarketplaceListing, edit: MarketplaceEdit): MarketplaceListing {
  const result = structuredClone(listing);
  if (edit.kind === 'stock') {
    const location = result.locations.find((location) => location.id === edit.locationId);
    if (location) location.quantity = edit.quantity;
    else result.locations.push({ id: edit.locationId, status: 'ENABLED', quantity: edit.quantity });
  } else result[edit.field] = edit.value;
  if (
    edit.kind === 'price' &&
    (result.mrp === null || result.sellingPrice === null || result.sellingPrice > result.mrp)
  )
    throw new InputError(
      'Use a known selling price no greater than the MRP. Refresh prices before applying.',
      409,
    );
  return result;
}

function matchesEdit(listing: MarketplaceListing, edit: MarketplaceEdit): boolean {
  return edit.kind === 'stock'
    ? listing.locations.find((row) => row.id === edit.locationId)?.quantity === edit.quantity
    : listing[edit.field] === edit.value &&
        (edit.companionPrice === undefined ||
          listing[edit.field === 'mrp' ? 'sellingPrice' : 'mrp'] === edit.companionPrice);
}

function sameBaseline(
  before: MarketplaceListing,
  after: MarketplaceListing,
  edit: MarketplaceEdit,
): boolean {
  if (
    before.productId !== after.productId ||
    before.sku !== after.sku ||
    before.sellerId !== after.sellerId
  )
    return false;
  return edit.kind === 'stock'
    ? before.locations.find((row) => row.id === edit.locationId)?.quantity ===
        after.locations.find((row) => row.id === edit.locationId)?.quantity &&
        before.locations.find((row) => row.id === edit.locationId)?.status ===
          after.locations.find((row) => row.id === edit.locationId)?.status
    : before.mrp === after.mrp && before.sellingPrice === after.sellingPrice;
}

export function automaticRetryAt(
  changes: MarketplaceChange[],
  listing: MarketplaceListing,
  edit: MarketplaceEdit,
): number {
  if (edit.kind !== 'stock') return 0;
  let failures = 0;
  let rejectedAt = 0;
  // Newest first. A different target quantity supersedes the rejected one, so
  // a newly required zero never waits for backoff on an earlier positive value.
  for (const change of changes) {
    if (
      change.accountId !== listing.accountId ||
      change.listingId !== listing.id ||
      change.edit.kind !== 'stock' ||
      change.edit.locationId !== edit.locationId
    )
      continue;
    if (change.state !== 'failed' || change.edit.quantity !== edit.quantity) break;
    if (failures === 0) rejectedAt = Date.parse(change.updatedAt);
    if (++failures >= 6) break;
  }
  return failures ? rejectedAt + Math.min(30_000 * 2 ** (failures - 1), 600_000) : 0;
}

/** Durable attempts never replay an uncertain absolute stock write after a restart. */
export class MarketplacePublication {
  private readonly observationRevisions = new Map<string, number>();
  private readonly stockReads = new WeakMap<
    object,
    Map<
      string,
      {
        token: string;
        version: number;
        current: MarketplaceListing;
      } | null
    >
  >();

  /** Quantity-only observations can change without invalidating the seller's stock setup. */
  recordQuantityChanges(ids: string[]) {
    for (const id of ids)
      this.observationRevisions.set(id, (this.observationRevisions.get(id) ?? 0) + 1);
  }

  setupVersion(listing: { id: string; version: number }) {
    return listing.version - (this.observationRevisions.get(listing.id) ?? 0);
  }

  constructor(
    private readonly store: Store,
    private readonly client: ListingTransport,
    private readonly availableStock?: CheckedAvailability,
  ) {}

  /** One seller, one company scan. Only unchanged destinations may use a grouped
   * observation. A different quantity or a failed group falls back to a fresh single read. */
  private async matchingOrderStock(
    scan: object,
    token: string,
    intent: InventoryIntent,
    listing: MarketplaceListing,
    catalogue: MarketplaceListing[],
  ) {
    if (!this.client.getStockListings) return;
    let reads = this.stockReads.get(scan);
    if (!reads) this.stockReads.set(scan, (reads = new Map()));
    const key = (row: MarketplaceListing) => JSON.stringify([row.accountId, row.id]);
    if (!reads.has(key(listing))) {
      const state = readPublicationStock(this.store, intent);
      const items = new Set(
        state.items.filter((item) => item.companyId === intent.companyId).map((item) => item.id),
      );
      const skus = new Set(
        state.listings
          .filter(
            (row) =>
              row.accountId === listing.accountId &&
              row.itemId &&
              items.has(row.itemId) &&
              row.verified &&
              !row.paused &&
              row.syncPendingItemVersion == null &&
              row.orderSyncPending &&
              row.observed != null,
          )
          .map((row) => row.sku),
      );
      const group = [listing];
      skus.delete(listing.sku);
      for (const other of catalogue) {
        if (
          other.accountId !== listing.accountId ||
          reads.has(key(other)) ||
          !skus.delete(other.sku)
        )
          continue;
        group.push(other);
        if (group.length === 10) break;
      }
      // Do not retry a malformed group for each of its members.
      for (const row of group) reads.set(key(row), null);
      if (group.length > 1) {
        const details = await this.client.getStockListings(token, group).catch(() => []);
        for (const [index, row] of group.entries()) {
          const current = details[index];
          if (
            current &&
            sameListingIdentity(row, current) &&
            current.status === row.status &&
            current.packageCount === row.packageCount &&
            isDeepStrictEqual(current.locations, row.locations)
          )
            reads.set(key(row), { token, version: row.version, current });
        }
      }
    }
    const found = reads.get(key(listing));
    reads.set(key(listing), null);
    if (
      found?.token === token &&
      found.version === listing.version &&
      found.current.observedAt &&
      listing.observedAt &&
      found.current.observedAt >= listing.observedAt &&
      isRecentObservation(found.current.observedAt, 20_000) &&
      sameListingIdentity(listing, found.current)
    )
      return found.current;
  }

  checkKeepBack(accountId: string, input: Record<string, unknown>) {
    const listing = findMarketplaceListing(
      this.store.readMarketplace(),
      accountId,
      requireText(input.listingId, 'Listing'),
    );
    const location = requireText(input.locationId, 'Location');
    const state = this.store.readStockWithoutActivity();
    if (!keepBackSource(state, listing, location, this.store)) return null;
    if (
      listing.version !== input.version ||
      !listing.locations.some((entry) => entry.id === location)
    )
      throw new InputError(
        'This listing has changed. Refresh the seller’s listings and reopen this stock editor.',
        409,
      );
    return checkManualKeepBack(state, listing, location, this.availableStock, this.store);
  }

  checkDirectEdit(accountId: string, input: Record<string, unknown>) {
    const edit = parseEdit(input.edit);
    if (edit.kind !== 'stock' || edit.quantity === 0) return null;
    return this.checkKeepBack(accountId, { ...input, locationId: edit.locationId });
  }

  private saveObservation(listing: MarketplaceListing, resume?: ReviewedResume): boolean {
    const quantityChanges: string[] = [];
    const resumed = this.store.updateMarketplace((data, state) => {
      const current = findMarketplaceListing(data, listing.accountId, listing.id);
      let resumed = false;
      if (resume) {
        // Check the saved draft and destination in the same transaction that resumes it.
        // Validate against the version before recording our own numeric observation.
        try {
          const target = inventoryTarget(state, resume.intent, listing, resume.evidence?.available);
          if (
            target.quantity === resume.intent.draft?.quantity &&
            (target.listing.packSource !== 'packages' ||
              listing.packageCount === target.listing.packSize)
          ) {
            activateInventoryIntent(
              state,
              resume.intent,
              target.listing,
              resume.evidence?.fallbackTarget,
            );
            resumed = true;
          }
        } catch (error) {
          if (!(error instanceof InputError)) throw error;
        }
      }
      // Identical reads refresh the observation time without invalidating a seller's
      // open edit or recovery review on every background confirmation check.
      const observed = { ...listing, observedAt: current.observedAt, version: current.version };
      if (observed.productUrl === undefined) delete observed.productUrl;
      const updated = {
        ...listing,
        version: current.version + (isDeepStrictEqual(current, observed) ? 0 : 1),
      };
      data.listings[data.listings.indexOf(current)] = updated;
      updateInventoryObservations(state, updated, quantityChanges);
      return resumed;
    });
    this.recordQuantityChanges(quantityChanges);
    return resumed;
  }

  private finish(
    id: string,
    status: MarketplaceChange['state'],
    message: string,
    rejectedWork: PendingStockSync[] = [],
    finality?: 'completed',
  ): MarketplaceChange {
    const updateStatus = (
      change: MarketplaceChange,
      state: Pick<Snapshot, 'accounts' | 'activity'>,
    ) => {
      if (status === 'uncertain' && change.state === status && change.message === message)
        return false;
      change.state = status;
      if (change.edit.kind === 'stock' && status === 'sending') delete change.stockRequestFinality;
      if (change.edit.kind === 'stock' && finality) change.stockRequestFinality = finality;
      change.message = message;
      change.updatedAt = new Date().toISOString();
      recordActivity(
        state,
        `marketplace-${status}`,
        `${publicationDestination(state, change)}: ${message}`,
        {
          ...(change.edit.kind === 'stock' && change.edit.inventoryMapping),
          level: status === 'failed' || status === 'uncertain' ? 'warning' : 'info',
        },
      );
      return true;
    };
    if (!rejectedWork.length) return this.store.updateMarketplaceStatus(id, updateStatus);
    return this.store.updateMarketplace((data, state) => {
      const change = data.changes.find((row) => row.id === id)!;
      updateStatus(change, state);
      for (const work of rejectedWork) {
        // A rejected stock edit cannot supersede work for the same Tally balance.
        // A subsequent mapping, pause or newer balance takes precedence.
        const row = state.listings.find((entry) => entry.id === work.listingId);
        const item = state.items.find((entry) => entry.id === row?.itemId);
        if (
          row &&
          row.version === work.listingVersion &&
          row.verified &&
          !row.paused &&
          item?.version === work.itemVersion &&
          state.companies.some((company) => company.id === item.companyId && company.automation)
        ) {
          // An order can arrive while a full stock increase is in flight.
          // Its reduction-only check cannot replace that rejected Tally work.
          if (work.tallyPending && row.syncPendingItemVersion == null)
            row.syncPendingItemVersion = item.version;
          if (work.orderPending && row.orderSyncPending == null)
            row.orderSyncPending = work.orderPending;
          if (work.fallbackQuantity === undefined) delete row.fallbackSyncQuantity;
          else row.fallbackSyncQuantity = work.fallbackQuantity;
        }
      }
      return { ...change };
    });
  }

  apply(
    accountId: string,
    input: Record<string, unknown>,
    token: string | null,
    intent?: undefined,
    evidence?: PublicationEvidence,
  ): Promise<MarketplaceApplyResult>;
  apply(
    accountId: string,
    input: Record<string, unknown>,
    token: string | null,
    intent: InventoryIntent,
    evidence: PublicationEvidence & { stockRecheck: { destination?: MarketplaceListing } },
  ): Promise<MarketplaceApplyResult | RecheckedQuantity | StockRecheck | null>;
  apply(
    accountId: string,
    input: Record<string, unknown>,
    token: string | null,
    intent: InventoryIntent & { calculatedReview?: undefined },
    evidence?: PublicationEvidence,
  ): Promise<MarketplaceApplyResult | null>;
  apply(
    accountId: string,
    input: Record<string, unknown>,
    token: string | null,
    intent: InventoryIntent,
    evidence?: PublicationEvidence,
  ): Promise<MarketplaceApplyResult | RecheckedQuantity | null>;
  async apply(
    accountId: string,
    input: Record<string, unknown>,
    token: string | null,
    intent?: InventoryIntent,
    evidence?: PublicationEvidence,
  ): Promise<MarketplaceApplyResult | RecheckedQuantity | StockRecheck | null> {
    const listingId = requireText(input.listingId, 'Listing');
    const data = this.store.readMarketplaceForListing(accountId, listingId);
    const listing = findMarketplaceListing(data, accountId, listingId);
    const version = requireWholeNumber(input.version, 'Listing version');
    if (listing.version !== version || !listing.observedAt)
      throw new InputError('This listing has changed. Refresh and review the current value.', 409);
    const edit = parseEdit(input.edit);
    if (!intent) validateStockPolicy(this.store.readStockWithoutActivity(), listing, edit);
    const requestId = input.requestId;
    if (
      requestId !== undefined &&
      (typeof requestId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(requestId))
    )
      throw new InputError('Invalid marketplace request ID.');
    // A later Apply must not conceal an unconfirmed outcome for this listing.
    if (data.changes.some((c) => blocksListing(c, accountId, listing.id)))
      throw new InputError(
        'Check the previous update result before applying another edit to this listing.',
        409,
      );
    const checkBackoff = () => {
      if (Date.now() < automaticRetryAt(data.changes, listing, edit))
        throw new InputError(
          'The marketplace rejected the previous stock update. An upcoming stock check will retry after backoff.',
          409,
        );
    };
    const reduceOnly = !!(intent?.orderOnly || intent?.reduceOnly);
    if (intent && !intent.draft && !reduceOnly) checkBackoff();
    // Check orders and bills first. The final remote stock read must still catch
    // a sale that arrived while the seller's keep-back was being checked.
    const manualPositive =
      (!intent || intent.draft?.edited) && edit.kind === 'stock' && edit.quantity > 0;
    const keepBack =
      manualPositive && evidence?.keepBack === undefined
        ? await checkManualKeepBack(
            this.store.readStockWithoutActivity(),
            listing,
            edit.locationId,
            this.availableStock,
            this.store,
          )
        : evidence?.keepBack;
    const readListing = async () => {
      const current =
        token === null
          ? listing
          : await this.client.getListing(token, listing, { requireCurrentStatus: !!intent });
      if (!sameListingIdentity(listing, current))
        throw new InputError(
          'The marketplace returned a different listing identity. Refresh the account.',
          409,
        );
      return current;
    };
    const grouped =
      token && intent?.orderOnly && evidence?.orderScan && matchesEdit(listing, edit)
        ? await this.matchingOrderStock(evidence.orderScan, token, intent, listing, data.listings)
        : undefined;
    let before = evidence?.stockRecheck?.destination ?? grouped ?? (await readListing());
    let firstPickupWrite = false;
    let quantityRetried = false;
    let missingBaseline = false;
    if (intent) {
      if (edit.kind !== 'stock') throw new InputError('Choose a stock update for Inventory.', 409);
      const verifyTarget = (current: MarketplaceListing) => {
        const state = readPublicationStock(this.store, intent);
        // One detail read covers every pickup of this listing. Even a paused pickup
        // can supply an unbilled sale counted in another pickup's available stock.
        for (const mapping of state.listings) {
          const otherPickup = mapping.id !== intent.listingId;
          if (
            mapping.accountId !== current.accountId ||
            mapping.sku !== current.sku ||
            (mapping.skuMappingId && mapping.skuMappingId !== current.id) ||
            (otherPickup && (!mapping.itemId || mapping.sourceScope !== 'company'))
          )
            continue;
          const missingPickup =
            hasObservedStockPickup(mapping, listing) && !hasObservedStockPickup(mapping, current);
          const pickupIssue = missingPickup && stockMappingIssue(state, mapping, true);
          const changedPack =
            mapping.packSource === 'packages' &&
            current.packageCount !== mapping.packSize &&
            (!otherPickup || current.packageCount !== listing.packageCount);
          if (pickupIssue || changedPack) {
            this.saveObservation(current);
            throw new StockMappingObservationChanged(
              pickupIssue ||
                'Reported package count changed or is unavailable. Review Set of before publishing.',
              otherPickup,
            );
          }
        }
        const target = inventoryTarget(state, intent, current, evidence?.available);
        if (
          (!reduceOnly && target.quantity !== edit.quantity) ||
          target.listing.location !== edit.locationId
        )
          throw new InputError('The stock target changed. Review the new calculation.', 409);
        return target;
      };
      const target = verifyTarget(before);
      firstPickupWrite = hasConfirmedPickup(target.listing, before);
      const location = (current: MarketplaceListing) => {
        const matching = current.locations.filter((row) => row.id === edit.locationId);
        return matching.length === 1 && matching[0].status === 'ENABLED' ? matching[0] : undefined;
      };
      const cached = location(listing);
      let current = location(before);
      const ordinaryStock =
        token !== null &&
        !!evidence?.stockRecheck &&
        !target.listing.paused &&
        !reduceOnly &&
        !intent.trial &&
        (!intent.draft ||
          (!!intent.calculatedReview && !intent.draft.edited && !intent.draft.resumeOnPublish));
      if (!firstPickupWrite && current?.quantity == null) {
        if (!ordinaryStock || !cached || current?.quantity !== null || !before.observedAt)
          throw new InputError(
            'The current stock quantity for this location is unavailable. Refresh and review.',
            409,
          );
        if (policyRows(this.store.readStockWithoutActivity(), before, edit.locationId).length !== 1)
          throw new InputError(
            'Check the conflicting stock mappings for this pickup in Inventory.',
            409,
          );
        if (edit.quantity > 0 && !evidence?.stockRecheck?.destination) {
          before = await readListing();
          verifyTarget(before);
          current = location(before);
          if (!current || !before.observedAt)
            throw new InputError(
              'The pickup location changed. Refresh and review before publishing.',
              409,
            );
          if (current.quantity === null) return { recheckStock: before };
          quantityRetried = true;
        }
      }
      if (
        evidence?.stockRecheck?.destination &&
        (evidence.available === undefined ||
          !ordinaryStock ||
          !cached ||
          current?.quantity !== null)
      )
        throw new InputError(
          'The listing or its stock settings changed during the fresh stock check. Refresh and review.',
          409,
        );
      const reviewedQuantity = intent.calculatedReview?.observed;
      // A missing live value cannot erase a known stock change since this review.
      missingBaseline = !!(
        ordinaryStock &&
        cached &&
        current &&
        (current.quantity === null
          ? reviewedQuantity == null ||
            cached.quantity == null ||
            reviewedQuantity === cached.quantity
          : cached.quantity === null &&
            (reviewedQuantity == null || reviewedQuantity === current.quantity))
      );
      if (reduceOnly) {
        edit.quantity = target.quantity;
        // A read may turn the update into a no-op or change the quantity that
        // would actually be sent. Apply backoff only to that final write.
        if (!matchesEdit(before, edit)) checkBackoff();
      }
    }
    // Verified order-triggered updates can only lower the fresh remote quantity.
    // A sale changing the current stock is expected; a changed destination is not.
    const orderStockDrift =
      reduceOnly &&
      edit.kind === 'stock' &&
      listing.locations.find((loc) => loc.id === edit.locationId)?.status ===
        before.locations.find((loc) => loc.id === edit.locationId)?.status;
    const baselineMatches = intent?.trial
      ? (before.locations.find((location) => location.id === intent.trial!.location)?.quantity ??
          null) === intent.trial.observed
      : sameBaseline(listing, before, edit);
    const calculatedReview = intent?.calculatedReview;
    const remoteQuantity =
      edit.kind === 'stock'
        ? (before.locations.find((location) => location.id === edit.locationId)?.quantity ?? null)
        : null;
    const reviewedBaselineChanged =
      calculatedReview &&
      (calculatedReview.observed !== remoteQuantity ||
        intent.draft?.listingVersion !== intent.listingVersion);
    const quantityChanged =
      calculatedReview && edit.kind === 'stock' && intent.draft?.quantity !== edit.quantity;
    const alreadyCurrent = (!!intent?.draft || quantityRetried) && matchesEdit(before, edit);
    const resume =
      calculatedReview && intent.draft?.resumeOnPublish ? { intent, evidence } : undefined;
    if (
      !orderStockDrift &&
      !missingBaseline &&
      !alreadyCurrent &&
      !quantityChanged &&
      (!baselineMatches || reviewedBaselineChanged)
    ) {
      this.saveObservation(before);
      throw new InputError(
        'The listing changed since this editor was opened. Refresh and review the latest value.',
        409,
      );
    }
    if (keepBack?.usesPackageCount && listing.packageCount !== before.packageCount) {
      this.saveObservation(before);
      throw new InputError(
        'The reported package count changed. Refresh the listing and review its Set of before applying.',
        409,
      );
    }
    if (
      keepBack &&
      edit.kind === 'stock' &&
      (keepBack.review.completePacks === null || edit.quantity > keepBack.review.completePacks)
    ) {
      const confirmation = intent?.keepBackConfirmation ?? input.keepBackConfirmation;
      if (
        !confirmation ||
        typeof confirmation !== 'object' ||
        !('reviewKey' in confirmation) ||
        confirmation.reviewKey !== keepBack.review.reviewKey ||
        !('quantity' in confirmation) ||
        confirmation.quantity !== edit.quantity
      )
        throw new InputError(
          keepBack.review.keepBackUnits
            ? 'Review the current Keep back from marketplaces warning and confirm this quantity before applying.'
            : 'Review available stock after order reservations and confirm this quantity before applying.',
          409,
        );
    }
    const expected = expectedListing(before, edit);
    const at = new Date().toISOString();
    const change: MarketplaceChange = {
      id: requestId ?? randomUUID(),
      accountId,
      listingId: listing.id,
      sku: listing.sku,
      edit:
        edit.kind === 'stock'
          ? edit
          : {
              ...edit,
              companionPrice: edit.field === 'mrp' ? expected.sellingPrice! : expected.mrp!,
            },
      state: 'pending',
      ...(edit.kind === 'stock' && { stockRequestFinality: 'not-sent' as const }),
      message: 'Update prepared.',
      createdAt: at,
      updatedAt: at,
    };
    // The guard reads persisted billing evidence. Run it outside the transaction,
    // with no asynchronous gap before recording a write or consuming a no-op.
    evidence?.verify();
    keepBack?.verify?.();
    const quantityChanges: string[] = [];
    const consumedWork = this.store.updateMarketplace((current, state) => {
      const latest = findMarketplaceListing(current, accountId, listing.id);
      if (current.changes.some((attempt) => attempt.id === change.id))
        throw new InputError('This update was already recorded. Reload its saved result.', 409);
      if (current.changes.some((c) => blocksListing(c, accountId, listing.id)))
        throw new InputError(
          'Check the previous update result before applying another edit to this listing.',
          409,
        );
      if (latest.version !== version)
        throw new InputError('The listing changed. Refresh before applying.', 409);
      const destinations = edit.kind === 'stock' ? policyRows(state, latest, edit.locationId) : [];
      if (edit.kind === 'stock') {
        edit.inventoryMapping = intent
          ? { listingId: intent.listingId, companyId: intent.companyId }
          : captureStockMapping(state, destinations);
      }
      if (
        manualPositive &&
        edit.kind === 'stock' &&
        keepBackSource(state, latest, edit.locationId, this.store)?.version !== keepBack?.version
      )
        throw new InputError(
          'The keep-back setting or stock mapping changed. Review the current stock before applying.',
          409,
        );
      // Older clients sent an automation choice. The mapping at the moment of Apply
      // determines whether this direct edit locks a destination.
      if (!intent && edit.kind === 'stock')
        edit.automation = destinations.some((row) => row.itemId !== null) ? 'pause' : 'once';
      if (intent?.draft?.edited && edit.kind === 'stock') edit.automation = 'pause';
      // Only an unlocked Inventory publication can leave automatic work to retry.
      const pending =
        intent && edit.kind === 'stock' && edit.automation !== 'pause'
          ? destinations.flatMap((row) => {
              const tallyVersion = row.syncPendingItemVersion;
              const itemVersion =
                tallyVersion ??
                (row.orderSyncPending ||
                row.fallbackSyncQuantity !== undefined ||
                evidence?.fallbackTarget !== undefined
                  ? state.items.find((item) => item.id === row.itemId)?.version
                  : null);
              return itemVersion == null
                ? []
                : [
                    {
                      row,
                      itemVersion,
                      tallyPending: tallyVersion != null,
                      orderPending: row.orderSyncPending,
                      fallbackQuantity: row.fallbackSyncQuantity,
                    },
                  ];
            })
          : [];
      if (intent) {
        const target = inventoryTarget(state, intent, before, evidence?.available);
        if (
          edit.kind !== 'stock' ||
          target.quantity !== edit.quantity ||
          target.listing.location !== edit.locationId
        )
          throw new InputError('The stock target changed. Review the new calculation.', 409);
        const saved =
          calculatedReview && state.proposals.find((row) => row.listingId === intent.listingId);
        const newerWork =
          saved &&
          (reviewedBaselineChanged ||
            saved.createdAt !== intent.draft?.createdAt ||
            intent.itemVersion !== intent.draft?.itemVersion ||
            saved.stale ||
            (target.listing.syncPendingItemVersion != null &&
              target.listing.syncPendingItemVersion !== calculatedReview.syncPendingItemVersion) ||
            (target.listing.orderSyncPending != null &&
              target.listing.orderSyncPending !== calculatedReview.orderSyncPending));
        if (saved && (quantityChanged || (alreadyCurrent && newerWork && !resume))) {
          // Refresh the saved calculation only. This review cannot consume a newer sync
          // marker or authorize dispatch of any quantity the seller has not seen.
          if (!sameBaseline(latest, before, edit)) {
            const updated = { ...before, version: latest.version + 1 };
            current.listings[current.listings.indexOf(latest)] = updated;
            updateInventoryObservations(state, updated, quantityChanges);
          }
          if (saved.quantity !== target.quantity || isStaleProposal(state, saved))
            Object.assign(
              saved,
              prepareProposal(state, target.listing, undefined, evidence?.available),
            );
          delete target.listing.proposalIssue;
          return { latestQuantity: target.quantity, alreadyCurrent: alreadyCurrent && !resume };
        }
        const matched = matchesEdit(before, edit);
        if (grouped && !matched)
          throw new InputError('Stock changed during the group check. Retry this listing.', 409);
        // A resumable draft and its pause stay in place across the remote write,
        // including timeouts and restarts. A fresh confirmation consumes both.
        if (!resume || matched)
          activateInventoryIntent(state, intent, target.listing, evidence?.fallbackTarget);
        if (matched) {
          if (intent.orderOnly || intent.trial || !sameBaseline(latest, before, edit)) {
            const updated = { ...before, version: latest.version + 1 };
            current.listings[current.listings.indexOf(latest)] = updated;
            updateInventoryObservations(state, updated, quantityChanges);
          }
          recordActivity(
            state,
            'inventory-confirmed',
            `${publicationDestination(state, change)}: confirmed current stock ${target.quantity}; no write needed.`,
            { companyId: intent.companyId, listingId: intent.listingId },
          );
          return null;
        }
      } else {
        validateStockPolicy(state, latest, edit);
        for (const row of destinations) {
          delete row.fallbackSyncQuantity;
          row.syncPendingItemVersion = null;
          row.orderSyncPending = null;
          if (row.itemId !== null) {
            row.paused = true;
            delete row.proposalIssue;
            row.version++;
          }
        }
        if (edit.kind === 'stock' && matchesEdit(before, edit)) {
          const observed = { ...before, version: latest.version + 1 };
          current.listings[current.listings.indexOf(latest)] = observed;
          updateInventoryObservations(state, observed);
          change.state = 'confirmed';
          delete change.stockRequestFinality;
          const currentStock = edit.quantity === 0 ? 'zero' : edit.quantity;
          change.message =
            `Stock is already ${currentStock}.` +
            (edit.automation === 'pause' ? ' Tally sync paused for this location.' : '');
          current.changes.unshift(change);
          recordActivity(
            state,
            'marketplace-confirmed',
            `${publicationDestination(state, change)}: ${change.message}`,
            edit.inventoryMapping ?? undefined,
          );
          return null;
        }
      }
      if (edit.kind === 'price' && matchesEdit(before, change.edit)) {
        // Sending the same value cannot distinguish a queued update from success.
        change.state = 'confirmed';
        change.message = 'Both prices already match. No price update was sent.';
        current.changes.unshift(change);
        recordActivity(
          state,
          'marketplace-confirmed',
          `${publicationDestination(state, change)}: ${change.message}`,
        );
        return null;
      }
      current.changes.unshift(change);
      recordActivity(
        state,
        intent ? 'inventory-publish' : 'marketplace-apply',
        `${publicationDestination(state, change)}: ${edit.kind} update requested${edit.kind === 'stock' && edit.automation === 'pause' ? '; Tally synchronization paused' : ''}.`,
        edit.kind === 'stock' ? (edit.inventoryMapping ?? undefined) : undefined,
      );
      return pending.map(({ row, itemVersion, tallyPending, orderPending, fallbackQuantity }) => ({
        listingId: row.id,
        listingVersion: row.version,
        itemVersion,
        tallyPending,
        orderPending,
        fallbackQuantity,
      }));
    });
    this.recordQuantityChanges(quantityChanges);
    if (consumedWork === null) {
      if (intent) return null;
      return {
        change,
        listing: listingView(
          findMarketplaceListing(this.store.readMarketplaceCatalogue(), accountId, listing.id),
          this.store.readStockWithoutActivity(),
        ),
      };
    }
    if ('latestQuantity' in consumedWork) return consumedWork;
    return this.dispatch(change, token, before, expected, consumedWork, firstPickupWrite, resume);
  }

  private async dispatch(
    change: MarketplaceChange,
    token: string | null,
    before: MarketplaceListing,
    expected: MarketplaceListing,
    consumedWork: PendingStockSync[],
    firstPickupWrite = false,
    resume?: ReviewedResume,
  ) {
    const { accountId, edit } = change;
    this.finish(change.id, 'sending', 'Applying update.');
    try {
      if (token !== null) {
        if (edit.kind === 'stock')
          await this.client.updateStock(
            token,
            before,
            edit.locationId,
            edit.quantity,
            firstPickupWrite,
          );
        else await this.client.updatePrice(token, before, expected.mrp!, expected.sellingPrice!);
      }
    } catch (error) {
      if (error instanceof FlipkartListingError && !error.uncertain) {
        const failed = this.finish(change.id, 'failed', error.message, consumedWork);
        return {
          change: failed,
          listing: listingView(
            findMarketplaceListing(this.store.readMarketplaceCatalogue(), accountId, before.id),
            this.store.readStockWithoutActivity(),
          ),
        };
      }
      const checking = this.finish(
        change.id,
        'checking',
        'The submission result is uncertain. Checking current values.',
      );
      return this.observe(checking, token, before);
    }
    // The adapter returns only after validating the SKU's terminal result. Save
    // this before readback, so a lost readback or restart cannot erase the proof.
    const completed = this.finish(
      change.id,
      'checking',
      'Update submitted. Checking current values.',
      [],
      'completed',
    );
    return this.observe(completed, token, token === null ? expected : before, resume);
  }

  private async observe(
    change: MarketplaceChange,
    token: string | null,
    fallback: MarketplaceListing,
    resume?: ReviewedResume,
    verifySeller?: () => void,
  ): Promise<MarketplaceApplyResult> {
    let listing: MarketplaceListing | undefined;
    let readProblem: string | undefined;
    try {
      const observed =
        token === null
          ? { ...fallback, observedAt: new Date().toISOString() }
          : await this.client.getListing(token, fallback, {
              requireCurrentStatus: change.edit.kind === 'stock',
            });
      if (observed.sku !== change.sku || !sameListingIdentity(fallback, observed))
        readProblem = 'The listing identity changed. Verify the seller and listing.';
      else if (observed.observedAt) {
        listing = observed;
        const edit = change.edit;
        if (edit.kind === 'stock') {
          const pickup = observed.locations.find((location) => location.id === edit.locationId);
          if (!pickup)
            readProblem = `Flipkart did not return pickup ${edit.locationId}. Check the listing location in Seller Hub.`;
          else if (!isKnownMarketplaceLocationStatus(pickup.status))
            readProblem = `Flipkart did not verify the status of pickup ${edit.locationId}. Check the listing location in Seller Hub.`;
        }
      }
    } catch (error) {
      if (!(error instanceof FlipkartListingReadUnavailable))
        readProblem =
          error instanceof FlipkartListingError
            ? error.message
            : 'The listing could not be verified. Check the seller account and listing.';
    }
    verifySeller?.();
    const data = this.store.readMarketplaceForListing(change.accountId, change.listingId);
    const saved = data.changes.find((row) => row.id === change.id)!;
    const current = findMarketplaceListing(data, change.accountId, change.listingId);
    // Background reads run outside the seller's command queue. A newer read,
    // recovery or credential change takes priority over their in-flight result.
    if (
      change.state === 'uncertain' &&
      (current.version !== fallback.version ||
        saved.state !== change.state ||
        saved.updatedAt !== change.updatedAt)
    )
      return {
        change: saved,
        listing: listingView(current, this.store.readStockWithoutActivity()),
      };
    const confirmed =
      !readProblem &&
      !!listing &&
      matchesEdit(listing, change.edit) &&
      (change.edit.kind !== 'stock' || change.stockRequestFinality === 'completed');
    let resumeMessage = '';
    if (listing) {
      let eligibleResume = confirmed ? resume : undefined;
      try {
        eligibleResume?.evidence?.verify();
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        eligibleResume = undefined;
      }
      const resumed = this.saveObservation(listing, eligibleResume);
      if (confirmed && resume)
        resumeMessage = resumed
          ? ' Tally sync resumed for this location.'
          : ' The review changed during publication. Its requested sync change was skipped.';
    }
    let waitingForStockReadback = false;
    let pendingMessage: string;
    if (change.edit.kind === 'price') {
      const field = change.edit.field === 'mrp' ? 'MRP' : 'selling price';
      const actual = listing?.[change.edit.field];
      const companion = change.edit.field === 'mrp' ? 'sellingPrice' : 'mrp';
      const companionMismatch =
        listing &&
        change.edit.companionPrice !== undefined &&
        listing[companion] !== change.edit.companionPrice
          ? ' Expected ' +
            (companion === 'mrp' ? 'MRP' : 'selling price') +
            ' ₹' +
            change.edit.companionPrice +
            ', received ' +
            (listing[companion] == null ? 'no value' : '₹' + listing[companion]) +
            '.'
          : '';
      pendingMessage =
        'Requested ' +
        field +
        ' ₹' +
        change.edit.value +
        '. ' +
        (readProblem ??
          (actual == null
            ? 'Flipkart did not verify this price.'
            : 'Flipkart returned ₹' + actual + '.')) +
        companionMismatch +
        ' Stock and price updates for this listing are on hold. Choose Check result. If the price still differs, verify it in Seller Hub and contact seller support.';
    } else {
      const edit = change.edit;
      const quantity = listing?.locations.find(
        (location) => location.id === edit.locationId,
      )?.quantity;
      if (change.stockRequestFinality === 'completed') {
        waitingForStockReadback = quantity == null && !readProblem;
        pendingMessage =
          `Flipkart accepted the update to ${edit.quantity}. ` +
          (readProblem ??
            (quantity == null
              ? 'Stock at this location could not be verified.'
              : `The latest check found ${quantity} at this location.`)) +
          ' Stockbridge will check again automatically.';
      } else if (change.stockRequestFinality === 'not-sent')
        pendingMessage = 'The stock request was never sent. Review current stock to resolve it.';
      else
        pendingMessage =
          'Flipkart may still apply this request. ' +
          (readProblem ? readProblem + ' ' : '') +
          'Stockbridge will recheck the quantity automatically. Contact seller support to establish the submission outcome.';
    }
    const result = this.finish(
      change.id,
      confirmed ? 'confirmed' : 'uncertain',
      confirmed
        ? (token === null
            ? 'Sample value updated. No marketplace was contacted.'
            : 'Updated value confirmed by a fresh listing check.') + resumeMessage
        : pendingMessage,
    );
    return {
      change: result,
      ...(waitingForStockReadback && { waitingForStockReadback: true }),
      listing: listingView(
        findMarketplaceListing(
          this.store.readMarketplaceCatalogue(),
          change.accountId,
          change.listingId,
        ),
        this.store.readStockWithoutActivity(),
      ),
    };
  }

  /** Recording the seller's recovery decision and a replacement intention in
   * one transaction prevents a restart from leaving an unprotected destination. */
  async recoverStock(
    accountId: string,
    changeId: string,
    before: MarketplaceListing,
    calculatedQuantity: number | null,
    token: string | null,
    verify: () => void,
  ): Promise<MarketplaceApplyResult> {
    verify();
    const decision = this.store.updateMarketplace((data, state) => {
      const { old, edit: original } = recoverableStockChange(data.changes, accountId, changeId);
      const local = findMarketplaceListing(data, accountId, old.listingId);
      if (
        local.version !== before.version ||
        !sameListingIdentity(local, before) ||
        local.sku !== old.sku
      )
        throw new InputError('The listing changed. Review the current stock again.', 409);
      const pickup = before.locations.find((row) => row.id === original.locationId);
      const destinations = policyRows(state, before, original.locationId);
      const inventoryMapping = captureStockMapping(state, destinations);
      const standalone = calculatedQuantity === null;
      if (standalone && (original.inventoryMapping !== null || inventoryMapping !== null))
        throw new InputError('The stock mapping changed. Review the current stock again.', 409);
      const quantity = calculatedQuantity ?? pickup?.quantity;
      if (quantity == null)
        throw new InputError('Refresh the listing to verify current stock before recovery.', 409);
      const edit: MarketplaceEdit = {
        kind: 'stock',
        locationId: original.locationId,
        quantity,
        automation: 'once',
        inventoryMapping,
      };
      if (!standalone) validateStockPolicy(state, before, edit);
      const observed = { ...before, version: local.version + 1 };
      data.listings[data.listings.indexOf(local)] = observed;
      updateInventoryObservations(state, observed);
      const pending: PendingStockSync[] = [];
      for (const row of standalone ? [] : destinations) {
        const item = state.items.find((entry) => entry.id === row.itemId);
        if (
          item &&
          (row.syncPendingItemVersion != null ||
            row.orderSyncPending ||
            row.fallbackSyncQuantity !== undefined)
        )
          pending.push({
            listingId: row.id,
            listingVersion: row.version,
            itemVersion: item.version,
            tallyPending: row.syncPendingItemVersion != null,
            orderPending: row.orderSyncPending,
            fallbackQuantity: row.fallbackSyncQuantity,
          });
        delete row.fallbackSyncQuantity;
        row.syncPendingItemVersion = null;
        row.orderSyncPending = null;
      }
      const at = new Date().toISOString();
      const same = matchesEdit(before, edit);
      old.state = 'reconciled';
      old.updatedAt = at;
      const outcome =
        old.stockRequestFinality === 'not-sent'
          ? 'The earlier request was never sent.'
          : 'The earlier request finished; its stock outcome was not verified.';
      old.message =
        outcome +
        ' ' +
        (same
          ? `The seller verified current stock ${quantity}. No new update was needed.`
          : `The seller approved a separate stock update of ${quantity}.`);
      recordActivity(
        state,
        'stock-recovery',
        publicationDestination(state, old) + ': ' + old.message,
        inventoryMapping ?? undefined,
      );
      if (same) return { original: old, replacement: null, observed, pending };
      const replacement: MarketplaceChange = {
        id: randomUUID(),
        accountId,
        listingId: local.id,
        sku: local.sku,
        edit,
        state: 'pending',
        stockRequestFinality: 'not-sent',
        message: `Fresh stock approved after reviewing update ${old.id}.`,
        createdAt: at,
        updatedAt: at,
      };
      data.changes.unshift(replacement);
      return { original: old, replacement, observed, pending };
    });
    if (!decision.replacement)
      return {
        change: decision.original,
        listing: listingView(decision.observed, this.store.readStockWithoutActivity()),
      };
    return this.dispatch(
      decision.replacement,
      token,
      decision.observed,
      expectedListing(decision.observed, decision.replacement.edit),
      decision.pending,
    );
  }

  async reconcile(
    accountId: string,
    changeId: string,
    token: string | null,
    verifySeller?: () => void,
  ): Promise<MarketplaceApplyResult> {
    const data = this.store.readMarketplace();
    const change = data.changes.find((row) => row.accountId === accountId && row.id === changeId);
    if (!change) throw new InputError('Update not found in this account.', 404);
    if (change.state === 'confirmed' || change.state === 'failed' || change.state === 'reconciled')
      return {
        change,
        listing: listingView(
          findMarketplaceListing(data, accountId, change.listingId),
          this.store.readStockWithoutActivity(),
        ),
      };
    return this.observe(
      change,
      token,
      findMarketplaceListing(data, accountId, change.listingId),
      undefined,
      verifySeller,
    );
  }
}
