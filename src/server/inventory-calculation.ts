import type { CalculationRow, Listing, ListingStock } from '../shared/contracts.js';
import { draftStockLimitIssue } from '../shared/marketplace-contracts.js';
import { startTrackingMessage } from '../shared/stock-coverage.js';
import { recordActivity } from './activity.js';
import { hasObservedStockPickup } from './marketplace-catalog.js';
import type { MarketplaceService } from './marketplace-service.js';
import {
  desiredStock,
  isStaleProposal,
  needsStockEvidence,
  prepareProposal,
  prepareSavedProposal,
  requireStockSource,
  stockMappingIssue,
} from './proposals.js';
import type { Store } from './store.js';
import { InputError } from './validation.js';

type CheckedStock = Awaited<ReturnType<MarketplaceService['availableStock']>>;
type ItemEvidence = Map<string, CheckedStock | InputError>;

export function proposalInputs(state: ListingStock, listing: Listing): string {
  const draft = state.proposals.find((proposal) => proposal.listingId === listing.id);
  return JSON.stringify([
    listing.version,
    listing.itemId,
    state.items.find((item) => item.id === listing.itemId)?.version,
    // Reading orders for this calculation can itself mark the old quantity stale.
    // The verified source and every seller-editable draft input are still checked.
    draft && { ...draft, stale: undefined },
  ]);
}

/** An unavailable item can block several pack sizes. A company-wide order check is shared. */
export async function checkCalculationStock(
  state: ListingStock,
  listings: Listing[],
  readItem: (id: string) => Promise<CheckedStock>,
  explicit = false,
): Promise<ItemEvidence> {
  const sources: ItemEvidence = new Map();
  for (const listing of listings) {
    const itemId = listing.itemId!;
    const edited = state.proposals.some((p) => p.listingId === listing.id && p.edited);
    if (sources.has(itemId) || (!explicit && edited && !listing.orderProposalPending)) continue;
    // An invalid pack belongs to this listing. Another pack of the same item can still qualify.
    try {
      // Resume sync also refreshes the item's displayed reservations when Tally
      // alone already proves zero packs. A background zero needs no extra source read.
      if (!needsStockEvidence(state, listing) && !explicit) continue;
    } catch (error) {
      if (error instanceof InputError) continue;
      throw error;
    }
    try {
      sources.set(itemId, await readItem(itemId));
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      sources.set(itemId, error);
    }
  }
  return sources;
}

function calculationAvailability(state: ListingStock, listing: Listing, sources?: ItemEvidence) {
  if (!sources) {
    if (listing.orderProposalPending) throw new InputError(startTrackingMessage, 409);
    return undefined;
  }
  if (!needsStockEvidence(state, listing)) return undefined;
  const source = sources.get(listing.itemId!);
  if (source instanceof InputError) throw source;
  if (!source)
    throw new InputError(
      listing.paused
        ? 'The available stock changed. Choose Resume sync again.'
        : 'The available stock changed. Calculate again.',
      409,
    );
  return source.available;
}

function missingPickupIssues(store: Store, state: ListingStock, selected: Listing[]) {
  const issues = new Map<string, string>();
  const mapped = selected.filter((row) => row.sourceScope === 'company' && row.location);
  if (!mapped.length) return issues;
  const offers = new Map(
    store
      .readMarketplace()
      .listings.map((offer) => [JSON.stringify([offer.accountId, offer.sku]), offer]),
  );
  for (const row of mapped) {
    const offer = offers.get(JSON.stringify([row.accountId, row.sku]));
    if (offer && !hasObservedStockPickup(row, offer)) {
      const issue = stockMappingIssue(state, row, true);
      if (issue) issues.set(row.id, issue);
    }
  }
  return issues;
}

export function saveCalculation(
  store: Store,
  initial: ListingStock,
  companyId: string,
  selected: Listing[],
  options: {
    zero?: boolean;
    strict?: boolean;
    sources?: ItemEvidence;
    savedReservations?: Parameters<typeof prepareSavedProposal>[2];
    refreshStale?: boolean;
    explicit?: 'calculate' | 'resume';
    sellerDecisionCurrent?: (listingId: string) => boolean;
  } = {},
): CalculationRow[] {
  // These guards reread SQLite. Verify before taking the snapshot write lock.
  for (const [itemId, source] of options.sources ?? []) {
    if (source instanceof InputError) continue;
    try {
      source.verify();
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      options.sources?.set(itemId, error);
    }
  }
  const pickupIssues = missingPickupIssues(store, initial, selected);
  const unchanged: CalculationRow[] = [];
  if (options.refreshStale) {
    // The scheduled order check often sees the same evidence. Leave the store
    // and outstanding reviews alone when no quantity or displayed status changed.
    selected = selected.filter((listing) => {
      const previous = initial.proposals.find((draft) => draft.listingId === listing.id);
      if ((!previous || previous.edited) && !listing.orderProposalPending) return false;
      try {
        const issue = pickupIssues.get(listing.id);
        if (issue) throw new InputError(issue, 409);
        const available = calculationAvailability(initial, listing, options.sources);
        if (listing.orderProposalPending) return true;
        const draft = prepareProposal(initial, listing, undefined, available);
        if (
          !previous ||
          isStaleProposal(initial, previous) ||
          listing.proposalIssue ||
          draft.quantity !== previous.quantity ||
          draft.calculated !== previous.calculated
        )
          return true;
        unchanged.push({ listingId: listing.id, status: 'ready' });
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        if (
          (previous && !previous.edited && !previous.stale) ||
          listing.proposalIssue !== error.message
        )
          return true;
        unchanged.push({ listingId: listing.id, status: 'blocked', reason: error.message });
      }
      return false;
    });
    if (!selected.length) return unchanged;
  }
  return store.update((state) => {
    const rows: CalculationRow[] = [...unchanged];
    for (const original of selected) {
      const listing = state.listings.find((row) => row.id === original.id);
      const sameInputs =
        listing &&
        (!options.sellerDecisionCurrent || options.sellerDecisionCurrent(listing.id)) &&
        (!options.refreshStale || !original.orderProposalPending || listing.orderProposalPending) &&
        proposalInputs(initial, original) === proposalInputs(state, listing);
      try {
        if (!sameInputs) {
          // Another action owns the new draft or mapping. A later pass can inspect it.
          if (options.refreshStale) continue;
          throw new InputError(
            options.explicit === 'resume'
              ? 'Stock, setup or a selected draft changed during calculation. Choose Resume sync again.'
              : 'Stock, setup or a selected draft changed during calculation. Calculate again.',
            409,
          );
        }
        const pickupIssue = pickupIssues.get(listing.id);
        if (pickupIssue) throw new InputError(pickupIssue, 409);
        const edited =
          !options.zero && state.proposals.find((p) => p.listingId === listing.id && p.edited);
        if (edited && !options.explicit) {
          requireStockSource(state, listing);
          const limitIssue = draftStockLimitIssue(edited.quantity);
          if (limitIssue) throw new InputError(limitIssue);
          if (listing.orderProposalPending) {
            calculationAvailability(state, listing, options.sources);
            delete listing.orderProposalPending;
            delete listing.proposalIssue;
          }
          if (isStaleProposal(state, edited)) {
            rows.push({
              listingId: listing.id,
              status: 'blocked',
              reason:
                'Your edited draft was kept. Stock or setup changed. Check and save the quantity again.',
            });
          } else {
            rows.push({ listingId: listing.id, status: 'preserved' });
          }
          continue;
        }
        // A positive resume needs verified availability, including for workspaces
        // with a saved issue from a previous version's immediate unlock.
        if (
          !options.zero &&
          !options.sources &&
          !options.savedReservations &&
          state.mode === 'live' &&
          (options.explicit === 'resume' ||
            (!state.proposals.some((draft) => draft.listingId === listing.id) &&
              listing.proposalIssue)) &&
          desiredStock(state, listing) > 0
        )
          throw new InputError(startTrackingMessage, 409);
        const saved =
          options.savedReservations &&
          prepareSavedProposal(state, listing, options.savedReservations);
        const draft =
          saved?.draft ??
          prepareProposal(
            state,
            listing,
            options.zero ? 0 : undefined,
            options.zero ? undefined : calculationAvailability(state, listing, options.sources),
          );
        const previous = state.proposals.find((p) => p.listingId === listing.id);
        if (
          !draft.edited &&
          listing.paused &&
          (options.explicit === 'resume' ||
            (previous?.resumeOnPublish && previous.listingVersion === listing.version))
        )
          draft.resumeOnPublish = true;
        if (
          options.refreshStale &&
          previous &&
          previous.quantity === draft.quantity &&
          previous.calculated === draft.calculated &&
          previous.itemVersion === draft.itemVersion &&
          previous.listingVersion === draft.listingVersion &&
          previous.ruleVersion === draft.ruleVersion
        ) {
          previous.stale = false;
        } else {
          state.proposals = [...state.proposals.filter((p) => p.listingId !== listing.id), draft];
        }
        if (!options.zero) delete listing.orderProposalPending;
        if (!listing.orderProposalPending) delete listing.proposalIssue;
        rows.push({
          listingId: listing.id,
          status: 'ready',
          ...(saved && { inputs: saved.inputs }),
        });
      } catch (error) {
        if (!(error instanceof InputError) || options.strict) throw error;
        if (sameInputs && options.explicit === 'resume') {
          // A failed resume has no verified quantity to review. Never remove a
          // replacement draft saved by another window while the check was running.
          state.proposals = state.proposals.filter((draft) => draft.listingId !== listing.id);
          listing.proposalIssue = error.message;
        } else if (sameInputs) {
          const draft = state.proposals.find((p) => p.listingId === listing.id);
          if (draft && !draft.edited) draft.stale = true;
          if (draft?.stale || listing.proposalIssue || listing.orderProposalPending)
            listing.proposalIssue = error.message;
        }
        const needsPack =
          listing &&
          listing.itemId === original.itemId &&
          !pickupIssues.has(listing.id) &&
          (!listing.verified ||
            !listing.packSize ||
            (listing.packSource === 'packages' &&
              (!listing.packageAvailable || listing.packageCount !== listing.packSize)));
        rows.push({
          listingId: original.id,
          status: 'blocked',
          reason: error.message,
          ...(needsPack && { fix: 'pack' as const }),
        });
      }
    }
    if (options.refreshStale) return rows;
    const blocked = rows.filter((row) => row.status === 'blocked').length;
    recordActivity(
      state,
      options.zero ? 'zero-draft' : (options.explicit ?? 'calculate'),
      `${rows.length - blocked} drafts prepared. ${blocked} listings need attention.`,
      { companyId, level: blocked ? 'warning' : 'info' },
    );
    return rows;
  });
}
