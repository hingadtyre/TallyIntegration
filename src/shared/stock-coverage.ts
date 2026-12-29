import type { FlipkartBillingOrder } from '../adapters/flipkart-billing.js';
import type { BillingMarketplaceStatus, BillingRule } from './billing-contracts.js';

/** Only shipments observed outstanding for this tracking period bypass its placement date. */
export function trackedSince(order: FlipkartBillingOrder, from: string) {
  return order.orderDate >= from || order.outstandingFrom === from;
}

export const startTrackingMessage =
  'In Order matching, choose Set starting stock to confirm when Stockbridge should start tracking marketplace orders for this company.';

export interface BillDeduction {
  stockToken: string;
  billId: string;
  linkFingerprint?: string;
}

export interface ShipmentDeduction extends BillDeduction {
  shipmentId: string;
}

export type StockOrderDestination = Pick<FlipkartBillingOrder, 'listingId' | 'sku' | 'locationId'>;

/** Receipt of the first verified sale and its durable shared-stock checks. */
export type StockCoverageOrder = FlipkartBillingOrder & {
  /** Every observed destination of a conflict. Older conflicts have no complete list. */
  stockConflictDestinations?: StockOrderDestination[];
  /** First stock-feed check that observed this ID, when recorded by this workspace. */
  firstStockObservedAt?: string;
  stockSyncQueued?: true;
  /** Identity, mapping and whole quantity that the seller confirmed receiving. */
  sellableReturnToken?: string;
  /** An exact outward deduction previously checked with a stable Tally balance. */
  verifiedDeduction?: BillDeduction;
  /** Billing identified the voucher. Stock still needs its own balance and deduction checks. */
  billingDeduction?: BillDeduction;
  verifiedShipmentDeductions?: ShipmentDeduction[];
  billingShipmentDeductions?: ShipmentDeduction[];
  /** Keep the order visible for follow-up after the seller maps its destination. */
  firstSeenUnmapped?: true;
};

export function isVerifiedSale(order: StockCoverageOrder): boolean {
  return !(
    order.stockReplacement ||
    order.marketplaceHold ||
    order.stockDisposition ||
    order.stockReturnObserved ||
    order.stockReturnConflict ||
    order.eligibilityUnverified ||
    order.stockIdentityConflict ||
    order.stockReconciliationRequired
  );
}

export function isVerifiedCancellation(order: StockCoverageOrder): boolean {
  return (
    order.stockDisposition === 'cancelled' &&
    (!order.stockReplacement || !!order.stockReplacementCancelled) &&
    !order.marketplaceHold &&
    !order.stockDispatchObserved &&
    !order.eligibilityUnverified &&
    !order.stockReconciliationRequired &&
    !order.stockIdentityConflict &&
    !order.stockReturnConflict &&
    !order.stockReturnObserved
  );
}

// A request is not proof of receipt. Only a previous sale deduction can
// settle this line while Flipkart is processing the return.
export function isPendingReturn(order: StockCoverageOrder): boolean {
  return !!(
    !order.shipments &&
    order.stockShipmentId &&
    (order.marketplaceStatus === 'RETURN_REQUESTED' ||
      (order.marketplaceStatus === 'DELIVERED' &&
        !order.stockReplacement &&
        !order.sellableReturnToken &&
        order.stockReconciliationRequired)) &&
    order.stockReturnObserved &&
    order.stockDispatchObserved &&
    !isVerifiedReturn(order) &&
    !order.stockCancelledReturn &&
    !order.stockReturnConflict &&
    !order.stockIdentityConflict &&
    !order.marketplaceHold &&
    order.stockDisposition === 'uncertain'
  );
}

export function isVerifiedReturn(order: StockCoverageOrder): boolean {
  return !!(
    order.stockReturnVerified &&
    !order.marketplaceHold &&
    order.stockReturnObserved &&
    order.stockDisposition === 'uncertain' &&
    order.eligibilityUnverified &&
    (order.stockShipmentId ||
      (order.shipments?.length && order.shipments.every((part) => part.stockReturnVerified))) &&
    order.stockDispatchObserved &&
    !order.stockReturnConflict &&
    !order.stockReconciliationRequired &&
    !order.stockIdentityConflict
  );
}

/** The reader verified the forward shipment except for its omitted courier-return flag. */
export function hasUnverifiedCourierReturn(order: StockCoverageOrder): boolean {
  if (
    (order.stockReplacement && !order.stockReplacementVerified) ||
    order.marketplaceHold ||
    order.stockReturnObserved ||
    order.stockReturnConflict ||
    order.stockIdentityConflict ||
    order.stockReconciliationRequired ||
    order.stockDisposition === 'cancelled'
  )
    return false;
  const status = order.marketplaceStatus ?? '';
  if (order.stockDispatchObserved)
    return (
      !!order.postDispatchWithoutCourierReturn &&
      ['PICKUP_COMPLETE', 'SHIPPED', 'DELIVERED', 'COMPLETED'].includes(status)
    );
  // Older, verified stock receipts can predate storage of the actual marketplace status.
  const verifiedPreDispatch = !!order.preDispatchWithoutCourierReturn && isVerifiedSale(order);
  if (!status) return verifiedPreDispatch;
  return (
    (verifiedPreDispatch || !!order.billingPreDispatchWithoutCourierReturn) &&
    ['APPROVED', 'PACKING_IN_PROGRESS', 'FORM_FAILED', 'PACKED', 'READY_TO_DISPATCH'].includes(
      status,
    )
  );
}

/** A replacement is a distinct stock commitment, even when the seller order ID is shared. */
export function isActiveReplacement(order: StockCoverageOrder) {
  return !!(
    order.stockReplacement &&
    order.stockReplacementVerified &&
    order.stockShipmentId &&
    !order.marketplaceHold &&
    !order.stockReturnObserved &&
    !order.stockReturnConflict &&
    !order.stockIdentityConflict &&
    !order.stockReconciliationRequired &&
    order.stockDisposition === 'uncertain'
  );
}

export function isBillEligible(order: StockCoverageOrder): boolean {
  return (
    isActiveReplacement(order) ||
    isVerifiedSale(order) ||
    hasUnverifiedCourierReturn(order) ||
    isVerifiedCancellation(order) ||
    isVerifiedReturn(order)
  );
}

export function billingMarketplaceStatus(order: StockCoverageOrder): BillingMarketplaceStatus {
  if (order.stockIdentityConflict) return {};
  return {
    marketplaceStatus: order.marketplaceStatus,
    marketplaceHold: order.marketplaceHold,
    ...(order.dispatchAfterDate && { dispatchAfterDate: order.dispatchAfterDate }),
    statusVerifiedAt: order.statusVerifiedAt,
    ...(hasUnverifiedCourierReturn(order) && { courierReturnUnreported: true }),
    ...(isVerifiedReturn(order) &&
      !['RETURN_REQUESTED', 'RETURNED'].includes(order.marketplaceStatus ?? '') && {
        marketplaceReturnReported: true,
      }),
  };
}

export interface StockSyncCoverage {
  companyId: string;
  /** Inclusive start of the confirmed Indian calendar day, stored as a UTC timestamp. */
  from: string;
  signature: string;
  checkedThrough: string | null;
  orders: Array<{ accountId: string; order: StockCoverageOrder }>;
}

export interface StockCoverageStatus {
  setupVersion: string;
  from: string | null;
  billingFrom?: string;
  current: boolean;
  checkedThrough: string | null;
  issue?: string;
  reviewNote?: string;
  setupReview?: {
    orderCount: number;
    changes?: string[];
    sellers: { name: string; sellerId: string | null; rule?: BillingRule }[];
    mappings: {
      seller: string;
      sku: string;
      pickup: string;
      item: string;
      unit: string;
      pack: number | null;
    }[];
  };
}
