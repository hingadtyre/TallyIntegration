import { randomUUID } from 'node:crypto';
import type {
  BillLookup,
  TrackedBillHistory,
  TrackedBillQuery,
} from '../shared/billing-contracts.js';
import {
  billingMarketplaceStatus,
  hasUnverifiedCourierReturn,
  isBillEligible,
  trackedSince,
  isVerifiedCancellation,
  isVerifiedSale,
} from '../shared/stock-coverage.js';
import {
  billItemKey,
  canFindShipmentBill,
  competingInvoiceMessage,
  fingerprint,
  isInspectedBillLink,
  isWholeOrderBillEligible,
  matchBills,
  canMapOrderForBilling,
  mappedUnits,
  shipmentOrder,
  storeReviewedBillLink,
  usesInvoiceNumber,
  type BillingScope,
} from './billing-matcher.js';
import type { BillingService } from './billing-service.js';
import { invalidateReservationDrafts } from './proposals.js';
import {
  stockIdentityToken,
  type CompanyBillEvidence,
  type StockAvailabilityService,
} from './stock-availability.js';
import { mappedSaleItem, mappedSaleListing, stockConfiguration } from './stock-configuration.js';
import {
  trackedBillCheckSignature,
  type ExpandedBillEvidence,
  type TrackedBillingService,
} from './tracked-billing.js';
import type { ScheduledOrderReadBatch } from './scheduled-order-reads.js';
import type { BillingData, BillingLink } from './storage/billing-records.js';
import type { CheckPreviousBills } from './storage/tracked-bill-history.js';
import type { Snapshot } from '../shared/contracts.js';
import type { Store } from './store.js';
import { InputError, requireCompany, requireText } from './validation.js';
import { orderStages, type OrderStage } from '../shared/billing-contracts.js';
import { reviewOrderConflict } from './order-conflict-review.js';

const conflict = (message: string) => new InputError(message, 409);

function trackedBillQuery(input: Record<string, unknown>): TrackedBillQuery {
  const { filter = 'all', stage = 'all', search = '', page = 1 } = input;
  if (typeof stage !== 'string' || !Object.hasOwn(orderStages, stage))
    throw new InputError('Choose a valid fulfilment stage.');
  if (
    filter !== 'all' &&
    filter !== 'unresolved' &&
    filter !== 'billed' &&
    filter !== 'actionable' &&
    filter !== 'waiting'
  )
    throw new InputError('Choose a valid order filter.');
  if (typeof search !== 'string') throw new InputError('Enter an order, shipment or bill number.');
  if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1)
    throw new InputError('Choose a valid page number.');
  function day(value: unknown) {
    if (value === undefined) return undefined;
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
      const date = new Date(value + 'T00:00:00Z');
      if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value)
        return value;
    }
    throw new InputError('Choose a valid calendar date.');
  }
  const fromDay = day(input.fromDay);
  const toDay = day(input.toDay);
  if (fromDay && toDay && fromDay > toDay)
    throw new InputError('Choose an end date on or after the start date.');
  return { filter, stage: stage as OrderStage, search: search.trim(), page, fromDay, toDay };
}

type Search = BillingScope & {
  orderItemId: string;
  shipmentId?: string;
  billNumber: string;
  previewId?: string;
};
type Review = { id: string; search: Search; expires: number; evidence: string };

function billDecisions(data: BillingData, scope: BillingScope) {
  return fingerprint([
    data.rules.filter((r) => r.companyId === scope.companyId),
    data.links.filter((l) => l.companyId === scope.companyId || l.accountId === scope.accountId),
  ]);
}

function invalidateBillStock(state: Snapshot, link: BillingLink) {
  const item = state.items.find(
    (i) => i.companyId === link.companyId && i.externalId === link.itemId,
  );
  if (item) invalidateReservationDrafts(state, new Set([item.id]));
}

/** Saved orders can still be checked against readable books. A different
 * voucher or shipment assignment invalidates the old match, even when the
 * replacement also matches the order number and quantity. */
function previousBillCheck(expanded: ExpandedBillEvidence, accountId: string): CheckPreviousBills {
  const { orders, ctx } = expanded.evidence;
  const selected = new Map<string, (typeof orders)[number]>();
  const otherClaims = new Set<string>();
  for (const row of orders) {
    if (row.accountId === accountId) {
      selected.set(row.order.orderItemId, row);
      continue;
    }
    if (!row.itemId) continue;
    const item = ctx.items.get(row.itemId);
    if (!item) continue;
    if (row.match) otherClaims.add(billItemKey(row.match.bill.id, item.externalId));
    for (const part of row.result.shipments ?? [])
      if (part.bill) otherClaims.add(billItemKey(part.bill.id, item.externalId));
  }
  return (orderItemId, previous) => {
    const sale = selected.get(orderItemId);
    if (!sale?.itemId) return false;
    const item = ctx.items.get(sale.itemId);
    if (!item) return false;
    if (expanded.unreadableBills.has(accountId))
      return !previous.some(
        (bill) => bill.billId && otherClaims.has(billItemKey(bill.billId, item.externalId)),
      );
    if (sale.result.status !== 'matched' || expanded.uncheckedItems.has(sale.itemId)) return false;
    const matches = sale.match
      ? [{ ...sale.match, shipmentId: undefined }]
      : (sale.result.shipments?.filter((part) => part.bill) ?? []);
    return (
      matches.length === previous.length &&
      previous.every((saved) =>
        matches.some(
          ({ bill, method, shipmentId }) =>
            bill &&
            saved.billId === bill.id &&
            saved.number === bill.number &&
            saved.date === bill.date &&
            saved.method === method &&
            saved.shipmentId === shipmentId,
        ),
      )
    );
  };
}

function trackedOrders(
  evidence: CompanyBillEvidence,
  scope: BillingScope,
  expanded?: ExpandedBillEvidence,
): TrackedBillHistory {
  const { ctx } = evidence;
  const linksByOrder = new Map<string, BillingLink[]>();
  for (const link of ctx.billing.links) {
    if (link.companyId !== scope.companyId || link.accountId !== scope.accountId) continue;
    const links = linksByOrder.get(link.orderItemId) ?? [];
    links.push(link);
    linksByOrder.set(link.orderItemId, links);
  }
  const vouchers = new Map(
    evidence.vouchers.get(scope.accountId)?.map((bill) => [bill.externalId, bill]),
  );
  const history: TrackedBillHistory = {
    orders: [],
    billed: [],
    ...(expanded && { check: expanded.check }),
  };
  const failed = expanded?.failedGroups.get(scope.accountId);
  const rule = ctx.rules.find((candidate) => candidate.accountId === scope.accountId);
  for (const { accountId, itemId, order, result, match } of evidence.orders) {
    if (
      accountId !== scope.accountId ||
      (itemId && ctx.items.get(itemId)?.companyId !== scope.companyId)
    )
      continue;
    const identity = {
      orderItemId: order.orderItemId,
      orderId: order.orderId,
      orderDate: order.orderDate,
      sku: order.sku,
    };
    const groups = expanded?.groupsByOrder.get(order.orderItemId);
    const tallyIssue = expanded?.unreadableBills.has(accountId)
      ? expanded.check.billingIssue
      : undefined;
    // Legacy stock receipts did not distinguish standard from self-ship.
    const checked =
      !tallyIssue &&
      (groups?.size
        ? expanded!.observed.has(order.orderItemId) ||
          [...groups].every((group) => !failed?.has(group))
        : !failed?.has('standard') && !failed?.has('selfShip'));
    const orderLinks = linksByOrder.get(order.orderItemId) ?? [];
    const saved = orderLinks.find((link) => !link.shipmentId);
    const hasShipmentBill = result.shipments?.some((s) => s.bill !== null);
    const requiresVoucherCheck =
      hasShipmentBill ||
      orderLinks.some(isInspectedBillLink) ||
      !isVerifiedSale(order) ||
      hasUnverifiedCourierReturn(order);
    const incompleteClaimCheck =
      expanded &&
      requiresVoucherCheck &&
      (match?.method === 'seller-confirmed' ||
      result.shipments?.some((s) => s.method === 'seller-confirmed')
        ? !expanded.check.complete
        : expanded.failedGroups.size > 0 || expanded.unreadableBills.size > 0);
    const uncheckedClaim =
      (result.status === 'matched' || hasShipmentBill) &&
      ((itemId && expanded?.uncheckedItems.get(itemId)) ||
        (incompleteClaimCheck &&
          'Retry the incomplete fulfilment checks to verify the Tally bill and competing orders.'));
    // The order search can succeed while its invoice lookup fails. Keep the
    // prior reference for that review without hiding independently verified bills.
    const invoiceCheckIncomplete =
      expanded?.check.complete === false &&
      result.status === 'review' &&
      !order.stockIdentityConflict &&
      (result.reason.endsWith(competingInvoiceMessage) ||
        (((rule && usesInvoiceNumber(rule)) || orderLinks.some(isInspectedBillLink)) &&
          ((order.invoiceLookup === 'failed' && isBillEligible(order)) ||
            order.shipments?.some(
              (part) =>
                part.invoiceLookup === 'failed' && isBillEligible(shipmentOrder(order, part)),
            ))));
    const stockGroup = groups?.size
      ? [...groups].every((group) => group === 'standard' || group === 'selfShip')
      : expanded?.stockOrders.has(order.orderItemId);
    const billingOnly =
      expanded &&
      (result.status === 'reserved' || result.reviewHoldUnits !== undefined) &&
      (!expanded.stockOrders.has(order.orderItemId) ||
        !mappedSaleItem(ctx, accountId, order) ||
        !stockGroup);
    if (checked && !uncheckedClaim && result.status === 'matched' && match)
      history.billed.push({ ...identity, ...match });
    const shipments = result.shipments?.map((shipment) => {
      if (!checked || uncheckedClaim) return { ...shipment, bill: null, method: undefined };
      if (shipment.bill && shipment.method && !match) {
        history.billed.push({
          ...identity,
          shipmentId: shipment.shipmentId,
          bill: shipment.bill,
          method: shipment.method,
        });
      }
      return shipment;
    });
    const unverifiedShipmentLinks = orderLinks.flatMap((link) => {
      if (!link.shipmentId || shipments?.some((s) => s.shipmentId === link.shipmentId)) return [];
      const voucher = vouchers.get(link.billId);
      return [
        {
          shipmentId: link.shipmentId,
          manualBillId: link.billId,
          linkToken: fingerprint(link),
          ...(voucher && { manualBillNumber: voucher.number, manualBillDate: voucher.date }),
        },
      ];
    });
    const bill = saved && vouchers.get(saved.billId);
    const stockMapping =
      !expanded ||
      (expanded.stockCoverageFrom && trackedSince(order, expanded.stockCoverageFrom) && stockGroup);
    const item = itemId && ctx.items.get(itemId);
    const observed = expanded?.observed.has(order.orderItemId);
    const returnReceipt =
      result.returnReceipt &&
      expanded?.check.complete &&
      observed &&
      stockMapping &&
      itemId &&
      !expanded.uncheckedItems.has(itemId) &&
      mappedSaleItem(ctx, accountId, order) &&
      result.returnReceipt;
    const units = mappedUnits(
      order,
      mappedSaleListing(ctx, accountId, order, 'billing') ?? undefined,
    );
    const knownQuantity = !!item && units !== null;
    const reservedUnits = result.reviewHoldUnits ?? result.remainingBaseUnits ?? result.baseUnits;
    const canFindBill =
      checked &&
      expanded?.check.complete !== false &&
      !uncheckedClaim &&
      !(itemId && expanded?.uncheckedItems.has(itemId)) &&
      !saved &&
      !match &&
      !unverifiedShipmentLinks.length &&
      knownQuantity &&
      (shipments ? canFindShipmentBill(order, shipments) : isWholeOrderBillEligible(order));
    // A forward sale can progress from packed to delivered during a Tally outage.
    // Compare its identity and bill assignments, not its changing delivery timestamp.
    const stockIdentity =
      knownQuantity && isWholeOrderBillEligible(order)
        ? stockIdentityToken(ctx, accountId, order, item, units, 'billing')
        : null;
    const billMatchContext = stockIdentity
      ? fingerprint([
          stockIdentity,
          order.stockShipmentId,
          order.invoiceNumber,
          isVerifiedCancellation(order),
          !!order.stockReturnObserved,
          !!order.stockCancelledReturn,
          order.shipments
            ?.map((part) => [
              part.shipmentId,
              part.quantity,
              part.invoiceNumber,
              part.stockDisposition === 'cancelled',
              !!part.stockReturnObserved,
            ])
            .sort(),
        ])
      : null;
    history.orders.push({
      ...identity,
      ...(order.outstandingFrom && { earlierShipment: true }),
      ...(order.stockReplacement && { replacement: true }),
      billMatchContext,
      ...((!checked || uncheckedClaim || invoiceCheckIncomplete) && { billCheckIncomplete: true }),
      ...(checked &&
        !uncheckedClaim &&
        !order.stockIdentityConflict &&
        result.reviewHoldUnits !== undefined && { waitingForMarketplace: true }),
      ...(isVerifiedCancellation(order) && { verifiedCancellation: true }),
      ...(checked &&
        expanded?.check.complete !== false &&
        order.stockIdentityConflict && { canReviewConflict: true }),
      ...(order.stockShipmentId && { shipmentId: order.stockShipmentId }),
      ...(!order.shipments && order.invoiceNumber && { invoiceNumber: order.invoiceNumber }),
      ...(unverifiedShipmentLinks.length && { unverifiedShipmentLinks }),
      ...(shipments && {
        quantity: order.quantity,
        shipments,
        ...(!uncheckedClaim &&
          checked && {
            billedQuantity: result.billedQuantity,
            remainingBaseUnits: result.remainingBaseUnits,
          }),
      }),
      ...billingMarketplaceStatus(order),
      ...(expanded && !observed && { savedOnly: true }),
      ...(checked &&
        !billingOnly &&
        !uncheckedClaim &&
        !(itemId && expanded?.uncheckedItems.has(itemId)) &&
        (result.status === 'reserved' || result.reviewHoldUnits !== undefined) &&
        item &&
        reservedUnits && { reserved: { quantity: reservedUnits, unit: item.unit } }),
      ...(returnReceipt && { returnReceipt }),
      ...(groups?.size === 1 && { fulfilment: [...groups][0] }),
      ...(checked &&
        !orderLinks.length &&
        result.status === 'unmapped' &&
        canMapOrderForBilling(order) &&
        order.sku &&
        order.listingId &&
        order.locationId && {
          mapping: {
            listingId: order.listingId,
            location: order.locationId,
            purpose: stockMapping && isVerifiedSale(order) ? 'stock' : 'billing',
          },
        }),
      status:
        !checked || uncheckedClaim || result.status === 'review'
          ? 'review'
          : billingOnly
            ? 'unmatched'
            : result.status,
      reason:
        tallyIssue ??
        (!checked
          ? 'The current fulfilment check is incomplete. Retry to verify this saved order.'
          : uncheckedClaim
            ? uncheckedClaim
            : expanded && !order.locationId
              ? 'The marketplace did not provide the location needed to verify the listing. Check the order location in the seller account, then refresh tracked orders.'
              : expanded && (!order.listingId || !order.sku)
                ? 'Check the listing ID and seller SKU for this order in the seller account, then refresh tracked orders.'
                : result.status === 'unmapped' && !canMapOrderForBilling(order)
                  ? 'Verify the sale status and listing identity in the seller account before mapping this order.'
                  : billingOnly && !hasShipmentBill
                    ? result.status === 'review'
                      ? 'Verify the sale, return or cancellation status for this order.'
                      : 'No verified Tally bill was found for this sale.'
                    : expanded && result.status === 'cancelled'
                      ? 'The marketplace confirmed this order was cancelled before dispatch.'
                      : result.reason),
      canFindBill,
      ...(saved && { manualBillId: saved.billId, linkToken: fingerprint(saved) }),
      ...(bill && { manualBillNumber: bill.number, manualBillDate: bill.date }),
    });
  }
  history.orders.sort(
    (a, b) => b.orderDate.localeCompare(a.orderDate) || a.orderItemId.localeCompare(b.orderItemId),
  );
  history.billed.sort(
    (a, b) =>
      b.orderDate.localeCompare(a.orderDate) ||
      a.orderId.localeCompare(b.orderId) ||
      a.orderItemId.localeCompare(b.orderItemId),
  );
  return history;
}

function inspectBill(
  evidence: CompanyBillEvidence,
  search: Search,
  expanded?: ExpandedBillEvidence,
) {
  const { ctx, coverage } = evidence;
  const rule = ctx.rules.find((r) => r.accountId === search.accountId);
  if (!rule) throw conflict('Confirm bill matching for this company and seller first.');
  const target = evidence.orders.find(
    (e) => e.accountId === search.accountId && e.order.orderItemId === search.orderItemId,
  );
  if (!target || (target.itemId && ctx.items.get(target.itemId)?.companyId !== search.companyId))
    throw conflict(
      'This order item could not be verified for this seller and company in the reviewed period.',
    );
  const item = target.itemId ? ctx.items.get(target.itemId) : undefined;
  const part = search.shipmentId
    ? target.order.shipments?.find((s) => s.shipmentId === search.shipmentId)
    : undefined;
  if (search.shipmentId && !part)
    throw conflict('This shipment is no longer verified on this order. Refresh tracked orders.');
  const selectedOrder = part ? shipmentOrder(target.order, part) : target.order;
  if (!item || !isWholeOrderBillEligible(selectedOrder)) throw conflict(target.result.reason);
  const incomplete = expanded?.check.complete === false;
  const uncheckedClaim = expanded?.uncheckedItems.get(item.id);
  const alreadyAssigned =
    target.match ||
    target.result.shipments?.some(
      (shipment) => shipment.bill && (!part || shipment.shipmentId === part.shipmentId),
    );
  const { rows, voucherMatches } = matchBills(
    { companyId: search.companyId, accountId: search.accountId },
    rule,
    {
      orders: coverage.orders.filter((e) => e.accountId === search.accountId).map((e) => e.order),
      bills: evidence.vouchers.get(search.accountId) ?? [],
      knownOrders: coverage.orders,
      knownBills: [...evidence.vouchers.values()].flat(),
    },
    ctx.billing,
    ctx.state,
    ctx.market.listings,
    search,
  );
  const row = rows.find((r) => r.orderItemId === search.orderItemId);
  if (!row || row.baseUnits === null)
    throw conflict('Verify the stock item, pickup location and Set of for this order first.');
  const expectedReference = rule.field === 'manual' ? null : selectedOrder[rule.reference];
  const itemNames = new Map(
    ctx.state.items
      .filter((i) => i.companyId === search.companyId)
      .map((i) => [i.externalId, i.name]),
  );
  const links = new Map<string, BillingLink>();
  const bills = voucherMatches
    .sort((a, b) => a.bill.id.localeCompare(b.bill.id))
    .map((m) => {
      const issue =
        m.reason ??
        uncheckedClaim ??
        (incomplete
          ? 'Retry the incomplete fulfilment checks before confirming a bill. Another order could claim it.'
          : alreadyAssigned
            ? 'This order already has a bill assignment.'
            : null);
      if (!issue && m.link) links.set(m.bill.id, m.link);
      return {
        ...m.bill,
        recordedReference: m.actualReference,
        referenceMismatch:
          !!expectedReference && !!m.actualReference?.trim() && !m.referenceMatches,
        lines: [...m.lines]
          .sort((a, b) => a.itemExternalId.localeCompare(b.itemExternalId))
          .map((line) => ({
            itemName: itemNames.get(line.itemExternalId) ?? line.itemExternalId,
            unit: line.unit,
            quantity: line.quantity,
          })),
        issue,
      };
    });
  const result: Omit<BillLookup, 'reviewId'> = {
    orderItemId: row.orderItemId,
    ...(part && { shipmentId: part.shipmentId }),
    orderId: row.orderId,
    orderDate: target.order.orderDate,
    ...billingMarketplaceStatus(selectedOrder),
    sku: row.sku,
    ledgerName: rule.ledgerName,
    itemName: item.name,
    unit: item.unit,
    baseUnits: part
      ? mappedUnits(
          selectedOrder,
          mappedSaleListing(ctx, search.accountId, target.order, 'billing') ?? undefined,
        )
      : row.baseUnits,
    expectedReference,
    field: rule.field,
    bills,
  };
  const version = fingerprint([
    { ...result, statusVerifiedAt: undefined },
    [...links],
    ctx.signature,
    ctx.reviewState,
    evidence.trackingFrom,
    billDecisions(ctx.billing, search),
  ]);
  return { result, links, version };
}

export class BillLookupService {
  private readonly reviews = new Map<string, Review>();
  private readonly conflictReviews = new Map<
    string,
    { token: string; version: string; expires: number }
  >();
  constructor(
    private readonly store: Store,
    private readonly availability: StockAvailabilityService,
    private readonly billing: BillingService,
    private readonly tracked?: TrackedBillingService,
  ) {}

  invalidate(accountId: string) {
    this.tracked?.invalidate(accountId);
    for (const [key, review] of this.reviews) {
      if (review.search.accountId === accountId) this.reviews.delete(key);
    }
  }

  private async check(search: Search) {
    const previewStart = () =>
      search.previewId
        ? this.billing.previewStartForOrder(
            search,
            search.previewId,
            search.orderItemId,
            search.shipmentId,
          )
        : undefined;
    const previewFrom = previewStart();
    const expanded =
      this.tracked && (previewFrom || this.store.readBillingTrackingStart(search.companyId))
        ? await this.tracked.check(search, {}, { previewFrom })
        : undefined;
    const evidence =
      expanded?.evidence ??
      (await this.availability.readBillEvidence(
        search.companyId,
        search.accountId,
        search.orderItemId,
        previewFrom,
      ));
    previewStart();
    const match = inspectBill(evidence, search, expanded);
    evidence.verify();
    return { evidence, match };
  }

  async command(
    path: string,
    input: Record<string, unknown>,
    accountId: string,
    batch?: ScheduledOrderReadBatch,
  ) {
    const state = this.store.read();
    const { id: companyId } = requireCompany(state, input.companyId);
    const scope = { companyId, accountId };
    const key = JSON.stringify([companyId, accountId]);
    if (path === '/api/billing/review-order-conflict') {
      const orderItemId = requireText(input.orderItemId, 'Order item');
      if (!this.tracked) throw conflict('Tracked order checks are unavailable.');
      const preview = input.reviewToken === undefined && input.confirmed === undefined;
      const currentReview = () => {
        const saved = this.conflictReviews.get(key);
        if (
          !saved ||
          input.confirmed !== true ||
          saved.token !== input.reviewToken ||
          Date.now() >= saved.expires
        )
          throw conflict('This review expired or changed. Review the order conflict again.');
        return saved;
      };
      if (!preview) currentReview();
      const review = await reviewOrderConflict(this.store, this.tracked, scope, orderItemId);
      if (preview) {
        const token = randomUUID();
        this.conflictReviews.set(key, {
          token,
          version: review.version,
          expires: Date.now() + 600_000,
        });
        return { ...review.result, reviewToken: token };
      }
      if (currentReview().version !== review.version)
        throw conflict('The order or setup changed. Review the conflict again before confirming.');
      review.save();
      this.conflictReviews.delete(key);
      this.billing.invalidate(accountId);
      return { saved: true };
    }
    if (
      path === '/api/billing/open-returns' ||
      path === '/api/billing/lookup-order' ||
      path === '/api/billing/pickup-count'
    ) {
      if (!this.tracked) throw new InputError('Marketplace order lookups are unavailable.', 502);
      if (path.endsWith('/open-returns')) return this.tracked.openReturns(scope);
      return this.tracked.lookup(scope, input, path.endsWith('/pickup-count'));
    }
    if (
      path === '/api/billing/tracked-bills' ||
      path === '/api/billing/tracked-page' ||
      path === '/api/billing/tracked-refresh'
    ) {
      const trackingFrom = this.store.readBillingTrackingStart(companyId);
      const billing = this.store.readBilling();
      if (
        !trackingFrom ||
        !billing.rules.some((r) => r.companyId === companyId && r.accountId === accountId)
      ) {
        if (
          path !== '/api/billing/tracked-bills' ||
          input.retryGroup !== undefined ||
          input.checkId !== undefined
        )
          throw conflict('The billing scope changed. Refresh tracked orders.');
        return { orders: [], billed: [] } satisfies TrackedBillHistory;
      }
      if (path === '/api/billing/tracked-page') {
        const query = trackedBillQuery(input);
        const ctx = stockConfiguration(state, this.store.readMarketplace(), billing, companyId);
        return this.store.readTrackedBillPage(
          companyId,
          accountId,
          trackedBillCheckSignature(ctx, trackingFrom),
          query,
        );
      }
      if (this.tracked) {
        const expanded = await this.tracked.check(scope, input, undefined, batch);
        const history = trackedOrders(expanded.evidence, scope, expanded);
        expanded.evidence.verify();
        this.store.saveTrackedBillHistory(
          companyId,
          accountId,
          trackedBillCheckSignature(expanded.evidence.ctx, expanded.check.from),
          history,
          expanded.check.complete ? undefined : previousBillCheck(expanded, accountId),
        );
        return path === '/api/billing/tracked-refresh' ? { saved: true } : history;
      }
      if (path === '/api/billing/tracked-refresh')
        throw new InputError('Tracked order checks are unavailable.', 503);
      const evidence = await this.availability.readBillEvidence(companyId, accountId);
      return trackedOrders(evidence, scope);
    }
    const orderItemId = requireText(input.orderItemId, 'Order item');
    const shipmentId =
      input.shipmentId === undefined ? undefined : requireText(input.shipmentId, 'Shipment');
    if (path === '/api/billing/find-bill') {
      const billNumber = requireText(input.billNumber, 'Tally bill number');
      const previewId =
        input.previewId === undefined ? undefined : requireText(input.previewId, 'Billing preview');
      const search = { ...scope, orderItemId, shipmentId, billNumber, previewId };
      const { match } = await this.check(search);
      const reviewId = randomUUID();
      this.reviews.set(key, {
        id: reviewId,
        search,
        expires: Date.now() + 600_000,
        evidence: match.version,
      });
      return { reviewId, ...match.result } satisfies BillLookup;
    }
    const billId = requireText(input.billId, 'Sales bill');
    if (path === '/api/billing/release-bill') {
      const linkToken = requireText(input.linkToken, 'Saved bill match');
      this.store.updateBilling((data, state) => {
        const saved = data.links.find(
          (l) =>
            l.companyId === companyId &&
            l.accountId === accountId &&
            l.orderItemId === orderItemId &&
            l.shipmentId === shipmentId,
        );
        if (!saved || saved.billId !== billId || fingerprint(saved) !== linkToken)
          throw conflict('This bill match changed. Refresh the order before releasing it.');
        data.links = data.links.filter((l) => l !== saved);
        invalidateBillStock(state, saved);
      });
    } else if (path === '/api/billing/link-bill') {
      const currentReview = () => {
        const review = this.reviews.get(key);
        if (
          !review ||
          review.id !== input.reviewId ||
          review.search.orderItemId !== orderItemId ||
          review.search.shipmentId !== shipmentId ||
          Date.now() >= review.expires
        )
          throw conflict('This bill review expired or changed. Find the bill again.');
        return review;
      };
      const { match, evidence } = await this.check(currentReview().search);
      if (match.version !== currentReview().evidence)
        throw conflict('The order, bill or its claims changed. Find the bill again.');
      const link = match.links.get(billId);
      const candidate = match.result.bills.find((b) => b.id === billId);
      if (!link || !candidate || candidate.issue)
        throw conflict(candidate?.issue ?? 'Choose an eligible bill from this review.');
      if (candidate.referenceMismatch && input.acceptReferenceMismatch !== true)
        throw conflict('Confirm the different Tally reference before linking this bill.');
      evidence.verify();
      this.store.updateBilling((data, state) => {
        if (billDecisions(data, scope) !== billDecisions(evidence.ctx.billing, scope))
          throw conflict('A billing decision changed. Find the bill again.');
        data.links.push(storeReviewedBillLink(link, randomUUID()));
        invalidateBillStock(state, link);
      });
    } else {
      throw new InputError('Unknown bill review action.', 404);
    }
    this.reviews.delete(key);
    this.billing.invalidate(accountId);
    return { saved: true };
  }
}
