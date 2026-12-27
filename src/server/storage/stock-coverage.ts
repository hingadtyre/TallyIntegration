import type { DatabaseSync } from 'node:sqlite';
import { shipmentEvidence, summarizeShipments } from '../../adapters/flipkart-billing.js';
import type {
  BillDeduction,
  StockCoverageOrder,
  StockSyncCoverage,
} from '../../shared/stock-coverage.js';
import { InvalidStoredState } from './validation.js';
import type { StockSetupDetails } from '../stock-setup-review.js';

export function checkedOrder(
  value: unknown,
  scope: 'stock' | 'billing' = 'stock',
): StockCoverageOrder {
  const order = value as Partial<StockCoverageOrder> | null;
  const destinations = order?.stockConflictDestinations;
  if (destinations !== undefined) {
    if (
      order?.stockIdentityConflict !== true ||
      !Array.isArray(destinations) ||
      !destinations.length ||
      destinations.some(
        (d) =>
          !d ||
          typeof d.listingId !== 'string' ||
          !d.listingId.trim() ||
          typeof d.sku !== 'string' ||
          !d.sku.trim() ||
          typeof d.locationId !== 'string',
      ) ||
      !destinations.some(
        (d) =>
          d.listingId === order.listingId &&
          d.sku === order.sku &&
          d.locationId === order.locationId,
      ) ||
      new Set(destinations.map((d) => JSON.stringify([d.listingId, d.sku, d.locationId]))).size !==
        destinations.length
    )
      throw new InvalidStoredState(
        'stock coverage',
        'invalid destinations for the conflicting order',
      );
  }
  const token = (field: unknown) => typeof field === 'string' && /^[0-9a-f]{64}$/u.test(field);
  const validProof = (proof: BillDeduction) =>
    proof &&
    token(proof.stockToken) &&
    typeof proof.billId === 'string' &&
    !!proof.billId.trim() &&
    (proof.linkFingerprint === undefined || typeof proof.linkFingerprint === 'string');
  if (
    (order?.verifiedDeduction && order.verifiedShipmentDeductions) ||
    (order?.billingDeduction && order.billingShipmentDeductions)
  )
    throw new InvalidStoredState('stock coverage', 'whole and shipment bill deductions overlap');
  for (const proofs of [order?.verifiedShipmentDeductions, order?.billingShipmentDeductions]) {
    if (proofs === undefined) continue;
    if (
      !Array.isArray(proofs) ||
      !proofs.length ||
      !Array.isArray(order?.shipments) ||
      proofs.some(
        (proof) =>
          !validProof(proof) ||
          !order.shipments?.some((part) => part?.shipmentId === proof.shipmentId),
      ) ||
      new Set(proofs.map((proof) => proof.shipmentId)).size !== proofs.length ||
      new Set(proofs.map((proof) => proof.billId)).size !== proofs.length
    )
      throw new InvalidStoredState('stock coverage', 'invalid shipment bill deduction');
  }
  if (order?.shipments !== undefined) {
    const ids = new Set<string>();
    let total = 0;
    if (!Array.isArray(order.shipments) || order.shipments.length < 2 || order.stockShipmentId)
      throw new InvalidStoredState('stock coverage', 'invalid split shipment evidence');
    for (const part of order.shipments) {
      if (
        !part ||
        typeof part.shipmentId !== 'string' ||
        !part.shipmentId.trim() ||
        ids.has(part.shipmentId) ||
        'shipments' in part ||
        'orderItemId' in part
      )
        throw new InvalidStoredState('stock coverage', 'invalid split shipment identity');
      ids.add(part.shipmentId);
      const child = checkedOrder(
        {
          ...part,
          orderId: order.orderId,
          orderItemId: order.orderItemId,
          listingId: order.listingId,
          sku: order.sku,
          locationId: order.locationId,
          orderDate: order.orderDate,
          stockShipmentId: part.shipmentId,
        },
        scope,
      );
      const fields = shipmentEvidence(child, part.shipmentId);
      if (Object.keys(part).some((key) => !Object.hasOwn(fields, key)))
        throw new InvalidStoredState('stock coverage', 'unexpected shipment identity or receipt');
      total += part.quantity;
    }
    if (!Number.isSafeInteger(total) || total !== order.quantity)
      throw new InvalidStoredState('stock coverage', 'split shipment quantities disagree');
    const summary = summarizeShipments(order as StockCoverageOrder, order.shipments);
    if (
      (
        [
          'stockIdentityConflict',
          'stockReconciliationRequired',
          'stockReturnConflict',
          'stockReturnObserved',
          'marketplaceHold',
          'eligibilityUnverified',
        ] as const
      ).some((key) => summary[key] && !order[key]) ||
      (order.stockDisposition === 'cancelled' && summary.stockDisposition !== 'cancelled') ||
      (order.stockReturnVerified && !summary.stockReturnVerified)
    )
      throw new InvalidStoredState(
        'stock coverage',
        'split shipment status disagrees with its parts',
      );
  }
  if (
    !order ||
    typeof order !== 'object' ||
    [order.orderItemId, order.orderId, order.sku, order.listingId].some(
      (id) => typeof id !== 'string' || !id.trim(),
    ) ||
    typeof order.locationId !== 'string' ||
    (!order.locationId.trim() && (scope === 'stock' || !order.eligibilityUnverified)) ||
    (order.invoiceNumber !== null && typeof order.invoiceNumber !== 'string') ||
    (order.invoiceLookup !== undefined &&
      order.invoiceLookup !== 'failed' &&
      order.invoiceLookup !== 'no-number' &&
      order.invoiceLookup !== 'unsupported-format') ||
    !Number.isSafeInteger(order.quantity) ||
    Number(order.quantity) <= 0 ||
    typeof order.orderDate !== 'string' ||
    !Number.isFinite(Date.parse(order.orderDate)) ||
    (order.outstandingFrom !== undefined &&
      (typeof order.outstandingFrom !== 'string' ||
        !Number.isFinite(Date.parse(order.outstandingFrom)) ||
        Date.parse(order.outstandingFrom) <= Date.parse(order.orderDate))) ||
    (order.eligibilityUnverified !== undefined && order.eligibilityUnverified !== true) ||
    (order.marketplaceStatus !== undefined &&
      (typeof order.marketplaceStatus !== 'string' || !order.marketplaceStatus.trim())) ||
    (order.marketplaceHold !== undefined && typeof order.marketplaceHold !== 'boolean') ||
    (order.dispatchAfterDate !== undefined &&
      (typeof order.dispatchAfterDate !== 'string' ||
        !Number.isFinite(Date.parse(order.dispatchAfterDate)))) ||
    (order.statusVerifiedAt !== undefined &&
      (!order.marketplaceStatus ||
        typeof order.statusVerifiedAt !== 'string' ||
        !Number.isFinite(Date.parse(order.statusVerifiedAt)))) ||
    [
      order.stockReplacement,
      order.stockReplacementVerified,
      order.stockReplacementCancelled,
      order.stockReplacementCancellationPending,
      order.stockConfirmedReturn,
      order.stockCancelledReturn,
    ].some((flag) => flag !== undefined && flag !== true) ||
    (order.stockReplacementCancellationPending &&
      (!order.stockReplacement ||
        !order.stockReconciliationRequired ||
        order.marketplaceStatus !== 'CANCELLED' ||
        order.stockDisposition !== 'uncertain' ||
        order.stockReplacementCancelled)) ||
    ((order.stockReplacementVerified || order.stockReplacementCancelled) &&
      !order.stockReplacement) ||
    (order.stockFulfilment !== undefined &&
      order.stockFulfilment !== 'standard' &&
      order.stockFulfilment !== 'selfShip') ||
    (order.stockReturnObserved !== undefined && order.stockReturnObserved !== true) ||
    (order.stockReturnVerified !== undefined &&
      (order.stockReturnVerified !== true ||
        !order.stockReturnObserved ||
        (!order.stockShipmentId && !order.shipments) ||
        !order.stockDispatchObserved)) ||
    (order.sellableReturnToken !== undefined && !token(order.sellableReturnToken)) ||
    [order.verifiedDeduction, order.billingDeduction].some(
      (proof) => proof !== undefined && !validProof(proof),
    ) ||
    ('preDispatchWithoutCourierReturn' in order &&
      (order.preDispatchWithoutCourierReturn !== true ||
        (!order.stockShipmentId && !order.shipments))) ||
    (order.billingPreDispatchWithoutCourierReturn !== undefined &&
      (order.billingPreDispatchWithoutCourierReturn !== true ||
        (!order.stockShipmentId && !order.shipments))) ||
    (order.postDispatchWithoutCourierReturn !== undefined &&
      (order.postDispatchWithoutCourierReturn !== true ||
        (!order.stockShipmentId && !order.shipments))) ||
    (order.stockSyncQueued !== undefined && order.stockSyncQueued !== true) ||
    (order.firstStockObservedAt !== undefined &&
      (typeof order.firstStockObservedAt !== 'string' ||
        !Number.isFinite(Date.parse(order.firstStockObservedAt)))) ||
    (order.firstSeenUnmapped !== undefined && order.firstSeenUnmapped !== true) ||
    (order.stockIdentityConflict !== undefined && order.stockIdentityConflict !== true) ||
    ('stockDispatchObserved' in order && order.stockDispatchObserved !== true) ||
    ('stockReconciliationRequired' in order && order.stockReconciliationRequired !== true) ||
    ('stockShipmentId' in order &&
      (typeof order.stockShipmentId !== 'string' || !order.stockShipmentId.trim())) ||
    ('stockReturnConflict' in order &&
      (order.stockReturnConflict !== true ||
        (!order.stockShipmentId && !order.shipments) ||
        !order.stockDispatchObserved ||
        !order.stockReconciliationRequired ||
        !order.eligibilityUnverified ||
        order.stockDisposition !== 'uncertain')) ||
    (order.stockDisposition !== undefined &&
      order.stockDisposition !== 'cancelled' &&
      order.stockDisposition !== 'uncertain')
  )
    throw new InvalidStoredState('stock coverage', 'contains an incomplete Flipkart order');
  return order as StockCoverageOrder;
}

/** Check the current schema even on restore, where its receipts will be discarded. */
export function verifyStockCoverage(database: DatabaseSync): void {
  database
    .prepare('SELECT company_id, from_at, signature, checked_through FROM stock_coverage LIMIT 0')
    .all();
  for (const row of database.prepare('SELECT evidence FROM stock_coverage_orders').iterate()) {
    checkedOrder(JSON.parse(String(row.evidence)));
  }
}

export function readStockCoverage(
  database: DatabaseSync,
  companyId: string,
): StockSyncCoverage | null {
  const row = database
    .prepare('SELECT from_at, signature, checked_through FROM stock_coverage WHERE company_id = ?')
    .get(companyId);
  if (!row) return null;
  const orders = database
    .prepare(
      'SELECT account_id, evidence FROM stock_coverage_orders WHERE company_id = ? ORDER BY account_id, order_item_id',
    )
    .all(companyId)
    .map((entry) => ({
      accountId: String(entry.account_id),
      order: checkedOrder(JSON.parse(String(entry.evidence))),
    }));
  return {
    companyId,
    from: String(row.from_at),
    signature: String(row.signature),
    checkedThrough: row.checked_through === null ? null : String(row.checked_through),
    orders,
  };
}

/** Explanatory details may be unavailable for a confirmation made by an older build. */
export function readStockSetupDetails(
  database: DatabaseSync,
  companyId: string,
  signature: string,
): StockSetupDetails | undefined {
  const row = database
    .prepare('SELECT setup_details FROM stock_coverage WHERE company_id = ? AND signature = ?')
    .get(companyId, signature);
  if (typeof row?.setup_details !== 'string') return;
  const details: StockSetupDetails | null = JSON.parse(row.setup_details);
  if (
    details?.signature === signature &&
    Array.isArray(details.entries) &&
    details.entries.every(
      (entry) =>
        typeof entry?.id === 'string' &&
        typeof entry.label === 'string' &&
        Array.isArray(entry.fields) &&
        entry.fields.every(
          (field) =>
            typeof field?.name === 'string' &&
            typeof field.value === 'string' &&
            (field.display === undefined || typeof field.display === 'string'),
        ),
    )
  )
    return details;
}

/** Called inside the Store's write transaction. A later scan may omit an older
 * order. Only an explicit change to the reconciled start date replaces history. */
export function writeStockCoverage(
  database: DatabaseSync,
  record: StockSyncCoverage,
  details?: StockSetupDetails,
): void {
  const existing = database
    .prepare('SELECT from_at FROM stock_coverage WHERE company_id = ?')
    .get(record.companyId);
  if (existing && existing.from_at !== record.from)
    database
      .prepare('DELETE FROM stock_coverage_orders WHERE company_id = ?')
      .run(record.companyId);
  database
    .prepare(
      `
    INSERT INTO stock_coverage(company_id, from_at, signature, checked_through) VALUES (?, ?, ?, ?)
    ON CONFLICT(company_id) DO UPDATE SET from_at = excluded.from_at, signature = excluded.signature,
      checked_through = excluded.checked_through
  `,
    )
    .run(record.companyId, record.from, record.signature, record.checkedThrough);
  if (details) {
    if (details.signature !== record.signature)
      throw new Error('The confirmed stock setup changed during review.');
    database
      .prepare('UPDATE stock_coverage SET setup_details = ? WHERE company_id = ?')
      .run(JSON.stringify(details), record.companyId);
  }
  const save = database.prepare(`
    INSERT INTO stock_coverage_orders(company_id, account_id, order_item_id, evidence) VALUES (?, ?, ?, ?)
    ON CONFLICT(company_id, account_id, order_item_id) DO UPDATE SET evidence = excluded.evidence
    WHERE stock_coverage_orders.evidence <> excluded.evidence
  `);
  const seen = new Set<string>();
  for (const { accountId, order } of record.orders) {
    const key = JSON.stringify([accountId, order.orderItemId]);
    if (seen.has(key))
      throw new InvalidStoredState(
        'stock coverage',
        'contains a duplicate order item for one seller',
      );
    seen.add(key);
    save.run(record.companyId, accountId, order.orderItemId, JSON.stringify(checkedOrder(order)));
  }
}
