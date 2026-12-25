import { availableForMarketplaces, calculateStock } from '../domain/stock-policy.js';
import { draftStockLimitIssue } from '../shared/marketplace-contracts.js';
import {
  billingOnlyMapping,
  keepBackUnitIssue,
  type Listing,
  type ListingStock,
  type Proposal,
  type Snapshot,
  type StockItem,
} from '../shared/contracts.js';
import { hasCurrentTallyObservation, InputError } from './validation.js';

function tyreFloorEnabled(state: ListingStock, listing: Listing): boolean {
  return listing.tyreFloor ?? state.mode === 'demo';
}

function ruleVersion(state: ListingStock, listing: Listing): string {
  const base = tyreFloorEnabled(state, listing) ? 'flipkart-tyres-v1' : 'complete-packs-v1';
  return listing.tyreAdvertise100 ? base + '+advertise-100-v1' : base;
}

/** Explain a previously configured stock source that now needs the seller's attention. */
export function stockMappingIssue(
  state: ListingStock,
  listing: Listing,
  missingPickup = false,
): string | undefined {
  if (!listing.itemId || listing.sourceScope !== 'company' || !listing.location) return;
  const changedPack =
    listing.packSource === 'packages' &&
    listing.packageCount != null &&
    listing.packageCount !== listing.packSize;
  if (listing.verified && !changedPack && !missingPickup) return;
  const seller = state.accounts.find((account) => account.id === listing.accountId);
  const destination = `${seller?.name ?? listing.accountId}, SKU ${listing.sku}, pickup ${listing.location}`;
  if (changedPack)
    return `The reported package count for ${destination} changed from ${listing.packSize} to ${listing.packageCount}. Review Set of in Inventory and confirm the Tally units per sale.`;
  if (missingPickup || !listing.observedAt)
    return `Flipkart has not verified ${destination}. Check that pickup in Flipkart and refresh this seller's listings in Stockbridge.`;
  return `Review the stock mapping for ${destination} in Inventory. Confirm the pickup, Tally stock item and Set of.`;
}

export function requireStockSource(
  state: ListingStock,
  listing: Listing,
  item = state.items.find((row) => row.id === listing.itemId),
  freshness: 'current' | 'allow-failed-read' | 'saved-draft' = 'current',
): { item: StockItem; physical: number; packSize: number } {
  if (billingOnlyMapping(listing))
    throw new InputError(
      'Confirm the stock source in Inventory before calculating stock for this listing.',
    );
  if (!item || item.id !== listing.itemId || item.physical === null || !item.observedAt)
    throw new InputError('Refresh valid source stock before calculating.');
  if (item.keepBackPreviousUnit !== undefined) throw new InputError(keepBackUnitIssue, 409);
  const mappingIssue = stockMappingIssue(state, listing);
  if (mappingIssue) throw new InputError(mappingIssue);
  if (!listing.verified || !listing.packSize)
    throw new InputError('Verify the mapping and pack size first.');
  if (
    listing.packSource === 'packages' &&
    (!listing.packageAvailable || listing.packageCount !== listing.packSize)
  )
    throw new InputError(
      'Refresh the reported package count and review Set of before calculating.',
    );
  const company = state.companies.find((row) => row.id === item.companyId);
  if (
    !hasCurrentTallyObservation(state, company, item.observedAt) &&
    !(freshness !== 'current' && company?.lastSuccess && company.stockIssue === 'read-failed') &&
    !(
      freshness === 'saved-draft' &&
      company?.lastSuccess &&
      !company.stockIssue &&
      Date.parse(item.observedAt) <= Date.now()
    )
  ) {
    throw new InputError('Tally stock is stale. Refresh before reviewing changes.');
  }
  return { item, physical: item.physical, packSize: listing.packSize };
}

/** A failed stock read needs a checked calculation even when its saved balance is zero. */
export function needsStockEvidence(
  state: ListingStock,
  listing: Listing,
  item?: StockItem,
): boolean {
  const source = requireStockSource(state, listing, item, 'allow-failed-read');
  const company = state.companies.find((entry) => entry.id === source.item.companyId);
  return (
    !!listing.orderProposalPending ||
    company?.stockIssue === 'read-failed' ||
    desiredStock(state, listing, 'current', undefined, source.item) > 0
  );
}

function calculationFreshness(availableUnits?: number) {
  return availableUnits === undefined ? 'current' : 'allow-failed-read';
}

export function desiredStock(
  state: ListingStock,
  listing: Listing,
  policy: 'current' | 'manual-ceiling' = 'current',
  availableUnits?: number,
  item?: StockItem,
): number {
  const source = requireStockSource(state, listing, item, calculationFreshness(availableUnits));
  return stockFromSource(state, listing, source, policy, availableUnits);
}

function stockFromSource(
  state: ListingStock,
  listing: Listing,
  source: ReturnType<typeof requireStockSource>,
  policy: 'current' | 'manual-ceiling',
  availableUnits?: number,
) {
  // Manual Inventory edits retain their original upper bound from Tally. Overriding
  // the lower, verified keep-back availability requires a separate confirmation.
  const manualCeiling = policy === 'manual-ceiling';
  const physical = manualCeiling
    ? source.physical
    : (availableUnits ?? availableForMarketplaces(source.physical, 0, source.item.keepBackUnits));
  return calculateStock({
    physical,
    packSize: source.packSize,
    tyreFloor: tyreFloorEnabled(state, listing),
    tyreAdvertise100: !manualCeiling && listing.tyreAdvertise100,
    policy: manualCeiling
      ? { mode: 'auto', remaining: null }
      : { mode: listing.policy, remaining: listing.remaining },
  }).desired;
}

export function prepareProposal(
  state: ListingStock,
  listing: Listing,
  editedQuantity?: number,
  availableUnits?: number,
): Proposal {
  const source = requireStockSource(
    state,
    listing,
    undefined,
    calculationFreshness(availableUnits),
  );
  const calculated = stockFromSource(state, listing, source, 'current', availableUnits);
  return proposal(state, listing, source.item, calculated, editedQuantity);
}

export function prepareSavedProposal(
  state: ListingStock,
  listing: Listing,
  reservations: (item: StockItem) => { units: number; checkedAt: string; fallback: boolean },
) {
  const source = requireStockSource(state, listing, undefined, 'saved-draft');
  const { item, physical } = source;
  const company = state.companies.find((row) => row.id === item.companyId);
  const tallyAt = item.observedAt!;
  if (!Number.isFinite(Date.parse(tallyAt)) || Date.parse(tallyAt) > Date.now())
    throw new InputError('Refresh valid source stock before calculating.');
  const fallback = !!company?.stockIssue || state.connection.tally !== 'online';
  // Orders can only reduce availability. A current zero needs no order evidence.
  if (
    !listing.orderProposalPending &&
    hasCurrentTallyObservation(state, company, tallyAt) &&
    stockFromSource(state, listing, source, 'current') === 0
  )
    return { draft: proposal(state, listing, item, 0), inputs: { tallyAt, fallback } };
  const saved = reservations(item);
  const available = availableForMarketplaces(physical, saved.units, item.keepBackUnits);
  const calculated = stockFromSource(state, listing, source, 'current', available);
  return {
    draft: proposal(state, listing, item, calculated),
    inputs: { tallyAt, ordersAt: saved.checkedAt, fallback: fallback || saved.fallback },
  };
}

function proposal(
  state: ListingStock,
  listing: Listing,
  item: StockItem,
  calculated: number,
  editedQuantity?: number,
): Proposal {
  const quantity = editedQuantity ?? calculated;
  const issue = draftStockLimitIssue(quantity);
  if (issue) throw new InputError(issue);
  return {
    listingId: listing.id,
    quantity,
    calculated,
    edited: editedQuantity !== undefined,
    itemVersion: item.version,
    listingVersion: listing.version,
    ruleVersion: ruleVersion(state, listing),
    createdAt: new Date().toISOString(),
    stale: false,
  };
}

export function isStaleProposal(
  state: ListingStock,
  draft: Proposal,
  listing = state.listings.find((row) => row.id === draft.listingId),
  item = state.items.find((row) => row.id === listing?.itemId),
): boolean {
  return (
    draft.stale ||
    draftStockLimitIssue(draft.quantity) !== null ||
    !listing ||
    !item ||
    draft.itemVersion !== item.version ||
    draft.listingVersion !== listing.version ||
    draft.ruleVersion !== ruleVersion(state, listing)
  );
}

/** Save the need for fresh order and bill evidence, including for paused listings. */
export function queueOrderProposal(state: Snapshot, listing: Listing) {
  if (state.proposals.some((draft) => draft.listingId === listing.id)) return;
  listing.orderProposalPending = true;
}

export function invalidateReservationDrafts(state: Snapshot, itemIds: Set<string>): void {
  const destinations = new Set(
    state.listings.filter((row) => row.itemId && itemIds.has(row.itemId)).map((row) => row.id),
  );
  for (const draft of state.proposals) {
    if (!draft.edited && destinations.has(draft.listingId)) draft.stale = true;
  }
}

export function describeReviewPolicy(listing: Listing, draft?: Proposal): string {
  let sync = listing.paused ? 'Keep Tally sync paused' : 'Auto';
  if (!listing.paused && draft?.edited) sync = 'Pause Tally sync';
  if (listing.paused && draft?.resumeOnPublish) sync = 'Resume Tally sync';
  if (listing.policy !== 'limited') return sync;
  const allowance = `${listing.remaining} ${listing.remaining === 1 ? 'sale' : 'sales'} remaining`;
  return sync === 'Auto'
    ? `Limited sales · ${listing.remaining} remaining`
    : `${sync} · ${allowance}`;
}
