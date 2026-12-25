import {
  billingOnlyMapping,
  reservationIssue,
  type Listing,
  type ListingStock,
  type StockItem,
} from '../shared/contracts.js';
import { startTrackingMessage } from '../shared/stock-coverage.js';
import { coverageIssue, reservationVersions } from './stock-availability.js';
import { stockConfiguration } from './stock-configuration.js';
import type { Store } from './store.js';
import { InputError } from './validation.js';

const missing =
  'Refresh inventory to verify reservations for every seller sharing this stock item.';

/** Capture one local batch before the draft transaction. No order scans or marketplace work. */
export function savedReservations(
  store: Store,
  state: ListingStock,
  companyId: string,
  selected: Listing[],
) {
  const coverage = store.readStockCoverage(companyId);
  const ctx = stockConfiguration(state, store.readMarketplace(), store.readBilling(), companyId);
  const now = Date.now();
  const problem = coverage ? coverageIssue(coverage, ctx.signature, now) : startTrackingMessage;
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
    };
  };
}
