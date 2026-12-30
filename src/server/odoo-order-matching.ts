import { TallyClient, type TallySalesBill } from '../adapters/tally.js';
import { saleDay } from '../domain/sale-day.js';
import { fieldLabels, type BillField } from '../shared/billing-contracts.js';
import type { Snapshot, StockItem } from '../shared/contracts.js';
import type {
  WebLine,
  WebsiteBillChoice,
  WebsiteBillMatch,
  WebsiteOrderMatching,
} from '../shared/odoo.js';
import { fingerprint, mentionsIdentifier } from './billing-matcher.js';
import { currentStock, sameProduct } from './odoo-policy.js';
import type { Channel } from './odoo-service.js';
import { InputError, requireCompany, requireText } from './validation.js';

export type WebsiteTally = (
  endpoint: string,
) => Pick<TallyClient, 'listLedgers' | 'readSalesBills'>;
export const localWebsiteTally: WebsiteTally = (endpoint) => new TallyClient(endpoint);

function orderKey(line: WebLine) {
  return line.orderId ? String(line.orderId) : line.order;
}

function coversConfirmedLines(
  bill: WebsiteBillMatch,
  lines: Pick<WebLine, 'version'>[],
  confirmed: ReadonlySet<string>,
) {
  return (
    lines.length > 0 &&
    lines.length === bill.versions.length &&
    lines.every((line) => bill.versions.includes(line.version) && confirmed.has(line.version))
  );
}

export function currentWebsiteBill(shop: Channel, bill: WebsiteBillMatch) {
  const lines = shop.orders.filter((line) => line.units > 0 && orderKey(line) === bill.orderKey);
  return coversConfirmedLines(bill, lines, new Set(shop.confirmed));
}

function orderContext(shop: Channel, state: Snapshot) {
  const products = new Map(shop.products.map((product) => [product.variant, product]));
  const mappings = new Map(shop.links.map((link) => [link.product.variant, link]));
  const items = new Map(
    state.items.filter((item) => item.companyId === shop.companyId).map((item) => [item.id, item]),
  );
  function mappedItem(line: WebLine) {
    const mapping = mappings.get(line.variant);
    const product = products.get(line.variant);
    const item = mapping && items.get(mapping.itemId);
    if (
      !mapping ||
      !item ||
      !product ||
      !sameProduct(product, mapping.product) ||
      item.name !== mapping.itemName ||
      item.unit !== mapping.unit
    )
      return;
    const baseUnits = line.units * (mapping.packSize ?? 1);
    if (!Number.isSafeInteger(baseUnits) || baseUnits <= 0) return;
    return { item, baseUnits };
  }
  return { products, mappedItem };
}

export function websiteOrders(shop: Channel, state: Snapshot): WebsiteOrderMatching {
  const { products, mappedItem } = orderContext(shop, state);
  const orders = new Map<string, WebsiteOrderMatching['orders'][number]>();
  const confirmed = new Set(shop.confirmed);
  for (const line of shop.orders) {
    if (line.units === 0) continue;
    const key = orderKey(line);
    const order = orders.get(key) ?? { key, order: line.order, lines: [] };
    const mapped = mappedItem(line);
    order.lines.push({
      version: line.version,
      productId: products.get(line.variant)?.id,
      createdAt: line.createdAt,
      product: products.get(line.variant)?.name ?? 'Product unavailable',
      units: line.units,
      stockItem: mapped?.item.name,
      baseUnits: mapped?.baseUnits,
      unit: mapped?.item.unit,
      deducted: confirmed.has(line.version),
    });
    orders.set(key, order);
  }
  for (const bill of shop.billMatches ?? []) {
    const order = orders.get(bill.orderKey);
    if (!order)
      orders.set(bill.orderKey, {
        key: bill.orderKey,
        order: bill.order,
        previousBill: bill,
        lines: [],
      });
    else if (coversConfirmedLines(bill, order.lines, confirmed)) order.bill = bill;
  }
  return {
    rule: shop.billRule,
    checked: shop.checked ?? shop.lastOrdersAt,
    problem: shop.ordersProblem ?? (!shop.checked ? shop.problem : undefined),
    orders: [...orders.values()].reverse(),
  };
}

export function websiteBillField(value: unknown): BillField {
  if (typeof value === 'string' && Object.hasOwn(fieldLabels, value)) return value as BillField;
  throw new InputError('Choose the Tally field containing the website order number.');
}

function billDay(value: unknown) {
  const day = requireText(value, 'Tally bill date');
  const parsed = new Date(day + 'T00:00:00Z');
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    !Number.isFinite(+parsed) ||
    parsed.toISOString().slice(0, 10) !== day
  )
    throw new InputError('Enter a valid bill date.');
  return day;
}

export async function findWebsiteBills(
  shop: Channel,
  state: Snapshot,
  tally: WebsiteTally,
  input: Record<string, unknown>,
  claimed: (billId: string) => boolean,
) {
  const key = requireText(input.orderKey, 'Website order');
  const byKey = shop.orders.filter((line) => orderKey(line) === key);
  // An existing shop may have saved the order number before numeric IDs were imported.
  const lines = (byKey.length ? byKey : shop.orders.filter((line) => line.order === key)).filter(
    (line) => line.units > 0,
  );
  if (new Set(lines.map(orderKey)).size > 1)
    throw new InputError(
      'Several website orders share this number. Refresh orders and select the order again.',
      409,
    );
  const number = typeof input.billNumber === 'string' ? input.billNumber.trim() : '';
  const rule = shop.billRule;
  if (!rule) throw new InputError('Save the Odoo sales ledger and reference field first.', 409);
  if (!lines.length || lines.every((line) => shop.confirmed.includes(line.version)))
    throw new InputError('This website order is no longer awaiting a match.', 409);
  if (rule.field === 'manual' && !number) throw new InputError('Enter the Tally bill number.');
  const from = billDay(input.fromDay);
  const to = billDay(input.toDay);
  if (
    from > to ||
    to > saleDay(new Date().toISOString()) ||
    Date.parse(to) - Date.parse(from) >= 31 * 86_400_000
  )
    throw new InputError('Choose a bill date range of up to 31 days ending today or earlier.');
  const company = requireCompany(state, shop.companyId);
  const source = { externalId: company.id.slice('tally:'.length), name: company.name };
  const { mappedItem } = orderContext(shop, state);
  const items = new Map<string, { item: StockItem; baseUnits: number }>();
  for (const line of lines) {
    const mapped = mappedItem(line);
    // A partially confirmed website order needs individual deduction review.
    if (!mapped || shop.confirmed.includes(line.version))
      throw new InputError(
        'Verify every listing mapping and resolve earlier deductions in Inventory.',
        409,
      );
    const itemId = mapped.item.externalId;
    const baseUnits = mapped.baseUnits + (items.get(itemId)?.baseUnits ?? 0);
    if (!Number.isSafeInteger(baseUnits)) throw new InputError('Review the order quantity.', 409);
    items.set(itemId, { item: mapped.item, baseUnits });
  }
  const order = lines[0].order;
  const currentOrderKey = orderKey(lines[0]);
  const otherOrders = new Set(
    shop.orders.filter((line) => orderKey(line) !== currentOrderKey).map((line) => line.order),
  );
  const matchesReference = (bill: TallySalesBill) =>
    rule.field === 'narration'
      ? mentionsIdentifier(bill.narration, order)
      : rule.field !== 'manual' && bill[rule.field].trim() === order;
  const stockKeys = [...items]
    .map(([id, { item, baseUnits }]) => [id, item.unit, baseUnits])
    .sort();
  const versions = lines.map((line) => line.version).sort();
  const sourceBills =
    state.mode === 'demo'
      ? [
          {
            externalId: `sample-odoo-${shop.host}-${key}`,
            number: order,
            reference: order,
            narration: order,
            date: to,
            lines: [...items].map(([itemExternalId, { item, baseUnits }]) => ({
              itemExternalId,
              quantity: baseUnits,
              unit: item.unit,
            })),
          },
        ]
      : await tally(state.settings.tallyUrl).readSalesBills(source, rule.ledgerId, from, to);
  const bills = sourceBills.filter((bill) =>
    number ? bill.number.trim() === number : matchesReference(bill),
  );
  const allNames = new Map(
    state.items
      .filter((item) => item.companyId === company.id)
      .map((item) => [item.externalId, item.name]),
  );
  const choices: WebsiteBillChoice[] = bills.map((bill) => {
    const quantitiesMatch =
      bill.lines.length === items.size &&
      new Set(bill.lines.map((line) => line.itemExternalId)).size === items.size &&
      bill.lines.every((line) => {
        const expected = items.get(line.itemExternalId);
        return expected && expected.item.unit === line.unit && expected.baseUnits === line.quantity;
      });
    const competingOrder =
      otherOrders.has(bill.reference.trim()) ||
      otherOrders.has(bill.number.trim()) ||
      (bill.narration &&
        [...otherOrders].some((other) => mentionsIdentifier(bill.narration, other)));
    const issue = competingOrder
      ? 'This voucher refers to another website order in this shop.'
      : !quantitiesMatch
        ? 'The stock items or outward quantities differ from the website order.'
        : claimed(bill.externalId)
          ? 'This Tally bill is already linked to a marketplace order.'
          : undefined;
    return {
      id: bill.externalId,
      number: bill.number,
      date: bill.date,
      reference: rule.field === 'manual' ? bill.reference : bill[rule.field],
      lines: bill.lines.map((line) => ({
        item: allNames.get(line.itemExternalId) ?? line.itemExternalId,
        quantity: line.quantity,
        unit: line.unit,
      })),
      issue,
      review: issue
        ? undefined
        : fingerprint([
            shop.host,
            company.id,
            state.settings.tallyUrl,
            key,
            rule,
            order,
            bill,
            stockKeys,
            versions,
          ]),
    };
  });
  return { order, key: currentOrderKey, versions, items, choices };
}

export function requireWebsiteStock(
  state: Snapshot,
  items: ReadonlyMap<string, { item: StockItem }>,
) {
  for (const { item } of items.values()) {
    if (!currentStock(state, item) || item.physical === null)
      throw new InputError(
        'Tally stock could not be verified. The order reservation was kept.',
        409,
      );
  }
}
