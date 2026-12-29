import type { MarketplaceKeepBackReview } from './marketplace-contracts.js';

export type PolicyMode = 'auto' | 'limited';
export interface Company {
  id: string;
  name: string;
  automation: boolean;
  source: 'tally' | 'demo';
  lastSuccess: string | null;
  stockTrackingFrom?: string;
  stockIssue?: 'read-failed' | 'unloaded' | 'not-checked';
  missedByConnector?: boolean;
  reservationCheckOnOpen?: string;
  checkingReservations?: boolean;
}
export interface StockItem {
  id: string;
  companyId: string;
  externalId: string;
  name: string;
  brand: string;
  unit: string;
  physical: number | null;
  observedAt: string | null;
  version: number;
  lowStockThreshold: number;
  /** Tally base units the seller keeps out of calculated marketplace stock. */
  keepBackUnits: number;
  /** A positive amount awaiting unit confirmation. An empty string means the original unit is unknown. */
  keepBackPreviousUnit?: string;
}
export const keepBackUnitIssue =
  "In Inventory, confirm the quantity to keep back in the item's current Tally unit.";
export interface SellerAccount {
  id: string;
  marketplace: 'flipkart';
  name: string;
  status: 'not-connected' | 'demo';
  /** Last successful catalogue import for this seller. */
  lastRefreshedAt?: string | null;
  lastRefreshFailed?: boolean;
  connectionCheckedAt?: string | null;
  connectionCheckFailed?: boolean;
}
export const reservationCheckMaxAgeMs = 120_000;

/** Latest reservation calculation for this stock item, in Tally base units. */
export interface ItemReservations {
  /** Dashboard projection only. The persisted seller check excludes Odoo. */
  website?: {
    websiteOnly?: boolean;
    checkIssue?: string;
    units: number;
    checkedAt?: string;
    shops?: import('./odoo.js').ShopContribution[];
  };
  itemVersion: number;
  physical: number;
  checkedAt: string;
  units: number;
  bySeller: { accountId: string; units: number }[];
  /** A mixed calculation retains the original successful times for its inputs. */
  calculatedAt?: string;
  /** A partial order scan cannot refresh the cutoff for another marketplace. */
  orderScanComplete?: boolean;
  sources?: {
    tallyAt: string;
    tallyIssue?: string;
    sellers: { accountId: string; checkedAt: string; issue?: string }[];
  };
}
export interface SavedReservationInput {
  checkedAt: string;
  unit: string;
  units: number;
  /** An upgraded item observation may only have recorded the seller's total. */
  orders?: Record<string, number>;
}
export type ReservationInputs = Record<string, Record<string, SavedReservationInput>>;
/** One seller's net contribution for a marketplace order, across its order items. */
export interface ReservedOrder {
  accountId: string;
  orderId: string;
  units: number;
}
/** Identified orders preventing a new balance, separate from the last verified result. */
export interface ReservationBlocker {
  accountId: string;
  orderId: string;
  reason: string;
}
/** Counts from one attempt. Older snapshots can include saved items in mappedIssues. */
export interface ReservationCheckSummary {
  verified: number;
  saved: number;
  mappedIssues: number;
  unmappedUnknown: number;
}
/** Display history keeps the Tally unit and keep-back from the same verification. */
export interface VerifiedItemReservations extends ItemReservations {
  /** Older seller totals can include units with no attributable order ID. */
  reservedOrders?: ReservedOrder[];
  /** Orders and manual bill assignments reconciled in this calculation. */
  evidenceVersion?: string;
  /** Archived Order matching evidence checked across participating sellers. */
  billingEvidenceVersion?: string;
  unit: string;
  keepBackUnits: number;
}
export interface InventoryReservationCheck {
  items: Record<string, VerifiedItemReservations>;
  issues: Record<string, string>;
  blockers?: Record<string, ReservationBlocker[]>;
  summary?: ReservationCheckSummary;
  /** The latest attempt calculated this item successfully using older inputs. */
  usingSaved?: Record<string, true>;
  error?: string;
  attemptedAt?: string;
  /** Latest successful order search across participating sellers, independent of Tally. */
  ordersCheckedThrough?: string;
  /** Original order cutoff for the latest full check that verified every company item. */
  lastSuccessfulAt?: string;
  latestWholeCheckFailed?: boolean;
}

export const reservationInputsChanged =
  'Stock, orders or billing setup changed during this check. Wait for the refresh to finish, then calculate again.';

export function reservationIssue(check: InventoryReservationCheck | undefined, itemId: string) {
  if (!check) return undefined;
  const observation = check.items[itemId];
  const checkedAt = observation?.calculatedAt ?? observation?.checkedAt;
  return (
    check.issues[itemId] ||
    (checkedAt && check.attemptedAt && checkedAt > check.attemptedAt ? undefined : check.error)
  );
}
/** Token issuance is not verification of seller identity, listings or publication access. */
export interface FlipkartConnectionStatus {
  state: 'not-configured' | 'verified' | 'needs-attention' | 'unavailable';
  checkedAt: string | null;
  expiresAt: string | null;
  applicationIdHint: string | null;
  message: string;
}
export interface Listing {
  /** Read-only identifiers from this destination's last successful catalogue import. */
  productId?: string;
  marketplaceListingId?: string;
  /** Public product page supplied by Flipkart for the matched listing. */
  productUrl?: string;
  /** Read-only status of automatic publication for this destination. */
  automationStatus?: string;
  /** A tracked order needs a stock check, even when the seller has saved a manual draft. */
  orderProposalPending?: boolean;
  /** Reason a verified proposed quantity is pending or unavailable. */
  proposalIssue?: string;
  /** A Tally balance change still awaiting dispatch for this destination. */
  syncPendingItemVersion?: number | null;
  /** A verified order queued a decrease check for this shared stock item. */
  orderSyncPending?: string | null;
  /** Last full-sync target sent with a carried-forward input, awaiting reconciliation. */
  fallbackSyncQuantity?: number;
  id: string;
  accountId: string;
  sku: string;
  title: string;
  location: string;
  /** Marketplace identity for a mapping created before Flipkart supplied a location. */
  skuMappingId?: string;
  pickupChoices?: string[];
  itemId: string | null;
  packSize: number | null;
  packEvidence: string;
  packSource?: 'packages' | 'manual' | null;
  packageCount?: number | null;
  packageObservedAt?: string | null;
  packageAvailable?: boolean;
  packConfirmedAt?: string | null;
  sourceScope?: 'company' | null;
  tyreFloor?: boolean;
  /** Advertise exactly 100 when at least five complete sets can be supplied. */
  tyreAdvertise100?: boolean;
  verified: boolean;
  observed: number | null;
  observedAt: string | null;
  policy: PolicyMode;
  remaining: number | null;
  paused: boolean;
  version: number;
}
export interface Proposal {
  /** The seller explicitly calculated this paused destination for a reviewed resume. */
  resumeOnPublish?: boolean;
  /** Read-only reason a calculated proposal needs attention in the current Inventory snapshot. */
  reviewProblem?: string;
  listingId: string;
  quantity: number;
  calculated: number;
  edited: boolean;
  itemVersion: number;
  listingVersion: number;
  ruleVersion: string;
  createdAt: string;
  stale: boolean;
}

/** A saved comparison for Inventory review. Manual instructions can change sync policy at the same quantity. */
export function calculatedStockMatchesObservation(listing: Listing, draft?: Proposal): boolean {
  return (
    !!draft &&
    !draft.edited &&
    !(listing.paused && draft.resumeOnPublish) &&
    !draft.stale &&
    !draft.reviewProblem &&
    !listing.proposalIssue &&
    !listing.orderProposalPending &&
    !!listing.observedAt &&
    listing.observed === draft.quantity
  );
}

export interface DraftEditBaseline {
  listingVersion: number;
  previousManualQuantity: number | null;
}
export type InventoryDraftAction = 'calculate' | 'resume' | 'zero';
export interface CalculationRow {
  listingId: string;
  status: 'ready' | 'preserved' | 'blocked' | 'skipped-paused';
  reason?: string;
  fix?: 'pack';
  inputs?: { tallyAt: string; ordersAt?: string; fallback: boolean };
}
/** Per-row results belong to the draft command that requested them. */
export interface CalculationResult extends Snapshot {
  calculation: CalculationRow[];
}
export interface InventoryRefreshResult extends Snapshot {
  refresh: { message: string; partial: boolean; backgroundId?: string };
}
export interface InventoryRefreshProgress {
  id: string;
  pending: boolean;
  message: string;
  partial: boolean;
}
export interface Activity {
  id: string;
  at: string;
  level: 'info' | 'warning' | 'error';
  operation: string;
  message: string;
  companyId?: string;
  listingId?: string;
}
export interface Settings {
  tallyUrl: string;
  tallySeconds: number;
  marketplaceSeconds: number;
  catalogSeconds: number;
  backupFolder: string;
}
export interface ConnectionStatus {
  tally: 'not-checked' | 'online' | 'offline';
  message: string;
  lastChecked: string | null;
  nextPoll: string | null;
}
export interface Snapshot {
  preferenceScope?: string;
  shops?: import('./odoo.js').ShopSummary[];
  inventoryRefreshes?: InventoryRefreshProgress[];
  /** Current status of the designated PC, independent of the last Tally check. */
  connectorStatus?: 'online' | 'offline' | 'update-required';
  connectorUnavailable?: boolean;
  hosted?: boolean;
  needsComputer?: boolean;
  hostedReadOnly?: boolean;
  viewer?: boolean;
  inventoryReservations?: Record<string, InventoryReservationCheck>;
  mode: 'live' | 'demo';
  publishingEnabled: boolean;
  companies: Company[];
  items: StockItem[];
  accounts: SellerAccount[];
  listings: Listing[];
  proposals: Proposal[];
  activity: Activity[];
  settings: Settings;
  connection: ConnectionStatus;
}
/** Stock inputs without activity. Listing-only checks may limit items to those with mappings. */
export type ListingStock = Pick<
  Snapshot,
  'mode' | 'companies' | 'items' | 'accounts' | 'listings' | 'proposals' | 'settings' | 'connection'
>;

export interface ReviewRow {
  keepBackWarning?: MarketplaceKeepBackReview;
  /** Whether the destination was paused when the seller opened this review. */
  paused?: boolean;
  /** The reviewed row has a saved proposal that the seller can discard. */
  canDiscard?: boolean;
  listingId: string;
  sku: string;
  account: string;
  marketplace?: SellerAccount['marketplace'];
  location: string;
  quantity: number | null;
  observed: number | null;
  policy: string;
  stale: boolean;
  problem: string | null;
}
export interface Review {
  id: string;
  companyId: string;
  createdAt: string;
  rows: ReviewRow[];
  /** Calculated destinations omitted because they already matched when the review was prepared. */
  matchedCount?: number;
  publishingEnabled: boolean;
}
export interface InventoryPublishRow {
  /** Previously published fallback inputs still lead to the same target. */
  unchangedCalculation?: true;
  listingId: string;
  sku: string;
  status: 'confirmed' | 'unchanged' | 'blocked' | 'failed' | 'uncertain';
  waitingFor?: 'listing' | 'confirmation';
  message: string;
  /** A changed calculated quantity saved for a fresh, listing-scoped review. */
  latestQuantity?: number;
}
export interface InventoryPublishProgress {
  current: number;
  total: number;
}

export interface InventoryPublishResult {
  rows: InventoryPublishRow[];
}
export interface MappingInput {
  listingId: string;
  pickupLocation?: string;
  itemId: string;
  orderSource?: {
    companyId: string;
    accountId: string;
    listingId: string;
    locationId: string;
    orderItemId?: string;
  };
  keepPaused?: boolean;
  expectedUnit?: string;
  confirmPackEvidence: boolean;
  /** The confirmed stock item and Set of supplied this pickup's previously tracked orders. */
  confirmTrackedOrderPack?: boolean;
  expectedStockTrackingFrom?: string | null;
  packSource?: 'packages' | 'manual';
  packSize?: number;
  listingVersion?: number;
  sourceScope?: 'company' | null;
  tyreFloor?: boolean;
  tyreAdvertise100?: boolean;
}

/** A seller confirmed the conversion for billing while leaving the stock source unconfirmed. */
export function billingOnlyMapping(listing: Listing): boolean {
  return (
    listing.sourceScope === null &&
    !!listing.packSource &&
    !!listing.packConfirmedAt &&
    !!listing.skuMappingId &&
    !!listing.location
  );
}
