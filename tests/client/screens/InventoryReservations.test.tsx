import assert from 'node:assert/strict';
import test from 'node:test';
import { act, fireEvent, render, response, screen, within } from '../../support/client-dom.js';
import { App } from '../../../src/client/App.js';
import {
  ReservationDetails,
  ReservationCheckResult,
} from '../../../src/client/screens/InventoryReservations.js';
import { formatDateTime } from '../../../src/client/format.js';
import { initialState } from '../../../src/server/seed.js';
import type { SellerAccount, VerifiedItemReservations } from '../../../src/shared/contracts.js';

const checkedAt = '2026-12-01T01:00:00.000Z';
const accounts = new Map<string, SellerAccount>(
  ['Main', 'Outlet'].map((name) => [
    name,
    { id: name, name, marketplace: 'flipkart', status: 'demo' },
  ]),
);
const balance: VerifiedItemReservations = {
  checkedAt,
  itemVersion: 1,
  physical: 10,
  unit: 'pcs',
  keepBackUnits: 1,
  units: 5,
  bySeller: [
    { accountId: 'Main', units: 3 },
    { accountId: 'Outlet', units: 2 },
  ],
  reservedOrders: [
    { accountId: 'Main', orderId: 'OD1', units: 2 },
    { accountId: 'Outlet', orderId: 'OD1', units: 2 },
  ],
};
const popup = () => screen.getByRole('region', { name: 'Reserved for orders' });

test('hover, keyboard and tap show the seller-specific net units and an explicit unattributed remainder', () => {
  const view = render(<ReservationDetails balance={balance} accounts={accounts} />);
  const button = screen.getByRole('button', { name: '5 reserved' });
  fireEvent.pointerEnter(button, { pointerType: 'mouse' });
  const seller = (name: string) => within(within(popup()).getByText(name).closest('li')!);
  for (const name of ['Main', 'Outlet']) {
    assert.ok(seller(name).getByRole('img', { name: 'Flipkart' }));
    assert.ok(seller(name).getByText('Flipkart'));
    assert.ok(seller(name).getByText('Order ID OD1'));
    assert.ok(seller(name).getByText('2 pcs'));
  }
  assert.ok(seller('Main').getByText('1 pcs without a saved order ID'));
  assert.equal(seller('Outlet').queryByText(/without a saved order/), null);
  fireEvent.pointerDown(document.body);
  assert.equal(screen.queryByRole('region'), null);
  act(() => button.focus());
  fireEvent.keyDown(button, { key: 'ArrowDown' });
  assert.equal(document.activeElement, popup());
  fireEvent.keyDown(popup(), { key: 'Escape' });
  assert.equal(screen.queryByRole('region'), null);
  assert.equal(document.activeElement, button);
  fireEvent.click(button);
  view.rerender(
    <ReservationDetails balance={{ ...balance, reservedOrders: undefined }} accounts={accounts} />,
  );
  assert.ok(within(popup()).getByText('Order IDs were not saved for this check.'));
  assert.equal(within(popup()).queryByText('Order ID OD1'), null);
});

test('a website reservation shows the order and shop without a missing Flipkart order warning', () => {
  const website = {
    units: 5,
    websiteOnly: true,
    shops: [{ host: 'shop.odoo.com', units: 5, checkedAt, orders: [{ order: 'SO-44', units: 5 }] }],
  };
  render(
    <ReservationDetails
      balance={{ ...balance, bySeller: [], reservedOrders: undefined, website }}
      accounts={accounts}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: '5 reserved' }));
  const details = within(popup());
  assert.ok(details.getByText('shop.odoo.com'));
  assert.ok(details.getByText('Order ID SO-44'));
  assert.ok(details.getByText('5 pcs'));
  assert.equal(details.queryByText(/Order IDs were not saved/), null);
});

test('a newer blocker is displayed separately from the previous order balance and clears on recovery', () => {
  const blockers = [{ accountId: 'Outlet', orderId: 'OD2', reason: 'Check this cancellation.' }];
  const view = render(
    <ReservationDetails balance={balance} blockers={blockers} accounts={accounts} />,
  );
  fireEvent.click(screen.getByRole('button', { name: '5 reserved (last verified)' }));
  const blocking = within(within(popup()).getByText('Order ID OD2').closest('li')!);
  assert.ok(blocking.getByText('Outlet'));
  assert.ok(blocking.getByText('Check this cancellation.'));
  assert.equal(blocking.queryByText(/pcs/), null);
  assert.ok(within(popup()).getByText('Last verified balance'));
  assert.ok(within(popup()).getByText('5 pcs reserved for orders'));
  view.rerender(<ReservationDetails balance={balance} accounts={accounts} />);
  assert.equal(within(popup()).queryByText('Order ID OD2'), null);
  assert.equal(within(popup()).queryByText('Last verified balance'), null);
  assert.ok(screen.getByRole('button', { name: '5 reserved' }));
});

test('a viewer sees a blocked first check without an invented quantity or a live order request', async (t) => {
  const state = initialState('demo', 'unused');
  const item = state.items[0];
  const account = state.accounts[0];
  state.viewer = true;
  state.companies[0].stockTrackingFrom = checkedAt;
  state.companies[0].reservationCheckOnOpen = 'never-for-viewers';
  state.inventoryReservations = {
    [item.companyId]: {
      items: {},
      issues: { [item.id]: 'Order status unknown.' },
      blockers: {
        [item.id]: [{ accountId: account.id, orderId: 'OD3', reason: 'Order status unknown.' }],
      },
      summary: { verified: 5, saved: 2, mappedIssues: 3, unmappedUnknown: 1 },
      latestWholeCheckFailed: true,
    },
  };
  const requests = t.mock.method(globalThis, 'fetch', async () => response(state));
  render(<App />);
  const trigger = await screen.findByRole('button', { name: 'Reserved unavailable' });
  fireEvent.click(trigger);
  assert.ok(within(popup()).getByText('Order ID OD3'));
  assert.ok(within(popup()).getByText(account.name));
  assert.ok(within(popup()).getByText('No verified reservation balance yet.'));
  assert.equal(within(popup()).queryByText(/0 .* reserved/), null);
  assert.deepEqual(
    requests.mock.calls.map((call) => call.arguments[0]),
    ['/api/state'],
  );
  const checks = within(screen.getByRole('group', { name: 'Inventory check times' }));
  assert.ok(checks.getByText('Flipkart · No complete company check yet.'));
  assert.ok(checks.getByText('Partial check'));
  assert.ok(
    checks.getByText(
      '5 verified · 2 using saved inputs · 3 mapped items with issues · 1 unmapped item with unknown stock',
    ),
  );
});

test('the company cutoff remains distinct from later item times and missing unmapped balances', () => {
  const summary = { verified: 2, saved: 0, mappedIssues: 0, unmappedUnknown: 3 };
  render(
    <ReservationCheckResult
      check={{ items: {}, issues: {}, summary, lastSuccessfulAt: checkedAt }}
    />,
  );
  assert.ok(screen.getByText(formatDateTime(checkedAt)));
  assert.ok(screen.getByText('2 verified · 3 unmapped items with unknown stock'));
  assert.equal(screen.queryByText(/mapped items with issues/), null);
});

test('a successful order scan stays visible when Tally only supplies a saved balance', () => {
  const attemptedAt = '2026-12-01T08:00:00.000Z';
  render(
    <ReservationCheckResult
      check={{
        items: {},
        issues: {},
        attemptedAt,
        ordersCheckedThrough: attemptedAt,
        latestWholeCheckFailed: true,
        summary: { verified: 0, saved: 7, mappedIssues: 1, unmappedUnknown: 3 },
      }}
    />,
  );
  assert.ok(screen.getByText(/Flipkart orders checked through/));
  assert.ok(screen.getByText(/7 using saved inputs/));
  assert.ok(screen.getByText(/1 mapped item with issues/));
  assert.equal(screen.queryByText(/0 verified|No complete company check yet/), null);
});

test('shop checks distinguish each Odoo host and never imply a complete check when one failed', () => {
  const shops = [
    { host: 'main.odoo.com', companyId: 'a', ordersCheckedThrough: checkedAt },
    { host: 'other.odoo.com', companyId: 'a', problem: 'Order read failed' },
  ];
  const view = render(<ReservationCheckResult shops={shops} flipkart={false} />);
  assert.ok(screen.getByText('Partial check'));
  assert.ok(screen.getByText(/main.odoo.com orders checked through/));
  assert.ok(screen.getByText(/other.odoo.com · Order check unavailable/));
  assert.equal(screen.queryByText(/Flipkart/), null);
  view.rerender(
    <ReservationCheckResult
      shops={[shops[0], { ...shops[1], lastOrdersAt: checkedAt }]}
      flipkart={false}
    />,
  );
  assert.ok(screen.getByText('Partial check'));
  const stale = screen.getByText(/other.odoo.com orders checked through/);
  assert.match(stale.textContent!, /Latest check failed/);
  assert.equal(stale.querySelector('time')?.dateTime, checkedAt);
  view.rerender(<ReservationCheckResult shops={shops.slice(0, 1)} flipkart={false} />);
  assert.ok(screen.getByText('Checked'));
  assert.equal(screen.getByText(formatDateTime(checkedAt)).getAttribute('datetime'), checkedAt);
  view.rerender(<ReservationCheckResult flipkart={false} />);
  assert.ok(screen.getByText('Not checked'));
});
