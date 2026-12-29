import type { ShopProduct, WebLine } from '../shared/odoo.js';
import { InputError } from '../server/validation.js';

export interface ShopApi {
  catalog(): Promise<ShopProduct[]>;
  orders(products: ShopProduct[], reserved?: WebLine[]): Promise<WebLine[]>;
  read(id: number): Promise<ShopProduct>;
  update(id: number, quantity: number, publish?: boolean): Promise<void>;
}
export function checkHost(value: unknown) {
  const host = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//, '')
    .replace(/\/$/, '');
  if (!/^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.odoo\.com$/.test(host))
    throw new InputError('Enter the Odoo Online hostname, for example yourshop.odoo.com.');
  return host;
}
type RecordData = {
  id: number;
  name: string;
  default_code: string | false;
  product_variant_ids: number[];
  uom_id: [number, string];
  is_published: boolean;
  can_publish: boolean;
  x_available_qty: number;
  write_date: string;
  website_url: string;
  sale_ok: boolean;
  active: boolean;
  public_categ_ids: number[];
};
const fields = [
  'name',
  'default_code',
  'product_variant_ids',
  'uom_id',
  'is_published',
  'can_publish',
  'x_available_qty',
  'write_date',
  'website_url',
  'sale_ok',
  'active',
  'public_categ_ids',
];
function product(r: RecordData, syncQuantity: boolean): ShopProduct {
  if (
    !r?.id ||
    !r.active ||
    !r.sale_ok ||
    typeof r.is_published !== 'boolean' ||
    !r.write_date ||
    (syncQuantity && !Number.isSafeInteger(r.x_available_qty))
  )
    throw new InputError('Check the product and the x_available_qty integer field in Odoo.');
  return {
    id: r.id,
    name: r.name,
    reference: r.default_code || '',
    variant: r.product_variant_ids.length === 1 ? r.product_variant_ids[0] : 0,
    unit: /^(units?|nos\.?|tyres?|pcs\.?)$/i.test(r.uom_id[1]) ? r.uom_id[0] : 0,
    published: r.is_published,
    canPublish: r.can_publish,
    quantity: syncQuantity ? r.x_available_qty : null,
    edited: r.write_date,
    url: r.website_url,
  };
}
export class OdooClient implements ShopApi {
  private host: string;
  private root?: number;
  constructor(
    host: string,
    private readonly key: string,
    private readonly transport = fetch,
    private readonly syncQuantity = true,
  ) {
    this.host = checkHost(host);
  }
  private async call<T>(method: string, body: unknown): Promise<T> {
    try {
      const reply = await this.transport('https://' + this.host + '/json/2/' + method, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + this.key, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
      if (reply.status === 401 || reply.status === 403)
        throw new InputError(
          'Odoo rejected access. Check the API key, expiry and user permissions.',
          403,
        );
      if (!reply.ok)
        throw new InputError(
          'Odoo rejected ' +
            method +
            ' (HTTP ' +
            reply.status +
            '). Check permissions, Inventory fields and API availability.',
          502,
        );
      return (await reply.json()) as T;
    } catch (e) {
      if (e instanceof InputError) throw e;
      throw new InputError(
        'Odoo did not confirm the request. Check the connection and refresh before retrying.',
        502,
      );
    }
  }
  private async list<T extends { id: number }>(model: string, domain: unknown[], fields: string[]) {
    const result: T[] = [];
    for (let after = 0; ;) {
      const rows: T[] = await this.call(model + '/search_read', {
        domain: [...domain, ['id', '>', after]],
        fields,
        order: 'id',
        limit: 200,
      });
      if (!Array.isArray(rows)) throw new InputError('Invalid Odoo catalogue response.');
      result.push(...rows);
      if (rows.length < 200) return result;
      if (rows.at(-1)!.id <= after || result.length >= 20000)
        throw new InputError('Odoo returned an incomplete list. Refresh before syncing.');
      after = rows.at(-1)!.id;
    }
  }
  private async category() {
    if (!this.root) {
      const cats = await this.list(
        'product.public.category',
        [
          ['name', '=ilike', 'Tyres'],
          ['parent_id', '=', false],
        ],
        ['id'],
      );
      if (cats.length !== 1) throw new InputError('The shop needs one top-level Tyres category.');
      this.root = cats[0].id;
    }
    return this.root;
  }
  private async products(ids?: number[]) {
    const root = await this.category();
    const domain: unknown[] = [
      ['public_categ_ids', 'child_of', [root]],
      ['sale_ok', '=', true],
    ];
    if (ids) domain.push(['id', 'in', ids]);
    const requested = this.syncQuantity ? fields : fields.filter((f) => f !== 'x_available_qty');
    return (await this.list<RecordData>('product.template', domain, requested)).map((r) =>
      product(r, this.syncQuantity),
    );
  }
  catalog() {
    return this.products();
  }
  async read(id: number) {
    const [r] = await this.products([id]);
    if (!r || r.id !== id)
      throw new InputError('Product left the active Tyres catalogue. Check the mapping.');
    return r;
  }
  async orders(products: ShopProduct[], reserved: WebLine[] = []) {
    const byVariant = new Map(products.filter((p) => p.variant).map((p) => [p.variant, p]));
    if (!byVariant.size && !reserved.length) return [];
    const rows = await this.list<{
      id: number;
      order_id: [number, string];
      product_id: [number, string];
      product_uom_qty: number;
      product_uom_id: [number, string];
      write_date: string;
    }>(
      'sale.order.line',
      [
        ['state', '=', 'sale'],
        ['order_id.website_id', '!=', false],
        ['product_id', 'in', [...byVariant.keys()]],
      ],
      ['order_id', 'product_id', 'product_uom_qty', 'product_uom_id', 'write_date'],
    );
    // A key with narrower access can return a successful but incomplete scan.
    // Only a visible revision or a positively identified cancellation releases stock.
    const seen = new Set(rows.map((r) => r.id));
    const missing = new Set(reserved.filter((line) => !seen.has(line.id)).map((line) => line.id));
    if (missing.size) {
      const cancelled = await this.list<{ id: number }>(
        'sale.order.line',
        [
          ['id', 'in', [...missing]],
          ['state', '=', 'cancel'],
        ],
        ['id'],
      );
      for (const line of cancelled) missing.delete(line.id);
      if (missing.size)
        throw new InputError(
          'Cannot verify missing website orders. Check Odoo order access and refresh.',
          409,
        );
    }
    return rows.map((r) => {
      const p = byVariant.get(r.product_id[0]);
      if (
        !p ||
        p.unit !== r.product_uom_id[0] ||
        !Number.isSafeInteger(r.product_uom_qty) ||
        r.product_uom_qty < 0 ||
        !r.write_date
      )
        throw new InputError('Check website order units or returns in Odoo before syncing.');
      return {
        id: r.id,
        variant: p.variant,
        order: r.order_id[1],
        units: r.product_uom_qty,
        version: [r.id, p.variant, r.product_uom_qty, r.write_date].join(':'),
      };
    });
  }
  async update(id: number, quantity: number, publish?: boolean) {
    if (!Number.isSafeInteger(quantity) || quantity < 0 || quantity > 2147483647)
      throw new InputError('Invalid Odoo quantity.');
    if (!this.syncQuantity && publish === undefined)
      throw new InputError('Select a publication change.');
    const ok = await this.call('product.template/write', {
      ids: [id],
      vals: {
        ...(this.syncQuantity ? { x_available_qty: quantity } : {}),
        ...(publish === undefined ? {} : { is_published: publish }),
      },
    });
    if (ok !== true) throw new InputError('Odoo did not confirm the update.');
  }
}
