import type { DatabaseSync } from 'node:sqlite';
import { orderStages, type OrderStage } from '../../shared/billing-contracts.js';
import { orderStage } from '../../shared/order-stage.js';
import { saleDay } from '../../domain/sale-day.js';
import type {
  BilledOrderItem,
  BillingMarketplaceStatus,
  FulfilmentCheck,
  TrackedBillHistory,
  TrackedBillOrder,
  TrackedBillPage,
  TrackedBillQuery,
} from '../../shared/billing-contracts.js';

const pageSize = 50;
const scope = 'company_id = ? AND account_id = ?';
// Keep the voucher identity in storage for later comparisons. Older history
// only has the display fields. Neither searches nor pages expose this ID.
type SavedBill = NonNullable<TrackedBillOrder['previousBills']>[number] & { billId?: string };
export type CheckPreviousBills = (orderItemId: string, bills: SavedBill[]) => boolean;
const previousOrderConflictReason =
  'A recorded order changed its identity, quantity or dispatch history. Settle the sale and confirm a new starting date.';

function searchText(order: TrackedBillOrder, bills: BilledOrderItem[]): string {
  const terms = [
    order.orderId,
    order.orderItemId,
    order.shipmentId,
    order.invoiceNumber,
    order.manualBillNumber,
    ...bills.flatMap((entry) => [entry.bill.number, entry.shipmentId]),
    ...(order.previousBills ?? []).flatMap((entry) => [entry.number, entry.shipmentId]),
    ...(order.shipments ?? []).flatMap((part) => [
      part.shipmentId,
      part.bill?.number,
      part.invoiceNumber,
      part.manualBillNumber,
    ]),
    ...(order.unverifiedShipmentLinks ?? []).flatMap((part) => [
      part.shipmentId,
      part.manualBillNumber,
    ]),
  ];
  return [...new Set(terms.filter(Boolean))].join('\n').toLowerCase();
}

// Older saved search text also contained private voucher IDs. Check only the
// prefiltered hits against public references before counting and paging them.
const searchable = new WeakSet<DatabaseSync>();
function registerSearch(db: DatabaseSync) {
  if (searchable.has(db)) return;
  db.function('tracked_search_text', { deterministic: true, directOnly: true }, (order, bills) =>
    searchText(JSON.parse(String(order)), JSON.parse(String(bills))),
  );
  db.function('tracked_stage', { deterministic: true, directOnly: true }, (row) =>
    orderStage(JSON.parse(String(row))),
  );
  searchable.add(db);
}

function category(order: TrackedBillOrder, bills: BilledOrderItem[]): string {
  if (
    order.previouslyMatched ||
    order.status === 'matched' ||
    bills.some((bill) => !bill.shipmentId)
  )
    return 'billed';
  // A split sale with only cancelled units left has no open billing task.
  if (
    (order.status === 'reserved' || order.status === 'unmatched') &&
    order.billedQuantity &&
    order.remainingBaseUnits === 0
  )
    return 'closed';
  return ['accounted', 'received', 'cancelled'].includes(order.status) ? 'closed' : 'unresolved';
}

// Pre-upgrade rows lack the match fingerprint. Normal delivery progress is
// compatible, but a cancellation or return can change the bill assignment.
function legacyDisposition(row: BillingMarketplaceStatus) {
  if (row.marketplaceStatus === 'CANCELLED') return 'cancelled';
  if (
    row.marketplaceReturnReported ||
    row.marketplaceStatus === 'RETURN_REQUESTED' ||
    row.marketplaceStatus === 'RETURNED'
  )
    return 'return';
  return 'forward';
}

function sameLegacySale(old: TrackedBillOrder, order: TrackedBillOrder) {
  return (
    old.verifiedCancellation === order.verifiedCancellation &&
    legacyDisposition(old) === legacyDisposition(order) &&
    (old.invoiceNumber ?? null) === (order.invoiceNumber ?? null) &&
    old.shipments?.length === order.shipments?.length &&
    (!old.shipments ||
      old.shipments.every((part) =>
        order.shipments?.some(
          (other) =>
            other.shipmentId === part.shipmentId &&
            other.quantity === part.quantity &&
            (other.invoiceNumber ?? null) === (part.invoiceNumber ?? null) &&
            legacyDisposition(other) === legacyDisposition(part),
        ),
      ))
  );
}

function retainBillHistory(
  order: TrackedBillOrder,
  row: Record<string, unknown> | undefined,
  current: BilledOrderItem[],
  sourcesUnavailable: boolean,
  check?: FulfilmentCheck,
  checkPrevious?: CheckPreviousBills,
): TrackedBillOrder {
  if (!row) return order;
  const old: TrackedBillOrder = JSON.parse(String(row.order_result));
  if (
    old.orderId !== order.orderId ||
    old.sku !== order.sku ||
    Date.parse(old.orderDate) !== Date.parse(order.orderDate) ||
    (old.shipmentId && order.shipmentId && old.shipmentId !== order.shipmentId)
  )
    return order;
  const bills: BilledOrderItem[] = JSON.parse(String(row.bills));
  // During a partial invoice outage, one child can be verified again while
  // another still needs the reference retained from an earlier check.
  const references: SavedBill[] = [
    ...bills.map(({ bill, shipmentId, method }) => ({
      billId: bill.id,
      number: bill.number,
      date: bill.date,
      shipmentId,
      method,
      ...(check?.complete && { verifiedAt: check.lastCompleteAt }),
    })),
    ...(old.previousBills ?? []),
  ];
  const previousBills = references.filter(
    ({ shipmentId }) =>
      !current.some((bill) => !shipmentId || !bill.shipmentId || bill.shipmentId === shipmentId) &&
      (!shipmentId ||
        !order.shipments ||
        order.shipments.some((part) => part.shipmentId === shipmentId)),
  );
  if (!previousBills.length) return order;
  // Older snapshots kept the references without a match context. A whole-order
  // bill, or one bill for every shipment, identifies a previous full match.
  const legacyMatch =
    old.billMatchContext === undefined &&
    old.billCheckIncomplete &&
    !!check?.billingIssue &&
    old.reason === check.billingIssue &&
    !bills.length &&
    (previousBills.some((bill) => !bill.shipmentId) ||
      (order.shipments?.length &&
        order.shipments.every((part) =>
          previousBills.some((bill) => bill.shipmentId === part.shipmentId),
        )));
  const keepInBilled =
    sourcesUnavailable &&
    !current.length &&
    order.billMatchContext &&
    !order.canReviewConflict &&
    !order.verifiedCancellation &&
    (old.status === 'matched' || old.previouslyMatched || legacyMatch) &&
    (old.billMatchContext === undefined
      ? sameLegacySale(old, order)
      : old.billMatchContext === order.billMatchContext) &&
    old.manualBillId === order.manualBillId &&
    previousBills.length === references.length &&
    (!checkPrevious || checkPrevious(order.orderItemId, previousBills));
  return { ...order, previousBills, ...(keepInBilled && { previouslyMatched: true }) };
}

// A failed group normally returns its journalled rows with per-order review reasons.
// If an item is absent altogether, retain only its identity and last marketplace observation.
function unseenOrder(order: TrackedBillOrder): TrackedBillOrder {
  return {
    orderItemId: order.orderItemId,
    orderId: order.orderId,
    orderDate: order.orderDate,
    sku: order.sku,
    fulfilment: order.fulfilment,
    shipmentId: order.shipmentId,
    invoiceNumber: order.invoiceNumber,
    marketplaceStatus: order.marketplaceStatus,
    earlierShipment: order.earlierShipment,
    replacement: order.replacement,
    ...((order.shipments?.length || order.savedStage) && { savedStage: orderStage(order) }),
    marketplaceHold: order.marketplaceHold,
    dispatchAfterDate: order.dispatchAfterDate,
    statusVerifiedAt: order.statusVerifiedAt,
    status: 'review',
    savedOnly: true,
    billMatchContext: null,
    billCheckIncomplete: true,
    canFindBill: false,
    reason:
      'This order was not verified in the latest check. Refresh tracked orders to check its bill.',
  };
}

export function saveTrackedBillHistory(
  db: DatabaseSync,
  companyId: string,
  accountId: string,
  signature: string,
  history: TrackedBillHistory,
  checkPrevious?: CheckPreviousBills,
): void {
  if (!history.check) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    const prior = db
      .prepare(`SELECT signature, check_result FROM tracked_bill_checks WHERE ${scope}`)
      .get(companyId, accountId);
    const priorCheck: FulfilmentCheck | undefined = prior && JSON.parse(String(prior.check_result));
    const sameSetup = prior?.signature === signature;
    const check = { ...history.check };
    if (
      priorCheck &&
      (priorCheck.to > check.to ||
        (sameSetup && priorCheck.to === check.to && priorCheck.complete && !check.complete))
    ) {
      db.exec('COMMIT');
      return;
    }
    if (sameSetup && !check.lastCompleteAt) check.lastCompleteAt = priorCheck?.lastCompleteAt;
    db.prepare(
      `INSERT INTO tracked_bill_checks (company_id, account_id, signature, check_result)
      VALUES (?, ?, ?, ?) ON CONFLICT(company_id, account_id) DO UPDATE SET
      signature = excluded.signature, check_result = excluded.check_result`,
    ).run(companyId, accountId, signature, JSON.stringify(check));
    const saveItem = db.prepare(`INSERT INTO tracked_bill_items
      (company_id, account_id, order_item_id, order_time, category, search_text, order_result, bills)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(company_id, account_id, order_item_id) DO UPDATE SET
      order_time = excluded.order_time, category = excluded.category, search_text = excluded.search_text,
      order_result = excluded.order_result, bills = excluded.bills
      WHERE tracked_bill_items.order_result <> excluded.order_result OR tracked_bill_items.bills <> excluded.bills
        OR tracked_bill_items.category <> excluded.category OR tracked_bill_items.search_text <> excluded.search_text`);
    const previous = db.prepare(
      `SELECT order_result, bills FROM tracked_bill_items WHERE ${scope} AND order_item_id = ?`,
    );
    const groupsChecked = check.groups.every((group) => group.count !== null && !group.error);
    const sellerUnavailable =
      check.groups.length > 0 && check.groups.every((group) => group.count === null);
    function save(order: TrackedBillOrder, bills: BilledOrderItem[]) {
      if (sameSetup && !check.complete && order.billCheckIncomplete) {
        const row = previous.get(companyId, accountId, order.orderItemId);
        const tallyOnly =
          groupsChecked && !!check.billingIssue && order.reason === check.billingIssue;
        // Without a seller search, only retain a saved sale if its earlier
        // assignments can also be compared with the available Tally evidence.
        const savedSale = sellerUnavailable && !!order.savedOnly && !!checkPrevious;
        order = retainBillHistory(
          order,
          row,
          bills,
          tallyOnly || savedSale,
          priorCheck,
          checkPrevious,
        );
      }
      saveItem.run(
        companyId,
        accountId,
        order.orderItemId,
        Date.parse(order.orderDate),
        category(order, bills),
        searchText(order, bills),
        JSON.stringify(order),
        JSON.stringify(bills),
      );
    }
    const missing = `${scope} AND order_item_id NOT IN (SELECT value FROM json_each(?))`;
    const keys = JSON.stringify(history.orders.map((order) => order.orderItemId));
    if (check.complete || !sameSetup) {
      db.prepare(`DELETE FROM tracked_bill_items WHERE ${missing}`).run(companyId, accountId, keys);
    } else {
      const retained = db
        .prepare(`SELECT order_result FROM tracked_bill_items WHERE ${missing}`)
        .all(companyId, accountId, keys);
      for (const row of retained) save(unseenOrder(JSON.parse(String(row.order_result))), []);
    }
    const billsByOrder = new Map<string, Map<string, BilledOrderItem>>();
    for (const bill of history.billed) {
      const bills = billsByOrder.get(bill.orderItemId) ?? new Map<string, BilledOrderItem>();
      bills.set(bill.shipmentId ?? '', bill);
      billsByOrder.set(bill.orderItemId, bills);
    }
    for (const order of history.orders)
      save(order, [...(billsByOrder.get(order.orderItemId)?.values() ?? [])]);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function readTrackedBillCheck(
  db: DatabaseSync,
  companyId: string,
  accountId: string,
  signature: string,
): FulfilmentCheck | undefined {
  const meta = db
    .prepare(`SELECT check_result FROM tracked_bill_checks WHERE ${scope} AND signature = ?`)
    .get(companyId, accountId, signature);
  return meta && JSON.parse(String(meta.check_result));
}

export function readTrackedBillPage(
  db: DatabaseSync,
  companyId: string,
  accountId: string,
  signature: string,
  query: TrackedBillQuery,
): TrackedBillPage {
  const terms = [scope];
  const params: (string | number)[] = [companyId, accountId];
  const search = query.search?.trim().toLowerCase();
  const workFilter = query.filter === 'actionable' || query.filter === 'waiting';
  if (query.filter && query.filter !== 'all') {
    terms.push('category = ?');
    params.push(workFilter ? 'unresolved' : query.filter);
  }
  registerSearch(db);
  if (search) {
    terms.push(
      'instr(search_text, ?) > 0 AND instr(tracked_search_text(order_result, bills), ?) > 0',
    );
    params.push(search, search);
  }
  let { fromDay, toDay } = query;
  const recent = !fromDay && !toDay && !search && query.filter !== 'unresolved' && !workFilter;
  if (recent) {
    const now = Date.now();
    fromDay = saleDay(new Date(now - 29 * 86_400_000).toISOString());
    toDay = saleDay(new Date(now).toISOString());
  }
  if (fromDay) {
    terms.push(
      recent
        ? "(order_time >= ? OR tracked_stage(order_result) NOT IN ('completed','unknown'))"
        : 'order_time >= ?',
    );
    params.push(Date.parse(fromDay + 'T00:00:00+05:30'));
  }
  if (toDay) {
    terms.push('order_time <= ?');
    params.push(Date.parse(toDay + 'T23:59:59.999+05:30'));
  }
  db.exec('BEGIN');
  try {
    const check = readTrackedBillCheck(db, companyId, accountId, signature);
    const result: TrackedBillPage = {
      page: 1,
      pageSize,
      total: 0,
      hasSnapshot: !!check,
      orders: [],
      billed: [],
    };
    if (check) {
      result.check = check;
      if (workFilter) {
        // Historical snapshots have no explicit incomplete flag. Their exact
        // per-order reason is the check's ledger error in that case.
        const actionable = `(
          json_extract(order_result, '$.billCheckIncomplete') IS NOT 1 AND
          json_extract(order_result, '$.verifiedCancellation') IS NOT 1 AND
          json_extract(order_result, '$.reason') IS NOT ? AND (
            json_extract(order_result, '$.canReviewConflict') IS 1 OR
            json_extract(order_result, '$.reason') IS ? OR
            json_extract(order_result, '$.mapping') IS NOT NULL OR
            json_extract(order_result, '$.returnReceipt') IS NOT NULL OR
            json_extract(order_result, '$.canFindBill') IS 1
          )
        )`;
        terms.push(query.filter === 'actionable' ? actionable : `NOT ${actionable}`);
        params.push(check.billingIssue ?? '', previousOrderConflictReason);
      }
      const counts = Object.fromEntries(Object.keys(orderStages).map((key) => [key, 0])) as Record<
        OrderStage,
        number
      >;
      let savedOnly = 0;
      for (const row of db
        .prepare(
          `SELECT tracked_stage(order_result) AS stage, COUNT(*) AS total,
           SUM(COALESCE(json_extract(order_result, '$.savedOnly'), 0)) AS saved
         FROM tracked_bill_items WHERE ${terms.join(' AND ')} GROUP BY stage`,
        )
        .iterate(...params)) {
        counts[row.stage as OrderStage] = Number(row.total);
        counts.all += Number(row.total);
        savedOnly += Number(row.saved);
      }
      result.stageCounts = counts;
      result.savedOnlyCount = savedOnly;
      result.total = counts[query.stage ?? 'all'];
      if (query.stage && query.stage !== 'all') {
        terms.push('tracked_stage(order_result) = ?');
        params.push(query.stage);
      }
      const where = terms.join(' AND ');
      result.page = Math.max(1, Math.min(Math.ceil(result.total / pageSize), query.page ?? 1));
      const rows = db
        .prepare(
          `SELECT order_result, bills FROM tracked_bill_items WHERE ${where}
        ORDER BY order_time DESC, order_item_id LIMIT ? OFFSET ?`,
        )
        .iterate(...params, pageSize, (result.page - 1) * pageSize);
      for (const row of rows) {
        const order: TrackedBillOrder = JSON.parse(String(row.order_result));
        for (const bill of order.previousBills ?? []) delete (bill as SavedBill).billId;
        if (check.billingIssue && order.reason === check.billingIssue) {
          order.billCheckIncomplete = true;
          order.canFindBill = false;
          delete order.canReviewConflict;
        }
        // Older saved pages only identified this conflict by its specific review reason.
        if (order.status === 'review' && order.reason === previousOrderConflictReason) {
          order.canReviewConflict = true;
          order.reason = 'Review the current shipments and affected Tally stock for this order.';
        }
        result.orders.push(order);
        result.billed.push(...JSON.parse(String(row.bills)));
      }
    }
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
