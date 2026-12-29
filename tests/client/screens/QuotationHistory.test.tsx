import assert from 'node:assert/strict';
import test from 'node:test';
import { fireEvent, render, response, screen, waitFor, within } from '../../support/client-dom.js';
import QuotationsScreen from '../../../src/client/screens/QuotationsScreen.js';
import { ViewerContext } from '../../../src/client/viewer.js';
import { blankLine, blankQuotation, emptyProfile } from '../../../src/shared/quotation.js';

const draft = {
  id: 'second',
  number: 2,
  version: 3,
  issued: false,
  date: '2026-12-25',
  party: 'Test buyer',
};
const issued = { ...draft, id: 'first', number: 1, issued: true };
const home = {
  profile: { ...emptyProfile, name: 'Shop' },
  profileVersion: 1,
  history: [draft, issued],
};

test('quotation sorting and visible columns persist independently without changing the available actions', async (t) => {
  window.localStorage.clear();
  t.after(() => window.localStorage.clear());
  window.localStorage.setItem('stockbridge.documents.table', 'unrelated');
  const history = [
    { ...draft, id: 'ten', number: 10, party: 'West', createdBy: null, date: '2026-12-20' },
    { ...draft, party: 'East', createdBy: 'ravi', date: '2026-12-22' },
    { ...issued, party: 'North', createdBy: 'priya', date: '2026-12-21' },
  ];
  const calls = t.mock.method(globalThis, 'fetch', async () => response({ ...home, history }));
  const show = () => render(<QuotationsScreen companyId="demo-a" items={[]} />);
  const first = show();
  const order = () =>
    screen
      .getAllByRole('button', { name: /^Open Q-/ })
      .map((el) => el.getAttribute('aria-label')!.slice(-4));
  const sort = () => screen.getByLabelText<HTMLSelectElement>('Sort by');
  const picker = () => within(screen.getByLabelText('Quotation columns'));
  await screen.findByRole('table');
  assert.deepEqual(order(), ['0010', '0002', '0001']);
  fireEvent.click(screen.getByLabelText(/^Quotation, sorted descending/));
  assert.deepEqual(order(), ['0001', '0002', '0010']);
  fireEvent.click(screen.getByLabelText(/^Prepared for\. Sort/));
  assert.deepEqual(order(), ['0002', '0001', '0010']);
  fireEvent.click(screen.getByLabelText(/^Created by\. Sort/));
  assert.deepEqual(order(), ['0001', '0002', '0010']);
  assert.equal(
    screen.getByRole('columnheader', { name: 'Created by' }).getAttribute('aria-sort'),
    'ascending',
  );
  fireEvent.click(screen.getByLabelText(/^Created by, sorted ascending/));
  assert.deepEqual(order(), ['0002', '0001', '0010']);
  fireEvent.click(picker().getByLabelText('Prepared for'));
  assert.equal(screen.queryByText('West'), null);
  assert.equal(calls.mock.callCount(), 1);
  first.unmount();
  show();
  await screen.findByRole('table');
  assert.equal(screen.queryByText('West'), null);
  assert.equal(sort().selectedOptions[0].textContent, 'Created by Z–A');
  fireEvent.click(picker().getByLabelText('Created by'));
  assert.deepEqual(order(), ['0010', '0002', '0001']);
  fireEvent.change(sort(), { target: { value: 'date' } });
  assert.deepEqual(order(), ['0002', '0001', '0010']);
  fireEvent.change(sort(), { target: { value: 'status-reverse' } });
  assert.deepEqual(order(), ['0001', '0010', '0002']);
  for (const field of ['Date', 'Status']) fireEvent.click(picker().getByLabelText(field));
  assert.equal(sort().options.length, 2);
  assert.ok(screen.getByLabelText('Delete draft Q-0010'));
  fireEvent.click(picker().getByText('Reset'));
  assert.equal(sort().options.length, 10);
  assert.ok(screen.getByText('West'));
  assert.equal(window.localStorage.getItem('stockbridge.documents.table'), 'unrelated');
  assert.equal(calls.mock.callCount(), 2);
});

test('invalid saved choices cannot hide the quotation number or force sorting by a hidden field', async (t) => {
  const key = 'stockbridge.quotations.table';
  window.localStorage.setItem(
    key,
    JSON.stringify({
      column: 'date',
      direction: 'ascending',
      hidden: ['date', 'number', 'unknown'],
    }),
  );
  t.after(() => window.localStorage.clear());
  t.mock.method(globalThis, 'fetch', async () => response(home));
  render(
    <ViewerContext.Provider value>
      <QuotationsScreen companyId="demo-a" items={[]} />
    </ViewerContext.Provider>,
  );
  await screen.findByLabelText(/^Quotation, sorted descending/);
  assert.ok(screen.getByLabelText('Open Q-0002'));
  assert.equal(screen.queryByRole('columnheader', { name: 'Date' }), null);
  fireEvent.click(within(screen.getByLabelText('Quotation columns')).getByText('Reset'));
  assert.ok(screen.getByRole('columnheader', { name: 'Date' }));
  assert.equal(screen.queryByRole('button', { name: /Delete draft/ }), null);
});

test('a deleted draft ID can end a retry without blocking the next new quotation', async (t) => {
  const ids: string[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path === '/api/quotations/home') return response(home);
    assert.equal(path, '/api/quotations/new');
    const { id } = JSON.parse(String(init.body));
    ids.push(id);
    if (ids.length === 1) throw new Error('Connection lost');
    if (ids.length === 2) return response({ error: 'Quotation not found.' }, 404);
    return response({ ...draft, number: 4, id, details: blankQuotation('') });
  });
  render(<QuotationsScreen companyId="demo-a" items={[]} />);
  const click = async (name: string) =>
    fireEvent.click(await screen.findByRole('button', { name }));
  await click('New quotation');
  await click('Close');
  await click('New quotation');
  await click('Add a manual row');
  await click('Close');
  assert.equal(ids.length, 0);
  await click('New quotation');
  await click('Add a manual row');
  fireEvent.change(screen.getByLabelText('description for row 1'), { target: { value: 'Tyre' } });
  await screen.findByText('Connection lost');
  await click('Retry save');
  await screen.findByText('Quotation not found.');
  await click('Retry save');
  await screen.findByText(/Q-0004 · Draft/);
  assert.equal(ids[0], ids[1]);
  assert.notEqual(ids[1], ids[2]);
});

test('only draft rows offer deletion and confirmation sends the version the seller reviewed', async (t) => {
  const sent: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path === '/api/quotations/home') return response(home);
    assert.equal(path, '/api/quotations/delete-draft');
    sent.push(JSON.parse(String(init.body)));
    return response({ deleted: true });
  });
  render(<QuotationsScreen companyId="demo-a" items={[]} />);
  const remove = await screen.findByRole('button', { name: 'Delete draft Q-0002' });
  assert.equal(screen.getAllByRole('button', { name: /Delete draft/ }).length, 1);
  fireEvent.click(remove);
  const dialog = within(screen.getByRole('dialog', { name: 'Delete draft Q-0002?' }));
  assert.ok(dialog.getByText('Test buyer'));
  assert.ok(dialog.getByText(/permanently deletes.*number will stay reserved/));
  fireEvent.click(dialog.getByRole('button', { name: 'Keep draft' }));
  assert.equal(screen.queryByRole('dialog'), null);
  assert.deepEqual(sent, []);
  fireEvent.click(remove);
  fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }));
  await waitFor(() => assert.equal(screen.queryAllByRole('dialog').length, 0));
  assert.deepEqual(sent, [{ companyId: 'demo-a', id: 'second', version: 3 }]);
  assert.equal(screen.queryByText('Q-0002'), null);
  assert.ok(screen.getByRole('button', { name: 'Open Q-0001' }));
});

test('a draft issued in another tab stays visible after a rejected deletion', async (t) => {
  let changed = false;
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path === '/api/quotations/home')
      return response({ ...home, history: [{ ...draft, issued: changed }] });
    assert.equal(path, '/api/quotations/delete-draft');
    changed = true;
    return response({ error: 'This quotation changed.' }, 409);
  });
  render(<QuotationsScreen companyId="demo-a" items={[]} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Delete draft Q-0002' }));
  fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }));
  assert.match((await screen.findByRole('alert')).textContent!, /quotation changed/);
  assert.ok(screen.getByText('Issued'));
  assert.ok(screen.getByRole('button', { name: 'Open Q-0002' }));
  assert.equal(screen.queryByRole('button', { name: /Delete draft/ }), null);
});

test('viewers can see pending amounts and the same subtotal but cannot delete drafts', async (t) => {
  const pending = { ...blankLine('Shipping'), pricePending: true };
  let lines = [{ ...blankLine('Tyres'), quantity: '4', price: '5000' }, pending];
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path === '/api/quotations/home') return response(home);
    assert.equal(path, '/api/quotations/open');
    return response({ ...draft, details: { ...blankQuotation(''), lines } });
  });
  render(
    <ViewerContext.Provider value>
      <QuotationsScreen companyId="demo-a" items={[]} />
    </ViewerContext.Provider>,
  );
  const open = await screen.findByRole('button', { name: 'Open Q-0002' });
  assert.equal(screen.getAllByText('Not recorded').length, 2);
  assert.equal(screen.queryByRole('button', { name: /Delete draft/ }), null);
  fireEvent.click(open);
  assert.match((await screen.findByText(/Subtotal excluding shipping/)).textContent!, /20,000/);
  assert.ok(screen.getByText('To be confirmed'));
  assert.equal(screen.queryByText(/Grand total/), null);
  fireEvent.click(screen.getByRole('button', { name: 'Quotation history' }));
  lines = [pending];
  fireEvent.click(await screen.findByRole('button', { name: 'Open Q-0002' }));
  await screen.findByText('To be confirmed');
  assert.equal(screen.queryByText(/Subtotal|Grand total|₹0\.00/), null);
});
