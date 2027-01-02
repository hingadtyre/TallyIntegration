import {
  billingFulfilments,
  type BillingFulfilment,
  type MarketplaceOrderLookup,
  type OpenReturns,
} from '../shared/billing-contracts.js';
import { rupeesToPaise, validFsn, type ReturnObservation } from '../shared/returns.js';
import {
  returnOrderItems,
  readReturns,
  reconcileStockEvidence,
  type ExactStockLine,
} from './flipkart-stock-orders.js';

interface BillingShipmentEvidence {
  invoiceNumber: string | null;
  /** Present when an invoice lookup was attempted and did not supply a number. */
  invoiceLookup?: 'failed' | 'no-number' | 'unsupported-format';
  quantity: number;
  marketplaceStatus?: string;
  marketplaceHold?: boolean;
  dispatchAfterDate?: string;
  /** Local time when Flipkart supplied this order-item status. */
  statusVerifiedAt?: string;
  eligibilityUnverified?: true;
  /** This pre-dispatch observation qualified despite an absent courier-return flag. */
  preDispatchWithoutCourierReturn?: true;
  /** Non-stock fulfilment with complete pre-dispatch billing identity except the return flag. */
  billingPreDispatchWithoutCourierReturn?: true;
  /** An otherwise identified forward sale needs only the post-pickup courier-return check. */
  postDispatchWithoutCourierReturn?: true;
  /** Present on stock reads when the order is cancelled or needs stock review. */
  stockDisposition?: 'cancelled' | 'uncertain';
  /** Local reconciliation found conflicting identities on successive stock reads. */
  stockIdentityConflict?: true;
  /** Dispatch or return evidence conflicts with a later claim of an unshipped cancellation. */
  stockDispatchObserved?: true;
  /** Contradictory or incomplete evidence requires reconciliation. */
  stockReconciliationRequired?: true;
  /** Flipkart explicitly reported a return for this order item. */
  stockReturnObserved?: true;
  /** Return after pickup with consistent stock identity and fulfilment evidence. */
  stockReturnVerified?: true;
  /** Search and detail agreed on stock identity but disagreed about a cancellation and return. */
  stockReturnConflict?: true;
  /** Explicitly identified by Flipkart, independent of order item numbering. */
  stockReplacement?: true;
  /** Exact active replacement without a hold, return or conflicting status. */
  stockReplacementVerified?: true;
  /** The delivered original's return was cancelled, not the original sale. */
  stockCancelledReturn?: true;
  /** Exact shipment details verified cancellation of a replacement before pickup. */
  stockReplacementCancelled?: true;
  /** Clean pre-pickup evidence retained while a cancellation awaits the return history. */
  stockReplacementCancellationPending?: true;
  /** Exact shipment and reverse shipment evidence agree on this return. */
  stockConfirmedReturn?: true;
}

export interface FlipkartBillingShipment extends BillingShipmentEvidence {
  shipmentId: string;
}

/** Account-scoped order evidence for reviewing Tally sales bills. */
export interface FlipkartBillingOrder extends BillingShipmentEvidence {
  orderItemId: string;
  orderId: string;
  listingId: string;
  sku: string;
  locationId: string;
  orderDate: string;
  /** An active shipment first tracked outside the normal placement window. */
  outstandingFrom?: string;
  /** Exact shipment on an individual stock search observation. */
  stockShipmentId?: string;
  /** Seller fulfilment confirmed by the supplemental exact shipment lookup. */
  stockFulfilment?: 'standard' | 'selfShip';
  /** Verified quantities and evidence by shipment for a multi-shipment item. */
  shipments?: FlipkartBillingShipment[];
}

interface ShipmentLine {
  order: FlipkartBillingOrder;
  shipmentId: string;
  fulfilment?: BillingFulfilment;
  shipmentType?: string;
  invoiceEligible: boolean;
  dispatchObserved: boolean;
}

interface SplitIdentity {
  orderItemId: string;
  orderId: string;
  listingId?: string;
  sku: string;
  quantity: number;
  orderDate: string;
  locationId: string | null;
  fulfilment?: BillingFulfilment;
  shipmentType?: string;
}

function byOrderItem<T>(rows: Iterable<T>, itemId: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = itemId(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

export function shipmentEvidence(
  order: FlipkartBillingOrder,
  shipmentId: string,
): FlipkartBillingShipment {
  const part: FlipkartBillingShipment = {
    shipmentId,
    quantity: order.quantity,
    invoiceNumber: order.invoiceNumber,
  };
  for (const key of [
    'invoiceLookup',
    'marketplaceStatus',
    'marketplaceHold',
    'dispatchAfterDate',
    'statusVerifiedAt',
    'eligibilityUnverified',
    'preDispatchWithoutCourierReturn',
    'billingPreDispatchWithoutCourierReturn',
    'postDispatchWithoutCourierReturn',
    'stockDisposition',
    'stockIdentityConflict',
    'stockDispatchObserved',
    'stockReconciliationRequired',
    'stockReturnObserved',
    'stockReturnVerified',
    'stockReturnConflict',
    'stockReplacement',
    'stockReplacementVerified',
    'stockCancelledReturn',
    'stockReplacementCancelled',
    'stockReplacementCancellationPending',
    'stockConfirmedReturn',
  ] as const) {
    if (order[key] !== undefined) Object.assign(part, { [key]: order[key] });
  }
  return part;
}

function combineShipments(lines: ShipmentLine[], quantity: number): FlipkartBillingOrder {
  return summarizeShipments(
    { ...lines[0].order, quantity },
    lines.map(({ order, shipmentId }) => shipmentEvidence(order, shipmentId)),
  );
}

export function summarizeShipments(
  identity: FlipkartBillingOrder,
  parts: FlipkartBillingShipment[],
): FlipkartBillingOrder {
  const { orderItemId, orderId, listingId, sku, locationId, orderDate, quantity } = identity;
  const shipments = parts.toSorted((a, b) =>
    a.shipmentId < b.shipmentId ? -1 : a.shipmentId === b.shipmentId ? 0 : 1,
  );
  if (shipments.length < 2) incomplete();
  const first = shipments[0];
  const commonStatus = shipments.every(
    (part) => part.marketplaceStatus === first.marketplaceStatus,
  );
  const dates = shipments
    .flatMap((part) => (part.statusVerifiedAt ? [part.statusVerifiedAt] : []))
    .sort();
  const sameInvoice = shipments.every((part) => part.invoiceNumber === first.invoiceNumber);
  const identityConflict = shipments.some((part) => part.stockIdentityConflict);
  const allCancelled =
    !identityConflict &&
    shipments.every((part) => part.stockDisposition === 'cancelled' && !part.eligibilityUnverified);
  const allReturned = !identityConflict && shipments.every((part) => part.stockReturnVerified);
  const uncertain =
    identityConflict ||
    (shipments.some((part) => part.eligibilityUnverified || part.stockDisposition) &&
      !allCancelled);
  const unavailable = shipments.flatMap((part) => (part.invoiceLookup ? [part.invoiceLookup] : []));
  return {
    orderItemId,
    orderId,
    listingId,
    sku,
    locationId,
    orderDate,
    quantity,
    ...(identity.outstandingFrom && { outstandingFrom: identity.outstandingFrom }),
    shipments,
    invoiceNumber: sameInvoice ? first.invoiceNumber : null,
    ...(unavailable.length && {
      invoiceLookup: unavailable.includes('failed') ? 'failed' : unavailable[0],
    }),
    ...(commonStatus && first.marketplaceStatus && { marketplaceStatus: first.marketplaceStatus }),
    ...(commonStatus && dates.length === shipments.length && { statusVerifiedAt: dates[0] }),
    ...(shipments.every((part) => part.marketplaceHold === false) && { marketplaceHold: false }),
    ...(shipments.some((part) => part.marketplaceHold) && { marketplaceHold: true }),
    ...(allCancelled && { stockDisposition: 'cancelled' }),
    ...(uncertain && { stockDisposition: 'uncertain', eligibilityUnverified: true }),
    ...(identityConflict && { stockIdentityConflict: true }),
    ...(shipments.every((part) => part.preDispatchWithoutCourierReturn) && {
      preDispatchWithoutCourierReturn: true,
    }),
    ...(shipments.every((part) => part.billingPreDispatchWithoutCourierReturn) && {
      billingPreDispatchWithoutCourierReturn: true,
    }),
    ...(shipments.every((part) => part.postDispatchWithoutCourierReturn) && {
      postDispatchWithoutCourierReturn: true,
    }),
    ...(shipments.some((part) => part.stockDispatchObserved) && { stockDispatchObserved: true }),
    ...(shipments.some((part) => part.stockReturnObserved) && { stockReturnObserved: true }),
    ...(allReturned && { stockReturnVerified: true }),
    ...(allReturned &&
      shipments.every((part) => part.stockConfirmedReturn) && { stockConfirmedReturn: true }),
    ...(shipments.some((part) => part.stockReturnConflict) && { stockReturnConflict: true }),
    ...(shipments.some((part) => part.stockReplacement) && { stockReplacement: true }),
    ...(shipments.every((part) => part.stockReplacementVerified) && {
      stockReplacementVerified: true,
    }),
    ...(shipments.every((part) => part.stockCancelledReturn) && { stockCancelledReturn: true }),
    ...(allCancelled &&
      shipments.every((part) => part.stockReplacementCancelled) && {
        stockReplacementCancelled: true,
      }),
    ...(shipments.some((part) => part.stockReconciliationRequired) && {
      stockReconciliationRequired: true,
    }),
  };
}

const searchUrl = 'https://api.flipkart.net/sellers/v3/shipments/filter';
const maximumBytes = 2 * 1024 * 1024;
const preDispatch = [
  'APPROVED',
  'PACKING_IN_PROGRESS',
  'FORM_FAILED',
  'PACKED',
  'READY_TO_DISPATCH',
];
const postDispatchSearchStates = ['PICKUP_COMPLETE', 'SHIPPED', 'DELIVERED'];
const postDispatch = [...postDispatchSearchStates, 'COMPLETED'];
const saleStatuses = new Set([...preDispatch, ...postDispatch]);
const invoiceStatuses = new Set(['PACKED', 'READY_TO_DISPATCH', ...postDispatch]);
const excludedStatuses = new Set(['RETURN_REQUESTED', 'RETURNED', 'CANCELLED']);
const profileNames = {
  NON_FBF: new Set(['NON_FBF', 'Seller_Fulfilment']),
  FBF_LITE: new Set(['FBF_LITE', 'Smart_Fulfilment']),
  FBF: new Set(['FBF', 'Flipkart_Fulfilment']),
};
const serviceProfileAliases = new Set(Object.values(profileNames).flatMap((names) => [...names]));
type ServiceProfile = keyof typeof profileNames;

interface ShipmentScope {
  serviceProfile: ServiceProfile;
  shipmentTypes: string[];
}

interface SearchScope extends ShipmentScope {
  identities: Map<string, { identity: string; foreign: boolean; quantities: Map<string, number> }>;
  unclassified: Set<string>;
}

function shipmentLineKey(shipmentId: string, orderItemId: string): string {
  return JSON.stringify([shipmentId, orderItemId]);
}

const sellerStockScope: ShipmentScope = {
  serviceProfile: 'NON_FBF',
  shipmentTypes: ['NORMAL', 'SELF'],
};

// Smart and FBF describe the fulfilment profile, regardless of shipment type.
// Express here is an EXPRESS shipment, independent of the dispatch service tier.
const billingScopes: Record<BillingFulfilment, ShipmentScope> = {
  standard: { serviceProfile: 'NON_FBF', shipmentTypes: ['NORMAL'] },
  selfShip: { serviceProfile: 'NON_FBF', shipmentTypes: ['SELF'] },
  express: { serviceProfile: 'NON_FBF', shipmentTypes: ['EXPRESS'] },
  smart: { serviceProfile: 'FBF_LITE', shipmentTypes: ['NORMAL', 'SELF', 'EXPRESS'] },
  fbf: { serviceProfile: 'FBF', shipmentTypes: ['NORMAL', 'SELF', 'EXPRESS'] },
};

function fulfilmentFor(profile: unknown, shipmentType: unknown): BillingFulfilment | undefined {
  if (typeof profile !== 'string' || typeof shipmentType !== 'string') return undefined;
  return billingFulfilments.find((key) => {
    const scope = billingScopes[key];
    return (
      profileNames[scope.serviceProfile].has(profile) && scope.shipmentTypes.includes(shipmentType)
    );
  });
}

export class FlipkartBillingError extends Error {
  constructor(
    message?: string,
    readonly httpStatus?: number,
  ) {
    super(message);
  }
}
class ShipmentSearchLimit extends FlipkartBillingError {}

const maximumWindow = 31 * 86_400_000;

interface ShipmentFilter {
  type: 'preDispatch' | 'postDispatch' | 'cancelled';
  states: readonly string[];
  shipmentTypes: string[];
  serviceProfiles: [ServiceProfile];
  hold?: boolean;
  cancellationType?: 'buyerCancellation' | 'sellerCancellation' | 'marketplaceCancellation';
}

type HistoryFilter = Omit<ShipmentFilter, 'shipmentTypes' | 'serviceProfiles'>;

interface ShipmentPage {
  shipments: unknown[];
  hasMore: boolean;
  nextPageUrl: unknown;
  observedAt: string;
}

function verifyToken(token: string): void {
  if (typeof token !== 'string' || !/^[\x21-\x7e]{1,16384}$/u.test(token))
    throw new FlipkartBillingError('Verify the selected Flipkart account before reading orders.');
}

class InvalidShipmentEvidence extends FlipkartBillingError {}
class ConflictingShipment extends InvalidShipmentEvidence {}
function incomplete(conflicting = false): never {
  const Problem = conflicting ? ConflictingShipment : InvalidShipmentEvidence;
  throw new Problem(
    'Flipkart returned incomplete or inconsistent order evidence. Refresh the review.',
  );
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) incomplete();
  return value as Record<string, unknown>;
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || /\p{Cc}/u.test(value))
    incomplete();
  return value;
}

function nextPage(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 4096) incomplete();
  const url = new URL(value, searchUrl);
  if (
    url.origin !== 'https://api.flipkart.net' ||
    url.username ||
    url.password ||
    url.hash ||
    !/^\/sellers\/v3\/shipments\/filter\/?$/u.test(url.pathname) ||
    !url.searchParams.get('next_token')
  )
    incomplete();
  return url.href;
}

async function readJson(response: Response, limit = maximumBytes): Promise<unknown> {
  const contentLength = response.headers.get('content-length');
  if (
    !response.body ||
    (contentLength !== null && (!/^\d+$/u.test(contentLength) || Number(contentLength) > limit))
  ) {
    void response.body?.cancel().catch(() => {});
    incomplete();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => {});
        incomplete();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function orderQuantity(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) incomplete();
  return value;
}

const publicSearchErrorCodes = new Set([
  'INVALID_STATUS_REQUESTED',
  'INVALID_REQUEST_PAGE_SIZE',
  'INVALID_REQUEST_JSON',
  'INVALID_DATE_FORMAT',
]);

async function publicErrorCode(response: Response): Promise<string | undefined> {
  // Provider messages and unrecognized codes can contain customer data.
  try {
    const body = record(await readJson(response, 16_384));
    const errors = Array.isArray(body.errors) ? body.errors : [body.error, body];
    for (const raw of errors) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const error = record(raw);
      for (const key of ['code', 'errorCode', 'error_code', 'type', 'errorType', 'error']) {
        const code = error[key];
        if (typeof code === 'string' && publicSearchErrorCodes.has(code)) return code;
      }
    }
  } catch {
    // The HTTP status still identifies the failure.
  }
  return undefined;
}

// Search filters can leak identified rows from a different programme. Check the
// returned membership before fetching details and retain identities across pages
// and partitions so that an item claiming two different scopes still fails.
function scopedItems(
  shipment: Record<string, unknown>,
  scope: SearchScope,
  requestedTypes: string[],
): Record<string, unknown>[] {
  if (!Array.isArray(shipment.orderItems) || !shipment.orderItems.length) incomplete();
  const type = shipment.shipmentType == null ? undefined : identifier(shipment.shipmentType);
  if (type && !['NORMAL', 'SELF', 'EXPRESS'].includes(type)) incomplete();
  return shipment.orderItems.map(record).filter((item) => {
    const profile = item.serviceProfile == null ? undefined : identifier(item.serviceProfile);
    if (profile && !serviceProfileAliases.has(profile)) incomplete();
    const foreign =
      (type && !scope.shipmentTypes.includes(type)) ||
      (profile && !profileNames[scope.serviceProfile].has(profile));
    const membership = fulfilmentFor(profile, type);
    const id = identifier(item.orderItemId);
    const previous = scope.identities.get(id);
    if (!membership) {
      if (foreign || previous?.foreign || (type && !requestedTypes.includes(type)))
        incomplete(true);
      scope.unclassified.add(id);
      return true;
    }
    // A row retained with unknown membership cannot also be confirmed outside this programme.
    if (foreign && scope.unclassified.has(id)) incomplete(true);
    const identity = JSON.stringify([
      membership,
      type,
      identifier(item.orderId),
      identifier(item.listingId),
      identifier(item.sku),
      sellerTimestamp(item.orderDate),
    ]);
    if (previous && previous.identity !== identity) incomplete(true);
    const entry = previous ?? {
      identity,
      foreign: !!foreign,
      quantities: new Map<string, number>(),
    };
    const shipmentId = identifier(shipment.shipmentId);
    const quantity = orderQuantity(item.quantity);
    if (entry.quantities.has(shipmentId) && entry.quantities.get(shipmentId) !== quantity)
      incomplete(true);
    entry.quantities.set(shipmentId, quantity);
    scope.identities.set(id, entry);
    return !foreign;
  });
}

function sellerTimestamp(value: unknown): number {
  const time = identifier(value);
  // Flipkart assumes IST when a seller date-time omits an offset.
  const localTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/u.test(time);
  const date = Date.parse(localTime ? time + '+05:30' : time);
  if (!Number.isFinite(date)) incomplete();
  return date;
}

function returnObservation(row: Record<string, unknown>, created: number): ReturnObservation {
  if (
    (row.type !== 'customer_return' && row.type !== 'courier_return') ||
    (row.status !== 'created' && row.status !== 'completed' && row.status !== 'cancelled')
  )
    incomplete();
  const item: ReturnObservation = {
    returnId: identifier(row.returnId),
    orderId: identifier(row.orderId),
    orderItemId: identifier(row.orderItemId),
    type: row.type,
    status: row.status,
    quantity: orderQuantity(row.quantity),
    createdDate: new Date(created).toISOString(),
  };
  // Only carry shipment details. The reverse feed also contains private buyer data.
  for (const key of [
    'shipmentStatus',
    'trackingId',
    'shipmentId',
    'courierName',
    'sellerId',
  ] as const) {
    const value = row[key];
    if (value != null && value !== '') item[key] = identifier(value);
  }
  if (row.orderDate) item.orderDate = new Date(sellerTimestamp(row.orderDate)).toISOString();
  for (const key of ['updatedDate', 'expectedDate'] as const) {
    if (!row[key]) continue;
    try {
      item[key] = new Date(sellerTimestamp(row[key])).toISOString();
    } catch {
      // Optional dates must not block the return history.
    }
  }
  for (const key of ['reason', 'subReason'] as const) {
    const value = row[key];
    if (typeof value === 'string' && /^[\w -]{1,120}$/u.test(value) && value.trim())
      item[key] = value.trim();
  }
  return item;
}

// A split shipment can repeat the order item's price. Keep it once if every line agrees.
function sellingPricePaise(items: Record<string, unknown>[]): number | undefined {
  let price: number | undefined;
  for (const { priceComponents } of items) {
    if (
      !priceComponents ||
      typeof priceComponents !== 'object' ||
      !('sellingPrice' in priceComponents) ||
      typeof priceComponents.sellingPrice !== 'number'
    )
      return undefined;
    const paise = rupeesToPaise(String(priceComponents.sellingPrice));
    if (paise === undefined || (price !== undefined && price !== paise)) return undefined;
    price = paise;
  }
  return price;
}

// Never use an order sibling or a disputed identity to enrich a return.
function addReturnDetails(
  returns: ReturnObservation[],
  lines: { item: Record<string, unknown>; shipmentSellerId: unknown }[],
  sellers: Set<unknown>,
) {
  const items = lines.map((line) => line.item);
  const matching = returns.filter((row) => items.every((item) => item.orderId === row.orderId));
  if (!matching.length) return;
  for (const { item, shipmentSellerId } of lines) {
    if (shipmentSellerId != null) sellers.add(shipmentSellerId);
    if (item.sellerId != null) sellers.add(item.sellerId);
  }
  const skus = new Set(items.map((item) => item.sku).filter((sku) => sku != null));
  const flags = new Set(
    items.flatMap((item) => [item.is_replacement, item.isReplacement]).filter((v) => v != null),
  );
  if (sellers.size > 1 || skus.size > 1 || flags.size > 1) return;
  const [sku] = skus;
  const [replacement] = flags;
  const price = sellingPricePaise(items);
  const [first] = items;
  const fsn = first.fsn;
  // A saved SKU can outlive a failed lookup. Only link a pair verified together.
  const verifiedProduct =
    validFsn(fsn) && items.every((item) => item.fsn === fsn && item.sku === sku);
  const ids = first.packageIds;
  // A split can repeat the item and its package IDs. Never sum across shipments.
  const originalCount =
    items.length === 1 &&
    Array.isArray(ids) &&
    ids.length &&
    ids.every(
      (id) =>
        (typeof id === 'string' && id.trim() === id && id.length > 0) ||
        (Number.isSafeInteger(id) && id >= 0),
    ) &&
    new Set(ids.map(String)).size === ids.length
      ? ids.length
      : undefined;
  for (const row of matching) {
    if (originalCount) {
      row.originalPackageCount = originalCount;
      if (
        typeof first.quantity === 'number' &&
        Number.isSafeInteger(first.quantity) &&
        first.quantity > 0
      )
        row.originalQuantity = first.quantity;
    }
    if (typeof sku === 'string' && sku.trim()) {
      row.sku = identifier(sku);
      if (verifiedProduct) row.fsn = fsn;
    }
    if (typeof replacement === 'boolean') row.replacement = replacement;
    if (price !== undefined) row.sellingPricePaise = price;
  }
}

// An optional processing time is display evidence only. It never changes eligibility.
function processingTime(shipment: Record<string, unknown>) {
  const value = shipment.dispatchAfterDate;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/u.test(value)) return {};
  try {
    return { dispatchAfterDate: new Date(sellerTimestamp(value)).toISOString() };
  } catch {
    return {};
  }
}

function hasReturnAddOn(item: Record<string, unknown>): boolean | undefined {
  if (item.add_ons == null) return false;
  if (!Array.isArray(item.add_ons)) return undefined;
  const flags = item.add_ons.map((addOn: unknown) => record(addOn).is_rto);
  if (flags.includes(true)) return true;
  return flags.every((flag) => flag == null || flag === false) ? false : undefined;
}

/** An omitted search flag is compatible with exact shipment details that explicitly say false. */
function allowsMissingCourierReturn(
  shipment: Record<string, unknown>,
  item: Record<string, unknown>,
  filter: ShipmentFilter,
): boolean {
  return (
    item.courierReturn == null &&
    typeof item.status === 'string' &&
    ((filter.type === 'preDispatch' && filter.states.includes(item.status)) ||
      (filter.type === 'postDispatch' && postDispatch.includes(item.status))) &&
    typeof shipment.shipmentType === 'string' &&
    filter.shipmentTypes.includes(shipment.shipmentType) &&
    typeof item.serviceProfile === 'string' &&
    profileNames[filter.serviceProfiles[0]].has(item.serviceProfile) &&
    shipment.hold === false &&
    (item.is_replacement ?? item.isReplacement) === false &&
    (item.isReplacement == null || item.isReplacement === false) &&
    item.cancellationDate == null &&
    hasReturnAddOn(item) === false
  );
}

/** Details may omit optional search fields. Never take a location from contradictory evidence. */
function verifyLocationDetailLine(
  item: Record<string, unknown>,
  detail: Record<string, unknown>,
  cancellationScopeConfirmed: boolean,
  missingCourierReturnAllowed: boolean,
  profiles: ReadonlySet<string>,
): boolean {
  const returnConflict =
    cancellationScopeConfirmed &&
    item.status === 'CANCELLED' &&
    (detail.status === 'RETURN_REQUESTED' || detail.status === 'RETURNED');
  if (
    returnConflict &&
    (['orderId', 'listingId', 'sku', 'quantity', 'orderDate'].some(
      (field) => detail[field] == null,
    ) ||
      !profiles.has(String(detail.serviceProfile)) ||
      !profiles.has(String(item.serviceProfile)) ||
      (detail.is_replacement ?? detail.isReplacement) !== false ||
      (item.is_replacement ?? item.isReplacement) !== false ||
      item.isReplacement === true ||
      item.is_replacement === true ||
      sellerTimestamp(item.cancellationDate) < sellerTimestamp(item.orderDate))
  )
    incomplete();
  if (!returnConflict && detail.status != null && detail.status !== item.status) incomplete();
  for (const field of ['orderId', 'listingId', 'sku', 'quantity']) {
    if (detail[field] != null && detail[field] !== item[field]) incomplete();
  }
  if (
    detail.courierReturn != null &&
    detail.courierReturn !== item.courierReturn &&
    !(missingCourierReturnAllowed && detail.courierReturn === false)
  )
    incomplete();
  for (const field of ['orderDate', 'cancellationDate']) {
    if (detail[field] != null && sellerTimestamp(detail[field]) !== sellerTimestamp(item[field]))
      incomplete();
  }
  const replacement = item.is_replacement ?? item.isReplacement;
  for (const flag of [detail.is_replacement, detail.isReplacement]) {
    if (flag != null && flag !== replacement) incomplete();
  }
  if (
    detail.serviceProfile != null &&
    detail.serviceProfile !== item.serviceProfile &&
    !(profiles.has(String(detail.serviceProfile)) && profiles.has(String(item.serviceProfile)))
  )
    incomplete();
  const detailReturn = hasReturnAddOn(detail);
  if (
    detailReturn === undefined ||
    (detailReturn && !hasReturnAddOn(item)) ||
    (missingCourierReturnAllowed && detailReturn !== false)
  )
    incomplete();
  return returnConflict;
}

interface ShipmentEvidence {
  shipment: Record<string, unknown>;
  returnConflicts?: Set<string>;
  observedAt: string;
}

function collectShipment(
  { shipment, returnConflicts, observedAt }: ShipmentEvidence,
  earliest: number,
  latest: number,
  lines: Map<string, ShipmentLine>,
  excluded: Set<string>,
  filter: ShipmentFilter,
  mode: 'stock' | 'billingHistory' | 'billing',
): void {
  const includeExceptions = mode !== 'billing';
  const shipmentId = identifier(shipment.shipmentId);
  // Billing can display an identified order even when its exact shipment details
  // have no pickup. A stock read still requires the location for this order.
  const locationId =
    mode === 'billingHistory' && shipment.locationId == null ? '' : identifier(shipment.locationId);
  if (!Array.isArray(shipment.orderItems) || !shipment.orderItems.length) incomplete();
  if (
    includeExceptions &&
    filter.hold !== undefined &&
    typeof shipment.hold === 'boolean' &&
    shipment.hold !== filter.hold
  )
    incomplete();
  for (const raw of shipment.orderItems) {
    const item = record(raw);
    const id = identifier(item.orderItemId);
    const status = item.status == null ? '' : identifier(item.status);
    const replacement = item.is_replacement ?? item.isReplacement;
    const returnAddOn = hasReturnAddOn(item);
    const returnObserved =
      status === 'RETURN_REQUESTED' ||
      status === 'RETURNED' ||
      item.courierReturn === true ||
      returnAddOn === true;
    const returnEvidence = returnObserved || returnConflicts?.has(id);
    const exceptional =
      shipment.hold === true ||
      excludedStatuses.has(status) ||
      item.cancellationDate ||
      item.is_replacement === true ||
      item.isReplacement === true ||
      item.courierReturn === true ||
      returnAddOn;
    if (!includeExceptions && exceptional) {
      excluded.add(id);
      continue;
    }
    const missingBeforeDispatch =
      filter.type === 'preDispatch' && allowsMissingCourierReturn(shipment, item, filter);
    const preDispatchWithoutCourierReturn =
      missingBeforeDispatch &&
      filter.serviceProfiles[0] === 'NON_FBF' &&
      (shipment.shipmentType === 'NORMAL' || shipment.shipmentType === 'SELF');
    const knownScope =
      typeof item.serviceProfile === 'string' &&
      !!item.serviceProfile &&
      typeof shipment.shipmentType === 'string' &&
      !!shipment.shipmentType;
    const verifiedShipment =
      knownScope &&
      !!locationId &&
      shipment.hold === false &&
      replacement === false &&
      (item.isReplacement == null || item.isReplacement === false) &&
      (item.is_replacement == null || item.is_replacement === false);
    let eligibilityUnverified =
      !verifiedShipment ||
      returnAddOn === undefined ||
      (item.courierReturn !== false && !preDispatchWithoutCourierReturn) ||
      !saleStatuses.has(status);
    if (excluded.has(id)) continue;
    const date = sellerTimestamp(item.orderDate);
    if (date < earliest || date > latest) continue;
    const quantity = orderQuantity(item.quantity);
    const afterPickup =
      verifiedShipment && item.cancellationDate == null && filter.type === 'postDispatch';
    const postDispatchWithoutCourierReturn =
      afterPickup &&
      postDispatch.includes(status) &&
      item.courierReturn == null &&
      returnAddOn === false &&
      !returnEvidence;
    const verifiedReturn =
      returnObserved &&
      afterPickup &&
      returnAddOn !== undefined &&
      (item.courierReturn == null || typeof item.courierReturn === 'boolean') &&
      (status === 'RETURNED' || status === 'RETURN_REQUESTED' || postDispatch.includes(status));
    let disposition: FlipkartBillingOrder['stockDisposition'];
    if (includeExceptions) {
      // Cancellation in the forward fulfilment flow precedes shipping. In-transit
      // cancellations use the returns flow.
      if (
        verifiedShipment &&
        filter.type === 'cancelled' &&
        status === 'CANCELLED' &&
        item.cancellationDate &&
        sellerTimestamp(item.cancellationDate) >= date &&
        item.courierReturn === false &&
        returnAddOn === false &&
        !returnEvidence
      )
        disposition = 'cancelled';
      else if (exceptional || eligibilityUnverified) disposition = 'uncertain';
      eligibilityUnverified = disposition === 'uncertain';
    }
    const dispatchObserved = Boolean(postDispatch.includes(status) || returnEvidence);
    const order: FlipkartBillingOrder = {
      orderItemId: id,
      orderId: identifier(item.orderId),
      invoiceNumber: null,
      listingId: identifier(item.listingId),
      sku: identifier(item.sku),
      locationId,
      quantity,
      orderDate: new Date(date).toISOString(),
      ...processingTime(shipment),
      ...(status && { marketplaceStatus: status, statusVerifiedAt: observedAt }),
      ...(typeof shipment.hold === 'boolean' && { marketplaceHold: shipment.hold }),
      ...(preDispatchWithoutCourierReturn && { preDispatchWithoutCourierReturn: true }),
      ...(missingBeforeDispatch &&
        !preDispatchWithoutCourierReturn &&
        verifiedShipment && { billingPreDispatchWithoutCourierReturn: true }),
      ...(postDispatchWithoutCourierReturn && { postDispatchWithoutCourierReturn: true }),
      ...(includeExceptions && { stockShipmentId: shipmentId }),
      ...(includeExceptions &&
        (item.is_replacement === true || item.isReplacement === true) && {
          stockReplacement: true,
        }),
      ...(includeExceptions && returnConflicts?.has(id) && { stockReturnConflict: true }),
      ...(eligibilityUnverified && { eligibilityUnverified: true }),
      ...(disposition && { stockDisposition: disposition }),
      ...(includeExceptions && dispatchObserved && { stockDispatchObserved: true }),
      ...(includeExceptions && returnObserved && { stockReturnObserved: true }),
      ...(includeExceptions && verifiedReturn && { stockReturnVerified: true }),
      ...(includeExceptions &&
        returnEvidence &&
        !verifiedReturn && { stockReconciliationRequired: true }),
    };
    rememberLine(
      lines,
      {
        order,
        shipmentId,
        fulfilment: fulfilmentFor(item.serviceProfile, shipment.shipmentType),
        shipmentType: typeof shipment.shipmentType === 'string' ? shipment.shipmentType : undefined,
        invoiceEligible: verifiedReturn || invoiceStatuses.has(status),
        dispatchObserved,
      },
      includeExceptions,
    );
  }
}

function rememberLine(
  lines: Map<string, ShipmentLine>,
  line: ShipmentLine,
  includeExceptions: boolean,
  previous = lines.get(shipmentLineKey(line.shipmentId, line.order.orderItemId)),
): void {
  // A paired search can echo the same shipment. Apply lifecycle checks in
  // observation order even when the SELF page arrived before NORMAL.
  if (
    previous?.order.statusVerifiedAt &&
    line.order.statusVerifiedAt &&
    previous.order.statusVerifiedAt > line.order.statusVerifiedAt
  )
    [line, previous] = [previous, line];
  const { order, shipmentId } = line;
  if (
    previous &&
    (previous.shipmentId !== shipmentId ||
      previous.order.orderId !== order.orderId ||
      previous.order.listingId !== order.listingId ||
      previous.order.sku !== order.sku ||
      previous.order.quantity !== order.quantity ||
      previous.order.locationId !== order.locationId ||
      previous.order.orderDate !== order.orderDate)
  )
    incomplete(true);
  if (
    preDispatch.includes(order.marketplaceStatus ?? '') &&
    (previous?.dispatchObserved || previous?.order.stockDisposition === 'cancelled')
  ) {
    order.eligibilityUnverified = true;
    if (includeExceptions) {
      order.stockDisposition = 'uncertain';
      order.stockReconciliationRequired = true;
    }
  }
  if (previous?.dispatchObserved) line.dispatchObserved = true;
  // A sale can be cancelled during this scan while still awaiting pickup.
  const previousOmission =
    previous?.order.billingPreDispatchWithoutCourierReturn ||
    previous?.order.postDispatchWithoutCourierReturn;
  const confirmedAfterOmission =
    includeExceptions &&
    previousOmission &&
    !order.eligibilityUnverified &&
    !order.stockDisposition;
  const cancelledBeforePickup =
    order.stockDisposition === 'cancelled' &&
    !previous?.dispatchObserved &&
    (!previous?.order.eligibilityUnverified || previousOmission);
  if (
    includeExceptions &&
    previous &&
    previous.order.stockDisposition !== order.stockDisposition &&
    !cancelledBeforePickup &&
    !confirmedAfterOmission
  ) {
    order.stockDisposition = 'uncertain';
    order.eligibilityUnverified = true;
  }
  if (previous?.order.eligibilityUnverified && !confirmedAfterOmission && !cancelledBeforePickup)
    order.eligibilityUnverified = true;
  if (previous?.order.stockDispatchObserved) order.stockDispatchObserved = true;
  if (previous?.order.stockReconciliationRequired) order.stockReconciliationRequired = true;
  if (previous?.order.stockReturnConflict) order.stockReturnConflict = true;
  if (previous?.order.stockReplacement) order.stockReplacement = true;
  if (includeExceptions && previous) {
    if (
      (previous.order.stockDisposition === 'cancelled' && line.dispatchObserved) ||
      (order.marketplaceStatus === 'CANCELLED' && previous.dispatchObserved)
    )
      order.stockReconciliationRequired = true;
    if (
      previous.order.stockReturnVerified !== order.stockReturnVerified &&
      (previous.order.stockReturnVerified || order.stockReturnVerified)
    )
      order.stockReconciliationRequired = true;
    if (previous.order.stockReturnObserved) order.stockReturnObserved = true;
    if (order.stockReconciliationRequired) delete order.stockReturnVerified;
  }
  if (
    order.stockReconciliationRequired ||
    order.stockReturnObserved ||
    (previous?.order.eligibilityUnverified && !previousOmission)
  ) {
    delete order.postDispatchWithoutCourierReturn;
    delete order.billingPreDispatchWithoutCourierReturn;
  }
  if (!order.marketplaceStatus && previous?.order.marketplaceStatus) {
    order.marketplaceStatus = previous.order.marketplaceStatus;
    order.statusVerifiedAt = previous.order.statusVerifiedAt;
    order.dispatchAfterDate = previous.order.dispatchAfterDate;
  }
  line.invoiceEligible =
    (order.stockReturnVerified ||
      (includeExceptions &&
        (order.postDispatchWithoutCourierReturn || order.billingPreDispatchWithoutCourierReturn)) ||
      (!order.stockDisposition && !order.eligibilityUnverified)) &&
    (line.invoiceEligible || previous?.invoiceEligible === true);
  lines.set(shipmentLineKey(shipmentId, order.orderItemId), line);
}

export class FlipkartBillingClient {
  constructor(private readonly options: { request?: typeof fetch; now?: () => number } = {}) {}

  private sharedReads?: {
    token: string;
    bytes: number;
    responses: Map<string, { data: unknown; observedAt: string }>;
  };

  /** Only the order check that owns this reader may reuse identical seller responses. */
  forOrderCheck(token: string): FlipkartBillingClient {
    const reader = new FlipkartBillingClient(this.options);
    reader.sharedReads = { token, bytes: 0, responses: new Map() };
    return reader;
  }

  private async observedRequest(
    token: string,
    url: string,
    key?: string,
    body?: unknown,
    invoice = false,
  ) {
    const cache = this.sharedReads?.token === token ? this.sharedReads : undefined;
    const previous = key && cache?.responses.get(key);
    if (previous) return previous;
    const data = await this.request(token, url, body, invoice);
    const observation = {
      data,
      observedAt: new Date((this.options.now ?? Date.now)()).toISOString(),
    };
    const limit = 16 * 1024 * 1024;
    if (key && cache && cache.responses.size < 2048 && cache.bytes < limit) {
      const size = Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(data));
      if (cache.bytes + size <= limit) {
        cache.bytes += size;
        cache.responses.set(key, observation);
      }
    }
    return observation;
  }

  private async verifySplitQuantity(token: string, parts: SplitIdentity[]): Promise<number> {
    const item = parts[0];
    if (
      item.orderItemId.includes(',') ||
      !item.listingId ||
      !item.locationId ||
      !item.fulfilment ||
      !item.shipmentType ||
      parts.some(
        (part) =>
          part.orderId !== item.orderId ||
          part.listingId !== item.listingId ||
          part.sku !== item.sku ||
          part.orderDate !== item.orderDate ||
          part.locationId !== item.locationId ||
          part.fulfilment !== item.fulfilment ||
          part.shipmentType !== item.shipmentType,
      )
    )
      incomplete();
    const url = new URL('https://api.flipkart.net/sellers/v2/orders/');
    url.searchParams.set('orderItemIds', item.orderItemId);
    const response = record((await this.observedRequest(token, url.href, url.href)).data);
    if (!Array.isArray(response.orderItems) || response.orderItems.length !== 1) incomplete();
    const actual = record(response.orderItems[0]);
    const total = orderQuantity(actual.quantity);
    if (
      actual.orderItemId !== item.orderItemId ||
      actual.orderId !== item.orderId ||
      actual.sku !== item.sku ||
      (actual.listingId != null && actual.listingId !== item.listingId) ||
      (actual.serviceProfile != null &&
        (typeof actual.serviceProfile !== 'string' ||
          !profileNames[billingScopes[item.fulfilment].serviceProfile].has(
            actual.serviceProfile,
          ))) ||
      parts.reduce((sum, part) => sum + part.quantity, 0) !== total
    )
      incomplete();
    return total;
  }

  private async finishOrders(
    token: string,
    lines: Map<string, ShipmentLine>,
  ): Promise<FlipkartBillingOrder[]> {
    const groups = byOrderItem(lines.values(), (line) => line.order.orderItemId);
    const orders: FlipkartBillingOrder[] = [];
    for (const group of groups.values()) {
      if (group.length === 1) {
        orders.push(group[0].order);
        continue;
      }
      const parts = group.map(({ order, fulfilment, shipmentType }) => ({
        ...order,
        fulfilment,
        shipmentType,
      }));
      const quantity = await this.verifySplitQuantity(token, parts);
      orders.push(combineShipments(group, quantity));
    }
    return orders;
  }

  async readReturnHistory(
    token: string,
    from: string,
    to: string,
    expectedSellerId?: string | null,
  ): Promise<ReturnObservation[]> {
    verifyToken(token);
    const start = Date.parse(from);
    const end = Date.parse(to);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end)
      throw new FlipkartBillingError('Choose a valid Flipkart return date range.');

    const groups = await readReturns((url) => this.request(token, url), from, to);
    let results: ReturnObservation[] = [];
    let sellerId: string | undefined;
    for (const group of groups.values()) {
      for (const row of group) {
        const created = sellerTimestamp(row.createdDate);
        if (created < start || created > end) continue;
        const item = returnObservation(row, created);
        if (item.sellerId) {
          if (sellerId && sellerId !== item.sellerId) incomplete(true);
          sellerId = item.sellerId;
        }
        results.push(item);
      }
    }
    // Leave a mismatched reverse feed intact for the register's seller conflict check.
    if (!expectedSellerId || !sellerId || expectedSellerId === sellerId)
      results = await this.readReturnDetails(token, results, expectedSellerId ?? sellerId);
    return results.sort(
      (a, b) => b.createdDate.localeCompare(a.createdDate) || a.returnId.localeCompare(b.returnId),
    );
  }

  private async readReturnDetails(token: string, returns: ReturnObservation[], sellerId?: string) {
    // Without an identified seller, a later batch can dispute earlier shipment details.
    const shipmentSellers = new Set<unknown>();
    const details = sellerId ? returns : returns.map((row) => ({ ...row }));
    const groups = byOrderItem(details, (row) => row.orderItemId);
    const ids = [...groups.keys()].filter((id) => /^[A-Za-z0-9_-]{1,128}$/u.test(id));
    for (let i = 0; i < ids.length; i += 25) {
      const batch = ids.slice(i, i + 25);
      const url = new URL('https://api.flipkart.net/sellers/v3/shipments');
      url.searchParams.set('orderItemIds', batch.join(','));
      try {
        const result = record(await this.request(token, url.href));
        if (
          !Array.isArray(result.shipments) ||
          result.shipments.length > 100 ||
          result.hasMore ||
          result.nextPageUrl
        )
          continue;
        const lines = result.shipments.flatMap((value) => {
          const { orderItems, sellerId: shipmentSellerId } = record(value);
          if (!Array.isArray(orderItems)) incomplete();
          return orderItems.map((entry) => ({ item: record(entry), shipmentSellerId }));
        });
        const matches = byOrderItem(lines, ({ item }) => identifier(item.orderItemId));
        for (const id of batch) {
          const matching = matches.get(id);
          if (!matching) continue;
          const sellers = sellerId ? new Set([sellerId]) : shipmentSellers;
          addReturnDetails(groups.get(id)!, matching, sellers);
          if (shipmentSellers.size > 1) return returns;
        }
      } catch {
        // A failed forward lookup cannot invalidate the complete reverse feed.
      }
    }
    return details;
  }

  async readOpenReturns(token: string): Promise<OpenReturns> {
    verifyToken(token);
    const now = (this.options.now ?? Date.now)();
    const day = 86_400_000;
    const indiaOffset = 330 * 60_000;
    const start = (Math.floor((now + indiaOffset) / day) - 89) * day - indiaOffset;
    const checkedAt = new Date(now).toISOString();
    const items: OpenReturns['items'] = [];
    // Use the reverse shipment's creation date, independent of bill tracking.
    const returns = await readReturns(
      async (url) => (await this.observedRequest(token, url)).data,
      new Date(start).toISOString(),
      checkedAt,
    );
    for (const group of returns.values())
      for (const row of group) {
        if (row.status === 'completed' || row.status === 'cancelled') continue;
        if (
          row.status !== 'created' ||
          (row.type !== 'customer_return' && row.type !== 'courier_return')
        )
          incomplete();
        const created = sellerTimestamp(row.createdDate);
        if (created < start || created > now) continue;
        items.push({
          returnId: identifier(row.returnId),
          orderItemId: identifier(row.orderItemId),
          orderId: identifier(row.orderId),
          quantity: orderQuantity(row.quantity),
          type: row.type,
          createdDate: new Date(created).toISOString(),
          orderDate: new Date(sellerTimestamp(row.orderDate)).toISOString(),
          shipmentStatus: identifier(row.shipmentStatus),
        });
      }
    items.sort(
      (a, b) => b.createdDate.localeCompare(a.createdDate) || a.returnId.localeCompare(b.returnId),
    );
    return { checkedAt, items };
  }

  async readExactOrder(token: string, orderId: string): Promise<MarketplaceOrderLookup> {
    verifyToken(token);
    if (typeof orderId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(orderId))
      throw new FlipkartBillingError('Enter one Flipkart order ID.');
    const url = new URL('https://api.flipkart.net/sellers/v3/shipments');
    url.searchParams.set('orderIds', orderId);
    const result = record(await this.request(token, url.href));
    if (!Array.isArray(result.shipments) || result.shipments.length > 100) incomplete();
    const items: MarketplaceOrderLookup['items'] = [];
    const seen = new Map<string, string>();
    const identities: SplitIdentity[] = [];
    for (const raw of result.shipments) {
      const shipment = record(raw);
      const shipmentId = identifier(shipment.shipmentId);
      if (!Array.isArray(shipment.orderItems) || !shipment.orderItems.length) incomplete();
      for (const rawItem of shipment.orderItems) {
        const item = record(rawItem);
        if (identifier(item.orderId) !== orderId) incomplete();
        const orderItemId = identifier(item.orderItemId);
        const fulfilment = fulfilmentFor(item.serviceProfile, shipment.shipmentType);
        const entry = {
          orderItemId,
          shipmentId,
          ...(item.listingId != null && { listingId: identifier(item.listingId) }),
          sku: identifier(item.sku),
          orderDate: new Date(sellerTimestamp(item.orderDate)).toISOString(),
          quantity: orderQuantity(item.quantity),
          locationId: shipment.locationId == null ? null : identifier(shipment.locationId),
          marketplaceStatus: item.status == null ? null : identifier(item.status),
          ...processingTime(shipment),
          ...(typeof shipment.hold === 'boolean' && { marketplaceHold: shipment.hold }),
          ...(fulfilment && { fulfilment }),
        };
        const identity = {
          ...entry,
          orderId,
          shipmentType:
            shipment.shipmentType == null ? undefined : identifier(shipment.shipmentType),
        };
        const key = shipmentLineKey(shipmentId, orderItemId);
        const serialized = JSON.stringify(identity);
        if (seen.has(key)) {
          if (seen.get(key) !== serialized) incomplete();
          continue;
        }
        if (seen.size >= 1000) incomplete();
        seen.set(key, serialized);
        items.push(entry);
        identities.push(identity);
      }
    }
    for (const group of byOrderItem(identities, (identity) => identity.orderItemId).values()) {
      if (group.length > 1) await this.verifySplitQuantity(token, group);
    }
    return { orderId, checkedAt: new Date((this.options.now ?? Date.now)()).toISOString(), items };
  }

  async readHandoverCount(token: string, locationId: string): Promise<number> {
    verifyToken(token);
    const url = new URL('https://api.flipkart.net/sellers/v3/shipments/handover/counts');
    url.searchParams.set('locationId', identifier(locationId));
    const groups = await this.request(token, url.href);
    if (!Array.isArray(groups) || groups.length > 1000) incomplete();
    let total = 0;
    const seen = new Set<string>();
    for (const raw of groups) {
      const group = record(raw);
      const vendor = identifier(group.vendorGroupCode);
      if (group.locationId != null && group.locationId !== locationId) incomplete();
      const pickup = group.pickUpDate == null ? null : record(group.pickUpDate);
      const from = pickup == null ? null : sellerTimestamp(pickup.from);
      const to = pickup == null ? null : sellerTimestamp(pickup.to);
      if (
        (from !== null && to !== null && from > to) ||
        (group.isMps != null && typeof group.isMps !== 'boolean')
      )
        incomplete();
      const key = JSON.stringify([vendor, from, to, group.isMps ?? null]);
      if (seen.has(key)) incomplete();
      seen.add(key);
      if (
        typeof group.count !== 'number' ||
        !Number.isInteger(group.count) ||
        group.count < 0 ||
        group.count > 2_147_483_647
      )
        incomplete();
      total += group.count;
    }
    return total;
  }

  async readOrders(
    token: string,
    from: string,
    to: string,
    includeInvoices = false,
    includeBillingHistory = false,
  ): Promise<FlipkartBillingOrder[]> {
    verifyToken(token);
    const earliest = Date.parse(from);
    const latest = Date.parse(to);
    if (
      !Number.isFinite(earliest) ||
      !Number.isFinite(latest) ||
      earliest > latest ||
      latest - earliest > maximumWindow
    )
      throw new FlipkartBillingError('Choose a Flipkart order review period of up to 31 days.');
    if (includeBillingHistory)
      return this.readHistory(token, from, to, sellerStockScope, includeInvoices, 'billingHistory');
    const lines = new Map<string, ShipmentLine>();
    const excluded = new Set<string>();
    const scope: SearchScope = {
      ...sellerStockScope,
      identities: new Map(),
      unclassified: new Set(),
    };
    for (const [type, states] of [
      ['preDispatch', preDispatch],
      ...postDispatchSearchStates.map((state) => ['postDispatch', [state]] as const),
    ] as const) {
      for (const shipmentType of ['NORMAL', 'SELF']) {
        const filter: ShipmentFilter = {
          type,
          states,
          shipmentTypes: [shipmentType],
          serviceProfiles: ['NON_FBF'],
        };
        for await (const evidence of this.search(token, filter, earliest, latest, scope))
          collectShipment(evidence, earliest, latest, lines, excluded, filter, 'billing');
      }
    }
    // The forward-only preview excludes the whole item if any of its parts was exceptional.
    for (const [key, line] of lines) if (excluded.has(line.order.orderItemId)) lines.delete(key);
    if (includeInvoices) await this.addInvoiceNumbers(token, lines);
    return this.finishOrders(token, lines);
  }

  async readStockOrders(
    token: string,
    from: string,
    to: string,
    includeInvoices = false,
    optionalInvoices = false,
    follow?: FlipkartBillingOrder[],
    onIncomplete?: () => void,
  ): Promise<FlipkartBillingOrder[]> {
    return this.readHistory(
      token,
      from,
      to,
      sellerStockScope,
      includeInvoices,
      'stock',
      optionalInvoices,
      follow,
      onIncomplete,
    );
  }

  /** Supplement a completed seller stock search without weakening its evidence on lookup failure. */
  async reconcileStockOrders(
    token: string,
    orders: FlipkartBillingOrder[],
    previous: FlipkartBillingOrder[],
    includeInvoices = false,
    coverage?: { from: string; to: string },
    onIncomplete?: () => void,
  ): Promise<FlipkartBillingOrder[]> {
    verifyToken(token);
    const reconciled = await reconcileStockEvidence(
      orders,
      previous,
      this.options.now ?? Date.now,
      async (url) => (await this.observedRequest(token, url)).data,
      (ids) => this.exactStockLines(token, ids),
      coverage,
      onIncomplete,
    );
    if (!includeInvoices || reconciled === orders) return reconciled;
    const unchanged = new Set(orders);
    const invoices = new Map<string, ShipmentLine>();
    for (const order of reconciled) {
      const shipmentId = order.stockShipmentId;
      if (
        unchanged.has(order) ||
        !shipmentId ||
        order.invoiceNumber ||
        order.marketplaceHold ||
        (order.stockReplacement &&
          !order.stockReplacementVerified &&
          !order.stockConfirmedReturn) ||
        !(order.stockConfirmedReturn || invoiceStatuses.has(order.marketplaceStatus ?? ''))
      )
        continue;
      invoices.set(shipmentLineKey(shipmentId, order.orderItemId), {
        order,
        shipmentId,
        invoiceEligible: true,
        dispatchObserved: !!order.stockDispatchObserved,
      });
    }
    await this.addInvoiceNumbers(token, invoices, true);
    return reconciled;
  }

  private async exactStockLines(token: string, ids: string[]): Promise<ExactStockLine[]> {
    const url = new URL('https://api.flipkart.net/sellers/v3/shipments');
    url.searchParams.set('orderIds', ids.join(','));
    const { data, observedAt } = await this.observedRequest(token, url.href, url.href);
    const result = record(data);
    if (
      !Array.isArray(result.shipments) ||
      result.shipments.length > 100 ||
      result.hasMore ||
      result.nextPageUrl
    )
      incomplete();
    const lines: ExactStockLine[] = [];
    for (const value of result.shipments) {
      const shipment = record(value);
      if (!Array.isArray(shipment.orderItems) || !shipment.orderItems.length) incomplete();
      for (const raw of shipment.orderItems) {
        const item = record(raw);
        const orderId = identifier(item.orderId);
        if (!ids.includes(orderId) || lines.length >= 1000) incomplete();
        const replacement = item.is_replacement ?? item.isReplacement;
        const rto = hasReturnAddOn(item);
        if (
          !sellerStockScope.shipmentTypes.includes(identifier(shipment.shipmentType)) ||
          !profileNames.NON_FBF.has(identifier(item.serviceProfile)) ||
          typeof shipment.hold !== 'boolean' ||
          typeof replacement !== 'boolean' ||
          (item.isReplacement != null && item.isReplacement !== replacement) ||
          (item.courierReturn != null && typeof item.courierReturn !== 'boolean') ||
          rto === undefined
        )
          incomplete();
        const date = sellerTimestamp(item.orderDate);
        const status = identifier(item.status);
        if (
          item.cancellationDate != null &&
          (status !== 'CANCELLED' || sellerTimestamp(item.cancellationDate) < date)
        )
          incomplete();
        lines.push({
          order: {
            orderId,
            orderItemId: identifier(item.orderItemId),
            orderDate: new Date(date).toISOString(),
            stockShipmentId: identifier(shipment.shipmentId),
            stockFulfilment: shipment.shipmentType === 'SELF' ? 'selfShip' : 'standard',
            locationId: identifier(shipment.locationId),
            listingId: identifier(item.listingId),
            sku: identifier(item.sku),
            quantity: orderQuantity(item.quantity),
            invoiceNumber: null,
            marketplaceStatus: status,
            marketplaceHold: shipment.hold,
            ...processingTime(shipment),
            statusVerifiedAt: observedAt,
            ...(replacement && { stockReplacement: true }),
          },
          courierReturn: rto || item.courierReturn === true,
          omitted: !rto && item.courierReturn == null,
          beforePickup: preDispatch.includes(status),
          dispatched: postDispatch.includes(status),
        });
      }
    }
    return lines;
  }

  async readFulfilmentOrders(
    token: string,
    from: string,
    to: string,
    fulfilment: BillingFulfilment,
    includeInvoices = false,
    follow?: FlipkartBillingOrder[],
    onIncomplete?: () => void,
  ): Promise<FlipkartBillingOrder[]> {
    return this.readHistory(
      token,
      from,
      to,
      billingScopes[fulfilment],
      includeInvoices,
      'billingHistory',
      true,
      follow,
      onIncomplete,
    );
  }

  private async readHistory(
    token: string,
    from: string,
    to: string,
    scope: ShipmentScope,
    includeInvoices: boolean,
    mode: 'stock' | 'billingHistory',
    optionalInvoices = mode === 'billingHistory',
    follow?: FlipkartBillingOrder[],
    onIncomplete?: () => void,
  ): Promise<FlipkartBillingOrder[]> {
    verifyToken(token);
    const earliest = Date.parse(from);
    const latest = Date.parse(to);
    if (!Number.isFinite(earliest) || !Number.isFinite(latest) || earliest > latest)
      throw new FlipkartBillingError('Choose a valid Flipkart order history period.');
    const lines = new Map<string, ShipmentLine>();
    const searchScope: SearchScope = { ...scope, identities: new Map(), unclassified: new Set() };
    const filters: HistoryFilter[] = [
      { type: 'preDispatch', states: preDispatch, hold: true },
      { type: 'preDispatch', states: preDispatch, hold: false },
      ...postDispatchSearchStates.map((state) => ({
        type: 'postDispatch' as const,
        states: [state],
      })),
    ];
    for (const cancellationType of [
      'buyerCancellation',
      'sellerCancellation',
      'marketplaceCancellation',
    ] as const)
      filters.push({ type: 'cancelled', states: ['CANCELLED'], cancellationType });

    // Adjacent windows overlap at the exact cutoff. Exact order-item IDs remove duplicates.
    let start = earliest;
    for (;;) {
      const end = Math.min(latest, start + maximumWindow);
      const searches = this.historySearches(token, scope, filters, mode, start, end);
      for await (const { filter, firstPage } of searches)
        await this.readHistoryWindow(
          token,
          filter,
          start,
          end,
          lines,
          mode,
          searchScope,
          firstPage,
        );
      if (end === latest) break;
      start = end;
    }
    if (follow)
      await this.readOutstanding(token, from, to, searchScope, lines, mode, follow, onIncomplete);
    if (includeInvoices) await this.addInvoiceNumbers(token, lines, optionalInvoices);
    const orders = await this.finishOrders(token, lines);
    for (const order of orders) {
      if (Date.parse(order.orderDate) < earliest) order.outstandingFrom = from;
    }
    return orders;
  }

  /** Forward work is independent of the date on the buyer's original sale.
   * Keep the dated history intact. Never use an undated completed-order search. */
  private async readOutstanding(
    token: string,
    from: string,
    to: string,
    scope: SearchScope,
    lines: Map<string, ShipmentLine>,
    mode: 'stock' | 'billingHistory',
    follow: FlipkartBillingOrder[],
    onIncomplete?: () => void,
  ) {
    const cutoff = Date.parse(to);
    const pending = new Map<string, ShipmentLine>();
    const excluded = new Set<string>();
    const active = (status: unknown) =>
      typeof status === 'string' &&
      (preDispatch.includes(status) || status === 'PICKUP_COMPLETE' || status === 'SHIPPED');
    const filters: HistoryFilter[] = [
      { type: 'preDispatch', states: preDispatch, hold: false },
      { type: 'preDispatch', states: preDispatch, hold: true },
      { type: 'postDispatch', states: ['PICKUP_COMPLETE'] },
      { type: 'postDispatch', states: ['SHIPPED'] },
    ];
    // Keep the dated reads and other queues if an extra search is unavailable.
    // Identity conflicts still invalidate a scan.
    const searches = this.historySearches(
      token,
      scope,
      filters,
      mode,
      undefined,
      cutoff,
      onIncomplete,
    );
    for await (const { filter, firstPage } of searches) {
      try {
        const shipments = this.search(token, filter, undefined, cutoff, scope, firstPage);
        for await (const evidence of shipments) {
          collectShipment(evidence, -Infinity, cutoff, pending, excluded, filter, mode);
        }
      } catch (error) {
        if (!(error instanceof FlipkartBillingError) || error instanceof ConflictingShipment)
          throw error;
        onIncomplete?.();
      }
    }

    const retained = new Set(follow.map((o) => o.orderItemId));
    const start = Date.parse(from);
    const targets = new Set(follow.map((o) => o.orderId));
    for (const line of pending.values()) {
      if (!active(line.order.marketplaceStatus)) continue;
      retained.add(line.order.orderItemId);
      if (Date.parse(line.order.orderDate) < start) targets.add(line.order.orderId);
    }
    for (const line of pending.values()) {
      if (retained.has(line.order.orderItemId)) rememberLine(lines, line, true);
    }

    // A replacement can be absent even from an undated shipment search.
    // Both customer and courier returns can lead to another forward shipment.
    // They supply identities, never quantities or release evidence.
    let returnedItems = new Map<string, Set<string>>();
    if (
      scope.serviceProfile === 'NON_FBF' &&
      scope.shipmentTypes.some((t) => t === 'NORMAL' || t === 'SELF')
    ) {
      returnedItems = await returnOrderItems(
        async (url) => (await this.observedRequest(token, url, url)).data,
        from,
        to,
        onIncomplete,
      );
      for (const id of returnedItems.keys()) targets.add(id);
    }
    const ids = [...targets].filter((id) => /^[A-Za-z0-9_-]{1,128}$/u.test(id));
    if (ids.length !== targets.size) onIncomplete?.();
    for (let i = 0; i < ids.length; i += 25) {
      const batch = ids.slice(i, i + 25);
      const url = new URL('https://api.flipkart.net/sellers/v3/shipments');
      url.searchParams.set('orderIds', batch.join(','));
      const observation = await this.observedRequest(token, url.href, url.href).catch(
        () => undefined,
      );
      if (!observation) {
        onIncomplete?.();
        continue;
      }
      if (
        !observation.data ||
        typeof observation.data !== 'object' ||
        Array.isArray(observation.data)
      ) {
        onIncomplete?.();
        continue;
      }
      const result = record(observation.data);
      if (
        !Array.isArray(result.shipments) ||
        result.hasMore ||
        result.nextPageUrl ||
        result.shipments.length > 100
      ) {
        onIncomplete?.();
        continue;
      }
      const missing = new Set(batch);
      const candidates = new Map<string, ShipmentLine>();
      for (const value of result.shipments) {
        try {
          const shipment = record(value);
          const shipmentType = identifier(shipment.shipmentType);
          // A response can contain a sibling from another programme. Check each
          // expected return item before filtering the shipment to this programme.
          if (Array.isArray(shipment.orderItems))
            for (const raw of shipment.orderItems) {
              const item = record(raw);
              const orderId = identifier(item.orderId);
              if (!batch.includes(orderId)) incomplete();
              if (!fulfilmentFor(item.serviceProfile, shipmentType)) continue;
              const expected = returnedItems.get(orderId);
              expected?.delete(identifier(item.orderItemId));
              if (!expected?.size) missing.delete(orderId);
            }
          if (!scope.shipmentTypes.includes(shipmentType)) continue;
          for (const item of scopedItems(shipment, scope, [shipmentType])) {
            const id = identifier(item.orderItemId);
            if (!batch.includes(identifier(item.orderId))) incomplete();
            const status = identifier(item.status);
            // Keep every part until the whole family is known. An active sibling
            // can be missing from search even when it is an original shipment.
            if (!fulfilmentFor(item.serviceProfile, shipmentType)) {
              onIncomplete?.();
              continue;
            }
            const filter: ShipmentFilter = {
              type: preDispatch.includes(status)
                ? 'preDispatch'
                : status === 'CANCELLED'
                  ? 'cancelled'
                  : 'postDispatch',
              states: [status],
              serviceProfiles: [scope.serviceProfile],
              shipmentTypes: [shipmentType],
            };
            collectShipment(
              { shipment: { ...shipment, orderItems: [item] }, observedAt: observation.observedAt },
              -Infinity,
              cutoff,
              candidates,
              excluded,
              filter,
              mode,
            );
            if (active(status) || sellerTimestamp(item.orderDate) >= start) retained.add(id);
          }
        } catch (error) {
          if (!(error instanceof InvalidShipmentEvidence) || error instanceof ConflictingShipment)
            throw error;
          onIncomplete?.();
        }
      }
      if (missing.size) onIncomplete?.();
      for (const line of candidates.values()) {
        if (retained.has(line.order.orderItemId)) rememberLine(lines, line, true);
      }
    }
    // A different item on the same buyer order cannot confirm a carried
    // commitment. Verify every previously known part against this scan.
    for (const order of follow) {
      const parts = order.shipments?.map((part) => part.shipmentId) ?? [order.stockShipmentId];
      if (
        parts.some(
          (id) =>
            !id ||
            lines.get(shipmentLineKey(id, order.orderItemId))?.order.orderId !== order.orderId,
        )
      ) {
        onIncomplete?.();
        break;
      }
    }
  }

  private async *historySearches(
    token: string,
    scope: ShipmentScope,
    filters: HistoryFilter[],
    mode: 'stock' | 'billingHistory',
    earliest: number | undefined,
    latest: number,
    onIncomplete?: () => void,
  ) {
    const forType = (filter: HistoryFilter, type: string): ShipmentFilter => ({
      ...filter,
      shipmentTypes: [type],
      serviceProfiles: [scope.serviceProfile],
    });
    if (mode === 'billingHistory') {
      for (const type of scope.shipmentTypes)
        for (const filter of filters) yield { filter: forType(filter, type), firstPage: undefined };
      return;
    }

    // Only the two seller queues overlap. Finish both requests before failing or
    // checking identities, then consume all pages in NORMAL, SELF order per state.
    for (const criteria of filters) {
      const pair = await Promise.allSettled(
        scope.shipmentTypes.map(async (type) => {
          const filter = forType(criteria, type);
          const firstPage = await this.searchPage(token, filter, earliest, latest);
          return { filter, firstPage };
        }),
      );
      // A primary failure must stop the pair before either queue paginates.
      for (const result of pair) {
        if (result.status !== 'rejected') continue;
        if (
          earliest !== undefined ||
          !(result.reason instanceof FlipkartBillingError) ||
          result.reason instanceof ConflictingShipment
        )
          throw result.reason;
        onIncomplete?.();
      }
      for (const result of pair) if (result.status === 'fulfilled') yield result.value;
    }
  }

  private async readHistoryWindow(
    token: string,
    filter: ShipmentFilter,
    earliest: number,
    latest: number,
    collected: Map<string, ShipmentLine>,
    mode: 'stock' | 'billingHistory',
    scope: SearchScope,
    firstPage?: ShipmentPage,
  ): Promise<void> {
    const lines = new Map<string, ShipmentLine>();
    const excluded = new Set<string>();
    try {
      for await (const evidence of this.search(token, filter, earliest, latest, scope, firstPage))
        collectShipment(evidence, earliest, latest, lines, excluded, filter, mode);
    } catch (error) {
      if (!(error instanceof ShipmentSearchLimit)) throw error;
      const middle = earliest + Math.floor((latest - earliest) / 2);
      if (middle === earliest)
        throw new FlipkartBillingError(
          'Flipkart could not return complete order history at its search limit.',
        );
      const recovered = new Map<string, ShipmentLine>();
      await this.readHistoryWindow(token, filter, earliest, middle, recovered, mode, scope);
      await this.readHistoryWindow(token, filter, middle, latest, recovered, mode, scope);
      // A change during pagination can remove a known order from a renewed search.
      // Preserve every positive observation and never accept a disappearing cancellation.
      for (const line of lines.values()) {
        const later = recovered.get(shipmentLineKey(line.shipmentId, line.order.orderItemId));
        if (later) {
          rememberLine(recovered, later, true, line);
        } else {
          line.order.stockDisposition = 'uncertain';
          line.order.eligibilityUnverified = true;
          delete line.order.postDispatchWithoutCourierReturn;
          delete line.order.billingPreDispatchWithoutCourierReturn;
          if (line.order.stockReturnVerified) {
            delete line.order.stockReturnVerified;
            line.order.stockReconciliationRequired = true;
          }
          rememberLine(recovered, line, true);
        }
      }
      for (const line of recovered.values()) rememberLine(collected, line, true);
      return;
    }
    for (const line of lines.values()) rememberLine(collected, line, true);
  }

  private async searchPage(
    token: string,
    filter: ShipmentFilter,
    earliest: number | undefined,
    latest: number,
    url = searchUrl,
  ): Promise<ShipmentPage> {
    const orderDate =
      earliest === undefined
        ? undefined
        : { from: new Date(earliest).toISOString(), to: new Date(latest).toISOString() };
    const body =
      url === searchUrl
        ? { filter: { ...filter, orderDate }, pagination: { pageSize: 20 } }
        : undefined;
    // A stock read validates NORMAL and SELF together, while billing validates each
    // programme independently. Share the original response and its observation time.
    const sharePage =
      this.sharedReads?.token === token &&
      filter.serviceProfiles[0] === 'NON_FBF' &&
      ['NORMAL', 'SELF'].includes(filter.shipmentTypes[0]);
    const key = sharePage ? JSON.stringify([filter, orderDate, url]) : undefined;
    const { data, observedAt } = await this.observedRequest(token, url, key, body);
    const page = record(data);
    if (
      typeof page.hasMore !== 'boolean' ||
      !Array.isArray(page.shipments) ||
      page.shipments.length > 20 ||
      (page.hasMore && !page.shipments.length)
    )
      incomplete();
    return {
      shipments: page.shipments,
      hasMore: page.hasMore,
      nextPageUrl: page.nextPageUrl,
      observedAt,
    };
  }

  private async *search(
    token: string,
    filter: ShipmentFilter,
    earliest: number | undefined,
    latest: number,
    scope: SearchScope,
    firstPage?: ShipmentPage,
  ): AsyncGenerator<ShipmentEvidence> {
    let page = firstPage ?? (await this.searchPage(token, filter, earliest, latest));
    let pageCount = 0;
    let shipmentCount = 0;
    const seen = new Set<string>();
    for (;;) {
      shipmentCount += page.shipments.length;
      pageCount++;
      for (const value of page.shipments) {
        const shipment = record(value);
        const orderItems = scopedItems(shipment, scope, filter.shipmentTypes);
        if (!orderItems.length) continue;
        const matched = { ...shipment, orderItems };
        const evidence =
          shipment.locationId == null
            ? await this.withDispatchLocation(token, matched, filter)
            : { shipment: matched };
        yield { ...evidence, observedAt: page.observedAt };
      }
      if (shipmentCount >= 5000 || pageCount > 250)
        throw new ShipmentSearchLimit(
          'This Flipkart search reached its result limit. Choose a shorter review period.',
        );
      if (!page.hasMore) break;
      let url: string;
      try {
        url = nextPage(page.nextPageUrl);
      } catch {
        incomplete();
      }
      if (seen.has(url)) incomplete();
      seen.add(url);
      page = await this.searchPage(token, filter, earliest, latest, url);
    }
  }

  private async withDispatchLocation(
    token: string,
    shipment: Record<string, unknown>,
    filter: ShipmentFilter,
  ): Promise<Omit<ShipmentEvidence, 'observedAt'>> {
    const id = identifier(shipment.shipmentId);
    const url = new URL('https://api.flipkart.net/sellers/v3/shipments');
    url.searchParams.set('shipmentIds', id);
    const result = record((await this.observedRequest(token, url.href, url.href)).data);
    if (!Array.isArray(result?.shipments) || result.shipments.length !== 1) incomplete();
    const detail = record(result.shipments[0]);
    if (
      detail.shipmentId !== id ||
      (detail.shipmentType != null && detail.shipmentType !== shipment.shipmentType) ||
      (detail.hold != null && detail.hold !== shipment.hold) ||
      !Array.isArray(detail.orderItems) ||
      !Array.isArray(shipment.orderItems)
    )
      incomplete();
    const detailsByLine = new Map<string, Record<string, unknown>>();
    const returnConflicts = new Set<string>();
    const cancellationScopeConfirmed =
      filter.type === 'cancelled' &&
      filter.shipmentTypes.includes(String(shipment.shipmentType)) &&
      detail.shipmentType === shipment.shipmentType &&
      typeof detail.hold === 'boolean' &&
      detail.hold === shipment.hold;
    for (const raw of detail.orderItems) {
      const line = record(raw);
      const lineId = identifier(line.orderItemId);
      if (detailsByLine.has(lineId)) incomplete();
      detailsByLine.set(lineId, line);
    }
    for (const raw of shipment.orderItems) {
      const item = record(raw);
      const matching = detailsByLine.get(identifier(item.orderItemId));
      if (!matching) incomplete();
      if (
        verifyLocationDetailLine(
          item,
          matching,
          cancellationScopeConfirmed,
          allowsMissingCourierReturn(shipment, item, filter),
          profileNames[filter.serviceProfiles[0]],
        )
      )
        returnConflicts.add(identifier(item.orderItemId));
    }
    return {
      shipment: { ...shipment, locationId: detail.locationId },
      returnConflicts,
    };
  }

  private async addInvoiceNumbers(
    token: string,
    lines: Map<string, ShipmentLine>,
    retainOrdersOnError = false,
  ): Promise<void> {
    const eligible = new Map<string, FlipkartBillingOrder[]>();
    for (const { invoiceEligible, shipmentId, order } of lines.values()) {
      if (!invoiceEligible) continue;
      const group = eligible.get(shipmentId);
      if (group) group.push(order);
      else eligible.set(shipmentId, [order]);
    }
    const shipmentIds = [...eligible.keys()];
    const knownItems = new Set(Array.from(lines.values(), (line) => line.order.orderItemId));
    for (let start = 0; start < shipmentIds.length; start += 25) {
      const batch = shipmentIds.slice(start, start + 25);
      let numbers: Map<string, string> | null;
      let missingNumber: FlipkartBillingOrder['invoiceLookup'];
      try {
        numbers = await this.readInvoiceBatch(token, batch, lines, knownItems);
        missingNumber = numbers === null ? 'unsupported-format' : 'no-number';
      } catch (cause) {
        if (!retainOrdersOnError || !(cause instanceof FlipkartBillingError)) throw cause;
        numbers = null;
        missingNumber = 'failed';
      }
      // Apply a batch only after validating all of its shipment and order identities.
      for (const [id, number] of numbers ?? []) lines.get(id)!.order.invoiceNumber = number;
      for (const id of batch)
        for (const order of eligible.get(id)!)
          if (!order.invoiceNumber) order.invoiceLookup = missingNumber;
    }
  }

  private async readInvoiceBatch(
    token: string,
    batch: string[],
    lines: Map<string, ShipmentLine>,
    knownItems: Set<string>,
  ) {
    if (batch.some((id) => !/^[A-Za-z0-9_-]+$/u.test(id))) incomplete();
    const url = 'https://api.flipkart.net/sellers/v3/shipments/' + batch.join(',') + '/invoices';
    const rawResult = (await this.observedRequest(token, url, url, undefined, true)).data;
    if (rawResult === null) return null;
    const result = record(rawResult);
    const numbers = new Map<string, string>();
    if (result.invoices == null) return numbers;
    const invoices = Array.isArray(result.invoices) ? result.invoices : [result.invoices];
    for (const value of invoices) {
      const invoice = record(value);
      const shipmentId = identifier(invoice.shipmentId);
      if (!batch.includes(shipmentId)) incomplete();
      const rawNumber = invoice.invoiceNumber ?? invoice.InvoiceNumber;
      if (rawNumber == null || invoice.orderItems == null) continue;
      if (!Array.isArray(invoice.orderItems)) incomplete();
      const number = identifier(rawNumber);
      if (invoice.InvoiceNumber !== undefined && invoice.InvoiceNumber !== number) incomplete();
      for (const raw of invoice.orderItems) {
        const id = identifier(record(raw).orderItemId);
        if (!knownItems.has(id)) continue; // A shipment can also contain a held or excluded line.
        const key = shipmentLineKey(shipmentId, id);
        if (!lines.has(key) || (numbers.has(key) && numbers.get(key) !== number)) incomplete();
        numbers.set(key, number);
      }
    }
    return numbers;
  }

  private async request(
    token: string,
    url: string,
    body?: unknown,
    invoice = false,
  ): Promise<unknown> {
    try {
      const response = await (this.options.request ?? fetch)(url, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
        redirect: 'error',
        cache: 'no-store',
      });
      const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      if (!response.ok || mime !== 'application/json') {
        let code: string | undefined;
        if (!response.ok && mime === 'application/json') {
          code = await publicErrorCode(response);
        } else void response.body?.cancel().catch(() => {});
        if (invoice && response.status === 404) return {};
        if (
          invoice &&
          ([406, 415].includes(response.status) || (response.ok && mime === 'application/pdf'))
        )
          return null;
        const reason = ' (HTTP ' + response.status + (code ? ', ' + code : '') + ').';
        if (response.status === 401 || response.status === 403)
          throw new FlipkartBillingError(
            'Flipkart rejected access to these seller orders or invoices' +
              reason +
              ' Verify the selected account and its order permissions.',
            response.status,
          );
        if (response.status === 429)
          throw new FlipkartBillingError(
            'Flipkart is limiting order requests' +
              reason +
              ' Wait before refreshing the billing review.',
            response.status,
          );
        throw new FlipkartBillingError(
          'Flipkart could not supply this billing review' +
            reason +
            ' Check the seller account and try again.',
          response.status,
        );
      }
      return await readJson(response);
    } catch (error) {
      if (error instanceof FlipkartBillingError) throw error;
      if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name))
        throw new FlipkartBillingError(
          'The Flipkart order read timed out. Retry the affected check.',
        );
      throw new FlipkartBillingError(
        'Could not read verified Flipkart billing data. Refresh the review.',
      );
    }
  }
}
