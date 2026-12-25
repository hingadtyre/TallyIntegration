import {
  billingFulfilments,
  type BillingFulfilment,
  type MarketplaceOrderLookup,
} from '../shared/billing-contracts.js';
import { reconcileStockEvidence, type ExactStockLine } from './flipkart-stock-orders.js';

interface BillingShipmentEvidence {
  invoiceNumber: string | null;
  /** Present when an invoice lookup was attempted and did not supply a number. */
  invoiceLookup?: 'failed' | 'no-number' | 'unsupported-format';
  quantity: number;
  marketplaceStatus?: string;
  marketplaceHold?: boolean;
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

export class FlipkartBillingError extends Error {}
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

function verifyToken(token: string): void {
  if (typeof token !== 'string' || !/^[\x21-\x7e]{1,16384}$/u.test(token))
    throw new FlipkartBillingError('Verify the selected Flipkart account before reading orders.');
}

function incomplete(): never {
  throw new FlipkartBillingError(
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
      if (foreign || previous?.foreign || (type && !requestedTypes.includes(type))) incomplete();
      scope.unclassified.add(id);
      return true;
    }
    // A row retained with unknown membership cannot also be confirmed outside this programme.
    if (foreign && scope.unclassified.has(id)) incomplete();
    const identity = JSON.stringify([
      membership,
      type,
      identifier(item.orderId),
      identifier(item.listingId),
      identifier(item.sku),
      sellerTimestamp(item.orderDate),
    ]);
    if (previous && previous.identity !== identity) incomplete();
    const entry = previous ?? {
      identity,
      foreign: !!foreign,
      quantities: new Map<string, number>(),
    };
    const shipmentId = identifier(shipment.shipmentId);
    const quantity = orderQuantity(item.quantity);
    if (entry.quantities.has(shipmentId) && entry.quantities.get(shipmentId) !== quantity)
      incomplete();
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
    incomplete();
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

  /** Only the scheduled pass that owns this reader may reuse identical seller responses. */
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
  ): Promise<FlipkartBillingOrder[]> {
    return this.readHistory(
      token,
      from,
      to,
      sellerStockScope,
      includeInvoices,
      'stock',
      optionalInvoices,
    );
  }

  /** Supplement a completed seller stock search without weakening its evidence on lookup failure. */
  async reconcileStockOrders(
    token: string,
    orders: FlipkartBillingOrder[],
    previous: FlipkartBillingOrder[],
    includeInvoices = false,
    coverage?: { from: string; to: string },
  ): Promise<FlipkartBillingOrder[]> {
    verifyToken(token);
    const reconciled = await reconcileStockEvidence(
      orders,
      previous,
      this.options.now ?? Date.now,
      async (url) => (await this.observedRequest(token, url)).data,
      (ids) => this.exactStockLines(token, ids),
      coverage,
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
  ): Promise<FlipkartBillingOrder[]> {
    return this.readHistory(
      token,
      from,
      to,
      billingScopes[fulfilment],
      includeInvoices,
      'billingHistory',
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
  ): Promise<FlipkartBillingOrder[]> {
    verifyToken(token);
    const earliest = Date.parse(from);
    const latest = Date.parse(to);
    if (!Number.isFinite(earliest) || !Number.isFinite(latest) || earliest > latest)
      throw new FlipkartBillingError('Choose a valid Flipkart order history period.');
    const lines = new Map<string, ShipmentLine>();
    const searchScope: SearchScope = { ...scope, identities: new Map(), unclassified: new Set() };
    // Adjacent windows overlap at the exact cutoff. Exact order-item IDs remove duplicates.
    let start = earliest;
    for (;;) {
      const end = Math.min(latest, start + maximumWindow);
      for (const shipmentType of scope.shipmentTypes) {
        const shipmentTypes = [shipmentType];
        const serviceProfiles: [ServiceProfile] = [scope.serviceProfile];
        const filters: ShipmentFilter[] = [
          { type: 'preDispatch', states: preDispatch, shipmentTypes, serviceProfiles, hold: true },
          { type: 'preDispatch', states: preDispatch, shipmentTypes, serviceProfiles, hold: false },
          ...postDispatchSearchStates.map((state) => ({
            type: 'postDispatch' as const,
            states: [state],
            shipmentTypes,
            serviceProfiles,
          })),
        ];
        for (const cancellationType of [
          'buyerCancellation',
          'sellerCancellation',
          'marketplaceCancellation',
        ] as const)
          filters.push({
            type: 'cancelled',
            states: ['CANCELLED'],
            shipmentTypes,
            serviceProfiles,
            cancellationType,
          });
        for (const filter of filters)
          await this.readHistoryWindow(token, filter, start, end, lines, mode, searchScope);
      }
      if (end === latest) break;
      start = end;
    }
    if (includeInvoices) await this.addInvoiceNumbers(token, lines, optionalInvoices);
    return this.finishOrders(token, lines);
  }

  private async readHistoryWindow(
    token: string,
    filter: ShipmentFilter,
    earliest: number,
    latest: number,
    collected: Map<string, ShipmentLine>,
    mode: 'stock' | 'billingHistory',
    scope: SearchScope,
  ): Promise<void> {
    const lines = new Map<string, ShipmentLine>();
    const excluded = new Set<string>();
    try {
      for await (const evidence of this.search(token, filter, earliest, latest, scope))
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

  private async *search(
    token: string,
    filter: ShipmentFilter,
    earliest: number,
    latest: number,
    scope: SearchScope,
  ): AsyncGenerator<ShipmentEvidence> {
    const orderDate = {
      from: new Date(earliest).toISOString(),
      to: new Date(latest).toISOString(),
    };
    let url = searchUrl;
    let pageCount = 0;
    let shipmentCount = 0;
    const seen = new Set<string>();
    for (;;) {
      const body =
        pageCount === 0
          ? {
              filter: { ...filter, orderDate },
              pagination: { pageSize: 20 },
            }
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
        !page ||
        typeof page.hasMore !== 'boolean' ||
        !Array.isArray(page.shipments) ||
        page.shipments.length > 20 ||
        (page.hasMore && !page.shipments.length)
      )
        incomplete();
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
        yield { ...evidence, observedAt };
      }
      if (shipmentCount >= 5000 || pageCount > 250)
        throw new ShipmentSearchLimit(
          'This Flipkart search reached its result limit. Choose a shorter review period.',
        );
      if (!page.hasMore) break;
      try {
        url = nextPage(page.nextPageUrl);
      } catch {
        incomplete();
      }
      if (seen.has(url)) incomplete();
      seen.add(url);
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
          );
        if (response.status === 429)
          throw new FlipkartBillingError(
            'Flipkart is limiting order requests' +
              reason +
              ' Wait before refreshing the billing review.',
          );
        throw new FlipkartBillingError(
          'Flipkart could not supply this billing review' +
            reason +
            ' Check the seller account and try again.',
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
