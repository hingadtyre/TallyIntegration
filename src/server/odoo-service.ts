import { randomUUID } from 'node:crypto';
import type { Snapshot, StockItem } from '../shared/contracts.js';
import { isWholeUnit, shopQuantity, type ShopDraft } from '../shared/odoo.js';
import type {
  ShopDashboard,
  ShopLink,
  ShopProduct,
  ShopRow,
  WebLine,
  WebsiteBillMatch,
  WebsiteBillRule,
} from '../shared/odoo.js';
import { OdooClient, checkHost, type ShopApi } from '../adapters/odoo.js';
import { channels, encodeChannels } from './storage/odoo-channel.js';
import { PollingLoop } from './polling.js';
import { InputError, requireCompany, requireText } from './validation.js';
import {
  currentWebsiteBill,
  findWebsiteBills,
  localWebsiteTally,
  requireWebsiteStock,
  websiteBillField,
  websiteOrders,
  type WebsiteTally,
} from './odoo-order-matching.js';
import { websitePools } from './website-reservations.js';
import { savedFlipkartReservations } from './saved-calculation.js';
import {
  currentStock,
  planRow,
  sameProduct,
  sameVersion,
  type Reservations,
} from './odoo-policy.js';
import type { Store } from './store.js';
import type { ShopKey } from './odoo-key.js';

export interface Channel {
  connectionCheckedAt?: string;
  connectionCheckFailed?: boolean;
  catalogueCheckedAt?: string;
  catalogueFailed?: boolean;
  lastOrdersAt?: string;
  ordersProblem?: string;
  needsVerification?: boolean;
  feedback?: string[];
  syncQuantity: boolean;
  host: string;
  companyId: string;
  enabled: boolean;
  links: ShopLink[];
  products: ShopProduct[];
  orders: WebLine[];
  confirmed: string[];
  billRule?: WebsiteBillRule;
  billMatches?: WebsiteBillMatch[];
  checked?: string;
  lastRun?: string;
  problem?: string;
  history: ShopDashboard['history'];
}
function empty(): Channel {
  return {
    syncQuantity: false,
    host: '',
    companyId: '',
    enabled: false,
    links: [],
    products: [],
    orders: [],
    confirmed: [],
    history: [],
  };
}
const now = () => new Date().toISOString();
const message = (e: unknown) =>
  e instanceof InputError
    ? e.message
    : 'Odoo check interrupted. Refresh and review before continuing.';
function ensure(test: unknown, why: string): asserts test {
  if (!test) throw new InputError(why, 409);
}
function advertisingOptions(
  syncQuantity: boolean,
  input: Record<string, unknown>,
  link?: ShopLink,
) {
  const {
    tyreFloor = link?.tyreFloor ?? false,
    tyreAdvertise100 = link?.tyreAdvertise100 ?? false,
  } = input;
  ensure(
    typeof tyreFloor === 'boolean' && typeof tyreAdvertise100 === 'boolean',
    'Choose the advertising options again.',
  );
  ensure(syncQuantity || (!tyreFloor && !tyreAdvertise100), 'This shop only updates visibility.');
  return { tyreFloor, tyreAdvertise100 };
}
function advertisingSummary(link: ShopLink) {
  if (link.product.quantity === null) return '';
  return ` - Minimum of 5 ${link.tyreFloor ? 'on' : 'off'}, Advertise 100 ${link.tyreAdvertise100 ? 'on' : 'off'}`;
}
function matchesDraft(row: ShopRow, draft: ShopDraft) {
  // Older drafts always advertised the real count. A fixed quantity can mask a stock change.
  return (
    draft.kind === 'zero' ||
    (row.available === (draft.available ?? draft.quantity) && shopQuantity(row) === draft.quantity)
  );
}
function sample(s: Snapshot, company: string, syncQuantity: boolean) {
  return s.items
    .filter((i) => i.companyId === company)
    .slice(0, 12)
    .map((item, i): ShopProduct => ({
      id: i + 1,
      name: item.name,
      reference: 'DEMO-' + (100 + i),
      variant: i + 1,
      unit: 1,
      published: true,
      canPublish: true,
      quantity: syncQuantity ? 0 : null,
      edited: now(),
      url: '',
    }));
}
class DemoShop implements ShopApi {
  private products: ShopProduct[];
  constructor(products: ShopProduct[]) {
    this.products = structuredClone(products);
  }
  async catalog() {
    return this.products;
  }
  async orders() {
    return [];
  }
  async read(id: number) {
    return { ...this.products.find((p) => p.id === id)! };
  }
  async update(id: number, quantity: number, publish?: boolean) {
    const p = this.products.find((r) => r.id === id)!;
    Object.assign(p, {
      quantity: p.quantity === null ? null : quantity,
      published: publish ?? p.published,
      edited: now(),
    });
  }
}

export class OdooService {
  private shops: Channel[];
  private poll: PollingLoop;
  private stopped = false;
  constructor(
    private store: Store,
    private snapshot: () => Snapshot,
    private key: Pick<ShopKey, 'read' | 'save' | 'clear'>,
    private blocked: () => boolean,
    private client: (host: string, key: string, syncQuantity: boolean) => ShopApi = (
      host,
      key,
      syncQuantity,
    ) => new OdooClient(host, key, fetch, syncQuantity),
    private readonly onPending?: (companyId: string) => void,
    private readonly websiteTally: WebsiteTally = localWebsiteTally,
    private readonly refreshStock?: (companyId: string) => Promise<boolean>,
  ) {
    this.shops = channels(store.readOdoo());
    this.poll = new PollingLoop({
      // One failed shop must not slow the checks for every other company.
      backoffOnFailure: false,
      intervalMilliseconds: () =>
        this.store.readStockWithoutActivity().settings.tallySeconds * 1000,
      enabled: () => !this.stopped && !this.blocked() && this.shops.some((d) => d.links.length > 0),
      task: async () => {
        let ok = true;
        for (const shop of this.shops) {
          if (this.stopped || this.blocked()) break;
          if (!shop.links.length) continue;
          try {
            await this.worker(shop).pass(shop.enabled && shop.links.some((l) => !l.paused));
          } catch {
            ok = false;
          }
        }
        return ok;
      },
      unexpectedError: () => {},
      nextRunChanged: () => {},
    });
  }
  start() {
    this.poll.start();
  }
  stop() {
    this.stopped = true;
    this.poll.stop();
  }
  idle() {
    return this.poll.idle();
  }
  private worker(shop: Channel) {
    return new ShopSession(shop, {
      store: this.store,
      snapshot: this.snapshot,
      key: this.key,
      blocked: () => this.stopped || this.blocked(),
      client: this.client,
      websiteTally: this.websiteTally,
      refreshStock: this.refreshStock,
      save: (next) => {
        const shops = [...this.shops];
        const index = shops.indexOf(shop);
        if (index >= 0) shops.splice(index, 1, ...(next.host ? [next] : []));
        else if (next.host) shops.push(next);
        const company = this.store.saveOdoo(encodeChannels(shops));
        this.shops = shops;
        if (company) this.onPending?.(company);
      },
      shops: () => this.shops,
      refreshPeers: async (items) => {
        for (const other of this.shops) {
          if (
            other !== shop &&
            other.companyId === shop.companyId &&
            other.links.some((l) => items.has(l.itemId))
          ) {
            await this.scan(other);
          }
        }
      },
    });
  }
  private async scan(shop: Channel) {
    try {
      await this.worker(shop).pass(false);
    } catch (error) {
      // A failed read is isolated only after its stale evidence was invalidated on disk.
      if (channels(this.store.readOdoo()).find((s) => s.host === shop.host)?.checked) throw error;
    }
  }
  async refreshForStock(companyId: string) {
    await this.poll.runScoped(async () => {
      for (const shop of this.shops) {
        if (this.stopped || this.blocked()) return;
        if (shop.companyId === companyId && shop.links.length) await this.scan(shop);
      }
    });
  }
  async orderMatching(action: string, input: Record<string, unknown>): Promise<unknown> {
    const shop = this.shops.find(
      (item) => item.host === input.host && item.companyId === input.companyId,
    );
    ensure(shop, 'Choose an Odoo shop linked to this Tally company.');
    if (action === 'orders') return websiteOrders(shop, this.snapshot());
    let result: unknown;
    await this.poll
      .runScoped(async () => {
        ensure(this.shops.includes(shop), 'Reload the current Odoo connection.');
        result = await this.worker(shop).matchOrders(action, input);
      })
      .finally(() => this.poll.ensureScheduled());
    return result;
  }

  async command(action: string, input: Record<string, unknown>): Promise<ShopDashboard> {
    if (action === 'status') {
      const shop = this.shops.find((s) => s.host === input.host);
      ensure(
        !input.host || (shop && shop.companyId === input.companyId),
        'Reload the current Odoo connection.',
      );
      return this.worker(shop ?? empty()).dashboard();
    }
    let result: ShopDashboard | undefined;
    await this.poll
      .runScoped(async () => {
        const adding = action === 'connect';
        const host =
          adding && this.store.mode === 'demo'
            ? input.host
              ? checkHost(input.host)
              : 'sample.odoo.com'
            : checkHost(input.host);
        const shop = this.shops.find((s) => s.host === host);
        ensure((adding && input.add !== false) || shop, 'Reload the current Odoo connection.');
        ensure(
          !adding || !shop || !input.add,
          'This Odoo shop is already connected. Use Manage connection.',
        );
        result = await this.worker(shop ?? empty()).command(action, { ...input, host });
      })
      .finally(() => this.poll.ensureScheduled());
    return result!;
  }
}

// One session always belongs to one host. The workspace loop serializes mutations
// across hosts because several shops can draw on the same stock.
interface ShopContext {
  store: Store;
  snapshot: () => Snapshot;
  key: Pick<ShopKey, 'read' | 'save' | 'clear'>;
  blocked: () => boolean;
  client: (host: string, key: string, syncQuantity: boolean) => ShopApi;
  save: (data: Channel) => void;
  shops: () => Channel[];
  refreshPeers: (items: Set<string>) => Promise<void>;
  websiteTally: WebsiteTally;
  refreshStock?: (companyId: string) => Promise<boolean>;
}
class ShopSession {
  constructor(
    private data: Channel,
    private context: ShopContext,
  ) {}
  private persist() {
    this.context.save(this.data);
  }
  async matchOrders(action: string, input: Record<string, unknown>) {
    ensure(!this.context.blocked(), 'Odoo changes are disabled in this workspace.');
    const shop = this.data;
    const snapshot = this.context.snapshot();
    const tally = this.context.websiteTally;
    const company = requireCompany(snapshot, shop.companyId);
    if (action === 'bill-ledgers' || action === 'save-bill-rule') {
      const ledgers =
        snapshot.mode === 'demo'
          ? [{ externalId: 'sample-website-sales', name: 'Sample website sales' }]
          : await tally(snapshot.settings.tallyUrl).listLedgers({
              externalId: company.id.slice('tally:'.length),
              name: company.name,
            });
      if (action === 'bill-ledgers') return ledgers;
      const ledger = ledgers.find((item) => item.externalId === input.ledgerId);
      ensure(ledger, 'Choose an available Tally ledger.');
      ensure(
        !this.context.blocked() &&
          snapshot.settings.tallyUrl === this.context.snapshot().settings.tallyUrl,
        'The Tally connection changed. Load the ledgers again.',
      );
      shop.billRule = {
        ledgerId: ledger.externalId,
        ledgerName: ledger.name,
        field: websiteBillField(input.field),
      };
      this.persist();
      return websiteOrders(shop, this.context.snapshot());
    }
    if (action === 'refresh-orders') {
      // Include orders for products added since the last catalogue import.
      await this.pass(false);
      return websiteOrders(shop, this.context.snapshot());
    }
    if (action === 'unlink-bill') {
      const match = shop.billMatches?.find(
        (entry) => entry.id === input.billId && entry.orderKey === input.orderKey,
      );
      ensure(match, 'This bill match is no longer available.');
      await this.pass(false);
      ensure(
        !this.context.blocked() && currentWebsiteBill(shop, match),
        'The website order changed. Verify its current lines before removing this match.',
      );
      const versions = new Set(match.versions);
      this.data = {
        ...shop,
        billMatches: shop.billMatches!.filter((entry) => entry !== match),
        confirmed: shop.confirmed.filter((version) => !versions.has(version)),
        history: [...shop.history],
      };
      this.record('Removed Tally bill match for website order ' + match.order);
      this.persist();
      return websiteOrders(this.data, this.context.snapshot());
    }
    const claimed = (billId: string) =>
      this.context.store.marketplaceBillClaimed(company.id, billId);
    if (action === 'find-bill') {
      return (await findWebsiteBills(shop, snapshot, tally, input, claimed)).choices;
    }
    if (action !== 'confirm-bill')
      throw new InputError('Unknown Odoo order matching command.', 404);
    const billId = requireText(input.billId, 'Tally bill');
    const review = requireText(input.review, 'Bill review');
    const already = shop.billMatches?.find(
      (match) =>
        match.id === billId &&
        (match.orderKey === input.orderKey || match.order === input.orderKey),
    );
    await this.pass(false);
    if (already && currentWebsiteBill(shop, already)) return websiteOrders(shop, snapshot);
    ensure(
      snapshot.mode === 'demo' || (await this.context.refreshStock?.(company.id)),
      'Could not refresh Tally stock. The order reservation was kept.',
    );
    const checked = this.context.snapshot();
    const result = await findWebsiteBills(shop, checked, tally, input, claimed);
    const choice = result.choices.find((candidate) => candidate.id === billId);
    ensure(
      choice?.review && choice.review === review,
      choice?.issue || 'The order or bill changed. Find the bill again.',
    );
    const latest = this.context.snapshot();
    ensure(
      !this.context.blocked() &&
        checked.settings.tallyUrl === latest.settings.tallyUrl &&
        !claimed(billId),
      'The bill or Tally connection changed while checking the match.',
    );
    requireWebsiteStock(latest, result.items);
    for (const { item } of result.items.values()) {
      const current = latest.items.find((candidate) => candidate.id === item.id);
      ensure(
        current?.version === item.version && current.observedAt === item.observedAt,
        'Tally stock changed while checking the bill. Review it again.',
      );
    }
    const match: WebsiteBillMatch = {
      id: billId,
      number: choice.number,
      date: choice.date,
      order: result.order,
      orderKey: result.key,
      versions: result.versions,
      items: [...result.items.keys()],
      ledgerId: shop.billRule!.ledgerId,
      matchedAt: now(),
    };
    this.data = {
      ...shop,
      billMatches: [...(shop.billMatches ?? []), match],
      confirmed: [...new Set([...shop.confirmed, ...result.versions])],
      history: [...shop.history],
    };
    this.record('Matched website order ' + result.order + ' to Tally bill ' + choice.number);
    this.persist();
    return websiteOrders(this.data, latest);
  }
  private record(text: string, productId?: number) {
    this.data.history.unshift({ at: now(), message: text, productId });
    this.data.history.length = Math.min(80, this.data.history.length);
  }
  private async remote() {
    const d = this.data;
    if (this.context.store.mode === 'demo') return new DemoShop(d.products);
    return this.context.client(
      d.host,
      await this.context.key.read(d.host, d.companyId),
      d.syncQuantity,
    );
  }
  private rows(s: Snapshot, mode: 'active' | 'resume' | 'review' = 'active') {
    const d = this.data;
    if (!d.host) return [];
    const items = new Map(s.items.filter((i) => i.companyId === d.companyId).map((i) => [i.id, i]));
    const links = new Map(d.links.map((l) => [l.product.id, l]));
    let getSaved: Reservations | undefined;
    const reservations = (item: StockItem) => {
      if (s.mode === 'demo') return { units: 0, checkedAt: now(), fallback: false };
      getSaved ??= savedFlipkartReservations(
        this.context.store,
        s,
        d.companyId,
        s.listings.filter((l) => l.itemId && items.has(l.itemId)),
      );
      return getSaved(item);
    };
    const confirmed = new Set(d.confirmed);
    const byVariant = new Map<number, WebLine[]>();
    for (const line of d.orders) {
      if (!line.units || confirmed.has(line.version)) continue;
      const lines = byVariant.get(line.variant) ?? [];
      lines.push(line);
      byVariant.set(line.variant, lines);
    }
    const pools = websitePools(this.context.shops());
    const own = websitePools(d);
    const rows = d.products.map((p) => {
      const link = links.get(p.id);
      const pool = link && pools.get(link.itemId);
      const lines = pool?.lines ?? byVariant.get(p.variant) ?? [];
      const resume = mode === 'resume' || (mode === 'review' && link?.draft?.kind === 'resume');
      const mapped = link && link.paused && resume ? { ...link, paused: false } : link;
      const uncertain = pool?.invalid;
      const row = planRow(
        s,
        p,
        mapped,
        link && items.get(link.itemId),
        lines,
        reservations,
        uncertain ? undefined : pool?.checked,
      );
      // Display each order on its own listing. The balance includes every pack size.
      row.contributions = pool?.shops;
      row.lines = (link ? (own.get(link.itemId)?.lines ?? []) : lines).filter(
        (o) => o.variant === (link?.product.variant ?? p.variant),
      );
      row.link = link;
      return row;
    });
    for (const link of d.links)
      if (!d.products.some((p) => p.id === link.product.id)) {
        const lines = pools.get(link.itemId)?.lines ?? [];
        const row = planRow(s, link.product, link, items.get(link.itemId), lines, reservations);
        rows.push({
          ...row,
          missingFromCatalogue: true,
          contributions: pools.get(link.itemId)?.shops,
          lines: (own.get(link.itemId)?.lines ?? []).filter(
            (o) => o.variant === link.product.variant,
          ),
          action: 'Pause',
          reason: 'Missing from the active website catalogue. Review mapping.',
        });
      }
    return rows;
  }
  dashboard(): ShopDashboard {
    const { host, companyId, enabled, checked, lastRun, problem, history } = this.data;
    return {
      catalogueCheckedAt: this.data.catalogueCheckedAt,
      catalogueFailed: this.data.catalogueFailed,
      needsVerification: this.data.needsVerification,
      feedback: this.data.feedback,
      connected: !!host,
      syncQuantity: this.data.syncQuantity,
      host,
      companyId,
      enabled,
      checked,
      lastRun,
      problem: problem ?? this.data.ordersProblem,
      history,
      demo: this.context.store.mode === 'demo',
      rows: host
        ? this.rows(this.context.snapshot(), 'review').map((row) => {
            const link = row.link;
            if (!link?.draft) return row;
            const draft = link.draft;
            if (
              row.missingFromCatalogue ||
              !row.product.canPublish ||
              !sameVersion(row.product, link.product) ||
              draft.edited !== row.product.edited ||
              draft.paused !== link.paused ||
              draft.packSize !== (link.packSize ?? 1)
            )
              return {
                ...row,
                draftProblem: 'Listing or mapping changed. Discard and review the mapping.',
              };
            if (draft.kind === 'calculate' && row.action === 'Current')
              return { ...row, link: { ...link, draft: undefined } };
            if (!matchesDraft(row, draft))
              return {
                ...row,
                draftProblem:
                  row.available === null
                    ? row.reason
                    : draft.kind === 'resume'
                      ? 'Stock changed. Prepare Resume sync again.'
                      : 'Stock changed. Calculate again before publishing.',
              };
            return row;
          })
        : [],
    };
  }
  private invalidateOrders(error: unknown) {
    const d = this.data;
    if (d.checked) d.lastOrdersAt = d.checked;
    delete d.checked;
    d.ordersProblem = message(error);
    this.persist();
  }
  private async pull() {
    const d = this.data;
    try {
      const api = await this.remote();
      Object.assign(d, await this.readCatalogue(api, await api.catalog()));
      d.feedback = undefined;
      return api;
    } catch (error) {
      d.catalogueFailed = true;
      this.invalidateOrders(error);
      throw error;
    }
  }
  private async readCatalogue(api: ShopApi, products: ShopProduct[]) {
    ensure(
      new Set(products.map((p) => p.id)).size === products.length,
      'Duplicate products in Odoo. Check the catalogue.',
    );
    const checked = now();
    const orders = await this.readOrders(api, products);
    return {
      products,
      orders,
      checked,
      catalogueCheckedAt: checked,
      catalogueFailed: false,
      lastOrdersAt: checked,
      ordersProblem: undefined,
      problem: undefined,
      confirmed: this.data.confirmed.filter((v) =>
        orders.some((o) => o.units > 0 && o.version === v),
      ),
    };
  }
  private pause(l: ShopLink, reason: string) {
    delete l.draft;
    if (!l.paused) this.record('Paused ' + l.product.name + ' - ' + reason, l.product.id);
    l.paused = true;
    l.error = reason;
    this.persist();
  }
  private async write(api: ShopApi, row: ShopRow, manualZero = false) {
    const link = row.link!;
    const p = row.product;
    const quantity = row.action === 'Clear' || manualZero ? 0 : shopQuantity(row)!;
    const visibility = row.action === 'Hide' ? false : row.action === 'Restore' ? true : undefined;
    const expected = {
      ...p,
      quantity: this.data.syncQuantity ? quantity : null,
      published: visibility ?? p.published,
    };
    // An interrupted write must never be interpreted as permission to reopen a product.
    link.paused = true;
    link.error = 'Unconfirmed write. Review Odoo before resuming.';
    this.persist();
    let after: ShopProduct;
    try {
      let acknowledged = false;
      try {
        await api.update(p.id, quantity, visibility);
        acknowledged = true;
      } catch {
        /* Check the result but never claim an unacknowledged hide. */
      }
      after = await api.read(p.id);
      ensure(acknowledged, 'Unconfirmed write. Check Odoo before resuming.');
      ensure(
        sameProduct(expected, after) &&
          after.quantity === expected.quantity &&
          after.published === expected.published,
        'Result differs from the intended update. Review Odoo.',
      );
    } catch (e) {
      this.record('Check ' + p.name + ' - ' + message(e), p.id);
      link.error = message(e);
      this.persist();
      return;
    }
    link.product = after;
    link.paused = manualZero;
    link.error = manualZero ? 'Manual zero. Resume sync to restore automatic updates.' : undefined;
    if (manualZero || (link.draft?.kind === 'calculate' && row.action !== 'Clear'))
      delete link.draft;
    link.checked = link.changed = now();
    if (visibility !== undefined) link.hidden = !visibility;
    this.data.products = this.data.products.map((r) => (r.id === after.id ? after : r));
    this.record(
      row.action +
        ' - ' +
        p.name +
        ' - ' +
        quantity +
        (quantity !== row.available && row.available !== null && !manualZero
          ? ` advertised (${row.available} complete ${row.available === 1 ? 'set' : 'sets'})`
          : ' available') +
        (row.action === 'Clear' ? ' (stale count hidden)' : ''),
      p.id,
    );
    this.persist();
  }
  private async readOrders(api: ShopApi, products: ShopProduct[]) {
    // Include previously verified variants even if removed from the catalogue.
    const eligible = products.filter((p) => p.variant && p.unit);
    const variants = new Set(eligible.map((p) => p.variant));
    for (const { product } of this.data.links)
      if (!variants.has(product.variant)) eligible.push(product);
    const reserved = [...websitePools(this.data).values()].flatMap((pool) => pool.lines);
    const orders = await api.orders(eligible, reserved);
    ensure(
      new Set(orders.map((o) => o.id)).size === orders.length,
      'Duplicate Odoo order lines. Refresh orders.',
    );
    return orders;
  }
  private async refreshOrders(api: ShopApi) {
    const d = this.data;
    const at = now();
    const orders = await this.readOrders(api, d.products).catch((error) => {
      this.invalidateOrders(error);
      throw error;
    });
    d.orders = orders;
    d.checked = at;
    d.lastOrdersAt = at;
    delete d.ordersProblem;
    d.confirmed = d.confirmed.filter((v) => orders.some((o) => o.units > 0 && o.version === v));
    this.persist();
  }
  async pass(apply: boolean, limitId?: number) {
    const d = this.data;
    try {
      ensure(d.host, 'Connect a shop first.');
      const api = await this.pull();
      if (!apply) return;
      this.persist();
      ensure(!this.context.blocked(), 'Updates are disabled in this workspace.');
      await this.context.refreshPeers(
        new Set(d.links.filter((l) => !l.paused).map((l) => l.itemId)),
      );
      d.lastRun = now();
      const rows = this.rows(this.context.snapshot()).filter(
        (r) =>
          r.link &&
          !r.link.paused &&
          (!limitId || r.link.itemId === d.links.find((l) => l.product.id === limitId)?.itemId),
      );
      rows.sort((a, b) => Number(b.action === 'Hide') - Number(a.action === 'Hide'));
      for (const row of rows) {
        if (this.context.blocked()) break;
        const l = row.link!;
        if (row.action === 'Pause') {
          this.pause(l, row.reason);
          continue;
        }
        if (row.action === 'Hold' || row.action === 'Current') {
          if (row.action === 'Current' && l.draft?.kind === 'calculate') delete l.draft;
          l.checked = now();
          continue;
        }
        // Check the product last so an edit during the order scan cannot be overwritten.
        if (row.action !== 'Clear') {
          await this.context.refreshPeers(new Set([l.itemId]));
          await this.refreshOrders(api);
        }
        const before = await api.read(row.product.id);
        if (!sameVersion(before, row.product) || !before.canPublish) {
          this.pause(l, 'Odoo changed during review.');
          continue;
        }
        // Re-read reservations and stock after network I/O, including the zero shortcut.
        const current = this.rows(this.context.snapshot()).find((r) => r.product.id === before.id);
        if (
          !current ||
          current.action !== row.action ||
          current.available !== row.available ||
          this.context.blocked()
        )
          continue;
        await this.write(api, current);
      }
    } catch (e) {
      d.problem = message(e);
      if (d.history[0]?.message !== d.problem) this.record(d.problem);
      throw e;
    } finally {
      this.persist();
    }
  }

  private prepare(s: Snapshot, ids: unknown, kind: unknown) {
    ensure(Array.isArray(ids) && ids.length > 0, 'Select listings to calculate.');
    ensure(kind === 'calculate' || kind === 'zero' || kind === 'resume', 'Choose a stock action.');
    const wanted = new Set(ids);
    const rows = this.rows(s, kind === 'resume' ? 'resume' : 'active').filter(
      (r) => r.link && wanted.has(String(r.product.id)),
    );
    ensure(rows.length === wanted.size, 'Mapping changed. Refresh inventory.');
    let saved = 0;
    const skipped: string[] = [];
    for (const row of rows) {
      const l = row.link!;
      if ((kind === 'calculate' && l.paused) || (kind === 'resume' && !l.paused)) {
        skipped.push(row.product.name + ' - ' + (l.paused ? 'Paused' : 'Already active'));
        continue;
      }
      if (kind === 'calculate' && l.draft?.kind === 'zero') {
        skipped.push(row.product.name + ' - Review or discard the manual zero first');
        continue;
      }
      if (kind === 'calculate' && row.action === 'Current') {
        if (l.draft?.kind === 'calculate') delete l.draft;
        skipped.push(row.product.name + ' - Already in sync');
        continue;
      }
      const quantity = kind === 'zero' ? 0 : shopQuantity(row);
      if (
        quantity === null ||
        !row.product.canPublish ||
        !sameVersion(row.product, l.product) ||
        !this.data.products.some((p) => p.id === row.product.id)
      ) {
        skipped.push(row.product.name + ' - ' + row.reason);
        continue;
      }
      l.draft = {
        id: randomUUID(),
        kind,
        quantity,
        ...(kind !== 'zero' && row.available !== null && { available: row.available }),
        edited: row.product.edited,
        paused: l.paused,
        packSize: l.packSize ?? 1,
      };
      saved++;
    }
    this.data.feedback = [saved + ' saved - ' + skipped.length + ' skipped', ...skipped];
    this.record('Drafts - ' + this.data.feedback[0]);
  }
  private async publishDrafts(tokens: unknown, discard: boolean) {
    const d = this.data;
    ensure(Array.isArray(tokens) && tokens.length > 0, 'Choose drafts to review.');
    const selected = d.links.filter((l) => l.draft && tokens.includes(l.draft.id));
    ensure(
      selected.length === tokens.length,
      'Proposals changed. Review the latest saved proposals.',
    );
    if (discard) {
      for (const l of selected) delete l.draft;
      d.feedback = ['Discarded ' + selected.length + ' proposals.'];
      return;
    }
    ensure(
      !d.needsVerification,
      'Verify this restored shop and refresh inventory before publishing.',
    );
    const api = await this.pull();
    this.persist();
    d.feedback = [];
    const heldDrafts: Record<string, string> = {};
    for (const l of selected) {
      const draft = l.draft!;
      try {
        const zero = draft.kind === 'zero';
        if (!zero) {
          await this.context.refreshPeers(new Set([l.itemId]));
          await this.refreshOrders(api);
        }
        const p = await api.read(l.product.id);
        if (!p.canPublish || !sameVersion(l.product, p)) {
          this.pause(l, 'Odoo changed during review.');
          throw new InputError('Product changed. Refresh and review the mapping.', 409);
        }
        ensure(
          p.edited === draft.edited &&
            l.paused === draft.paused &&
            (l.packSize ?? 1) === draft.packSize,
          'Product or mapping changed. Refresh and recalculate.',
        );
        const current = this.rows(
          this.context.snapshot(),
          draft.kind === 'resume' ? 'resume' : 'active',
        ).find((r) => r.product.id === p.id);
        ensure(
          current && sameVersion(current.product, p) && d.products.some((v) => v.id === p.id),
          'Listing changed. Review it again.',
        );
        ensure(
          matchesDraft(current, draft),
          'Stock changed or is unavailable. Recalculate before publishing.',
        );
        ensure(!this.context.blocked(), 'Updates are disabled.');
        const row: ShopRow = zero
          ? {
              ...current,
              action: p.published ? 'Hide' : p.quantity ? 'Update' : 'Current',
            }
          : current;
        if (row.action !== 'Current') {
          await this.write(api, row, zero);
          ensure(
            !l.paused || (zero && l.error?.startsWith('Manual zero.')),
            l.error || 'Check the result in Odoo.',
          );
        } else {
          l.paused = zero;
          l.error = zero ? 'Manual zero. Resume sync to restore automatic updates.' : undefined;
        }
        delete l.draft;
        const message =
          p.name +
          ' - ' +
          draft.quantity +
          (draft.available !== undefined && draft.quantity !== draft.available
            ? ' advertised'
            : draft.quantity === 1
              ? ' set'
              : ' sets') +
          (zero ? ' - Paused' : draft.kind === 'resume' ? ' - Resumed' : '');
        d.feedback.push(message);
        this.record('Published ' + message, p.id);
      } catch (e) {
        heldDrafts[draft.id] = message(e);
        d.feedback.push(l.product.name + ' - Held - ' + message(e));
        this.record('Held ' + l.product.name + ' - ' + message(e), l.product.id);
      }
      this.persist();
    }
    if (Object.keys(heldDrafts).length) return heldDrafts;
  }
  async command(action: string, input: Record<string, unknown>): Promise<ShopDashboard> {
    ensure(!this.context.blocked(), 'Odoo changes are disabled in this workspace.');
    const s = this.context.snapshot();
    const d = this.data;
    const company = s.companies.find((c) => c.id === input.companyId);
    ensure(
      company && (!d.companyId || d.companyId === company.id),
      'Choose the company linked to Odoo.',
    );
    if (action === 'connect') {
      const demo = s.mode === 'demo';
      const host = checkHost(input.host);
      ensure(
        !d.host || d.host === host,
        'Disconnect the current shop before changing its address.',
      );
      const key = String(input.key ?? '').trim();
      ensure(demo || /^[a-zA-Z0-9._-]{20,256}$/.test(key), 'Enter an Odoo API key.');
      const syncQuantity = input.syncQuantity;
      ensure(typeof syncQuantity === 'boolean', 'Choose how to update Odoo.');
      ensure(
        !d.host || d.syncQuantity === syncQuantity,
        'Disconnect before changing the stock mode.',
      );
      const api = demo
        ? new DemoShop(d.host ? d.products : sample(s, company.id, syncQuantity))
        : this.context.client(host, key, syncQuantity);
      // A rejected replacement key must not invalidate the working key's catalogue.
      const products = await api.catalog();
      const catalogue = await this.readCatalogue(api, products).catch((error) => {
        if (d.host) this.invalidateOrders(error);
        throw error;
      });
      if (!demo) await this.context.key.save(host, company.id, key);
      Object.assign(d, catalogue);
      d.connectionCheckedAt = now();
      d.connectionCheckFailed = false;
      if (!d.host) d.enabled = true;
      delete d.needsVerification;
      d.host = host;
      d.syncQuantity = syncQuantity;
      d.companyId = company.id;
      this.record('Connected ' + host + ' - ' + company.name);
    } else {
      ensure(d.host && input.host === d.host, 'Reload the current Odoo connection.');
      if (action === 'check') {
        // Test saved catalogue access without importing orders or changing stock evidence.
        try {
          await (await this.remote()).catalog();
          d.connectionCheckFailed = false;
        } catch (error) {
          d.connectionCheckFailed = true;
          throw error;
        } finally {
          d.connectionCheckedAt = now();
          this.persist();
        }
        return this.dashboard();
      }
      if (action === 'disconnect') {
        ensure(!d.enabled, 'Pause automatic sync before disconnecting.');
        if (d.links.length) {
          await this.pull();
          this.persist();
          ensure(
            ![...websitePools(d).values()].some((pool) => pool.units > 0),
            'Resolve outstanding Odoo order deductions before disconnecting.',
          );
        }
        if (s.mode !== 'demo') this.context.key.clear(d.host);
        this.data = empty();
      } else if (action === 'preview' || action === 'sync') {
        if (action === 'sync') ensure(d.enabled, 'Resume automatic updates first.');
        await this.pass(action === 'sync');
        if (action === 'preview') delete d.needsVerification;
      } else if (action === 'draft') {
        this.prepare(s, input.ids, input.kind);
      } else if (action === 'publish' || action === 'discard') {
        const heldDrafts = await this.publishDrafts(input.tokens, action === 'discard');
        this.persist();
        return { ...this.dashboard(), heldDrafts };
      } else if (action === 'toggle') {
        ensure(typeof input.enabled === 'boolean', 'Select the sync state.');
        ensure(
          !input.enabled || !d.needsVerification,
          'Verify this restored shop and refresh inventory before resuming.',
        );
        d.enabled = input.enabled;
        this.record(d.enabled ? 'Automatic checks enabled' : 'Automatic checks paused');
        this.persist();
        if (d.enabled) await this.pass(true);
      } else {
        const link = d.links.find((l) => l.product.id === input.id);
        const p = d.products.find((r) => r.id === input.id) ?? link?.product;
        ensure(p && input.edited === p.edited, 'Refresh and review the current Odoo product.');
        if (action === 'link' || action === 'resume') {
          ensure(
            d.products.some((product) => product.id === p.id),
            'Refresh and review the current Odoo catalogue.',
          );
          if (action === 'resume') ensure(link?.paused, 'This listing is no longer paused.');
          if (action === 'link')
            ensure(
              input.keepPaused === undefined || typeof input.keepPaused === 'boolean',
              'Choose whether to pause this listing.',
            );
          const item = s.items.find((i) => i.companyId === d.companyId && i.id === input.itemId);
          ensure(
            item && item.name === input.itemName && item.unit === input.unit,
            'Verify the selected Tally item again.',
          );
          ensure(isWholeUnit(item.unit), 'Choose a Tally item counted in whole units.');
          ensure(
            p.variant && p.unit && p.canPublish,
            'Only publishable single-variant products in units are eligible.',
          );
          ensure(
            action === 'link' ? !link : link && link.itemId === item.id,
            'Review the current mapping before continuing.',
          );
          const packSize = input.packSize ?? 1;
          ensure(
            typeof packSize === 'number' &&
              Number.isSafeInteger(packSize) &&
              packSize >= 1 &&
              packSize <= 1000000,
            'Enter a positive whole number for Set of.',
          );
          ensure(!link || packSize === (link.packSize ?? 1), 'Edit Set of separately.');
          const options = advertisingOptions(
            d.syncQuantity,
            action === 'resume' ? {} : input,
            link,
          );
          ensure(
            !link || (link.product.variant === p.variant && link.product.unit === p.unit),
            'The Odoo variant or unit changed. Resolve outstanding orders before remapping.',
          );
          const hidden = !!link?.hidden && sameVersion(link.product, p) && !p.published;
          ensure(
            p.published || hidden,
            'This product was hidden manually. Publish it in Odoo before mapping.',
          );
          const actual = await (await this.remote()).read(p.id);
          ensure(
            sameVersion(p, actual) && actual.canPublish,
            'The product changed. Refresh before verifying.',
          );
          const refreshed = this.context.snapshot();
          const latest = refreshed.items.find(
            (i) => i.companyId === d.companyId && i.id === item.id,
          );
          ensure(
            latest && latest.name === item.name && latest.unit === item.unit,
            'The Tally item changed. Verify the mapping again.',
          );
          const verified: ShopLink = {
            packSize,
            ...options,
            itemId: item.id,
            itemName: item.name,
            unit: item.unit,
            product: p,
            hidden,
            paused: action === 'resume' || input.keepPaused === true,
            ...(action === 'link' && input.keepPaused === true && { error: 'Paused by owner.' }),
          };
          d.links = d.links.filter((l) => l !== link).concat(verified);
          this.record(
            'Verified ' +
              p.name +
              ' - ' +
              item.name +
              advertisingSummary(verified) +
              (verified.error ? ' - Paused' : ''),
            p.id,
          );
          if (action === 'resume') {
            this.persist();
            this.prepare(refreshed, [String(p.id)], 'resume');
          }
        } else {
          ensure(link, 'Select a verified mapping.');
          if (action === 'pack' || action === 'unlink') {
            await this.pull();
            this.persist();
            ensure(
              d.products.some((x) => sameVersion(p, x)) || action === 'unlink',
              'Listing changed. Refresh inventory.',
            );
            ensure(
              (action === 'pack' && input.packSize === (link.packSize ?? 1)) ||
                !d.orders.some(
                  (o) =>
                    o.units > 0 &&
                    o.variant === link.product.variant &&
                    !d.confirmed.includes(o.version),
                ),
              'Confirm the existing order deductions before changing Set of or removing the mapping.',
            );
          }
          if (action === 'pack') {
            const packSize = input.packSize;
            ensure(
              typeof packSize === 'number' &&
                Number.isSafeInteger(packSize) &&
                packSize >= 1 &&
                packSize <= 1000000,
              'Enter a positive whole number for Set of.',
            );
            ensure(
              input.previous === (link.packSize ?? 1) &&
                (input.tyreFloor === undefined || input.previousTyreFloor === !!link.tyreFloor) &&
                (input.tyreAdvertise100 === undefined ||
                  input.previousTyreAdvertise100 === !!link.tyreAdvertise100) &&
                d.products.some((x) => x.id === p.id && sameVersion(x, link.product)),
              'Refresh and verify the mapping again.',
            );
            const options = advertisingOptions(d.syncQuantity, input, link);
            if (link.draft?.kind !== 'zero' || packSize !== (link.packSize ?? 1)) delete link.draft;
            Object.assign(link, { packSize, ...options });
            this.record('Set of ' + packSize + ' - ' + p.name + advertisingSummary(link), p.id);
            this.persist();
            if (d.enabled) await this.pass(true, p.id);
          } else if (action === 'pause') {
            delete link.draft;
            this.pause(link, 'Paused by owner.');
          } else if (action === 'unlink') {
            ensure(link.paused, 'Pause automation before removing this mapping.');
            d.links = d.links.filter((l) => l !== link);
            this.record('Removed mapping for ' + p.name + ' - shop unchanged', p.id);
          } else if (action === 'deducted') {
            const item = s.items.find((i) => i.id === link.itemId && i.companyId === d.companyId);
            ensure(
              item && currentStock(s, item) && item.version === input.itemVersion,
              'Refresh Tally and verify the deduction first.',
            );
            const known = d.orders.some((o) => o.version === input.version);
            await this.refreshOrders(await this.remote());
            const line = d.orders.find(
              (o) => o.version === input.version && o.variant === link.product.variant,
            );
            ensure(known && line, 'Order changed. Refresh before matching.');
            const latest = this.context.snapshot();
            const current = latest.items.find(
              (i) => i.companyId === d.companyId && i.id === link.itemId,
            );
            ensure(
              current && current.version === item.version && currentStock(latest, current),
              'Tally changed while checking the order. Verify the deduction again.',
            );
            if (!d.confirmed.includes(line.version)) d.confirmed.push(line.version);
            this.record(
              'Owner confirmed Tally deduction - ' +
                line.order +
                ' - ' +
                line.units +
                ' × ' +
                link.product.name,
              p.id,
            );
            this.persist();
            if (d.enabled) await this.pass(true, p.id);
          } else throw new InputError('Unknown Odoo command.', 404);
        }
      }
    }
    this.persist();
    return this.dashboard();
  }
}
