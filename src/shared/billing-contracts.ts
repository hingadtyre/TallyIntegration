export type BillField = 'reference' | 'number' | 'narration' | 'manual';
export type OrderReference = 'orderId' | 'orderItemId' | 'invoiceNumber';

export const fieldLabels: Record<BillField, string> = {
  reference: 'Voucher reference',
  number: 'Voucher number',
  narration: 'Narration',
  manual: 'I match bills manually',
};
export const referenceLabels: Record<OrderReference, string> = {
  orderId: 'Order ID',
  orderItemId: 'Order item ID',
  invoiceNumber: 'Invoice number',
};

export const billingFulfilments = ['standard', 'selfShip', 'express', 'smart', 'fbf'] as const;
export type BillingFulfilment = (typeof billingFulfilments)[number];

export interface OpenReturns {
  checkedAt: string;
  items: {
    returnId: string;
    orderId: string;
    orderItemId: string;
    type: 'customer_return' | 'courier_return';
    quantity: number;
    createdDate: string;
    orderDate: string;
    shipmentStatus: string;
  }[];
}

export interface MarketplaceOrderLookup {
  orderId: string;
  checkedAt: string;
  items: {
    orderItemId: string;
    shipmentId?: string;
    listingId?: string;
    sku: string;
    orderDate: string;
    quantity: number;
    locationId: string | null;
    marketplaceStatus: string | null;
    marketplaceHold?: boolean;
    dispatchAfterDate?: string;
    fulfilment?: BillingFulfilment;
  }[];
}

export interface ReturnReceiptAction {
  quantity: number;
  /** Outstanding unbilled base units, when fewer than the complete physical return. */
  reservedQuantity?: number;
  unit: string;
  token: string;
}

export interface FulfilmentCheck {
  id: string;
  from: string;
  to: string;
  complete: boolean;
  replacementCheckIncomplete?: true;
  /** All fulfilment counts were available for this seller, independently of bill matching. */
  lastOrdersAt?: string;
  lastCompleteAt?: string;
  billingIssue?: string;
  /** Visible order items observed for this seller, counted once across fulfilment types. */
  observedOrderCount?: number;
  /** Count reflects this seller's order search. Invoice and other sellers' checks can still need a retry. */
  groups: { group: BillingFulfilment; count: number | null; error?: string }[];
}

export interface BillingRule {
  ledgerId: string;
  ledgerName: string;
  field: BillField;
  reference: OrderReference;
}

export interface BillCandidate {
  id: string;
  number: string;
  date: string;
}

export interface ShipmentLinkTarget {
  shipmentId: string;
  manualBillId?: string;
  manualBillNumber?: string;
  manualBillDate?: string;
  linkToken?: string;
}

export interface BillingShipmentRow extends ShipmentLinkTarget, BillingMarketplaceStatus {
  quantity: number;
  invoiceNumber?: string | null;
  bill: BillCandidate | null;
  method?: 'automatic' | 'seller-confirmed';
}

export interface SplitBillingProgress {
  unverifiedShipmentLinks?: ShipmentLinkTarget[];
  shipments?: BillingShipmentRow[];
  /** Quantity billed in marketplace listing units. */
  billedQuantity?: number;
  /** Verified outstanding quantity in Tally base units. */
  remainingBaseUnits?: number;
}

export interface BillLookupCandidate extends BillCandidate {
  recordedReference: string | null;
  lines: { itemName: string; unit: string; quantity: number }[];
  referenceMismatch: boolean;
  issue: string | null;
}

export interface BillingMarketplaceStatus {
  marketplaceStatus?: string;
  marketplaceHold?: boolean;
  statusVerifiedAt?: string;
  dispatchAfterDate?: string;
  courierReturnUnreported?: true;
  marketplaceReturnReported?: true;
}

export interface BillLookup extends BillingMarketplaceStatus {
  reviewId: string;
  shipmentId?: string;
  orderItemId: string;
  orderId: string;
  orderDate: string;
  sku: string;
  ledgerName: string;
  itemName: string;
  unit: string;
  baseUnits: number | null;
  expectedReference: string | null;
  field: BillField;
  bills: BillLookupCandidate[];
}

export interface BillingRow extends BillingMarketplaceStatus, SplitBillingProgress {
  verifiedCancellation?: true;
  orderItemId: string;
  orderId: string;
  listingId: string;
  orderDate?: string;
  referenceValue?: string | null;
  sku: string;
  location: string;
  quantity: number;
  baseUnits: number | null;
  status: 'matched' | 'review' | 'unmatched' | 'unmapped';
  reason: string;
  bill: BillCandidate | null;
  manualBillId?: string;
  canFindBill?: boolean;
  candidates: BillCandidate[];
}

export interface BillingReport {
  previewId: string;
  period?: 'tracking';
  from: string;
  to: string;
  checkedAt: string;
  rule: BillingRule;
  rows: BillingRow[];
}

export interface BillingWorkspace {
  rule: BillingRule | null;
  report: BillingReport | null;
  trackingFrom?: string;
  lastTrackedCheckAt?: string;
  previewChecks?: Partial<Record<BillingPreviewPeriod, string>>;
}

export type BillingPreviewPeriod = 1 | 7 | 30 | 'tracking';

export function billingPreviewPeriod(
  report: Pick<BillingReport, 'period' | 'from' | 'to'>,
): BillingPreviewPeriod {
  if (report.period === 'tracking') return 'tracking';
  const elapsed = Date.parse(report.to) - Date.parse(report.from);
  if (elapsed >= 7 * 86_400_000) return 30;
  return elapsed >= 86_400_000 ? 7 : 1;
}

export interface PendingListingGroup {
  listingId: string;
  sku: string;
  location: string;
  orderItemIds: string[];
  mapped: boolean;
}

export interface PendingListings {
  trackingStarted: boolean;
  checkedThrough?: string;
  listings: PendingListingGroup[];
  refreshIssue?: string;
}

export interface PendingOrderResult extends SplitBillingProgress {
  orderItemId: string;
  status: 'matched' | 'reserved' | 'review' | 'cancelled' | 'unmapped' | 'received' | 'accounted';
  reason: string;
  baseUnits: number | null;
  bill?: BillCandidate;
  /** Maximum outstanding Tally units held while this order's lifecycle is under review. */
  reviewHoldUnits?: number;
  returnReceipt?: ReturnReceiptAction;
}

export interface TrackedBillOrder extends BillingMarketplaceStatus, SplitBillingProgress {
  savedStage?: Exclude<OrderStage, 'all'>;
  earlierShipment?: boolean;
  replacement?: boolean;
  billCheckIncomplete?: true;
  /** A known quantity awaits marketplace evidence, including billing-only rows. */
  waitingForMarketplace?: true;
  /** Display in Billed as a prior match. Never evidence for a new deduction. */
  previouslyMatched?: true;
  /** Compare the sale and bill assignment across checks, including split shipments. */
  billMatchContext?: string | null;
  verifiedCancellation?: true;
  /** Display only. These bills could not be checked again and do not count as billed. */
  previousBills?: {
    number: string;
    date: string;
    shipmentId?: string;
    method: 'automatic' | 'seller-confirmed';
    verifiedAt?: string;
  }[];
  canReviewConflict?: boolean;
  orderItemId: string;
  shipmentId?: string;
  invoiceNumber?: string | null;
  quantity?: number;
  orderId: string;
  orderDate: string;
  sku: string;
  fulfilment?: BillingFulfilment;
  savedOnly?: boolean;
  reserved?: { quantity: number; unit: string };
  returnReceipt?: ReturnReceiptAction;
  mapping?: { listingId: string; location: string; purpose: 'stock' | 'billing' };
  status: PendingOrderResult['status'] | 'unmatched';
  reason: string;
  canFindBill: boolean;
  manualBillId?: string;
  manualBillNumber?: string;
  manualBillDate?: string;
  linkToken?: string;
}

export interface OrderConflictReview {
  reviewToken: string;
  sku: string;
  location: string;
  quantity: number;
  shipments: { shipmentId: string; quantity: number; status: string; marketplaceHold?: true }[];
  savedDestinations: { sku: string; location: string; listingId?: string }[];
  stockItems: string[];
  retainsHold: boolean;
}

export interface BilledOrderItem {
  shipmentId?: string;
  orderId: string;
  orderItemId: string;
  orderDate: string;
  sku: string;
  bill: BillCandidate;
  method: 'automatic' | 'seller-confirmed';
}

export interface TrackedBillHistory {
  check?: FulfilmentCheck;
  orders: TrackedBillOrder[];
  billed: BilledOrderItem[];
}

export const orderStages = {
  all: 'All',
  accept: 'To accept',
  upcoming: 'Upcoming',
  hold: 'On hold',
  pack: 'To pack',
  dispatch: 'To dispatch',
  transit: 'In transit',
  completed: 'Completed',
  unknown: 'Other',
} as const;
export type OrderStage = keyof typeof orderStages;

export interface TrackedBillQuery {
  stage?: OrderStage;
  filter?: 'all' | 'unresolved' | 'billed' | 'actionable' | 'waiting';
  search?: string;
  fromDay?: string;
  toDay?: string;
  page?: number;
}

export interface TrackedBillPage extends TrackedBillHistory {
  stageCounts?: Record<OrderStage, number>;
  savedOnlyCount?: number;
  total: number;
  page: number;
  pageSize: number;
  hasSnapshot: boolean;
}

export interface PendingListingCheck {
  listingId: string;
  sku: string;
  location: string;
  rows: PendingOrderResult[];
}
