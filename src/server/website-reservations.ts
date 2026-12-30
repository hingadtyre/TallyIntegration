import { billingOnlyMapping } from '../shared/contracts.js';
import type { InventoryReservationCheck, Snapshot, StockItem } from '../shared/contracts.js';
import type { ShopLink, ShopProduct, WebLine } from '../shared/odoo.js';
import { currentStock, savedStock, sameProduct, shopOrderCutoff } from './odoo-policy.js';
import { InputError, isRecentObservation } from './validation.js';

interface Website {
  host?: string;
  companyId: string;
  links: ShopLink[];
  products: ShopProduct[];
  orders: WebLine[];
  confirmed: string[];
  checked?: string;
}
interface Pool {
  shops?: import('../shared/odoo.js').ShopContribution[];
  companyId: string;
  itemName: string;
  unit: string;
  checked?: string;
  lines: WebLine[];
  units: number;
  invalid: boolean;
}

// Never store website units in Flipkart's seller evidence. Both channels consume
// this same projection of the current, versioned website order ledger.
export function websitePools(value?: Website | Website[]) {
  const pools = new Map<string, Pool>();
  for (const shop of Array.isArray(value) ? value : value ? [value] : []) {
    for (const [id, part] of shopPools(shop)) {
      const orders = new Map<number | string, { order: string; units: number }>();
      for (const line of part.lines) {
        const key = line.orderId ?? line.order;
        const units = (orders.get(key)?.units ?? 0) + line.units;
        orders.set(key, { order: line.order, units });
      }
      const contribution = {
        host: shop.host ?? '',
        units: part.units,
        checkedAt: part.checked,
        orders: [...orders.values()],
      };
      const pool = pools.get(id);
      if (!pool) {
        pools.set(id, { ...part, shops: [contribution] });
        continue;
      }
      pool.shops!.push(contribution);
      pool.checked =
        pool.checked && part.checked
          ? pool.checked < part.checked
            ? pool.checked
            : part.checked
          : undefined;
      pool.lines.push(...part.lines);
      pool.units += part.units;
      pool.invalid ||=
        part.invalid ||
        !Number.isSafeInteger(pool.units) ||
        pool.companyId !== part.companyId ||
        pool.itemName !== part.itemName ||
        pool.unit !== part.unit;
    }
  }
  return pools;
}
function shopPools(shop: Website) {
  const pools = new Map<string, Pool>();
  if (!shop?.links.length) return pools;
  const confirmed = new Set(shop.confirmed);
  const products = new Map(shop.products.map((p) => [p.id, p]));
  const variants = new Map<number, { pool: Pool; size: number }>();
  for (const link of shop.links) {
    const { itemId, itemName, unit, product } = link;
    const pool: Pool = pools.get(itemId) ?? {
      companyId: shop.companyId,
      itemName,
      unit,
      checked: shop.checked,
      lines: [],
      units: 0,
      invalid: false,
    };
    pools.set(itemId, pool);
    const active = products.get(product.id);
    const size = link.packSize ?? 1;
    const previous = variants.get(product.variant);
    if (previous) previous.pool.invalid = true;
    if (
      previous ||
      !active ||
      !sameProduct(product, active) ||
      !product.variant ||
      !product.unit ||
      itemName !== pool.itemName ||
      unit !== pool.unit ||
      !Number.isSafeInteger(size) ||
      size < 1
    )
      pool.invalid = true;
    variants.set(product.variant, { pool, size });
  }
  const seen = new Set<number>();
  for (const order of shop.orders) {
    const match = variants.get(order.variant);
    if (!match || order.units === 0 || confirmed.has(order.version)) continue;
    const { pool, size } = match;
    const units = order.units * size;
    if (
      seen.has(order.id) ||
      !Number.isSafeInteger(units) ||
      units < 0 ||
      !Number.isSafeInteger(pool.units + units)
    ) {
      pool.invalid = true;
      continue;
    }
    seen.add(order.id);
    pool.lines.push({ ...order, units });
    pool.units += units;
  }
  return pools;
}

type Pools = ReturnType<typeof websitePools>;
const problem =
  'Refresh Odoo orders and verify the shared stock mapping before updating this item.';

export function websiteReservation(pools: Pools, item: StockItem, seconds: number) {
  const pool = pools.get(item.id);
  if (!pool || pool.companyId !== item.companyId) return;
  if (
    pool.invalid ||
    pool.itemName !== item.name ||
    pool.unit !== item.unit ||
    !pool.checked ||
    !isRecentObservation(pool.checked, seconds * 1000)
  )
    throw new InputError(problem, 409);
  return { units: pool.units, checkedAt: pool.checked };
}

export function displayWebsiteReservations(
  pools: Pools,
  history: Record<string, InventoryReservationCheck>,
  state: Snapshot,
) {
  if (!pools.size) return;
  const shared = new Set(state.listings.filter((l) => !billingOnlyMapping(l)).map((l) => l.itemId));
  for (const item of state.items) {
    const pool = pools.get(item.id);
    if (!pool || pool.companyId !== item.companyId) continue;
    const check = (history[item.companyId] ??= { items: {}, issues: {} });
    let balance = check.items[item.id];
    try {
      websiteReservation(pools, item, state.settings.marketplaceSeconds);
    } catch {
      // A Flipkart subtotal alone would overstate the last available quantity.
      delete check.items[item.id];
      check.issues[item.id] = problem;
      delete check.usingSaved?.[item.id];
      continue;
    }
    // A website-only item needs no Flipkart history. This projection never enters seller evidence.
    const websiteOnly = !shared.has(item.id);
    if (websiteOnly) {
      const offline = savedStock(state, item);
      if (
        (!offline && !currentStock(state, item)) ||
        item.physical === null ||
        !Number.isSafeInteger(item.physical) ||
        item.keepBackPreviousUnit !== undefined
      ) {
        delete check.items[item.id];
        check.issues[item.id] = 'Refresh the Tally stock item before checking availability.';
        delete check.usingSaved?.[item.id];
        continue;
      }
      balance = check.items[item.id] = {
        unit: item.unit,
        itemVersion: item.version,
        physical: item.physical,
        keepBackUnits: item.keepBackUnits,
        checkedAt: pool.checked!,
        units: 0,
        bySeller: [],
      };
      delete check.issues[item.id];
      delete check.usingSaved?.[item.id];
      if (offline) {
        balance.sources = {
          tallyAt: item.observedAt!,
          tallyIssue: 'Using saved Tally stock.',
          sellers: [],
        };
        balance.calculatedAt = pool.checked;
        (check.usingSaved ??= {})[item.id] = true;
      }
    }
    if (!balance) {
      check.issues[item.id] ??= 'Check reservations for the linked Flipkart sellers.';
      continue;
    }
    const cutoff = !websiteOnly && shopOrderCutoff(item, balance);
    const expired =
      !websiteOnly &&
      (!cutoff || !isRecentObservation(cutoff, state.settings.marketplaceSeconds * 1000));
    balance.units += pool.units;
    balance.website = {
      websiteOnly,
      ...(expired && { checkIssue: 'Waiting for a complete Flipkart order check.' }),
      units: pool.units,
      checkedAt: pool.checked,
      shops: pool.shops,
    };
  }
}
