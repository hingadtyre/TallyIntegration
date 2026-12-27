import type { FlipkartBillingOrder } from '../adapters/flipkart-billing.js';
import { billingOnlyMapping, type Listing, type ListingStock } from '../shared/contracts.js';
import type { StockCoverageOrder } from '../shared/stock-coverage.js';
import type { BillingData } from './storage/billing-records.js';
import type { MarketplaceData } from './storage/marketplace-records.js';
import { fingerprint } from './billing-matcher.js';
import { hasConfirmedPickup } from './marketplace-catalog.js';
import { requireCompany } from './validation.js';

export function stockConfiguration(
  state: ListingStock,
  market: Pick<MarketplaceData, 'accounts' | 'listings'>,
  billing: BillingData,
  companyId: string,
  signatureScope: 'company' | 'legacy-company' | 'legacy-shared-seller' = 'company',
) {
  const company = requireCompany(state, companyId);
  const items = new Map(state.items.map((item) => [item.id, item]));
  const rules = billing.rules.filter((r) => r.companyId === companyId);
  const accounts = [
    ...new Set([
      ...rules.map((r) => r.accountId),
      ...state.listings
        .filter((l) => items.get(l.itemId ?? '')?.companyId === companyId)
        .map((l) => l.accountId),
    ]),
  ].sort();
  const bindings = state.listings.filter((l) => l.itemId && accounts.includes(l.accountId));
  const catalogue = new Map<string, typeof market.listings>();
  for (const remote of market.listings) {
    const key = JSON.stringify([remote.accountId, remote.sku]);
    const entries = catalogue.get(key) ?? [];
    entries.push(remote);
    catalogue.set(key, entries);
  }
  // Only source identities and conversion rules belong in the baseline. Ordinary
  // stock, listing metadata and refresh times can change on every poll.
  const mappingKeys: string[] = [];
  const billingOnlyKeys: string[] = [];
  const mappingObservations = new Map<string, string>();
  const mappedOffers = new Map<string, typeof market.listings>();
  for (const l of bindings) {
    const item = items.get(l.itemId!)!;
    const offers = catalogue.get(JSON.stringify([l.accountId, l.sku])) ?? [];
    const remote = offers.filter((r) =>
      l.skuMappingId ? r.id === l.skuMappingId : r.locations.some((loc) => loc.id === l.location),
    );
    const source = [
      l.id,
      l.accountId,
      l.sku,
      l.location,
      l.itemId,
      item?.companyId,
      item?.externalId,
      item?.unit,
      l.packSize,
      l.packSource,
    ];
    const legacyKey = JSON.stringify([
      ...source,
      l.packConfirmedAt,
      l.sourceScope,
      l.verified,
      remote.map((r) => JSON.stringify([r.id, r.productId, r.sellerId])).sort(),
    ]);
    if (signatureScope === 'company') {
      const identities = offers.filter((r) => !l.skuMappingId || r.id === l.skuMappingId);
      mappedOffers.set(l.id, identities);
      // Catalogue import retains absent offers. A pickup or package observation may
      // disappear without changing the seller's stock source or units per sale.
      mappingObservations.set(
        l.id,
        JSON.stringify([
          l.id,
          l.verified,
          l.packConfirmedAt,
          l.packSource === 'packages' && [l.packageAvailable, l.packageCount],
          identities
            .map((r) =>
              JSON.stringify([
                r.id,
                r.sellerId,
                !!r.observedAt,
                r.locations.find((loc) => loc.id === l.location)?.status,
                hasConfirmedPickup(l, r),
              ]),
            )
            .sort(),
        ]),
      );
      if (!billingOnlyMapping(l) && item?.companyId === company.id)
        mappingKeys.push(
          JSON.stringify([
            ...source,
            l.sourceScope,
            identities.map((r) => JSON.stringify([r.id, r.productId])).sort(),
          ]),
        );
    } else if (
      !billingOnlyMapping(l) &&
      (item?.companyId === company.id || signatureScope === 'legacy-shared-seller')
    ) {
      mappingKeys.push(legacyKey);
    }
    if (billingOnlyMapping(l)) billingOnlyKeys.push(legacyKey);
  }
  const signature = fingerprint([
    ...(signatureScope === 'company'
      ? ['company-stock-v3']
      : signatureScope === 'legacy-company'
        ? ['company-stock-v2']
        : []),
    company.id,
    state.settings.tallyUrl,
    accounts.map((id) => [id, market.accounts.find((a) => a.id === id)?.sellerId]),
    rules.map((r) => JSON.stringify([r.accountId, r.ledgerId, r.field, r.reference])).sort(),
    mappingKeys.sort(),
  ]);
  // Billing-only mappings can identify competing claims for a shared seller. Stock
  // pickups supplied by another company cannot change the checks against these books.
  const reviewBindings =
    signatureScope === 'company'
      ? bindings.filter(
          (l) => items.get(l.itemId!)?.companyId === company.id || billingOnlyMapping(l),
        )
      : bindings;
  const reviewState = fingerprint([
    ...(signatureScope === 'company'
      ? [reviewBindings.map((l) => mappingObservations.get(l.id)!).sort()]
      : []),
    billingOnlyKeys.sort(),
    billing.links
      .filter((link) => link.companyId === companyId || accounts.includes(link.accountId))
      .map((link) => JSON.stringify(link))
      .sort(),
    reviewBindings
      .filter((l) => l.packSource === 'packages')
      .map((l) => JSON.stringify([l.id, l.packageAvailable, l.packageCount]))
      .sort(),
  ]);
  return {
    state,
    company,
    market,
    billing,
    accounts,
    rules,
    items,
    bindings,
    mappedOffers,
    mappingObservations,
    signature,
    reviewState,
  };
}

export function trackedBillCheckSignature(
  ctx: Pick<ReturnType<typeof stockConfiguration>, 'signature' | 'reviewState'>,
  trackingFrom?: string,
) {
  return fingerprint([ctx.signature, ctx.reviewState, trackingFrom]);
}

export function mappedSaleListing(
  ctx: ReturnType<typeof stockConfiguration>,
  accountId: string,
  order: FlipkartBillingOrder,
  purpose: 'stock' | 'billing' = 'stock',
) {
  const destinations = ctx.bindings.filter(
    (l) => l.accountId === accountId && l.sku === order.sku && l.location === order.locationId,
  );
  if (destinations.length !== 1) return null;
  const [destination] = destinations;
  const remote = ctx.market.listings.filter(
    (l) =>
      l.accountId === accountId &&
      l.sku === order.sku &&
      (!destination.skuMappingId || destination.skuMappingId === l.id) &&
      (l.locations.some((loc) => loc.id === order.locationId) ||
        hasConfirmedPickup(destination, l)),
  );
  return destination.verified &&
    (billingOnlyMapping(destination)
      ? purpose === 'billing'
      : ctx.state.mode !== 'live' || destination.sourceScope === 'company') &&
    remote.length === 1 &&
    remote[0].observedAt &&
    remote[0].id === order.listingId
    ? destination
    : null;
}

export function mappedSaleItem(
  ctx: ReturnType<typeof stockConfiguration>,
  accountId: string,
  order: FlipkartBillingOrder,
  purpose: 'stock' | 'billing' = 'stock',
) {
  return mappedSaleListing(ctx, accountId, order, purpose)?.itemId ?? null;
}

/** Re-evaluate the seller's observed destinations against today's stock mappings. */
export function conflictStockItems(
  ctx: ReturnType<typeof stockConfiguration>,
  accountId: string,
  order: StockCoverageOrder,
  bindings: Listing[] = ctx.bindings,
): string[] | null {
  if (!order.stockConflictDestinations) return null;
  const items = new Set<string>();
  for (const destination of order.stockConflictDestinations) {
    const catalogueSku = ctx.market.listings.find(
      (listing) => listing.accountId === accountId && listing.id === destination.listingId,
    )?.sku;
    for (const binding of bindings) {
      if (
        binding.accountId === accountId &&
        binding.itemId &&
        ctx.items.get(binding.itemId)?.companyId === ctx.company.id &&
        !billingOnlyMapping(binding) &&
        (!destination.locationId ||
          !binding.location ||
          binding.location === destination.locationId) &&
        (binding.skuMappingId === destination.listingId ||
          binding.sku === destination.sku ||
          binding.sku === catalogueSku)
      )
        items.add(binding.itemId);
    }
  }
  return [...items];
}
