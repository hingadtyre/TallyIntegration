import type { InventoryReservationCheck, StockItem } from '../shared/contracts.js';
import type { ShopLink, ShopProduct, WebLine } from '../shared/odoo.js';
import { sameProduct } from './odoo-policy.js';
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
      const contribution = { host: shop.host ?? '', units: part.units, checkedAt: part.checked };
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
    if (!match || confirmed.has(order.version)) continue;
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
  items: StockItem[],
  seconds: number,
) {
  if (!pools.size) return;
  for (const item of items) {
    const pool = pools.get(item.id);
    if (!pool || pool.companyId !== item.companyId) continue;
    const check = history[item.companyId];
    const balance = check?.items[item.id];
    if (!balance) continue;
    try {
      websiteReservation(pools, item, seconds);
    } catch {
      check.issues[item.id] = problem;
      delete check.usingSaved?.[item.id];
    }
    balance.units += pool.units;
    balance.website = { units: pool.units, checkedAt: pool.checked, shops: pool.shops };
  }
}
