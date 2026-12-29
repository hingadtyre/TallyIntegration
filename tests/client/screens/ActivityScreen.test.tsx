import assert from 'node:assert/strict';
import test from 'node:test';
import { render, screen, fireEvent, within } from '../../support/client-dom.js';
import { ActivityScreen } from '../../../src/client/screens/ActivityScreen.js';
import { initialState } from '../../../src/server/seed.js';

function historyFixture() {
  const state = initialState('demo', 'unused');
  state.activity = Array.from({ length: 103 }, (_, index) => ({
    id: String(index),
    at: new Date(2026, 11, index < 60 ? 19 : 18, 10).toISOString(),
    level: index % 2 === 0 ? 'warning' : 'info',
    operation: 'refresh',
    companyId: 'demo-a',
    message: `Observation ${index}`,
  }));
  return state;
}

test('Business activity pages 50 events in server order and counts the whole matching day', () => {
  const state = historyFixture();
  const view = (active = true) => (
    <ActivityScreen state={state} companyId="demo-a" active={active} />
  );
  const { container, rerender } = render(view());
  function checkPage(start: number, end: number) {
    const rows = container.querySelectorAll('.log-entry');
    assert.equal(rows.length, end - start);
    assert.deepEqual(
      Array.from(rows, (row) => row.querySelector('.outcome')?.textContent),
      state.activity.slice(start, end).map((event) => event.message),
    );
  }
  checkPage(0, 50);
  const controls = within(screen.getByRole('navigation', { name: 'Activity pages' }));
  assert.ok(controls.getByText('Events 1–50 of 103'));
  assert.ok(screen.getByText('60 events'));
  assert.equal(screen.queryByText('18 Dec 2026'), null);
  fireEvent.click(controls.getByRole('button', { name: 'Next' }));
  checkPage(50, 100);
  assert.ok(screen.getByText('60 events'));
  assert.ok(screen.getByText('43 events'));
  rerender(view(false));
  rerender(view());
  checkPage(50, 100);
  const lower = within(screen.getByRole('navigation', { name: 'Activity pages below events' }));
  fireEvent.click(lower.getByRole('button', { name: 'Next' }));
  checkPage(100, 103);
  assert.ok(screen.getByText('43 events'));
  assert.equal(screen.queryByText('19 Dec 2026'), null);
  assert.equal(document.activeElement?.getAttribute('aria-label'), 'Activity pages');
  const top = within(screen.getByRole('navigation', { name: 'Activity pages' }));
  assert.ok(top.getByRole('button', { name: 'Next' }).hasAttribute('disabled'));
  fireEvent.click(top.getByRole('button', { name: 'Previous' }));
  checkPage(50, 100);
});

test('search and level filters apply to the entire history and reset the current page', () => {
  const state = historyFixture();
  state.activity[102].operation = 'marketplace-refresh';
  state.activity[102].message = 'South: 14 listings refreshed from Flipkart.';
  render(<ActivityScreen state={state} companyId="demo-a" active />);
  const controls = within(screen.getByRole('navigation', { name: 'Activity pages' }));
  fireEvent.click(controls.getByRole('button', { name: 'Next' }));
  fireEvent.change(screen.getByLabelText('Activity level'), { target: { value: 'warning' } });
  assert.ok(controls.getByText('Events 1–50 of 52'));
  assert.ok(screen.getByText('30 events'));
  assert.ok(screen.getByText('22 events'));
  fireEvent.change(screen.getByLabelText('Search activity'), {
    target: { value: '14 listings from South' },
  });
  assert.ok(screen.getByText('14 listings from South'));
  assert.equal(screen.queryByRole('navigation', { name: 'Activity pages' }), null);
  assert.ok(screen.getByText('1 event'));
  fireEvent.change(screen.getByLabelText('Search activity'), {
    target: { value: 'refreshed from Flipkart' },
  });
  assert.ok(screen.getByText('14 listings from South'));
});

test('Activity keeps a valid page during updates, clamps a shortened history and resets by company', () => {
  const state = historyFixture();
  const view = (companyId = 'demo-a') => (
    <ActivityScreen state={state} companyId={companyId} active />
  );
  const { rerender } = render(view());
  const pages = within(screen.getByRole('navigation', { name: 'Activity pages' }));
  fireEvent.change(pages.getByLabelText('Activity page'), { target: { value: '3' } });
  assert.ok(pages.getByText('Events 101–103 of 103'));
  state.activity = [{ ...state.activity[0], id: 'new', message: 'New check' }, ...state.activity];
  rerender(view());
  assert.ok(pages.getByText('Events 101–104 of 104'));
  assert.ok(screen.getByText('Observation 99'));
  state.activity = state.activity.slice(0, 51);
  rerender(view());
  assert.ok(pages.getByText('Events 51–51 of 51'));
  assert.ok(screen.getByText('51 events'));
  state.activity = state.activity.map((event) => ({ ...event, companyId: 'demo-b' }));
  rerender(view('demo-b'));
  assert.ok(pages.getByText('Events 1–50 of 51'));
  assert.ok(screen.getByText('New check'));
});

test('activity includes global and current-company events and combines search with level filters', () => {
  const state = initialState('demo', 'unused');
  state.activity = [
    {
      id: 'global',
      at: '2026-11-08T00:00:00.000Z',
      level: 'info',
      operation: 'settings',
      message: 'Polling settings saved.',
    },
    {
      id: 'local',
      at: '2026-11-08T00:00:01.000Z',
      level: 'warning',
      operation: 'refresh',
      message: 'Stock observation is stale.',
      companyId: 'demo-a',
    },
    {
      id: 'other',
      at: '2026-11-08T00:00:02.000Z',
      level: 'error',
      operation: 'refresh',
      message: 'Other company cannot connect.',
      companyId: 'demo-b',
    },
  ];
  const { rerender, container } = render(
    <ActivityScreen state={state} companyId="demo-a" active />,
  );
  assert.ok(screen.getByText('Polling settings saved.'));
  assert.ok(screen.getByText('Stock observation is stale.'));
  assert.equal(screen.queryByText('Other company cannot connect.'), null);

  fireEvent.change(screen.getByLabelText('Search activity'), { target: { value: 'REFRESH' } });
  assert.equal(screen.queryByText('Polling settings saved.'), null);
  assert.ok(screen.getByText('Stock observation is stale.'));
  fireEvent.change(screen.getByLabelText('Activity level'), { target: { value: 'error' } });
  assert.ok(screen.getByRole('heading', { name: 'No matching activity' }));
  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
  assert.ok(screen.getByText('Polling settings saved.'));
  fireEvent.change(screen.getByLabelText('Activity level'), { target: { value: 'warning' } });
  assert.ok(screen.getByText('Stock observation is stale.'));
  rerender(<ActivityScreen state={state} companyId="demo-a" active={false} />);
  assert.equal(container.childElementCount, 0);
  rerender(<ActivityScreen state={state} companyId="demo-a" active />);
  assert.ok(screen.getByText('Stock observation is stale.'));
  assert.equal(screen.queryByText('Polling settings saved.'), null);
});

test('diagnostics load only on the active diagnostic view and display the returned log', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    assert.equal(String(input), '/api/logs?tail=1');
    return new Response('Refresh completed: request-123');
  });
  const state = initialState('demo', 'unused');
  const { rerender } = render(<ActivityScreen state={state} companyId="demo-a" active={false} />);
  assert.equal(fetch.mock.callCount(), 0);

  rerender(<ActivityScreen state={state} companyId="demo-a" active />);
  fireEvent.click(screen.getByRole('button', { name: 'Diagnostics' }));
  await screen.findByText('Refresh completed: request-123');
  assert.equal(fetch.mock.callCount(), 1);
  rerender(<ActivityScreen state={state} companyId="demo-a" active={false} />);
  assert.equal(screen.queryByLabelText('Application diagnostic log'), null);
  rerender(<ActivityScreen state={state} companyId="demo-a" active />);
  assert.equal(fetch.mock.callCount(), 2);
  await screen.findByText('Refresh completed: request-123');
  assert.match(
    screen.getByLabelText('Application diagnostic log').textContent ?? '',
    /request-123/,
  );
  assert.equal(
    screen.getByRole('link', { name: 'Export diagnostics' }).getAttribute('href'),
    '/api/logs',
  );
});

test('a diagnostic failure is visible and switching back to business activity remains available', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('Unavailable', { status: 503 }));
  render(<ActivityScreen state={initialState('demo', 'unused')} companyId="demo-a" active />);
  fireEvent.click(screen.getByRole('button', { name: 'Diagnostics' }));
  assert.match(
    (await screen.findByRole('alert')).textContent ?? '',
    /Diagnostics could not be read \(503\)/,
  );

  fireEvent.click(screen.getByRole('button', { name: 'Business activity' }));
  assert.ok(screen.getByLabelText('Search activity'));
  assert.equal(screen.queryByRole('alert'), null);
});

test('Activity groups filtered events by local day and identifies levels without a separate column', () => {
  const state = initialState('demo', 'unused');
  state.activity = [
    {
      id: 'a',
      at: new Date(2026, 11, 19, 10, 1).toISOString(),
      level: 'info',
      operation: 'marketplace-refresh',
      message: 'Sample Retail: 217 listings refreshed from Flipkart.',
    },
    {
      id: 'b',
      at: new Date(2026, 11, 19, 0, 1).toISOString(),
      level: 'warning',
      operation: 'inventory-sync-blocked',
      message:
        '185/65R15: automatic stock update waiting. The mapped listing changed. Review the current value.',
    },
    {
      id: 'c',
      at: new Date(2026, 11, 18, 23, 59).toISOString(),
      level: 'error',
      operation: 'test.unknown-operation',
      message: 'Original reason kept.',
    },
  ];
  const { container } = render(<ActivityScreen state={state} companyId="demo-a" active />);
  const dates = screen.getAllByRole('heading', { level: 2 });
  assert.deepEqual(
    dates.map((e) => e.textContent),
    ['19 Dec 2026', '18 Dec 2026'],
  );
  assert.ok(screen.getByText('2 events'));
  assert.ok(screen.getByText('1 event'));
  assert.deepEqual(
    Array.from(container.querySelectorAll('time'), (e) => e.dateTime),
    state.activity.map((e) => e.at),
  );
  for (const label of ['Information', 'Warning', 'Error']) {
    const icon = screen.getByRole('img', { name: label });
    assert.ok(icon.closest('summary'));
    assert.equal(icon.title, label);
  }
  assert.ok(screen.getByText('Test unknown operation'));
  assert.ok(screen.getByText('Original reason kept.'));
  assert.ok(screen.getByText('217 listings from Sample Retail'));
  assert.ok(screen.getByText('185/65R15'));
  fireEvent.change(screen.getByLabelText('Activity level'), { target: { value: 'warning' } });
  assert.equal(screen.queryByText('18 Dec 2026'), null);
  assert.equal(screen.queryByText('2 events'), null);
  assert.ok(screen.getByText('1 event'));
  assert.ok(screen.getByText('Stock update waiting'));
});

test('stock confirmation keeps the full historical destination searchable and expandable', () => {
  const state = initialState('demo', 'unused');
  const message =
    'Flipkart - Sample Retail - 215/60R16_1_1 - LOC98765432101234542: confirmed current stock 15; no write needed.';
  state.activity = [
    {
      id: 'confirmation',
      at: '2026-12-19T12:34:00Z',
      operation: 'inventory-confirmed',
      message,
      level: 'info',
    },
  ];
  render(<ActivityScreen state={state} companyId="demo-a" active />);
  const search = screen.getByLabelText('Search activity');
  for (const value of [
    'stock confirmed',
    'inventory-confirmed',
    '987654321012345',
    'no write needed',
    'No update needed',
  ]) {
    fireEvent.change(search, { target: { value } });
    assert.ok(screen.getByText('Stock confirmed'));
  }
  const summary = screen.getByText('215/60R16_1_1').closest('summary')!;
  assert.match(summary.textContent!, /15 in stock · No update needed/);
  assert.match(summary.textContent!, /Sample Retail · LOC…42/);
  const details = summary.closest('details')!;
  assert.equal(details.open, false);
  fireEvent.click(summary);
  assert.equal(details.open, true);
  assert.ok(screen.getByText(message));
  fireEvent.click(summary);
  assert.equal(details.open, false);
});

test('an unfamiliar destination or partial Tally read keeps its original wording', () => {
  const state = initialState('demo', 'unused');
  const ambiguous =
    'Flipkart - Seller - West - SKU - Pickup: confirmed current stock 12; no write needed.';
  const partial = 'Refreshed stock for 1 company. Stock read failed for Sample.';
  state.activity = [
    {
      id: 'a',
      at: '2026-12-19T12:35:00Z',
      operation: 'inventory-confirmed',
      message: ambiguous,
      level: 'info',
    },
    {
      id: 'b',
      at: '2026-12-19T12:34:00Z',
      operation: 'tally-refresh',
      message: partial,
      level: 'warning',
    },
  ];
  render(<ActivityScreen state={state} companyId="demo-a" active />);
  assert.ok(screen.getByText(ambiguous).closest('summary'));
  assert.ok(screen.getByText(partial).closest('summary'));
  assert.equal(screen.queryByText('Tally check failed'), null);
});
