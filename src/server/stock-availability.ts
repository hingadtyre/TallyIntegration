import { websiteReservation } from './website-reservations.js';
import { randomUUID } from 'node:crypto';
import {
  FlipkartBillingClient,
  shipmentEvidence,
  summarizeShipments,
  type FlipkartBillingOrder,
} from '../adapters/flipkart-billing.js';
import {
  TallyClient,
  TallyIdentityError,
  type TallySalesBill,
  type TallyStockItem,
} from '../adapters/tally.js';
import { availableForMarketplaces } from '../domain/stock-policy.js';
import type {
  BilledOrderItem,
  BillingFulfilment,
  PendingOrderResult,
} from '../shared/billing-contracts.js';
import type {
  ItemReservations,
  ReservationBlocker,
  ReservedOrder,
  Listing,
  SavedReservationInput,
  StockItem,
  VerifiedItemReservations,
} from '../shared/contracts.js';
import {
  billingOnlyMapping,
  keepBackUnitIssue,
  reservationCheckMaxAgeMs,
  reservationInputsChanged,
} from '../shared/contracts.js';
import {
  hasUnverifiedCourierReturn,
  isBillEligible,
  trackedSince,
  isActiveReplacement,
  isPendingReturn,
  isVerifiedCancellation,
  isVerifiedReturn,
  isVerifiedSale,
  startTrackingMessage,
  type StockCoverageOrder,
  type StockCoverageStatus,
  type StockOrderDestination,
  type ShipmentDeduction,
  type StockSyncCoverage,
} from '../shared/stock-coverage.js';
import {
  billItemKey,
  canMatchWithoutCourierReturn,
  competingInvoiceMessage,
  fingerprint,
  isInspectedBillLink,
  mappedUnits,
  matchBills,
  refersTo,
  saleDay,
  shipmentOrder,
  usesInvoiceNumber,
  validSplitQuantities,
} from './billing-matcher.js';
import { sampleBills, sampleOrderDate } from './billing-sample.js';
import { hasObservedStockPickup } from './marketplace-catalog.js';
import { checkCalculationStock, saveCalculation } from './inventory-calculation.js';
import { invalidateReservationDrafts, queueOrderProposal, stockMappingIssue } from './proposals.js';
import {
  conflictStockItems,
  mappedSaleItem,
  mappedSaleListing,
  stockConfiguration,
} from './stock-configuration.js';
import type { BillingSources } from './billing-service.js';
import { ScheduledOrderReadBatch } from './scheduled-order-reads.js';
import { describeStockSetup, stockSetupChanges } from './stock-setup-review.js';
import type { TrackedBillingService, ExpandedBillEvidence } from './tracked-billing.js';
import type { Store } from './store.js';
import { InputError, isRecentObservation, requireText } from './validation.js';

const day = 86_400_000;
const nowIso = () => new Date().toISOString();
const hold = (reason: string) => new InputError(reason, 409);

function coverageProblem(coverage: StockSyncCoverage, signature: string, now: number) {
  const lastCheck = Date.parse(coverage.checkedThrough ?? coverage.from);
  if (!Number.isFinite(lastCheck) || lastCheck > now || now - lastCheck > 30 * day)
    return {
      issue:
        'Stockbridge has a gap in order coverage. In Order matching, choose Change tracking date after reconciling earlier sales.',
      reviewNote: 'Order coverage has a gap. Reconcile earlier sales in Tally.',
    };
  if (coverage.signature !== signature)
    return {
      issue:
        'This company’s stock or billing setup changed. In Order matching, choose Review changed setup to keep the tracking date and recheck stock.',
      reviewNote: 'Stock or billing setup changed. Review the setup used for retained orders.',
    };
  return null;
}

export function coverageIssue(coverage: StockSyncCoverage, signature: string, now: number) {
  return coverageProblem(coverage, signature, now)?.issue ?? null;
}

export function hasAutomaticBillReceipt(order: StockCoverageOrder) {
  return [
    order.billingDeduction,
    order.verifiedDeduction,
    ...(order.billingShipmentDeductions ?? []),
    ...(order.verifiedShipmentDeductions ?? []),
  ].some((receipt) => receipt && !receipt.linkFingerprint);
}

export function previouslyMatchedShipmentBills(
  order: StockCoverageOrder,
  stockToken?: string | null,
) {
  const previous = new Map<string, string>();
  if (!stockToken) return previous;
  for (const part of order.shipments ?? []) {
    const stock = order.verifiedShipmentDeductions?.find(
      (proof) => proof.shipmentId === part.shipmentId,
    );
    const billing = order.billingShipmentDeductions?.find(
      (proof) => proof.shipmentId === part.shipmentId,
    );
    const original = billing ?? stock;
    if (
      original?.stockToken === stockToken &&
      !original.linkFingerprint &&
      (!stock ||
        (!stock.linkFingerprint &&
          stock.billId === original.billId &&
          stock.stockToken === stockToken))
    )
      previous.set(part.shipmentId, original.billId);
  }
  return previous;
}

type Access = (
  accountId: string,
) => Promise<{ token: string | null; verify: () => void; revision?: number }>;
type CheckedStock = {
  /** Shared only by items verified in this exact company check. */
  scan: { queuedReceipts: ReadonlySet<string> };
  itemVersion: number;
  physical: number;
  reservedUnits: number;
  available: number;
  fallback?: string;
  oldestSavedAt?: string;
  verify: () => void;
};
type ReviewedOrder = { order: StockCoverageOrder; result: PendingOrderResult };
type BatchCheck = {
  read: Promise<CompanyCheck>;
  until: number;
  sequence: number;
  publication?: PublicationChecks;
};
type PublicationChecks = { latest?: BatchCheck };
const cancelledReturnIssue =
  'The return was cancelled. This item needs confirmation of the original Tally stock deduction. Stockbridge will check again automatically.';
type CompanyCheck = {
  ordersComplete: boolean;
  replacementCheckIncomplete: boolean;
  checkedSetup: () => Promise<{
    coverage: StockSyncCoverage;
    unverifiedItems: Set<string>;
    verify: () => unknown;
  }>;
  canReuseForInventory: () => boolean;
  inventoryBalances: (
    saveForInventory: boolean,
    hardBlocks?: Map<string, string>,
  ) => Promise<{
    items: Record<string, ItemReservations>;
    issue?: string;
  }>;
  reservationItems: () => Set<string>;
  forItem: (id: string, saveForInventory?: boolean) => Promise<CheckedStock>;
  review: (accountId: string, orderItemIds?: string[]) => Promise<ReviewedOrder[]>;
  billEvidence: () => Promise<CompanyBillEvidence>;
  verifyDeductions: () => Promise<void>;
  confirmReturn: (
    accountId: string,
    orderItemId: string,
    token: string,
    verifyTracked: () => void,
  ) => Promise<{ saved: true }>;
};
export type CompanyBillEvidence = {
  ctx: ReturnType<typeof stockConfiguration>;
  coverage: StockSyncCoverage;
  trackingFrom: string | undefined;
  vouchers: Map<string, TallySalesBill[]>;
  orders: ReconciledOrder[];
  verify: () => void;
};
type CheckMode =
  'publish' | 'recovery' | 'preview' | 'sync-preview' | 'review' | 'bills' | 'inventory' | 'setup';
export type StockEvidencePurpose = 'publish' | 'preview' | 'sync-preview' | 'resume' | 'recovery';
type ReviewScope = { accountId: string; orderItemIds?: string[] | 'all'; verifyClaims?: true };

function configuration(store: Store, companyId: string) {
  return stockConfiguration(
    store.readStockWithoutActivity(),
    store.readMarketplaceCatalogue(),
    store.readBilling(),
    companyId,
  );
}

function matchesBalance(item: StockItem, observed: TallyStockItem | undefined, physical: number) {
  return observed?.unit === item.unit && observed.physical === physical;
}

/** A bill check can see a newer balance before Inventory refreshes. Retire the
 * contradicted observation before a deduction can be saved against it. */
function invalidateContradictedStock(
  store: Store,
  companyId: string,
  baseline: StockItem[],
  balances: Map<string, TallyStockItem>,
) {
  const conflicts = new Map<string, StockItem>();
  for (const item of baseline) {
    if (
      item.companyId === companyId &&
      item.observedAt &&
      item.physical !== null &&
      !matchesBalance(item, balances.get(item.externalId), item.physical)
    )
      conflicts.set(item.id, item);
  }
  if (!conflicts.size) return;
  store.update((state) => {
    for (const item of state.items) {
      const prior = conflicts.get(item.id);
      // A concurrent Inventory refresh may already have replaced this reading.
      if (
        !prior ||
        item.observedAt !== prior.observedAt ||
        item.physical !== prior.physical ||
        item.unit !== prior.unit ||
        item.externalId !== prior.externalId ||
        item.companyId !== prior.companyId
      )
        continue;
      item.observedAt = null;
      item.version++;
    }
  });
}

export function rulesForCheck(
  ctx: ReturnType<typeof configuration>,
  coverage: StockSyncCoverage,
  scope?: ReviewScope,
  checkingBills = false,
  requireStockSetup = checkingBills,
) {
  if (!scope) return ctx.rules;
  const seller = ctx.rules.find((rule) => rule.accountId === scope.accountId);
  if (!seller) throw hold('Confirm bill matching for this seller in Order matching.');
  if (!scope.orderItemIds) return [seller];

  const requested = scope.orderItemIds === 'all' ? null : new Set(scope.orderItemIds);
  const stockItems = new Set<string>();
  for (const { accountId, order } of coverage.orders) {
    if (accountId !== seller.accountId || (requested && !requested.has(order.orderItemId)))
      continue;
    if (order.stockIdentityConflict) {
      for (const itemId of affectedStockItems(ctx, accountId, order)) stockItems.add(itemId);
    } else {
      const itemId = mappedSaleItem(ctx, accountId, order);
      if (itemId) stockItems.add(itemId);
    }
  }
  // The selected sale might be new in Flipkart or come from a short preview
  // before company tracking started. Include this seller's stock sources.
  if (checkingBills && (!requested || !stockItems.size)) {
    for (const row of ctx.bindings)
      if (row.accountId === seller.accountId && row.itemId) stockItems.add(row.itemId);
  }
  // A voucher can appear through its party ledger or an inventory line's sales
  // ledger. Keep competing claims for the same stock item even across ledgers.
  const accounts = new Set(
    ctx.bindings
      .filter((row) => row.itemId && stockItems.has(row.itemId))
      .map((row) => row.accountId),
  );
  if (requireStockSetup && [...accounts].some((id) => !ctx.rules.some((r) => r.accountId === id)))
    throw hold(
      'Confirm bill matching for every seller sharing this stock item before checking the bill.',
    );
  return ctx.rules.filter(
    (rule) => rule.ledgerId === seller.ledgerId || accounts.has(rule.accountId),
  );
}

function confirmedStart(value: unknown) {
  const date = requireText(value, 'Starting date');
  const start = Date.parse(date + 'T00:00:00+05:30');
  if (
    !/^\d{4}-\d{2}-\d{2}$/u.test(date) ||
    !Number.isFinite(start) ||
    saleDay(new Date(start).toISOString()) !== date
  )
    throw new InputError('Choose a valid starting date in India.');
  const today = Date.parse(saleDay(nowIso()) + 'T00:00:00+05:30');
  if (start > today || today - start > 29 * day)
    throw new InputError('Choose today or one of the previous 29 days.');
  return new Date(start).toISOString();
}

function orderGeometry(o: FlipkartBillingOrder) {
  return JSON.stringify([
    o.orderId,
    o.listingId,
    o.sku,
    o.locationId,
    o.quantity,
    Date.parse(o.orderDate),
  ]);
}

function shipmentIdentity(o: FlipkartBillingOrder) {
  return o.shipments
    ?.map((s) => [s.shipmentId, s.quantity])
    .sort(([a], [b]) => String(a).localeCompare(String(b)));
}

function sameShipmentCoverage(left: FlipkartBillingOrder, right: FlipkartBillingOrder) {
  return (
    left.stockShipmentId === right.stockShipmentId &&
    orderGeometry(left) === orderGeometry(right) &&
    JSON.stringify(shipmentIdentity(left)) === JSON.stringify(shipmentIdentity(right))
  );
}

function includesPreviousShipment(split: FlipkartBillingOrder, single: FlipkartBillingOrder) {
  return (
    !single.shipments &&
    !!single.stockShipmentId &&
    split.shipments?.some(
      (part) => part.shipmentId === single.stockShipmentId && part.quantity === single.quantity,
    ) &&
    orderGeometry({ ...single, quantity: split.quantity }) === orderGeometry(split)
  );
}

// An older conflicted receipt can retain the provider's status after losing its
// lifecycle flags. Keep that observation attached to its seller stock and shipment.
function physicalHistory(order: FlipkartBillingOrder, includeRecordedStatus = true) {
  const status = includeRecordedStatus ? (order.marketplaceStatus ?? '') : '';
  const returned = !!order.stockReturnObserved || ['RETURN_REQUESTED', 'RETURNED'].includes(status);
  return {
    dispatched:
      returned ||
      !!order.stockDispatchObserved ||
      ['PICKUP_COMPLETE', 'SHIPPED', 'DELIVERED', 'COMPLETED'].includes(status),
    returned,
    verifiedReturn: !!order.stockReturnVerified,
    cancelled: order.stockDisposition === 'cancelled' || status === 'CANCELLED',
  };
}

function verifiedMovement(
  order: Pick<
    FlipkartBillingOrder,
    'stockDispatchObserved' | 'stockReturnObserved' | 'stockReturnVerified'
  >,
) {
  return {
    ...(order.stockDispatchObserved && { stockDispatchObserved: true as const }),
    ...(order.stockReturnObserved && { stockReturnObserved: true as const }),
    ...(order.stockReturnVerified && { stockReturnVerified: true as const }),
  };
}

export function preservesConflictHistory(
  saved: FlipkartBillingOrder,
  current: FlipkartBillingOrder,
) {
  const parts = (order: FlipkartBillingOrder) =>
    order.shipments?.map((part) => shipmentOrder(order, part)) ?? [order];
  const currentParts = parts(current);
  const savedParts = parts(saved);
  // A legacy split can also carry a later status on the parent alone. Its
  // shipment is unknown, so every retained child must support that observation.
  const parentHistory = physicalHistory(saved);
  const flags = ['dispatched', 'returned', 'verifiedReturn', 'cancelled'] as const;
  const histories = savedParts.map((part) => physicalHistory(part));
  const unassigned = saved.shipments
    ? flags.filter((key) => parentHistory[key] && !histories.some((history) => history[key]))
    : [];
  return savedParts.every((part, index) => {
    const required = flags.filter((key) => histories[index][key] || unassigned.includes(key));
    if (!required.length) return true;
    const match = currentParts.find((p) => p.stockShipmentId === part.stockShipmentId);
    if (!match || orderGeometry(part) !== orderGeometry(match)) return false;
    const evidence = physicalHistory(match, !!current.stockIdentityConflict);
    return required.every((key) => evidence[key]);
  });
}

function orderEvidence(o: StockCoverageOrder) {
  return JSON.stringify([
    orderGeometry(o),
    o.shipments?.map((part) => ({ ...part, statusVerifiedAt: undefined })),
    o.invoiceNumber,
    o.invoiceLookup === 'failed',
    o.eligibilityUnverified ?? false,
    o.stockDisposition ?? null,
    o.stockIdentityConflict ?? false,
    o.stockConflictDestinations,
    o.stockDispatchObserved ?? false,
    o.stockReconciliationRequired ?? false,
    o.stockShipmentId ?? null,
    o.preDispatchWithoutCourierReturn ?? false,
    o.billingPreDispatchWithoutCourierReturn ?? false,
    o.postDispatchWithoutCourierReturn ?? false,
    o.marketplaceHold,
    o.marketplaceStatus,
    o.stockReturnConflict ?? false,
    o.stockReturnObserved ?? false,
    o.stockReturnVerified ?? false,
    o.sellableReturnToken,
    o.verifiedDeduction,
    o.billingDeduction,
    o.verifiedShipmentDeductions,
    o.billingShipmentDeductions,
    o.firstSeenUnmapped ?? false,
    // Do not invalidate earlier saved versions for orders with no new evidence.
    ...(o.stockReplacement ||
    o.stockCancelledReturn ||
    o.stockReplacementCancelled ||
    o.stockConfirmedReturn
      ? [
          o.stockReplacement,
          o.stockReplacementVerified,
          o.stockCancelledReturn,
          o.stockReplacementCancelled,
          o.stockConfirmedReturn,
          o.stockFulfilment,
        ]
      : []),
  ]);
}

// Preserve the history of each physical shipment independently when siblings progress at different times.
function mergedStockObservation(
  prior: StockCoverageOrder | undefined,
  order: StockCoverageOrder,
): StockCoverageOrder {
  const merged = mergeShipmentHistory(prior, order);
  if (!merged.stockIdentityConflict) return merged;
  return {
    ...merged,
    stockConflictDestinations: observedDestinations(prior ? [prior, order] : [order]),
  };
}

function observedDestinations(observations: StockCoverageOrder[]) {
  const destinations = new Map<string, StockOrderDestination>();
  for (const observation of observations) {
    // A legacy flag cannot be narrowed by seeing the retained version again.
    if (observation.stockIdentityConflict && !observation.stockConflictDestinations)
      return undefined;
    for (const { listingId, sku, locationId } of observation.stockConflictDestinations ?? [
      observation,
    ]) {
      destinations.set(JSON.stringify([listingId, sku, locationId]), {
        listingId,
        sku,
        locationId,
      });
    }
  }
  return [...destinations.values()];
}

function mergeShipmentHistory(
  prior: StockCoverageOrder | undefined,
  order: StockCoverageOrder,
): StockCoverageOrder {
  // A single shipment has no canonical order-item total of its own. A later scan
  // can rediscover one child without withdrawing the other verified shipments.
  if (
    prior?.shipments &&
    !prior.stockIdentityConflict &&
    !order.stockIdentityConflict &&
    includesPreviousShipment(prior, order)
  ) {
    const parts = prior.shipments.map((part) =>
      part.shipmentId === order.stockShipmentId
        ? shipmentEvidence(
            mergedStockObservation(shipmentOrder(prior, part), order),
            part.shipmentId,
          )
        : part,
    );
    return summarizeShipments(prior, parts);
  }
  const expanded = !!prior && includesPreviousShipment(order, prior);
  if (
    prior &&
    !prior.stockIdentityConflict &&
    !order.stockIdentityConflict &&
    order.shipments &&
    (expanded || (prior.shipments && sameShipmentCoverage(prior, order)))
  ) {
    const previous = new Map(
      prior.shipments?.map((part) => [part.shipmentId, shipmentOrder(prior, part)]),
    );
    if (prior.stockShipmentId) previous.set(prior.stockShipmentId, prior);
    const parts = order.shipments.map((part) =>
      shipmentEvidence(
        mergedStockObservation(previous.get(part.shipmentId), shipmentOrder(order, part)),
        part.shipmentId,
      ),
    );
    return summarizeShipments(order, parts);
  }
  const scopedReturnConflict = prior?.stockReturnConflict || order.stockReturnConflict;
  // The provider can omit a previously verified status or return an older observation on retry.
  const preserveForwardEvidence =
    prior?.statusVerifiedAt &&
    (isVerifiedSale(order) || hasUnverifiedCourierReturn(order)) &&
    (!order.statusVerifiedAt ||
      Date.parse(prior.statusVerifiedAt) > Date.parse(order.statusVerifiedAt) ||
      (Date.parse(prior.statusVerifiedAt) === Date.parse(order.statusVerifiedAt) &&
        (isVerifiedCancellation(prior) ||
          isVerifiedReturn(prior) ||
          !isBillEligible(prior) ||
          (hasUnverifiedCourierReturn(prior) && !hasUnverifiedCourierReturn(order)))));
  const priorStatus =
    prior?.marketplaceStatus &&
    (preserveForwardEvidence ||
      !order.marketplaceStatus ||
      (prior.statusVerifiedAt &&
        (!order.statusVerifiedAt ||
          Date.parse(prior.statusVerifiedAt) > Date.parse(order.statusVerifiedAt))));
  const statusSource = priorStatus ? prior : order;
  const status = {
    marketplaceStatus: statusSource.marketplaceStatus,
    dispatchAfterDate: statusSource.dispatchAfterDate,
    statusVerifiedAt: statusSource.statusVerifiedAt,
    marketplaceHold: priorStatus
      ? (prior.marketplaceHold ?? order.marketplaceHold)
      : (order.marketplaceHold ?? prior?.marketplaceHold),
  };
  const shipmentChanged =
    prior?.stockShipmentId &&
    order.stockShipmentId &&
    prior.stockShipmentId !== order.stockShipmentId;
  // A changed identity or quantity cannot safely be reinterpreted using an
  // older bill. Retain the original identity and the need for reconciliation.
  if (
    prior &&
    (prior.stockIdentityConflict ||
      shipmentChanged ||
      !!prior.shipments !== !!order.shipments ||
      (prior.shipments &&
        order.shipments &&
        JSON.stringify(shipmentIdentity(prior)) !== JSON.stringify(shipmentIdentity(order))) ||
      (scopedReturnConflict
        ? !prior.stockShipmentId || prior.stockShipmentId !== order.stockShipmentId
        : (prior.stockDispatchObserved && order.stockDisposition === 'cancelled') ||
          (prior.stockDisposition === 'cancelled' && order.stockDispatchObserved)) ||
      orderGeometry(prior.locationId ? prior : { ...prior, locationId: order.locationId }) !==
        orderGeometry(order) ||
      (prior.invoiceNumber && order.invoiceNumber && prior.invoiceNumber !== order.invoiceNumber))
  ) {
    // Both the original and newly reported item might draw from this pool.
    // Keep the first observation and require reconciliation for the whole pool.
    const samePhysicalShipments =
      sameShipmentCoverage(prior, order) && preservesConflictHistory(prior, order);
    const conflict: StockCoverageOrder = {
      ...prior,
      ...status,
      // A later observation of these exact shipments can add verified dispatch
      // or return evidence. Keep their existing bill and stock receipts.
      ...(samePhysicalShipments && {
        ...verifiedMovement(order),
        ...(prior.shipments &&
          order.shipments && {
            shipments: prior.shipments.map((part) => ({
              ...part,
              ...verifiedMovement(order.shipments!.find((p) => p.shipmentId === part.shipmentId)!),
            })),
          }),
      }),
      stockIdentityConflict: true,
      stockDisposition: 'uncertain',
      eligibilityUnverified: true,
    };
    // The displayed status can come from another listing or a different split.
    // Keep a reconciliation hold if the retained shipment cannot carry all the
    // stock history from both observations.
    if (
      order.stockReconciliationRequired ||
      !preservesConflictHistory(prior, conflict) ||
      !preservesConflictHistory(order, conflict)
    )
      conflict.stockReconciliationRequired = true;
    delete conflict.stockReplacementCancellationPending;
    return conflict;
  } else {
    // A skipped invoice read has no bearing on earlier evidence. A positively
    // identified invoice that disappears needs verification before using it again.
    const invoiceNeedsRetry =
      order.invoiceLookup === 'failed' ||
      (!order.invoiceNumber &&
        ((order.invoiceLookup !== undefined && !!prior?.invoiceNumber) ||
          (order.invoiceLookup !== 'no-number' && prior?.invoiceLookup === 'failed')));
    // Older readers put every seller cancellation and return under review.
    // A clean terminal observation can settle an exact legacy shipment; a recorded conflict stays open.
    const resolvedLegacy =
      prior?.stockReconciliationRequired &&
      !prior.marketplaceStatus &&
      !prior.stockReturnConflict &&
      !prior.stockReturnObserved &&
      !prior.preDispatchWithoutCourierReturn &&
      !prior.billingPreDispatchWithoutCourierReturn &&
      prior.stockShipmentId &&
      prior.stockShipmentId === order.stockShipmentId &&
      ((isVerifiedCancellation(order) && !prior.stockDispatchObserved) ||
        (isVerifiedReturn(order) && prior.stockDispatchObserved));
    // Exact forward and reverse evidence can settle the lifecycle of this one
    // shipment. A cancelled return leaves the original sale in force.
    const sameShipment =
      !!prior?.stockShipmentId &&
      sameShipmentCoverage(prior, order) &&
      (!priorStatus ||
        (order.stockCancelledReturn &&
          prior.stockCancelledReturn &&
          prior.statusVerifiedAt === order.statusVerifiedAt)) &&
      !prior.shipments &&
      !order.shipments &&
      !order.stockIdentityConflict &&
      !order.marketplaceHold &&
      !!order.statusVerifiedAt;
    const confirmedReturn = sameShipment && order.stockConfirmedReturn && isVerifiedReturn(order);
    const cancelledReturn =
      sameShipment &&
      order.stockCancelledReturn &&
      order.marketplaceStatus === 'DELIVERED' &&
      order.stockDispatchObserved &&
      !order.stockReplacement &&
      !prior?.stockReplacement &&
      !prior?.stockReturnConflict &&
      !prior?.sellableReturnToken &&
      prior?.marketplaceStatus !== 'RETURNED' &&
      !order.stockReturnObserved &&
      !order.stockReconciliationRequired &&
      !order.stockReturnConflict;
    const needsReview =
      (prior?.stockReconciliationRequired &&
        !(
          prior.stockReplacementCancellationPending &&
          sameShipment &&
          order.stockReplacementCancelled &&
          !prior.stockDispatchObserved &&
          !prior.stockReturnObserved &&
          !prior.stockReturnConflict
        ) &&
        !resolvedLegacy &&
        !confirmedReturn &&
        !cancelledReturn) ||
      (prior?.stockCancelledReturn && !confirmedReturn && !cancelledReturn) ||
      order.stockReconciliationRequired ||
      (!preserveForwardEvidence &&
        !cancelledReturn &&
        prior?.stockReturnObserved &&
        !isVerifiedReturn(order) &&
        (!isVerifiedReturn(prior) || !isVerifiedSale(order))) ||
      (!preserveForwardEvidence &&
        (order.preDispatchWithoutCourierReturn || order.billingPreDispatchWithoutCourierReturn) &&
        (prior?.stockDispatchObserved || prior?.stockDisposition === 'cancelled'));
    const current: StockCoverageOrder = {
      ...(preserveForwardEvidence ? prior : order),
      ...status,
      locationId: order.locationId,
      ...(prior?.stockReplacement && { stockReplacement: true }),
      ...(prior?.stockReturnObserved && !cancelledReturn && { stockReturnObserved: true }),
      ...(isVerifiedReturn(prior ?? order) &&
        !cancelledReturn && {
          stockReturnVerified: true,
          stockDisposition: 'uncertain',
          eligibilityUnverified: true,
        }),
      invoiceNumber: order.invoiceNumber ?? prior?.invoiceNumber ?? null,
      ...(!order.shipments && prior?.stockShipmentId && { stockShipmentId: prior.stockShipmentId }),
      ...(scopedReturnConflict && !confirmedReturn && { stockReturnConflict: true }),
      ...(prior?.stockDispatchObserved && { stockDispatchObserved: true }),
      ...(needsReview && {
        stockReconciliationRequired: true,
        stockDisposition: 'uncertain',
        eligibilityUnverified: true,
      }),
    };
    // A later search can repeat the same cancellation while the exact
    // shipment lookup is down. Preserve the evidence needed for another retry.
    if (
      prior?.stockReplacementCancellationPending &&
      sameShipment &&
      order.stockReplacement &&
      order.marketplaceHold === false &&
      order.marketplaceStatus === 'CANCELLED' &&
      order.stockDisposition === 'uncertain' &&
      !order.stockReconciliationRequired &&
      !order.stockReplacementCancelled
    )
      current.stockReplacementCancellationPending = true;
    if (
      current.marketplaceStatus !== 'CANCELLED' ||
      current.marketplaceHold ||
      current.stockDispatchObserved ||
      current.stockReturnObserved ||
      current.stockReturnConflict
    )
      delete current.stockReplacementCancellationPending;
    if (needsReview && prior?.stockCancelledReturn) current.stockReturnObserved = true;
    // An invoice response can be newer than the shipment status it accompanied.
    const invoiceLookup = invoiceNeedsRetry ? 'failed' : order.invoiceLookup;
    if (invoiceLookup) current.invoiceLookup = invoiceLookup;
    else delete current.invoiceLookup;
    return current;
  }
}

export function mergeOrders(
  coverage: StockSyncCoverage,
  accountId: string,
  observed: FlipkartBillingOrder[],
  ctx: ReturnType<typeof configuration>,
  stockCheckedAt?: string,
  savedInputs?: ReturnType<Store['readReservationInputs']>,
) {
  const changedItems = new Set<string>();
  const proposalListings = new Set<string>();
  const releasedItems = new Set<string>();
  const journal = new Map(
    coverage.orders.map((entry) => [
      JSON.stringify([entry.accountId, entry.order.orderItemId]),
      entry,
    ]),
  );
  for (const observation of observed) {
    const key = JSON.stringify([accountId, observation.orderItemId]);
    const prior = journal.get(key)?.order;
    // Warehouse billing observations can lack a location. A later known location
    // fills this gap. Two different known locations still conflict.
    const order: StockCoverageOrder =
      prior?.locationId &&
      !observation.locationId &&
      prior.listingId === observation.listingId &&
      prior.sku === observation.sku
        ? { ...observation, locationId: prior.locationId }
        : observation;
    const current = mergedStockObservation(prior, order);
    if (prior?.firstStockObservedAt) current.firstStockObservedAt = prior.firstStockObservedAt;
    else if (!prior && stockCheckedAt) current.firstStockObservedAt = stockCheckedAt;
    // A one-shipment bill or return receipt covers only that original quantity.
    const expanded = prior && includesPreviousShipment(current, prior);
    const addedShipment =
      prior &&
      !current.stockIdentityConflict &&
      current.shipments?.some((part) => {
        if (isVerifiedCancellation(shipmentOrder(current, part))) return false;
        if (expanded)
          return part.shipmentId !== prior.stockShipmentId || isVerifiedCancellation(prior);
        const old = prior.shipments?.find((other) => other.shipmentId === part.shipmentId);
        return old && isVerifiedCancellation(shipmentOrder(prior, old));
      });
    const sameCoverage = prior && !expanded;
    const observedProof =
      (order.billingDeduction || order.billingShipmentDeductions) &&
      sameShipmentCoverage(current, order)
        ? order
        : undefined;
    if (sameCoverage && prior.sellableReturnToken)
      current.sellableReturnToken = prior.sellableReturnToken;
    if (sameCoverage && prior.verifiedDeduction)
      current.verifiedDeduction = prior.verifiedDeduction;
    if (observedProof?.billingDeduction || (sameCoverage && prior.billingDeduction))
      current.billingDeduction = observedProof?.billingDeduction ?? prior?.billingDeduction;
    if (sameCoverage && prior.verifiedShipmentDeductions)
      current.verifiedShipmentDeductions = prior.verifiedShipmentDeductions;
    if (expanded && prior?.verifiedDeduction && prior.stockShipmentId) {
      // The former single-shipment proof covers only that exact child. Carry it
      // into the split only after checking its original source and conversion.
      const mapping = mappedSaleListing(ctx, accountId, current);
      const item = mapping?.itemId && ctx.items.get(mapping.itemId);
      // A newer successful check may have put the original units back on hold
      // after the voucher disappeared. Its old proof cannot cover that hold.
      if (
        item &&
        mapping.packSize &&
        validSplitQuantities(current) &&
        !savedInputs?.[item.id]?.[accountId]?.orders?.[prior.orderItemId]
      ) {
        const oldToken = stockIdentityToken(
          ctx,
          accountId,
          prior,
          item,
          prior.quantity * mapping.packSize,
        );
        const newToken = stockIdentityToken(
          ctx,
          accountId,
          current,
          item,
          current.quantity * mapping.packSize,
        );
        if (newToken && oldToken === prior.verifiedDeduction.stockToken)
          current.verifiedShipmentDeductions = [
            { ...prior.verifiedDeduction, shipmentId: prior.stockShipmentId, stockToken: newToken },
          ];
      }
    }
    const billingShipments =
      observedProof?.billingShipmentDeductions ??
      (sameCoverage ? prior.billingShipmentDeductions : undefined);
    if (observedProof?.billingShipmentDeductions) delete current.billingDeduction;
    if (observedProof?.billingDeduction) delete current.billingShipmentDeductions;
    else if (billingShipments) current.billingShipmentDeductions = billingShipments;
    if (prior?.stockSyncQueued) {
      // Additional or reopened shipments can need more stock under the same order-item ID.
      if (
        addedShipment ||
        (isVerifiedCancellation(prior) &&
          (isVerifiedSale(current) || lifecycleUnits(ctx, accountId, current) !== null))
      )
        delete current.stockSyncQueued;
      else current.stockSyncQueued = true;
    }
    if (
      prior?.firstSeenUnmapped ||
      (!prior &&
        !mappedSaleItem(ctx, accountId, order) &&
        !unresolvedDestinations(ctx, accountId, order).length)
    )
      current.firstSeenUnmapped = true;
    journal.set(key, { accountId, order: current });
    if (prior && !isVerifiedCancellation(prior) && isVerifiedCancellation(current)) {
      for (const id of affectedStockItems(ctx, accountId, current)) releasedItems.add(id);
    }
    // A mixed sale and cancellation is marked uncertain at the order level.
    // A cancelled child alone does not represent an additional sale.
    const partialCancellation =
      prior &&
      isVerifiedSale(prior) &&
      !addedShipment &&
      current.shipments?.some((part) => isVerifiedCancellation(shipmentOrder(current, part)));
    if (
      (isVerifiedSale(current) && (!prior || !isVerifiedSale(prior))) ||
      (!partialCancellation &&
        lifecycleUnits(ctx, accountId, current) !== null &&
        (!prior || lifecycleUnits(ctx, accountId, prior) === null))
    ) {
      const listing = mappedSaleListing(ctx, accountId, current);
      if (listing?.itemId && ctx.items.get(listing.itemId)?.companyId === ctx.company.id)
        proposalListings.add(listing.id);
    }
    if (!prior || orderEvidence(current) !== orderEvidence(prior)) {
      for (const id of affectedStockItems(ctx, accountId, current)) changedItems.add(id);
    }
  }
  return { orders: [...journal.values()], changedItems, proposalListings, releasedItems };
}

// Different journals and simultaneous programme searches do not establish an
// order of events. A clean sale must not overwrite contradictory evidence.
export function mergeBillingObservations(
  coverage: StockSyncCoverage,
  accountId: string,
  observations: FlipkartBillingOrder[],
  ctx: ReturnType<typeof stockConfiguration>,
) {
  const sales = new Set(observations.filter(isVerifiedSale).map((order) => order.orderItemId));
  const ordered = observations.map((order) =>
    isVerifiedCancellation(order) && sales.has(order.orderItemId)
      ? { ...order, stockDisposition: 'uncertain' as const, eligibilityUnverified: true as const }
      : order,
  );
  const priority = (order: FlipkartBillingOrder) =>
    isVerifiedSale(order) ? 0 : isVerifiedCancellation(order) ? 1 : 2;
  ordered.sort((a, b) => priority(a) - priority(b));
  const merged = mergeOrders(coverage, accountId, ordered, ctx).orders;
  // A number and an explicitly missing number from the same check conflict,
  // regardless of which programme was searched first. A skipped lookup is neutral.
  const unavailable = new Map<string, 'failed' | 'missing'>();
  function observeInvoice(
    orderItemId: string,
    source: Pick<FlipkartBillingOrder, 'invoiceLookup' | 'invoiceNumber'>,
    shipmentId?: string,
  ) {
    const key = JSON.stringify([orderItemId, shipmentId]);
    if (source.invoiceLookup === 'failed') unavailable.set(key, 'failed');
    else if (source.invoiceLookup && !source.invoiceNumber && !unavailable.has(key))
      unavailable.set(key, 'missing');
  }
  for (const order of observations) {
    observeInvoice(order.orderItemId, order);
    if (order.stockShipmentId) observeInvoice(order.orderItemId, order, order.stockShipmentId);
    for (const part of order.shipments ?? [])
      observeInvoice(order.orderItemId, part, part.shipmentId);
  }
  function needsInvoiceRetry(orderItemId: string, number: string | null, shipmentId?: string) {
    const issue = unavailable.get(JSON.stringify([orderItemId, shipmentId]));
    return issue === 'failed' || (issue === 'missing' && !!number);
  }
  const unresolved = new Set(
    observations.filter((order) => !isBillEligible(order)).map((order) => order.orderItemId),
  );
  for (const row of merged) {
    if (row.accountId !== accountId) continue;
    if (unresolved.has(row.order.orderItemId) && hasUnverifiedCourierReturn(row.order)) {
      row.order = { ...row.order, stockDisposition: 'uncertain', eligibilityUnverified: true };
      delete row.order.postDispatchWithoutCourierReturn;
      delete row.order.billingPreDispatchWithoutCourierReturn;
      delete row.order.preDispatchWithoutCourierReturn;
    }
    const { orderItemId, invoiceNumber } = row.order;
    const shipments = row.order.shipments?.map((part) =>
      needsInvoiceRetry(orderItemId, part.invoiceNumber, part.shipmentId)
        ? { ...part, invoiceLookup: 'failed' as const }
        : part,
    );
    if (
      needsInvoiceRetry(orderItemId, invoiceNumber) ||
      shipments?.some((part) => part.invoiceLookup === 'failed')
    )
      row.order = { ...row.order, invoiceLookup: 'failed', ...(shipments && { shipments }) };
  }
  return merged;
}

// A past search result is not a second, simultaneous observation when a
// later exact lookup reconciles the same shipment. Preserve any voucher claim.
function supersedesArchivedStatus(current: StockCoverageOrder, old: StockCoverageOrder) {
  if (
    !current.stockShipmentId ||
    !sameShipmentCoverage(current, old) ||
    current.stockIdentityConflict ||
    old.stockIdentityConflict ||
    current.shipments ||
    !current.statusVerifiedAt ||
    !old.statusVerifiedAt ||
    Date.parse(current.statusVerifiedAt) < Date.parse(old.statusVerifiedAt) ||
    (old.invoiceNumber && old.invoiceNumber !== current.invoiceNumber) ||
    (old.stockReplacement && !current.stockReplacement) ||
    old.billingShipmentDeductions?.length ||
    old.sellableReturnToken
  )
    return false;
  if (current.stockConfirmedReturn && isVerifiedReturn(current))
    return (
      !isVerifiedCancellation(old) &&
      !(old.marketplaceStatus === 'RETURNED' && current.marketplaceStatus !== 'RETURNED')
    );
  if (current.stockCancelledReturn && current.marketplaceStatus === 'DELIVERED')
    return (
      !old.stockReturnConflict &&
      !isVerifiedCancellation(old) &&
      old.marketplaceStatus !== 'RETURNED'
    );
  return !!(
    current.stockReplacement &&
    (current.stockReplacementCancelled || current.stockReplacementVerified) &&
    !old.stockDispatchObserved &&
    !old.stockReturnObserved &&
    !old.stockReturnConflict &&
    (!old.stockReconciliationRequired ||
      (old.stockReplacementCancellationPending &&
        current.stockReplacementCancelled &&
        isVerifiedCancellation(current))) &&
    !isVerifiedCancellation(old)
  );
}

export function mergeRetainedBillOrders(
  coverage: StockSyncCoverage,
  accountId: string,
  archived: FlipkartBillingOrder[],
  ctx: ReturnType<typeof stockConfiguration>,
) {
  const retained = coverage.orders
    .filter((row) => row.accountId === accountId)
    .map((row) => row.order);
  const byItem = new Map(retained.map((row) => [row.orderItemId, row]));
  return mergeBillingObservations(
    { ...coverage, orders: coverage.orders.filter((row) => row.accountId !== accountId) },
    accountId,
    [
      ...retained,
      ...archived.map((row: StockCoverageOrder) => {
        // Carry the older shipment's dispatch and return history into the verified split.
        const current = byItem.get(row.orderItemId);
        if (current && supersedesArchivedStatus(current, row))
          return {
            ...current,
            ...(row.billingDeduction && { billingDeduction: row.billingDeduction }),
          };
        if (current && includesPreviousShipment(current, row))
          return mergedStockObservation(row, current);
        // Only the stock journal owns confirmations for its current tracking period.
        const order = { ...row };
        delete order.verifiedDeduction;
        delete order.verifiedShipmentDeductions;
        delete order.sellableReturnToken;
        return order;
      }),
    ],
    ctx,
  );
}

/** Billing may have seen a seller-fulfilled sale that later stock reads omit.
 * Apply the confirmed stock mappings while preserving the stock journal's
 * own receipts and keeping warehouse-only orders in billing. */
export function bindHistoricalStockOrders(
  coverage: StockSyncCoverage,
  ctx: ReturnType<typeof stockConfiguration>,
  accountId: string,
  history: { group: BillingFulfilment; order: StockCoverageOrder }[],
  mappings: Listing[],
) {
  const mappingIds = new Set(mappings.map((listing) => listing.id));
  const retained = new Map(
    coverage.orders
      .filter((row) => row.accountId === accountId)
      .map((row) => [row.order.orderItemId, row]),
  );
  const archived = new Map<string, typeof history>();
  for (const row of history) {
    const rows = archived.get(row.order.orderItemId) ?? [];
    rows.push(row);
    archived.set(row.order.orderItemId, rows);
  }
  const boundIds = new Set<string>();
  const applies = (order: StockCoverageOrder) => {
    const mapping = mappedSaleListing(ctx, accountId, order);
    return (
      (mapping && mappingIds.has(mapping.id)) ||
      (!mapping &&
        unresolvedDestinations(ctx, accountId, order).some((listing) =>
          mappingIds.has(listing.id),
        )) ||
      (order.stockIdentityConflict && conflictStockItems(ctx, accountId, order, mappings)?.length)
    );
  };
  for (const [id, receipts] of archived) {
    const previous = retained.get(id);
    const stock = receipts
      .filter(
        ({ group, order }) => (group === 'standard' || group === 'selfShip') && !!order.locationId,
      )
      .map((row) => row.order);
    if (
      (!previous && !stock.length) ||
      (!(previous && applies(previous.order)) && !receipts.some((row) => applies(row.order)))
    )
      continue;
    boundIds.add(id);
    const [merged] = mergeRetainedBillOrders(
      { ...coverage, orders: previous ? [previous] : [] },
      accountId,
      stock,
      ctx,
    );
    const warehouse = receipts.filter(({ group }) => group !== 'standard' && group !== 'selfShip');
    if (warehouse.length || merged.order.stockIdentityConflict) {
      // An existing stock receipt owns any verified deductions and return history.
      // Multiple fulfilment programmes or contradictory stock destinations need review.
      const original = previous?.order ?? merged.order;
      const destinations = observedDestinations([
        original,
        merged.order,
        ...receipts.map((row) => row.order),
      ]);
      const conflict = {
        ...original,
        stockIdentityConflict: true as const,
        stockConflictDestinations: destinations,
      };
      merged.order = conflict;
    }
    if (previous) previous.order = merged.order;
    else coverage.orders.push(merged);
  }
  return boundIds;
}

function orderVersion({ accountId, order }: StockSyncCoverage['orders'][number]) {
  return JSON.stringify([accountId, order.orderItemId, orderEvidence(order)]);
}

/** Order matching can discover a sale or a competing bill claim before the stock search. */
export function readBillingClaims(
  store: Store,
  coverage: StockSyncCoverage,
  rules: ReturnType<typeof stockConfiguration>['rules'],
  to: string,
) {
  const claims = rules.map(({ accountId }) => ({
    accountId,
    history: store.readBillingOrders(coverage.companyId, accountId, coverage.from, to),
  }));
  const version = claims.some(({ history }) => history.length)
    ? fingerprint(
        claims.map(({ accountId, history }) => [
          accountId,
          history.map(({ group, order }) => [group, order.orderItemId, orderEvidence(order)]),
        ]),
      )
    : undefined;
  return { claims, version };
}

/** A sale can reopen or lose a bill after the last check, even with the same ID and cutoff. */
export function reservationVersions(
  ctx: ReturnType<typeof stockConfiguration>,
  coverage: StockSyncCoverage,
) {
  const evidence = new Map<string, string[]>();
  function add(id: string, value: string) {
    const values = evidence.get(id);
    if (values) values.push(value);
    else evidence.set(id, [value]);
  }
  for (const entry of coverage.orders) {
    const version = orderVersion(entry);
    for (const id of affectedStockItems(ctx, entry.accountId, entry.order)) add(id, version);
  }
  const items = new Map(
    ctx.state.items
      .filter((item) => item.companyId === coverage.companyId)
      .map((item) => [item.externalId, item.id]),
  );
  for (const link of ctx.billing.links) {
    const id = items.get(link.itemId);
    if (id && link.companyId === coverage.companyId) add(id, JSON.stringify(link));
  }
  return new Map([...evidence].map(([id, values]) => [id, fingerprint(values.sort())]));
}

function journalVersion(c: StockSyncCoverage | null) {
  return c && fingerprint([c.from, c.signature, c.orders.map(orderVersion).sort()]);
}

/** Record the accepted sale and its affected listings in one transaction. The
 * receipt survives a shortened/failed survey and a seller reopening the app. */
function saveOrderReceipts(
  store: Store,
  ctx: ReturnType<typeof configuration>,
  coverage: StockSyncCoverage,
  salesToQueue: StockSyncCoverage['orders'],
  changedItems: Set<string>,
  proposalListings: Set<string>,
  releasedItems: Set<string>,
) {
  const affected = new Set(releasedItems);
  for (const { accountId, order: o } of salesToQueue) {
    if (
      o.stockSyncQueued ||
      !(isVerifiedSale(o) || isVerifiedReturn(o) || lifecycleUnits(ctx, accountId, o) !== null)
    )
      continue;
    // A sale at a previously mapped pickup can arrive while the catalogue omits it.
    // Queue its shared stock so eligible siblings show the hold and retry after recovery.
    const items = affectedStockItems(ctx, accountId, o);
    if (!items.length) continue;
    o.stockSyncQueued = true;
    for (const id of items) affected.add(id);
  }
  if (!affected.size && !changedItems.size && !proposalListings.size) {
    store.saveStockCoverage(coverage);
    return false;
  }
  const token = randomUUID();
  let queued = false;
  store.saveStockCoverage(coverage, (state) => {
    invalidateReservationDrafts(state, changedItems);
    for (const listing of state.listings)
      if (proposalListings.has(listing.id)) queueOrderProposal(state, listing);
    if (!state.companies.some((c) => c.id === ctx.company.id && c.automation)) return;
    for (const listing of state.listings)
      if (listing.itemId && affected.has(listing.itemId) && listing.verified && !listing.paused) {
        listing.orderSyncPending = token;
        queued = true;
      }
  });
  return queued ? token : false;
}

type ReconciledOrder = ReviewedOrder & {
  accountId: string;
  itemId: string | null;
  match?: Pick<BilledOrderItem, 'bill' | 'method'>;
  // Null covers the company when the order itself changed identity.
  affectedItems: string[] | null;
  stockToken?: string;
  missingVerifiedBill?: boolean;
  changedBillAssignment?: boolean;
  packageUnavailable?: boolean;
};

function physicalReturnToken(entry: ReconciledOrder) {
  return entry.stockToken && fingerprint([entry.stockToken, entry.order.stockShipmentId]);
}

/** Record only vouchers this check verified. A later terminal shipment can then recheck its original bill. */
function shipmentProofs(
  row: ReconciledOrder,
  companyId: string,
  links: ReturnType<Store['readBilling']>['links'],
  previous: ShipmentDeduction[] | undefined,
) {
  if (
    row.match ||
    !row.stockToken ||
    (row.result.status === 'review' && row.result.reviewHoldUnits === undefined)
  )
    return previous;
  const proofs = new Map(previous?.map((proof) => [proof.shipmentId, proof]));
  for (const part of row.result.shipments ?? []) {
    if (!part.bill || !part.method) continue;
    const saved =
      part.method === 'seller-confirmed' &&
      links.find(
        (link) =>
          link.companyId === companyId &&
          link.accountId === row.accountId &&
          link.orderItemId === row.order.orderItemId &&
          link.shipmentId === part.shipmentId &&
          link.billId === part.bill?.id,
      );
    if (part.method === 'seller-confirmed' && !saved) continue;
    // An amended voucher can now identify a different forward shipment. Its old allocation expires.
    for (const proof of proofs.values())
      if (proof.billId === part.bill.id && proof.shipmentId !== part.shipmentId)
        proofs.delete(proof.shipmentId);
    proofs.set(part.shipmentId, {
      shipmentId: part.shipmentId,
      stockToken: row.stockToken,
      billId: part.bill.id,
      ...(saved && { linkFingerprint: saved.fingerprint }),
    });
  }
  return proofs.size
    ? [...proofs.values()].sort((a, b) => a.shipmentId.localeCompare(b.shipmentId))
    : undefined;
}

export function stockIdentityToken(
  ctx: ReturnType<typeof configuration>,
  accountId: string,
  order: StockCoverageOrder,
  item: StockItem,
  quantity: number,
  purpose: 'stock' | 'billing' = 'stock',
) {
  const listing = mappedSaleListing(ctx, accountId, order, purpose);
  return (
    listing &&
    confirmedOrderStockToken(
      ctx,
      accountId,
      order,
      listing,
      item,
      quantity,
      ctx.market.accounts.find((account) => account.id === accountId)?.sellerId,
    )
  );
}

export function confirmedOrderStockToken(
  ctx: ReturnType<typeof configuration>,
  accountId: string,
  order: StockCoverageOrder,
  listing: Listing,
  item: StockItem,
  quantity: number,
  sellerId: string | null | undefined,
) {
  return fingerprint([
    ctx.company.id,
    accountId,
    sellerId,
    order.orderItemId,
    orderGeometry(order),
    ...(order.shipments ? [shipmentIdentity(order)] : []),
    listing.id,
    listing.packSize,
    item.id,
    item.externalId,
    item.unit,
    quantity,
    ctx.rules.find((rule) => rule.accountId === accountId)?.ledgerId,
  ]);
}

function unresolvedDestinations(
  ctx: ReturnType<typeof configuration>,
  accountId: string,
  order: StockCoverageOrder,
  purpose: 'stock' | 'billing' = 'stock',
) {
  const catalogueSku = ctx.market.listings.find(
    (l) => l.accountId === accountId && l.id === order.listingId,
  )?.sku;
  return ctx.bindings.filter(
    (l) =>
      (purpose === 'billing' || !billingOnlyMapping(l)) &&
      l.accountId === accountId &&
      (!order.locationId || l.location === order.locationId) &&
      (l.skuMappingId === order.listingId || l.sku === order.sku || l.sku === catalogueSku),
  );
}

function stockDestinationIssue(ctx: ReturnType<typeof configuration>, listing: Listing) {
  const verifiedPickup = ctx.mappedOffers
    .get(listing.id)
    ?.some((remote) => hasObservedStockPickup(listing, remote));
  return stockMappingIssue(ctx.state, listing, !verifiedPickup);
}

function orderConflictMessage(items: string[] | null) {
  return items?.length === 0
    ? 'A recorded order changed its identity, quantity or dispatch history. Its listings have no Tally stock mapping. This order does not reserve stock.'
    : 'A recorded order changed its identity, quantity or dispatch history. Review this order before using its stock.';
}

export function affectedStockItems(
  ctx: ReturnType<typeof configuration>,
  accountId: string,
  order: StockCoverageOrder,
) {
  if (order.stockIdentityConflict)
    return (
      conflictStockItems(ctx, accountId, order) ??
      ctx.state.items.filter((item) => item.companyId === ctx.company.id).map((item) => item.id)
    );
  const itemId = mappedSaleItem(ctx, accountId, order);
  const items = itemId
    ? [itemId]
    : unresolvedDestinations(ctx, accountId, order).map((listing) => listing.itemId!);
  return items.filter((id) => ctx.items.get(id)?.companyId === ctx.company.id);
}

function lifecycleUnits(
  ctx: ReturnType<typeof configuration>,
  accountId: string,
  order: StockCoverageOrder,
) {
  if (
    order.stockIdentityConflict ||
    isVerifiedSale(order) ||
    isVerifiedCancellation(order) ||
    isVerifiedReturn(order) ||
    !validSplitQuantities(order) ||
    !Number.isSafeInteger(order.quantity)
  )
    return null;
  const mapping = mappedSaleListing(ctx, accountId, order);
  return mappedUnits(order, mapping ?? undefined);
}

export function reconcileOrders(
  ctx: ReturnType<typeof configuration>,
  coverage: StockSyncCoverage,
  vouchers: Map<string, TallySalesBill[]>,
  purpose: 'stock' | 'billing' = 'stock',
  priorBilling = new Map<
    string,
    Pick<StockCoverageOrder, 'billingDeduction' | 'billingShipmentDeductions'>
  >(),
) {
  const reconciled: ReconciledOrder[] = [];
  const claims = new Map<string, ReconciledOrder>();
  const unverifiedClaims = new Set<string>();
  const knownBills = [...vouchers.values()].flat();
  for (const rule of ctx.rules) {
    const orders = coverage.orders
      .filter((e) => e.accountId === rule.accountId)
      .map((e) => e.order);
    const reversedOrders = new Set<string>();
    const retiredLinks = new Set<string>();
    const previouslyMatchedBills = new Map<string, string>();
    const billingReceipts = (order: StockCoverageOrder) =>
      priorBilling.get(JSON.stringify([rule.accountId, order.orderItemId])) ?? order;
    const changedReceiptScopes = new Map<
      string,
      Pick<StockCoverageOrder, 'billingDeduction' | 'billingShipmentDeductions'>
    >();
    const previouslyMatchedShipments = new Map<string, Map<string, string>>();
    const accountedShipments = new Map<string, Set<string>>();
    const pendingTerminalBills = new Map<string, Map<string, string>>();
    for (const order of orders) {
      const receipts = billingReceipts(order);
      const billingParts = receipts.billingShipmentDeductions;
      const earlierBill = receipts.billingDeduction;
      const terminalParts = order.shipments?.filter((part) => {
        const child = shipmentOrder(order, part);
        return isVerifiedReturn(child) || isVerifiedCancellation(child);
      });
      const terminal = isVerifiedReturn(order) || isVerifiedCancellation(order);
      if (
        !terminal &&
        !isPendingReturn(order) &&
        !terminalParts?.length &&
        !hasUnverifiedCourierReturn(order) &&
        !order.shipments?.some((part) => hasUnverifiedCourierReturn(shipmentOrder(order, part)))
      )
        continue;
      if (
        !earlierBill &&
        !order.verifiedDeduction &&
        !billingParts?.length &&
        !order.verifiedShipmentDeductions?.length
      )
        continue;
      const mapping = mappedSaleListing(ctx, rule.accountId, order, purpose);
      const item = mapping?.itemId && ctx.items.get(mapping.itemId);
      if (!item || !mapping?.packSize) continue;
      const token = stockIdentityToken(
        ctx,
        rule.accountId,
        order,
        item,
        order.quantity * mapping.packSize,
        purpose,
      );
      if (!token) continue;
      const currentBillingParts = billingParts?.filter((proof) => proof.stockToken === token);
      const replacedShipmentProofs =
        earlierBill?.stockToken === token &&
        order.verifiedShipmentDeductions?.some((proof) => proof.stockToken === token);
      const replacedWholeProof =
        !!currentBillingParts?.length && order.verifiedDeduction?.stockToken === token;
      if (terminalParts?.length && (replacedShipmentProofs || replacedWholeProof))
        changedReceiptScopes.set(order.orderItemId, {
          billingDeduction: earlierBill,
          billingShipmentDeductions: currentBillingParts,
        });
      if (
        terminalParts?.length &&
        !replacedShipmentProofs &&
        (billingParts?.length || order.verifiedShipmentDeductions?.length)
      ) {
        previouslyMatchedShipments.set(
          order.orderItemId,
          previouslyMatchedShipmentBills(
            { ...order, billingShipmentDeductions: billingParts },
            token,
          ),
        );
        const accounted = new Set<string>();
        const pending = new Map<string, string>();
        for (const part of terminalParts) {
          const stock = order.verifiedShipmentDeductions?.find(
            (p) => p.shipmentId === part.shipmentId,
          );
          const proof = billingParts?.find((p) => p.shipmentId === part.shipmentId) ?? stock;
          if (!proof || proof.stockToken !== token) continue;
          if (
            proof.linkFingerprint &&
            !ctx.billing.links.some(
              (link) =>
                link.companyId === rule.companyId &&
                link.accountId === rule.accountId &&
                link.orderItemId === order.orderItemId &&
                link.shipmentId === part.shipmentId &&
                link.fingerprint === proof.linkFingerprint,
            )
          )
            continue;
          if (
            stock?.stockToken === token &&
            stock.billId === proof.billId &&
            stock.linkFingerprint === proof.linkFingerprint &&
            !knownBills.some(
              (bill) =>
                bill.externalId === proof.billId &&
                bill.lines.some((line) => line.itemExternalId === item.externalId),
            )
          )
            accounted.add(part.shipmentId);
          else pending.set(part.shipmentId, proof.billId);
        }
        if (accounted.size) accountedShipments.set(order.orderItemId, accounted);
        if (pending.size) pendingTerminalBills.set(order.orderItemId, pending);
      }
      if (replacedWholeProof || (!earlierBill && !order.verifiedDeduction)) continue;
      const prior = earlierBill ?? order.verifiedDeduction!;
      if (
        prior.stockToken === token &&
        (!prior.linkFingerprint ||
          (isPendingReturn(order) &&
            ctx.billing.links.some(
              (link) =>
                link.companyId === ctx.company.id &&
                link.accountId === rule.accountId &&
                link.orderItemId === order.orderItemId &&
                !link.shipmentId &&
                link.billId === prior.billId &&
                link.fingerprint === prior.linkFingerprint,
            ))) &&
        (!order.verifiedDeduction || order.verifiedDeduction.billId === prior.billId)
      )
        previouslyMatchedBills.set(order.orderItemId, prior.billId);
      const deduction = order.verifiedDeduction;
      if (
        (!terminal && !terminalParts?.length) ||
        !deduction ||
        deduction.stockToken !== token ||
        (earlierBill &&
          (deduction.billId !== earlierBill.billId ||
            deduction.linkFingerprint !== earlierBill.linkFingerprint))
      )
        continue;
      if (
        knownBills.some(
          (bill) =>
            bill.externalId === deduction.billId &&
            bill.lines.some((line) => line.itemExternalId === item.externalId),
        )
      )
        continue;
      if (deduction.linkFingerprint) {
        const linked = ctx.billing.links.find(
          (link) =>
            link.companyId === ctx.company.id &&
            link.accountId === rule.accountId &&
            link.orderItemId === order.orderItemId,
        );
        if (linked?.fingerprint !== deduction.linkFingerprint) continue;
        retiredLinks.add(order.orderItemId);
      }
      if (terminal) reversedOrders.add(order.orderItemId);
      // Reversing a whole voucher settles only terminal shipments. Open siblings still need billing.
      if (terminalParts?.length)
        accountedShipments.set(
          order.orderItemId,
          new Set(terminalParts.map((part) => part.shipmentId)),
        );
    }
    const { rows, unverifiedBillItems, lifecycleHolds } = matchBills(
      rule,
      rule,
      {
        orders,
        bills: vouchers.get(rule.accountId) ?? [],
        knownOrders: coverage.orders,
        knownBills,
        previouslyMatchedBills,
        previouslyMatchedShipments,
        accountedShipments,
      },
      retiredLinks.size || accountedShipments.size
        ? {
            ...ctx.billing,
            links: ctx.billing.links.filter(
              (link) =>
                link.companyId !== ctx.company.id ||
                link.accountId !== rule.accountId ||
                (!retiredLinks.has(link.orderItemId) &&
                  (!link.shipmentId ||
                    !accountedShipments.get(link.orderItemId)?.has(link.shipmentId))),
            ),
          }
        : ctx.billing,
      ctx.state,
      ctx.market.listings,
    );
    for (const key of unverifiedBillItems) unverifiedClaims.add(key);
    const byId = new Map(rows.map((row) => [row.orderItemId, row]));
    for (const order of orders) {
      const mapping = mappedSaleListing(ctx, rule.accountId, order, purpose);
      const itemId = mapping?.itemId ?? null;
      const destinations = mapping
        ? [mapping]
        : unresolvedDestinations(ctx, rule.accountId, order, purpose);
      const result: PendingOrderResult = {
        orderItemId: order.orderItemId,
        status: 'unmapped',
        reason: 'This order is waiting for its listing and location to be mapped.',
        baseUnits: null,
      };
      const entry: ReconciledOrder = {
        accountId: rule.accountId,
        order,
        itemId,
        result,
        affectedItems: destinations.map((listing) => listing.itemId!),
      };
      reconciled.push(entry);
      if (order.stockIdentityConflict) {
        entry.affectedItems = conflictStockItems(ctx, rule.accountId, order);
        result.status = 'review';
        result.reason = orderConflictMessage(entry.affectedItems);
        continue;
      }
      const row = byId.get(order.orderItemId);
      if (row?.shipments) {
        result.shipments = row.shipments;
        result.billedQuantity = row.billedQuantity;
        result.remainingBaseUnits = row.remainingBaseUnits;
      }
      if (row?.unverifiedShipmentLinks)
        result.unverifiedShipmentLinks = row.unverifiedShipmentLinks;
      // A stock receipt for the old allocation cannot settle the replacement voucher or its reversal.
      // Fresh matching evidence lets the stock reader verify the new allocation independently.
      const replacement = changedReceiptScopes.get(order.orderItemId);
      if (
        replacement &&
        (replacement.billingDeduction
          ? row?.bill?.id !== replacement.billingDeduction.billId
          : replacement.billingShipmentDeductions?.some(
              (proof) =>
                !row?.shipments?.some(
                  (part) => part.shipmentId === proof.shipmentId && part.bill?.id === proof.billId,
                ),
            ))
      ) {
        markClaimConflict(
          entry,
          'The bill allocation changed between the whole order and its shipments. Verify the current Tally deductions before releasing stock.',
        );
        continue;
      }
      const unsettled = pendingTerminalBills.get(order.orderItemId);
      if (
        unsettled &&
        [...unsettled].some(
          ([id, billId]) =>
            !row?.shipments?.some((part) => part.shipmentId === id && part.bill?.id === billId),
        )
      ) {
        markClaimConflict(
          entry,
          'A previously matched shipment bill has changed or its deduction could not be verified. Recheck the bill before releasing these units.',
        );
        continue;
      }
      if (
        isVerifiedCancellation(order) &&
        row?.status !== 'matched' &&
        !((purpose === 'billing' || order.shipments) && row?.status === 'review') &&
        !reversedOrders.has(order.orderItemId)
      ) {
        result.status = 'cancelled';
        result.reason = 'The verified cancellation releases this order’s reservation.';
        continue;
      }
      const mappingIssue = destinations
        .map((listing) => stockDestinationIssue(ctx, listing))
        .find((issue) => issue !== undefined);
      if (mappingIssue) {
        result.status = 'review';
        result.reason = mappingIssue;
        continue;
      }
      if (!itemId) {
        if (entry.affectedItems?.length) {
          result.status = 'review';
          result.reason = `An order has no unique verified stock mapping for ${order.sku}, pickup ${order.locationId || 'unknown'}. Check the listing and pickup in Inventory.`;
        }
        continue;
      }
      if (ctx.items.get(itemId)?.companyId !== ctx.company.id) continue;
      if (
        mapping?.packSource === 'packages' &&
        !mapping.packageAvailable &&
        mapping.packageCount === mapping.packSize
      ) {
        // A temporary catalogue outage prevents verification without disproving the
        // confirmed conversion. A changed count or missing pickup was handled above.
        entry.packageUnavailable = true;
        result.status = 'review';
        result.reason = 'Refresh the reported package count before checking the shared stock.';
        continue;
      }
      const returned = isVerifiedReturn(order);
      // A missing lifecycle fact can change whether these units are needed, but
      // cannot increase their verified maximum. Keep disputed deductions separate.
      const priorBill = billingReceipts(order);
      const item = ctx.items.get(itemId)!;
      const originalProofs = [
        ...(order.verifiedDeduction ? [{ ...order.verifiedDeduction, shipmentId: undefined }] : []),
        ...(order.verifiedShipmentDeductions ?? []),
      ];
      if (originalProofs.length) {
        const units = mappedUnits(order, mapping ?? undefined);
        const token = units && stockIdentityToken(ctx, rule.accountId, order, item, units, purpose);
        entry.changedBillAssignment = originalProofs.some((proof) => {
          const assignment = ctx.billing.links.find(
            (link) =>
              link.companyId === ctx.company.id &&
              link.accountId === rule.accountId &&
              link.orderItemId === order.orderItemId &&
              (!link.shipmentId || !proof.shipmentId || link.shipmentId === proof.shipmentId),
          );
          return (
            assignment?.fingerprint !== proof.linkFingerprint ||
            (!!assignment &&
              (assignment.billId !== proof.billId || assignment.shipmentId !== proof.shipmentId))
          );
        });
        const newerProofs = [
          ...(priorBill.billingDeduction
            ? [{ ...priorBill.billingDeduction, shipmentId: undefined }]
            : []),
          ...(priorBill.billingShipmentDeductions ?? []),
        ];
        entry.missingVerifiedBill =
          !!token &&
          validSplitQuantities(order) &&
          !entry.changedBillAssignment &&
          !row?.unverifiedShipmentLinks?.length &&
          originalProofs.every((p) => p.stockToken === token) &&
          newerProofs.every((p) =>
            originalProofs.some(
              (old) =>
                old.shipmentId === p.shipmentId &&
                old.billId === p.billId &&
                old.stockToken === p.stockToken &&
                old.linkFingerprint === p.linkFingerprint,
            ),
          ) &&
          !knownBills.some(
            (bill) =>
              bill.lines.some((line) => line.itemExternalId === item.externalId) &&
              (originalProofs.some((p) => p.billId === bill.externalId) || refersTo(bill, order)),
          );
      }
      const maximumUnits = lifecycleUnits(ctx, rule.accountId, order);
      // A held pre-dispatch order may have no invoice yet. Reserve the entire
      // confirmed pack even when billing cannot establish a match.
      const heldBeforeDispatch =
        order.marketplaceHold &&
        !order.shipments &&
        ['APPROVED', 'PACKING_IN_PROGRESS', 'FORM_FAILED', 'PACKED', 'READY_TO_DISPATCH'].includes(
          order.marketplaceStatus ?? '',
        ) &&
        !order.stockDispatchObserved &&
        !order.stockReturnObserved &&
        !order.stockReturnConflict &&
        !order.stockReconciliationRequired &&
        order.stockDisposition !== 'cancelled';
      const pendingReturn = isPendingReturn(order);
      // A delivered order can retain contradictory return observations. Reserve
      // its known pack without treating the return as a receipt or a cancellation.
      const disputedDelivery =
        !order.shipments &&
        order.marketplaceStatus === 'DELIVERED' &&
        order.stockReconciliationRequired &&
        order.stockDispatchObserved &&
        !order.stockReplacement &&
        !order.stockCancelledReturn &&
        !order.sellableReturnToken &&
        !entry.changedBillAssignment &&
        !order.stockIdentityConflict &&
        !order.marketplaceHold &&
        (order.stockReturnObserved ||
          order.stockReturnConflict ||
          order.stockDisposition === 'uncertain') &&
        !order.verifiedShipmentDeductions?.length &&
        !priorBill.billingShipmentDeductions?.length;
      const pendingCancellation =
        order.stockReplacement &&
        order.marketplaceStatus === 'CANCELLED' &&
        !order.shipments &&
        !order.stockDispatchObserved &&
        !order.stockReturnConflict &&
        !order.stockReturnObserved;
      const holdOutstanding =
        (heldBeforeDispatch || pendingReturn || pendingCancellation || disputedDelivery) &&
        !row?.bill &&
        !ctx.billing.links.some(
          (link) =>
            link.companyId === ctx.company.id &&
            link.accountId === rule.accountId &&
            link.orderItemId === order.orderItemId,
        );
      const bound =
        lifecycleHolds.get(order.orderItemId) ??
        (holdOutstanding ? maximumUnits : null) ??
        (!order.shipments &&
        row?.status === 'unmatched' &&
        (hasUnverifiedCourierReturn(order) || isActiveReplacement(order))
          ? row.baseUnits
          : null);
      // Cancelling a customer return leaves the sale in force. A first bill
      // goes through normal matching. A previous deduction must still agree.
      const firstSaleCheck =
        order.stockCancelledReturn &&
        !originalProofs.length &&
        !priorBill.billingDeduction &&
        !priorBill.billingShipmentDeductions?.length &&
        !order.shipments &&
        order.marketplaceStatus === 'DELIVERED' &&
        order.stockDispatchObserved &&
        !order.stockReplacement &&
        !order.stockReconciliationRequired &&
        (isVerifiedSale(order) || hasUnverifiedCourierReturn(order));
      if (order.stockCancelledReturn && !firstSaleCheck) {
        const proof = order.verifiedDeduction;
        const token =
          row?.baseUnits &&
          stockIdentityToken(ctx, rule.accountId, order, item, row.baseUnits, purpose);
        if (
          !proof ||
          proof.stockToken !== token ||
          row?.status !== 'matched' ||
          row.bill?.id !== proof.billId ||
          entry.changedBillAssignment ||
          order.stockReconciliationRequired ||
          order.stockReturnConflict ||
          order.stockReturnObserved ||
          order.marketplaceStatus !== 'DELIVERED' ||
          order.invoiceLookup === 'failed' ||
          (priorBill.billingDeduction && priorBill.billingDeduction.billId !== proof.billId)
        ) {
          markClaimConflict(entry, cancelledReturnIssue);
          continue;
        }
      }
      if (
        bound != null &&
        maximumUnits !== null &&
        ((!order.verifiedDeduction && !priorBill.billingDeduction) ||
          (disputedDelivery && holdOutstanding && entry.missingVerifiedBill)) &&
        (!order.shipments ||
          [
            ...(order.verifiedShipmentDeductions ?? []),
            ...(priorBill.billingShipmentDeductions ?? []),
          ].every((proof) =>
            row?.shipments?.some(
              (part) => part.shipmentId === proof.shipmentId && part.bill?.id === proof.billId,
            ),
          ))
      ) {
        result.status = 'review';
        result.baseUnits = maximumUnits;
        result.reason = `The sale, return or cancellation status needs review. ${bound} ${ctx.items.get(itemId)!.unit} held for this order until it is resolved.`;
        if (heldBeforeDispatch)
          result.reason =
            'Flipkart has this order on hold. ' +
            bound +
            ' ' +
            item.unit +
            ' reserved. Stock updates continue for the remaining units.';
        if (pendingReturn || pendingCancellation || disputedDelivery)
          result.reason =
            'Waiting for Flipkart to confirm the ' +
            (pendingCancellation ? 'replacement cancellation' : 'return') +
            '. ' +
            bound +
            ' ' +
            item.unit +
            ' reserved. Stock updates continue for the remaining units.';
        result.reviewHoldUnits = bound;
        // A billed sibling still participates in voucher-ownership checks below.
        if (!row?.shipments?.some((part) => part.bill)) continue;
      }
      if (
        result.reviewHoldUnits === undefined &&
        !isVerifiedSale(order) &&
        !returned &&
        !isVerifiedCancellation(order) &&
        !(
          (hasUnverifiedCourierReturn(order) ||
            isActiveReplacement(order) ||
            (pendingReturn &&
              !!row?.bill &&
              !entry.changedBillAssignment &&
              previouslyMatchedBills.get(order.orderItemId) === row.bill.id)) &&
          row?.status === 'matched'
        ) &&
        !(
          order.shipments &&
          row?.remainingBaseUnits !== undefined &&
          !order.stockReconciliationRequired
        )
      ) {
        result.status = 'review';
        result.reason =
          'An order for this item has an unresolved sale, return or cancellation status. Check the order before increasing stock.';
        continue;
      }
      result.baseUnits = row?.baseUnits ?? null;
      if (row?.baseUnits)
        entry.stockToken =
          stockIdentityToken(ctx, rule.accountId, order, item, row.baseUnits, purpose) ?? undefined;
      const prior = billingReceipts(order).billingDeduction;
      const seenBill = prior?.stockToken === entry.stockToken ? prior : undefined;
      if (
        reversedOrders.has(order.orderItemId) &&
        row?.status === 'unmatched' &&
        (!seenBill || seenBill.billId === order.verifiedDeduction?.billId)
      ) {
        result.status = 'accounted';
        result.reason =
          'A verified Tally stock deduction ended this reservation. Shared stock follows the current Tally balance.';
        continue;
      }
      if (
        returned &&
        seenBill &&
        row?.status === 'unmatched' &&
        (!seenBill.linkFingerprint ||
          ctx.billing.links.some(
            (link) =>
              link.companyId === ctx.company.id &&
              link.accountId === rule.accountId &&
              link.orderItemId === order.orderItemId &&
              link.fingerprint === seenBill.linkFingerprint,
          ))
      ) {
        result.status = 'review';
        result.reason =
          'Order matching previously found a Tally bill, but its stock deduction could not be verified. Reconcile that bill before releasing these units.';
        continue;
      }
      if (
        !row ||
        row.baseUnits === null ||
        (row.status === 'review' && result.reviewHoldUnits === undefined) ||
        row.status === 'unmapped'
      ) {
        result.status = 'review';
        result.reason =
          'An order needs billing or pack review. ' +
          (row?.reason ?? 'Check Order matching and Inventory.');
        continue;
      }
      if (
        returned &&
        row.status === 'unmatched' &&
        order.verifiedDeduction &&
        knownBills.some(
          (bill) =>
            bill.externalId === order.verifiedDeduction!.billId &&
            bill.lines.some((line) => line.itemExternalId === item.externalId),
        )
      ) {
        result.status = 'review';
        result.reason =
          'The previously verified Tally bill has a different stock deduction or order reference. Reconcile the bill before releasing these units.';
        continue;
      }
      const shipmentBills = row.shipments?.flatMap((part) => (part.bill ? [part.bill] : [])) ?? [];
      const verifiedBills = row.bill && row.status === 'matched' ? [row.bill] : shipmentBills;
      let conflictingClaim = false;
      for (const bill of verifiedBills) {
        const key = billItemKey(bill.id, item.externalId);
        const claimed = claims.get(key);
        if (claimed && claimed !== entry) {
          conflictingClaim = true;
          markClaimConflict(claimed);
        } else {
          claims.set(key, entry);
        }
      }
      if (conflictingClaim) {
        markClaimConflict(entry);
      } else if (result.reviewHoldUnits !== undefined) {
        continue;
      } else if (row.status === 'matched' && (row.bill || shipmentBills.length)) {
        result.status = 'matched';
        result.reason = row.reason;
        if (row.bill)
          entry.match = {
            bill: row.bill,
            method: row.manualBillId === row.bill.id ? 'seller-confirmed' : 'automatic',
          };
      } else {
        const outstandingUnits = row.remainingBaseUnits ?? row.baseUnits;
        const receivedScope = returned && physicalReturnToken(entry);
        if (receivedScope && order.sellableReturnToken === receivedScope) {
          result.status = 'received';
          result.reason =
            'The seller confirmed the full order item was received back and sellable.';
          if (row.shipments) result.remainingBaseUnits = 0;
        } else {
          const reversed = accountedShipments.has(order.orderItemId);
          result.status = reversed && row.remainingBaseUnits === 0 ? 'accounted' : 'reserved';
          result.reason = reversed
            ? 'The original shipment deduction was verified. Returned or cancelled units follow the current Tally balance.'
            : shipmentBills.length
              ? row.reason
              : returned
                ? 'The full returned quantity stays reserved until it is received back and sellable.'
                : 'The units are reserved until a matching Tally stock deduction is verified.';
          if (receivedScope && outstandingUnits > 0) {
            // The seller receives the whole item. A changed allocation of unbilled shipments
            // needs a fresh review before the first confirmation releases those reservations.
            const outstanding = row.shipments?.filter(
              (part) =>
                !part.bill && !accountedShipments.get(order.orderItemId)?.has(part.shipmentId),
            );
            const partial = outstandingUnits < row.baseUnits;
            result.returnReceipt = {
              quantity: row.baseUnits,
              ...(partial && { reservedQuantity: outstandingUnits }),
              unit: item.unit,
              token:
                partial && outstanding
                  ? receivedScope +
                    '.' +
                    fingerprint(outstanding.map((part) => part.shipmentId).sort())
                  : receivedScope,
            };
            if (partial)
              result.reason =
                'Confirm receipt of the full returned order item to release the remaining unbilled units.';
          }
        }
      }
    }
  }
  for (const key of unverifiedClaims) {
    const claimed = claims.get(key);
    if (claimed) markClaimConflict(claimed, competingInvoiceMessage);
  }
  return reconciled;
}

function markClaimConflict(
  entry: ReconciledOrder,
  reason = 'Two seller orders claim the same Tally bill and stock item. Review their bill matches.',
) {
  delete entry.match;
  delete entry.result.billedQuantity;
  delete entry.result.remainingBaseUnits;
  delete entry.result.returnReceipt;
  delete entry.result.reviewHoldUnits;
  delete entry.missingVerifiedBill;
  delete entry.packageUnavailable;
  if (entry.result.shipments) {
    entry.result.shipments = entry.result.shipments.map((part) => ({
      ...part,
      bill: null,
      method: undefined,
    }));
  }
  entry.result.status = 'review';
  entry.result.reason = reason;
}

export class StockCheckChanged extends InputError {}

export class BillingClaimsChanged extends InputError {
  constructor() {
    super(
      'Order or bill details changed during this check. Check the latest reservations and retry.',
      409,
    );
  }
}

export class BlockedReservations extends InputError {
  constructor(
    message: string,
    readonly orders: ReservationBlocker[],
  ) {
    super(message, 409);
  }
}

function withBlockingOrders(error: unknown, rows: ReconciledOrder[], itemId: string) {
  if (!(error instanceof InputError)) throw error;
  const orders = new Map<string, ReservationBlocker>();
  for (const { accountId, order, result, affectedItems } of rows) {
    if (
      !affectedItems?.includes(itemId) ||
      result.status !== 'review' ||
      result.reviewHoldUnits !== undefined
    )
      continue;
    const row = { accountId, orderId: order.orderId, reason: result.reason };
    orders.set(JSON.stringify(row), row);
  }
  if (![...orders.values()].some((row) => row.reason === error.message)) return error;
  return new BlockedReservations(error.message, [...orders.values()]);
}

// Saved input keys are order-item IDs. Group only after netting each individual
// order item's verified deductions, split shipments and outstanding holds.
function addOrderUnits(totals: Map<string, ReservedOrder>, entry: ReconciledOrder, units: number) {
  if (!units) return;
  const {
    accountId,
    order: { orderId },
  } = entry;
  const key = JSON.stringify([accountId, orderId]);
  totals.set(key, { accountId, orderId, units: (totals.get(key)?.units ?? 0) + units });
}

function reservedOrderUnits(entry: ReconciledOrder): number {
  const { result } = entry;
  if (result.status === 'review') {
    if (result.reviewHoldUnits === undefined || !entry.itemId || !entry.affectedItems)
      throw hold(result.reason);
    return result.reviewHoldUnits;
  }
  return result.status === 'reserved' ? (result.remainingBaseUnits ?? result.baseUnits!) : 0;
}

function reservationTotals(orders: ReconciledOrder[], itemId: string) {
  let heldUnits = 0;
  const bySeller = new Map<string, number>();
  const breakdown = new Map<string, ReservedOrder>();
  let billingIssue: string | undefined;
  for (const entry of orders) {
    if (entry.affectedItems && !entry.affectedItems.includes(itemId)) continue;
    if (
      entry.result.status === 'review' &&
      entry.result.reviewHoldUnits === undefined &&
      entry.itemId &&
      entry.affectedItems
    ) {
      billingIssue ??= entry.result.reason;
      continue;
    }
    const units = reservedOrderUnits(entry);
    if (units) {
      heldUnits += units;
      addOrderUnits(breakdown, entry, units);
      bySeller.set(entry.accountId, (bySeller.get(entry.accountId) ?? 0) + units);
    }
  }
  if (billingIssue) throw hold(billingIssue);
  if (!Number.isSafeInteger(heldUnits))
    throw hold('The unbilled order quantity could not be verified.');
  return {
    units: heldUnits,
    ...(breakdown.size && { reservedOrders: [...breakdown.values()] }),
    bySeller: Array.from(bySeller, ([accountId, units]) => ({ accountId, units })),
  };
}

function verifiedReservations(
  item: StockItem,
  physical: number,
  checkedAt: string,
  totals: ReturnType<typeof reservationTotals>,
): VerifiedItemReservations {
  return {
    itemVersion: item.version,
    physical,
    unit: item.unit,
    keepBackUnits: item.keepBackUnits,
    checkedAt,
    ...totals,
  };
}

export class StockAvailabilityService {
  private readonly sources: BillingSources;
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly recentScans = new Map<string, { until: number; check: WeakRef<CompanyCheck> }>();
  private readonly batches = new WeakMap<object, Map<string, BatchCheck>>();
  // Active batches keep the latest verified books alive. Idle companies need
  // neither a cleanup timer nor a permanent reference to the order history.
  private readonly publications = new Map<string, WeakRef<PublicationChecks>>();
  private checkSequence = 0;
  constructor(
    private readonly store: Store,
    sources: BillingSources | undefined,
    private readonly access: Access,
    private readonly onPending?: (companyId: string, batch?: object) => void,
    private readonly refreshWebsite?: (companyId: string) => Promise<void>,
  ) {
    this.sources = sources ?? {
      tally: (url) => new TallyClient(url),
      orders: new FlipkartBillingClient(),
    };
  }

  coverageCommand(path: string, input: Record<string, unknown>): StockCoverageStatus {
    const companyId = requireText(input.companyId, 'Company');
    const ctx = configuration(this.store, companyId);
    const accountId = requireText(input.accountId, 'Seller account');
    if (!ctx.market.accounts.some((a) => a.id === accountId))
      throw new InputError('Select a valid seller account.', 404);
    let saved = this.store.readStockCoverage(companyId);
    const setupVersion = () =>
      fingerprint([
        ctx.signature,
        ctx.reviewState,
        journalVersion(saved),
        this.store.readBillingTrackingStart(companyId),
      ]);
    if (
      (path === '/api/billing/tracking/start' || path === '/api/billing/coverage/start') &&
      input.setupVersion !== setupVersion()
    )
      throw new InputError(
        'Review the current tracking setup and recorded orders before saving. Reload Stockbridge if this message persists.',
        412,
      );
    if (path === '/api/billing/tracking/start') {
      if (saved)
        throw new InputError(
          'Choose Change tracking date in Order matching and review starting stock for this company.',
          409,
        );
      if (!ctx.rules.some((rule) => rule.accountId === accountId))
        throw new InputError(
          'Confirm bill matching for this seller before setting a tracking date.',
          409,
        );
      this.store.saveBillingTrackingStart(companyId, confirmedStart(input.fromDate));
    } else if (path === '/api/billing/coverage/start') {
      if (input.confirmed !== true)
        throw new InputError('Confirm the earlier sales and stock sources before starting.');
      const from = confirmedStart(input.fromDate);
      if (
        !ctx.accounts.includes(accountId) ||
        ctx.accounts.some((account) => !ctx.rules.some((r) => r.accountId === account))
      )
        throw hold(
          'Confirm a billing rule in Order matching for every seller account mapped to this company.',
        );
      if (
        saved &&
        saved.signature !== ctx.signature &&
        saved.orders.some((e) => trackedSince(e.order, from))
      )
        throw hold(
          coverageIssue(saved, saved.signature, Date.now())
            ? 'Reconcile the recorded orders in Tally first and select a starting day after those sales.'
            : 'The stock setup changed. Choose Review changed setup to keep the tracking date and recheck retained sales. To start after those sales instead, reconcile them in Tally first.',
        );
      if (!saved || saved.from !== from || coverageIssue(saved, ctx.signature, Date.now())) {
        saved = {
          companyId,
          from,
          signature: ctx.signature,
          checkedThrough: null,
          orders: saved?.orders.filter((e) => trackedSince(e.order, from)) ?? [],
        };
        const items = new Set(
          ctx.state.items.filter((item) => item.companyId === companyId).map((item) => item.id),
        );
        this.store.saveStockCoverage(
          saved,
          (state) => invalidateReservationDrafts(state, items),
          describeStockSetup(ctx),
        );
      }
    } else if (path !== '/api/billing/coverage')
      throw new InputError('Unknown stock coverage action.', 404);
    const problem = saved ? coverageProblem(saved, ctx.signature, Date.now()) : null;
    const issue = saved ? problem?.issue : startTrackingMessage;
    const changes =
      saved &&
      saved.signature !== ctx.signature &&
      !coverageIssue(saved, saved.signature, Date.now())
        ? stockSetupChanges(
            this.store.readConfirmedStockSetup(companyId, saved.signature),
            describeStockSetup(ctx),
          )
        : undefined;
    const billingFrom = !saved && this.store.readBillingTrackingStart(companyId);
    return {
      setupVersion: setupVersion(),
      from: saved?.from ?? null,
      ...(billingFrom && { billingFrom }),
      current: !issue,
      checkedThrough: issue ? null : (saved?.checkedThrough ?? null),
      ...(issue && { issue: changes?.length ? `${changes[0]} ${issue}` : issue }),
      ...(problem && { reviewNote: changes?.[0] ?? problem.reviewNote }),
      ...(saved &&
        changes && {
          setupReview: {
            orderCount: saved.orders.length,
            changes,
            sellers: [
              ...new Set([...ctx.accounts, ...saved.orders.map(({ accountId }) => accountId)]),
            ].map((id) => ({
              name: ctx.market.accounts.find((account) => account.id === id)?.name ?? id,
              sellerId: ctx.market.accounts.find((account) => account.id === id)?.sellerId ?? null,
              rule: ctx.rules.find((rule) => rule.accountId === id),
            })),
            mappings: ctx.bindings
              .filter(
                (listing) =>
                  !billingOnlyMapping(listing) &&
                  ctx.items.get(listing.itemId!)?.companyId === companyId,
              )
              .map((listing) => {
                const item = ctx.items.get(listing.itemId!)!;
                return {
                  seller:
                    ctx.market.accounts.find((account) => account.id === listing.accountId)?.name ??
                    listing.accountId,
                  sku: listing.sku,
                  pickup: listing.location,
                  item: item.name,
                  unit: item.unit,
                  pack: listing.packSize,
                };
              }),
          },
        }),
    };
  }

  async reviewChangedSetup(input: Record<string, unknown>) {
    const companyId = requireText(input.companyId, 'Company');
    const scope = { companyId, accountId: input.accountId };
    const requireReviewedSetup = () => {
      const current = this.coverageCommand('/api/billing/coverage', scope);
      if (current.setupVersion !== input.setupVersion || !current.setupReview)
        throw new InputError(
          'The tracking setup or saved orders changed. Review the latest setup before confirming.',
          412,
        );
    };
    requireReviewedSetup();
    if (input.confirmed !== true)
      throw new InputError(
        'Confirm that the current stock and billing setup applies to the retained orders.',
      );
    const ctx = configuration(this.store, companyId);
    const saved = this.store.readStockCoverage(companyId)!;
    const participants = new Set([
      ...ctx.accounts,
      ...saved.orders.map((entry) => entry.accountId),
    ]);
    if (
      !participants.has(String(input.accountId)) ||
      [...participants].some((id) => !ctx.rules.some((rule) => rule.accountId === id))
    )
      throw hold(
        'Check the billing setup for every participating seller, including sellers with retained orders.',
      );

    // Check the proposed setup without changing the live baseline or queuing writes.
    let reviewed: Awaited<ReturnType<CompanyCheck['checkedSetup']>>;
    try {
      const check = await this.companyCheck(companyId, undefined, 'setup');
      reviewed = await check.checkedSetup();
    } catch (error) {
      requireReviewedSetup();
      throw error;
    }
    requireReviewedSetup();
    reviewed.verify();
    const items = new Set(
      ctx.state.items.filter((item) => item.companyId === companyId).map((item) => item.id),
    );
    this.store.saveStockCoverage(
      reviewed.coverage,
      (state) => {
        invalidateReservationDrafts(state, items);
        const versions = new Map<string, number>();
        for (const item of state.items) {
          if (!items.has(item.id)) continue;
          if (reviewed.unverifiedItems.has(item.id) && item.observedAt) {
            item.observedAt = null;
            item.version++;
          }
          versions.set(item.id, item.version);
        }
        for (const listing of state.listings) {
          const version = listing.itemId ? versions.get(listing.itemId) : undefined;
          if (
            version !== undefined &&
            listing.verified &&
            !listing.paused &&
            ctx.company.automation
          )
            listing.syncPendingItemVersion = version;
        }
      },
      describeStockSetup(ctx),
    );
    this.recentScans.delete(companyId);
    this.onPending?.(companyId);
    return this.coverageCommand('/api/billing/coverage', scope);
  }

  async forItem(
    companyId: string,
    itemId: string,
    batch?: object,
    purpose: StockEvidencePurpose = 'publish',
  ): Promise<CheckedStock> {
    if (purpose === 'preview' || purpose === 'sync-preview' || purpose === 'recovery') {
      // Recovery still journals order evidence. The previews are read-only.
      const check = await this.companyCheck(companyId, batch, purpose);
      return check.forItem(itemId);
    }
    const recordIssue = this.reservationIssueRecorder(companyId, itemId);
    try {
      // Resume sync, like Inventory, must retain a sale even when a later search omits it.
      // The publishing pass owns the new sale's automatic stock instructions.
      const mode = purpose === 'resume' ? 'inventory' : 'publish';
      const continuing =
        batch &&
        mode === 'publish' &&
        this.batches.get(batch)?.has(JSON.stringify([companyId, mode]));
      const check = await this.companyCheck(companyId, batch, mode);
      try {
        return await check.forItem(itemId, true);
      } catch (error) {
        // A Tally poll or Order matching can invalidate the last scan without
        // supplying replacement books. Recalculate once, before seller dispatch.
        if (
          !continuing ||
          !(error instanceof StockCheckChanged || error instanceof BillingClaimsChanged)
        )
          throw error;
        this.discardPublicationCheck(companyId, batch);
        const fresh = await this.companyCheck(companyId, batch);
        return await fresh.forItem(itemId, true);
      }
    } catch (error) {
      throw recordIssue(error);
    }
  }

  /** Keep a failed attempt in the tracking period it started in. The last verified figures survive. */
  private reservationIssueRecorder(companyId: string, itemId?: string) {
    const scope = this.store.readInventoryReservationScope(companyId);
    const attemptedAt = nowIso();
    return (error: unknown) => {
      if (!(error instanceof InputError)) throw error;
      if (scope)
        this.store.saveInventoryReservationCheck(
          companyId,
          attemptedAt,
          {},
          itemId ? { [itemId]: error.message } : {},
          itemId
            ? {
                scope,
                ...(error instanceof BlockedReservations && {
                  blockers: { [itemId]: error.orders },
                }),
              }
            : { scope, complete: true, companyIssue: error.message },
        );
      return error;
    };
  }

  async checkOrders(
    companyId: string,
    batch: object,
    hardBlocks?: Map<string, string>,
    retryClaims = true,
  ): Promise<string | void> {
    // Keep this pass's publication queue, but never its old cutoff or cached reads.
    const recheck = () => {
      this.discardPublicationCheck(companyId, batch);
      return this.checkOrders(companyId, batch, hardBlocks, false);
    };
    this.recentScans.delete(companyId);
    const recordIssue = this.reservationIssueRecorder(companyId);
    let check: CompanyCheck | InputError;
    try {
      check = await this.companyCheck(
        companyId,
        batch,
        'publish',
        undefined,
        undefined,
        retryClaims && batch instanceof ScheduledOrderReadBatch ? batch : undefined,
      );
    } catch (error) {
      if (retryClaims && error instanceof BillingClaimsChanged) return recheck();
      check = recordIssue(error);
    }
    const state = this.store.readStockWithoutActivity();
    const companyItems = new Set(
      state.items.filter((item) => item.companyId === companyId).map((item) => item.id),
    );
    const calculated = new Map(
      state.proposals.filter((draft) => !draft.edited).map((draft) => [draft.listingId, draft]),
    );
    // A failed seller read leaves the affected items unknown. A complete scan
    // can limit ledger checks to items with sales and previously invalidated drafts.
    const reservations =
      calculated.size && !(check instanceof InputError) ? check.reservationItems() : null;
    const selected = state.listings.filter(
      (row) =>
        row.itemId &&
        companyItems.has(row.itemId) &&
        (row.orderProposalPending ||
          (calculated.has(row.id) &&
            (!reservations || reservations.has(row.itemId) || calculated.get(row.id)?.stale))),
    );
    if (selected.length) {
      // Bills can match or cease to match without changing a shipment, local Tally
      // version, or publication setting. Reuse this scan's ledger/balance reads.
      const sources = await checkCalculationStock(state, selected, (itemId) => {
        if (check instanceof InputError) throw check;
        return check.forItem(itemId);
      });
      saveCalculation(this.store, state, companyId, selected, { sources, refreshStale: true });
    }
    if (check instanceof InputError) throw check;
    const orderResult = check.replacementCheckIncomplete
      ? 'The extra Flipkart order check was incomplete.'
      : check.ordersComplete
        ? 'Checked marketplace orders for stock reservations.'
        : 'Marketplace order check incomplete. Check the seller connection.';
    try {
      // Reuse the order scan and any bills already read for its calculated proposals.
      const { issue } = await check.inventoryBalances(true, hardBlocks);
      this.recentScans.set(companyId, { until: Date.now() + 20_000, check: new WeakRef(check) });
      return issue ? `${orderResult} ${issue}` : undefined;
    } catch (error) {
      if (retryClaims && error instanceof BillingClaimsChanged) return recheck();
      // The seller order scan succeeded even if Tally could not verify the balances.
      return `${orderResult} ${recordIssue(error).message}`;
    }
  }

  async inventoryReservations(companyId: string, saveForInventory = true) {
    const recordIssue = saveForInventory && this.reservationIssueRecorder(companyId);
    try {
      const recent = this.recentScans.get(companyId);
      const shared = recent && Date.now() <= recent.until ? recent.check.deref() : undefined;
      if (shared?.canReuseForInventory())
        return this.combinedBalances(companyId, (await shared.inventoryBalances(false)).items);
      this.recentScans.delete(companyId);
      const check = await this.companyCheck(
        companyId,
        undefined,
        saveForInventory ? 'inventory' : 'preview',
      );
      return this.combinedBalances(
        companyId,
        (await check.inventoryBalances(saveForInventory)).items,
      );
    } catch (error) {
      throw recordIssue ? recordIssue(error) : error;
    }
  }

  private combinedBalances(companyId: string, items: Record<string, ItemReservations>) {
    const pools = this.store.websitePools();
    if (!pools.size) return items;
    const result = { ...items };
    const state = this.store.readStockWithoutActivity();
    for (const item of state.items) {
      if (item.companyId !== companyId || !items[item.id] || !pools.has(item.id)) continue;
      try {
        const website = websiteReservation(pools, item, state.settings.marketplaceSeconds);
        if (website)
          result[item.id] = {
            ...items[item.id],
            units: items[item.id].units + website.units,
            website,
          };
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        delete result[item.id];
      }
    }
    return result;
  }

  async refreshPendingOrders(companyId: string, accountId?: string): Promise<void> {
    await this.companyCheck(companyId, undefined, 'review', accountId ? { accountId } : undefined);
  }

  pendingHistory(companyId: string, accountId: string) {
    const ctx = configuration(this.store, companyId);
    const coverage = this.store.readStockCoverage(companyId);
    const trackingStarted = !!coverage && ctx.rules.some((rule) => rule.accountId === accountId);
    const checkedThrough =
      trackingStarted &&
      coverage.signature === ctx.signature &&
      coverage.checkedThrough &&
      coverage.checkedThrough >= coverage.from &&
      Date.parse(coverage.checkedThrough) <= Date.now()
        ? coverage.checkedThrough
        : undefined;
    const orders = (coverage?.orders ?? []).flatMap(({ accountId: seller, order }) => {
      if (seller !== accountId) return [];
      const itemId = mappedSaleItem(ctx, seller, order);
      if (itemId && (ctx.items.get(itemId)?.companyId !== companyId || !order.firstSeenUnmapped))
        return [];
      return [{ order, mapped: !!itemId }];
    });
    return { orders, trackingStarted, checkedThrough };
  }

  async reviewOrders(
    companyId: string,
    accountId: string,
    orderItemIds?: string[],
  ): Promise<ReviewedOrder[]> {
    const check = await this.companyCheck(companyId, undefined, 'review', {
      accountId,
      orderItemIds: orderItemIds ?? 'all',
    });
    return check.review(accountId, orderItemIds);
  }

  async readBillEvidence(
    companyId: string,
    accountId: string,
    orderItemId?: string,
    previewFrom?: string,
  ): Promise<CompanyBillEvidence> {
    const check = await this.companyCheck(
      companyId,
      undefined,
      'bills',
      { accountId, orderItemIds: orderItemId ? [orderItemId] : 'all' },
      previewFrom,
    );
    return check.billEvidence();
  }

  async confirmSellableReturn(
    input: Record<string, unknown>,
    accountId: string,
    tracked: TrackedBillingService,
  ) {
    const companyId = requireText(input.companyId, 'Tally company');
    const orderItemId = requireText(input.orderItemId, 'Order item');
    const token = requireText(input.token, 'Return confirmation');
    const [receivedScope] = token.split('.');
    if (input.confirmed !== true)
      throw new InputError('Confirm the full quantity is received back and sellable.');
    const saved = this.store.readStockCoverage(companyId);
    if (
      saved?.orders.some(
        (row) =>
          row.accountId === accountId &&
          row.order.orderItemId === orderItemId &&
          isVerifiedReturn(row.order) &&
          row.order.sellableReturnToken === receivedScope,
      ) &&
      !coverageIssue(saved, configuration(this.store, companyId).signature, Date.now())
    )
      return { saved: true };
    const checked = await tracked.check({ companyId, accountId });
    const groups = checked.groupsByOrder.get(orderItemId);
    const target = checked.evidence.orders.find(
      (row) => row.accountId === accountId && row.order.orderItemId === orderItemId,
    );
    if (
      !checked.check.complete ||
      !checked.observed.has(orderItemId) ||
      !groups?.size ||
      [...groups].some((group) => group !== 'standard' && group !== 'selfShip') ||
      !target?.itemId ||
      checked.uncheckedItems.has(target.itemId) ||
      !isVerifiedReturn(target.order) ||
      target.result.status === 'review'
    ) {
      throw hold(
        'Refresh the tracked orders and resolve incomplete order and bill evidence before confirming this return.',
      );
    }
    if (
      physicalReturnToken(target) !== receivedScope ||
      (target.result.status === 'reserved' && target.result.returnReceipt?.token !== token)
    )
      throw hold(
        'The returned order, its stock mapping or its outstanding shipments changed. Refresh the order before confirming.',
      );
    const check = await this.companyCheck(companyId, undefined, 'review', {
      accountId,
      orderItemIds: [orderItemId],
      verifyClaims: true,
    });
    return check.confirmReturn(accountId, orderItemId, token, checked.evidence.verify);
  }

  async verifyTrackedDeductions(accountId: string, checked: ExpandedBillEvidence) {
    if (checked.failedGroups.size || checked.unreadableBills.size) return;
    const { ctx, orders } = checked.evidence;
    const observed = [];
    const ids = [];
    for (const row of orders) {
      const groups = checked.groupsByOrder.get(row.order.orderItemId);
      const { match, order } = row;
      if (
        row.accountId !== accountId ||
        !row.stockToken ||
        !row.itemId ||
        !checked.observed.has(order.orderItemId) ||
        checked.uncheckedItems.has(row.itemId) ||
        !groups?.size
      )
        continue;
      let next: StockCoverageOrder;
      let needsStockCheck: boolean;
      if (match) {
        if (!checked.check.complete && match.method !== 'automatic') continue;
        const link =
          match.method === 'seller-confirmed' &&
          ctx.billing.links.find(
            (entry) =>
              entry.companyId === ctx.company.id &&
              entry.accountId === accountId &&
              entry.orderItemId === order.orderItemId &&
              !entry.shipmentId,
          );
        const proof = {
          stockToken: row.stockToken,
          billId: match.bill.id,
          ...(link && { linkFingerprint: link.fingerprint }),
        };
        needsStockCheck = JSON.stringify(proof) !== JSON.stringify(order.verifiedDeduction);
        next = { ...order, billingDeduction: proof };
        delete next.billingShipmentDeductions;
      } else {
        if (
          row.result.status === 'review' ||
          !row.result.shipments?.some((part) => part.bill) ||
          (!checked.check.complete &&
            row.result.shipments.some((part) => part.method === 'seller-confirmed'))
        )
          continue;
        const proofs = shipmentProofs(
          row,
          ctx.company.id,
          ctx.billing.links,
          order.billingShipmentDeductions,
        );
        if (!proofs) continue;
        needsStockCheck =
          JSON.stringify(proofs) !== JSON.stringify(order.verifiedShipmentDeductions);
        next = { ...order, billingShipmentDeductions: proofs };
        delete next.billingDeduction;
      }
      if (
        checked.stockCoverageFrom &&
        trackedSince(order, checked.stockCoverageFrom) &&
        [...groups].every((group) => group === 'standard' || group === 'selfShip') &&
        mappedSaleItem(ctx, accountId, order) &&
        needsStockCheck
      )
        ids.push(order.orderItemId);
      if (
        JSON.stringify(next.billingDeduction) === JSON.stringify(order.billingDeduction) &&
        JSON.stringify(next.billingShipmentDeductions) ===
          JSON.stringify(order.billingShipmentDeductions)
      )
        continue;
      for (const group of groups) observed.push({ group, order: next });
    }
    checked.evidence.verify();
    if (observed.length)
      this.store.saveBillingOrderObservations(ctx.company.id, accountId, observed);
    if (!ids.length) return;
    // The billing-only match remains available if the independent stock check is unavailable.
    try {
      const stock = await this.companyCheck(ctx.company.id, undefined, 'review', {
        accountId,
        orderItemIds: ids,
        verifyClaims: true,
      });
      await stock.verifyDeductions();
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
    }
    checked.evidence.verify();
  }

  discardPublicationCheck(companyId: string, batch: object) {
    const checks = this.batches.get(batch);
    for (const mode of ['publish', 'preview']) checks?.delete(JSON.stringify([companyId, mode]));
  }

  private async companyCheck(
    companyId: string,
    batch?: object,
    mode: CheckMode = 'publish',
    scope?: ReviewScope,
    previewFrom?: string,
    scheduled?: ScheduledOrderReadBatch,
  ): Promise<CompanyCheck> {
    let checks = batch && this.batches.get(batch);
    if (batch && !checks) {
      checks = new Map();
      this.batches.set(batch, checks);
    }
    const cacheKey = JSON.stringify([companyId, mode]);
    let recent = checks?.get(cacheKey);
    // A new Publish must see sales since Review. Only a pass that already
    // started its own check can adopt a later check from another pass.
    const latest = recent?.publication?.latest;
    if (checks && recent && latest && latest.sequence > recent.sequence) {
      recent = latest;
      checks.set(cacheKey, latest);
    }
    if (recent && Date.now() <= recent.until) return recent.read;
    // Each reader merges an entire company journal. Serialize local readers so
    // overlapping destination updates never replace each other's observations.
    const previous = this.pending.get(companyId);
    let publication: PublicationChecks | undefined;
    if (checks && mode === 'publish') {
      publication = this.publications.get(companyId)?.deref();
      if (!publication) {
        publication = {};
        this.publications.set(companyId, new WeakRef(publication));
      }
    }
    const entry: BatchCheck = {
      sequence: ++this.checkSequence,
      publication,
      until: Infinity,
      read: (previous ?? Promise.resolve())
        .catch(() => {})
        .then(() =>
          this.capture(companyId, batch, mode, scope, previewFrom, scheduled, (cutoff) => {
            const expires = Date.parse(cutoff) + reservationCheckMaxAgeMs;
            if (!publication) {
              entry.until = Math.min(Date.now() + 20_000, expires);
              return;
            }
            entry.until = expires;
            if (!publication.latest || entry.sequence > publication.latest.sequence)
              publication.latest = entry;
          }),
        ),
    };
    const result = entry.read;
    this.pending.set(companyId, result);
    if (checks) {
      checks.set(cacheKey, entry);
      // Keep a short local retry delay for failures and unfinished reads.
      // A verified publication gets its original order cutoff in booksChecked.
      void result
        .finally(() => {
          if (entry.until === Infinity) entry.until = Date.now() + 20_000;
        })
        .catch(() => {});
    }
    try {
      return await result;
    } finally {
      if (this.pending.get(companyId) === result) this.pending.delete(companyId);
    }
  }

  private async capture(
    companyId: string,
    batch?: object,
    mode: CheckMode = 'publish',
    scope?: ReviewScope,
    previewFrom?: string,
    scheduled?: ScheduledOrderReadBatch,
    booksChecked?: (cutoff: string) => void,
  ): Promise<CompanyCheck> {
    const ctx = configuration(this.store, companyId);
    const saved = this.store.readStockCoverage(companyId);
    const trackingFrom = saved?.from;
    let expected = journalVersion(saved);
    const coverage =
      (mode === 'setup' && saved ? { ...saved, signature: ctx.signature } : saved) ??
      (mode === 'bills' && previewFrom
        ? {
            companyId,
            signature: ctx.signature,
            from: previewFrom,
            orders: [],
            checkedThrough: null,
          }
        : null);
    if (!coverage) throw hold(startTrackingMessage);
    const displayScope = this.store.readInventoryReservationScope(companyId);
    const to = scheduled?.cutoff(companyId) ?? nowIso();
    // A sale or a Tally change can start its own stock check. Reuse identical
    // shipment lookups inside this scan only, with their original observation time.
    const orderReads =
      scheduled ?? (mode === 'publish' ? new ScheduledOrderReadBatch() : undefined);
    const issue = coverageIssue(coverage, ctx.signature, Date.parse(to));
    if (issue) throw hold(issue);
    if (mode === 'bills' && previewFrom && previewFrom < coverage.from) coverage.from = previewFrom;
    // The company review estimates the next sync, including its saved inputs.
    // It must not journal the order scan or consume a pending sale.
    const allowSaved = mode === 'publish' || mode === 'inventory' || mode === 'sync-preview';
    const persistOrders =
      mode === 'publish' || mode === 'inventory' || mode === 'review' || mode === 'recovery';
    const savedInputs =
      allowSaved || persistOrders ? this.store.readReservationInputs(companyId) : {};
    const orderIssues = new Map<string, string>();
    // A supplemental outage leaves the main search and Tally checks usable.
    let replacementCheckIncomplete = false;
    const warnIncomplete = () => {
      replacementCheckIncomplete = true;
    };
    const ledgerIssues = new Map<string, string>();
    let tallyIssue: string | undefined;
    let tallyReadAt: string | undefined;
    const demo = ctx.state.mode === 'demo';
    const rules = rulesForCheck(ctx, coverage, scope, mode === 'bills' || scope?.verifyClaims);
    const tally = this.sources.tally(ctx.state.settings.tallyUrl);
    const identity = { externalId: companyId.slice('tally:'.length), name: ctx.company.name };
    const guards: Array<() => void> = [];
    const archivedClaims = (through: string) =>
      readBillingClaims(this.store, coverage, rules, through);
    const { claims: initialHistory, version: claimsVersion } = archivedClaims(to);
    const initialClaims = initialHistory.map(({ accountId, history }) => ({
      accountId,
      orders: history.map(({ order }) => order),
    }));
    const originalOrderCount = coverage.orders.length;
    const queueSales = mode === 'publish' || mode === 'recovery';
    const queuedReceipts = new Set<string>();
    let boundOrders = false;
    for (const { accountId, history } of initialHistory) {
      if (!history.length) continue;
      // A covered sale can reach Order matching first and disappear from the next
      // stock search. Keep existing stock receipts authoritative for their own IDs.
      const known = new Set(
        coverage.orders
          .filter((row) => row.accountId === accountId)
          .map((row) => row.order.orderItemId),
      );
      const missing = history.filter(({ order }) => !known.has(order.orderItemId));
      const mappings = ctx.bindings.filter(
        (listing) =>
          listing.accountId === accountId &&
          !!listing.location &&
          !billingOnlyMapping(listing) &&
          ctx.items.get(listing.itemId!)?.companyId === companyId,
      );
      const recheck = mappings.filter(
        (listing) => (mode === 'setup' && listing.verified) || stockDestinationIssue(ctx, listing),
      );
      if (
        recheck.length &&
        bindHistoricalStockOrders(coverage, ctx, accountId, history, recheck).size
      )
        boundOrders = true;
      if (
        mode !== 'bills' &&
        missing.length &&
        mappings.length &&
        bindHistoricalStockOrders(coverage, ctx, accountId, missing, mappings).size
      )
        boundOrders = true;
    }
    // Only newly bound orders are appended. Save them alongside each seller's
    // results so a newer cancellation wins before queuing the first proposal.
    const added = persistOrders ? coverage.orders.splice(originalOrderCount) : [];
    const requireInspectedInvoices =
      mode === 'bills' ||
      ctx.billing.links.some((link) => link.companyId === companyId && isInspectedBillLink(link));
    const checkCompetingInvoices =
      rules.some(canMatchWithoutCourierReturn) ||
      coverage.orders.some(({ order }) => hasAutomaticBillReceipt(order)) ||
      initialClaims.some(({ orders }) => orders.some(hasAutomaticBillReceipt));
    const verify = () => {
      for (const guard of guards) guard();
      const current = configuration(this.store, companyId);
      if (
        current.signature !== ctx.signature ||
        this.store.readInventoryReservationScope(companyId)?.generation !==
          displayScope?.generation ||
        current.reviewState !== ctx.reviewState ||
        journalVersion(this.store.readStockCoverage(companyId)) !== expected
      )
        throw new StockCheckChanged(reservationInputsChanged, 409);
      // A newer sale can reach Order matching while a listing is waiting for dispatch.
      if (archivedClaims(nowIso()).version !== claimsVersion) throw new BillingClaimsChanged();
      return current;
    };
    const balances = async () => {
      const values = new Map<string, TallyStockItem>();
      if (!demo) {
        // Inventory may have refreshed during the order scan or the ledger read.
        // Compare each response with the observation in force when that read began.
        const baseline = this.store.readStockWithoutActivity();
        if (baseline.settings.tallyUrl !== ctx.state.settings.tallyUrl)
          throw hold('The Tally connection changed. Refresh the company and retry.');
        let stock: TallyStockItem[];
        try {
          stock = await tally.readStock(identity, saleDay(to));
        } catch (error) {
          if (!allowSaved || error instanceof TallyIdentityError) throw error;
          tallyIssue = 'The Tally stock read failed.';
          return undefined;
        }
        for (const item of stock) {
          if (values.has(item.externalId))
            throw hold('Tally returned duplicate stock items. Refresh the company.');
          values.set(item.externalId, item);
        }
        tallyReadAt = nowIso();
        // Setup retires unverified items when the reviewed configuration commits,
        // after checking that no external stock update superseded the review.
        if (mode !== 'setup' && saleDay(to) === saleDay(tallyReadAt))
          invalidateContradictedStock(this.store, companyId, baseline.items, values);
      }
      return values;
    };
    const sampleVouchers = new Map<string, TallySalesBill[]>();
    try {
      // Keep a seller-fulfilled sale seen in Order matching even when this stock poll fails
      // and the pickup returns before the next poll.
      if (persistOrders && boundOrders && journalVersion(coverage) !== expected) {
        verify();
        this.store.saveStockCoverage(coverage);
        expected = journalVersion(coverage);
      }
      for (const rule of rules) {
        const archived = added.filter((entry) => entry.accountId === rule.accountId);
        let readFailure: unknown;
        let orders: FlipkartBillingOrder[];
        if (demo) {
          const sampleAt = sampleOrderDate(rule, ctx.state.items, coverage.orders);
          const sample = sampleBills(rule, sampleAt, coverage.from, to);
          orders = sample.stockOrders;
          sampleVouchers.set(rule.accountId, sample.bills);
        } else {
          try {
            const auth = await this.access(rule.accountId);
            auth.verify();
            guards.push(auth.verify);
            const reader =
              auth.token && orderReads
                ? orderReads.orders(
                    this.sources.orders,
                    companyId,
                    rule.accountId,
                    auth.token,
                    auth.revision,
                  )
                : this.sources.orders;
            if (!auth.token || !reader.readStockOrders)
              throw hold('Verify each participating seller account and its shipment access.');
            const requireInvoices = requireInspectedInvoices || usesInvoiceNumber(rule);
            const previous = [...coverage.orders, ...archived]
              .filter((entry) => entry.accountId === rule.accountId)
              .map((entry) => entry.order);
            orders = await reader.readStockOrders(
              auth.token,
              coverage.from,
              to,
              requireInvoices || checkCompetingInvoices,
              !requireInvoices && checkCompetingInvoices,
              previous.filter((order) => order.outstandingFrom === coverage.from),
              warnIncomplete,
            );
            if (reader.reconcileStockOrders) {
              orders = await reader.reconcileStockOrders(
                auth.token,
                orders,
                previous,
                requireInvoices || checkCompetingInvoices,
                { from: coverage.from, to },
                warnIncomplete,
              );
            }
          } catch (error) {
            if (!allowSaved && !archived.length) throw error;
            orderIssues.set(rule.accountId, 'The Flipkart order read failed.');
            if (!archived.length) continue;
            readFailure = error;
            orders = [];
          }
        }
        verify();
        for (const entry of archived) {
          entry.order.firstStockObservedAt ??= to;
          coverage.orders.push(entry);
        }
        // A successful but shortened search cannot silently renew a cancelled
        // return. Without its current exact evidence, keep the original dispute.
        const observed = new Set(orders.map((order) => order.orderItemId));
        for (const { accountId, order } of coverage.orders) {
          if (
            accountId !== rule.accountId ||
            !order.stockCancelledReturn ||
            observed.has(order.orderItemId)
          )
            continue;
          orders = [
            ...orders,
            {
              ...order,
              stockReconciliationRequired: true,
              stockReturnObserved: true,
              stockDisposition: 'uncertain',
              eligibilityUnverified: true,
            },
          ];
        }
        const merged = mergeOrders(coverage, rule.accountId, orders, ctx, to, savedInputs);
        coverage.orders = merged.orders;
        if (persistOrders) {
          const sellerOrders = coverage.orders.filter(
            (entry) => entry.accountId === rule.accountId,
          );
          if (archived.length) {
            const first = new Set(archived.map(({ order }) => order.orderItemId));
            for (const { accountId, order } of sellerOrders) {
              if (!first.has(order.orderItemId)) continue;
              for (const id of affectedStockItems(ctx, accountId, order))
                merged.changedItems.add(id);
              if (isVerifiedSale(order) || lifecycleUnits(ctx, accountId, order) !== null) {
                const listing = mappedSaleListing(ctx, accountId, order);
                if (listing?.itemId && ctx.items.get(listing.itemId)?.companyId === companyId)
                  merged.proposalListings.add(listing.id);
              }
            }
          }
          const queued = saveOrderReceipts(
            this.store,
            ctx,
            coverage,
            queueSales ? sellerOrders : [],
            merged.changedItems,
            merged.proposalListings,
            merged.releasedItems,
          );
          expected = journalVersion(coverage);
          if (queued) {
            queuedReceipts.add(queued);
            this.onPending?.(companyId, batch);
          }
        }
        if (!allowSaved && orderIssues.has(rule.accountId)) throw readFailure;
      }
      verify();
      // This watermark describes a complete order scan. Publication additionally
      // checks the bills and balances below even if every receipt is familiar.
      const ordersComplete =
        rules.length === ctx.rules.length && !orderIssues.size && !replacementCheckIncomplete;
      if (ordersComplete) {
        coverage.checkedThrough = to;
        if (persistOrders) this.store.saveStockCoverage(coverage);
      }
      const readVouchers = async () => {
        const vouchers = new Map(sampleVouchers);
        if (!demo) {
          const ledgers = new Map<string, TallySalesBill[]>();
          for (const rule of rules) {
            let bills = ledgers.get(rule.ledgerId);
            if (!bills) {
              try {
                const args = [
                  identity,
                  rule.ledgerId,
                  saleDay(coverage.from),
                  saleDay(to),
                ] as const;
                bills = await (scheduled
                  ? scheduled.readSalesBills(tally, ctx.state.settings.tallyUrl, ...args)
                  : tally.readSalesBills(...args));
              } catch (error) {
                if (!allowSaved || error instanceof TallyIdentityError) throw error;
                ledgerIssues.set(rule.ledgerId, 'The Tally sales bill read failed.');
                bills = [];
              }
              ledgers.set(rule.ledgerId, bills);
            }
            vouchers.set(rule.accountId, bills);
          }
        }
        return vouchers;
      };
      const reconcileStockBills = (vouchers: Map<string, TallySalesBill[]>) => {
        const participants = { ...ctx, rules };
        let stock = reconcileOrders(participants, coverage, vouchers);
        const releasesShipmentUnits = (row: ReconciledOrder) =>
          row.result.shipments?.some((part) => part.bill) ||
          row.order.shipments?.some((part) => {
            const child = shipmentOrder(row.order, part);
            return isVerifiedCancellation(child) || isVerifiedReturn(child);
          });
        if (!initialClaims.some(({ orders }) => orders.length)) return stock;

        // A billing-only order cannot reserve stock, but a second identity for an
        // existing stock order affects every mapped origin that the two journals saw.
        const combined = { ...coverage };
        for (const { accountId, orders } of initialClaims)
          if (orders.length)
            combined.orders = mergeRetainedBillOrders(combined, accountId, orders, ctx);
        const conflicts = new Map(
          combined.orders
            .filter(({ order }) => order.stockIdentityConflict)
            .map(
              ({ accountId, order }) =>
                [JSON.stringify([accountId, order.orderItemId]), order] as const,
            ),
        );
        const applyConflict = (row: ReconciledOrder) => {
          const conflict = conflicts.get(JSON.stringify([row.accountId, row.order.orderItemId]));
          if (!conflict) return false;
          row.affectedItems = conflictStockItems(ctx, row.accountId, conflict);
          markClaimConflict(row, orderConflictMessage(row.affectedItems));
          return true;
        };
        if (
          !stock.some(
            (row) =>
              row.match ||
              releasesShipmentUnits(row) ||
              isVerifiedCancellation(row.order) ||
              isVerifiedReturn(row.order) ||
              hasUnverifiedCourierReturn(row.order),
          )
        ) {
          stock.forEach(applyConflict);
          return stock;
        }

        // A billing receipt can also contest a voucher or establish an earlier dispatch.
        const priorBilling = new Map<
          string,
          Pick<StockCoverageOrder, 'billingDeduction' | 'billingShipmentDeductions'>
        >();
        for (const { accountId, order } of combined.orders)
          if (order.billingDeduction || order.billingShipmentDeductions?.length)
            priorBilling.set(JSON.stringify([accountId, order.orderItemId]), order);
        if (priorBilling.size)
          stock = reconcileOrders(participants, coverage, vouchers, 'stock', priorBilling);
        const verified = new Map(
          reconcileOrders(participants, combined, vouchers, 'billing').map((row) => [
            JSON.stringify([row.accountId, row.order.orderItemId]),
            row,
          ]),
        );
        for (const row of stock) {
          if (applyConflict(row)) continue;
          const other = verified.get(JSON.stringify([row.accountId, row.order.orderItemId]));
          if (
            isVerifiedReturn(row.order) &&
            other &&
            (!isVerifiedReturn(other.order) || other.result.status === 'review')
          ) {
            delete row.match;
            delete row.result.returnReceipt;
            row.result.status = 'review';
            row.result.reason = other.result.reason;
            continue;
          }
          if (
            isVerifiedCancellation(row.order) &&
            other &&
            (other.order.stockDispatchObserved ||
              other.order.stockReconciliationRequired ||
              other.order.stockIdentityConflict)
          ) {
            row.result.status = 'review';
            row.result.reason =
              'The saved order history conflicts with a cancellation before dispatch. Reconcile the sale before increasing stock.';
            delete row.match;
          }
          if (
            releasesShipmentUnits(row) &&
            (!other ||
              (other.result.status === 'review' &&
                !(row.missingVerifiedBill && other.missingVerifiedBill) &&
                (row.result.reviewHoldUnits === undefined ||
                  other.result.reviewHoldUnits !== row.result.reviewHoldUnits)) ||
              other.order.stockIdentityConflict ||
              other.result.remainingBaseUnits !== row.result.remainingBaseUnits ||
              row.order.shipments?.some((part) => {
                const child = shipmentOrder(row.order, part);
                if (!(isVerifiedCancellation(child) || isVerifiedReturn(child))) return false;
                const saved = other.order.shipments?.find((s) => s.shipmentId === part.shipmentId);
                return (
                  !saved ||
                  saved.quantity !== part.quantity ||
                  (isVerifiedCancellation(child)
                    ? !isVerifiedCancellation(shipmentOrder(other.order, saved))
                    : !isVerifiedReturn(shipmentOrder(other.order, saved)))
                );
              }) ||
              row.result.shipments?.some(
                (part) =>
                  part.bill &&
                  !other.result.shipments?.some(
                    (peer) =>
                      peer.shipmentId === part.shipmentId && peer.bill?.id === part.bill!.id,
                  ),
              ))
          ) {
            markClaimConflict(
              row,
              'The tracked orders could not verify the shipment bills or cancellations. Recheck the shipments before releasing stock.',
            );
            continue;
          }
          if (!row.match || other?.match?.bill.id === row.match.bill.id) continue;
          delete row.match;
          row.result.status = 'review';
          row.result.reason =
            'The tracked orders do not establish a unique match for this Tally bill. Review the orders claiming it before releasing stock.';
        }
        return stock;
      };
      const readBooks = async () => {
        try {
          const before = await balances();
          const vouchers = await readVouchers();
          const after = await balances();
          const latest = verify();
          const orders = reconcileStockBills(vouchers);
          if (
            persistOrders &&
            before &&
            after &&
            saleDay(to) === saleDay(nowIso()) &&
            isRecentObservation(to, reservationCheckMaxAgeMs)
          ) {
            let changed = false;
            for (const row of orders) {
              const { accountId, itemId, stockToken, match, order } = row;
              if (
                (!match && !row.result.shipments?.some((part) => part.bill)) ||
                !stockToken ||
                !itemId ||
                incompleteClaimCoverage(accountId, itemId)
              )
                continue;
              const item = ctx.items.get(itemId)!;
              try {
                const physical = checkedPhysical(item, before, after);
                // A later Inventory poll won the race with the final balance read.
                // Its stock cannot inherit a deduction proved against a different balance.
                const current = latest.items.get(itemId);
                if (
                  !current ||
                  current.externalId !== item.externalId ||
                  current.unit !== item.unit ||
                  (current.observedAt && current.physical !== physical)
                )
                  continue;
              } catch (error) {
                if (error instanceof InputError) continue;
                throw error;
              }
              if (!match) {
                const proofs = shipmentProofs(
                  row,
                  companyId,
                  ctx.billing.links,
                  order.verifiedShipmentDeductions,
                );
                if (JSON.stringify(proofs) !== JSON.stringify(order.verifiedShipmentDeductions)) {
                  order.verifiedShipmentDeductions = proofs;
                  delete order.verifiedDeduction;
                  changed = true;
                }
                continue;
              }
              const link =
                match.method === 'seller-confirmed' &&
                ctx.billing.links.find(
                  (saved) =>
                    saved.companyId === companyId &&
                    saved.accountId === accountId &&
                    saved.orderItemId === order.orderItemId &&
                    saved.billId === match.bill.id,
                );
              const deduction = {
                stockToken,
                billId: match.bill.id,
                ...(link && { linkFingerprint: link.fingerprint }),
              };
              if (JSON.stringify(order.verifiedDeduction) === JSON.stringify(deduction)) continue;
              order.verifiedDeduction = deduction;
              delete order.verifiedShipmentDeductions;
              changed = true;
            }
            if (changed) {
              this.store.saveStockCoverage(coverage);
              expected = journalVersion(coverage);
            }
          }
          // Partial reads retain their own fallback rules and cannot replace
          // another publication's verified inputs.
          if (ordersComplete && !ledgerIssues.size && !tallyIssue) booksChecked?.(to);
          return { before, after, orders };
        } catch (error) {
          if (error instanceof InputError) throw error;
          if (error instanceof TallyIdentityError) throw hold(error.message);
          throw hold(
            'Could not verify all marketplace orders and Tally sales bills. Check the connections and retry.',
          );
        }
      };
      let books: ReturnType<typeof readBooks> | undefined;
      const scan = { queuedReceipts };
      const checked = new Map<string, CheckedStock>();
      let websiteRead: Promise<void> | undefined;
      const refreshShared = () => {
        if (
          this.refreshWebsite &&
          (mode === 'publish' || mode === 'inventory' || mode === 'recovery')
        )
          return (websiteRead ??= this.refreshWebsite(companyId));
      };
      const accountItems = new Map<string, Set<string>>();
      const uncheckedMappings = new Map<string, Map<string, string>>();
      for (const listing of ctx.bindings) {
        if (listing.itemId && !billingOnlyMapping(listing)) {
          const ids = accountItems.get(listing.accountId) ?? new Set<string>();
          ids.add(listing.itemId);
          accountItems.set(listing.accountId, ids);
          if (orderIssues.has(listing.accountId)) {
            const issue = stockDestinationIssue(ctx, listing);
            if (issue) {
              const sellers = uncheckedMappings.get(listing.itemId) ?? new Map<string, string>();
              sellers.set(listing.accountId, issue);
              uncheckedMappings.set(listing.itemId, sellers);
            }
          }
        }
      }
      function incompleteClaimCoverage(accountId: string, itemId: string) {
        const own = rules.find((rule) => rule.accountId === accountId);
        return rules.some(
          (rule) =>
            (rule.ledgerId === own?.ledgerId || accountItems.get(rule.accountId)?.has(itemId)) &&
            (orderIssues.has(rule.accountId) || ledgerIssues.has(rule.ledgerId)),
        );
      }
      // Order coverage can fail independently for two sellers drawing on the same item.
      // A successful zero is a baseline too. Save healthy inputs even if a peer has none yet.
      type InputChanges = {
        values: Record<string, Record<string, SavedReservationInput>>;
        invalid: Record<string, string[]>;
      };
      const saveInputs = (inputs: InputChanges) => {
        if (
          displayScope &&
          (Object.keys(inputs.values).length || Object.keys(inputs.invalid).length)
        )
          this.store.saveReservationInputs(
            companyId,
            displayScope,
            inputs.values,
            inputs.invalid,
            to,
          );
      };
      let versions: Map<string, string> | undefined;
      function observation(
        item: StockItem,
        physical: number,
        rows: ReconciledOrder[],
        updates: InputChanges,
      ): VerifiedItemReservations {
        const unchecked = uncheckedMappings.get(item.id);
        if (unchecked) {
          // A saved total cannot establish whether a new sale used the disputed pickup or pack.
          updates.invalid[item.id] = [...unchecked.keys()];
          throw hold(
            `${[...unchecked.values()][0]} Recheck this seller's orders before using the shared stock.`,
          );
        }
        const relevant = rows.filter(
          (entry) => !entry.affectedItems || entry.affectedItems.includes(item.id),
        );
        const unknown = relevant.find(
          (entry) => (!entry.itemId || !entry.affectedItems) && entry.result.status === 'review',
        );
        if (unknown) {
          (updates.invalid[item.id] ??= []).push(unknown.accountId);
          throw hold(unknown.result.reason);
        }
        if (!allowSaved) {
          const result = verifiedReservations(
            item,
            physical,
            to,
            reservationTotals(relevant, item.id),
          );
          if (!ordersComplete) result.orderScanComplete = false;
          return result;
        }
        const sellers: NonNullable<VerifiedItemReservations['sources']>['sellers'] = [];
        const bySeller: ItemReservations['bySeller'] = [];
        const breakdown = new Map<string, ReservedOrder>();
        let firstError: InputError | undefined;
        for (const rule of rules) {
          const { accountId } = rule;
          const entries = relevant.filter((entry) => entry.accountId === accountId);
          const participates = accountItems.get(accountId)?.has(item.id) || entries.length > 0;
          if (!participates) continue;
          const saved = savedInputs[item.id]?.[accountId];
          const billIssue = ledgerIssues.get(rule.ledgerId);
          // An ordinary unbilled sale can reserve its known units even if Tally stock is
          // offline. A bill or its reversal needs two consistent live balance reads.
          const usesDeductions = entries.some(
            (entry) =>
              entry.match ||
              entry.result.shipments?.some((part) => part.bill) ||
              entry.result.status === 'accounted' ||
              entry.order.verifiedDeduction ||
              entry.order.verifiedShipmentDeductions?.length,
          );
          const peerIssue = incompleteClaimCoverage(accountId, item.id) && usesDeductions;
          const issue =
            orderIssues.get(accountId) ||
            billIssue ||
            (usesDeductions && tallyIssue) ||
            (peerIssue
              ? 'Another participating seller’s bill claims could not be checked.'
              : undefined);
          try {
            let units: number;
            let checkedAt: string;
            if (issue) {
              if (entries.some((entry) => entry.order.stockCancelledReturn))
                throw hold(cancelledReturnIssue);
              if (!saved || saved.unit !== item.unit)
                throw hold(
                  `Could not verify reservations for ${ctx.state.accounts.find((a) => a.id === accountId)?.name ?? accountId}. ${issue} This item has no successful reservation check for that seller.`,
                );
              units = saved.units;
              checkedAt = saved.checkedAt;
              for (const entry of entries) {
                const { order, result } = entry;
                // A pending return leaves the earlier sale deduction in place.
                // A conflicting delivery or cancellation still requires current proof.
                const awaitingBill =
                  !!billIssue &&
                  entry.missingVerifiedBill &&
                  (!order.stockReconciliationRequired ||
                    (order.marketplaceStatus === 'RETURN_REQUESTED' && isPendingReturn(order))) &&
                  !order.stockReturnConflict &&
                  order.invoiceLookup !== 'failed' &&
                  !order.shipments?.some((part) => part.invoiceLookup === 'failed');
                if (
                  order.stockIdentityConflict ||
                  (!entry.itemId && result.status === 'review') ||
                  (result.status === 'review' &&
                    result.reviewHoldUnits === undefined &&
                    !awaitingBill)
                )
                  throw hold(result.reason);
                const id = order.orderItemId;
                const previousUnits =
                  saved.orders && Object.hasOwn(saved.orders, id) ? saved.orders[id] : 0;
                const change = (delta: number) => {
                  units += delta;
                  addOrderUnits(breakdown, entry, previousUnits + delta);
                };
                if (
                  entry.changedBillAssignment &&
                  (!saved.orders || saved.orders[id] !== result.baseUnits)
                )
                  throw hold(
                    'The previous bill assignment changed. Recheck the Tally deduction before using the saved reservation.',
                  );
                if (
                  saved.orders &&
                  order.shipments &&
                  !order.verifiedDeduction &&
                  !order.sellableReturnToken
                ) {
                  // Rebuild only this order's contribution. A newly observed split
                  // can have the same ID as a previously saved single shipment.
                  const mapping = mappedSaleListing(ctx, accountId, order);
                  const total = mappedUnits(order, mapping ?? undefined);
                  if (
                    mapping?.itemId !== item.id ||
                    !mapping.packSize ||
                    total === null ||
                    !validSplitQuantities(order)
                  )
                    throw hold(
                      'Verify the shipment quantities and Set of before using saved reservations.',
                    );
                  const token = stockIdentityToken(ctx, accountId, order, item, total);
                  const billed = new Set(
                    order.verifiedShipmentDeductions
                      ?.filter((proof) => proof.stockToken === token)
                      .map((proof) => proof.shipmentId),
                  );
                  let remaining = 0;
                  for (const part of order.shipments) {
                    if (
                      billed.has(part.shipmentId) ||
                      isVerifiedCancellation(shipmentOrder(order, part))
                    )
                      continue;
                    remaining += part.quantity * mapping.packSize;
                  }
                  // A proof survives a voucher reversal for return reconciliation.
                  // Never use it to undo a more recent hold while bills are offline.
                  change(
                    billed.size
                      ? Math.max(0, remaining - previousUnits)
                      : remaining - previousUnits,
                  );
                  continue;
                }
                if (saved.orders && Object.hasOwn(saved.orders, id)) {
                  if (result.status === 'cancelled' && isVerifiedCancellation(order)) {
                    change(-previousUnits);
                    continue;
                  }
                  // A verified sale can supersede an earlier cancellation. Its
                  // former zero reservation only applies while it stays cancelled.
                  if (
                    !saved.orders[id] &&
                    !order.verifiedDeduction &&
                    isVerifiedSale(order) &&
                    result.status === 'reserved'
                  ) {
                    change(reservedOrderUnits(entry));
                    continue;
                  }
                  // The seller can report a new uncertainty about a previously cancelled
                  // order before the bill source recovers. Hold the newly exposed units.
                  change(Math.max(0, (result.reviewHoldUnits ?? 0) - previousUnits));
                  continue;
                }
                if (
                  !saved.orders &&
                  (order.firstStockObservedAt ?? order.orderDate) <= saved.checkedAt
                ) {
                  // Older installs recorded seller totals without order identities. Do not
                  // add the same units twice or assume a new uncertain hold was covered.
                  if (result.reviewHoldUnits && saved.units === 0) change(result.reviewHoldUnits);
                  else if (result.reviewHoldUnits)
                    throw hold(
                      'Recheck this seller’s orders to verify a changed reservation against the earlier total.',
                    );
                  continue;
                }
                if (isVerifiedCancellation(order) || order.verifiedDeduction) continue;
                // Orders first observed during an outage have no verified deduction to release.
                // Use the confirmed whole pack once, including when the next feed omits the row.
                const mapping = mappedSaleListing(ctx, accountId, order);
                const quantity = mappedUnits(order, mapping ?? undefined);
                if (
                  mapping?.itemId !== item.id ||
                  !validSplitQuantities(order) ||
                  quantity === null
                )
                  throw hold(
                    'Verify the order quantity and Set of before using saved reservations.',
                  );
                change(quantity);
              }
            } else {
              const orders = Object.fromEntries(
                entries.map((entry) => [entry.order.orderItemId, reservedOrderUnits(entry)]),
              );
              units = Object.values(orders).reduce((sum, value) => sum + value, 0);
              for (const entry of entries)
                addOrderUnits(breakdown, entry, orders[entry.order.orderItemId]);
              checkedAt = to;
              (updates.values[item.id] ??= {})[accountId] = {
                unit: item.unit,
                units,
                checkedAt,
                orders,
              };
            }
            if (!Number.isSafeInteger(units))
              throw hold('The unbilled order quantity could not be verified.');
            sellers.push({ accountId, checkedAt, ...(issue && { issue }) });
            if (units) bySeller.push({ accountId, units });
          } catch (error) {
            if (!(error instanceof InputError)) throw error;
            if (
              (!issue && !entries.some((entry) => entry.packageUnavailable)) ||
              (saved &&
                entries.some(
                  (entry) =>
                    entry.order.stockIdentityConflict ||
                    (entry.result.status === 'review' &&
                      !entry.packageUnavailable &&
                      entry.result.reviewHoldUnits === undefined),
                ))
            )
              (updates.invalid[item.id] ??= []).push(accountId);
            firstError ??= error;
          }
        }
        if (firstError) throw firstError;
        const units = bySeller.reduce((sum, row) => sum + row.units, 0);
        if (!Number.isSafeInteger(units))
          throw hold('The unbilled order quantity could not be verified.');
        const oldest = sellers.reduce((at, row) => (row.checkedAt < at ? row.checkedAt : at), to);
        const result = verifiedReservations(item, physical, oldest, {
          units,
          bySeller,
          ...(breakdown.size && { reservedOrders: [...breakdown.values()] }),
        });
        if (persistOrders) {
          versions ??= reservationVersions(ctx, coverage!);
          const version = versions.get(item.id);
          if (version) result.evidenceVersion = version;
          if (claimsVersion && sellers.length) result.billingEvidenceVersion = claimsVersion;
        }
        if (tallyIssue || sellers.some((seller) => seller.issue)) {
          result.sources = {
            tallyAt: (tallyIssue ? item.observedAt : tallyReadAt) ?? item.observedAt ?? to,
            tallyIssue,
            sellers,
          };
          result.calculatedAt = to;
        }
        if (result.sources || !ordersComplete) result.orderScanComplete = ordersComplete;
        return result;
      }
      function fallbackReason(result: VerifiedItemReservations) {
        if (!result.sources) return undefined;
        const issues = new Set([
          result.sources.tallyIssue,
          ...result.sources.sellers.map((row) => row.issue),
        ]);
        return [...issues].filter(Boolean).join(' ') + ' Using saved stock inputs.';
      }
      function checkedPhysical(
        item: StockItem,
        before: Map<string, TallyStockItem> | undefined,
        after: Map<string, TallyStockItem> | undefined,
      ) {
        const physical =
          mode === 'review' && !demo
            ? (before?.get(item.externalId)?.physical ?? null)
            : item.physical;
        if (physical === null || ((!before || !after) && !item.observedAt))
          throw hold('Refresh the current Tally stock item before checking its available units.');
        if (
          !demo &&
          [before, after].some((values) => {
            if (!values) return false;
            return !matchesBalance(item, values.get(item.externalId), physical);
          })
        )
          throw hold(
            'The Tally balance changed while checking bills. Refresh Tally stock and retry.',
          );
        return physical;
      }
      const checkBalance = async (itemId: string) => {
        const item = ctx.items.get(itemId);
        if (!item || item.companyId !== companyId)
          throw hold('Refresh the current Tally stock item before publishing.');
        const { before, after, orders } = await (books ??= readBooks());
        // A bill can reach Tally before Inventory's next stock poll. Order
        // matching can use the live balance. Publishing must also match Inventory.
        const physical = checkedPhysical(item, before, after);
        const verifyItem = () => {
          const current = verifyStockCheck().items.get(itemId);
          if (
            mode !== 'review' &&
            (current?.version !== item.version ||
              current.physical !== item.physical ||
              (item.observedAt && !current.observedAt))
          )
            throw new StockCheckChanged(
              'Tally stock changed during this check. Retry with the current balance.',
              409,
            );
        };
        verifyItem();
        return { item, physical, orders, verify: verifyItem };
      };
      function requireCurrentCutoff() {
        if (saleDay(nowIso()) !== saleDay(to))
          throw new StockCheckChanged(
            'The Tally business date changed during the order check. Refresh the company and retry.',
            409,
          );
        if (!isRecentObservation(to, reservationCheckMaxAgeMs))
          throw new StockCheckChanged(
            'The order check is outside the current two-minute window. Retry, or reconcile older sales and confirm a more recent starting date in Order matching.',
            409,
          );
      }
      function verifyStockCheck() {
        requireCurrentCutoff();
        return verify();
      }
      return {
        ordersComplete,
        replacementCheckIncomplete,
        checkedSetup: async () => {
          const { before, after } = await (books ??= readBooks());
          const unverifiedItems = new Set<string>();
          for (const item of ctx.items.values()) {
            if (item.companyId !== companyId) continue;
            try {
              checkedPhysical(item, before, after);
            } catch (error) {
              if (!(error instanceof InputError)) throw error;
              unverifiedItems.add(item.id);
            }
          }
          return {
            coverage,
            unverifiedItems,
            verify: () => {
              const current = verifyStockCheck();
              if (
                [...current.items.values()].some((item) => {
                  if (item.companyId !== companyId) return false;
                  const original = ctx.items.get(item.id);
                  return (
                    original?.version !== item.version ||
                    (unverifiedItems.has(item.id) && original.observedAt !== item.observedAt)
                  );
                })
              )
                throw hold(
                  'Tally stock changed during the setup review. Retry with the current balance.',
                );
            },
          };
        },
        verifyDeductions: async () => {
          await (books ??= readBooks());
          verifyStockCheck();
        },
        confirmReturn: async (accountId, orderItemId, token, verifyTracked) => {
          const { orders } = await (books ??= readBooks());
          const row = orders.find(
            (entry) => entry.accountId === accountId && entry.order.orderItemId === orderItemId,
          );
          if (
            !row?.itemId ||
            !row.stockToken ||
            !isVerifiedReturn(row.order) ||
            physicalReturnToken(row) !== token.split('.')[0]
          )
            throw hold(
              'The return identity, stock mapping or whole quantity changed. Refresh the order before confirming.',
            );
          const balance = await checkBalance(row.itemId);
          balance.verify();
          verifyTracked();
          if (
            row.result.status === 'matched' ||
            row.result.status === 'accounted' ||
            row.result.status === 'received'
          )
            return { saved: true };
          if (row.result.returnReceipt?.token !== token) throw hold(row.result.reason);
          row.order.sellableReturnToken = physicalReturnToken(row);
          const released = new Set([row.itemId]);
          const queued = saveOrderReceipts(
            this.store,
            ctx,
            coverage,
            [],
            released,
            new Set(),
            released,
          );
          this.recentScans.delete(companyId);
          if (queued) this.onPending?.(companyId);
          return { saved: true };
        },
        canReuseForInventory: () => {
          if (orderIssues.size || ledgerIssues.size || tallyIssue) return false;
          try {
            const current = verifyStockCheck();
            return [...current.items.values()].every(
              (item) =>
                item.companyId !== companyId || ctx.items.get(item.id)?.version === item.version,
            );
          } catch {
            return false;
          }
        },
        inventoryBalances: async (saveForInventory, hardBlocks) => {
          if (
            saveForInventory &&
            [...this.store.websitePools().values()].some((pool) => pool.companyId === companyId)
          )
            await refreshShared();
          const { before, after, orders } = await (books ??= readBooks());
          const current = verifyStockCheck();
          const items: Record<string, VerifiedItemReservations> = {};
          const issues: Record<string, string> = {};
          const updates: InputChanges = { values: {}, invalid: {} };
          const byItem = new Map<string, ReconciledOrder[]>();
          const blockers: Record<string, ReservationBlocker[]> = {};
          for (const row of orders) {
            if (!row.affectedItems) {
              if (row.result.status !== 'review') continue;
              if (displayScope && saveForInventory) {
                for (const item of ctx.items.values())
                  if (item.companyId === companyId) updates.invalid[item.id] = [row.accountId];
                saveInputs(updates);
                this.store.saveInventoryReservationCheck(
                  companyId,
                  to,
                  {},
                  {},
                  {
                    scope: displayScope,
                    complete: true,
                    companyIssue: row.result.reason,
                  },
                );
              }
              return { items, issue: row.result.reason };
            }
            for (const id of row.affectedItems) {
              const rows = byItem.get(id);
              if (rows) rows.push(row);
              else byItem.set(id, [row]);
            }
          }
          for (const item of ctx.items.values()) {
            if (item.companyId !== companyId) continue;
            try {
              const physical = checkedPhysical(item, before, after);
              if (current.items.get(item.id)?.version !== item.version)
                throw hold(
                  'Tally stock changed during this check. Retry with the current balance.',
                );
              items[item.id] = observation(item, physical, byItem.get(item.id) ?? [], updates);
              const fallback = fallbackReason(items[item.id]);
              if (fallback) issues[item.id] = fallback;
              if (item.keepBackPreviousUnit !== undefined) issues[item.id] = keepBackUnitIssue;
            } catch (error) {
              if (!(error instanceof InputError)) throw error;
              issues[item.id] = error.message;
              const cause = withBlockingOrders(error, byItem.get(item.id) ?? [], item.id);
              if (cause instanceof BlockedReservations) blockers[item.id] = cause.orders;
            }
          }
          // A concurrent Tally refresh can add an item after this scan selected its stock.
          for (const item of current.items.values()) {
            if (item.companyId === companyId && !ctx.items.has(item.id))
              issues[item.id] =
                'Tally stock changed during this check. Retry with the current balance.';
          }
          // A keep-back awaiting unit confirmation can use the raw reservation total in
          // its edit preview. The dashboard retains only a fully verified stock balance.
          requireCurrentCutoff();
          const affected = Object.keys(issues);
          const incomplete = Boolean(
            orderIssues.size || ledgerIssues.size || tallyIssue || replacementCheckIncomplete,
          );
          // Keep successful fallback calculations out of the count of blocked items.
          // The order scan and the Tally checks are independent.
          const usable = (id: string) =>
            !issues[id] || (items[id]?.sources && issues[id] !== keepBackUnitIssue);
          const blocked = affected.filter((id) => !usable(id));
          const saved = affected.length - blocked.length;
          const mapped = new Set(current.state.listings.map((row) => row.itemId));
          const unknown = (id: string) =>
            !mapped.has(id) && current.items.get(id)?.physical === null;
          if (displayScope && saveForInventory) {
            saveInputs(updates);
            const verified = Object.fromEntries(Object.entries(items).filter(([id]) => usable(id)));
            this.store.saveInventoryReservationCheck(companyId, to, verified, issues, {
              scope: displayScope,
              blockers,
              summary: {
                verified: Object.keys(verified).length - saved,
                saved,
                mappedIssues: blocked.filter((id) => mapped.has(id)).length,
                unmappedUnknown: blocked.filter(unknown).length,
              },
              complete: true,
              incomplete,
            });
          }
          if (hardBlocks && !orderIssues.size && !ledgerIssues.size && !tallyIssue)
            for (const id of Object.keys(blockers)) hardBlocks.set(id, issues[id]);
          if (!affected.length && !incomplete) return { items };
          const notes: string[] = [];
          if (replacementCheckIncomplete)
            notes.push(
              'Flipkart could not verify all returns and replacements. Available stock may be too high. Check Seller Hub and refresh orders.',
            );
          if (tallyIssue) notes.push('Tally stock unavailable.');
          if (ledgerIssues.size) notes.push('Tally bill checks incomplete.');
          if (saved)
            notes.push(
              `Using saved stock inputs for ${saved} stock ${saved === 1 ? 'item' : 'items'}.`,
            );
          const waiting = blocked.filter((id) => {
            const item = ctx.items.get(id);
            return (
              !unknown(id) ||
              !item ||
              current.items.get(id)?.version !== item.version ||
              item.keepBackPreviousUnit !== undefined ||
              byItem.has(id)
            );
          });
          const missing = blocked.length - waiting.length;
          if (missing)
            notes.push(
              `${missing} unmapped Tally ${missing === 1 ? 'item has' : 'items have'} unknown stock.`,
            );
          if (waiting.length) {
            const first = waiting.find((id) => mapped.has(id)) ?? waiting[0];
            notes.push(
              `Could not verify reservations for ${waiting.length} stock ${waiting.length === 1 ? 'item' : 'items'}. ${issues[first]}`,
            );
          }
          return {
            items,
            issue: notes.join(' ') || 'Stock reservations could not be fully checked.',
          };
        },
        billEvidence: async () => {
          try {
            const vouchers = await readVouchers();
            const verifyBills = () => {
              verify();
              if (saleDay(to) !== saleDay(nowIso()) || !isRecentObservation(to, 600_000))
                throw hold('This bill check expired. Find the bill again.');
            };
            verifyBills();
            return {
              ctx,
              coverage,
              trackingFrom,
              vouchers,
              orders: reconcileStockBills(vouchers),
              verify: verifyBills,
            };
          } catch (error) {
            if (error instanceof InputError) throw error;
            throw hold(
              'Could not verify all participating sellers and their Tally sales bills. Check the connections and retry.',
            );
          }
        },
        reservationItems: () =>
          new Set(
            coverage.orders.flatMap(({ accountId, order }) =>
              affectedStockItems(ctx, accountId, order),
            ),
          ),
        forItem: async (itemId, saveForInventory) => {
          const previous = checked.get(itemId);
          if (previous) {
            previous.verify();
            return previous;
          }
          if (this.store.websitePools().get(itemId)?.companyId === companyId) await refreshShared();
          const evidence = await checkBalance(itemId);
          if (evidence.item.keepBackPreviousUnit !== undefined) throw hold(keepBackUnitIssue);
          const updates: InputChanges = { values: {}, invalid: {} };
          let result: VerifiedItemReservations;
          try {
            result = observation(evidence.item, evidence.physical, evidence.orders, updates);
          } catch (error) {
            throw withBlockingOrders(error, evidence.orders, itemId);
          } finally {
            if (saveForInventory) {
              evidence.verify();
              saveInputs(updates);
            }
          }
          const website = () =>
            websiteReservation(
              this.store.websitePools(),
              evidence.item,
              ctx.state.settings.marketplaceSeconds,
            );
          const web = website();
          const reservedUnits = result.units + (web?.units ?? 0);
          const fallback = fallbackReason(result);
          const value = {
            scan,
            itemVersion: evidence.item.version,
            physical: evidence.physical,
            reservedUnits,
            available: availableForMarketplaces(
              evidence.physical,
              reservedUnits,
              evidence.item.keepBackUnits,
            ),
            ...(fallback && { fallback }),
            ...(mode === 'sync-preview' &&
              result.sources && {
                oldestSavedAt: [
                  ...(result.sources.tallyIssue ? [result.sources.tallyAt] : []),
                  ...result.sources.sellers
                    .filter((seller) => seller.issue)
                    .map((seller) => seller.checkedAt),
                ].sort()[0],
              }),
            verify: () => {
              evidence.verify();
              if (website()?.units !== web?.units)
                throw new StockCheckChanged(
                  'Odoo orders changed during this check. Retry with the latest stock.',
                  409,
                );
              if (result.sources) {
                const current = this.store.readReservationInputs(companyId, itemId)[itemId];
                for (const seller of result.sources.sellers) {
                  if (!seller.issue) continue;
                  const latest = current?.[seller.accountId];
                  const expected = savedInputs[itemId]?.[seller.accountId];
                  if (
                    !latest ||
                    !expected ||
                    latest.checkedAt !== seller.checkedAt ||
                    latest.units !== expected.units ||
                    JSON.stringify(latest.orders) !== JSON.stringify(expected.orders)
                  )
                    throw hold(
                      'Saved reservations changed during this check. Retry with the latest inputs.',
                    );
                }
              }
            },
          };
          if (saveForInventory && displayScope) {
            requireCurrentCutoff();
            if (fallback) value.verify();
            this.store.saveInventoryReservationCheck(
              companyId,
              to,
              { [itemId]: result },
              fallback ? { [itemId]: fallback } : {},
              { scope: displayScope },
            );
          }
          checked.set(itemId, value);
          return value;
        },
        review: async (accountId, orderItemIds) => {
          const { orders } = await (books ??= readBooks());
          const requested = orderItemIds && new Set(orderItemIds);
          const selected = orders.filter(
            (e) =>
              e.accountId === accountId &&
              (!requested || requested.has(e.order.orderItemId)) &&
              (!e.itemId ||
                (e.order.firstSeenUnmapped && ctx.items.get(e.itemId)?.companyId === companyId)),
          );
          const guards = [];
          for (const itemId of new Set(selected.map((e) => e.itemId))) {
            if (itemId) guards.push((await checkBalance(itemId)).verify);
          }
          verify();
          for (const guard of guards) guard();
          return selected.map(({ order, result, match }) => ({
            order,
            result: match ? { ...result, bill: match.bill } : result,
          }));
        },
      };
    } catch (error) {
      if (error instanceof InputError) throw error;
      throw hold(
        'Could not verify all marketplace orders and Tally sales bills. Check the connections and retry.',
      );
    }
  }
}
