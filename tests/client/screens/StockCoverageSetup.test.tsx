import assert from 'node:assert/strict';
import test from 'node:test';
import { StockCoverageSetup } from '../../../src/client/screens/StockCoverageSetup.js';
import { fireEvent, render, response, screen } from '../../support/client-dom.js';

test('a company can set and change its billing start date independently, then review starting stock using that date', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-25T20:00:00Z') });
  const scope = { companyId: 'demo-a', accountId: 'seller' };
  const starts: string[] = [];
  const saves: unknown[] = [];
  let attempt = 0;
  let billingFrom: string | null = null;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (url === '/api/billing/coverage') {
      assert.deepEqual(body, scope);
    } else {
      assert.equal(url, '/api/billing/tracking/start');
      saves.push(body);
      if (++attempt === 1) return response({ error: 'Choose a more recent date.' }, 400);
      billingFrom = new Date(body.fromDate + 'T00:00:00+05:30').toISOString();
    }
    return response({
      setupVersion: billingFrom ?? 'initial',
      from: null,
      billingFrom,
      current: false,
      checkedThrough: null,
    });
  });
  render(<StockCoverageSetup {...scope} onStart={(from) => starts.push(from)} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Set billing start date' }));
  const dateLabel = 'Match orders from (India)';
  const date = screen.getByLabelText<HTMLInputElement>(dateLabel);
  const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save billing start date' });
  assert.equal(date.max, '2026-11-26');
  assert.equal(screen.queryByRole('checkbox'), null);
  assert.ok(save.disabled);
  fireEvent.change(date, { target: { value: '2026-11-22' } });
  fireEvent.click(save);
  await screen.findByText('Choose a more recent date.');
  assert.equal(date.value, '2026-11-22');
  assert.deepEqual(starts, []);
  fireEvent.click(save);
  await screen.findByText('Bill matching starts on 22 Nov 2026 (India).');
  fireEvent.click(screen.getByRole('button', { name: 'Change billing start date' }));
  const updated = screen.getByLabelText<HTMLInputElement>(dateLabel);
  assert.equal(updated.value, '2026-11-22');
  fireEvent.change(updated, { target: { value: '2026-11-25' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save billing start date' }));
  await screen.findByText('Bill matching starts on 25 Nov 2026 (India).');
  fireEvent.click(screen.getByRole('button', { name: 'Set starting stock' }));
  assert.equal(
    screen.getByLabelText<HTMLInputElement>('Track orders from (India)').value,
    '2026-11-25',
  );
  assert.ok(
    screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm starting stock' }).disabled,
  );
  assert.ok(screen.getByRole('checkbox', { name: /all three statements/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  assert.equal(document.activeElement, screen.getByRole('button', { name: 'Set starting stock' }));
  assert.deepEqual(
    saves,
    ['2026-11-22', '2026-11-22', '2026-11-25'].map((fromDate, index) => ({
      ...scope,
      fromDate,
      setupVersion: index < 2 ? 'initial' : starts[0],
    })),
  );
  assert.deepEqual(starts, ['2026-11-21T18:30:00.000Z', '2026-11-24T18:30:00.000Z']);
});

test('reviewing changed stock and billing setup keeps the existing date and requires confirmation of the retained sales', async (t) => {
  const from = '2026-09-01T18:30:00.000Z';
  const starts: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/billing/coverage')
      return response({
        from,
        setupVersion: 'reviewed',
        current: false,
        checkedThrough: null,
        setupReview: {
          orderCount: 2,
          changes: ['Retail · Red · Shop · Set of changed from 1 to 2.'],
          sellers: [
            {
              name: 'Retail',
              sellerId: 'seller-1',
              rule: { ledgerName: 'Sales', field: 'narration', reference: 'invoiceNumber' },
            },
          ],
          mappings: [
            { seller: 'Retail', sku: 'Red', pickup: 'Shop', item: 'Tyre', pack: 2, unit: 'ea' },
          ],
        },
      });
    assert.equal(url, '/api/billing/coverage/review');
    assert.deepEqual(JSON.parse(String(init?.body)), {
      companyId: 'company',
      accountId: 'seller',
      setupVersion: 'reviewed',
      confirmed: true,
    });
    return response({ from, setupVersion: 'saved', current: true, checkedThrough: from });
  });
  render(
    <StockCoverageSetup
      companyId="company"
      accountId="seller"
      trackedFrom={from}
      onStart={(date) => starts.push(date)}
    />,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Review changed setup' }));
  assert.ok(screen.getByText(/2 order items in the stock history/));
  assert.ok(screen.getByText('Retail · Red · Shop · Set of changed from 1 to 2.'));
  assert.ok(screen.getByText(/Retail.*Sales.*Narration.*Invoice number/));
  assert.ok(screen.getByText(/Red.*Shop.*Tyre.*2 ea/));
  assert.equal(screen.queryByLabelText('Track orders from (India)'), null);
  const keep = screen.getByRole<HTMLButtonElement>('button', {
    name: 'Keep date and recheck stock',
  });
  assert.ok(keep.disabled);
  fireEvent.click(screen.getByRole('checkbox', { name: /retained sales/ }));
  fireEvent.click(keep);
  await screen.findByRole('button', { name: 'Change tracking date' });
  assert.deepEqual(starts, [from]);
});

test('a stale starting-stock form reloads the newer company setup and requires a fresh confirmation', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-25T20:00:00Z') });
  let reads = 0;
  let saves = 0;
  const dates: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/billing/coverage') {
      reads++;
      return response({
        from: reads === 1 ? '2026-11-20T18:30:00Z' : '2026-11-22T18:30:00Z',
        setupVersion: reads === 1 ? 'previous' : 'current',
        current: true,
        checkedThrough: null,
      });
    }
    assert.equal(url, '/api/billing/coverage/start');
    assert.equal(JSON.parse(String(init?.body)).setupVersion, 'previous');
    saves++;
    return response({ error: 'The company tracking setup changed.' }, 412);
  });
  render(
    <StockCoverageSetup
      companyId="company"
      accountId="seller"
      onStart={(date) => dates.push(date)}
    />,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Review starting stock' }));
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm starting stock' }));
  await screen.findByText('Stockbridge checks orders for this company from 23 Nov 2026 (India).');
  assert.equal(saves, 1);
  assert.deepEqual(dates, ['2026-11-22T18:30:00Z']);
  fireEvent.click(screen.getByRole('button', { name: 'Review starting stock' }));
  assert.equal(
    screen.getByLabelText<HTMLInputElement>('Track orders from (India)').value,
    '2026-11-23',
  );
  assert.equal(screen.getByRole<HTMLInputElement>('checkbox').checked, false);
});
