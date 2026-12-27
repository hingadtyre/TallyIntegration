import assert from 'node:assert/strict';
import test from 'node:test';
// The test runs both tiers in one process. Initialize the Node PDF engine before jsdom.
import '../../../src/server/quotation-pdf.js';
import {
  act,
  render,
  screen,
  fireEvent,
  pendingResponse,
  response,
} from '../../support/client-dom.js';
import { serverFixture } from '../../support/server-fixture.js';
import QuotationEditor from '../../../src/client/screens/QuotationEditor.js';
import QuotationsScreen from '../../../src/client/screens/QuotationsScreen.js';
import { ViewerContext } from '../../../src/client/viewer.js';
import { App } from '../../../src/client/App.js';
import {
  emptyProfile,
  blankQuotation,
  blankLine,
  type Quotation,
} from '../../../src/shared/quotation.js';

test('unsaved business details guard navigation, company changes and browser reloads until saved', async (t) => {
  const f = serverFixture(t);
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path === '/api/state') return response(f.service.snapshot());
    assert.ok(path.startsWith('/api/quotations/'));
    return response(
      await f.store.quotations.command(path.split('/').at(-1)!, JSON.parse(String(init.body))),
    );
  });
  const confirm = t.mock.method(window, 'confirm', () => false);
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Quotations' }));
  const name = await screen.findByLabelText<HTMLInputElement>('Printed business name');
  fireEvent.change(name, { target: { value: 'Shop name' } });
  const reload = () => window.dispatchEvent(new window.Event('beforeunload', { cancelable: true }));
  assert.equal(reload(), false);
  const company = screen.getByLabelText<HTMLSelectElement>('Tally company');
  fireEvent.change(company, { target: { value: 'demo-b' } });
  fireEvent.click(screen.getByRole('button', { name: 'Activity' }));
  assert.equal(confirm.mock.callCount(), 2);
  assert.equal(company.value, 'demo-a');
  assert.equal(name.value, 'Shop name');
  fireEvent.click(screen.getByRole('button', { name: 'Save business details' }));
  await screen.findByRole('heading', { name: 'Shop name' });
  assert.equal(reload(), true);
  fireEvent.click(screen.getByRole('button', { name: 'Activity' }));
  assert.ok(await screen.findByRole('heading', { name: 'Activity' }));
  assert.equal(confirm.mock.callCount(), 2);
});

test('a viewer sees combined totals or individual option prices when opening saved drafts', async (t) => {
  const history = [1, 2].map((number) => ({
    number,
    version: 0,
    id: String(number),
    date: '2026-12-15',
    party: 'Shop',
    issued: false,
  }));
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    if (path === '/api/quotations/home')
      return response({ profile: emptyProfile, profileVersion: 1, history });
    assert.equal(path, '/api/quotations/open');
    const summary = history.find((q) => q.id === JSON.parse(String(init.body)).id)!;
    return response({
      ...summary,
      version: 1,
      details: {
        ...blankQuotation(''),
        alternatives: summary.number === 2,
        lines: [{ description: 'Tyre', quantity: '4', unit: 'nos', price: '5000' }],
      },
    });
  });
  render(
    <ViewerContext.Provider value>
      <QuotationsScreen companyId="demo-a" items={[]} />
    </ViewerContext.Provider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Open Q-0001' }));
  assert.match((await screen.findByText(/Grand total/)).textContent!, /20,000/);
  fireEvent.click(screen.getByRole('button', { name: 'Quotation history' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Open Q-0002' }));
  await screen.findByText('Option price');
  assert.ok(screen.getByText(/20,000/));
  assert.equal(screen.queryByText(/Grand total/), null);
});

test('a Viewer needs the owner to set up business details first', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    response({ profile: emptyProfile, profileVersion: 0, history: [] }),
  );
  render(
    <ViewerContext.Provider value>
      <QuotationsScreen companyId="demo-a" items={[]} />
    </ViewerContext.Provider>,
  );
  await screen.findByText(/Ask the owner to save business details/);
  assert.ok(screen.getByRole<HTMLButtonElement>('button', { name: 'New quotation' }).disabled);
  assert.equal(screen.queryByRole('button', { name: 'Edit business details' }), null);
});

test('a Viewer can reopen, issue and duplicate their draft and see the original login in history', async (t) => {
  const f = serverFixture(t);
  const companyId = 'demo-a';
  await f.store.quotations.command('profile', {
    companyId,
    version: 0,
    profile: { ...emptyProfile, name: 'Shop' },
  });
  const user = { role: 'viewer', username: 'priya' } as const;
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) =>
    response(
      await f.store.quotations.command(
        path.split('/').at(-1)!,
        JSON.parse(String(init.body)),
        user,
      ),
    ),
  );
  render(
    <ViewerContext.Provider value>
      <QuotationsScreen companyId={companyId} items={[]} />
    </ViewerContext.Provider>,
  );
  await click('New quotation');
  await click('Add a manual row');
  fireEvent.change(screen.getByLabelText('description for row 1'), {
    target: { value: 'Alignment' },
  });
  fireEvent.change(screen.getByLabelText('price for row 1'), { target: { value: '250' } });
  await click('Save and close');
  assert.ok(await screen.findByRole('columnheader', { name: 'Created by' }));
  assert.ok(screen.getByText('priya'));
  assert.equal(screen.queryByRole('button', { name: /Delete draft|Edit business details/ }), null);
  await click('Open Q-0001');
  await click('Preview PDF');
  await click('Issue quotation');
  await click('Duplicate as draft');
  await screen.findByText(/Q-0002 · Draft/);
  await click('Save and close');
  assert.equal(screen.getAllByText('priya').length, 2);
});

async function click(name: string) {
  const button = await screen.findByRole('button', { name }, { timeout: 5000 });
  await act(async () => {
    fireEvent.click(button);
  });
}

test('seller can quote offline items, edit descriptions, add services, switch layout and retrieve the issued file', async (t) => {
  const f = serverFixture(t);
  const items = f.store.read().items.filter((item) => item.companyId === 'demo-a');
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    assert.ok(path.startsWith('/api/quotations/'));
    const action = path.split('/').at(-1)!;
    calls.push(action);
    return response(await f.store.quotations.command(action, JSON.parse(String(init.body))));
  });
  render(<QuotationsScreen companyId="demo-a" items={items} />);
  await click('Save business details');
  await click('New quotation');
  const picker = await screen.findByRole('combobox', { name: 'Tally stock item' });
  const beforeSearch = [...calls];
  fireEvent.change(picker, { target: { value: items[0].externalId } });
  fireEvent.click(await screen.findByRole('option'));
  assert.deepEqual(calls, beforeSearch);
  await click('Next: enter prices');
  const change = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  change('description for row 1', 'Touring tyre');
  change('quantity for row 1', '4');
  change('price for row 1', '5000');
  await click('Add row');
  change('description for row 2', 'Alignment');
  change('price for row 2', '250');
  assert.match(screen.getByText(/Grand total/).textContent!, /20,250/);
  fireEvent.click(screen.getByLabelText('Show as alternatives'));
  assert.equal(screen.queryByText(/Grand total/), null);
  await click('Preview PDF');
  await click('Back to edit');
  assert.equal(
    (screen.getByLabelText('description for row 2') as HTMLInputElement).value,
    'Alignment',
  );
  await click('Preview PDF');
  await click('Issue quotation');
  assert.equal(
    (await screen.findByRole('link', { name: 'Save PDF' })).getAttribute('download'),
    'Q-0001.pdf',
  );
  await click('Quotation history');
  await click('Open Q-0001');
  assert.ok(await screen.findByRole('link', { name: 'Save PDF' }));
  assert.equal(f.store.read().items[0].name, items[0].name);
  assert.equal(f.store.read().proposals.length, 0);
});

test('pending Tally and manual prices survive draft reopening and preview without counting as free', async (t) => {
  const f = serverFixture(t);
  const items = f.store.read().items.filter((item) => item.companyId === 'demo-a');
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    assert.ok(path.startsWith('/api/quotations/'));
    return response(
      await f.store.quotations.command(path.split('/').at(-1)!, JSON.parse(String(init.body))),
    );
  });
  render(<QuotationsScreen companyId="demo-a" items={items} />);
  const pending = (row: number) =>
    screen.getByRole<HTMLInputElement>('checkbox', {
      name: `Price to be confirmed for row ${row}`,
    });
  const price = (row: number) => screen.getByLabelText<HTMLInputElement>(`price for row ${row}`);
  const change = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  await click('Save business details');
  await click('New quotation');
  const picker = await screen.findByRole('combobox', { name: 'Tally stock item' });
  fireEvent.change(picker, { target: { value: items[0].externalId } });
  fireEvent.click(await screen.findByRole('option'));
  await click('Next: enter prices');
  change('quantity for row 1', '2');
  change('price for row 1', '5000');
  await click('Add row');
  change('description for row 2', 'Shipping');
  assert.ok(screen.getByText('Grand total –'));
  change('price for row 2', '350');
  assert.ok(screen.getByText('Grand total ₹10,350.00'));
  fireEvent.click(pending(2));
  assert.equal(price(2).disabled, true);
  assert.equal(price(2).value, '');
  assert.ok(screen.getByText('To be confirmed'));
  assert.ok(screen.getByText('Subtotal excluding shipping ₹10,000.00'));
  fireEvent.click(screen.getByLabelText('Show as alternatives'));
  assert.equal(screen.queryByText(/Subtotal|Grand total/), null);
  assert.ok(screen.getByText('Option price'));
  assert.equal(pending(2).checked, true);
  fireEvent.click(screen.getByLabelText('Show as alternatives'));
  await click('Save and close');
  await click('Open Q-0001');
  await screen.findByText('Subtotal excluding shipping ₹10,000.00');
  assert.equal(pending(2).checked, true);
  assert.equal(price(2).value, '');
  fireEvent.click(pending(1));
  assert.equal(screen.getAllByText('To be confirmed').length, 2);
  assert.equal(screen.queryByText(/Subtotal|Grand total/), null);
  await click('Preview PDF');
  await click('Back to edit');
  assert.equal(screen.getAllByText('To be confirmed').length, 2);
  fireEvent.click(pending(1));
  assert.equal(price(1).disabled, false);
  assert.equal(price(1).value, '');
  assert.ok(screen.getByText('Subtotal excluding shipping –'));
  change('price for row 1', '4500');
  fireEvent.click(pending(2));
  change('price for row 2', '0');
  assert.ok(screen.getByText('₹0.00'));
  assert.ok(screen.getByText('Grand total ₹9,000.00'));
  await click('Save and close');
  await click('Open Q-0001');
  await screen.findByText('Grand total ₹9,000.00');
  assert.equal(pending(1).checked, false);
  assert.equal(pending(2).checked, false);
  assert.equal(price(2).value, '0');
});

test('preview flushes a new numeric price after a pending-price autosave still in flight', async (t) => {
  const quote: Quotation = {
    id: 'draft',
    version: 0,
    number: 1,
    issued: false,
    date: '2026-12-01',
    party: '',
    details: { ...blankQuotation(''), lines: [{ ...blankLine('Shipping'), price: '350' }] },
  };
  const first = pendingResponse();
  const writes: Pick<Quotation, 'details' | 'version'>[] = [];
  const previews: Quotation[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    assert.equal(path, '/api/quotations/save');
    writes.push(JSON.parse(String(init.body)));
    return writes.length === 1 ? first.promise : response({ version: 2 });
  });
  render(
    <QuotationEditor
      companyId="demo-a"
      quote={quote}
      items={[]}
      onDirty={() => {}}
      onClose={async () => {}}
      onPreview={async (value) => {
        previews.push(value);
      }}
    />,
  );
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const toggle = screen.getByRole('checkbox', { name: 'Price to be confirmed for row 1' });
  fireEvent.click(toggle);
  act(() => t.mock.timers.tick(350));
  assert.deepEqual(writes[0].details.lines[0], { ...blankLine('Shipping'), pricePending: true });
  fireEvent.click(toggle);
  fireEvent.change(screen.getByLabelText('price for row 1'), { target: { value: '200' } });
  fireEvent.click(screen.getByRole('button', { name: 'Preview PDF' }));
  assert.equal(previews.length, 0);
  assert.equal(writes.length, 1);
  await act(async () => first.resolve(response({ version: 1 })));
  assert.deepEqual(
    writes.map((save) => save.version),
    [0, 1],
  );
  assert.deepEqual(writes[1].details.lines[0], { ...blankLine('Shipping'), price: '200' });
  assert.equal(previews.length, 1);
  assert.equal(previews[0].version, 2);
  assert.equal(previews[0].details.lines[0].price, '200');
  assert.equal(previews[0].details.lines[0].pricePending, undefined);
});
