import { randomUUID } from 'node:crypto';
import type { Snapshot, StockItem } from '../shared/contracts.js';
import type { ShopDashboard, ShopLink, ShopProduct, ShopRow, WebLine } from '../shared/odoo.js';
import { OdooClient, checkHost, type ShopApi } from '../adapters/odoo.js';
import { PollingLoop } from './polling.js';
import { InputError } from './validation.js';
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
  feedback?: string[];
  syncQuantity: boolean;
  host: string;
  companyId: string;
  enabled: boolean;
  links: ShopLink[];
  products: ShopProduct[];
  orders: WebLine[];
  confirmed: string[];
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
  private data: Channel;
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
  ) {
    this.data = JSON.parse(store.readOdoo() ?? 'null') ?? empty();
    this.poll = new PollingLoop({
      intervalMilliseconds: () =>
        this.store.readStockWithoutActivity().settings.tallySeconds * 1000,
      enabled: () => !this.stopped && !this.blocked() && this.data.links.length > 0,
      task: async () => {
        await this.pass(this.data.enabled && this.data.links.some((l) => !l.paused));
        return !this.data.problem;
      },
      unexpectedError: () => {
        this.data.problem = 'Automatic check failed. Refresh the connection.';
        this.persist();
      },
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
  private persist() {
    const company = this.store.saveOdoo(JSON.stringify(this.data));
    if (company) this.onPending?.(company);
  }
  private record(text: string) {
    this.data.history.unshift({ at: now(), message: text });
    this.data.history.length = Math.min(80, this.data.history.length);
  }
  private async remote() {
    const d = this.data;
    if (this.store.mode === 'demo') return new DemoShop(d.products);
    return this.client(d.host, await this.key.read(d.host, d.companyId), d.syncQuantity);
  }
  private rows(s: Snapshot, resuming = false) {
    const d = this.data;
    if (!d.host) return [];
    const items = new Map(s.items.filter((i) => i.companyId === d.companyId).map((i) => [i.id, i]));
    const links = new Map(d.links.map((l) => [l.product.id, l]));
    let getSaved: Reservations | undefined;
    const reservations = (item: StockItem) => {
      if (s.mode === 'demo') return { units: 0, checkedAt: now(), fallback: false };
      getSaved ??= savedFlipkartReservations(
        this.store,
        s,
        d.companyId,
        s.listings.filter((l) => l.itemId && items.has(l.itemId)),
      );
      return getSaved(item);
    };
    const unconfirmed = d.orders.filter((o) => !d.confirmed.includes(o.version));
    const pools = websitePools(d);
    const rows = d.products.map((p) => {
      const link = links.get(p.id);
      const pool = link && pools.get(link.itemId);
      const lines = pool?.lines ?? unconfirmed.filter((o) => o.variant === p.variant);
      const mapped = link && link.paused && resuming ? { ...link, paused: false } : link;
      const uncertain = pool?.invalid;
      const row = planRow(
        s,
        p,
        mapped,
        link && items.get(link.itemId),
        lines,
        reservations,
        uncertain ? undefined : d.checked,
      );
      // Display each order on its own listing. The balance includes every pack size.
      row.lines = lines.filter((o) => o.variant === (link?.product.variant ?? p.variant));
      row.link = link;
      return row;
    });
    for (const link of d.links)
      if (!d.products.some((p) => p.id === link.product.id)) {
        const lines = pools.get(link.itemId)?.lines ?? [];
        const row = planRow(s, link.product, link, items.get(link.itemId), lines, reservations);
        rows.push({
          ...row,
          lines: lines.filter((o) => o.variant === link.product.variant),
          action: 'Pause',
          reason: 'Missing from the active Tyres category. Review mapping.',
        });
      }
    return rows;
  }
  private dashboard(): ShopDashboard {
    const { host, companyId, enabled, checked, lastRun, problem, history } = this.data;
    return {
      feedback: this.data.feedback,
      connected: !!host,
      syncQuantity: this.data.syncQuantity,
      host,
      companyId,
      enabled,
      checked,
      lastRun,
      problem,
      history,
      demo: this.store.mode === 'demo',
      rows: host ? this.rows(this.snapshot()) : [],
    };
  }
  async refreshForStock(companyId: string) {
    if (
      this.data.companyId !== companyId ||
      !this.data.links.length ||
      this.blocked() ||
      this.stopped
    )
      return;
    await this.poll.runScoped(async () => {
      if (
        this.data.companyId !== companyId ||
        !this.data.links.length ||
        this.blocked() ||
        this.stopped
      )
        return;
      // A failed scan marks only shared items unavailable. Other stock can still sync.
      try {
        await this.pass(false);
      } catch (error) {
        // Propagate storage failures if the stale check could not be invalidated.
        for (const pool of this.store.websitePools().values())
          if (pool.companyId === companyId && pool.checked) throw error;
      }
    });
  }
  private async pull(api: ShopApi) {
    const products = await api.catalog();
    ensure(
      new Set(products.map((p) => p.id)).size === products.length,
      'Duplicate products in Odoo. Check the catalogue.',
    );
    const checked = now();
    const orders = await this.readOrders(api, products);
    const d = this.data;
    d.products = products;
    d.orders = orders;
    d.checked = checked;
    d.problem = undefined;
    d.confirmed = d.confirmed.filter((v) => orders.some((o) => o.version === v));
  }
  private pause(l: ShopLink, reason: string) {
    delete l.draft;
    if (!l.paused) this.record('Paused ' + l.product.name + ' · ' + reason);
    l.paused = true;
    l.error = reason;
    this.persist();
  }
  private async write(api: ShopApi, row: ShopRow, manualZero = false) {
    const link = row.link!;
    const p = row.product;
    const quantity = row.action === 'Clear' ? 0 : row.available!;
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
      this.record('Check ' + p.name + ' · ' + message(e));
      link.error = message(e);
      this.persist();
      return;
    }
    link.product = after;
    link.paused = manualZero;
    link.error = manualZero ? 'Manual zero. Resume sync to restore automatic updates.' : undefined;
    if (manualZero) delete link.draft;
    link.checked = link.changed = now();
    if (visibility !== undefined) link.hidden = !visibility;
    this.data.products = this.data.products.map((r) => (r.id === after.id ? after : r));
    this.record(
      row.action +
        ' · ' +
        p.name +
        ' · ' +
        quantity +
        ' available' +
        (row.action === 'Clear' ? ' (stale count hidden)' : ''),
    );
    this.persist();
  }
  private async readOrders(api: ShopApi, products: ShopProduct[]) {
    // Include previously verified variants even if removed from the catalogue.
    const eligible = products.filter((p) => p.variant && p.unit);
    const variants = new Set(eligible.map((p) => p.variant));
    for (const { product } of this.data.links)
      if (!variants.has(product.variant)) eligible.push(product);
    try {
      const reserved = [...websitePools(this.data).values()].flatMap((pool) => pool.lines);
      const orders = await api.orders(eligible, reserved);
      ensure(
        new Set(orders.map((o) => o.id)).size === orders.length,
        'Duplicate Odoo order lines. Refresh orders.',
      );
      return orders;
    } catch (error) {
      this.data.checked = undefined;
      this.persist();
      throw error;
    }
  }
  private async refreshOrders(api: ShopApi) {
    const d = this.data;
    const at = now();
    const orders = await this.readOrders(api, d.products);
    d.orders = orders;
    d.checked = at;
    d.confirmed = d.confirmed.filter((v) => orders.some((o) => o.version === v));
    this.persist();
  }
  private async pass(apply: boolean, limitId?: number) {
    const d = this.data;
    try {
      ensure(d.host, 'Connect a shop first.');
      const api = await this.remote();
      await this.pull(api);
      if (!apply) return;
      this.persist();
      ensure(!this.blocked(), 'Updates are disabled in this workspace.');
      d.lastRun = now();
      const rows = this.rows(this.snapshot()).filter(
        (r) =>
          r.link &&
          !r.link.paused &&
          (!limitId || r.link.itemId === d.links.find((l) => l.product.id === limitId)?.itemId),
      );
      rows.sort((a, b) => Number(b.action === 'Hide') - Number(a.action === 'Hide'));
      for (const row of rows) {
        if (this.stopped || this.blocked()) break;
        const l = row.link!;
        if (row.action === 'Pause') {
          this.pause(l, row.reason);
          continue;
        }
        if (row.action === 'Hold' || row.action === 'Current') {
          l.checked = now();
          continue;
        }
        // Check the product last so an edit during the order scan cannot be overwritten.
        if (row.action !== 'Clear') await this.refreshOrders(api);
        const before = await api.read(row.product.id);
        if (!sameVersion(before, row.product) || !before.canPublish) {
          this.pause(l, 'Odoo changed during review.');
          continue;
        }
        // Re-read reservations and stock after network I/O, including the zero shortcut.
        const current = this.rows(this.snapshot()).find((r) => r.product.id === before.id);
        if (
          !current ||
          current.action !== row.action ||
          current.available !== row.available ||
          this.stopped ||
          this.blocked()
        )
          continue;
        await this.write(api, current);
      }
    } catch (e) {
      d.problem = message(e);
      d.checked = undefined;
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
    const rows = this.rows(s, kind === 'resume').filter(
      (r) => r.link && wanted.has(String(r.product.id)),
    );
    ensure(rows.length === wanted.size, 'Mapping changed. Refresh inventory.');
    let saved = 0;
    const skipped: string[] = [];
    for (const row of rows) {
      const l = row.link!;
      if ((kind === 'calculate' && l.paused) || (kind === 'resume' && !l.paused)) {
        skipped.push(row.product.name + ' · ' + (l.paused ? 'Paused' : 'Already active'));
        continue;
      }
      const quantity = kind === 'zero' ? 0 : row.available;
      if (
        quantity === null ||
        !row.product.canPublish ||
        !sameVersion(row.product, l.product) ||
        !this.data.products.some((p) => p.id === row.product.id)
      ) {
        skipped.push(row.product.name + ' · ' + row.reason);
        continue;
      }
      l.draft = {
        id: randomUUID(),
        kind,
        quantity,
        edited: row.product.edited,
        paused: l.paused,
        packSize: l.packSize ?? 1,
      };
      saved++;
    }
    this.data.feedback = [saved + ' saved · ' + skipped.length + ' skipped', ...skipped];
    this.record('Drafts · ' + this.data.feedback[0]);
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
    ensure(d.enabled, 'Resume automatic updates before publishing.');
    const api = await this.remote();
    await this.pull(api);
    this.persist();
    d.feedback = [];
    for (const l of selected) {
      const draft = l.draft!;
      try {
        const zero = draft.kind === 'zero';
        if (!zero) await this.refreshOrders(api);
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
        const current = this.rows(this.snapshot(), draft.kind === 'resume').find(
          (r) => r.product.id === p.id,
        );
        ensure(
          current && sameVersion(current.product, p) && d.products.some((v) => v.id === p.id),
          'Listing changed. Review it again.',
        );
        ensure(
          zero || current.available === draft.quantity,
          'Stock changed or is unavailable. Recalculate before publishing.',
        );
        ensure(!this.blocked() && !this.stopped, 'Updates are disabled.');
        const row: ShopRow = zero
          ? {
              ...current,
              available: 0,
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
          ' · ' +
          draft.quantity +
          (draft.quantity === 1 ? ' set' : ' sets') +
          (zero ? ' · Paused' : draft.kind === 'resume' ? ' · Resumed' : '');
        d.feedback.push(message);
        this.record('Published ' + message);
      } catch (e) {
        d.feedback.push(l.product.name + ' · Held · ' + message(e));
        this.record('Held ' + l.product.name + ' · ' + message(e));
      }
      this.persist();
    }
  }
  async command(action: string, input: Record<string, unknown>): Promise<ShopDashboard> {
    if (action === 'status') return this.dashboard();
    let result: ShopDashboard | undefined;
    await this.poll
      .runScoped(async () => {
        ensure(!this.stopped && !this.blocked(), 'Odoo changes are disabled in this workspace.');
        const s = this.snapshot();
        const d = this.data;
        const company = s.companies.find((c) => c.id === input.companyId);
        ensure(
          company && (!d.companyId || d.companyId === company.id),
          'Choose the company linked to Odoo.',
        );
        if (action === 'connect') {
          const demo = s.mode === 'demo';
          const host = demo ? 'sample.odoo.com' : checkHost(input.host);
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
            : this.client(host, key, syncQuantity);
          const previous = structuredClone(d);
          try {
            await this.pull(api);
            if (!demo) await this.key.save(host, company.id, key);
          } catch (e) {
            this.data = previous;
            throw e;
          }
          d.host = host;
          d.syncQuantity = syncQuantity;
          d.companyId = company.id;
          if (!previous.host) d.enabled = true;
          this.record('Connected ' + host + ' · ' + company.name);
        } else {
          ensure(d.host && input.host === d.host, 'Reload the current Odoo connection.');
          if (action === 'disconnect') {
            ensure(!d.enabled, 'Pause automatic sync before disconnecting.');
            if (d.links.length) {
              await this.pull(await this.remote());
              this.persist();
              ensure(
                ![...websitePools(d).values()].some((pool) => pool.units > 0),
                'Resolve outstanding Odoo order deductions before disconnecting.',
              );
            }
            if (s.mode !== 'demo') this.key.clear();
            this.data = empty();
          } else if (action === 'preview' || action === 'sync') {
            if (action === 'sync') ensure(d.enabled, 'Resume automatic updates first.');
            await this.pass(action === 'sync');
          } else if (action === 'draft') {
            this.prepare(s, input.ids, input.kind);
          } else if (action === 'publish' || action === 'discard') {
            await this.publishDrafts(input.tokens, action === 'discard');
          } else if (action === 'toggle') {
            ensure(typeof input.enabled === 'boolean', 'Select the sync state.');
            d.enabled = input.enabled;
            this.record(d.enabled ? 'Automatic checks enabled' : 'Automatic checks paused');
            this.persist();
            if (d.enabled) await this.pass(true);
          } else {
            const link = d.links.find((l) => l.product.id === input.id);
            const p = d.products.find((r) => r.id === input.id) ?? link?.product;
            ensure(p && input.edited === p.edited, 'Refresh and review the current Odoo product.');
            if (action === 'link' || action === 'resume') {
              const item = s.items.find(
                (i) => i.companyId === d.companyId && i.id === input.itemId,
              );
              ensure(
                item && item.name === input.itemName && item.unit === input.unit,
                'Verify the selected Tally item again.',
              );
              ensure(
                /^(units?|nos\.?|tyres?|pcs\.?|pieces?)$/i.test(item.unit),
                'Choose a Tally item counted in individual tyres.',
              );
              ensure(
                p.variant && p.unit && p.canPublish,
                'Only publishable single-variant tyres in units are eligible.',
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
              ensure(
                !link || (link.product.variant === p.variant && link.product.unit === p.unit),
                'The Odoo variant or unit changed. Resolve outstanding orders before remapping.',
              );
              ensure(
                input.webOnly !== true || !s.listings.some((l) => l.itemId === item.id),
                'Shared marketplace items need verified reservations.',
              );
              const hidden = !!link?.hidden && sameVersion(link.product, p) && !p.published;
              ensure(
                p.published || hidden,
                'This tyre was hidden manually. Publish it in Odoo before mapping.',
              );
              const actual = await (await this.remote()).read(p.id);
              ensure(
                sameVersion(p, actual) && actual.canPublish,
                'The product changed. Refresh before verifying.',
              );
              const verified: ShopLink = {
                packSize,
                itemId: item.id,
                itemName: item.name,
                unit: item.unit,
                webOnly: input.webOnly === true,
                product: p,
                hidden,
                paused: action === 'resume',
              };
              d.links = d.links.filter((l) => l !== link).concat(verified);
              this.record('Verified ' + p.name + ' · ' + item.name);
              this.persist();
              if (action === 'resume') this.prepare(s, [String(p.id)], 'resume');
              else if (d.enabled) await this.pass(true, p.id);
            } else {
              ensure(link, 'Select a verified mapping.');
              if (action === 'pack' || action === 'unlink') {
                const remote = await this.remote();
                await this.pull(remote);
                this.persist();
                ensure(
                  d.products.some((x) => sameVersion(p, x)) || action === 'unlink',
                  'Listing changed. Refresh inventory.',
                );
                ensure(
                  !d.orders.some(
                    (o) => o.variant === link.product.variant && !d.confirmed.includes(o.version),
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
                    d.products.some((x) => x.id === p.id && sameVersion(x, link.product)),
                  'Refresh and verify the mapping again.',
                );
                link.packSize = packSize;
                delete link.draft;
                this.record('Set of ' + packSize + ' · ' + p.name);
                this.persist();
                if (d.enabled) await this.pass(true, p.id);
              } else if (action === 'pause') {
                delete link.draft;
                this.pause(link, 'Paused by owner.');
              } else if (action === 'unlink') {
                ensure(link.paused, 'Pause automation before removing this mapping.');
                d.links = d.links.filter((l) => l !== link);
                this.record('Removed mapping for ' + p.name + ' · shop unchanged');
              } else if (action === 'deducted') {
                const item = s.items.find(
                  (i) => i.id === link.itemId && i.companyId === d.companyId,
                );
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
                const latest = this.snapshot();
                const current = latest.items.find(
                  (i) => i.companyId === d.companyId && i.id === link.itemId,
                );
                ensure(
                  current && current.version === item.version && currentStock(latest, current),
                  'Tally changed while checking the order. Verify the deduction again.',
                );
                if (!d.confirmed.includes(line.version)) d.confirmed.push(line.version);
                this.record(
                  'Owner confirmed Tally deduction · ' +
                    line.order +
                    ' · ' +
                    line.units +
                    ' × ' +
                    link.product.name,
                );
                this.persist();
                if (d.enabled) await this.pass(true, p.id);
              } else throw new InputError('Unknown Odoo command.', 404);
            }
          }
        }
        this.persist();
        result = this.dashboard();
      })
      .finally(() => this.poll.settingsChanged());
    return result!;
  }
}
