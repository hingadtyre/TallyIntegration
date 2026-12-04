import type { FlipkartBillingOrder } from '../adapters/flipkart-billing.js';
import type { OrderConflictReview } from '../shared/billing-contracts.js';
import type { StockCoverageOrder } from '../shared/stock-coverage.js';
import { fingerprint, shipmentOrder, type BillingScope } from './billing-matcher.js';
import { mergeBillingObservations, preservesConflictHistory } from './stock-availability.js';
import { conflictStockItems } from './stock-configuration.js';
import type { Store } from './store.js';
import type { TrackedBillingService } from './tracked-billing.js';
import { InputError } from './validation.js';

const hold = (message: string) => new InputError(message, 409);

function destination(order: FlipkartBillingOrder) {
  const { listingId, sku, locationId } = order;
  return { listingId, sku, locationId };
}

function parts(order: FlipkartBillingOrder) {
  return order.shipments?.map((part) => shipmentOrder(order, part)) ?? [order];
}

// A read timestamp changes on every request. The shipment, status, invoice and deductions
// are the evidence the seller approves and must still match at confirmation.
function evidenceVersion(value: unknown) {
  return fingerprint(
    JSON.stringify(value, (key, v: unknown) => (key === 'statusVerifiedAt' ? undefined : v)),
  );
}

function compatibleHistory(
  saved: StockCoverageOrder,
  fresh: FlipkartBillingOrder,
  hasBillLink: boolean,
) {
  const sameItem =
    saved.orderId === fresh.orderId &&
    saved.sku === fresh.sku &&
    saved.listingId === fresh.listingId &&
    saved.locationId === fresh.locationId &&
    Date.parse(saved.orderDate) === Date.parse(fresh.orderDate);
  const sameShape =
    sameItem &&
    saved.quantity === fresh.quantity &&
    fingerprint(parts(saved).map((p) => [p.stockShipmentId, p.quantity])) ===
      fingerprint(parts(fresh).map((p) => [p.stockShipmentId, p.quantity]));
  if (
    (hasBillLink ||
      saved.sellableReturnToken ||
      saved.verifiedDeduction ||
      saved.billingDeduction ||
      saved.verifiedShipmentDeductions?.length ||
      saved.billingShipmentDeductions?.length) &&
    !sameShape
  )
    return false;
  return (
    !saved.stockReconciliationRequired &&
    !saved.stockReturnConflict &&
    preservesConflictHistory(saved, fresh)
  );
}

export async function reviewOrderConflict(
  store: Store,
  tracked: TrackedBillingService,
  scope: BillingScope,
  orderItemId: string,
) {
  const { companyId, accountId } = scope;
  const check = await tracked.check(scope, {}, { conflictOrderItemId: orderItemId });
  const { ctx, coverage, verify } = check.evidence;
  if (!check.check.complete || !check.conflictObservations?.length)
    throw hold('Refresh the complete order and bill checks before reviewing this conflict.');
  const fulfilment = check.conflictObservations[0].group;
  if (!check.conflictObservations.every((row) => row.group === fulfilment))
    throw hold(
      'Flipkart reports different fulfilment types for this order. Check the order in Seller Hub.',
    );
  const observed = mergeBillingObservations(
    { ...coverage, orders: [] },
    accountId,
    check.conflictObservations.map((row) => row.order),
    ctx,
  );
  const fresh = observed[0]?.order;
  if (observed.length !== 1 || !fresh || fresh.stockIdentityConflict || !fresh.locationId)
    throw hold(
      'Flipkart still reports conflicting order details. Check the order and pickup in Seller Hub.',
    );

  const exact = await tracked.lookup(scope, { orderId: fresh.orderId }, false);
  verify();
  if (!('items' in exact)) throw hold('The exact order could not be verified.');
  const matching = exact.items.filter((item) => item.orderItemId === orderItemId);
  const shipments = parts(fresh);
  if (matching.some((item) => !item.listingId || !item.fulfilment))
    throw hold(
      'Flipkart did not verify the listing and fulfilment type for every shipment. Check the order in Seller Hub.',
    );
  if (
    matching.length !== shipments.length ||
    shipments.some(
      (part) =>
        !part.stockShipmentId ||
        !matching.some(
          (item) =>
            item.shipmentId === part.stockShipmentId &&
            item.listingId === fresh.listingId &&
            item.fulfilment === fulfilment &&
            item.sku === fresh.sku &&
            item.locationId === fresh.locationId &&
            item.quantity === part.quantity &&
            item.marketplaceHold === part.marketplaceHold &&
            Date.parse(item.orderDate) === Date.parse(fresh.orderDate) &&
            item.marketplaceStatus === (part.marketplaceStatus ?? null),
        ),
    )
  )
    throw hold('The shipment search and exact order disagree. Refresh and review the order again.');

  const stockCoverage = store.readStockCoverage(companyId);
  const journals = {
    stock: stockCoverage?.orders.find(
      (row) => row.accountId === accountId && row.order.orderItemId === orderItemId,
    )?.order,
    billing: store.readBillingOrders(companyId, accountId, '0001-01-01', '9999-12-31', orderItemId),
  };
  const saved = [
    ...(journals.stock ? [journals.stock] : []),
    ...journals.billing.map((row) => row.order),
  ];
  if (
    !saved.some((order) => order.stockIdentityConflict) &&
    !check.evidence.orders.some(
      (row) =>
        row.accountId === accountId &&
        row.order.orderItemId === orderItemId &&
        row.order.stockIdentityConflict,
    )
  )
    throw hold('This order no longer has a conflict. Refresh tracked orders.');
  const sources = new Map<string, ReturnType<typeof destination>>();
  for (const order of [...saved, fresh]) {
    for (const source of [destination(order), ...(order.stockConflictDestinations ?? [])])
      sources.set(JSON.stringify([source.listingId, source.sku, source.locationId]), source);
  }
  const stockConflictDestinations = [...sources.values()];
  const itemIds = conflictStockItems(ctx, accountId, {
    ...fresh,
    stockIdentityConflict: true,
    stockConflictDestinations,
  });
  if (!itemIds)
    throw hold('Verify the pickup for each saved stock source before reviewing this order.');
  const stockFulfilment = fulfilment === 'standard' || fulfilment === 'selfShip';
  const hasBillLink = ctx.billing.links.some(
    (link) =>
      link.companyId === companyId &&
      link.accountId === accountId &&
      link.orderItemId === orderItemId,
  );
  const retainsHold =
    (!!journals.stock && !stockFulfilment) ||
    saved.some((old) => !compatibleHistory(old, fresh, hasBillLink));
  const result: Omit<OrderConflictReview, 'reviewToken'> = {
    sku: fresh.sku,
    location: fresh.locationId,
    quantity: fresh.quantity,
    shipments: shipments.map((part) => ({
      shipmentId: part.stockShipmentId!,
      quantity: part.quantity,
      status: part.marketplaceStatus ?? 'Status unavailable',
      ...(part.marketplaceHold && { marketplaceHold: true }),
    })),
    savedDestinations: stockConflictDestinations.map((d) => ({
      listingId: d.listingId,
      sku: d.sku,
      location: d.locationId,
    })),
    stockItems: itemIds.map((id) => ctx.items.get(id)!.name),
    retainsHold,
  };
  const version = evidenceVersion([
    scope,
    orderItemId,
    result,
    fulfilment,
    fresh,
    journals,
    stockCoverage?.signature,
    ctx.signature,
    ctx.reviewState,
    check.check.from,
    [...check.evidence.vouchers],
  ]);
  const save = () => {
    verify();
    store.resolveOrderConflict(
      companyId,
      accountId,
      orderItemId,
      journals,
      (old) => {
        if (retainsHold) return { ...old, stockIdentityConflict: true, stockConflictDestinations };
        // Preserve the local stock journal's own receipts. Their identity tokens are
        // verified through the normal stock and bill calculation before releasing units.
        const corrected: StockCoverageOrder = { ...fresh };
        for (const key of [
          'firstStockObservedAt',
          'firstSeenUnmapped',
          'stockSyncQueued',
          'sellableReturnToken',
          'verifiedDeduction',
          'billingDeduction',
          'verifiedShipmentDeductions',
          'billingShipmentDeductions',
        ] as const)
          if (old[key] !== undefined) Object.assign(corrected, { [key]: old[key] });
        return corrected;
      },
      itemIds,
      `Reviewed order item ${orderItemId} (${fresh.sku}), ${fresh.quantity} listing units. ${retainsHold ? 'Affected stock still needs reconciliation.' : 'Confirmed the current shipments.'}`,
    );
    tracked.invalidate(accountId, companyId);
  };
  return { result, version, save };
}
