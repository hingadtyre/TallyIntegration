import { marketplaceEditLimits } from '../shared/marketplace-contracts.js';
import type { Listing, ListingStock, Proposal, Snapshot } from '../shared/contracts.js';
import type { Store } from './store.js';
import type { MarketplaceApplyInput, MarketplaceListing } from '../shared/marketplace-contracts.js';
import { desiredStock, isStaleProposal, requireStockSource } from './proposals.js';
import { InputError } from './validation.js';
import { hasConfirmedPickup } from './marketplace-catalog.js';

export class WaitingForListingStock extends InputError {
  constructor() {
    super(
      'Waiting for Flipkart to report current stock at this pickup. The next automatic stock check will retry.',
      409,
    );
  }
}

/** The review's destination and policy stay fixed while physical stock and reservations move. */
export interface CalculatedReview extends Pick<
  Listing,
  'syncPendingItemVersion' | 'orderSyncPending'
> {
  observed: number | null;
  verify: (state: ListingStock, listing: Listing, marketplace: MarketplaceListing) => void;
}

/** The review belongs to this server session. The saved proposal supplies the quantity. */
export interface InventoryIntent {
  companyId: string;
  listingId: string;
  itemVersion: number;
  listingVersion: number;
  draft?: Proposal;
  calculatedReview?: CalculatedReview;
  keepBackConfirmation?: MarketplaceApplyInput['keepBackConfirmation'];
  /** Receipt authorizing a decrease-only check when there is no Tally change. */
  orderOnly?: string;
  /** Reconcile an already accepted full-sync target when its inputs recover. */
  fallbackRetry?: number;
  reduceOnly?: boolean;
  /** A seller-reviewed calculated update while company automation is off. */
  trial?: {
    marketplaceId: string;
    productId: string;
    sellerId: string | null;
    location: string;
    observed: number | null;
    quantity: number;
  };
}

/** Always re-read at each check. A fallback retry can still refer to a previously mapped item. */
export function readPublicationStock(store: Store, intent: InventoryIntent): ListingStock {
  return intent.draft ||
    intent.trial ||
    intent.calculatedReview ||
    intent.fallbackRetry !== undefined
    ? store.readStockWithoutActivity()
    : store.readMappedStock();
}

export function inventoryTarget(
  state: ListingStock,
  intent: InventoryIntent,
  marketplace: MarketplaceListing,
  availableUnits?: number,
  phase: 'prepare' | 'review' | 'dispatch' = 'dispatch',
): { listing: Listing; quantity: number } {
  const listing = state.listings.find((row) => row.id === intent.listingId);
  if (
    !listing ||
    listing.accountId !== marketplace.accountId ||
    listing.sku !== marketplace.sku ||
    (listing.skuMappingId && listing.skuMappingId !== marketplace.id)
  )
    throw new InputError('The mapped listing changed. Review the current destination.', 409);
  const company = state.companies.find((row) => row.id === intent.companyId);
  const reviewingCalculation = phase === 'review' && intent.draft && !intent.draft.edited;
  const freshness =
    reviewingCalculation && !intent.draft?.resumeOnPublish
      ? 'saved-draft'
      : availableUnits !== undefined || reviewingCalculation
        ? 'allow-failed-read'
        : 'current';
  const { item } = requireStockSource(state, listing, undefined, freshness);
  if (!company || company.id !== item.companyId || item.version !== intent.itemVersion)
    throw new InputError('Tally stock or the mapping changed. Recalculate the current stock.', 409);
  if (listing.version !== intent.listingVersion)
    throw new InputError('The mapped listing changed. Review the current value.', 409);
  if (state.mode === 'live' && listing.sourceScope !== 'company')
    throw new InputError(
      'Confirm which Tally stock supplies this location before publishing.',
      409,
    );
  if (!listing.location)
    throw new InputError('Choose a pickup location in Edit Set of before publishing.', 409);
  if (
    marketplace.status !== 'ACTIVE' ||
    (!hasConfirmedPickup(listing, marketplace) &&
      !marketplace.locations.some(
        (location) => location.id === listing.location && location.status === 'ENABLED',
      ))
  )
    throw new InputError(
      'Only an active listing with an enabled stock location can be updated.',
      409,
    );
  const draft = intent.draft;
  if (listing.orderProposalPending && !draft?.edited && availableUnits === undefined)
    throw new InputError('Check the mapped order and Tally stock before publishing.', 409);
  if (intent.trial) {
    if (
      company.automation ||
      listing.paused ||
      intent.trial.marketplaceId !== marketplace.id ||
      intent.trial.productId !== marketplace.productId ||
      intent.trial.sellerId !== marketplace.sellerId ||
      intent.trial.location !== listing.location
    )
      throw new InputError(
        'This listing or its automation changed. Preview the company again.',
        409,
      );
  } else if (!draft) {
    const current = intent.orderOnly
      ? listing.orderSyncPending === intent.orderOnly && listing.syncPendingItemVersion == null
      : intent.fallbackRetry !== undefined
        ? listing.fallbackSyncQuantity === intent.fallbackRetry &&
          listing.syncPendingItemVersion == null &&
          !listing.orderSyncPending
        : listing.syncPendingItemVersion === item.version;
    if (!company.automation || listing.paused || !current)
      throw new InputError('This automatic update is no longer current.', 409);
  } else if (intent.calculatedReview) {
    intent.calculatedReview.verify(state, listing, marketplace);
    const current = state.proposals.find((entry) => entry.listingId === listing.id);
    if (
      !current ||
      current.edited ||
      !!current.resumeOnPublish !== !!draft.resumeOnPublish ||
      (draft.resumeOnPublish && !listing.paused)
    )
      throw new InputError('The reviewed draft was replaced or removed. Open a fresh review.', 409);
  } else {
    const current = state.proposals.find((row) => row.listingId === listing.id);
    if (
      !current ||
      isStaleProposal(state, draft) ||
      current.createdAt !== draft.createdAt ||
      current.quantity !== draft.quantity ||
      current.edited !== draft.edited ||
      current.listingVersion !== draft.listingVersion ||
      current.itemVersion !== draft.itemVersion ||
      current.ruleVersion !== draft.ruleVersion
    )
      throw new InputError('The reviewed proposal changed. Calculate and review it again.', 409);
  }
  let quantity =
    (intent.calculatedReview ? undefined : draft?.quantity) ??
    desiredStock(state, listing, 'current', availableUnits);
  if (intent.trial && quantity !== intent.trial.quantity)
    throw new InputError(
      'The calculated stock changed. Preview the new quantity before trying this listing.',
      409,
    );
  if (intent.orderOnly || intent.reduceOnly) {
    const pickup = marketplace.locations.find((loc) => loc.id === listing.location);
    const observed = pickup?.quantity;
    if (observed != null) quantity = Math.min(quantity, observed);
    else if (phase !== 'prepare') {
      if (pickup?.status !== 'ENABLED')
        throw new InputError(
          'Refresh the listing to verify the pickup location for this shared sale.',
          409,
        );
      if (listing.packSource === 'packages' && marketplace.packageCount !== listing.packSize)
        throw new InputError(
          'Reported package count changed or is unavailable. Review Set of before publishing.',
          409,
        );
      throw new WaitingForListingStock();
    }
  }
  if (!intent.calculatedReview && draft && !draft.edited && availableUnits !== undefined) {
    const availableQuantity = desiredStock(state, listing, 'current', availableUnits);
    if (quantity !== availableQuantity)
      throw new InputError(
        `This review shows ${quantity}. After allowing for unbilled orders, the listing quantity is ${availableQuantity}. Calculate again in Inventory and review the new quantity.`,
        409,
      );
  }
  if (!Number.isSafeInteger(quantity) || quantity < 0 || quantity > marketplaceEditLimits.stock.max)
    throw new InputError(
      `Calculated stock must be a whole number between 0 and ${marketplaceEditLimits.stock.max}.`,
      409,
    );
  if (draft?.edited && quantity > desiredStock(state, listing, 'manual-ceiling'))
    throw new InputError('The edited quantity exceeds the current calculated stock.', 409);
  if (listing.policy === 'limited') {
    if (quantity > (listing.remaining ?? 0))
      throw new InputError('This quantity exceeds the remaining sales allowance.', 409);
    if (state.mode === 'live' && quantity > 0)
      throw new InputError('Positive sales allowances require verified order reconciliation.', 409);
  }
  return { listing, quantity };
}

/** Consume a manual draft at acceptance, and an explicit resume only on confirmation. */
export function activateInventoryIntent(
  state: Snapshot,
  intent: InventoryIntent,
  listing: Listing,
  fallbackTarget?: number,
): void {
  if (intent.trial) return;
  if (intent.draft?.edited) {
    listing.paused = true;
    listing.version++;
  } else if (intent.calculatedReview && intent.draft?.resumeOnPublish) {
    listing.paused = false;
    listing.version++;
  }
  if (intent.draft) state.proposals = state.proposals.filter((row) => row.listingId !== listing.id);
  listing.syncPendingItemVersion = null;
  if (!intent.orderOnly || fallbackTarget === undefined) listing.orderSyncPending = null;
  if (!intent.orderOnly) {
    if (
      fallbackTarget !== undefined &&
      !listing.paused &&
      state.companies.find((c) => c.id === intent.companyId)?.automation
    )
      listing.fallbackSyncQuantity = fallbackTarget;
    else delete listing.fallbackSyncQuantity;
  }
}
