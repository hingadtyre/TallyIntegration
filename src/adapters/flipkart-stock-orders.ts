import { isDeepStrictEqual } from 'node:util';
import type { FlipkartBillingOrder as Order } from './flipkart-billing.js';

export interface ExactStockLine {
  order: Order;
  courierReturn: boolean;
  omitted: boolean;
  beforePickup: boolean;
  dispatched: boolean;
}

type ReturnRecord = Record<string, unknown>;
type Read = (url: string) => Promise<unknown>;
const returnsUrl = 'https://api.flipkart.net/sellers/v2/returns';
const pageKeys = new Set(['next_token', 'nextToken', 'page', 'offset', 'pageToken']);
const returnFilters = new Set(['source', 'createdAfter', 'createdBefore']);

function invalid(): never {
  throw new Error('Incomplete Flipkart return evidence.');
}

function record(value: unknown): ReturnRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as ReturnRecord;
}

// Return shipments have their own shipment IDs and dates. Read both sources to
// completion and join by the forward order item, never by a tracking number.
export async function readReturns(
  read: Read,
  from: string,
  to: string,
  wanted?: Set<string>,
  discover?: (row: ReturnRecord) => void,
  sources = ['customer_return', 'courier_return'],
) {
  const results = new Map<string, ReturnRecord[]>();
  const seen = new Set<string>();
  async function readRange(
    source: string,
    from: string,
    to: string,
  ): Promise<Map<string, ReturnRecord>> {
    const rows = new Map<string, ReturnRecord>();
    const filters = { source, createdAfter: from, createdBefore: to };
    let url = new URL(returnsUrl);
    url.search = new URLSearchParams(filters).toString();
    for (;;) {
      if (seen.has(url.href) || seen.size >= 100) invalid();
      seen.add(url.href);
      const page = record(await read(url.href));
      if (
        !Array.isArray(page.returnItems) ||
        page.returnItems.length > 25 ||
        typeof page.hasMore !== 'boolean' ||
        (page.hasMore && !page.returnItems.length)
      )
        invalid();
      for (const value of page.returnItems) {
        const row = record(value);
        const id = row.orderItemId;
        if (typeof id !== 'string' || !id.trim() || row.type !== source) invalid();
        discover?.(row);
        if (typeof row.returnId !== 'string' || !row.returnId.trim() || rows.has(row.returnId))
          invalid();
        rows.set(row.returnId, row);
      }
      if (!page.hasMore) {
        if (page.nextUrl) invalid();
        break;
      }
      if (typeof page.nextUrl !== 'string' || page.nextUrl.length > 4096) invalid();
      // Flipkart's path cursor can repeat a row while skipping a different one.
      // Re-query overlapping date ranges. Never use the cursor as a destination.
      if (/^\/returns\/search\/[A-Za-z0-9_+=/-]+$/u.test(page.nextUrl)) {
        const start = Date.parse(from);
        const end = Date.parse(to);
        if (end - start <= 86_400_000) invalid();
        const middle = new Date(Math.floor((start + end) / 2)).toISOString();
        const older = await readRange(source, from, middle);
        const newer = await readRange(source, middle, to);
        for (const [key, row] of older) {
          if (newer.has(key) && !isDeepStrictEqual(newer.get(key), row)) invalid();
          newer.set(key, row);
        }
        for (const [key, row] of rows) if (!isDeepStrictEqual(newer.get(key), row)) invalid();
        return newer;
      }
      url = new URL(page.nextUrl, returnsUrl);
      const cursors = [...url.searchParams].filter(([key]) => pageKeys.has(key));
      if (
        url.origin !== 'https://api.flipkart.net' ||
        !/^\/sellers\/v2\/returns\/?$/u.test(url.pathname) ||
        url.username ||
        url.password ||
        url.hash ||
        cursors.length !== 1 ||
        !cursors[0][1].trim() ||
        [...url.searchParams.keys()].some(
          (key) =>
            (!pageKeys.has(key) && !returnFilters.has(key)) ||
            url.searchParams.getAll(key).length !== 1,
        ) ||
        url.searchParams.getAll('source').some((value) => value !== source) ||
        url.searchParams.getAll('createdAfter').some((value) => value !== from) ||
        url.searchParams.getAll('createdBefore').some((value) => value !== to)
      )
        invalid();
      // Page numbers and offsets carry no search context. Keep the source and
      // dates even when the continuation only includes the next position.
      const [[key, value]] = cursors;
      if (key === 'page' || key === 'offset') {
        if (!/^\d+$/u.test(value)) invalid();
        url.search = new URLSearchParams({ ...filters, [key]: value }).toString();
      }
    }
    return rows;
  }
  const seenIds = new Set<string>();
  for (const source of sources) {
    for (const [returnId, row] of await readRange(source, from, to)) {
      if (seenIds.has(returnId)) invalid();
      seenIds.add(returnId);
      const id = row.orderItemId as string;
      if (discover || (wanted && !wanted.has(id))) continue;
      const rows = results.get(id) ?? [];
      rows.push(row);
      results.set(id, rows);
    }
  }
  return results;
}

// Return records identify candidate families. Only a forward shipment can commit stock.
export async function returnOrderItems(
  read: Read,
  from: string,
  to: string,
  onIncomplete?: () => void,
) {
  const items = new Map<string, Set<string>>();
  // IDs from earlier pages can still locate commitments. Only reconciliation
  // below may use complete return records to establish a cancellation.
  for (const source of ['customer_return', 'courier_return'])
    await readReturns(
      read,
      from,
      to,
      undefined,
      (row) => {
        if (
          typeof row.orderId !== 'string' ||
          !/^[A-Za-z0-9_-]{1,128}$/u.test(row.orderId) ||
          typeof row.orderItemId !== 'string'
        ) {
          onIncomplete?.();
          return;
        }
        const ids = items.get(row.orderId) ?? new Set<string>();
        ids.add(row.orderItemId);
        items.set(row.orderId, ids);
      },
      [source],
    ).catch(() => onIncomplete?.());
  return items;
}

function sameDestination(a: Order, b: Order) {
  return (
    a.orderId === b.orderId &&
    a.listingId === b.listingId &&
    a.locationId === b.locationId &&
    a.sku === b.sku &&
    a.quantity === b.quantity
  );
}

function agreesWithExact(known: Order, exact: Order) {
  return (
    !known.shipments &&
    !known.stockIdentityConflict &&
    known.stockShipmentId === exact.stockShipmentId &&
    (!known.stockFulfilment || known.stockFulfilment === exact.stockFulfilment) &&
    Date.parse(known.orderDate) === Date.parse(exact.orderDate) &&
    sameDestination(known, exact) &&
    (!known.stockReplacement || exact.stockReplacement)
  );
}

function returnOutcome(line: ExactStockLine, returns: ReturnRecord[]) {
  const { order, courierReturn } = line;
  const [row] = returns;
  if (
    returns.length !== 1 ||
    order.marketplaceHold ||
    row.orderId !== order.orderId ||
    row.locationId !== order.locationId ||
    row.quantity !== order.quantity ||
    (row.serviceProfile !== 'Seller_Fulfilment' && row.serviceProfile !== 'NON_FBF') ||
    typeof row.returnId !== 'string' ||
    !row.returnId.trim() ||
    (courierReturn && row.type !== 'courier_return')
  )
    return;
  if (
    order.marketplaceStatus === 'DELIVERED' &&
    !courierReturn &&
    !order.stockReplacement &&
    row.type === 'customer_return' &&
    row.status === 'cancelled' &&
    row.shipmentStatus === 'start'
  )
    return 'cancelled';
  if (
    (order.marketplaceStatus === 'RETURN_REQUESTED' &&
      row.status === 'created' &&
      (row.shipmentStatus === 'in_transit' || row.shipmentStatus === 'out_for_delivery')) ||
    (order.marketplaceStatus === 'RETURNED' &&
      row.status === 'completed' &&
      row.shipmentStatus === 'delivered')
  )
    return 'return';
}

function withInvoice(order: Order, current: Order | undefined): Order {
  return {
    ...order,
    invoiceNumber: current?.invoiceNumber ?? null,
    ...(current?.invoiceLookup && { invoiceLookup: current.invoiceLookup }),
  };
}

function needsDetails(order: Order, missing: boolean) {
  return (
    !order.shipments &&
    !order.stockIdentityConflict &&
    !order.stockReplacementCancelled &&
    (order.stockReturnConflict ||
      order.stockReconciliationRequired ||
      order.stockReturnObserved ||
      order.marketplaceStatus === 'RETURN_REQUESTED' ||
      order.marketplaceStatus === 'RETURNED' ||
      order.stockCancelledReturn ||
      order.stockReplacement ||
      (missing && order.marketplaceHold))
  );
}

/** Only verified, single-shipment families may settle a dispute. Fresh evidence
 * of an outstanding replacement still protects its units during a return outage. */
export async function reconcileStockEvidence(
  orders: Order[],
  previous: Order[],
  now: () => number,
  read: Read,
  details: (ids: string[]) => Promise<ExactStockLine[]>,
  coverage?: { from: string; to: string },
  onIncomplete?: () => void,
) {
  const current = new Map(orders.map((order) => [order.orderItemId, order]));
  const from = coverage ? Date.parse(coverage.from) : -Infinity;
  const to = coverage ? Date.parse(coverage.to) : Infinity;
  const carried = new Set(
    [...previous, ...orders]
      .filter((o) => coverage && o.outstandingFrom === coverage.from)
      .map((o) => o.orderItemId),
  );
  const inPeriod = (order: Order) => {
    const date = Date.parse(order.orderDate);
    return (date >= from || carried.has(order.orderItemId)) && date <= to;
  };
  const known = [...previous, ...orders].filter(inPeriod);
  const targets = new Set(
    known
      .filter(
        (order) =>
          needsDetails(order, !current.has(order.orderItemId)) &&
          /^[A-Za-z0-9_-]{1,128}$/u.test(order.orderId),
      )
      .map((order) => order.orderId),
  );
  if (!targets.size) return orders;
  const ids = [...targets];
  const exact = new Map<string, ExactStockLine[]>();
  const carriedReplacements = known.filter((o) => carried.has(o.orderItemId) && o.stockReplacement);
  const supporting = new Set<ExactStockLine>();
  for (let i = 0; i < ids.length; i += 25) {
    try {
      for (const line of await details(ids.slice(i, i + 25))) {
        if (!inPeriod(line.order)) {
          // A pre-tracking original can corroborate a carried replacement's
          // cancellation. Never add that sale to the tracked or reserved items.
          if (
            Date.parse(line.order.orderDate) >= from ||
            line.order.stockReplacement ||
            line.order.marketplaceStatus !== 'DELIVERED' ||
            !carriedReplacements.some(
              (o) =>
                sameDestination(o, line.order) && o.stockShipmentId !== line.order.stockShipmentId,
            )
          )
            continue;
          supporting.add(line);
        }
        if (coverage && carried.has(line.order.orderItemId))
          line.order.outstandingFrom = coverage.from;
        const group = exact.get(line.order.orderId) ?? [];
        group.push(line);
        exact.set(line.order.orderId, group);
      }
    } catch {
      onIncomplete?.();
    }
  }
  if (ids.some((id) => !exact.has(id))) onIncomplete?.();
  const wanted = new Set<string>();
  const owners = new Map<string, string>();
  const invalidGroups = new Set<string>();
  for (const [id, group] of exact) {
    for (const { order } of group) {
      const owner = owners.get(order.orderItemId);
      if (owner) {
        invalidGroups.add(owner);
        invalidGroups.add(id);
      }
      owners.set(order.orderItemId, id);
    }
  }
  let earliest = Infinity;
  for (const [id, group] of exact) {
    const items = new Map(group.map(({ order }) => [order.orderItemId, order]));
    if (
      invalidGroups.has(id) ||
      known.some((order) => {
        const detail = items.get(order.orderItemId);
        return detail ? !agreesWithExact(order, detail) : order.orderId === id;
      })
    ) {
      onIncomplete?.();
      exact.delete(id);
      continue;
    }
    for (const order of items.values()) {
      wanted.add(order.orderItemId);
      earliest = Math.min(earliest, Date.parse(order.orderDate));
    }
  }
  const cutoff = now();
  if (!wanted.size || earliest >= cutoff) return orders;
  const reverse = await readReturns(
    read,
    new Date(earliest - 1).toISOString(),
    new Date(cutoff).toISOString(),
    wanted,
  ).catch(() => {
    onIncomplete?.();
    return undefined;
  });
  const result = new Map(current);
  for (const [orderId, group] of exact) {
    const history = known.filter((o) => o.orderId === orderId);
    const knownIds = new Set(history.map((known) => known.orderItemId));
    const knownOriginal = group.some(
      ({ order }) => !order.stockReplacement && knownIds.has(order.orderItemId),
    );
    const cancelled: Order[] = [];
    const confirmedReturns = new Set<string>();
    for (const line of group) {
      const id = line.order.orderItemId;
      if (
        !supporting.has(line) &&
        !knownIds.has(id) &&
        !(knownOriginal && line.order.stockReplacement)
      )
        continue;
      const outcome = returnOutcome(line, reverse?.get(id) ?? []);
      if (!outcome) continue;
      const order = withInvoice(line.order, current.get(id));
      if (outcome === 'cancelled') {
        // A cancelled return cannot undo conflicting forward evidence or
        // authorize release of a replacement for that disputed original.
        if (
          history.some(
            (o) =>
              o.orderItemId === id &&
              (o.stockReturnConflict ||
                o.marketplaceStatus === 'RETURNED' ||
                o.stockDisposition === 'cancelled' ||
                o.marketplaceHold),
          )
        )
          continue;
        cancelled.push(order);
        if (supporting.has(line)) continue;
        result.set(id, {
          ...order,
          stockCancelledReturn: true,
          stockDispatchObserved: true,
          ...(line.omitted && {
            postDispatchWithoutCourierReturn: true,
            eligibilityUnverified: true,
            stockDisposition: 'uncertain',
          }),
        });
      } else {
        if (supporting.has(line)) continue;
        confirmedReturns.add(id);
        result.set(id, {
          ...order,
          stockConfirmedReturn: true,
          stockReturnVerified: true,
          stockReturnObserved: true,
          stockDispatchObserved: true,
          stockDisposition: 'uncertain',
          eligibilityUnverified: true,
        });
      }
    }
    for (const line of group) {
      const id = line.order.orderItemId;
      if (!line.order.stockReplacement || confirmedReturns.has(id)) continue;
      const prior = history.filter((o) => o.orderItemId === id);
      if (!prior.length && !knownOriginal) continue;
      const observed = current.get(id);
      const order = withInvoice(line.order, observed);
      const isCancelled = order.marketplaceStatus === 'CANCELLED';
      const returned =
        line.courierReturn ||
        reverse?.has(id) ||
        [order, ...prior].some(
          (o) =>
            o.stockReturnObserved ||
            o.stockReturnVerified ||
            o.marketplaceStatus === 'RETURN_REQUESTED' ||
            o.marketplaceStatus === 'RETURNED',
        );
      const dispatched =
        returned ||
        line.dispatched ||
        prior.some(
          (o) =>
            o.stockDispatchObserved ||
            ['PICKUP_COMPLETE', 'SHIPPED', 'DELIVERED', 'COMPLETED'].includes(
              o.marketplaceStatus ?? '',
            ),
        );
      const conflict =
        returned ||
        (dispatched && !line.dispatched) ||
        prior.some(
          (o) =>
            (o.stockReconciliationRequired &&
              !(isCancelled && o.stockReplacementCancellationPending)) ||
            o.stockReturnConflict ||
            (!isCancelled && o.marketplaceStatus === 'CANCELLED'),
        );
      const clean = reverse && !conflict && !order.marketplaceHold && !observed?.marketplaceHold;
      const prePickupCancellation =
        isCancelled &&
        !conflict &&
        !dispatched &&
        !order.marketplaceHold &&
        !observed?.marketplaceHold &&
        (!observed || observed.marketplaceStatus === 'CANCELLED') &&
        prior.some(
          (o) =>
            o.stockReplacementCancellationPending ||
            o.stockReplacementCancelled ||
            ((o.marketplaceHold || o.stockReplacement) &&
              [
                'APPROVED',
                'PACKING_IN_PROGRESS',
                'PACKED',
                'FORM_FAILED',
                'READY_TO_DISPATCH',
              ].includes(o.marketplaceStatus ?? '')),
        );
      if (
        prePickupCancellation &&
        clean &&
        cancelled.filter(
          (o) => o.stockShipmentId !== order.stockShipmentId && sameDestination(o, order),
        ).length === 1
      ) {
        result.set(id, {
          ...order,
          stockReplacementCancelled: true,
          stockDisposition: 'cancelled',
        });
        continue;
      }
      // An exact lookup can be the only record of this commitment. An unproven
      // cancellation or unexpected state must survive even if the search missed it.
      const active = line.beforePickup || line.dispatched;
      const eligible = active && clean;
      result.set(id, {
        ...order,
        stockDisposition: 'uncertain',
        eligibilityUnverified: true,
        ...((conflict || !active) && { stockReconciliationRequired: true }),
        // The parent cancellation can arrive in a later successful return check.
        ...(prePickupCancellation && { stockReplacementCancellationPending: true }),
        ...(returned && { stockReturnObserved: true }),
        ...(dispatched && { stockDispatchObserved: true }),
        ...(prior.some((o) => o.stockReturnConflict) && { stockReturnConflict: true }),
        ...(eligible && { stockReplacementVerified: true }),
        ...(eligible &&
          line.omitted &&
          (line.beforePickup
            ? { billingPreDispatchWithoutCourierReturn: true }
            : { postDispatchWithoutCourierReturn: true })),
      });
    }
  }
  return [...result.values()];
}
