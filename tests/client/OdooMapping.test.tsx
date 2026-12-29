import assert from 'node:assert/strict';
import test from 'node:test';
import { render, screen, within, fireEvent, response, waitFor } from '../support/client-dom.js';
import { initialState } from '../../src/server/seed.js';
import type { ShopDashboard } from '../../src/shared/odoo.js';
import { App } from '../../src/client/App.js';

test('Inventory shares the listing picker, fixed item, confirmation and expandable rows across marketplaces', async (t) => {
  const state = initialState('demo', 'unused');
  const item = state.items[0];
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
  let mapped: string | undefined;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/odoo/link') {
      const input = JSON.parse(String(init?.body));
      mapped = input.itemId;
      shop.rows[0].link = {
        itemId: item.id,
        itemName: item.name,
        unit: item.unit,
        product,
        webOnly: false,
        packSize: 1,
        paused: false,
        hidden: false,
      };
      shop.rows[0].action = 'Current';
    }
    return response(url.startsWith('/api/odoo/') ? shop : state);
  });
  render(<App />);
  const search = await screen.findByLabelText<HTMLInputElement>('Search stock items and listings');
  fireEvent.change(search, { target: { value: 'Milaze' } });
  fireEvent.click(screen.getByRole('button', { name: 'Odoo' }));
  await screen.findByText('sample.odoo.com');
  assert.equal(search.value, 'Milaze');
  fireEvent.click(screen.getByRole('button', { name: 'Map listing' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Map an existing listing' }));
  assert.ok(dialog.getByText(item.name));
  assert.equal(dialog.queryByRole('combobox', { name: 'Tally stock item' }), null);
  fireEvent.click(dialog.getByRole('combobox', { name: 'Listing' }));
  assert.ok(dialog.getByText('Possible matches for this item'));
  fireEvent.click(dialog.getByRole('option', { name: /TEST-CODE/ }));
  const save = dialog.getByRole<HTMLButtonElement>('button', { name: 'Save mapping' });
  assert.ok(save.disabled);
  for (const checkbox of dialog.getAllByRole('checkbox')) fireEvent.click(checkbox);
  assert.ok(!save.disabled);
  fireEvent.click(save);
  await waitFor(() => assert.equal(mapped, item.id));
  await screen.findByRole('button', { name: 'Pause automation' });
  fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }));
  assert.equal(screen.queryByRole('button', { name: 'Pause automation' }), null);
  fireEvent.click(screen.getByRole('button', { name: 'Expand all' }));
  assert.ok(screen.getByRole('button', { name: 'Pause automation' }));
  fireEvent.click(screen.getByRole('button', { name: 'Flipkart' }));
  assert.equal(search.value, 'Milaze');
  assert.ok(screen.getByRole('button', { name: 'Map listing' }));
});
