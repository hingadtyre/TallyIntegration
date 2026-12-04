import type { DatabaseSync } from 'node:sqlite';
import { saleDay } from '../../domain/sale-day.js';
import type {
  BilledOrderItem,
  FulfilmentCheck,
  TrackedBillHistory,
  TrackedBillOrder,
  TrackedBillPage,
  TrackedBillQuery,
} from '../../shared/billing-contracts.js';

const pageSize = 50;
const scope = 'company_id = ? AND account_id = ?';
const previousOrderConflictReason =
  'A recorded order changed its identity, quantity or dispatch history. Settle the sale and confirm a new starting date.';

function searchText(order: TrackedBillOrder, bills: BilledOrderItem[]): string {
  const terms = [
    order.orderId,
    order.orderItemId,
    order.shipmentId,
    order.manualBillId,
    order.manualBillNumber,
    ...bills.flatMap((entry) => [entry.bill.id, entry.bill.number, entry.shipmentId]),
    ...(order.shipments ?? []).flatMap((part) => [
      part.shipmentId,
      part.bill?.id,
      part.bill?.number,
      part.invoiceNumber,
      part.manualBillId,
      part.manualBillNumber,
    ]),
    ...(order.unverifiedShipmentLinks ?? []).flatMap((part) => [
      part.shipmentId,
      part.manualBillId,
      part.manualBillNumber,
    ]),
  ];
  return [...new Set(terms.filter(Boolean))].join('\n').toLowerCase();
}

function category(order: TrackedBillOrder, bills: BilledOrderItem[]): string {
  if (order.status === 'matched' || bills.some((bill) => !bill.shipmentId)) return 'billed';
  return ['accounted', 'received', 'cancelled'].includes(order.status) ? 'closed' : 'unresolved';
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
    marketplaceStatus: order.marketplaceStatus,
    marketplaceHold: order.marketplaceHold,
    statusVerifiedAt: order.statusVerifiedAt,
    status: 'review',
    savedOnly: true,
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
      WHERE tracked_bill_items.order_result <> excluded.order_result OR tracked_bill_items.bills <> excluded.bills`);
    function save(order: TrackedBillOrder, bills: BilledOrderItem[]) {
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
  if (query.filter && query.filter !== 'all') {
    terms.push('category = ?');
    params.push(query.filter);
  }
  if (search) {
    terms.push('instr(search_text, ?) > 0');
    params.push(search);
  }
  let { fromDay, toDay } = query;
  if (!fromDay && !toDay && !search && query.filter !== 'unresolved') {
    const now = Date.now();
    fromDay = saleDay(new Date(now - 29 * 86_400_000).toISOString());
    toDay = saleDay(new Date(now).toISOString());
  }
  if (fromDay) {
    terms.push('order_time >= ?');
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
      const where = terms.join(' AND ');
      result.total = Number(
        db
          .prepare(`SELECT COUNT(*) AS total FROM tracked_bill_items WHERE ${where}`)
          .get(...params)!.total,
      );
      result.page = Math.max(1, Math.min(Math.ceil(result.total / pageSize), query.page ?? 1));
      const rows = db
        .prepare(
          `SELECT order_result, bills FROM tracked_bill_items WHERE ${where}
        ORDER BY order_time DESC, order_item_id LIMIT ? OFFSET ?`,
        )
        .iterate(...params, pageSize, (result.page - 1) * pageSize);
      for (const row of rows) {
        const order: TrackedBillOrder = JSON.parse(String(row.order_result));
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
