import assert from 'node:assert/strict';
import test from 'node:test';
import { render, screen, response, within } from '../../support/client-dom.js';
import { HostedConnections } from '../../../src/client/screens/HostedConnections.js';
import { initialState } from '../../../src/server/seed.js';

test('reconnection after a missed check offers discovery without blaming the Tally port', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    response({
      active: { label: 'Shop PC', companies: [{ name: 'Sample Tyres' }] },
      online: true,
      lastSeen: Date.now(),
      needsUpdate: false,
    }),
  );
  render(
    <HostedConnections state={{ ...initialState('live', 'unused'), connectorUnavailable: true }} />,
  );
  await screen.findByText('Connector online');
  assert.ok(screen.getByText(/online again.*Refresh inventory/));
  assert.equal(screen.queryByText(/HTTP port/), null);
});

test('an offline connector identifies the PC and gives recovery steps before reinstallation', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(String(url), '/api/hosted');
    return response({
      active: { label: 'Shop PC', companies: [{ name: 'Sample Tyres' }] },
      online: false,
      lastSeen: '2026-12-19T07:00:00.000Z',
      needsUpdate: false,
    });
  });
  render(<HostedConnections state={initialState('live', 'unused')} />);
  await screen.findByText('Connector offline');
  assert.ok(screen.getByText(/Last contact/));
  assert.ok(screen.getByRole('heading', { name: 'Reconnect on Shop PC' }));
  const steps = within(screen.getByRole('list')).getAllByRole('listitem');
  assert.match(steps[0].textContent!, /sign in/);
  assert.match(steps[1].textContent!, /Status\.cmd.*Restart\.cmd/);
  assert.match(steps[2].textContent!, /Sample Tyres.*Check & discover companies/);
});
