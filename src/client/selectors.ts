import { availableForMarketplaces } from '../domain/stock-policy.js';
import {
  reservationIssue,
  calculatedStockMatchesObservation,
  type Listing,
  type Snapshot,
  type StockItem,
  type VerifiedItemReservations,
} from '../shared/contracts.js';

export type StockView = 'all' | 'mapped' | 'low' | 'drafts';
export type StockSort = {
  column: 'name' | 'physical' | 'available';
  direction: 'ascending' | 'descending';
};
export const defaultStockSort: StockSort = { column: 'name', direction: 'ascending' };

/** Use the same saved balance as the Available cell, independent of unsaved previews. */
export function displayedAvailability(
  item: StockItem,
  balance?: VerifiedItemReservations,
  blocked = false,
): number | null {
  if (balance)
    return availableForMarketplaces(balance.physical, balance.units, balance.keepBackUnits);
  if (blocked || item.keepBackPreviousUnit !== undefined || item.physical === null) return null;
  return availableForMarketplaces(item.physical, 0, item.keepBackUnits ?? 0);
}

export function isLowStock(item: StockItem): boolean {
  return item.physical !== null && item.physical <= item.lowStockThreshold;
}

export interface InventoryFilters {
  companyId: string;
  accountId: string;
  query: string;
  brand: string;
  pack: string;
  view?: StockView;
  sort?: StockSort;
}
export interface ItemGroup {
  shop?: import('../shared/odoo.js').ShopRow[];
  item: StockItem;
  listings: Listing[];
}

export function inventoryReviewDraftIds(
  state: Snapshot,
  proposals = new Map(state.proposals.map((draft) => [draft.listingId, draft])),
): Set<string> {
  return new Set(
    state.listings
      .filter((listing) => {
        const draft = proposals.get(listing.id);
        return draft && !calculatedStockMatchesObservation(listing, draft);
      })
      .map((listing) => listing.id),
  );
}

/** A matching child never brings an unmatched sibling into a bulk operation. */
export function inventoryGroups(
  state: Snapshot,
  filters: InventoryFilters,
  reviewDraftIds?: Set<string>,
  shop?: Map<string, import('../shared/odoo.js').ShopRow[]>,
): ItemGroup[] {
  const terms = filters.query.toLocaleLowerCase().match(/\S+/gu) ?? [];
  const drafts =
    !shop && filters.view === 'drafts' ? (reviewDraftIds ?? inventoryReviewDraftIds(state)) : null;
  const byItem = new Map<string, Listing[]>();
  if (!shop)
    for (const listing of state.listings) {
      if (!listing.itemId || listing.accountId !== filters.accountId) continue;
      const siblings = byItem.get(listing.itemId);
      if (siblings) siblings.push(listing);
      else byItem.set(listing.itemId, [listing]);
    }
  const { column, direction } = filters.sort ?? defaultStockSort;
  const sign = direction === 'ascending' ? 1 : -1;
  const check = state.inventoryReservations?.[filters.companyId];
  const groups = state.items
    .filter((item) => item.companyId === filters.companyId)
    .filter((item) => filters.view !== 'low' || isLowStock(item))
    .filter((item) => !filters.brand || item.brand === filters.brand)
    .map((item) => {
      const itemText = `${item.name} ${item.brand} ${item.externalId}`.toLocaleLowerCase();
      const remainingTerms = terms.filter((term) => !itemText.includes(term));
      if (shop) {
        const children = shop.get(item.id) ?? [];
        const matching = children.filter(
          ({ product: p, link, missingFromCatalogue }) =>
            (!(filters.view === 'mapped' || filters.view === 'drafts') || !missingFromCatalogue) &&
            (filters.view !== 'drafts' || !!link?.draft) &&
            (!filters.pack || String(link?.packSize ?? 1) === filters.pack) &&
            remainingTerms.every((t) =>
              [p.name, p.id, p.reference].join(' ').toLocaleLowerCase().includes(t),
            ),
        );
        return {
          item,
          listings: [],
          shop: matching,
          visible:
            matching.length > 0 ||
            (filters.view !== 'mapped' &&
              filters.view !== 'drafts' &&
              !children.length &&
              !filters.pack &&
              !remainingTerms.length),
        };
      }
      const allChildren = byItem.get(item.id) ?? [];
      const listings = allChildren.filter((listing) => {
        if (drafts && !drafts.has(listing.id)) return false;
        if (filters.pack && String(listing.packSize) !== filters.pack) return false;
        if (remainingTerms.length === 0) return true;
        const listingText = `${listing.sku} ${listing.title}`.toLocaleLowerCase();
        return remainingTerms.every((term) => listingText.includes(term));
      });
      return {
        item,
        listings,
        visible:
          listings.length > 0 ||
          (filters.view !== 'mapped' &&
            !drafts &&
            allChildren.length === 0 &&
            remainingTerms.length === 0 &&
            !filters.pack),
      };
    })
    .filter((group) => group.visible);
  if (column === 'name')
    return groups.sort((a, b) => sign * a.item.name.localeCompare(b.item.name));

  const amounts = new Map(
    groups.map(({ item }) => [
      item.id,
      column === 'physical'
        ? item.physical
        : displayedAvailability(
            item,
            check?.items[item.id],
            !!check?.blockers?.[item.id]?.length || !!reservationIssue(check, item.id),
          ),
    ]),
  );
  return groups.sort(({ item: a }, { item: b }) => {
    const left = amounts.get(a.id) ?? null;
    const right = amounts.get(b.id) ?? null;
    if (left === right) return a.name.localeCompare(b.name);
    if (left === null) return 1;
    if (right === null) return -1;
    return sign * (left - right);
  });
}

/** Explicit selections take precedence over filters, within the chosen company/account. */
export function actionScope(
  state: Snapshot,
  filters: InventoryFilters,
  selected: string[],
  filteredGroups?: ItemGroup[],
): string[] {
  if (!selected.length)
    return (filteredGroups ?? inventoryGroups(state, filters)).flatMap((group) =>
      group.listings.map((listing) => listing.id),
    );
  const itemIds = new Set(
    state.items.filter((item) => item.companyId === filters.companyId).map((item) => item.id),
  );
  const valid = new Set(
    state.listings
      .filter(
        (listing) =>
          listing.itemId !== null &&
          itemIds.has(listing.itemId) &&
          listing.accountId === filters.accountId,
      )
      .map((listing) => listing.id),
  );
  const selection = selected.filter((id) => valid.has(id));
  return [...new Set(selection)];
}
