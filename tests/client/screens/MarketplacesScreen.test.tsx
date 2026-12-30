import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  act,
  render,
  screen,
  within,
  fireEvent,
  waitFor,
  response,
  pendingResponse,
} from '../../support/client-dom.js';
import type {
  MarketplaceAccount,
  MarketplaceApplyInput,
  MarketplaceApplyResult,
  MarketplaceListingView,
  MarketplacePage,
} from '../../../src/shared/marketplace-contracts.js';
import type { ShopDashboard, ShopProduct } from '../../../src/shared/odoo.js';
import { MarketplacesScreen } from '../../../src/client/screens/MarketplacesScreen.js';
import { ViewerContext } from '../../../src/client/viewer.js';
import { App } from '../../../src/client/App.js';
import { initialState } from '../../../src/server/seed.js';
import { listingView } from '../../../src/server/marketplace-catalog.js';
import { formatDateTime } from '../../../src/client/format.js';

const account = (id = 'seller-a'): MarketplaceAccount => ({
  id,
  name: id === 'seller-a' ? 'Main store' : 'Second store',
  marketplace: 'flipkart',
  sellerId: id,
  lastRefreshedAt: '2026-11-18T10:00:00Z',
  connection: {
    state: 'verified',
    checkedAt: null,
    expiresAt: null,
    applicationIdHint: 'app…',
    message: 'Credentials verified.',
  },
});
const listing = (id = 'seller-a'): MarketplaceListingView => ({
  id: `listing-${id}`,
  accountId: id,
  sellerId: id,
  productId: `product-${id}`,
  sku: `SKU-${id}`,
  title: id === 'seller-a' ? 'Marketplace tyre' : 'Second account tyre',
  imageUrl: null,
  status: 'ACTIVE',
  mrp: 1200,
  sellingPrice: 1000,
  locations: [
    { id: 'warehouse-1', quantity: 4, status: 'ENABLED' },
    { id: 'warehouse-2', quantity: 7, status: 'DISABLED' },
  ],
  observedAt: '2026-11-18T10:00:00Z',
  version: 3,
  stockPolicies: [],
});
const page = (item = listing()): MarketplacePage => ({
  listings: [item],
  total: 1,
  page: 1,
  pageSize: 20,
  lastRefreshedAt: item.observedAt,
  changes: [],
});
function result(
  input: MarketplaceApplyInput,
  state: MarketplaceApplyResult['change']['state'] = 'confirmed',
  item = listing(input.accountId),
): MarketplaceApplyResult {
  const { edit } = input;
  if (edit.kind === 'price') item[edit.field] = edit.value;
  else
    item.locations = item.locations.map((location) =>
      location.id === edit.locationId ? { ...location, quantity: edit.quantity } : location,
    );
  return {
    listing: { ...item, version: 4 },
    change: {
      id: input.requestId ?? 'change-1',
      accountId: input.accountId,
      listingId: input.listingId,
      sku: item.sku,
      edit:
        edit.kind === 'stock'
          ? {
              ...edit,
              automation: item.stockPolicies.some(
                (policy) => policy.locationId === edit.locationId && policy.companyId,
              )
                ? 'pause'
                : 'once',
            }
          : edit,
      state,
      message:
        state === 'confirmed'
          ? 'Readback confirmed this value.'
          : 'Waiting for a reliable readback.',
      createdAt: '2026-11-18T11:00:00Z',
      updatedAt: '2026-11-18T11:00:00Z',
    },
  };
}
async function openListings() {
  const tile = await screen.findByRole('article', { name: 'Main store' });
  fireEvent.click(within(tile).getByRole('button', { name: 'Open listings' }));
  await screen.findByText('Marketplace tyre');
}
function baseResponse(input: string | URL | Request, item = listing()) {
  if (String(input) === '/api/marketplaces') return response({ accounts: [account()] });
  if (String(input).startsWith('/api/marketplaces/listings?')) return response(page(item));
  throw new Error(`Unexpected request: ${String(input)}`);
}

test('both seller cards expose mapping counts and the same owner actions', async (t) => {
  const state = initialState('demo', 'unused');
  const companyId = state.companies[0].id;
  const host = 'shop.odoo.com';
  state.shops = [{ host, companyId, enabled: true, total: 3, mapped: 1 }];
  const actions: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/marketplaces')
      return response({ accounts: [{ ...account(), mapped: 1, total: 3 }] });
    actions.push(url);
    assert.deepEqual(JSON.parse(String(init?.body)), { host, companyId });
    return response({ host, companyId });
  });
  render(
    <MarketplacesScreen
      mode="live"
      odoo={{
        state: { ...state, mode: 'live' },
        companyId,
        onChange: () => {},
        onOpenInventory: () => {},
      }}
      onOpenInventory={() => {}}
    />,
  );
  for (const name of ['Main store', host]) {
    const card = within(await screen.findByRole('article', { name }));
    assert.ok(card.getByText('Connected'));
    assert.ok(card.getByText('1 of 3 listings'));
    for (const action of [
      'Check connection',
      'Update credentials',
      'Open listings',
      'Disconnect locally',
    ])
      assert.ok(card.getByRole('button', { name: action }));
  }
  const shop = within(screen.getByRole('article', { name: host }));
  assert.ok(shop.getByRole<HTMLButtonElement>('button', { name: 'Disconnect locally' }).disabled);
  fireEvent.click(shop.getByRole('button', { name: 'Check connection' }));
  await waitFor(() => assert.deepEqual(actions, ['/api/odoo/check']));
});

test('Odoo opens its full saved catalogue and links to the selected shop’s Inventory for a Viewer', async (t) => {
  const state = initialState('demo', 'unused');
  state.viewer = true;
  const company = state.companies[1];
  const host = 'second.odoo.com';
  state.shops = [{ host, companyId: company.id }];
  const products: ShopProduct[] = ['Website touring tyre', 'Website winter tyre'].map(
    (name, index) => ({
      id: index + 10,
      name,
      reference: `WEB-${index}`,
      variant: index + 20,
      unit: 1,
      published: index === 0,
      canPublish: true,
      quantity: index === 0 ? 4 : null,
      edited: 'v1',
      url: '',
    }),
  );
  const shop: ShopDashboard = {
    host,
    companyId: company.id,
    connected: true,
    enabled: true,
    syncQuantity: true,
    demo: true,
    history: [],
    rows: products.map((product) => ({
      product,
      lines: [],
      physical: null,
      kept: 0,
      flipkart: null,
      web: 0,
      available: null,
      action: 'Link',
      reason: '',
    })),
  };
  shop.rows.push({
    ...shop.rows[0],
    product: { ...products[0], name: 'Removed product', id: 99 },
    missingFromCatalogue: true,
  });
  const odooRequests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/state') return response(state);
    if (url.startsWith('/api/odoo/')) {
      odooRequests.push(url);
      assert.deepEqual(JSON.parse(String(init?.body)), { host, companyId: company.id });
      return response(shop);
    }
    return baseResponse(url);
  });
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Marketplaces' }));
  const card = within(await screen.findByRole('article', { name: host }));
  assert.equal(card.queryByRole('button', { name: 'Manage connection' }), null);
  fireEvent.click(card.getByRole('button', { name: 'Open listings' }));
  await screen.findByText(products[0].name);
  assert.ok(screen.getByText(products[1].name));
  assert.equal(screen.queryByText('Removed product'), null);
  assert.ok(screen.getByRole<HTMLButtonElement>('button', { name: 'Refresh listings' }).disabled);
  fireEvent.change(screen.getByRole('combobox', { name: 'Listing status' }), {
    target: { value: 'hidden' },
  });
  assert.equal(screen.queryByText(products[0].name), null);
  fireEvent.change(screen.getByRole('textbox', { name: 'Search marketplace listings' }), {
    target: { value: products[0].reference },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  assert.ok(screen.getByRole('heading', { name: 'No listings to show' }));
  fireEvent.change(screen.getByRole('combobox', { name: 'Listing status' }), {
    target: { value: '' },
  });
  assert.ok(screen.getByText(products[0].name));
  fireEvent.click(screen.getByRole('button', { name: `Open inventory for ${company.name}` }));
  await screen.findByRole('heading', { name: 'Inventory' });
  await waitFor(() =>
    assert.equal(screen.getByLabelText<HTMLInputElement>('Seller account').value, host),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Marketplaces' }));
  const reopened = within(await screen.findByRole('article', { name: host }));
  fireEvent.click(reopened.getByRole('button', { name: 'Open listings' }));
  const row = (await screen.findByText(products[0].name)).closest('tr')!;
  fireEvent.click(within(row).getByRole('button', { name: 'View details' }));
  const detail = within(await screen.findByRole('dialog', { name: 'Listing details' }));
  assert.ok(detail.getByText(products[0].name));
  assert.equal(detail.queryByRole('button', { name: 'Save mapping' }), null);
  assert.ok(odooRequests.length > 0 && odooRequests.every((url) => url === '/api/odoo/status'));
});

test('viewer browses saved marketplace listings with stock, price and refresh controls disabled', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit = {}) => {
    assert.notEqual(options.method, 'POST');
    return baseResponse(url);
  });
  render(
    <ViewerContext.Provider value>
      <MarketplacesScreen mode="live" onOpenInventory={() => {}} />
    </ViewerContext.Provider>,
  );
  await openListings();
  for (const name of [
    'Refresh listings',
    'Edit selling price for SKU-seller-a',
    'Edit stock for SKU-seller-a at warehouse-1',
  ]) {
    assert.equal((screen.getByRole('button', { name }) as HTMLButtonElement).disabled, true, name);
  }
  assert.equal(
    (screen.getByLabelText('Search marketplace listings') as HTMLInputElement).disabled,
    false,
  );
});

test('refresh keeps the current listings and keyboard focus through import, reload failure and retry', async (t) => {
  const importing = pendingResponse();
  const reading = pendingResponse();
  let imports = 0;
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/marketplaces') return response({ accounts: [account()] });
    if (url === '/api/marketplaces/refresh') {
      imports++;
      return importing.promise;
    }
    reads++;
    if (reads === 2) return reading.promise;
    return response(page(reads === 1 ? listing() : { ...listing(), title: 'Verified tyre' }));
  });
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  const button = screen.getByRole('button', { name: 'Refresh listings' });
  const table = screen.getByRole('table');
  button.focus();
  fireEvent.click(button);
  assert.ok(screen.getByRole('button', { name: 'Refreshing listings…' }));
  fireEvent.click(button);
  await act(async () => importing.resolve(response({ account: account() })));
  assert.equal(reads, 2);
  assert.equal(screen.getByRole('table'), table);
  assert.equal(document.activeElement, button);
  assert.equal(button.getAttribute('aria-disabled'), 'true');
  fireEvent.click(button);
  assert.equal(imports, 1);
  await act(async () => reading.resolve(response({ error: 'Could not read listings.' }, 503)));
  const alert = await screen.findByRole('alert');
  assert.ok(within(table).getByText('Marketplace tyre'));
  const retry = within(alert).getByRole('button', { name: 'Retry listings' });
  retry.focus();
  fireEvent.click(retry);
  assert.ok(await within(table).findByText('Verified tyre'));
  assert.equal(document.activeElement, button);
  assert.equal(imports, 1);
});

test('an ongoing catalogue refresh follows the original seller through account switches', async (t) => {
  const pending = pendingResponse();
  let imports = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/marketplaces')
      return response({ accounts: [account(), account('seller-b')] });
    if (url === '/api/marketplaces/refresh') {
      imports++;
      return pending.promise;
    }
    const id = new URL(url, 'http://localhost').searchParams.get('accountId')!;
    return response(page(listing(id)));
  });
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh listings' }));
  fireEvent.click(screen.getByRole('button', { name: /All marketplace accounts/ }));
  fireEvent.click(
    within(screen.getByRole('article', { name: 'Second store' })).getByRole('button', {
      name: 'Open listings',
    }),
  );
  await screen.findByText('Second account tyre');
  assert.ok(screen.getByRole('button', { name: 'Refresh listings' }));
  fireEvent.click(screen.getByRole('button', { name: /All marketplace accounts/ }));
  await openListings();
  fireEvent.click(screen.getByRole('button', { name: 'Refreshing listings…' }));
  await act(async () => pending.resolve(response({ account: account() })));
  await screen.findByText('Listings refreshed for Main store.');
  assert.equal(imports, 1);
});

test('the first catalogue import shows progress and survives a late account-list response', async (t) => {
  const first = { ...account(), lastRefreshedAt: null };
  const completed = account();
  const importing = pendingResponse();
  const reloading = pendingResponse();
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/marketplaces')
      return ++reads === 1 ? response({ accounts: [first] }) : reloading.promise;
    if (url === '/api/marketplaces/refresh') return importing.promise;
    return response({ ...page(), lastRefreshedAt: null, listings: [], total: 0 });
  });
  const view = (active: boolean) => (
    <MarketplacesScreen active={active} mode="live" onOpenInventory={() => {}} />
  );
  const { rerender } = render(view(true));
  fireEvent.click(await screen.findByRole('button', { name: 'Open listings' }));
  await screen.findByText('No listings to show');
  fireEvent.click(screen.getByRole('button', { name: 'Refresh listings' }));
  assert.ok(screen.getByText('Loading listings…'));
  assert.equal(screen.queryByText('No listings to show'), null);
  rerender(view(false));
  rerender(view(true));
  assert.ok(screen.getByText('Loading marketplace accounts…'));
  assert.equal(screen.queryByRole('button', { name: 'Check connection' }), null);
  await act(async () => importing.resolve(response({ account: completed })));
  await act(async () => reloading.resolve(response({ accounts: [first] })));
  const tile = within(await screen.findByRole('article', { name: 'Main store' }));
  assert.ok(tile.getByText(formatDateTime(completed.lastRefreshedAt)));
});

test('a newer verified import clears a previous manual refresh failure', async (t) => {
  const verified = { ...account(), lastRefreshedAt: '2026-11-19T10:00:00Z' };
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/marketplaces/refresh')
      return response({ error: 'Catalogue unavailable' }, 503);
    if (url === '/api/marketplaces/connection') return response(verified);
    return baseResponse(url);
  });
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh listings' }));
  await screen.findByText('Catalogue unavailable');
  fireEvent.click(screen.getByRole('button', { name: /All marketplace accounts/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Check connection' }));
  await screen.findByText(formatDateTime(verified.lastRefreshedAt));
  await openListings();
  assert.equal(screen.queryByRole('button', { name: 'Retry refresh' }), null);
});

test('a scheduled seller import updates the open catalogue and a later failure retains its time', async (t) => {
  let saved = { ...account(), catalogOwnershipVerified: true };
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    if (input === '/api/marketplaces') return response({ accounts: [saved] });
    assert.match(input, /^\/api\/marketplaces\/listings\?/);
    return response({
      ...page(),
      lastRefreshedAt: saved.lastRefreshedAt,
      catalogOwnershipVerified: saved.catalogOwnershipVerified,
    });
  });
  const view = () => (
    <MarketplacesScreen
      mode="live"
      accountChecks={[
        {
          id: saved.id,
          name: saved.name,
          marketplace: 'flipkart',
          status: 'not-connected',
          lastRefreshedAt: saved.lastRefreshedAt,
          lastRefreshFailed: saved.lastRefreshFailed,
        },
      ]}
      onOpenInventory={() => {}}
    />
  );
  const { rerender } = render(view());
  await openListings();
  saved = { ...saved, lastRefreshedAt: '2026-11-19T10:00:00Z' };
  rerender(view());
  const stamp = await screen.findByText(formatDateTime(saved.lastRefreshedAt));
  assert.match(
    stamp.closest('.check-time')!.textContent!,
    /Flipkart listings \(Main store\) · Last refreshed/,
  );
  const editPrice = screen.getByRole<HTMLButtonElement>('button', { name: /Edit MRP/ });
  const editStock = screen.getByRole<HTMLButtonElement>('button', {
    name: /Edit stock .*warehouse-1/,
  });
  fireEvent.click(editPrice);
  const apply = screen.getByRole<HTMLButtonElement>('button', { name: 'Apply' });
  assert.equal(apply.disabled, false);
  saved = { ...saved, lastRefreshFailed: true, catalogOwnershipVerified: false };
  rerender(view());
  await screen.findByText(/Latest check failed/);
  assert.equal(stamp.getAttribute('datetime'), saved.lastRefreshedAt);
  assert.ok(editPrice.disabled && editStock.disabled && apply.disabled);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  saved = {
    ...saved,
    lastRefreshFailed: false,
    catalogOwnershipVerified: true,
    lastRefreshedAt: '2026-11-20T10:00:00Z',
  };
  rerender(view());
  await waitFor(() => assert.ok(!editPrice.disabled && !editStock.disabled));
});

test('an open account tile picks up a connection check while its catalogue stays unchanged', async (t) => {
  let saved = account();
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    assert.equal(input, '/api/marketplaces');
    return response({ accounts: [saved] });
  });
  const view = () => (
    <MarketplacesScreen
      mode="live"
      accountChecks={[{ ...saved, status: 'not-connected' }]}
      onOpenInventory={() => {}}
    />
  );
  const { rerender } = render(view());
  const tile = within(await screen.findByRole('article', { name: 'Main store' }));
  const catalogueTime = tile.getByText(formatDateTime(saved.lastRefreshedAt));
  const checkedAt = '2026-11-19T14:00:00Z';
  saved = {
    ...saved,
    connectionCheckedAt: checkedAt,
    connection: { ...saved.connection, checkedAt },
  };
  rerender(view());
  const checkedTime = await tile.findByText(formatDateTime(checkedAt));
  assert.equal(checkedTime.getAttribute('datetime'), checkedAt);
  saved = { ...saved, connectionCheckFailed: true };
  rerender(view());
  const failure = await tile.findByText(/Latest check failed/);
  assert.ok(failure.closest('.check-time')?.contains(checkedTime));
  assert.equal(catalogueTime.getAttribute('datetime'), saved.lastRefreshedAt);
});

test('empty live marketplace view has Add account and no invented marketplace tiles or Tally requirement', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => response({ accounts: [] }));
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await screen.findByText('Add your first marketplace account');
  assert.equal(screen.queryAllByRole('article').length, 0);
  assert.ok(screen.getByRole('button', { name: 'Add account' }));
  assert.equal(screen.queryByLabelText('Tally company'), null);
  fireEvent.click(screen.getByRole('button', { name: 'Add account' }));
  assert.ok(screen.getByRole('button', { name: /Flipkart/ }));
  assert.equal(screen.queryByText('Amazon'), null);
});

for (const verify of [false, true])
  test(`adding an account sends an explicit ${verify ? 'verify' : 'save without verification'} choice`, async (t) => {
    let submitted: Record<string, unknown> | undefined;
    t.mock.method(
      globalThis,
      'fetch',
      async (input: string | URL | Request, options?: RequestInit) => {
        if (String(input) === '/api/marketplaces') return response({ accounts: [] });
        assert.equal(String(input), '/api/marketplaces/add');
        assert.equal(new Headers(options?.headers).get('X-Stockbridge-Request'), '1');
        submitted = JSON.parse(String(options?.body));
        return response(account());
      },
    );
    render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
    await screen.findByText('Add your first marketplace account');
    fireEvent.click(screen.getByRole('button', { name: 'Add account' }));
    fireEvent.click(screen.getByRole('button', { name: /Flipkart/ }));
    fireEvent.change(screen.getByLabelText('Account name'), { target: { value: 'Main store' } });
    fireEvent.change(screen.getByLabelText('Application ID'), { target: { value: 'test-id' } });
    fireEvent.change(screen.getByLabelText('Application Secret'), {
      target: { value: 'test-secret' },
    });
    fireEvent.click(
      screen.getByRole('button', {
        name: verify ? 'Verify and save' : 'Save without verification',
      }),
    );
    await screen.findByRole('article', { name: 'Main store' });
    assert.deepEqual(submitted, {
      name: 'Main store',
      marketplace: 'flipkart',
      applicationId: 'test-id',
      applicationSecret: 'test-secret',
      verify,
    });
    assert.equal(screen.queryByRole('dialog'), null);
    assert.ok(screen.getByRole('button', { name: 'Add account' }));
  });

test('a listing without a stock location still shows its shipping package count', async (t) => {
  const item = { ...listing(), locations: [], packageCount: 2 };
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) =>
    baseResponse(input, item),
  );
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  assert.ok(screen.getByRole('columnheader', { name: 'Shipping packages' }));
  const row = screen.getByRole('row', { name: /Marketplace tyre/ });
  assert.ok(within(row).getByRole('cell', { name: '2' }));
  assert.ok(screen.getByText('1 matching listing'));
  assert.ok(within(row).getByText('Flipkart supplied no stock location for this listing.'));
  assert.equal(within(row).queryByRole('button', { name: /Edit stock/ }), null);
});

test('sample account creation accepts no credentials and remains a backend simulation', async (t) => {
  let submitted: Record<string, unknown> | undefined;
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, options?: RequestInit) => {
      if (String(input) === '/api/marketplaces') return response({ accounts: [] });
      submitted = JSON.parse(String(options?.body));
      return response(account());
    },
  );
  render(<MarketplacesScreen mode="demo" onOpenInventory={() => {}} />);
  await screen.findByText('Add your first marketplace account');
  fireEvent.click(screen.getByRole('button', { name: 'Add account' }));
  fireEvent.click(screen.getByRole('button', { name: /Flipkart/ }));
  assert.equal(screen.queryByLabelText('Application Secret'), null);
  fireEvent.change(screen.getByLabelText('Account name'), { target: { value: 'Sample store' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add sample account' }));
  await screen.findByRole('article', { name: 'Main store' });
  assert.deepEqual(submitted, {
    name: 'Sample store',
    marketplace: 'flipkart',
    applicationId: '',
    applicationSecret: '',
    verify: false,
  });
});

test('connection errors and disconnect remain scoped to their account tile', async (t) => {
  const calls: unknown[] = [];
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, options?: RequestInit) => {
      if (String(input) === '/api/marketplaces')
        return response({ accounts: [account(), account('seller-b')] });
      const body = JSON.parse(String(options?.body));
      calls.push(body);
      return body.action === 'check'
        ? response({ error: 'Main account check failed.' }, 502)
        : response({
            ...account('seller-b'),
            sellerId: null,
            connection: {
              ...account().connection,
              state: 'not-configured',
              message: 'Disconnected.',
            },
          });
    },
  );
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  const main = await screen.findByRole('article', { name: 'Main store' });
  const second = screen.getByRole('article', { name: 'Second store' });
  fireEvent.click(within(main).getByRole('button', { name: 'Check connection' }));
  await within(main).findByText('Main account check failed.');
  assert.equal(within(second).queryByRole('alert'), null);
  fireEvent.click(within(second).getByRole('button', { name: 'Disconnect locally' }));
  await within(second).findByText('Disconnected.');
  assert.deepEqual(calls, [
    { accountId: 'seller-a', action: 'check' },
    { accountId: 'seller-b', action: 'disconnect' },
  ]);
});

test('an account keeps its verified access when the first catalog import needs a retry', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    response({
      accounts: [
        { ...account(), sellerId: null, catalogImportError: 'Catalog refresh timed out.' },
      ],
    }),
  );
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  const main = await screen.findByRole('article', { name: 'Main store' });
  assert.match(
    within(main).getByRole('alert').textContent ?? '',
    /Catalog refresh timed out.*Open listings.*Refresh listings/,
  );
  assert.ok(within(main).getByRole('button', { name: 'Open listings' }));
});

test('price Apply sends only that field, keeps stock untouched and shows verified result', async (t) => {
  let submitted: MarketplaceApplyInput | undefined;
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, options?: RequestInit) => {
      if (String(input) === '/api/marketplaces/apply') {
        submitted = JSON.parse(String(options?.body));
        return response(result(submitted!));
      }
      return baseResponse(input);
    },
  );
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  fireEvent.click(screen.getByRole('button', { name: 'Edit selling price for SKU-seller-a' }));
  const dialog = screen.getByRole('dialog', { name: 'Edit selling price' });
  assert.equal(within(dialog).queryByRole('radio'), null);
  fireEvent.change(within(dialog).getByLabelText('Selling price'), { target: { value: '950' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
  await within(dialog).findByText('Updated');
  assert.deepEqual(submitted, {
    requestId: submitted?.requestId,
    accountId: 'seller-a',
    listingId: 'listing-seller-a',
    version: 3,
    edit: { kind: 'price', field: 'sellingPrice', value: 950 },
  });
  assert.match(submitted?.requestId ?? '', /^[a-f0-9-]{36}$/u);
  assert.ok(screen.getByRole('link', { name: /Open in Flipkart/ }));
  assert.equal(screen.queryByRole('button', { name: /Edit settlement/ }), null);
});

test('a mapped location stays paused while its calculated stock is prepared for Inventory review', async (t) => {
  const item = listing();
  item.stockPolicies = [
    {
      locationId: 'warehouse-2',
      listingId: 'inventory-1',
      listingVersion: 7,
      companyId: 'company-a',
      companyName: 'Tally company A',
      automationStatus: 'Company updates off',
      policy: 'auto',
      remaining: null,
      paused: false,
    },
  ];
  let submitted: MarketplaceApplyInput | undefined;
  const resumes: unknown[] = [];
  const review = { id: 'review-1', companyId: 'company-a', rows: [{ listingId: 'inventory-1' }] };
  let opened: unknown;
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, options?: RequestInit) => {
      if (String(input) === '/api/marketplaces/apply') {
        submitted = JSON.parse(String(options?.body));
        item.stockPolicies[0] = {
          ...item.stockPolicies[0],
          paused: true,
          listingVersion: 8,
          automationStatus: 'Paused',
        };
        return response(result(submitted!, 'confirmed', item));
      }
      if (String(input) === '/api/pause') {
        resumes.push(JSON.parse(String(options?.body)));
        if (resumes.length === 1) {
          item.stockPolicies[0] = { ...item.stockPolicies[0], listingVersion: 9 };
          return response({ error: 'This mapping changed.' }, 409);
        }
        item.stockPolicies[0] = {
          ...item.stockPolicies[0],
          resumeQuantity: 3,
        };
        return response({
          calculation: [{ listingId: 'inventory-1', status: 'ready' }],
        });
      }
      if (String(input) === '/api/review') {
        assert.deepEqual(JSON.parse(String(options?.body)), {
          companyId: 'company-a',
          listingIds: ['inventory-1'],
        });
        return response(review);
      }
      return baseResponse(input, item);
    },
  );
  render(
    <MarketplacesScreen
      mode="live"
      onOpenInventory={(target) => {
        opened = target;
      }}
    />,
  );
  await openListings();
  assert.ok(screen.getByRole('columnheader', { name: 'Flipkart status' }));
  assert.ok(screen.getByText('Stockbridge · Company updates off'));
  fireEvent.click(
    screen.getByRole('button', { name: 'Edit stock for SKU-seller-a at warehouse-2' }),
  );
  const dialog = screen.getByRole('dialog', { name: 'Edit stock' });
  assert.ok(within(dialog).getByText('Tally company A · Company updates off'));
  fireEvent.change(within(dialog).getByLabelText('Stock'), { target: { value: '9' } });
  assert.equal(within(dialog).queryByRole('radio'), null);
  assert.ok(within(dialog).getByText(/including updates to zero/));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Apply and pause sync' }));
  await within(dialog).findByText('Updated');
  assert.deepEqual(submitted?.edit, {
    kind: 'stock',
    locationId: 'warehouse-2',
    quantity: 9,
  });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
  assert.equal(screen.queryByRole('button', { name: /Resume sync.*warehouse-1/ }), null);
  const resume = { name: 'Resume sync for SKU-seller-a at warehouse-2' };
  fireEvent.click(screen.getByRole('button', resume));
  await screen.findByText(/This mapping changed/);
  fireEvent.click(screen.getByRole('button', { name: 'Reload listings' }));
  await waitFor(() => assert.equal(screen.queryByText(/This mapping changed/), null));
  fireEvent.click(await screen.findByRole('button', resume));
  await screen.findByText('Proposed stock on resume: 3');
  assert.deepEqual(resumes, [
    {
      companyId: 'company-a',
      listingIds: ['inventory-1'],
      listingVersion: 8,
      paused: false,
    },
    {
      companyId: 'company-a',
      listingIds: ['inventory-1'],
      listingVersion: 9,
      paused: false,
    },
  ]);
  assert.ok(screen.getByRole('button', resume));
  assert.equal(opened, undefined);
  fireEvent.click(
    screen.getByRole('button', { name: 'Review changes for SKU-seller-a at warehouse-2' }),
  );
  await waitFor(() => assert.deepEqual(opened, { accountId: 'seller-a', review }));
});

test('a billing-only pickup opens stock setup in the correct Inventory company instead of retrying Resume', async (t) => {
  const state = initialState('demo', 'unused');
  const seller = account();
  const item = listing();
  const company = state.companies[1];
  state.accounts.push({
    id: seller.id,
    name: seller.name,
    marketplace: 'flipkart',
    status: 'demo',
  });
  state.listings.push({
    ...state.listings[0],
    id: 'billing-pickup',
    paused: true,
    accountId: seller.id,
    itemId: state.items.find((entry) => entry.companyId === company.id)!.id,
    location: item.locations[0].id,
    sku: item.sku,
    skuMappingId: item.id,
    packSource: 'manual',
    packConfirmedAt: '2026-11-18T10:00:00Z',
    sourceScope: null,
    proposalIssue: 'Confirm stock source.',
  });
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit = {}) => {
    assert.notEqual(init.method, 'POST');
    if (url === '/api/state') return response(state);
    return baseResponse(url, listingView(item, state));
  });
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Marketplaces' }));
  await openListings();
  assert.ok(screen.getByText('Billing only'));
  assert.equal(within(screen.getByRole('table')).queryByText(/Resume sync/i), null);
  fireEvent.click(
    screen.getByRole('button', { name: /Set up stock sync in Inventory.*warehouse-1/ }),
  );
  assert.ok(await screen.findByRole('button', { name: 'Set up stock sync' }));
  assert.equal(screen.getByLabelText<HTMLSelectElement>('Tally company').value, company.id);
});

test('Marketplaces opens Inventory review for the saved resume at its own company and pickup location', async (t) => {
  const state = initialState('demo', 'unused');
  const seller = account();
  const item = listing();
  const company = state.companies[1];
  state.accounts.push({
    id: seller.id,
    name: seller.name,
    marketplace: 'flipkart',
    status: 'demo',
  });
  const destination = {
    ...state.listings[0],
    id: 'paused-destination',
    paused: true,
    accountId: seller.id,
    itemId: state.items.find((entry) => entry.companyId === company.id)!.id,
    location: item.locations[1].id,
    sku: item.sku,
  };
  state.listings.push(destination);
  item.stockPolicies = [
    {
      listingId: destination.id,
      listingVersion: destination.version,
      locationId: destination.location,
      companyId: company.id,
      companyName: company.name,
      policy: 'auto',
      remaining: null,
      paused: true,
      resumeQuantity: 0,
    },
  ];
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, options?: RequestInit) => {
      if (String(input) === '/api/state') return response(state);
      if (String(input) === '/api/review') {
        assert.deepEqual(JSON.parse(String(options?.body)), {
          companyId: company.id,
          listingIds: [destination.id],
        });
        return response({
          id: 'scoped-review',
          companyId: company.id,
          createdAt: destination.observedAt,
          publishingEnabled: true,
          rows: [
            {
              listingId: destination.id,
              sku: destination.sku,
              account: seller.name,
              location: destination.location,
              quantity: 0,
              observed: item.locations[1].quantity,
              policy: 'Resume Tally sync',
              stale: false,
              problem: null,
            },
          ],
        });
      }
      return baseResponse(input, item);
    },
  );
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Marketplaces' }));
  await openListings();
  fireEvent.click(
    screen.getByRole('button', {
      name: `Review changes for ${item.sku} at ${destination.location}`,
    }),
  );
  const review = within(await screen.findByRole('dialog', { name: 'Review proposed stock' }));
  assert.equal(screen.getByLabelText<HTMLSelectElement>('Tally company').value, company.id);
  assert.ok(review.getByText(company.name));
  assert.ok(review.getByText('1 listing destination'));
  assert.ok(review.getByText('Resume Tally sync'));
  assert.ok(review.getByText(destination.location, { exact: false }));
});

test('a late resume review from the previous catalogue page leaves the current page open', async (t) => {
  const item = listing();
  item.stockPolicies = [
    {
      listingId: 'paused-destination',
      locationId: 'warehouse-2',
      companyId: 'company-a',
      companyName: 'Tally A',
      paused: true,
      resumeQuantity: 0,
      policy: 'auto',
      remaining: null,
    },
  ];
  const delayed = pendingResponse();
  let opened = false;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const path = String(input);
    if (path === '/api/review') return delayed.promise;
    if (path.startsWith('/api/marketplaces/listings?')) {
      const next = new URL(path, 'http://localhost').searchParams.get('page') === '2';
      return response({
        ...page(
          next ? { ...item, id: 'next-listing', title: 'Another tyre', stockPolicies: [] } : item,
        ),
        page: next ? 2 : 1,
        total: 21,
      });
    }
    return baseResponse(input);
  });
  render(
    <MarketplacesScreen
      mode="live"
      onOpenInventory={() => {
        opened = true;
      }}
    />,
  );
  await openListings();
  fireEvent.click(screen.getByRole('button', { name: /Review changes for SKU-seller-a/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  await screen.findByText('Another tyre');
  await act(async () => delayed.resolve(response({ id: 'old-review', companyId: 'company-a' })));
  assert.equal(opened, false);
  assert.ok(screen.getByText('Page 2 of 2'));
});

test('a paused marketplace location with an unverified draft shows the issue and offers Resume sync to retry', async (t) => {
  const item = listing();
  item.stockPolicies = [
    {
      listingId: 'inventory-1',
      locationId: 'warehouse-2',
      companyId: 'company-a',
      companyName: 'Tally company A',
      policy: 'auto',
      remaining: null,
      paused: true,
      proposalIssue: 'Check the stock balance in Tally.',
    },
  ];
  t.mock.method(globalThis, 'fetch', async (path: string | URL | Request) =>
    baseResponse(path, item),
  );
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  assert.match(
    screen.getByText(/Last calculation could not verify stock/).textContent ?? '',
    /Check the stock balance in Tally.*Resume sync to retry/,
  );
  assert.equal(screen.queryByRole('button', { name: /Review changes/ }), null);
});

for (const lostResponse of [false, true])
  test(`a rejected stock update shows its retained Pause after ${lostResponse ? 'recovering a lost response' : 'Apply'}`, async (t) => {
    const item = listing();
    item.stockPolicies = [
      {
        locationId: 'warehouse-2',
        listingId: 'inventory-1',
        companyId: 'company-a',
        companyName: 'Tally company A',
        policy: 'auto',
        remaining: null,
        paused: false,
      },
    ];
    let saved: MarketplaceApplyResult | undefined;
    let writes = 0;
    t.mock.method(
      globalThis,
      'fetch',
      async (path: string | URL | Request, options?: RequestInit) => {
        if (String(path) === '/api/marketplaces/apply') {
          writes++;
          const submitted = JSON.parse(String(options?.body)) as MarketplaceApplyInput;
          saved = {
            listing: {
              ...item,
              stockPolicies: [{ ...item.stockPolicies[0], paused: true }],
            },
            change: {
              ...result(submitted, 'failed').change,
              message: 'Flipkart rejected the stock update.',
            },
          };
          if (lostResponse) throw new TypeError('Network response lost.');
          return response(saved);
        }
        if (saved && String(path) === '/api/marketplaces/saved-result') {
          assert.equal(JSON.parse(String(options?.body)).changeId, saved.change.id);
          return response(saved);
        }
        return baseResponse(path, item);
      },
    );
    render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
    await openListings();
    fireEvent.click(
      screen.getByRole('button', { name: 'Edit stock for SKU-seller-a at warehouse-2' }),
    );
    const dialog = screen.getByRole('dialog', { name: 'Edit stock' });
    fireEvent.change(within(dialog).getByLabelText('Stock'), { target: { value: '9' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply and pause sync' }));
    if (lostResponse) {
      await within(dialog).findByText('Network response lost.');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Reload saved result' }));
    }
    await within(dialog).findByText('Flipkart rejected the stock update.');
    assert.ok(within(dialog).getByText('Tally company A'));
    assert.ok(within(dialog).getByText('Tally sync paused'));
    assert.equal(within(dialog).queryByText(/Tally company A · Active/), null);
    assert.equal((within(dialog).getByLabelText('Stock') as HTMLInputElement).value, '9');
    assert.equal(writes, 1);
  });

test('a live sales allowance permits zero while requiring a confirmed policy change for a positive edit', async (t) => {
  const item = listing();
  item.stockPolicies = [
    {
      locationId: 'warehouse-1',
      listingId: 'inventory-1',
      companyId: 'company-a',
      companyName: 'Tally company A',
      policy: 'limited',
      remaining: 1,
      paused: false,
    },
  ];
  let destination: unknown;
  let policyRequest: unknown;
  let writes = 0;
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, options?: RequestInit) => {
      if (String(input) === '/api/marketplaces/policy') {
        policyRequest = JSON.parse(String(options?.body));
        return response({
          ...item,
          version: 4,
          stockPolicies: [{ ...item.stockPolicies[0], policy: 'auto' }],
        });
      }
      if (String(input) === '/api/marketplaces/apply') writes++;
      return baseResponse(input, item);
    },
  );
  render(
    <MarketplacesScreen
      mode="live"
      onOpenInventory={(target) => {
        destination = target;
      }}
    />,
  );
  await openListings();
  const row = screen.getByRole('row', { name: /Marketplace tyre/ });
  assert.ok(within(row).getByText(/1 sale remaining/));
  fireEvent.click(
    screen.getByRole('button', { name: 'Edit stock for SKU-seller-a at warehouse-1' }),
  );
  const dialog = screen.getByRole('dialog', { name: 'Edit stock' });
  const stock = within(dialog).getByLabelText('Stock');
  fireEvent.change(stock, { target: { value: '0' } });
  assert.ok(within(dialog).getByText(/1 sale remaining/));
  assert.equal(
    (within(dialog).getByRole('button', { name: 'Apply and pause sync' }) as HTMLButtonElement)
      .disabled,
    false,
  );
  assert.equal(within(dialog).queryByRole('button', { name: 'Change stock policy' }), null);
  fireEvent.change(stock, { target: { value: '1' } });
  assert.equal(
    (within(dialog).getByRole('button', { name: 'Apply and pause sync' }) as HTMLButtonElement)
      .disabled,
    true,
  );
  fireEvent.click(within(dialog).getByRole('button', { name: 'Change stock policy' }));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Open Inventory' }));
  assert.deepEqual(destination, {
    accountId: 'seller-a',
    companyId: 'company-a',
    listingId: 'inventory-1',
    sku: item.sku,
    location: 'warehouse-1',
  });
  await waitFor(() =>
    assert.equal(
      within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Confirm automatic policy' })
        .disabled,
      false,
    ),
  );
  assert.equal(policyRequest, undefined);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm automatic policy' }));
  await waitFor(() =>
    assert.equal(
      (within(dialog).getByRole('button', { name: 'Apply and pause sync' }) as HTMLButtonElement)
        .disabled,
      false,
    ),
  );
  assert.deepEqual(policyRequest, {
    accountId: 'seller-a',
    listingId: 'listing-seller-a',
    locationId: 'warehouse-1',
    version: 3,
    policy: 'auto',
    confirmed: true,
  });
  assert.equal(writes, 0);
});

test('uncertain writes require readback instead of a second Apply and preserve the entered value', async (t) => {
  let writes = 0;
  let reconciliations = 0;
  let submitted!: MarketplaceApplyInput;
  t.mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, options?: RequestInit) => {
      if (String(input) === '/api/marketplaces/apply') {
        writes++;
        submitted = JSON.parse(String(options?.body));
        return response(result(submitted, 'uncertain'));
      }
      if (String(input) === '/api/marketplaces/reconcile') {
        reconciliations++;
        assert.deepEqual(JSON.parse(String(options?.body)), {
          accountId: 'seller-a',
          changeId: submitted.requestId,
        });
        return response(result(submitted));
      }
      return baseResponse(input);
    },
  );
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  fireEvent.click(screen.getByRole('button', { name: 'Edit MRP for SKU-seller-a' }));
  const dialog = screen.getByRole('dialog', { name: 'Edit mrp' });
  fireEvent.change(within(dialog).getByLabelText('MRP'), { target: { value: '1300' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
  await within(dialog).findByText('Result uncertain');
  assert.equal(within(dialog).queryByRole('button', { name: 'Apply' }), null);
  assert.equal((within(dialog).getByLabelText('MRP') as HTMLInputElement).value, '1300');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Check result' }));
  await within(dialog).findByText('Updated');
  assert.equal(writes, 1);
  assert.equal(reconciliations, 1);
});

for (const [finality, calculated] of [
  ['completed', 4],
  ['not-sent', 3],
  ['completed', null],
] as const) {
  test(`a settled ${finality} stock request requires a fresh review to ${calculated === null ? 'accept standalone stock' : 'approve ' + calculated}`, async (t) => {
    const item = listing();
    const input: MarketplaceApplyInput = {
      accountId: item.accountId,
      listingId: item.id,
      version: item.version,
      edit: { kind: 'stock', quantity: 5, locationId: 'warehouse-1', automation: 'once' },
    };
    const original = { ...result(input, 'uncertain').change, stockRequestFinality: finality };
    const recovered = {
      ...original,
      state: 'reconciled' as const,
      message: 'Stock review completed.',
    };
    const replacement = {
      ...result({
        ...input,
        edit: {
          kind: 'stock',
          quantity: calculated ?? 4,
          locationId: 'warehouse-1',
          automation: 'once',
        },
      }).change,
      id: 'fresh-change',
      message: 'The new stock update was verified.',
    };
    let approvals = 0;
    let reviews = 0;
    let readsAfterApproval = 0;
    t.mock.method(
      globalThis,
      'fetch',
      async (url: string | URL | Request, options?: RequestInit) => {
        const path = String(url);
        if (path === '/api/marketplaces') return response({ accounts: [account()] });
        if (path.startsWith('/api/marketplaces/listings?')) {
          if (approvals) readsAfterApproval++;
          return response({
            ...page(item),
            changes: approvals
              ? calculated !== 3
                ? [recovered]
                : [replacement, recovered]
              : [original],
          });
        }
        if (path === '/api/marketplaces/recovery/review') {
          assert.deepEqual(JSON.parse(String(options?.body)), {
            accountId: item.accountId,
            changeId: original.id,
          });
          reviews++;
          return response({
            reviewId: 'fresh-review',
            sku: item.sku,
            locationId: 'warehouse-1',
            observed: 4,
            quantity: calculated,
          });
        }
        assert.equal(path, '/api/marketplaces/recovery/approve');
        assert.deepEqual(JSON.parse(String(options?.body)), {
          accountId: item.accountId,
          changeId: original.id,
          reviewId: 'fresh-review',
        });
        approvals++;
        return response({ listing: item, change: calculated !== 3 ? recovered : replacement });
      },
    );
    render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
    await openListings();
    assert.ok(
      screen.getByText(
        finality === 'completed'
          ? 'Submitted · awaiting stock confirmation'
          : 'Stock update was not sent',
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Review current stock' }));
    const dialog = screen.getByRole('dialog', { name: 'Review current stock' });
    const approval = await within(dialog).findByRole('button', {
      name:
        calculated === null
          ? 'Accept current stock of 4'
          : calculated === 4
            ? 'Approve and keep 4'
            : 'Approve and send 3',
    });
    assert.equal(
      within(dialog).getByText('Current Flipkart stock').nextElementSibling?.textContent,
      '4',
    );
    assert.equal(
      within(dialog).queryByText('Calculated listing stock')?.nextElementSibling?.textContent,
      calculated === null ? undefined : String(calculated),
    );
    assert.equal(reviews, 1);
    assert.equal(approvals, 0);
    fireEvent.click(approval);
    await within(dialog).findByText(calculated !== 3 ? 'Current stock confirmed' : 'Stock updated');
    assert.equal(approvals, 1);
    await waitFor(() => assert.ok(readsAfterApproval));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
    await waitFor(() =>
      assert.equal(
        (
          screen.getByRole('button', {
            name: 'Edit stock for SKU-seller-a at warehouse-1',
          }) as HTMLButtonElement
        ).disabled,
        false,
      ),
    );
  });
}

test('an uncertain stock request with unknown finality leaves recovery unavailable', async (t) => {
  const item = listing();
  const change = result(
    {
      accountId: item.accountId,
      listingId: item.id,
      version: item.version,
      edit: { kind: 'stock', quantity: 5, locationId: 'warehouse-1', automation: 'once' },
    },
    'uncertain',
  ).change;
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    if (String(url) === '/api/marketplaces') return response({ accounts: [account()] });
    assert.ok(String(url).startsWith('/api/marketplaces/listings?'));
    return response({ ...page(item), changes: [change] });
  });
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  assert.ok(screen.getByText(/Flipkart could still apply the earlier stock update/));
  assert.ok(screen.getByText('Submission uncertain'));
  assert.ok(screen.getByRole('button', { name: 'Check result' }));
  assert.equal(screen.queryByRole('button', { name: 'Review current stock' }), null);
});

test('an open stock editor picks up background confirmation from saved listings without another submission', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const reading = pendingResponse();
  let listingReads = 0;
  let submissions = 0;
  let saved!: MarketplaceApplyResult;
  t.mock.method(globalThis, 'fetch', async (url: string, options?: RequestInit) => {
    if (url === '/api/marketplaces/apply') {
      submissions++;
      saved = result(JSON.parse(String(options?.body)) as MarketplaceApplyInput, 'uncertain');
      saved.change.stockRequestFinality = 'completed';
      saved.listing.locations[0].quantity = null;
      return response(saved);
    }
    if (url.startsWith('/api/marketplaces/listings?') && ++listingReads > 1) return reading.promise;
    return baseResponse(url);
  });
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  fireEvent.click(
    screen.getByRole('button', { name: 'Edit stock for SKU-seller-a at warehouse-1' }),
  );
  const dialog = screen.getByRole('dialog', { name: 'Edit stock' });
  fireEvent.change(within(dialog).getByLabelText('Stock'), { target: { value: '6' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
  await within(dialog).findByText('Submitted · awaiting stock confirmation');
  await act(async () => t.mock.timers.tick(15_000));
  await act(async () => t.mock.timers.tick(15_000));
  assert.equal(listingReads, 2);
  saved.listing.locations[0].quantity = 6;
  await act(async () =>
    reading.resolve(
      response({
        ...page(saved.listing),
        changes: [
          {
            ...saved.change,
            state: 'confirmed',
            updatedAt: '2026-11-18T11:01:00Z',
            message: 'Fresh stock confirmed.',
          },
        ],
      }),
    ),
  );
  assert.ok(within(dialog).getByText('Updated'));
  assert.equal(
    within(dialog).getByText('Current observed stock:').textContent,
    'Current observed stock: 6',
  );
  assert.equal((within(dialog).getByLabelText('Stock') as HTMLInputElement).value, '6');
  await act(async () => t.mock.timers.tick(30_000));
  assert.equal(listingReads, 2);
  assert.equal(submissions, 1);
});

test('an uncertain stock edit opens recovery from its editor and stale approval needs a new review', async (t) => {
  const item = listing();
  let reviewReads = 0;
  const approvals: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, options?: RequestInit) => {
    const path = String(url);
    if (path === '/api/marketplaces/apply') {
      const saved = result(JSON.parse(String(options?.body)) as MarketplaceApplyInput, 'uncertain');
      return response({ ...saved, change: { ...saved.change, stockRequestFinality: 'completed' } });
    }
    if (path === '/api/marketplaces/recovery/review') {
      reviewReads++;
      return response({
        reviewId: 'review-' + reviewReads,
        sku: item.sku,
        locationId: 'warehouse-1',
        observed: 4,
        quantity: reviewReads === 1 ? 3 : 2,
      });
    }
    if (path === '/api/marketplaces/recovery/approve') {
      approvals.push(JSON.parse(String(options?.body)).reviewId);
      return response({ error: 'A new order changed the quantity.' }, 409);
    }
    return baseResponse(url);
  });
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  fireEvent.click(
    screen.getByRole('button', { name: 'Edit stock for SKU-seller-a at warehouse-1' }),
  );
  const editor = screen.getByRole('dialog', { name: 'Edit stock' });
  fireEvent.change(within(editor).getByLabelText('Stock'), { target: { value: '5' } });
  fireEvent.click(within(editor).getByRole('button', { name: 'Apply' }));
  fireEvent.click(await within(editor).findByRole('button', { name: 'Review current stock' }));
  const dialog = screen.getByRole('dialog', { name: 'Review current stock' });
  fireEvent.click(await within(dialog).findByRole('button', { name: 'Approve and send 3' }));
  await within(dialog).findByText('A new order changed the quantity.');
  assert.equal(within(dialog).queryByRole('button', { name: 'Approve and send 3' }), null);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Check current stock again' }));
  await within(dialog).findByRole('button', { name: 'Approve and send 2' });
  assert.deepEqual(approvals, ['review-1']);
  assert.equal(reviewReads, 2);
});

test('account-wide search, status and pagination go to the backend and reset the page', async (t) => {
  const requests: URLSearchParams[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    if (String(input) === '/api/marketplaces') return response({ accounts: [account()] });
    const query = new URL(String(input), 'http://localhost').searchParams;
    requests.push(query);
    return response({ ...page(), total: 41, page: Number(query.get('page')) });
  });
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  await screen.findByText('Page 2 of 3');
  await screen.findByText('Marketplace tyre');
  fireEvent.change(screen.getByLabelText('Search marketplace listings'), {
    target: { value: 'CEAT' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  await waitFor(() => assert.equal(requests.at(-1)?.get('search'), 'CEAT'));
  assert.equal(requests.at(-1)?.get('page'), '1');
  fireEvent.change(screen.getByLabelText('Listing status'), { target: { value: 'ARCHIVED' } });
  await waitFor(() => assert.equal(requests.at(-1)?.get('status'), 'ARCHIVED'));
  assert.equal(requests.at(-1)?.get('accountId'), 'seller-a');
});

test('listing filters, loading text and the result count follow the same panel inset', async (t) => {
  const style = document.createElement('style');
  style.textContent = readFileSync('src/client/styles.css', 'utf8');
  document.head.append(style);
  t.after(() => style.remove());
  let finishListings!: (value: Response) => void;
  const listings = new Promise<Response>((resolve) => {
    finishListings = resolve;
  });
  t.mock.method(globalThis, 'fetch', (input: string) =>
    input.startsWith('/api/marketplaces/listings?') ? listings : baseResponse(input),
  );
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Open listings' }));
  const panel = screen.getByRole<HTMLElement>('region', { name: 'Marketplace listings' });
  panel.style.setProperty('--panel-inset', '17px');
  const filters = screen
    .getByLabelText('Search marketplace listings')
    .closest('.marketplace-filters')!;
  assert.equal(window.getComputedStyle(filters).paddingLeft, '17px');
  assert.equal(window.getComputedStyle(screen.getByText('Loading listings…')).paddingLeft, '17px');
  finishListings(response(page()));
  const count = await screen.findByText('1 matching listing');
  assert.equal(window.getComputedStyle(count.parentElement!).paddingLeft, '17px');
});

test('the Inactive filter explains where to check why the seller cannot sell a listing', async (t) => {
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.searchParams.get('status') !== 'INACTIVE') return baseResponse(input);
    return response(page({ ...listing(), status: 'INACTIVE', title: 'Inactive tyre' }));
  });
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  assert.equal(screen.queryByText(/awaiting reactivation/), null);
  fireEvent.change(screen.getByLabelText('Listing status'), { target: { value: 'INACTIVE' } });
  await screen.findByText('Inactive tyre');
  assert.ok(screen.getByText(/blocked listings.*awaiting reactivation.*My Listings/));
});

test('a failed filter hides the previous listings and retries the selected status', async (t) => {
  let filteredReads = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.searchParams.get('status') !== 'ARCHIVED') return baseResponse(input);
    filteredReads++;
    return filteredReads === 1
      ? response({ error: 'Could not read archived listings.' }, 503)
      : response(page({ ...listing(), status: 'ARCHIVED', title: 'Archived tyre' }));
  });
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  fireEvent.change(screen.getByLabelText('Listing status'), { target: { value: 'ARCHIVED' } });
  const alert = await screen.findByRole('alert');
  assert.match(alert.textContent ?? '', /Could not read archived listings/);
  assert.equal(screen.queryByRole('table'), null);
  assert.equal(screen.queryByText('Page 1 of 1'), null);
  assert.equal(screen.queryByText('1 matching listing'), null);
  assert.equal(screen.queryByText('No listings to show'), null);
  fireEvent.click(within(alert).getByRole('button', { name: 'Retry listings' }));
  await screen.findByText('Archived tyre');
  assert.equal(screen.queryByRole('alert'), null);
  assert.equal(filteredReads, 2);
});

test('retrying a failed catalogue refresh imports again before reading the saved listings', async (t) => {
  let refreshes = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    if (String(input) === '/api/marketplaces/refresh') {
      refreshes++;
      return refreshes === 1
        ? response({ error: 'Flipkart refresh timed out.' }, 503)
        : response({ account: account() });
    }
    return baseResponse(input, refreshes < 2 ? listing() : { ...listing(), title: 'Updated tyre' });
  });
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh listings' }));
  const alert = await screen.findByRole('alert');
  assert.match(alert.textContent ?? '', /Flipkart refresh timed out/);
  assert.ok(screen.getByText('Marketplace tyre'));
  fireEvent.click(within(alert).getByRole('button', { name: 'Retry refresh' }));
  await screen.findByText('Updated tyre');
  assert.equal(refreshes, 2);
  assert.equal(screen.queryByRole('alert'), null);
});

test('a lost recovery approval response reloads the saved result without submitting another approval', async (t) => {
  const item = listing();
  const initial = result(
    {
      accountId: item.accountId,
      listingId: item.id,
      version: item.version,
      edit: { kind: 'stock', quantity: 5, locationId: 'warehouse-1', automation: 'once' },
    },
    'uncertain',
  );
  const change = { ...initial.change, stockRequestFinality: 'completed' };
  let approvals = 0;
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    const path = String(url);
    if (path === '/api/marketplaces') return response({ accounts: [account()] });
    if (path === '/api/marketplaces/recovery/review')
      return response({
        reviewId: 'review',
        sku: item.sku,
        locationId: 'warehouse-1',
        observed: 4,
        quantity: 4,
      });
    if (path === '/api/marketplaces/recovery/approve') {
      approvals++;
      throw new Error('Connection lost.');
    }
    assert.ok(path.startsWith('/api/marketplaces/listings?'));
    return response({
      ...page(item),
      changes: [
        approvals
          ? { ...change, state: 'reconciled', message: 'The seller approved the current stock.' }
          : change,
      ],
    });
  });
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  fireEvent.click(screen.getByRole('button', { name: 'Review current stock' }));
  const dialog = screen.getByRole('dialog', { name: 'Review current stock' });
  fireEvent.click(await within(dialog).findByRole('button', { name: 'Approve and keep 4' }));
  await within(dialog).findByText('Connection lost.');
  assert.equal(within(dialog).queryByRole('button', { name: /Approve and keep/ }), null);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Reload saved result' }));
  await screen.findByText('The seller approved the current stock.');
  assert.equal(approvals, 1);
  assert.equal(screen.queryByRole('button', { name: 'Review current stock' }), null);
});

test('a late response from a previous account cannot appear in the newly opened account', async (t) => {
  let finish!: (value: Response) => void;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    if (String(input) === '/api/marketplaces')
      return response({ accounts: [account(), account('seller-b')] });
    const query = new URL(String(input), 'http://localhost').searchParams;
    return query.get('accountId') === 'seller-a'
      ? new Promise<Response>((resolve) => {
          finish = resolve;
        })
      : response(page(listing('seller-b')));
  });
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  const main = await screen.findByRole('article', { name: 'Main store' });
  fireEvent.click(within(main).getByRole('button', { name: 'Open listings' }));
  fireEvent.click(screen.getByRole('button', { name: /All marketplace accounts/ }));
  fireEvent.click(
    within(screen.getByRole('article', { name: 'Second store' })).getByRole('button', {
      name: 'Open listings',
    }),
  );
  await screen.findByText('Second account tyre');
  await act(async () => {
    finish(response(page()));
  });
  assert.equal(screen.queryByText('Marketplace tyre'), null);
  assert.ok(screen.getByText('Second account tyre'));
});

for (const keepBackUnits of [0, 2])
  test(
    'stock above available packs needs fresh confirmation with keep-back ' + keepBackUnits,
    async (t) => {
      const item = listing();
      item.stockPolicies = [
        {
          locationId: 'warehouse-1',
          listingId: 'mapped-item',
          companyId: 'company',
          companyName: 'Tyre shop',
          keepBackUnits,
          policy: 'auto',
          remaining: null,
          paused: false,
        },
      ];
      let sent: MarketplaceApplyInput | undefined;
      t.mock.method(
        globalThis,
        'fetch',
        async (input: string | URL | Request, options?: RequestInit) => {
          if (String(input) === '/api/marketplaces/keep-back/review')
            return response({
              itemName: 'Sample tyre',
              unit: 'tyres',
              keepBackUnits,
              completePacks: 3,
              reviewKey: 'review-for-three',
            });
          if (String(input) === '/api/marketplaces/apply') {
            sent = JSON.parse(String(options?.body)) as MarketplaceApplyInput;
            return response(result(sent, 'confirmed', item));
          }
          return baseResponse(input, item);
        },
      );
      render(<MarketplacesScreen mode="demo" onOpenInventory={() => {}} />);
      await openListings();
      fireEvent.click(
        screen.getByRole('button', { name: 'Edit stock for SKU-seller-a at warehouse-1' }),
      );
      const dialog = within(screen.getByRole('dialog', { name: 'Edit stock' }));
      const apply = dialog.getByRole('button', {
        name: 'Apply and pause sync',
      }) as HTMLButtonElement;
      const box = await dialog.findByRole('checkbox', { name: /Set stock to 4 at warehouse-1/ });
      assert.equal(apply.disabled, true);
      fireEvent.click(box);
      assert.equal(apply.disabled, false);
      fireEvent.change(dialog.getByLabelText('Stock'), { target: { value: '5' } });
      assert.equal(apply.disabled, true);
      fireEvent.click(dialog.getByRole('checkbox', { name: /Set stock to 5 at warehouse-1/ }));
      fireEvent.click(apply);
      await dialog.findByText('Updated');
      assert.deepEqual(sent?.keepBackConfirmation, { reviewKey: 'review-for-three', quantity: 5 });
    },
  );

test('closing an unsent editor discards its value without publishing', async (t) => {
  let writes = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    if (String(input) === '/api/marketplaces/apply') writes++;
    return baseResponse(input);
  });
  render(<MarketplacesScreen mode="demo" onOpenInventory={() => {}} />);
  await openListings();
  fireEvent.click(screen.getByRole('button', { name: 'Edit MRP for SKU-seller-a' }));
  fireEvent.change(screen.getByLabelText('MRP'), { target: { value: '1550' } });
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(screen.getByRole('button', { name: 'Edit MRP for SKU-seller-a' }));
  assert.equal((screen.getByLabelText('MRP') as HTMLInputElement).value, '1200');
  assert.equal(writes, 0);
});

test('closing a pending editor keeps its row locked and shows its eventual result', async (t) => {
  let finish!: (value: Response) => void;
  let input!: MarketplaceApplyInput;
  let writes = 0;
  t.mock.method(
    globalThis,
    'fetch',
    async (path: string | URL | Request, options?: RequestInit) => {
      if (String(path) === '/api/marketplaces/apply') {
        writes++;
        input = JSON.parse(String(options?.body));
        return new Promise<Response>((resolve) => {
          finish = resolve;
        });
      }
      return baseResponse(path);
    },
  );
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  fireEvent.click(screen.getByRole('button', { name: 'Edit MRP for SKU-seller-a' }));
  fireEvent.change(screen.getByLabelText('MRP'), { target: { value: '1500' } });
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  const edit = screen.getByRole('button', { name: 'Edit MRP for SKU-seller-a' });
  assert.equal((edit as HTMLButtonElement).disabled, true);
  await act(async () => {
    finish(response(result(input)));
  });
  await screen.findByText('Updated');
  assert.equal((edit as HTMLButtonElement).disabled, false);
  assert.equal(writes, 1);
});

test('a validation failure preserves the draft so the seller can correct and retry it', async (t) => {
  let writes = 0;
  t.mock.method(
    globalThis,
    'fetch',
    async (path: string | URL | Request, options?: RequestInit) => {
      if (String(path) === '/api/marketplaces/apply') {
        writes++;
        return writes === 1
          ? response({ error: 'The current marketplace value changed. Review this price.' }, 409)
          : response(result(JSON.parse(String(options?.body))));
      }
      return baseResponse(path);
    },
  );
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  fireEvent.click(screen.getByRole('button', { name: 'Edit selling price for SKU-seller-a' }));
  const dialog = screen.getByRole('dialog');
  fireEvent.change(screen.getByLabelText('Selling price'), { target: { value: '1400' } });
  assert.ok(within(dialog).getByText('The selling price must not exceed MRP.'));
  assert.ok((within(dialog).getByRole('button', { name: 'Apply' }) as HTMLButtonElement).disabled);
  for (const invalid of ['0', '1000.50', '100000001']) {
    fireEvent.change(screen.getByLabelText('Selling price'), { target: { value: invalid } });
    assert.ok(within(dialog).getByText(/Enter a whole rupee price/));
    assert.ok(
      (within(dialog).getByRole('button', { name: 'Apply' }) as HTMLButtonElement).disabled,
    );
  }
  assert.equal(writes, 0);
  fireEvent.change(screen.getByLabelText('Selling price'), { target: { value: '1150' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
  await within(dialog).findByText('The current marketplace value changed. Review this price.');
  assert.equal((screen.getByLabelText('Selling price') as HTMLInputElement).value, '1150');
  fireEvent.change(screen.getByLabelText('Selling price'), { target: { value: '1100' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
  await within(dialog).findByText('Updated');
  assert.equal(writes, 2);
});

test('a lost Apply response reloads the saved uncertain change before reconciliation', async (t) => {
  let writes = 0;
  let submitted!: MarketplaceApplyInput;
  t.mock.method(
    globalThis,
    'fetch',
    async (path: string | URL | Request, options?: RequestInit) => {
      if (String(path) === '/api/marketplaces/apply') {
        writes++;
        submitted = JSON.parse(String(options?.body));
        throw new TypeError('Network response lost.');
      }
      if (String(path) === '/api/marketplaces/saved-result') {
        assert.deepEqual(JSON.parse(String(options?.body)), {
          accountId: submitted.accountId,
          listingId: submitted.listingId,
          changeId: submitted.requestId,
        });
        return response(result(submitted, 'uncertain'));
      }
      if (String(path) === '/api/marketplaces/reconcile') return response(result(submitted));
      return baseResponse(path);
    },
  );
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  fireEvent.click(screen.getByRole('button', { name: 'Edit MRP for SKU-seller-a' }));
  const dialog = screen.getByRole('dialog');
  fireEvent.change(screen.getByLabelText('MRP'), { target: { value: '1500' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
  await within(dialog).findByText('Network response lost.');
  assert.equal(within(dialog).queryByRole('button', { name: 'Apply' }), null);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Reload saved result' }));
  await within(dialog).findByText('Result uncertain');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Check result' }));
  await within(dialog).findByText('Updated');
  assert.equal(writes, 1);
});

test('late search results cannot replace the newer filter response', async (t) => {
  let finish!: (value: Response) => void;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    if (String(input) === '/api/marketplaces') return response({ accounts: [account()] });
    const query = new URL(String(input), 'http://localhost').searchParams;
    if (query.get('search') === 'old')
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    return response(
      page({
        ...listing(),
        title: query.get('search') === 'new' ? 'New search tyre' : 'Marketplace tyre',
      }),
    );
  });
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  fireEvent.change(screen.getByLabelText('Search marketplace listings'), {
    target: { value: 'old' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  fireEvent.change(screen.getByLabelText('Search marketplace listings'), {
    target: { value: 'new' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  await screen.findByText('New search tyre');
  await act(async () => {
    finish(response(page({ ...listing(), title: 'Stale search tyre' })));
  });
  assert.equal(screen.queryByText('Stale search tyre'), null);
  assert.ok(screen.getByText('New search tyre'));
});

test('an Apply result arriving during a search reloads the current filter and ignores its older read', async (t) => {
  let finishApply!: (value: Response) => void;
  let finishSearch!: (value: Response) => void;
  let submitted!: MarketplaceApplyInput;
  let searchReads = 0;
  t.mock.method(
    globalThis,
    'fetch',
    async (path: string | URL | Request, options?: RequestInit) => {
      if (String(path) === '/api/marketplaces') return response({ accounts: [account()] });
      if (String(path) === '/api/marketplaces/apply') {
        submitted = JSON.parse(String(options?.body));
        return new Promise<Response>((resolve) => {
          finishApply = resolve;
        });
      }
      const query = new URL(String(path), 'http://localhost').searchParams;
      if (query.get('search') === 'new') {
        searchReads++;
        if (searchReads === 1)
          return new Promise<Response>((resolve) => {
            finishSearch = resolve;
          });
        return response(page({ ...listing(), id: 'new-listing', title: 'New search tyre' }));
      }
      return response(page());
    },
  );
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  fireEvent.click(screen.getByRole('button', { name: 'Edit MRP for SKU-seller-a' }));
  fireEvent.change(screen.getByLabelText('MRP'), { target: { value: '1500' } });
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  fireEvent.change(screen.getByLabelText('Search marketplace listings'), {
    target: { value: 'new' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  await act(async () => {
    finishApply(response(result(submitted)));
  });
  await screen.findByText('New search tyre');
  await act(async () => {
    finishSearch(response(page()));
  });
  assert.equal(searchReads, 2);
  assert.equal(screen.queryByText('Marketplace tyre'), null);
  assert.ok(screen.getByText('New search tyre'));
});

test('a retained listing with no current observation blocks edits but keeps uncertain-result checking', async (t) => {
  const item = { ...listing(), observedAt: null };
  const change = result(
    {
      accountId: item.accountId,
      listingId: item.id,
      version: item.version,
      edit: { kind: 'price', field: 'mrp', value: 1500 },
    },
    'uncertain',
  ).change;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    if (String(input) === '/api/marketplaces') return response({ accounts: [account()] });
    return response({ ...page(item), changes: [change] });
  });
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  assert.ok(screen.getByText('Refresh required: no current observation'));
  assert.equal(
    (screen.getByRole('button', { name: 'Edit MRP for SKU-seller-a' }) as HTMLButtonElement)
      .disabled,
    true,
  );
  assert.equal(
    (
      screen.getByRole('button', {
        name: 'Edit stock for SKU-seller-a at warehouse-1',
      }) as HTMLButtonElement
    ).disabled,
    true,
  );
  assert.ok(screen.getByRole('button', { name: 'Check result' }));
});

test('stock editors require a known pickup status, leaving other locations and prices available', async (t) => {
  const item = listing();
  item.locations[0].status = 'UNKNOWN';
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) =>
    baseResponse(input, item),
  );
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  const row = within(screen.getByRole('row', { name: /Marketplace tyre/ }));
  assert.equal(
    (row.getByRole('button', { name: /Edit stock.*warehouse-1/ }) as HTMLButtonElement).disabled,
    true,
  );
  assert.equal(
    (row.getByRole('button', { name: /Edit stock.*warehouse-2/ }) as HTMLButtonElement).disabled,
    false,
  );
  assert.equal(
    (row.getByRole('button', { name: /Edit MRP/ }) as HTMLButtonElement).disabled,
    false,
  );
  assert.ok(row.getByText(/verify this pickup location before editing stock/));
});

test('saved listings only become editable after the seller catalogue is verified again', async (t) => {
  let verified = false;
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    if (input === '/api/marketplaces') return response({ accounts: [account()] });
    if (input === '/api/marketplaces/refresh') {
      verified = true;
      return response({ account: { ...account(), catalogOwnershipVerified: true } });
    }
    return response({ ...page(), catalogOwnershipVerified: verified });
  });
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  assert.ok(screen.getByText(/Showing saved listings/));
  const edit = screen.getByRole('button', {
    name: 'Edit MRP for SKU-seller-a',
  }) as HTMLButtonElement;
  assert.equal(edit.disabled, true);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh listings' }));
  await waitFor(() => assert.equal(edit.disabled, false));
});

test('a catalogue refresh that removes the last page returns to the last available page', async (t) => {
  const correctedPage = pendingResponse();
  let total = 21;
  const requests: number[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/marketplaces') return response({ accounts: [account()] });
    if (url === '/api/marketplaces/refresh') {
      total = 18;
      return response({ account: account() });
    }
    const number = Number(new URL(url, 'http://localhost').searchParams.get('page'));
    requests.push(number);
    if (total === 18 && number === 1) return correctedPage.promise;
    return response({
      ...page(),
      total,
      page: number,
      listings: number === 2 && total <= 20 ? [] : [listing()],
    });
  });
  render(<MarketplacesScreen mode="live" onOpenInventory={() => {}} />);
  await openListings();
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  await screen.findByText('Page 2 of 2');
  const table = screen.getByRole('table');
  fireEvent.click(screen.getByRole('button', { name: 'Refresh listings' }));
  await waitFor(() => assert.deepEqual(requests, [1, 2, 2, 1]));
  assert.ok(within(table).getByText('Marketplace tyre'));
  assert.equal(screen.getByRole('table'), table);
  await act(async () => correctedPage.resolve(response({ ...page(), total: 18 })));
  await screen.findByText('Page 1 of 1');
  assert.ok(screen.getByText('Marketplace tyre'));
  assert.deepEqual(requests, [1, 2, 2, 1]);
});
