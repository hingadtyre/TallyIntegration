import {
  billingOnlyMapping,
  reservationIssue,
  type Company,
  type Listing,
  type ListingStock,
  type StockItem,
  type VerifiedItemReservations,
} from '../shared/contracts.js';
import { startTrackingMessage } from '../shared/stock-coverage.js';
import { shopOrderCutoff } from './odoo-policy.js';
import { websiteReservation } from './website-reservations.js';
import { availableForMarketplaces } from '../domain/stock-policy.js';
import { desiredStock } from './proposals.js';
import { saleDay } from '../domain/sale-day.js';
import { coverageIssue, readBillingClaims, reservationVersions } from './stock-availability.js';
import { stockConfiguration } from './stock-configuration.js';
import type { Store } from './store.js';
import { hasCurrentTallyObservation, InputError, isRecentObservation } from './validation.js';

const missing =
  'Refresh inventory to verify reservations for every seller sharing this stock item.';

function matchesResumeStock(
  state: ListingStock,
  company: Company,
  item: StockItem,
  observation: VerifiedItemReservations,
) {
  if (
    !company.lastSuccess ||
    !item.observedAt ||
    observation.itemVersion !== item.version ||
    observation.physical !== item.physical ||
    observation.keepBackUnits !== item.keepBackUnits
  )
    return false;
  if (company.stockIssue === 'read-failed')
    return observation.sources?.tallyAt === item.observedAt && !!observation.sources.tallyIssue;
  return !observation.sources && hasCurrentTallyObservation(state, company, item.observedAt);
}

/** Capture one local batch before the draft transaction. No order scans or marketplace work. */
export function savedReservations(...args: Parameters<typeof savedFlipkartReservations>) {
  const [store, state] = args;
  const flipkart = savedFlipkartReservations(...args);
  return (item: StockItem) => {
    const saved = flipkart(item);
    const web = websiteReservation(store.websitePools(), item, state.settings.marketplaceSeconds);
    if (!web) return saved;
    return {
      ...saved,
      units: saved.units + web.units,
      checkedAt: web.checkedAt < saved.checkedAt ? web.checkedAt : saved.checkedAt,
    };
  };
}

export function savedFlipkartReservations(
  store: Store,
  state: ListingStock,
  companyId: string,
  selected: Listing[],
  resumeSellerVerified?: (id: string) => boolean,
) {
  const coverage = store.readStockCoverage(companyId);
  const ctx = stockConfiguration(
    state,
    store.readMarketplaceCatalogue(),
    store.readBilling(),
    companyId,
  );
  const now = Date.now();
  const problem = coverage ? coverageIssue(coverage, ctx.signature, now) : startTrackingMessage;
  const cutoff = coverage?.checkedThrough;
  const through = new Date(now).toISOString();
  const recentScan =
    resumeSellerVerified &&
    cutoff &&
    isRecentObservation(cutoff, state.settings.marketplaceSeconds * 1000) &&
    saleDay(cutoff) === saleDay(through) &&
    ctx.rules.every((rule) => resumeSellerVerified(rule.accountId));
  // Include sales discovered after the saved cutoff, even when a later search omits them.
  const claimsVersion =
    recentScan && readBillingClaims(store, coverage, ctx.rules, through).version;
  const ids = new Set(selected.map((row) => row.itemId).filter((id): id is string => !!id));
  const check = store.readInventoryReservations([...ids])[companyId];
  const inputs = store.readReservationInputs(companyId);
  const participants = new Map<string, Set<string>>();
  for (const listing of ctx.bindings) {
    if (!listing.itemId || !ids.has(listing.itemId) || billingOnlyMapping(listing)) continue;
    const sellers = participants.get(listing.itemId) ?? new Set();
    sellers.add(listing.accountId);
    participants.set(listing.itemId, sellers);
  }
  const versions = coverage && !problem ? reservationVersions(ctx, coverage) : undefined;
  return (item: StockItem) => {
    if (problem) throw new InputError(problem, 409);
    const id = item.id;
    const observation = check?.items[id];
    const issue = reservationIssue(check, id);
    if (issue && !check?.usingSaved?.[id]) throw new InputError(issue, 409);
    const sellers = participants.get(id);
    if (
      !observation ||
      observation.unit !== item.unit ||
      !sellers?.size ||
      observation.evidenceVersion !== versions?.get(id) ||
      (!observation.evidenceVersion && observation.units > 0) ||
      Date.parse(observation.checkedAt) > now
    )
      throw new InputError(missing, 409);
    // Only a complete order scan advances the company cutoff. A failed retry
    // must not make old orders recent, even when saved Tally stock is allowed.
    if (
      resumeSellerVerified &&
      (!recentScan ||
        cutoff !== (observation.calculatedAt ?? observation.checkedAt) ||
        observation.billingEvidenceVersion !== claimsVersion ||
        !matchesResumeStock(state, ctx.company, item, observation))
    )
      throw new InputError(missing, 409);
    // Zero reservations are absent from bySeller. Verify those sellers too, and
    // reject invalidated inputs or a newer partial check without a matching total.
    const sources = observation.sources?.sellers;
    for (const accountId of sellers) {
      const input = inputs[id]?.[accountId];
      const checkedAt = sources
        ? sources.find((row) => row.accountId === accountId)?.checkedAt
        : observation.checkedAt;
      if (!input || input.unit !== item.unit || input.checkedAt !== checkedAt)
        throw new InputError(missing, 409);
    }
    // Mixed checks may include a newly verified sale on top of an older baseline.
    return {
      units: observation.units,
      checkedAt: observation.checkedAt,
      fallback: !!observation.sources,
      ...((observation.sources || observation.orderScanComplete === false) && {
        ordersCheckedThrough: shopOrderCutoff(item, observation) ?? null,
      }),
    };
  };
}

/** A failed poll supplied no new balance. This only defers a confirmed retry,
 * never clears the receipt or supplies evidence for a marketplace write. */
export function offlineRetryCheck(
  store: Store,
  state: ListingStock,
  sellerVerified: (id: string) => boolean,
) {
  const checks = new Map<string, ReturnType<typeof savedReservations>>();
  return (listing: Listing, item: StockItem) => {
    if (listing.observed == null || listing.orderProposalPending || item.physical == null)
      return false;
    try {
      const { companyId } = item;
      let reservations = checks.get(companyId);
      if (!reservations) {
        const ids = new Set(
          state.items.filter((row) => row.companyId === companyId).map((row) => row.id),
        );
        const selected = state.listings.filter((row) => row.itemId && ids.has(row.itemId));
        reservations = savedReservations(store, state, companyId, selected, sellerVerified);
        checks.set(companyId, reservations);
      }
      const saved = reservations(item);
      const available = availableForMarketplaces(item.physical, saved.units, item.keepBackUnits);
      const desired = desiredStock(state, listing, 'current', available, item);
      return (
        saved.fallback &&
        listing.observed <= desired &&
        (!!listing.orderSyncPending || listing.fallbackSyncQuantity === desired)
      );
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      return false;
    }
  };
}

/** Use one consistent local result or let the whole selection share a new company check. */
export function recentResumeReservations(
  store: Store,
  state: ListingStock,
  companyId: string,
  selected: Listing[],
  sellerVerified: (id: string) => boolean,
) {
  const selectedIds = new Set(selected.map((row) => row.id));
  if (
    state.listings.some(
      (row) => selectedIds.has(row.id) && (row.orderProposalPending || row.proposalIssue),
    )
  )
    return;
  const reservations = savedReservations(store, state, companyId, selected, sellerVerified);
  const items = new Map(state.items.map((item) => [item.id, item]));
  try {
    for (const id of new Set(selected.map((row) => row.itemId))) {
      const item = id && items.get(id);
      if (!item) return;
      // Also validate zero-stock items, which ordinary Calculate can skip.
      reservations(item);
    }
    return reservations;
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    return;
  }
}
