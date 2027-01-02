import assert from 'node:assert/strict';
import test from 'node:test';
import {
  act,
  render,
  screen,
  within,
  fireEvent,
  response,
  waitFor,
} from '../support/client-dom.js';
import { initialState } from '../../src/server/seed.js';
import type { ShopDashboard } from '../../src/shared/odoo.js';
import { App } from '../../src/client/App.js';

test('Order matching opens an Odoo shop and confirms an inspected Tally bill', async (t) => {
  const state = initialState('demo', 'unused');
  const host = 'sample.odoo.com';
  const companyId = state.companies[0].id;
  state.shops = [{ host, companyId }];
  const order = {
    key: '43',
    order: 'SO43',
    lines: [
      {
        version: 'sale-1',
        product: 'Example listing',
        units: 1,
        stockItem: 'Example tyre',
        baseUnits: 2,
        unit: 'Nos.',
        deducted: false,
      },
    ],
  };
  const saved = {
    rule: { ledgerId: 'web-ledger', ledgerName: 'Website sales', field: 'reference' },
    orders: [order],
  };
  const bill = {
    id: 'tally-bill',
    number: 'B-43',
    date: '2026-12-28',
    reference: order.order,
    lines: [{ item: 'Example tyre', quantity: 2, unit: 'Nos.' }],
    review: 'verified-review',
  };
  let confirmed = false;
  t.mock.method(globalThis, 'fetch', async (url: string, options?: RequestInit) => {
    if (url.startsWith('/api/odoo/')) {
      const input = JSON.parse(String(options?.body));
      assert.equal(input.host, host);
      assert.equal(input.companyId, companyId);
      if (url === '/api/odoo/orders') return response(saved);
      assert.equal(input.orderKey, order.key);
      if (url === '/api/odoo/find-bill') return response([bill]);
      assert.equal(url, '/api/odoo/confirm-bill');
      assert.equal(input.review, bill.review);
      assert.equal(input.billId, bill.id);
      confirmed = true;
      return response({ ...saved, orders: [{ ...order, bill }] });
    }
    return response(url === '/api/state' ? state : {});
  });
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Order matching' }));
  fireEvent.click(screen.getByRole('combobox', { name: 'Seller account' }));
  fireEvent.click(screen.getByRole('option', { name: /sample.odoo.com/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Find Tally bill' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Find Tally bill' }));
  fireEvent.click(dialog.getByRole('button', { name: 'Search Tally bills' }));
  await dialog.findByText(/2 Nos. · Example tyre/);
  fireEvent.click(dialog.getByRole('button', { name: 'Confirm match and release reservation' }));
  await screen.findByRole('cell', { name: /B-43/ });
  assert.ok(confirmed);
  assert.equal(screen.queryByRole('dialog', { name: 'Find Tally bill' }), null);
});

test('Inventory shares the listing picker, fixed item, confirmation and expandable rows across marketplaces', async (t) => {
  const state = initialState('demo', 'unused');
  const item = state.items[0];
  item.physical = 24;
  const at = '2026-12-29T14:00:00Z';
  const accountId = state.accounts[0].id;
  state.inventoryReservations = {
    [item.companyId]: {
      items: {
        [item.id]: {
          itemVersion: item.version,
          unit: item.unit,
          keepBackUnits: 0,
          physical: 24,
          checkedAt: at,
          calculatedAt: at,
          orderScanComplete: true,
          units: 2,
          bySeller: [{ accountId, units: 2 }],
          reservedOrders: [{ accountId, orderId: 'OD42', units: 2 }],
          sources: {
            tallyAt: at,
            tallyIssue: 'Tally offline',
            sellers: [{ accountId, checkedAt: at }],
          },
        },
      },
      usingSaved: { [item.id]: true },
      issues: {},
      ordersCheckedThrough: at,
    },
  };
  const product = {
    id: 115,
    name: item.name,
    reference: 'TEST-CODE',
    variant: 161,
    unit: 1,
    published: true,
    canPublish: true,
    quantity: 4,
    edited: 'v1',
    url: '',
  };
  const shop: ShopDashboard = {
    connected: true,
    syncQuantity: true,
    demo: true,
    host: 'sample.odoo.com',
    companyId: item.companyId,
    enabled: true,
    checked: new Date().toISOString(),
    history: [],
    rows: [
      {
        product,
        lines: [],
        physical: 4,
        kept: 0,
        flipkart: 0,
        web: 0,
        available: 4,
        action: 'Link',
        reason: '',
      },
    ],
  };
  state.shops = [
    { host: shop.host, companyId: shop.companyId, ordersCheckedThrough: shop.checked },
    { host: 'unrelated.odoo.com', companyId: 'other', problem: 'Failed' },
  ];
  let mapped: string | undefined;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/odoo/orders')
      return response({
        orders: [
          {
            key: 'one',
            order: 'S001',
            lines: [
              {
                product: product.name,
                productId: product.id,
                version: 'v1',
                units: 1,
                deducted: false,
                createdAt: '2026-12-25T19:00:00Z',
              },
            ],
          },
        ],
      });
    if (url === '/api/odoo/link') {
      const input = JSON.parse(String(init?.body));
      assert.equal('webOnly' in input, false);
      assert.equal(input.tyreFloor, true);
      assert.equal(input.tyreAdvertise100, false);
      mapped = input.itemId;
      shop.rows[0].link = {
        itemId: item.id,
        itemName: item.name,
        unit: item.unit,
        product,
        packSize: 1,
        tyreFloor: input.tyreFloor,
        tyreAdvertise100: input.tyreAdvertise100,
        paused: false,
        hidden: false,
      };
      shop.rows[0].action = 'Update';
    }
    if (url === '/api/odoo/pack') {
      const input = JSON.parse(String(init?.body));
      assert.equal(input.packSize, 1);
      assert.equal(input.previousTyreFloor, true);
      assert.equal(input.tyreFloor, false);
      assert.equal(input.tyreAdvertise100, false);
      shop.rows[0].link!.tyreFloor = input.tyreFloor;
      shop.rows[0].action = 'Current';
    }
    return response(url.startsWith('/api/odoo/') ? shop : state);
  });
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Order matching' }));
  fireEvent.click(screen.getByRole('combobox', { name: 'Seller account' }));
  fireEvent.click(screen.getByRole('option', { name: /sample.odoo.com/ }));
  await screen.findByRole('cell', { name: 'Mapping required' });
  fireEvent.change(screen.getByLabelText('Through date (India)'), {
    target: { value: '2026-12-25' },
  });
  assert.ok(screen.getByText('No website orders match this view.'));
  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
  fireEvent.click(screen.getByRole('button', { name: /Map .* in Inventory/ }));
  const mapping = within(await screen.findByRole('dialog', { name: 'Map an existing listing' }));
  assert.ok(mapping.getByText(/TEST-CODE/));
  fireEvent.click(mapping.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(screen.getByRole('button', { name: 'Order matching' }));
  await screen.findByRole('cell', { name: 'Mapping required' });
  fireEvent.click(screen.getByRole('button', { name: 'Inventory' }));
  fireEvent.click(screen.getByLabelText('Seller account'));
  fireEvent.click(screen.getByRole('option', { name: 'Flipkart ' + state.accounts[0].name }));
  const search = await screen.findByLabelText<HTMLInputElement>('Search stock items and listings');
  fireEvent.change(search, { target: { value: 'Milaze' } });
  const reservationCard = () => screen.getByText('Stock reservations').parentElement!;
  const savedReceipt = reservationCard().textContent;
  assert.match(savedReceipt!, /Flipkart orders checked through/);
  assert.match(savedReceipt!, /Odoo orders checked through/);
  assert.doesNotMatch(savedReceipt!, /unrelated|Partial check/);
  function checkBalance() {
    assert.equal(reservationCard().textContent, savedReceipt);
    assert.ok(screen.getByText('22 ' + item.unit));
    assert.ok(screen.getByText('Available using saved inputs'));
    const button = screen.getByRole('button', { name: '2 reserved' });
    fireEvent.click(button);
    assert.ok(screen.getByText('Order ID OD42'));
    fireEvent.keyDown(button, { key: 'Escape' });
  }
  checkBalance();
  fireEvent.click(screen.getByLabelText('Seller account'));
  fireEvent.click(screen.getByRole('option', { name: /sample.odoo.com/ }));
  await screen.findByText('sample.odoo.com', { selector: 'dt span' });
  const toolbar = within(screen.getByRole('heading', { name: 'Inventory' }).closest('header')!);
  assert.ok(toolbar.getByText('Automatic stock updates'));
  assert.ok(toolbar.getByText('This Odoo shop'));
  assert.ok(toolbar.getByRole('button', { name: 'Turn off automatic updates' }));
  assert.equal(toolbar.queryByRole('button', { name: 'Sync now' }), null);
  assert.ok(toolbar.getByRole('button', { name: 'Refresh inventory' }));
  assert.ok(screen.getByText('Sync history'));
  checkBalance();
  const receipt = screen.getByText(/Flipkart orders checked through/).closest('.check-receipt')!;
  assert.match(receipt.textContent!, /Odoo orders checked through/);
  assert.equal(receipt.querySelectorAll('time').length, 2);
  assert.ok(screen.getByRole('button', { name: 'Unmapped listings (1)' }));
  assert.equal(
    screen.getByLabelText<HTMLInputElement>('Search stock items and listings').value,
    'Milaze',
  );
  fireEvent.click(screen.getByRole('button', { name: 'Map listing' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Map an existing listing' }));
  assert.ok(dialog.getByText(item.name));
  assert.equal(dialog.queryByRole('combobox', { name: 'Tally stock item' }), null);
  fireEvent.click(dialog.getByRole('combobox', { name: 'Listing' }));
  assert.ok(dialog.getByText('Possible matches for this item'));
  fireEvent.click(dialog.getByRole('option', { name: /TEST-CODE/ }));
  const save = dialog.getByRole<HTMLButtonElement>('button', { name: 'Save mapping' });
  assert.ok(dialog.getByText(/next scheduled sync/));
  assert.ok(save.disabled);
  assert.equal(
    dialog.getByRole<HTMLInputElement>('checkbox', { name: 'Keep this listing paused' }).checked,
    false,
  );
  const floor = dialog.getByRole<HTMLInputElement>('checkbox', { name: /Odoo tyre minimum/ });
  assert.equal(floor.checked, false);
  assert.equal(
    dialog.getByRole<HTMLInputElement>('checkbox', { name: /Advertise 100 on Odoo/ }).checked,
    false,
  );
  const confirm = dialog.getByRole('checkbox', { name: /I confirm the item and Set of value/ });
  fireEvent.click(confirm);
  fireEvent.click(floor);
  assert.ok(save.disabled);
  fireEvent.click(confirm);
  assert.ok(!save.disabled);
  fireEvent.click(save);
  await waitFor(() => assert.equal(mapped, item.id));
  await screen.findByRole('button', { name: 'Pause automation' });
  assert.ok(screen.getByRole('cell', { name: '5 Advertised quantity 4 complete sets available' }));
  fireEvent.click(screen.getByRole('button', { name: /Edit Set of for TEST-CODE/ }));
  const edit = within(screen.getByRole('dialog', { name: 'Edit Set of' }));
  const savedFloor = edit.getByRole<HTMLInputElement>('checkbox', { name: /Odoo tyre minimum/ });
  assert.ok(savedFloor.checked);
  const editConfirm = edit.getByRole('checkbox', { name: /I confirm/ });
  const saveEdit = edit.getByRole<HTMLButtonElement>('button', { name: 'Save Set of' });
  fireEvent.click(editConfirm);
  assert.ok(saveEdit.disabled);
  fireEvent.click(savedFloor);
  assert.ok(saveEdit.disabled);
  fireEvent.click(editConfirm);
  fireEvent.click(saveEdit);
  await waitFor(() => assert.equal(shop.rows[0].link?.tyreFloor, false));
  await screen.findByText('Sellable sets');
  fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }));
  assert.equal(screen.queryByRole('button', { name: 'Pause automation' }), null);
  fireEvent.click(screen.getByRole('button', { name: 'Expand all' }));
  assert.ok(screen.getByRole('button', { name: 'Pause automation' }));
  fireEvent.click(screen.getByLabelText('Seller account'));
  fireEvent.click(screen.getByRole('option', { name: /Flipkart/ }));
  assert.equal(
    screen.getByLabelText<HTMLInputElement>('Search stock items and listings').value,
    'Milaze',
  );
  assert.ok(screen.getByRole('button', { name: 'Map listing' }));
  fireEvent.click(screen.getByLabelText('Seller account'));
  fireEvent.click(screen.getByRole('option', { name: 'No marketplace' }));
  assert.equal(reservationCard().textContent, savedReceipt);
});

test('Inventory filters shops by company, remembers the choice and exposes only saved Odoo data for Viewers', async (t) => {
  const state = initialState('demo', 'unused');
  state.viewer = true;
  const companyId = state.companies[0].id;
  const first = { host: 'first.odoo.com', companyId, connectionCheckFailed: true };
  const second = { host: 'second.odoo.com', companyId };
  state.shops = [first, second, { host: 'other.odoo.com', companyId: state.companies[1].id }];
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    calls.push(url);
    if (url === '/api/state') return response(state);
    const body = JSON.parse(String(init?.body));
    return response({
      ...body,
      enabled: true,
      connected: true,
      rows: [],
      history: [{ at: new Date().toISOString(), message: body.host + ' history' }],
    });
  });
  const app = render(<App />);
  const picker = await screen.findByLabelText<HTMLInputElement>('Seller account');
  assert.equal(picker.value, '');
  fireEvent.click(picker);
  assert.equal(screen.queryByRole('option', { name: /Add account|other.odoo/ }), null);
  assert.ok(screen.getByRole('option', { name: /first.odoo.com.*Needs attention/ }));
  assert.equal(screen.queryByRole('option', { name: /second.odoo.com.*Needs attention/ }), null);
  fireEvent.change(picker, { target: { value: 'odoo' } });
  assert.equal(
    within(screen.getByRole('listbox', { name: 'Seller account' })).getAllByRole('option').length,
    2,
  );
  fireEvent.click(screen.getByRole('option', { name: /second.odoo/ }));
  await screen.findByText('second.odoo.com', { selector: 'dt span' });
  assert.equal(screen.queryByRole('button', { name: 'Sync now' }), null);
  assert.ok(screen.getByRole<HTMLButtonElement>('button', { name: 'Refresh inventory' }).disabled);
  assert.ok(
    screen
      .getAllByRole<HTMLButtonElement>('button', { name: 'Map listing' })
      .every((b) => b.disabled),
  );
  app.unmount();
  render(<App />);
  await screen.findByText('second.odoo.com', { selector: 'dt span' });
  assert.ok(calls.every((url) => ['/api/state', '/api/odoo/status'].includes(url)));
});
test('an owner can add a shop from an empty Inventory picker and land on the new shop', async (t) => {
  const state = initialState('demo', 'unused');
  state.accounts = [];
  state.listings = [];
  const companyId = state.companies[0].id;
  let body: Record<string, unknown> = {};
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/state') return response(state);
    const input = JSON.parse(String(init?.body));
    if (url === '/api/odoo/connect') {
      body = input;
      state.shops = [{ host: input.host, companyId }];
    }
    return response({
      ...input,
      connected: !!input.host,
      enabled: true,
      rows: [],
      history: [],
      demo: true,
    });
  });
  render(<App />);
  fireEvent.click(await screen.findByLabelText('Seller account'));
  fireEvent.click(screen.getByRole('option', { name: /Add account/ }));
  const choice = screen.getByRole('dialog', { name: 'Add marketplace account' });
  assert.doesNotMatch(choice.textContent ?? '', /tyre/i);
  fireEvent.click(within(choice).getByRole('button', { name: /Odoo/ }));
  const form = within(await screen.findByRole('dialog', { name: 'Add Odoo account' }));
  assert.ok(form.getByLabelText<HTMLSelectElement>('Tally company').disabled);
  fireEvent.change(form.getByLabelText('Odoo address'), { target: { value: 'new.odoo.com' } });
  fireEvent.click(form.getByRole('button', { name: 'Open sample shop' }));
  await screen.findByText('new.odoo.com', { selector: 'dt span' });
  assert.equal(body.companyId, companyId);
  assert.equal(body.add, true);
  assert.equal(screen.getByLabelText<HTMLInputElement>('Seller account').value, 'new.odoo.com');
});

test('a failed command on one shop never follows the seller to another shop', async (t) => {
  const state = initialState('demo', 'unused');
  const companyId = state.companies[0].id;
  state.accounts = [];
  state.shops = [
    { companyId, host: 'first.odoo.com' },
    { companyId, host: 'second.odoo.com' },
  ];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/state') return response(state);
    if (url === '/api/odoo/toggle') return response({ error: 'First shop offline' }, 409);
    return response({
      ...JSON.parse(String(init?.body)),
      enabled: true,
      connected: true,
      history: [],
      rows: [],
    });
  });
  render(<App />);
  fireEvent.click(await screen.findByLabelText('Seller account'));
  fireEvent.click(screen.getByRole('option', { name: /first.odoo.com/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Turn off automatic updates' }));
  await screen.findByText('First shop offline');
  fireEvent.click(screen.getByLabelText('Seller account'));
  fireEvent.click(screen.getByRole('option', { name: /second.odoo.com/ }));
  await screen.findByText('second.odoo.com', { selector: 'dt span' });
  assert.ok(!screen.queryByText('First shop offline'));
});
test('adding another seller retains the active sole account and checked rows', async (t) => {
  const state = initialState('demo', 'unused');
  let poll: () => void;
  t.mock.method(globalThis, 'setInterval', (callback: () => void, ms: number) => {
    if (ms === 15000) poll = callback;
    return 0;
  });
  t.mock.method(globalThis, 'fetch', async () => response(state));
  render(<App />);
  const label = 'Select ' + state.listings[0].sku;
  await act(async () => {});
  fireEvent.click(screen.getByRole('checkbox', { name: label }));
  state.shops = [{ host: 'extra.odoo.com', companyId: state.companies[0].id }];
  await act(async () => {
    poll();
  });
  assert.equal(
    screen.getByLabelText<HTMLInputElement>('Seller account').value,
    state.accounts[0].name,
  );
  assert.ok(screen.getByRole<HTMLInputElement>('checkbox', { name: label }).checked);
});

test('adding an existing Odoo host offers management without creating another connection', async (t) => {
  const state = initialState('demo', 'unused');
  state.shops = [{ host: 'first.odoo.com', companyId: state.companies[0].id }];
  const writes: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.startsWith('/api/odoo/')) writes.push(url);
    return response(state);
  });
  render(<App />);
  fireEvent.click(await screen.findByLabelText('Seller account'));
  fireEvent.click(screen.getByRole('option', { name: /Add account/ }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Odoo/ }));
  fireEvent.change(await screen.findByLabelText('Odoo address'), {
    target: { value: 'https://FIRST.odoo.com/' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Manage connection' }));
  assert.ok(screen.getByRole('dialog', { name: /Credentials for / }));
  assert.deepEqual(writes, []);
});

test('a new tab keeps the last Flipkart seller for Order matching when Inventory opens on Odoo, scoped to the workspace', async (t) => {
  const state = initialState('demo', 'unused');
  state.preferenceScope = 'one';
  state.accounts.push({ ...state.accounts[0], name: 'Another seller', id: 'another' });
  state.shops = [{ host: 'shop.odoo.com', companyId: state.companies[0].id }];
  t.mock.method(globalThis, 'fetch', async (url: string) =>
    response(
      url === '/api/state'
        ? state
        : { ...state.shops![0], enabled: true, connected: true, history: [], rows: [] },
    ),
  );
  const first = render(<App />);
  fireEvent.click(await screen.findByLabelText('Seller account'));
  fireEvent.click(screen.getByRole('option', { name: /Another seller/ }));
  fireEvent.click(screen.getByLabelText('Seller account'));
  fireEvent.click(screen.getByRole('option', { name: /shop.odoo/ }));
  await screen.findByText('shop.odoo.com', { selector: 'dt span' });
  first.unmount();
  window.history.replaceState(null, '');
  const next = render(<App />);
  await screen.findByText('shop.odoo.com', { selector: 'dt span' });
  assert.equal(window.history.state.stockbridgeView.accountId, 'another');
  next.unmount();
  window.history.replaceState(null, '');
  state.preferenceScope = 'two';
  render(<App />);
  assert.equal((await screen.findByLabelText<HTMLInputElement>('Seller account')).value, '');
  assert.equal(window.history.state.stockbridgeView.accountId, state.accounts[0].id);
});

test('Odoo retains a filtered keep-back edit on page two and returns focus to the edited item', async (t) => {
  const state = initialState('demo', 'unused');
  const item = state.items[0];
  state.items = Array.from({ length: 51 }, (_, i) => ({
    ...item,
    id: 'product-' + i,
    name: 'Tyre ' + String(i + 1).padStart(2, '0'),
  }));
  state.listings = [];
  state.proposals = [];
  const shop = { host: 'test.odoo.com', companyId: item.companyId };
  state.shops = [shop];
  t.mock.method(globalThis, 'fetch', async (url: string) =>
    response(
      url === '/api/state'
        ? state
        : { ...shop, connected: true, enabled: true, rows: [], history: [] },
    ),
  );
  render(<App />);
  fireEvent.click(await screen.findByLabelText('Seller account'));
  fireEvent.click(screen.getByRole('option', { name: /test.odoo.com/ }));
  await screen.findByText('test.odoo.com', { selector: 'dt span' });
  fireEvent.change(screen.getByLabelText('Stock item page'), { target: { value: '1' } });
  const label = 'Keep back from marketplaces for Tyre 51';
  fireEvent.change(screen.getByLabelText(label), { target: { value: '2' } });
  assert.ok(
    screen.getByRole<HTMLButtonElement>('button', { name: /Show mapped listings/ }).disabled,
  );
  fireEvent.change(screen.getByLabelText('Search stock items and listings'), {
    target: { value: 'Tyre 01' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Show unsaved edits' }));
  assert.equal(screen.getByLabelText<HTMLSelectElement>('Stock item page').value, '1');
  assert.equal(document.activeElement, screen.getByLabelText(label));
  assert.equal(screen.getByLabelText<HTMLInputElement>(label).value, '2');
});

test('reloading Order matching retains the selected Odoo shop and focus reads only saved orders', async (t) => {
  const state = initialState('demo', 'unused');
  const host = 'web.odoo.com';
  state.shops = [{ host, companyId: state.companies[0].id }];
  let order = 'SO-11';
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/state') return response(state);
    calls.push(url);
    return response({ orders: [{ order, key: '11', lines: [] }] });
  });
  const app = render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Order matching' }));
  fireEvent.click(screen.getByRole('combobox', { name: 'Seller account' }));
  fireEvent.click(screen.getByRole('option', { name: /web.odoo.com/ }));
  await screen.findByText('SO-11');
  app.unmount();
  render(<App />);
  await screen.findByText('SO-11');
  assert.equal(
    screen.getByRole<HTMLInputElement>('combobox', { name: 'Seller account' }).value,
    host,
  );
  order = 'SO-12';
  fireEvent.focus(window);
  await screen.findByText('SO-12');
  assert.equal(calls.filter((url) => url === '/api/odoo/orders').length, 3);
  assert.equal(calls.includes('/api/odoo/refresh-orders'), false);
});
