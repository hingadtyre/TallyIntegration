import { createHash } from 'node:crypto';
import { saleDay } from '../domain/sale-day.js';
import type {
  FlipkartBillingOrder,
  FlipkartBillingShipment,
} from '../adapters/flipkart-billing.js';
import type { TallySalesBill } from '../adapters/tally.js';
import {
  billingMarketplaceStatus,
  hasUnverifiedCourierReturn,
  isBillEligible,
  isActiveReplacement,
  isPendingReturn,
  isVerifiedCancellation,
  isVerifiedReturn,
  isVerifiedSale,
} from '../shared/stock-coverage.js';
import type { BillCandidate, BillingRow, BillingRule } from '../shared/billing-contracts.js';
import type { Listing, Snapshot, StockItem } from '../shared/contracts.js';
import type { MarketplaceListing } from '../shared/marketplace-contracts.js';
import type { BillingData, BillingLink } from './storage/billing-records.js';
import { hasConfirmedPickup } from './marketplace-catalog.js';

export interface BillingScope {
  companyId: string;
  accountId: string;
}
export interface BillingEvidence {
  orders: FlipkartBillingOrder[];
  bills: TallySalesBill[];
  /** Company-wide evidence, including order status retained across provider reads. */
  knownOrders?: ReadonlyArray<{ accountId: string; order: FlipkartBillingOrder }>;
  /** Vouchers from participating sellers, used only to detect competing claims. */
  knownBills?: ReadonlyArray<TallySalesBill>;
  /** Prior automatic deductions checked against the current order, mapping and stock identity. */
  previouslyMatchedBills?: ReadonlyMap<string, string>;
  /** Prior automatic shipment deductions, revalidated against their original scope. */
  previouslyMatchedShipments?: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** Terminal shipments whose previously verified outward stock deduction was reversed. */
  accountedShipments?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Review issues from company-wide checks needed by these individual voucher decisions. */
  uncheckedVoucherOrders?: ReadonlyMap<string, string>;
}

export interface VoucherMatch {
  bill: BillCandidate;
  lines: TallySalesBill['lines'];
  actualReference: string | null;
  referenceMatches: boolean;
  reason: string | null;
  link?: BillingLink;
}

export function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function usesInvoiceNumber(rule: BillingRule): boolean {
  return rule.field !== 'manual' && rule.reference === 'invoiceNumber';
}

export function canMatchWithoutCourierReturn(rule: BillingRule): boolean {
  return (
    rule.field !== 'manual' &&
    (rule.reference === 'orderItemId' || rule.reference === 'invoiceNumber')
  );
}

export function billItemKey(billId: string, itemExternalId: string) {
  return JSON.stringify([billId, itemExternalId]);
}

export const competingInvoiceMessage =
  'Another order could claim this Tally bill. Retry the invoice check to verify the matching sale.';

export function mappedUnits(order: FlipkartBillingOrder, mapping?: Listing) {
  if (
    !mapping?.verified ||
    !mapping.packSize ||
    (mapping.packSource === 'packages' &&
      (!mapping.packageAvailable || mapping.packageCount !== mapping.packSize))
  )
    return null;
  const units = order.quantity * mapping.packSize;
  return Number.isSafeInteger(units) && units > 0 ? units : null;
}

// A reference or voucher number is an identifier. Free-text narration may
// surround it with words, but OD-12 must never match part of OD-123 or X/OD-12.
function hasReference(rule: BillingRule, bill: TallySalesBill, order: FlipkartBillingOrder) {
  const id = order[rule.reference];
  if (
    !id ||
    rule.field === 'manual' ||
    (rule.reference === 'invoiceNumber' && order.invoiceLookup === 'failed')
  )
    return false;
  const text = bill[rule.field].trim();
  if (rule.field !== 'narration') return text === id;
  return mentionsIdentifier(text, id);
}

export function mentionsIdentifier(text: string, id: string) {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `(?:^|[^\\p{L}\\p{N}_/.-])${escaped}(?=$|[^\\p{L}\\p{N}_/.-]|\\.(?=\\s|$))`,
    'u',
  ).test(text);
}

export { saleDay };

// Ordinary manual confirmations retain their existing digest. The prefix distinguishes
// a seller-inspected voucher that needs the stronger evidence checks on every read.
const inspectedVoucher = 'inspected-voucher-v1:';
const assignmentMarker = ':assignment:';

export function isInspectedBillLink(link: BillingLink): boolean {
  return link.fingerprint.startsWith(inspectedVoucher);
}

/** A new confirmation of identical evidence still has its own release identity. */
export function storeReviewedBillLink(link: BillingLink, nonce: string): BillingLink {
  return { ...link, fingerprint: link.fingerprint + assignmentMarker + nonce };
}

function storedProof(link: BillingLink) {
  return link.fingerprint.split(assignmentMarker, 1)[0];
}

function voucherMentions(bill: TallySalesBill, id: string) {
  return (
    bill.reference.trim() === id ||
    bill.number.trim() === id ||
    (!!bill.narration && mentionsIdentifier(bill.narration, id))
  );
}

function orderReferences(order: FlipkartBillingOrder) {
  return [
    order.orderId,
    order.orderItemId,
    order.invoiceNumber,
    ...(order.shipments ?? []).map((part) => part.invoiceNumber),
  ].filter((id): id is string => !!id);
}

export function refersTo(bill: TallySalesBill, order: FlipkartBillingOrder) {
  return orderReferences(order).some((id) => voucherMentions(bill, id));
}

// A missing configured reference permits seller review, but another known sale's
// identifier in a different voucher field still rules this candidate out. Shared
// order/invoice references are handled separately by the existing line checks.
function competingReferenceCheck(evidence: BillingEvidence) {
  const known = new Set(evidence.orders.flatMap(orderReferences));
  for (const { order } of evidence.knownOrders ?? [])
    for (const id of orderReferences(order)) known.add(id);
  const referenced = new Map<TallySalesBill, string[]>();
  return (bill: TallySalesBill, order: FlipkartBillingOrder) => {
    let ids = referenced.get(bill);
    if (!ids) {
      ids = [bill.reference.trim(), bill.number.trim()].filter((id) => known.has(id));
      if (bill.narration) {
        for (const id of known)
          if (bill.narration.includes(id) && mentionsIdentifier(bill.narration, id)) ids.push(id);
      }
      referenced.set(bill, ids);
    }
    if (!ids.length) return false;
    const own = orderReferences(order);
    return ids.some((id) => !own.includes(id));
  };
}

function sameOrderIdentity(left: FlipkartBillingOrder, right: FlipkartBillingOrder) {
  return (
    left.orderId === right.orderId &&
    left.listingId === right.listingId &&
    left.sku === right.sku &&
    left.locationId === right.locationId &&
    left.quantity === right.quantity &&
    Date.parse(left.orderDate) === Date.parse(right.orderDate) &&
    (!left.stockShipmentId ||
      !right.stockShipmentId ||
      left.stockShipmentId === right.stockShipmentId) &&
    !(left.shipments && right.stockShipmentId) &&
    !(right.shipments && left.stockShipmentId) &&
    (!left.invoiceNumber || !right.invoiceNumber || left.invoiceNumber === right.invoiceNumber) &&
    (!left.shipments ||
      !right.shipments ||
      (left.shipments.length === right.shipments.length &&
        left.shipments.every((part) =>
          right.shipments!.some(
            (other) =>
              other.shipmentId === part.shipmentId &&
              other.quantity === part.quantity &&
              (!part.invoiceNumber ||
                !other.invoiceNumber ||
                part.invoiceNumber === other.invoiceNumber),
          ),
        )))
  );
}

export function validSplitQuantities(order: FlipkartBillingOrder) {
  const parts = order.shipments;
  return (
    !parts ||
    (parts.length >= 2 &&
      new Set(parts.map((part) => part.shipmentId)).size === parts.length &&
      parts.every(
        (part) => part.shipmentId && Number.isSafeInteger(part.quantity) && part.quantity > 0,
      ) &&
      parts.reduce((sum, part) => sum + part.quantity, 0) === order.quantity)
  );
}

/** Mixed shipment statuses need their individual eligibility evidence for a whole-item voucher. */
export function isWholeOrderBillEligible(order: FlipkartBillingOrder): boolean {
  if (!order.shipments) return isBillEligible(order);
  return (
    validSplitQuantities(order) &&
    !order.stockIdentityConflict &&
    !order.marketplaceHold &&
    !order.stockReconciliationRequired &&
    !order.stockReturnConflict &&
    (!order.eligibilityUnverified ||
      order.shipments.some((part) => part.eligibilityUnverified || part.stockDisposition)) &&
    order.shipments.every((part) => isBillEligible(shipmentOrder(order, part)))
  );
}

/** A forward sale can identify a listing for billing while stock eligibility is still unknown. */
export function canMapOrderForBilling(order: FlipkartBillingOrder): boolean {
  const forwardSale = (sale: FlipkartBillingOrder) =>
    isVerifiedSale(sale) || hasUnverifiedCourierReturn(sale);
  return order.shipments
    ? isWholeOrderBillEligible(order) &&
        order.shipments.every((part) => forwardSale(shipmentOrder(order, part)))
    : forwardSale(order);
}

function conflictingBillStatus(current: FlipkartBillingOrder, observed: FlipkartBillingOrder) {
  return (
    !isWholeOrderBillEligible(observed) ||
    ((isVerifiedSale(current) || hasUnverifiedCourierReturn(current)) &&
      (isVerifiedCancellation(observed) || isVerifiedReturn(observed))) ||
    (isVerifiedCancellation(current) &&
      (observed.stockDispatchObserved || observed.stockReturnObserved))
  );
}

interface VoucherOrder {
  order: FlipkartBillingOrder;
  row: BillingRow;
  item?: StockItem;
  mapping?: Listing;
  inspectMatchingBill: boolean;
  pendingBillId?: string;
}

interface KnownVoucherOrder {
  accountId: string;
  order: FlipkartBillingOrder;
  mappedItemId?: string | null;
  baseUnits: number | null;
}

export function shipmentOrder(
  order: FlipkartBillingOrder,
  part: FlipkartBillingShipment,
): FlipkartBillingOrder {
  return {
    orderId: order.orderId,
    orderItemId: order.orderItemId,
    orderDate: order.orderDate,
    listingId: order.listingId,
    sku: order.sku,
    locationId: order.locationId,
    ...part,
    stockShipmentId: part.shipmentId,
  };
}

export function canFindShipmentBill(
  order: FlipkartBillingOrder,
  shipments: BillingRow['shipments'],
) {
  return !!(
    shipments &&
    !order.stockIdentityConflict &&
    validSplitQuantities(order) &&
    order.shipments?.some((part) => {
      const current = shipments.find((entry) => entry.shipmentId === part.shipmentId);
      return (
        current &&
        !current.bill &&
        !current.manualBillId &&
        isBillEligible(shipmentOrder(order, part))
      );
    })
  );
}

function failedInvoiceOrders(order: FlipkartBillingOrder) {
  const failed = (order.shipments ?? [])
    .filter((part) => part.invoiceLookup === 'failed')
    .map((part) => shipmentOrder(order, part));
  if (order.invoiceLookup === 'failed') failed.push(order);
  return failed;
}

function inspectVoucher(
  target: VoucherOrder,
  bill: TallySalesBill,
  scope: BillingScope,
  rule: BillingRule,
  knownBills: ReadonlyArray<TallySalesBill>,
  knownOrders: KnownVoucherOrder[],
  owner: BillingLink | undefined,
  automatic: boolean,
  part?: FlipkartBillingShipment,
): VoucherMatch {
  const { order: parent, row, item, mapping } = target;
  const order = part ? shipmentOrder(parent, part) : parent;
  const units = part ? mappedUnits(order, mapping) : row.baseUnits;
  const candidate: VoucherMatch = {
    bill: { id: bill.externalId, number: bill.number, date: bill.date },
    lines: bill.lines,
    actualReference: rule.field === 'manual' ? null : bill[rule.field],
    referenceMatches: hasReference(rule, bill, order),
    reason: null,
  };
  const itemLines = bill.lines.filter((line) => line.itemExternalId === item?.externalId);
  const targetIdentities = knownOrders.filter(
    (entry) => entry.accountId === scope.accountId && entry.order.orderItemId === order.orderItemId,
  );
  const checkingReturn = target.pendingBillId === bill.externalId;
  if (
    !validSplitQuantities(parent) ||
    (!isWholeOrderBillEligible(order) && !checkingReturn) ||
    targetIdentities.some(({ order: other }) => {
      if (!sameOrderIdentity(parent, other) || other.stockIdentityConflict) return true;
      const sibling =
        part && other.shipments?.find((candidate) => candidate.shipmentId === part.shipmentId);
      if (part && !sibling) return true;
      const observed = sibling ? shipmentOrder(other, sibling) : other;
      if (checkingReturn ? !isPendingReturn(observed) : conflictingBillStatus(order, observed))
        return true;
      return (
        !part &&
        parent.shipments?.some((current) => {
          const known = other.shipments?.find((entry) => entry.shipmentId === current.shipmentId);
          return (
            known &&
            conflictingBillStatus(shipmentOrder(parent, current), shipmentOrder(other, known))
          );
        })
      );
    })
  ) {
    candidate.reason = 'The order has an unverified or conflicting sale status or identity.';
  } else if (
    !mapping?.verified ||
    !item ||
    units === null ||
    (mapping.marketplaceListingId && mapping.marketplaceListingId !== order.listingId)
  ) {
    candidate.reason = 'Verify the listing, pickup location, Tally item and Set of for this order.';
  } else if (bill.date < saleDay(order.orderDate)) {
    candidate.reason = 'The voucher is dated before the order.';
  } else if (!itemLines.length) {
    candidate.reason = 'The voucher has no line for the mapped Tally stock item.';
  } else if (
    itemLines.length !== 1 ||
    itemLines[0].unit !== item.unit ||
    itemLines[0].quantity !== units
  ) {
    candidate.reason =
      'The voucher must have one line for this stock item with the same unit and quantity.';
  } else if (
    owner &&
    (owner.accountId !== scope.accountId ||
      owner.orderItemId !== order.orderItemId ||
      owner.shipmentId !== part?.shipmentId)
  ) {
    candidate.reason = 'The voucher’s stock item is already assigned to another order.';
  } else if (
    knownOrders.some(({ order: known, mappedItemId, baseUnits }) =>
      failedInvoiceOrders(known).some(
        (unverified) =>
          isBillEligible(unverified) &&
          (!automatic ||
            (bill.date >= saleDay(known.orderDate) &&
              (!mappedItemId ||
                (mappedItemId === item.id &&
                  (baseUnits === null ||
                    (baseUnits / known.quantity) * unverified.quantity === units))))),
      ),
    )
  ) {
    // Inspecting a voucher checks all its reference fields against the other
    // orders, including their Flipkart invoice numbers.
    candidate.reason =
      'Retry the invoice check before confirming this voucher. Its references could belong to another order.';
  } else if (
    knownOrders.some((entry) => {
      if (entry.accountId === scope.accountId) {
        if (entry.order.orderItemId === order.orderItemId) {
          return (
            !!part &&
            !!entry.order.shipments?.some(
              (other) =>
                other.shipmentId !== part.shipmentId &&
                other.invoiceNumber &&
                other.invoiceNumber !== part.invoiceNumber &&
                voucherMentions(bill, other.invoiceNumber),
            )
          );
        }
        // Separate stock items can legitimately share their parent order and invoice.
        if (
          entry.order.orderId === order.orderId &&
          entry.mappedItemId &&
          entry.mappedItemId !== item.id
        ) {
          return [
            entry.order.orderItemId,
            entry.order.invoiceNumber,
            ...(entry.order.shipments ?? []).map((shipment) => shipment.invoiceNumber),
          ].some(
            (id) =>
              id && id !== order.orderId && id !== order.invoiceNumber && voucherMentions(bill, id),
          );
        }
      }
      return refersTo(bill, entry.order);
    })
  ) {
    candidate.reason = 'The voucher references another known order.';
  } else if (
    knownBills.some(
      (other) =>
        other.externalId !== bill.externalId &&
        other.date >= saleDay(order.orderDate) &&
        (part
          ? !!part.invoiceNumber &&
            parent.shipments?.filter((p) => p.invoiceNumber === part.invoiceNumber).length === 1 &&
            voucherMentions(other, part.invoiceNumber)
          : refersTo(other, order)) &&
        other.lines.some((line) => line.itemExternalId === item.externalId),
    )
  ) {
    candidate.reason =
      'Another voucher references this order and stock item. Reconcile the bills first.';
  } else {
    const lineEvidence = bill.lines
      .map((line) => JSON.stringify([line.itemExternalId, line.unit, line.quantity]))
      .sort();
    const proof = (reference: string | null, shipmentInvoice = part?.invoiceNumber) =>
      inspectedVoucher +
      fingerprint([
        scope.companyId,
        scope.accountId,
        rule.ledgerId,
        rule.field,
        rule.reference,
        order.orderItemId,
        order.orderId,
        reference,
        order.listingId,
        order.sku,
        order.locationId,
        order.quantity,
        Date.parse(order.orderDate),
        mapping.id,
        mapping.packSize,
        item.externalId,
        item.unit,
        units,
        bill.externalId,
        bill.number,
        bill.date,
        bill.reference,
        bill.narration,
        lineEvidence,
        ...(part
          ? [
              part.shipmentId,
              parent.quantity,
              part.quantity,
              rule.reference === 'invoiceNumber' ? reference : shipmentInvoice,
            ]
          : []),
      ]);
    let confirmedProof = proof(order[rule.reference]);
    // An Approved sale may have no Flipkart invoice yet. Preserve the original
    // inspection only when the seller confirmed a blank field or a manual rule.
    if (
      owner &&
      isInspectedBillLink(owner) &&
      order.invoiceNumber &&
      ((rule.reference === 'invoiceNumber' &&
        (rule.field === 'manual' || !bill[rule.field].trim()) &&
        storedProof(owner) === proof(null)) ||
        (part &&
          rule.reference !== 'invoiceNumber' &&
          storedProof(owner) === proof(order[rule.reference], null)))
    ) {
      confirmedProof = storedProof(owner);
    }
    candidate.link = {
      ...scope,
      ledgerId: rule.ledgerId,
      orderItemId: order.orderItemId,
      ...(part && { shipmentId: part.shipmentId }),
      billId: bill.externalId,
      itemId: item.externalId,
      fingerprint: confirmedProof,
    };
  }
  return candidate;
}

export function matchBills(
  scope: BillingScope,
  rule: BillingRule,
  evidence: BillingEvidence,
  saved: BillingData,
  state: Pick<Snapshot, 'listings' | 'items'>,
  catalogue: MarketplaceListing[],
  lookup?: { orderItemId: string; billNumber: string; shipmentId?: string },
): {
  rows: BillingRow[];
  links: Map<string, Map<string, BillingLink>>;
  voucherMatches: VoucherMatch[];
  unverifiedBillItems: Set<string>;
  lifecycleHolds: Map<string, number>;
} {
  const rows: BillingRow[] = [];
  const lifecycleHolds = new Map<string, number>();
  const voucherMatches: VoucherMatch[] = [];
  const voucherOrders: VoucherOrder[] = [];
  const links = new Map<string, Map<string, BillingLink>>();
  const exact = new Map<string, string[]>();
  const claims = new Map<string, number>();
  const orderGroup = new Map<string, string>();
  const groupSizes = new Map<string, number>();
  const expectedDeductions = new Set<string>();
  const differentDeductions = new Map<string, Set<string>>();
  const sharedLedger = saved.rules.some(
    (r) =>
      r.companyId === scope.companyId &&
      r.accountId !== scope.accountId &&
      r.ledgerId === rule.ledgerId,
  );
  const used = new Map(
    saved.links
      .filter((l) => l.companyId === scope.companyId)
      .map((l) => [billItemKey(l.billId, l.itemId), l]),
  );
  const assigned = new Map(
    saved.links
      .filter((l) => l.accountId === scope.accountId && !l.shipmentId)
      .map((l) => [l.orderItemId, l]),
  );
  const assignmentsByShipmentOrder = new Map<string, BillingLink[]>();
  for (const link of saved.links) {
    if (!link.shipmentId || link.accountId !== scope.accountId) continue;
    const group = assignmentsByShipmentOrder.get(link.orderItemId);
    if (group) group.push(link);
    else assignmentsByShipmentOrder.set(link.orderItemId, [link]);
  }
  const listings = new Map(
    catalogue.filter((l) => l.observedAt).map((l) => [JSON.stringify([l.accountId, l.id]), l]),
  );
  const destinations = new Map(
    state.listings.map((l) => [JSON.stringify([l.accountId, l.sku, l.location]), l]),
  );
  const items = new Map(state.items.map((i) => [i.id, i]));
  const billsByStock = new Map<string, TallySalesBill[]>();
  const billsByItemReference = new Map<string, TallySalesBill[]>();
  for (const bill of evidence.bills) {
    for (const line of bill.lines) {
      if (rule.field !== 'manual') {
        const reference = rule.field === 'narration' ? null : bill[rule.field].trim();
        const itemReference = JSON.stringify([line.itemExternalId, reference]);
        const itemBills = billsByItemReference.get(itemReference);
        if (itemBills) itemBills.push(bill);
        else billsByItemReference.set(itemReference, [bill]);
      }
      const signature = JSON.stringify([line.itemExternalId, line.unit, line.quantity]);
      const bucket = billsByStock.get(signature);
      if (bucket) bucket.push(bill);
      else billsByStock.set(signature, [bill]);
    }
  }
  function mappingFor(order: FlipkartBillingOrder, accountId = scope.accountId) {
    const listing = listings.get(JSON.stringify([accountId, order.listingId]));
    const candidate = destinations.get(JSON.stringify([accountId, order.sku, order.locationId]));
    return candidate &&
      listing?.sku === order.sku &&
      (!candidate.skuMappingId || candidate.skuMappingId === listing.id) &&
      (listing.locations.some((loc) => loc.id === order.locationId) ||
        hasConfirmedPickup(candidate, listing))
      ? candidate
      : undefined;
  }
  // A shortened seller search can omit a sibling that still claims this voucher.
  // Reconcile those claims together, then report only the requested order items.
  const requestedOrders = new Map(evidence.orders.map((order) => [order.orderItemId, order]));
  const referencesAnotherOrder = competingReferenceCheck(evidence);
  const retained = new Map(
    evidence.knownOrders
      ?.filter((entry) => entry.accountId === scope.accountId)
      .map(({ order }) => [order.orderItemId, order]),
  );
  const orders = [
    ...evidence.orders,
    ...[...retained.values()].filter(
      (order) => !requestedOrders.has(order.orderItemId) && !isVerifiedCancellation(order),
    ),
  ];
  const splitClaimants = [
    ...orders.map((order) => ({ accountId: scope.accountId, order })),
    ...(evidence.knownOrders ?? []).filter((entry) => entry.accountId !== scope.accountId),
  ].filter((entry) => entry.order.shipments?.length);
  // An unavailable invoice can dispute a deduction in this ledger only for
  // the same stock item, unit and quantity, on or after the competing sale.
  const missingInvoices = usesInvoiceNumber(rule)
    ? orders.flatMap(failedInvoiceOrders).map((order) => ({ accountId: scope.accountId, order }))
    : [];
  if (sharedLedger) {
    const invoicePeers = new Set(
      saved.rules
        .filter(
          (r) =>
            r.companyId === scope.companyId &&
            r.accountId !== scope.accountId &&
            r.ledgerId === rule.ledgerId &&
            usesInvoiceNumber(r),
        )
        .map((r) => r.accountId),
    );
    for (const entry of evidence.knownOrders ?? [])
      if (invoicePeers.has(entry.accountId))
        for (const order of failedInvoiceOrders(entry.order))
          missingInvoices.push({ accountId: entry.accountId, order });
  }
  const earliestMissing = new Map<string, { itemExternalId: string; date: string }>();
  for (const { accountId, order } of missingInvoices) {
    if (!isBillEligible(order)) continue;
    const mapping = mappingFor(order, accountId);
    const item = mapping?.itemId && items.get(mapping.itemId);
    const units = mappedUnits(order, mapping);
    if (!item || item.companyId !== scope.companyId || units === null) continue;
    const signature = JSON.stringify([item.externalId, item.unit, units]);
    const date = saleDay(order.orderDate);
    const previous = earliestMissing.get(signature);
    if (!previous || date < previous.date)
      earliestMissing.set(signature, { itemExternalId: item.externalId, date });
  }
  const unverifiedBillItems = new Set<string>();
  for (const [signature, { itemExternalId, date }] of earliestMissing)
    for (const bill of billsByStock.get(signature) ?? [])
      if (bill.date >= date) unverifiedBillItems.add(billItemKey(bill.externalId, itemExternalId));
  for (const order of orders) {
    const mapping = mappingFor(order);
    const item = mapping?.itemId ? items.get(mapping.itemId) : undefined;
    if (item && item.companyId !== scope.companyId) continue;
    // A shared invoice/order reference and one aggregated bill quantity
    // cannot identify a specific line in a partial or consolidated sale.
    const missingInvoice = order.invoiceLookup === 'failed' && usesInvoiceNumber(rule);
    const referenceValue = rule.field === 'manual' ? null : order[rule.reference];
    // A last-known invoice can still dispute a sibling's match even while
    // this order's own invoice reference is waiting for verification.
    if (item && referenceValue) {
      const group = JSON.stringify([item.id, referenceValue]);
      orderGroup.set(order.orderItemId, group);
      groupSizes.set(group, (groupSizes.get(group) ?? 0) + 1);
    }
    const row: BillingRow = {
      ...billingMarketplaceStatus(order),
      ...(isVerifiedCancellation(order) && { verifiedCancellation: true }),
      orderItemId: order.orderItemId,
      orderId: order.orderId,
      listingId: order.listingId,
      orderDate: order.orderDate,
      referenceValue: missingInvoice ? null : referenceValue,
      sku: order.sku,
      location: order.locationId,
      quantity: order.quantity,
      baseUnits: null,
      status: 'unmapped',
      reason:
        'This preview needs a verified Tally item, pickup location and Set of to match the sale.',
      bill: null,
      candidates: [],
      canFindBill: false,
    };
    rows.push(row);
    const prior = assigned.get(order.orderItemId);
    if (prior?.companyId === scope.companyId) row.manualBillId = prior.billId;
    const shipmentOrders = order.shipments?.map((part) => shipmentOrder(order, part)) ?? [];
    const missingReturn =
      hasUnverifiedCourierReturn(order) || shipmentOrders.some(hasUnverifiedCourierReturn);
    const terminal =
      isVerifiedCancellation(order) ||
      isVerifiedReturn(order) ||
      shipmentOrders.some((part) => isVerifiedCancellation(part) || isVerifiedReturn(part));
    const recorded = retained.get(order.orderItemId);
    // Flipkart can mark an outstanding sibling as an ordinary sale. Its delivered
    // original may be outside tracking even though the original bill is in scope.
    const earlierOrderReference =
      rule.field !== 'manual' &&
      rule.reference === 'orderId' &&
      !!(order.outstandingFrom || recorded?.outstandingFrom);
    // An open return may revalidate only its own earlier deduction. It
    // cannot acquire a new automatic or seller-selected bill.
    const pendingBillId =
      isPendingReturn(order) && (!recorded || isPendingReturn(recorded))
        ? evidence.previouslyMatchedBills?.get(order.orderItemId)
        : undefined;
    const inspectMatchingBill =
      !!pendingBillId ||
      missingReturn ||
      terminal ||
      isActiveReplacement(order) ||
      earlierOrderReference;
    if (
      lookup?.orderItemId === order.orderItemId ||
      order.shipments?.length ||
      assignmentsByShipmentOrder.has(order.orderItemId) ||
      inspectMatchingBill ||
      (prior?.companyId === scope.companyId && isInspectedBillLink(prior))
    ) {
      voucherOrders.push({ order, row, item, mapping, inspectMatchingBill, pendingBillId });
    }
    if (!item) continue;
    if (order.shipments?.length) row.baseUnits = mappedUnits(order, mapping);
    if (
      (!pendingBillId && !isWholeOrderBillEligible(order)) ||
      (recorded &&
        ((!pendingBillId && !isWholeOrderBillEligible(recorded)) ||
          (isVerifiedSale(order) && !isVerifiedSale(recorded)) ||
          !sameOrderIdentity(order, recorded)))
    ) {
      row.status = 'review';
      row.reason =
        'This order item’s sale status or identity needs verification. Refresh after checking the order.';
      // Stock can hold the full mapped quantity while billing still needs the status.
      // A disputed identity, bill or shipment allocation requires its own reconciliation.
      if (
        !order.shipments &&
        !isBillEligible(order) &&
        !order.stockIdentityConflict &&
        (!recorded || (!recorded.stockIdentityConflict && sameOrderIdentity(order, recorded))) &&
        !prior &&
        !assignmentsByShipmentOrder.has(order.orderItemId) &&
        !missingInvoice &&
        !evidence.uncheckedVoucherOrders?.has(order.orderItemId)
      ) {
        const units = mappedUnits(order, mapping);
        const referenced = evidence.bills.filter(
          (bill) =>
            bill.date >= saleDay(order.orderDate) &&
            refersTo(bill, order) &&
            bill.lines.some((line) => line.itemExternalId === item.externalId),
        );
        if (
          units !== null &&
          referenced.length <= 1 &&
          referenced.every((bill) => {
            const lines = bill.lines.filter((line) => line.itemExternalId === item.externalId);
            return (
              lines.length === 1 &&
              lines[0].unit === item.unit &&
              lines[0].quantity === units &&
              !used.has(billItemKey(bill.externalId, item.externalId))
            );
          })
        )
          lifecycleHolds.set(order.orderItemId, units);
      }
      continue;
    }
    const units = mappedUnits(order, mapping);
    if (units === null) continue;
    row.baseUnits = units;
    row.canFindBill = !prior && !pendingBillId;
    const issue = evidence.uncheckedVoucherOrders?.get(order.orderItemId);
    if (issue) {
      row.status = 'review';
      row.reason = issue;
      row.canFindBill = false;
      continue;
    }
    if (missingInvoice) {
      row.status = 'review';
      row.reason = 'Retry the invoice check to verify this sale against its Tally bill.';
      continue;
    }
    const referenceGroup = orderGroup.get(order.orderItemId);
    if (referenceGroup) expectedDeductions.add(JSON.stringify([referenceGroup, item.unit, units]));
    row.status = 'unmatched';
    row.reason = 'No corresponding sales bill found in this review.';
    const choices = new Map<string, BillingLink>();
    links.set(order.orderItemId, choices);
    const signature = JSON.stringify([item.externalId, item.unit, units]);
    let competingVoucher = false;
    let conflictingReference = false;
    let competingInvoice = false;
    let disputedExactReference = false;
    for (const bill of billsByStock.get(signature) ?? []) {
      if (bill.date < saleDay(order.orderDate)) continue;
      if (pendingBillId && pendingBillId !== bill.externalId) continue;
      const lineId = billItemKey(bill.externalId, item.externalId);
      const owner = used.get(lineId);
      if (
        owner &&
        (owner.accountId !== scope.accountId || owner.orderItemId !== order.orderItemId)
      ) {
        if (isInspectedBillLink(owner) && refersTo(bill, order)) competingVoucher = true;
        continue;
      }
      const refMatches = hasReference(rule, bill, order);
      if (
        splitClaimants.some(({ accountId, order: other }) => {
          if (accountId === scope.accountId && other.orderItemId === order.orderItemId)
            return false;
          const competingItem = mappingFor(other, accountId)?.itemId;
          return (
            (!competingItem || competingItem === item.id) &&
            bill.date >= saleDay(other.orderDate) &&
            other.shipments?.some(
              (part) => part.invoiceNumber && voucherMentions(bill, part.invoiceNumber),
            )
          );
        })
      ) {
        if (refersTo(bill, order)) competingInvoice = true;
        if (refMatches) disputedExactReference = true;
        continue;
      }
      // These orders use the full voucher inspection for seller confirmation.
      // An earlier ordinary manual decision must still pass its original fingerprint.
      if (inspectMatchingBill && prior?.billId !== bill.externalId) {
        if (earlierOrderReference) {
          if (refMatches)
            row.reason =
              'This order ID can also identify an earlier sale. Find and confirm the Tally bill for this order item.';
          continue;
        }
        // A replacement often shares the parent order ID with the original sale.
        // Only a distinct order-item number or invoice can select its own voucher.
        const eligibleAutomatic =
          (!order.stockReplacement &&
            evidence.previouslyMatchedBills?.get(order.orderItemId) === bill.externalId) ||
          (!terminal && canMatchWithoutCourierReturn(rule));
        if (!refMatches || !eligibleAutomatic) {
          if (refMatches && !(order.stockReplacement && rule.reference === 'orderId')) {
            row.status = 'review';
            row.reason = 'Find the original Tally bill and confirm it for this order item.';
          }
          continue;
        }
      }
      // Missing references can still be reviewed by the seller. A conflicting
      // reference in the configured field must never become an assumed match.
      if (
        rule.field !== 'manual' &&
        !refMatches &&
        bill[rule.field].trim() &&
        order[rule.reference]
      )
        continue;
      if (unverifiedBillItems.has(lineId)) {
        competingInvoice = true;
        if (refMatches) disputedExactReference = true;
        continue;
      }
      if (referencesAnotherOrder(bill, order)) {
        if (refMatches || prior?.billId === bill.externalId || refersTo(bill, order))
          conflictingReference = true;
        continue;
      }
      const link: BillingLink = {
        ...scope,
        orderItemId: order.orderItemId,
        billId: bill.externalId,
        itemId: item.externalId,
        ledgerId: rule.ledgerId,
        fingerprint: fingerprint([
          rule.field,
          rule.reference,
          order.orderId,
          order.listingId,
          order.sku,
          order.locationId,
          order.quantity,
          order.orderDate,
          bill.date,
          bill.number,
          item.unit,
          units,
          rule.field === 'manual' ? null : [order[rule.reference], bill[rule.field]],
        ]),
      };
      const candidate = { id: bill.externalId, number: bill.number, date: bill.date };
      choices.set(bill.externalId, link);
      row.candidates.push(candidate);
      if (
        prior?.companyId === scope.companyId &&
        prior.billId === link.billId &&
        prior.itemId === link.itemId &&
        prior.ledgerId === link.ledgerId &&
        storedProof(prior) === link.fingerprint
      ) {
        row.bill = candidate;
        row.status = 'matched';
        row.reason = 'Confirmed by seller.';
      }
      if (refMatches) {
        const id = lineId;
        claims.set(id, (claims.get(id) ?? 0) + 1);
        exact.set(order.orderItemId, [...(exact.get(order.orderItemId) ?? []), id]);
      }
    }
    row.candidates.sort((a, b) => a.id.localeCompare(b.id));
    if (competingVoucher) {
      row.status = 'review';
      row.bill = null;
      row.candidates = [];
      row.reason =
        'A voucher for this order has been confirmed for another order. Review the assignments.';
    } else if (conflictingReference) {
      row.status = 'review';
      row.bill = null;
      row.candidates = [];
      row.reason = 'The voucher refers to another known order. Review its references in Tally.';
    } else if (disputedExactReference || (competingInvoice && !row.candidates.length)) {
      row.status = 'review';
      row.bill = null;
      row.candidates = [];
      row.reason = competingInvoiceMessage;
    } else if (row.status !== 'matched' && prior) {
      row.status = 'review';
      row.reason =
        prior.companyId === scope.companyId
          ? 'Previous confirmation needs review.'
          : 'This order has a confirmation in another company.';
      row.candidates = [];
    } else if (row.status !== 'matched' && row.candidates.length) {
      row.status = 'review';
      row.reason = sharedLedger
        ? 'This ledger is shared by seller accounts. Confirm the bill.'
        : 'Select the corresponding sales bill.';
    }
    if (!referenceGroup) continue;
    const deductions = new Set<string>();
    const reference = rule.field === 'narration' ? null : order[rule.reference];
    for (const bill of billsByItemReference.get(JSON.stringify([item.externalId, reference])) ??
      []) {
      if (bill.date < saleDay(order.orderDate) || !hasReference(rule, bill, order)) continue;
      for (const line of bill.lines) {
        if (
          line.itemExternalId === item.externalId &&
          (line.unit !== item.unit || line.quantity !== units)
        )
          deductions.add(JSON.stringify([referenceGroup, line.unit, line.quantity]));
      }
    }
    if (deductions.size) differentDeductions.set(order.orderItemId, deductions);
  }
  for (const row of rows) {
    const matches = exact.get(row.orderItemId);
    const group = orderGroup.get(row.orderItemId);
    // Only a verified sibling quantity under the same reference and stock item
    // can explain a second voucher with a different deduction.
    const different = differentDeductions.get(row.orderItemId);
    if (
      different &&
      (row.status === 'unmatched' || [...different].some((key) => !expectedDeductions.has(key)))
    ) {
      row.status = 'review';
      row.bill = null;
      row.candidates = [];
      row.reason =
        'A bill references this sale with a different quantity or unit. Reconcile the stock deduction before publishing.';
      continue;
    }
    if (
      row.status === 'review' &&
      !sharedLedger &&
      group &&
      groupSizes.get(group) === 1 &&
      matches?.length === 1 &&
      claims.get(matches[0]) === 1 &&
      row.candidates.length === 1
    ) {
      row.status = 'matched';
      row.bill = row.candidates[0];
      row.reason = 'Reference, stock item and quantity match.';
    }
  }
  // A blank reference on another order is only a possible manual candidate.
  // An exact link to a different order already consumes this bill's item.
  const referencedLines = new Set<string>();
  for (const row of rows) {
    const link = row.bill && links.get(row.orderItemId)?.get(row.bill.id);
    if (link && row.status === 'matched')
      referencedLines.add(billItemKey(link.billId, link.itemId));
  }
  for (const row of rows.filter((r) => r.status === 'review' && r.candidates.length)) {
    row.candidates = row.candidates.filter((b) => {
      const link = links.get(row.orderItemId)?.get(b.id);
      return link && !referencedLines.has(billItemKey(link.billId, link.itemId));
    });
    if (!row.candidates.length && !assigned.has(row.orderItemId)) {
      row.status = 'unmatched';
      row.reason = 'No available corresponding sales bill found in this review.';
    }
  }
  if (voucherOrders.length) {
    const knownBills = [...evidence.bills, ...(evidence.knownBills ?? [])];
    const billsById = new Map(evidence.bills.map((bill) => [bill.externalId, bill]));
    const selectedBills = lookup
      ? evidence.bills.filter((bill) => bill.number.trim() === lookup.billNumber.trim())
      : [];
    const knownOrders = [
      ...evidence.orders.map((order) => ({ accountId: scope.accountId, order })),
      ...(evidence.knownOrders ?? []),
    ].map((entry) => {
      const mapped = mappingFor(entry.order, entry.accountId);
      return {
        ...entry,
        mappedItemId: mapped?.verified ? mapped.itemId : null,
        baseUnits: mappedUnits(entry.order, mapped),
      };
    });
    function reconcileShipmentBills(
      target: VoucherOrder,
      prior: BillingLink | undefined,
      shipmentAssignments: BillingLink[],
    ) {
      const { order, row, item } = target;
      // The recent preview cannot assign a shipment-sized deduction using an order-wide choice.
      row.candidates = [];
      links.delete(order.orderItemId);
      if (!item || !target.mapping || row.baseUnits === null || order.stockIdentityConflict) return;
      const parts = order.shipments;
      const progress = row.shipments;
      if (!parts || !progress) return;
      const related = knownBills.filter(
        (bill) =>
          bill.date >= saleDay(order.orderDate) &&
          refersTo(bill, order) &&
          bill.lines.some((line) => line.itemExternalId === item.externalId),
      );
      const knownIdentityConflict = knownOrders.some(
        (entry) =>
          entry.accountId === scope.accountId &&
          entry.order.orderItemId === order.orderItemId &&
          (!sameOrderIdentity(entry.order, order) || entry.order.stockIdentityConflict),
      );
      const knownParts = knownOrders
        .filter(
          (entry) =>
            entry.accountId === scope.accountId && entry.order.orderItemId === order.orderItemId,
        )
        .flatMap(({ order: other }) =>
          (other.shipments ?? []).map((part) => shipmentOrder(other, part)),
        );
      if (knownIdentityConflict || !validSplitQuantities(order)) {
        row.status = 'review';
        row.reason =
          'The shipment quantities or identities changed. Refresh the order before matching bills.';
        row.bill = null;
        row.canFindBill = false;
        return;
      }
      if (row.bill && row.status === 'matched' && !shipmentAssignments.length) {
        row.billedQuantity = order.quantity;
        row.remainingBaseUnits = 0;
        for (const shipment of progress) {
          shipment.bill = row.bill;
          shipment.method = prior ? 'seller-confirmed' : 'automatic';
        }
        return;
      }
      const assignedBills = new Set<string>();
      let disputed =
        !!prior ||
        shipmentAssignments.some(
          (link) => !parts.some((part) => part.shipmentId === link.shipmentId),
        );
      let billedQuantity = 0;
      let outstandingUnits = 0;
      let uncertainStatus = false;
      row.bill = null;
      for (const [index, part] of parts.entries()) {
        const current = shipmentOrder(order, part);
        const subtotal = mappedUnits(current, target.mapping)!;
        const savedPart = shipmentAssignments.find((link) => link.shipmentId === part.shipmentId);
        const selected =
          lookup?.orderItemId === order.orderItemId && lookup.shipmentId === part.shipmentId
            ? selectedBills
            : [];
        const earlierBill = evidence.previouslyMatchedShipments
          ?.get(order.orderItemId)
          ?.get(part.shipmentId);
        const forwardSale = isVerifiedSale(current) || hasUnverifiedCourierReturn(current);
        const invoiceCandidates =
          !sharedLedger &&
          usesInvoiceNumber(rule) &&
          part.invoiceNumber &&
          parts.filter((other) => other.invoiceNumber === part.invoiceNumber).length === 1 &&
          (forwardSale || earlierBill)
            ? evidence.bills.filter(
                (bill) =>
                  hasReference(rule, bill, current) &&
                  bill.date >= saleDay(order.orderDate) &&
                  bill.lines.some((line) => line.itemExternalId === item.externalId),
              )
            : [];
        const automatic =
          !savedPart &&
          invoiceCandidates.length === 1 &&
          (forwardSale || invoiceCandidates[0].externalId === earlierBill)
            ? invoiceCandidates[0]
            : undefined;
        const checkedBills = new Set(selected);
        if (automatic) checkedBills.add(automatic);
        const confirmed = savedPart && billsById.get(savedPart.billId);
        if (confirmed) checkedBills.add(confirmed);
        for (const bill of checkedBills) {
          const owner = used.get(billItemKey(bill.externalId, item.externalId));
          const result = inspectVoucher(
            target,
            bill,
            scope,
            rule,
            knownBills,
            knownOrders,
            owner,
            bill === automatic,
            part,
          );
          if (
            prior ||
            related.some((other) =>
              other.lines.some(
                (line) =>
                  line.itemExternalId === item.externalId &&
                  line.unit === item.unit &&
                  line.quantity === row.baseUnits,
              ),
            )
          ) {
            delete result.link;
            result.reason =
              'A whole-order voucher also claims this stock item. Reconcile the bills first.';
          }
          const accepted =
            result.link &&
            (savedPart
              ? bill === confirmed &&
                savedPart.companyId === scope.companyId &&
                savedPart.itemId === result.link.itemId &&
                savedPart.ledgerId === rule.ledgerId &&
                storedProof(savedPart) === result.link.fingerprint
              : bill === automatic);
          if (accepted) {
            progress[index].bill = result.bill;
            progress[index].method = savedPart ? 'seller-confirmed' : 'automatic';
            assignedBills.add(bill.externalId);
            billedQuantity += part.quantity;
          }
          if (selected.includes(bill)) {
            if (savedPart || accepted || (automatic && automatic !== bill)) {
              delete result.link;
              result.reason = 'This shipment already has a bill assignment.';
            }
            voucherMatches.push(result);
          }
        }
        if (!progress[index].bill) {
          if (savedPart || part.invoiceLookup === 'failed') disputed = true;
          const needsStatus =
            !isBillEligible(current) ||
            (hasUnverifiedCourierReturn(current) && !isVerifiedSale(current)) ||
            knownParts.some(
              (observed) =>
                observed.stockShipmentId === part.shipmentId &&
                conflictingBillStatus(current, observed),
            );
          if (needsStatus) uncertainStatus = true;
          const accounted =
            isVerifiedReturn(current) &&
            evidence.accountedShipments?.get(order.orderItemId)?.has(part.shipmentId);
          if (needsStatus || (!isVerifiedCancellation(current) && !accounted))
            outstandingUnits += subtotal;
        }
      }
      // A referenced, unallocated voucher may already have deducted stock. Confirm its shipment
      // before calculating availability. A second voucher cannot reuse a covered shipment.
      if (related.some((bill) => !assignedBills.has(bill.externalId))) disputed = true;
      row.billedQuantity = billedQuantity;
      row.canFindBill =
        !prior && !row.unverifiedShipmentLinks?.length && canFindShipmentBill(order, progress);
      if (disputed || uncertainStatus) {
        row.status = 'review';
        row.reason =
          'Reconcile the shipment quantities and Tally vouchers before using this stock deduction.';
        if (!disputed) lifecycleHolds.set(order.orderItemId, outstandingUnits);
      } else {
        row.remainingBaseUnits = outstandingUnits;
        row.status = billedQuantity === order.quantity ? 'matched' : 'unmatched';
        if (billedQuantity === order.quantity)
          row.reason = 'Every shipment has a verified Tally bill.';
        else if (outstandingUnits === 0)
          row.reason = 'No shipment has an outstanding stock reservation.';
        else
          row.reason = billedQuantity
            ? 'Some shipments still need a Tally bill.'
            : 'No corresponding sales bill found for these shipments.';
      }
    }
    for (const target of voucherOrders) {
      const { order, row, item } = target;
      const shipmentAssignments = assignmentsByShipmentOrder.get(order.orderItemId) ?? [];
      const releaseDetails = (link: BillingLink) => {
        const original = billsById.get(link.billId);
        return {
          manualBillId: link.billId,
          linkToken: fingerprint(link),
          ...(original && { manualBillNumber: original.number, manualBillDate: original.date }),
        };
      };
      const orphaned = shipmentAssignments.filter(
        (link) =>
          link.companyId === scope.companyId &&
          !order.shipments?.some((p) => p.shipmentId === link.shipmentId),
      );
      if (orphaned.length)
        row.unverifiedShipmentLinks = orphaned.map((link) => ({
          shipmentId: link.shipmentId!,
          ...releaseDetails(link),
        }));
      if (order.shipments?.length) {
        row.shipments = order.shipments.map((part) => {
          const { shipmentId, quantity, invoiceNumber } = part;
          const prior = shipmentAssignments.find(
            (link) => link.companyId === scope.companyId && link.shipmentId === shipmentId,
          );
          return {
            shipmentId,
            quantity,
            invoiceNumber,
            ...billingMarketplaceStatus(shipmentOrder(order, part)),
            bill: null,
            ...(prior && releaseDetails(prior)),
          };
        });
      }
      if (evidence.uncheckedVoucherOrders?.has(order.orderItemId)) continue;
      const prior = assigned.get(order.orderItemId);
      const restoring = prior?.companyId === scope.companyId && isInspectedBillLink(prior);
      if (restoring && row.status === 'unmapped') {
        row.status = 'review';
        row.reason = 'The stock mapping for this confirmed voucher changed. Review the assignment.';
      }
      const selections =
        lookup?.orderItemId === order.orderItemId && !lookup.shipmentId ? selectedBills : [];
      const inspectedBills = new Set(selections);
      const savedBill = restoring && billsById.get(prior.billId);
      if (savedBill) inspectedBills.add(savedBill);
      const matchedBill =
        (target.inspectMatchingBill || order.shipments?.length) &&
        row.bill &&
        billsById.get(row.bill.id);
      if (matchedBill) inspectedBills.add(matchedBill);
      for (const bill of inspectedBills) {
        const selected = selections.includes(bill);
        const recorded = restoring && prior.billId === bill.externalId;
        const owner = item && used.get(billItemKey(bill.externalId, item.externalId));
        const result = inspectVoucher(
          target,
          bill,
          scope,
          rule,
          knownBills,
          knownOrders,
          owner,
          bill === matchedBill && !prior,
        );
        if (bill === matchedBill && !result.link) {
          row.status = 'review';
          row.bill = null;
          row.reason = result.reason!;
        }
        if (
          recorded &&
          result.link?.fingerprint === storedProof(prior) &&
          result.link.itemId === prior.itemId &&
          result.link.ledgerId === prior.ledgerId
        ) {
          row.status = 'matched';
          row.reason = 'Confirmed by seller after inspecting the Tally voucher.';
          row.bill = result.bill;
        }
        if (selected) {
          if (prior || shipmentAssignments.length || row.status === 'matched') {
            delete result.link;
            result.reason = 'This order already has a bill assignment.';
          }
          voucherMatches.push(result);
        }
      }
      if (target.inspectMatchingBill) {
        // The recent setup preview cannot confirm a less thoroughly inspected candidate.
        row.candidates = [];
        links.delete(order.orderItemId);
      }
      if (!order.shipments?.length) {
        if (shipmentAssignments.length) {
          row.status = 'review';
          row.reason =
            'Refresh the split shipment details before verifying these bill assignments.';
          row.bill = null;
          row.canFindBill = false;
          row.candidates = [];
          links.delete(order.orderItemId);
        }
        continue;
      }
      reconcileShipmentBills(target, prior, shipmentAssignments);
    }
  }
  return {
    rows: rows
      .filter((row) => requestedOrders.has(row.orderItemId))
      .map((row) => (row.status === 'matched' ? { ...row, canFindBill: false } : row))
      .sort((a, b) => a.orderItemId.localeCompare(b.orderItemId)),
    links: new Map([...links].filter(([orderItemId]) => requestedOrders.has(orderItemId))),
    voucherMatches,
    unverifiedBillItems,
    lifecycleHolds,
  };
}
