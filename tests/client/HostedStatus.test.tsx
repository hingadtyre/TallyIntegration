import assert from 'node:assert/strict';
import test from 'node:test';
import { fireEvent, render, response, screen, within } from '../support/client-dom.js';
import { App } from '../../src/client/App.js';
import { initialState } from '../../src/server/seed.js';

function hostedStock() {
  const state = initialState('live', 'unused');
  state.hosted = true;
  state.viewer = true;
  state.companies.push({
    id: 'tally:A',
    name: 'Alpha',
    source: 'tally',
    automation: false,
    lastSuccess: '2026-12-19T07:00:00.000Z',
    stockIssue: 'not-checked',
  });
  state.items.push({
    ...initialState('demo', 'unused').items[0],
    companyId: 'tally:A',
    observedAt: state.companies[0].lastSuccess,
  });
  return state;
}

test('after restart the previous Tally read stays visible without a successful check indicator', async (t) => {
  const state = hostedStock();
  t.mock.method(globalThis, 'fetch', async () => response(state));
  render(<App />);
  const checks = await screen.findByRole('group', { name: 'Inventory check times' });
  const stock = within(checks).getAllByRole('definition')[0];
  assert.equal(stock.querySelector('time')?.dateTime, state.companies[0].lastSuccess);
  assert.match(stock.textContent!, /Fresh check needed.*Using saved stock/);
  assert.equal(stock.querySelector('.is-ok')?.textContent, undefined);
});

test('the header avoids reporting Tally connected when the connector missed the stock read', async (t) => {
  const state = hostedStock();
  state.connection.tally = 'online';
  state.connectorStatus = 'online';
  state.connectorUnavailable = true;
  state.companies[0].stockIssue = 'read-failed';
  state.companies[0].missedByConnector = true;
  t.mock.method(globalThis, 'fetch', async () => response(state));
  render(<App />);
  const checks = await screen.findByRole('group', { name: 'Inventory check times' });
  assert.ok(within(checks).getByText(/Connector unavailable at last check.*Using saved stock/));
  assert.ok(screen.getByText('Tally stock check missed'));
  assert.doesNotMatch(checks.textContent!, /offline/i);
  assert.equal(screen.queryByText('Tally connected')?.textContent, undefined);
});

test('a PC going offline before the next stock check overrides the previous green status', async (t) => {
  const state = hostedStock();
  state.connectorStatus = 'offline';
  state.connection.tally = 'online';
  delete state.companies[0].stockIssue;
  const status = {
    active: { label: 'Shop PC', companies: state.companies },
    online: false,
    lastSeen: Date.now() - 30_000,
  };
  t.mock.method(globalThis, 'fetch', async (url: string) =>
    response(url === '/api/hosted' ? status : state),
  );
  render(<App />);
  const checks = await screen.findByRole('group', { name: 'Inventory check times' });
  assert.ok(within(checks).getByText(/Connector offline.*Using saved stock/));
  assert.ok(screen.getByText('Tally connector offline'));
  fireEvent.click(screen.getByRole('button', { name: 'Connections' }));
  await screen.findByRole('heading', { name: 'Reconnect on Shop PC' });
  const card = screen.getByRole('heading', { name: 'Tally' }).closest('section')!;
  assert.ok(within(card).getByText('Connector offline'));
  assert.equal(card.querySelector('.badge-green')?.textContent, undefined);
});

for (const scenario of ['unloaded', 'no stock', 'never read'] as const) {
  test(`the offline indicator does not claim saved stock for a company with ${scenario} status`, async (t) => {
    const state = hostedStock();
    state.connectorStatus = 'offline';
    const company = state.companies[0];
    if (scenario === 'unloaded') company.stockIssue = 'unloaded';
    if (scenario === 'no stock') state.items[0].physical = null;
    if (scenario === 'never read') {
      company.lastSuccess = null;
      state.items = [];
    }
    t.mock.method(globalThis, 'fetch', async () => response(state));
    render(<App />);
    const checks = await screen.findByRole('group', { name: 'Inventory check times' });
    const stock = within(checks).getAllByRole('definition')[0];
    assert.doesNotMatch(stock.textContent!, /Using saved stock/);
    assert.match(
      stock.textContent!,
      scenario === 'unloaded' ? /Company unloaded/ : /Connector offline/,
    );
  });
}
