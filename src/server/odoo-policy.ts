import { availableForMarketplaces, completePacks } from '../domain/stock-policy.js';
import {
  reservationIssue,
  reservationInputsChanged,
  reservationCheckMaxAgeMs,
} from '../shared/contracts.js';
import type { Snapshot, StockItem } from '../shared/contracts.js';
import type { ShopLink, ShopProduct, ShopRow, WebLine } from '../shared/odoo.js';
import { isRecentObservation, hasCurrentTallyObservation } from './validation.js';

export function sameProduct(a: ShopProduct, b: ShopProduct) {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.variant === b.variant &&
    a.unit === b.unit &&
    a.reference === b.reference
  );
}
export function sameVersion(a: ShopProduct, b: ShopProduct) {
  return (
    sameProduct(a, b) &&
    a.edited === b.edited &&
    a.quantity === b.quantity &&
    a.published === b.published
  );
}
export function currentStock(s: Snapshot, item: StockItem) {
  const company = s.companies.find((c) => c.id === item.companyId);
  return (
    !!company &&
    !company.missedByConnector &&
    !s.connectorUnavailable &&
    (!s.hosted || s.connectorStatus === 'online') &&
    hasCurrentTallyObservation(s, company, item.observedAt) &&
    (s.mode === 'demo' ||
      (!!item.observedAt && isRecentObservation(item.observedAt, s.settings.tallySeconds * 1000)))
  );
}
export type Reservations = (item: StockItem) => {
  units: number;
  checkedAt: string;
  fallback: boolean;
};

export function planRow(
  s: Snapshot,
  product: ShopProduct,
  link: ShopLink | undefined,
  item: StockItem | undefined,
  lines: WebLine[],
  reservations: Reservations,
  ordersAt?: string,
): ShopRow {
  const row: ShopRow = {
    product,
    link,
    physical: item?.physical ?? null,
    kept: item?.keepBackUnits ?? 0,
    flipkart: null,
    web: lines.reduce((n, l) => n + l.units, 0),
    available: null,
    lines,
    action: 'Link',
    reason: 'Map this listing to a Tally stock item.',
  };
  const result = (action: ShopRow['action'], reason: string): ShopRow => ({
    ...row,
    action,
    reason,
  });
  if (!product.variant || !product.unit)
    return result('Hold', 'Only unit-based products with a single variant can sync.');
  if (!product.canPublish) return result('Hold', 'The connected user cannot publish this product.');
  if (!link) return row;
  if (link.paused) return result('Pause', link.error || 'Paused by owner.');
  if (!sameVersion(link.product, product))
    return result('Pause', 'Odoo changed outside Stockbridge. Review before resuming.');
  if (!product.published && !link.hidden) return result('Pause', 'Manually hidden in Odoo.');
  if (
    !item ||
    item.name !== link.itemName ||
    item.unit !== link.unit ||
    item.keepBackPreviousUnit !== undefined
  )
    return result('Pause', 'Check the Tally identity, unit or keep-back.');
  const hold = (reason: string) =>
    result(
      (link.changed || link.checked) && (product.quantity ?? 0) > 0 ? 'Clear' : 'Hold',
      reason,
    );
  if (!currentStock(s, item) || item.physical === null || !Number.isSafeInteger(item.physical))
    return hold('Waiting for fresh Tally stock.');
  const listings = s.listings.filter((l) => l.itemId === item.id);
  const knownZero =
    item.physical <= item.keepBackUnits && !listings.some((l) => l.orderProposalPending);
  if (!knownZero) {
    if (!ordersAt || !isRecentObservation(ordersAt, s.settings.marketplaceSeconds * 1000))
      return hold('Check website orders again.');
    // Re-evaluate shared stock on every calculation, including legacy mappings.
    if (!listings.length) row.flipkart = 0;
    else {
      // The normal timer starts after the previous scan finishes. Allow the
      // next scheduled scan its usual verification window before clearing.
      const conflictLimitMs = 2 * s.settings.marketplaceSeconds * 1000 + reservationCheckMaxAgeMs;
      const check = s.inventoryReservations?.[item.companyId];
      const prior = check?.items[item.id];
      if (
        reservationIssue(check, item.id) === reservationInputsChanged &&
        prior &&
        prior.unit === item.unit &&
        !prior.sources &&
        isRecentObservation(prior.checkedAt, conflictLimitMs)
      )
        return result(
          'Hold',
          'Reservation inputs changed. Keeping the shop quantity until the next scheduled check.',
        );
      try {
        const saved = reservations(item);
        if (
          saved.fallback ||
          !isRecentObservation(saved.checkedAt, s.settings.marketplaceSeconds * 1000)
        )
          return hold('Refresh marketplace orders.');
        row.flipkart = saved.units;
      } catch {
        return hold('Refresh Inventory to verify shared reservations.');
      }
    }
  }
  const balance = knownZero
    ? 0
    : availableForMarketplaces(item.physical, (row.flipkart ?? 0) + row.web, item.keepBackUnits);
  row.balance = balance;
  const qty = completePacks(balance, link.packSize ?? 1);
  if (!Number.isSafeInteger(qty) || qty > 2147483647) return hold('Check whole product units.');
  row.available = qty;
  if (!qty && product.published) return result('Hide', 'No complete sets available.');
  if (qty > 0 && !product.published && link.hidden)
    return result('Restore', 'Stock returned after a verified sync hide.');
  if (product.quantity !== null && qty !== product.quantity)
    return result('Update', 'Update available quantity.');
  return result(
    'Current',
    product.published ? 'In stock and published.' : 'Hidden by Stockbridge.',
  );
}
