import assert from 'node:assert/strict';
import test from 'node:test';
import { render, screen, fireEvent, response, within } from '../../support/client-dom.js';
import { App } from '../../../src/client/App.js';
import { initialState } from '../../../src/server/seed.js';

function names() {
  return Array.from(
    document.querySelectorAll('.parent-row:not([hidden]) .item-name'),
    (el) => el.textContent,
  );
}

test('only the last bulk choice sets the next Inventory expansion across filtered views', async (t) => {
  const state = initialState('demo', 'unused');
  const [ceat, mrf] = state.items;
  t.mock.method(globalThis, 'fetch', async () => response(state));
  window.localStorage.clear();
  t.after(() => window.localStorage.clear());
  const button = (name: string) => screen.getByRole('button', { name });
  const filter = (value: string) =>
    fireEvent.change(screen.getByLabelText('Search stock items and listings'), {
      target: { value },
    });

  const first = render(<App />);
  await screen.findByRole('button', { name: 'Collapse all' });
  filter(ceat.brand);
  fireEvent.click(button('Collapse all'));
  filter('');
  assert.ok(button('Expand ' + ceat.name));
  assert.ok(button('Collapse ' + mrf.name));
  fireEvent.click(button('Expand ' + ceat.name));
  fireEvent.click(within(screen.getByLabelText('Stock item columns')).getByText('Reset'));
  first.unmount();

  const second = render(<App />);
  await screen.findByRole('button', { name: 'Expand all' });
  assert.ok(button('Expand ' + ceat.name));
  assert.ok(button('Expand ' + mrf.name));
  filter(ceat.brand);
  fireEvent.click(button('Expand all'));
  filter('');
  assert.ok(button('Expand ' + mrf.name));
  fireEvent.click(button('Collapse ' + ceat.name));
  second.unmount();

  render(<App />);
  await screen.findByRole('button', { name: 'Collapse all' });
  assert.ok(button('Collapse ' + ceat.name));
  assert.ok(button('Collapse ' + mrf.name));
});

test('Inventory remembers sorting and column choices, restores name order and resets both', async (t) => {
  const state = initialState('demo', 'unused');
  t.mock.method(globalThis, 'fetch', async () => response(state));
  window.localStorage.clear();
  t.after(() => window.localStorage.clear());
  const view = render(<App />);
  await screen.findByLabelText('Choose columns');
  const original = names();
  assert.deepEqual(
    original,
    [...original].sort((a, b) => a!.localeCompare(b!)),
  );
  const physical = screen.getByLabelText(/^Tally stock\. Sort descending/);
  fireEvent.click(physical);
  const descending = names();
  assert.match(descending[0]!, /MRF/);
  fireEvent.click(physical);
  assert.deepEqual(names(), [...descending].reverse());
  fireEvent.click(screen.getByLabelText(/^Available\. Sort descending/));
  assert.deepEqual(names(), descending);
  const picker = () => within(screen.getByLabelText('Stock item columns'));
  fireEvent.click(picker().getByLabelText('Tally stock'));
  assert.equal(screen.queryByLabelText(/^Tally stock\. Sort/), null);
  view.unmount();

  render(<App />);
  await screen.findByLabelText(/^Available, sorted descending/);
  assert.deepEqual(names(), descending);
  assert.equal(picker().getByLabelText<HTMLInputElement>('Tally stock').checked, false);
  fireEvent.click(picker().getByLabelText('Available'));
  assert.deepEqual(names(), original);
  const mobile = screen.getByLabelText<HTMLSelectElement>('Sort stock items');
  assert.equal(mobile.options.length, 2);
  fireEvent.change(mobile, { target: { value: '1' } });
  assert.deepEqual(names(), [...original].reverse());
  fireEvent.click(picker().getByText('Reset'));
  assert.equal(mobile.options.length, 6);
  assert.deepEqual(names(), original);
  assert.equal(screen.getByRole('table').dataset.hidden, '');
});

test('the filter toolbar keeps Columns and mobile sorting available even without matches', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => response(initialState('demo', 'unused')));
  render(<App />);
  const search = await screen.findByLabelText('Search stock items and listings');
  const filters = within(search.closest<HTMLElement>('.filters')!);
  const picker = filters.getByRole('button', { name: 'Choose columns' });
  assert.equal(picker.textContent, 'Columns');
  assert.ok(filters.getByLabelText('Sort stock items'));
  assert.ok(filters.getByRole('button', { name: 'Collapse all' }));
  assert.equal(screen.queryByRole('table')?.contains(picker), false);
  fireEvent.change(search, { target: { value: 'absent-stock' } });
  assert.ok(screen.getByText('No matching items'));
  assert.equal(filters.getByRole('button', { name: 'Choose columns' }), picker);
});

test('hiding item Actions persists without hiding the picker or listing menus', async (t) => {
  const state = initialState('demo', 'unused');
  t.mock.method(globalThis, 'fetch', async () => response(state));
  window.localStorage.clear();
  t.after(() => window.localStorage.clear());
  const first = render(<App />);
  const actions = () =>
    within(screen.getByLabelText('Stock item columns')).getByLabelText<HTMLInputElement>('Actions');
  await screen.findByLabelText('Choose columns');
  assert.ok(actions().checked);
  const listing = 'Actions for ' + state.listings[0].sku;
  assert.ok(screen.getByLabelText(listing));
  fireEvent.click(actions());
  assert.equal(screen.getByRole('table').dataset.hidden, 'actions');
  assert.ok(screen.getByLabelText(listing));
  first.unmount();

  render(<App />);
  await screen.findByLabelText('Choose columns');
  assert.equal(actions().checked, false);
  assert.equal(screen.getByRole('table').dataset.hidden, 'actions');
  assert.ok(screen.getByLabelText(listing));
  fireEvent.click(within(screen.getByLabelText('Stock item columns')).getByText('Reset'));
  assert.ok(actions().checked);
  assert.equal(screen.getByRole('table').dataset.hidden, '');
});

test('Sorting applies before paging and keeps an unsaved item reachable in its new position', async (t) => {
  const state = initialState('demo', 'unused');
  const base = state.items.find((item) => item.id === 'item-a')!;
  state.items = Array.from({ length: 51 }, (_, i) => ({
    ...base,
    id: String(i),
    name: 'Item ' + String(i).padStart(2, '0'),
    physical: i,
  }));
  state.listings = [];
  state.proposals = [];
  t.mock.method(globalThis, 'fetch', async () => response(state));
  window.localStorage.clear();
  t.after(() => window.localStorage.clear());
  render(<App />);
  const field = await screen.findByLabelText<HTMLInputElement>(
    'Keep back from marketplaces for Item 00',
  );
  fireEvent.change(field, { target: { value: '3' } });
  const picker = within(screen.getByLabelText('Stock item columns'));
  assert.ok(picker.getByLabelText<HTMLInputElement>('Keep back').disabled);
  fireEvent.click(screen.getByLabelText(/^Tally stock\. Sort/));
  assert.equal(names()[0], 'Item 50');
  assert.equal(names().length, 50);
  fireEvent.click(screen.getByText('Show unsaved edits'));
  assert.deepEqual(names(), ['Item 00']);
  assert.equal(document.activeElement, field);
  assert.equal(field.value, '3');
  fireEvent.click(screen.getByLabelText(/^Tally stock, sorted/));
  assert.equal(names()[0], 'Item 00');
  assert.equal(names().length, 50);
});
