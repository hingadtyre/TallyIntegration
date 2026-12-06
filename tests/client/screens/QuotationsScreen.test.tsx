import assert from 'node:assert/strict';
import test from 'node:test';
// The test runs both tiers in one process. Initialize the Node PDF engine before jsdom.
import '../../../src/server/quotation-pdf.js';
import { render, screen, fireEvent, response } from '../../support/client-dom.js';
import { serverFixture } from '../../support/server-fixture.js';
import QuotationsScreen from '../../../src/client/screens/QuotationsScreen.js';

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
  const click = async (name: string) =>
    fireEvent.click(await screen.findByRole('button', { name }, { timeout: 5000 }));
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
