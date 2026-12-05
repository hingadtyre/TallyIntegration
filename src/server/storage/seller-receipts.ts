import type { DatabaseSync } from 'node:sqlite';
import { fingerprint } from '../billing-matcher.js';
import { confirmedOrderStockToken } from '../stock-availability.js';
import type { stockConfiguration } from '../stock-configuration.js';
import { billingOnlyMapping } from '../../shared/contracts.js';
import { checkedOrder } from './stock-coverage.js';

/** The importer or upgrade has proved this seller's previously unreported ID
 * against its catalogue. Carry a receipt only when its entire old token matches
 * the retained order, conversion, Tally item and ledger checked today. */
export function carrySellerReceipts(
  database: DatabaseSync,
  current: ReturnType<typeof stockConfiguration>,
  accountId: string,
): void {
  const sellerId = current.market.accounts.find((account) => account.id === accountId)?.sellerId;
  if (!sellerId) return;
  const destinations = new Map<string, typeof current.bindings>();
  for (const listing of current.bindings) {
    if (
      listing.accountId !== accountId ||
      current.items.get(listing.itemId!)?.companyId !== current.company.id
    )
      continue;
    const offers = current.mappedOffers.get(listing.id);
    if (offers?.length !== 1) continue;
    const key = JSON.stringify([offers[0].id, listing.sku, listing.location]);
    const rows = destinations.get(key) ?? [];
    rows.push(listing);
    destinations.set(key, rows);
  }
  for (const table of ['stock_coverage_orders', 'billing_orders'] as const) {
    const scope = table === 'billing_orders' ? 'billing' : 'stock';
    const receipts = database
      .prepare(
        `SELECT rowid, evidence FROM ${table} WHERE company_id = ? AND account_id = ?
      AND coalesce(json_type(evidence, '$.sellableReturnToken'), json_type(evidence, '$.verifiedDeduction'),
        json_type(evidence, '$.billingDeduction'), json_type(evidence, '$.verifiedShipmentDeductions'),
        json_type(evidence, '$.billingShipmentDeductions')) IS NOT NULL`,
      )
      .all(current.company.id, accountId);
    const save = database.prepare(`UPDATE ${table} SET evidence = ? WHERE rowid = ?`);
    for (const row of receipts) {
      const order = checkedOrder(JSON.parse(String(row.evidence)), scope);
      // A missing pickup must not erase a previously confirmed return. Its stored
      // receipt binds the prior conversion; live use still checks the catalogue.
      const rows = destinations.get(JSON.stringify([order.listingId, order.sku, order.locationId]));
      if (rows?.length !== 1) continue;
      const [listing] = rows;
      if (!listing.packSize || (scope === 'stock' && billingOnlyMapping(listing))) continue;
      const units = order.quantity * listing.packSize;
      if (!Number.isSafeInteger(units) || units <= 0) continue;
      const item = current.items.get(listing.itemId!)!;
      const before = confirmedOrderStockToken(
        current,
        accountId,
        order,
        listing,
        item,
        units,
        null,
      );
      const after = confirmedOrderStockToken(
        current,
        accountId,
        order,
        listing,
        item,
        units,
        sellerId,
      );
      let changed = false;
      if (order.sellableReturnToken === fingerprint([before, order.stockShipmentId])) {
        order.sellableReturnToken = fingerprint([after, order.stockShipmentId]);
        changed = true;
      }
      for (const bill of [
        order.verifiedDeduction,
        order.billingDeduction,
        ...(order.verifiedShipmentDeductions ?? []),
        ...(order.billingShipmentDeductions ?? []),
      ]) {
        if (bill?.stockToken === before) {
          bill.stockToken = after;
          changed = true;
        }
      }
      if (changed) save.run(JSON.stringify(order), row.rowid);
    }
  }
}
