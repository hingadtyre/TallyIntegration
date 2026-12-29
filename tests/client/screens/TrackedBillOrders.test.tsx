import assert from 'node:assert/strict';
import test from 'node:test';
import { StrictMode } from 'react';
import type { TrackedOrderViews } from '../../../src/client/screens/useTrackedOrderPage.js';
import { BillingResults } from '../../../src/client/screens/BillingResults.js';
import { BillingScreen } from '../../../src/client/screens/BillingScreen.js';
import { initialState } from '../../../src/server/seed.js';
import {
  act,
  fireEvent,
  render,
  response,
  screen,
  waitFor,
  within,
  pendingResponse,
} from '../../support/client-dom.js';

const from = '2026-11-08T18:30:00.000Z';
const rule = {
  ledgerId: 'ledger',
  ledgerName: 'Marketplace sales',
  field: 'number',
  reference: 'orderId',
};
const inventory = initialState('demo', 'unused');
const scope = { companyId: inventory.companies[0].id, accountId: inventory.accounts[0].id };

function showOrders() {
  return render(
    <BillingScreen
      {...scope}
      inventory={inventory}
      onAccountChange={assert.fail}
      onConnect={assert.fail}
      onSaveMapping={async () => assert.fail()}
    />,
  );
}

test('a held replacement explains the automatic check without asking the seller to review it', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    response({
      page: 1,
      pageSize: 50,
      total: 3,
      hasSnapshot: true,
      billed: [],
      orders: [
        {
          orderId: 'OD-1',
          orderItemId: 'held',
          orderDate: from,
          sku: 'TYRE',
          status: 'review',
          reason: 'Order on hold.',
          canFindBill: false,
          replacement: true,
          marketplaceHold: true,
          marketplaceStatus: 'APPROVED',
          reserved: { quantity: 2, unit: 'tyres' },
        },
        {
          orderId: 'OD-1',
          orderItemId: 'original',
          waitingForMarketplace: true,
          orderDate: from,
          sku: 'TYRE',
          status: 'review',
          marketplaceStatus: 'DELIVERED',
          reserved: { quantity: 1, unit: 'tyres' },
          canFindBill: false,
          reason: 'Waiting for return confirmation.',
        },
        {
          orderId: 'OD-1',
          orderItemId: 'cancelled',
          waitingForMarketplace: true,
          orderDate: from,
          sku: 'TYRE',
          status: 'review',
          marketplaceStatus: 'CANCELLED',
          replacement: true,
          canFindBill: false,
          reason: 'Verify the sale, return or cancellation status for this order.',
        },
      ],
      check: {
        id: 'latest',
        from,
        to: from,
        complete: true,
        groups: [{ group: 'standard', count: 1 }],
      },
    }),
  );
  render(
    <BillingResults
      busy={false}
      tracking={{ ...scope, revision: 0, onFind: assert.fail, onRelease: assert.fail }}
    />,
  );
  assert.equal((await screen.findAllByText('Waiting for Flipkart')).length, 3);
  assert.equal(screen.queryByText(/Verify the sale/), null);
  assert.ok(screen.getByText('2 tyres reserved'));
  assert.equal(screen.getAllByText(/checks again automatically/).length, 3);
  assert.equal(screen.queryByText('Needs review'), null);
  assert.equal(screen.queryByRole('button', { name: 'Find Tally bill' }), null);
});

test('partial counts distinguish retained identities, verified statuses, reserved units and the last complete check', async (t) => {
  const verifiedAt = '2026-11-26T02:00:00Z';
  const order = {
    orderId: 'OD-4',
    orderItemId: 'item-live',
    orderDate: from,
    sku: 'PAIR',
    status: 'reserved',
    reason: 'Awaiting a bill.',
    canFindBill: false,
  };
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/workspace')) return response({ trackingFrom: from, rule, report: null });
    if (url.endsWith('/coverage')) return response({ from, current: true });
    assert.equal(url, '/api/billing/tracked-page');
    return response({
      page: 1,
      pageSize: 50,
      total: 2,
      hasSnapshot: true,
      billed: [],
      orders: [
        {
          ...order,
          marketplaceStatus: 'READY_TO_DISPATCH',
          courierReturnUnreported: true,
          statusVerifiedAt: verifiedAt,
          reserved: { quantity: 4, unit: 'tyres' },
        },
        {
          ...order,
          orderItemId: 'item-saved',
          reason: 'Bill check incomplete.',
          status: 'review',
          marketplaceStatus: 'SHIPPED',
          marketplaceReturnReported: true,
          savedOnly: true,
        },
      ],
      check: {
        id: 'partial',
        observedOrderCount: 1,
        complete: false,
        from,
        to: '2026-11-28T04:00:00Z',
        lastCompleteAt: verifiedAt,
        groups: [
          { group: 'standard', count: 1 },
          { group: 'selfShip', count: 1 },
          { group: 'smart', count: null },
        ],
      },
    });
  });
  showOrders();
  const table = within(await screen.findByRole('table', { name: 'Tracked orders' }));
  const live = within(table.getByRole('row', { name: /item-live/ }));
  const saved = within(table.getByRole('row', { name: /item-saved/ }));
  assert.ok(live.getByText('Ready to dispatch'));
  assert.ok(live.getByText('Courier-return status was missing from Flipkart’s shipment search.'));
  assert.ok(live.getByText('No matched bill'));
  assert.ok(live.getByText('4 tyres reserved'));
  assert.match(live.getByText(/Last verified/).textContent!, /26 Nov 2026/);
  assert.match(screen.getByText(/Last complete check/).textContent!, /26 Nov 2026/);
  assert.ok(saved.getByText('Shipped'));
  assert.ok(saved.getByText('Flipkart reported a return for this item.'));
  assert.ok(saved.getByText(/Saved order item/));
  assert.ok(saved.getByText('Bill check incomplete.'));
  assert.equal(saved.queryByText(/Last verified/), null);
  assert.ok(screen.getByText(/1 observed on this page · 1 saved from earlier checks/));
  assert.ok(screen.getByText(/1 order item across the verified fulfilment types/));
  assert.ok(screen.getByText('Unknown'));
});

test('an order conflict review shows both stock sources and confirmations apply only to the reviewed evidence', async (t) => {
  const item = {
    orderId: 'order',
    orderItemId: 'line',
    sku: 'Red',
    orderDate: from,
    status: 'review',
    reason: 'This order has conflicting records.',
    canFindBill: false,
  };
  const reviews: unknown[] = [];
  let token = 0;
  let refreshed = false;
  let saved = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/workspace')) return response({ trackingFrom: from, rule, report: null });
    if (url.endsWith('/coverage')) return response({ from, current: true });
    if (url.endsWith('/tracked-refresh')) {
      refreshed = saved;
      return response({ saved: true });
    }
    if (url.endsWith('/tracked-page'))
      return response({
        hasSnapshot: true,
        total: 1,
        pageSize: 50,
        page: 1,
        billed: [],
        orders: [{ ...item, canReviewConflict: !refreshed }],
      });
    assert.equal(url, '/api/billing/review-order-conflict');
    const body = JSON.parse(String(init.body));
    reviews.push(body);
    if (body.confirmed) {
      if (token === 1)
        return response({ error: 'Shipment quantities changed. Review again.' }, 409);
      saved = true;
      return response({ saved: true });
    }
    token++;
    return response({
      reviewToken: String(token),
      sku: 'Red',
      location: 'Shop',
      quantity: 2,
      shipments: [
        { shipmentId: 'S1', quantity: 1, status: 'SHIPPED' },
        { shipmentId: 'S2', quantity: 1, status: 'READY_TO_DISPATCH', marketplaceHold: true },
      ],
      savedDestinations: [{ sku: 'Old red', location: 'Old shop', listingId: 'old-listing' }],
      stockItems: ['Red tyre', 'Old tyre'],
      retainsHold: token > 1,
    });
  });
  showOrders();
  fireEvent.click(await screen.findByRole('button', { name: 'Review order conflict' }));
  const dialog = within(await screen.findByRole('dialog', { name: 'Review order conflict' }));
  assert.ok(await dialog.findByText('Old red · Old shop'));
  assert.ok(dialog.getByText('Listing ID old-listing'));
  assert.ok(dialog.getByText('Red · Shop · 2 listing units'));
  assert.ok(dialog.getByText('Shipment S2 · Quantity 1 · On hold · Ready to dispatch'));
  assert.ok(dialog.getByText('Old tyre'));
  assert.ok(dialog.getByText(/recheck the order’s reservation and bill matches/));
  const command = { ...scope, orderItemId: 'line' };
  assert.deepEqual(reviews, [command]);
  const confirm = () =>
    dialog.getByRole<HTMLButtonElement>('button', { name: 'Confirm order review' });
  assert.equal(confirm().disabled, true);
  fireEvent.click(dialog.getByRole('checkbox'));
  fireEvent.click(confirm());
  await dialog.findByRole('alert');
  assert.equal(dialog.queryByRole('checkbox'), null);
  fireEvent.click(dialog.getByRole('button', { name: 'Check order again' }));
  await dialog.findByRole('checkbox');
  assert.ok(dialog.getByText(/stock hold will apply only to the affected items/));
  assert.equal(confirm().disabled, true);
  fireEvent.click(dialog.getByRole('checkbox'));
  fireEvent.click(confirm());
  await screen.findByText('Review saved for order item line.');
  await waitFor(() =>
    assert.equal(!!screen.queryByRole('button', { name: 'Review order conflict' }), false),
  );
  assert.deepEqual(reviews, [
    command,
    { ...command, reviewToken: '1', confirmed: true },
    command,
    { ...command, reviewToken: '2', confirmed: true },
  ]);
  assert.equal(refreshed, true);
});

test('changing seller discards a pending conflict review even for an identical order-item ID', async (t) => {
  const pending = pendingResponse();
  const reads: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.endsWith('/tracked-page'))
      return response({
        hasSnapshot: true,
        total: 1,
        pageSize: 50,
        page: 1,
        billed: [],
        orders: [
          {
            orderId: 'order',
            orderItemId: 'line',
            orderDate: from,
            sku: body.accountId,
            status: 'review',
            canReviewConflict: true,
            canFindBill: false,
            reason: 'Needs review.',
          },
        ],
      });
    assert.equal(url, '/api/billing/review-order-conflict');
    reads.push(body.accountId);
    return pending.promise;
  });
  const orders = (accountId: string) => (
    <BillingResults
      busy={false}
      tracking={{ ...scope, accountId, revision: 0, onFind: assert.fail, onRelease: assert.fail }}
    />
  );
  const view = render(orders('seller-a'));
  fireEvent.click(await screen.findByRole('button', { name: 'Review order conflict' }));
  await screen.findByRole('dialog');
  view.rerender(orders('seller-b'));
  await screen.findByText(/seller-b · /);
  await act(async () =>
    pending.resolve(
      response({
        reviewToken: 'old',
        sku: 'old review',
        quantity: 2,
        location: 'A',
        shipments: [],
        stockItems: [],
        retainsHold: false,
        savedDestinations: [],
      }),
    ),
  );
  assert.equal(screen.queryByRole('dialog'), null);
  assert.equal(screen.queryByText(/old review/), null);
  assert.deepEqual(reads, ['seller-a']);
});

test('open returns are loaded on request independently of the tracking date and stage filters', async (t) => {
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/workspace')) return response({ trackingFrom: from, rule, report: null });
    if (url.endsWith('/coverage')) return response({ from, current: true });
    if (url.endsWith('/tracked-page'))
      return response({
        hasSnapshot: true,
        total: 0,
        page: 1,
        pageSize: 50,
        billed: [],
        orders: [],
      });
    assert.equal(url, '/api/billing/open-returns');
    assert.deepEqual(JSON.parse(String(init.body)), scope);
    reads++;
    return response({
      checkedAt: from,
      items: ['customer_return', 'courier_return'].map((type, i) => ({
        type,
        returnId: 'reverse-' + i,
        orderItemId: 'item',
        orderId: 'order',
        quantity: 1,
        orderDate: '2025-01-01T02:00:00Z',
        createdDate: from,
        shipmentStatus: 'in_transit',
      })),
    });
  });
  showOrders();
  const toggle = await screen.findByRole('button', { name: 'Open returns' });
  assert.equal(reads, 0);
  fireEvent.click(toggle);
  await screen.findByText('2 open · 1 customer · 1 courier');
  assert.ok(screen.getByText('Courier · In transit'));
  assert.equal(reads, 1);
  fireEvent.click(toggle);
  assert.equal(screen.queryByText('Courier · In transit'), null);
});

test('a missing exact order lookup is seller scoped, read only and exposes the location shipment count on request', async (t) => {
  const calls: unknown[] = [];
  let finish!: (r: Response) => void;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/workspace')) return response({ trackingFrom: from, rule, report: null });
    if (url.endsWith('/coverage')) return response({ from, current: true });
    if (url.endsWith('/tracked-page'))
      return response({
        hasSnapshot: true,
        total: 0,
        page: 1,
        pageSize: 50,
        billed: [],
        orders: [],
      });
    const body = JSON.parse(String(init.body));
    calls.push([url, body]);
    if (url.endsWith('/lookup-order')) {
      if (body.orderId === 'OD-old')
        return new Promise<Response>((resolve) => {
          finish = resolve;
        });
      return response({
        orderId: body.orderId,
        checkedAt: from,
        items: [
          {
            orderItemId: 'line-1',
            shipmentId: 'SHP-7',
            sku: 'TYRE',
            orderDate: from,
            quantity: 2,
            locationId: 'Shop',
            marketplaceStatus: 'APPROVED',
            marketplaceHold: true,
            fulfilment: 'standard',
          },
        ],
      });
    }
    assert.equal(url, '/api/billing/pickup-count');
    return response({ shipmentCount: 3, checkedAt: from });
  });
  showOrders();
  await screen.findByText(/No tracked order items in this date range/);
  const search = screen.getByLabelText('Search by bill or order number');
  fireEvent.change(search, { target: { value: 'OD-old' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Check exact order on Flipkart' }));
  fireEvent.change(search, { target: { value: '  OD-verified  ' } });
  await act(async () => finish(response({ orderId: 'OD-old', checkedAt: from, items: [] })));
  assert.equal(screen.queryByRole('heading', { name: 'Flipkart order OD-old' }), null);
  fireEvent.click(await screen.findByRole('button', { name: 'Check exact order on Flipkart' }));
  await screen.findByRole('heading', { name: 'Flipkart order OD-verified' });
  assert.ok(screen.getByText('line-1'));
  assert.ok(screen.getByText(/Shipment SHP-7/));
  assert.ok(screen.getByText(/On hold · Approved/));
  assert.ok(screen.getByText(/2 listing units/));
  assert.equal(screen.queryByRole('button', { name: 'Find Tally bill' }), null);
  fireEvent.click(
    screen.getByRole('button', { name: 'Check shipments awaiting handover at Shop' }),
  );
  await screen.findByText(/3 shipments awaiting handover for this seller at Shop/);
  assert.deepEqual(calls, [
    ['/api/billing/lookup-order', { ...scope, orderId: 'OD-old' }],
    ['/api/billing/lookup-order', { ...scope, orderId: 'OD-verified' }],
    ['/api/billing/pickup-count', { ...scope, orderId: 'OD-verified', locationId: 'Shop' }],
  ]);
});

test('receiving a split return requires all the goods back and shows only its unbilled reservation', async (t) => {
  const writes: unknown[] = [];
  let accepted = false;
  t.mock.method(window, 'confirm', (message: string) => {
    assert.match(message, /all 4 tyres for order item return-1/);
    assert.match(message, /remaining reservation of 2 tyres/);
    return accepted;
  });
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/workspace')) return response({ trackingFrom: from, rule, report: null });
    if (url.endsWith('/coverage')) return response({ from, current: true });
    if (url.endsWith('/confirm-return')) {
      writes.push(JSON.parse(String(init.body)));
      return response({ saved: true });
    }
    if (url.endsWith('/tracked-refresh')) return response({ saved: true });
    assert.equal(url, '/api/billing/tracked-page');
    const { filter } = JSON.parse(String(init.body));
    if (filter === 'waiting' && writes.length)
      return response({
        hasSnapshot: true,
        total: 0,
        pageSize: 50,
        page: 1,
        orders: [],
        billed: [],
      });
    return response({
      page: 1,
      pageSize: 50,
      total: 1,
      hasSnapshot: true,
      billed: [],
      orders: [
        {
          orderId: 'OD-return',
          orderItemId: 'return-1',
          orderDate: from,
          sku: 'TYRE-PAIR',
          marketplaceStatus: 'RETURNED',
          quantity: 2,
          billedQuantity: 1,
          status: writes.length ? 'received' : 'reserved',
          canFindBill: false,
          reason: 'Order return.',
          ...(!writes.length && {
            reserved: { quantity: 2, unit: 'tyres' },
            returnReceipt: { quantity: 4, reservedQuantity: 2, unit: 'tyres', token: 'receipt-1' },
          }),
        },
      ],
    });
  });
  showOrders();
  const button = await screen.findByRole('button', { name: 'Received back and sellable' });
  fireEvent.click(button);
  assert.deepEqual(writes, []);
  assert.ok(screen.getByText('2 tyres reserved'));
  accepted = true;
  fireEvent.click(button);
  await screen.findByText('Return check completed for return-1.');
  await screen.findByText('Received back and sellable', { selector: 'strong' });
  assert.equal(screen.queryByRole('button', { name: 'Received back and sellable' }), null);
  assert.equal(screen.queryByText('2 tyres reserved'), null);
  fireEvent.change(screen.getByLabelText('Billing status'), { target: { value: 'waiting' } });
  await screen.findByText('No orders are waiting in this view.');
  assert.equal(screen.queryByText('return-1'), null);
  assert.deepEqual(writes, [
    { ...scope, orderItemId: 'return-1', token: 'receipt-1', confirmed: true },
  ]);
});

test('a partially billed split stays unresolved, finds either shipment bill, and sends the selected shipment to Tally bill lookup', async (t) => {
  const firstBill = { id: 'voucher-A', number: 'BILL-A', date: '2026-11-09' };
  const order = {
    orderId: 'OD-split',
    orderItemId: 'split-item',
    orderDate: from,
    sku: 'Red',
    status: 'reserved',
    reason: 'One shipment still needs a bill.',
    canFindBill: true,
    quantity: 2,
    billedQuantity: 1,
    remainingBaseUnits: 1,
    shipments: [
      {
        shipmentId: 'shipment-A',
        quantity: 1,
        marketplaceStatus: 'SHIPPED',
        marketplaceHold: true,
        marketplaceReturnReported: true,
        courierReturnUnreported: true,
        statusVerifiedAt: '2026-11-14T04:00:00Z',
        invoiceNumber: 'invoice-A',
        bill: firstBill,
        method: 'seller-confirmed',
      },
      { shipmentId: 'shipment-B', quantity: 1, marketplaceStatus: 'APPROVED', bill: null },
    ],
  };
  let selected: string | undefined;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/workspace')) return response({ trackingFrom: from, rule, report: null });
    if (url.endsWith('/coverage')) return response({ from, current: true });
    if (url.endsWith('/tracked-page'))
      return response({
        page: 1,
        pageSize: 50,
        total: 1,
        hasSnapshot: true,
        orders: [order],
        billed: [
          { ...order, bill: firstBill, method: 'seller-confirmed', shipmentId: 'shipment-A' },
        ],
      });
    assert.equal(url, '/api/billing/find-bill');
    selected = JSON.parse(String(init.body)).shipmentId;
    return response({
      ...order,
      reviewId: 'split-lookup',
      shipmentId: selected,
      bills: [],
      ledgerName: 'Sales',
    });
  });
  showOrders();
  const table = within(await screen.findByRole('table', { name: 'Tracked orders' }));
  assert.ok(table.getByText('Partially billed'));
  const shipment = within(table.getByText('Shipment shipment-A').closest('li')!);
  assert.ok(shipment.getByText('On hold · Shipped'));
  assert.ok(shipment.getByText(/reported a return/));
  assert.ok(shipment.getByText(/Courier-return status was missing/));
  assert.ok(shipment.getByText(/Last verified 14 Nov/));
  fireEvent.change(screen.getByRole('combobox', { name: 'Billing status' }), {
    target: { value: 'waiting' },
  });
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'BILL-A' } });
  const results = within(await screen.findByRole('table', { name: 'Tracked orders' }));
  await waitFor(() =>
    assert.equal(
      results.getByRole<HTMLButtonElement>('button', { name: 'Find Tally bill' }).disabled,
      false,
    ),
  );
  assert.ok(results.getByText('split-item'));
  fireEvent.click(results.getByRole('button', { name: 'Find Tally bill' }));
  const dialog = within(await screen.findByRole('dialog'));
  const target = dialog.getByRole('combobox', { name: 'What does this bill cover?' });
  assert.equal(dialog.queryByRole('option', { name: /Entire order item/ }), null);
  fireEvent.change(target, { target: { value: 'shipment-B' } });
  fireEvent.change(dialog.getByRole('textbox', { name: 'Exact Tally bill number' }), {
    target: { value: 'BILL-B' },
  });
  fireEvent.click(dialog.getByRole('button', { name: 'Search bills' }));
  await dialog.findByText(/No sales bill with this number/);
  assert.equal(selected, 'shipment-B');
});

test('reopening a saved seller restores the current page, order filters and position using local reads', async (t) => {
  const views: TrackedOrderViews = new Map();
  const queries: Record<string, unknown>[] = [];
  const checkedAt = '2026-11-25T10:00:00.000Z';
  let backgroundVersion = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/billing/tracked-page');
    const query = JSON.parse(String(init.body));
    queries.push(query);
    const row = {
      orderId: 'OD-' + query.page,
      orderItemId: query.accountId + '-' + query.page + '-' + backgroundVersion,
      orderDate: from,
      sku: 'TYRE',
      status: 'reserved',
      reason: 'Awaiting bill.',
      canFindBill: true,
    };
    return response({
      orders: [row],
      billed: [],
      pageSize: 50,
      total: 51,
      page: query.page,
      hasSnapshot: true,
      check: {
        id: 'check-' + backgroundVersion,
        from,
        to: checkedAt,
        complete: true,
        lastCompleteAt: checkedAt,
        groups: [],
      },
    });
  });
  function open(accountId: string) {
    return render(
      <BillingResults
        busy={false}
        trackingFrom={from}
        tracking={{
          companyId: scope.companyId,
          accountId,
          revision: 0,
          views,
          onFind: assert.fail,
          onRelease: assert.fail,
        }}
      />,
    );
  }
  const first = open('seller-a');
  await screen.findByText('seller-a-1-0');
  assert.equal(
    screen.getByLabelText<HTMLSelectElement>('Order dates (India)').selectedOptions[0].text,
    'Active + last 30 days',
  );
  fireEvent.change(screen.getByLabelText('Billing status'), { target: { value: 'waiting' } });
  assert.ok(screen.getByRole('option', { name: 'All tracked dates' }));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'OD-' } });
  fireEvent.change(screen.getByLabelText('Order dates (India)'), { target: { value: 'custom' } });
  fireEvent.change(screen.getByLabelText('From date (India)'), { target: { value: '2026-11-10' } });
  fireEvent.change(screen.getByLabelText('Through date (India)'), {
    target: { value: '2026-11-25' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Apply dates' }));
  await waitFor(() =>
    assert.equal(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Next page' }).disabled,
      false,
    ),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
  await screen.findByText('seller-a-2-0');
  document.documentElement.scrollTop = 250;
  first.unmount();
  document.documentElement.scrollTop = 0;
  const other = open('seller-b');
  await screen.findByText('seller-b-1-0');
  assert.equal(screen.getByRole<HTMLInputElement>('searchbox').value, '');
  assert.equal(screen.getByLabelText<HTMLSelectElement>('Billing status').value, 'all');
  other.unmount();
  const restored = open('seller-a');
  await screen.findByText('seller-a-2-0');
  assert.equal(document.documentElement.scrollTop, 250);
  assert.equal(screen.getByRole<HTMLInputElement>('searchbox').value, 'OD-');
  assert.equal(screen.getByLabelText<HTMLInputElement>('From date (India)').value, '2026-11-10');
  assert.deepEqual(queries.at(-1), {
    companyId: scope.companyId,
    accountId: 'seller-a',
    filter: 'waiting',
    search: 'OD-',
    fromDay: '2026-11-10',
    toDay: '2026-11-25',
    page: 2,
  });
  backgroundVersion++;
  fireEvent(window, new window.Event('focus'));
  await screen.findByText('seller-a-2-1');
  assert.equal(screen.getByText(/Last complete check/).querySelector('time')?.dateTime, checkedAt);
  restored.unmount();
  document.documentElement.scrollTop = 0;
});

test('an outage keeps previous matches in Billed and new or changed orders in Waiting with one notice', async (t) => {
  const outage = 'Tally is offline. Reconnect to check bills.';
  const search = pendingResponse();
  const filters: string[] = [];
  const orders = ['A', 'B', 'C', 'D', 'E'].map((orderItemId) => ({
    orderItemId,
    orderId: 'OD-' + orderItemId,
    sku: 'TYRE',
    orderDate: from,
    status: 'review',
    canFindBill: false,
    billCheckIncomplete: true,
    reason: outage,
    previouslyMatched: orderItemId === 'A' || orderItemId === 'C' || undefined,
    ...(orderItemId === 'B' && { verifiedCancellation: true, marketplaceStatus: 'CANCELLED' }),
    previousBills:
      orderItemId === 'E'
        ? undefined
        : [
            {
              number: 'INV-' + orderItemId,
              date: '2026-11-12',
              method: orderItemId === 'C' ? 'seller-confirmed' : 'automatic',
              verifiedAt: '2026-11-13T09:00:00Z',
              ...(orderItemId === 'C' && { shipmentId: 'SHP-C' }),
            },
          ],
  }));
  const page = (rows: typeof orders) =>
    response({
      hasSnapshot: true,
      page: 1,
      pageSize: 50,
      total: rows.length,
      orders: rows,
      billed: [],
      check: {
        id: 'offline',
        from,
        to: '2026-11-14T04:00:00Z',
        complete: false,
        lastOrdersAt: '2026-11-14T04:00:12Z',
        lastCompleteAt: '2026-11-13T09:00:00Z',
        observedOrderCount: orders.length,
        groups: [{ group: 'standard', count: orders.length }],
        billingIssue: outage,
      },
    });
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/billing/tracked-page');
    const query = JSON.parse(String(init.body));
    filters.push(query.filter);
    if (query.search) return search.promise;
    if (query.filter === 'waiting') return page(orders.filter((order) => !order.previouslyMatched));
    if (query.filter === 'billed') return page(orders.filter((order) => order.previouslyMatched));
    return page(query.filter === 'actionable' ? [] : orders);
  });
  render(
    <BillingResults
      busy={false}
      tracking={{ ...scope, revision: 0, onFind: assert.fail, onRelease: assert.fail }}
    />,
  );
  await screen.findByRole('alert');
  assert.equal(screen.getByLabelText<HTMLSelectElement>('Billing status').value, 'all');
  fireEvent.change(screen.getByLabelText('Billing status'), { target: { value: 'actionable' } });
  const waiting = await screen.findByRole('button', { name: 'View waiting orders' });
  assert.ok(screen.getByText(/Flipkart returned 5 order items/));
  const notice = screen.getByRole('alert').textContent!;
  assert.match(notice, /Unchanged, fully matched orders stay in Billed/);
  assert.match(notice, /Waiting for new orders/);
  assert.match(notice, /retries automatically/);
  assert.match(notice, /no need to match/i);
  const ordersTime = screen.getByText(/Last full search/);
  assert.equal(ordersTime.querySelector('time')?.dateTime, '2026-11-14T04:00:12Z');
  assert.doesNotMatch(ordersTime.textContent!, /incomplete/);
  const matchTime = screen.getByText(/Last complete check/);
  assert.equal(matchTime.querySelector('time')?.dateTime, '2026-11-13T09:00:00Z');
  assert.match(matchTime.textContent!, /Latest comparison incomplete/);
  fireEvent.click(waiting);
  await screen.findByText(/Previous bill INV-D/);
  assert.equal(screen.getAllByText('Waiting for bill check').length, 3);
  assert.equal(screen.queryByText('Previously matched'), null);
  assert.ok(within(screen.getByRole('row', { name: /OD-E/ })).getByText('Waiting for bill check'));
  const cancelled = within(screen.getByRole('row', { name: /OD-B/ }));
  assert.ok(cancelled.getByText('Cancelled before dispatch'));
  assert.ok(cancelled.getByText('Waiting for bill check'));
  assert.equal(screen.queryByText('Needs review'), null);
  assert.equal(screen.queryByRole('button', { name: 'Find Tally bill' }), null);
  fireEvent.change(screen.getByLabelText('Billing status'), { target: { value: 'billed' } });
  const automatic = await screen.findByRole('row', { name: /OD-A/ });
  assert.equal(screen.getAllByText('Previously matched').length, 2);
  assert.match(automatic.textContent!, /Bill INV-A · 12 Nov 2026/);
  assert.match(automatic.textContent!, /Automatic.*Last verified 13 Nov 2026/);
  const manual = screen.getByRole('row', { name: /OD-C/ });
  assert.match(manual.textContent!, /Bill INV-C · 12 Nov 2026 · Shipment SHP-C/);
  assert.match(manual.textContent!, /Seller-confirmed.*Last verified 13 Nov 2026/);
  assert.equal(screen.getAllByRole('alert').length, 1);
  assert.equal(screen.queryByText(/Awaiting recheck|Waiting for bill check/), null);
  assert.equal(screen.queryByRole('button', { name: 'Find Tally bill' }), null);
  fireEvent.change(screen.getByLabelText('Billing status'), { target: { value: 'actionable' } });
  await screen.findByRole('button', { name: 'View waiting orders' });
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'INV-A' } });
  assert.equal(screen.queryByRole('button', { name: 'View waiting orders' }), null);
  assert.deepEqual(filters, ['all', 'actionable', 'waiting', 'billed', 'actionable', 'all']);
  await act(async () => search.resolve(page(orders.slice(0, 1))));
  assert.ok(screen.getByText('Previously matched'));
  assert.equal(screen.queryByText(/Previous bill INV-B/), null);
});

test('an incomplete Flipkart search alongside missing Tally bills explains the extra waiting orders', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    response({
      hasSnapshot: true,
      page: 1,
      pageSize: 50,
      total: 0,
      orders: [],
      billed: [],
      check: {
        id: 'both-sources',
        from,
        to: '2026-11-14T04:00:00Z',
        complete: false,
        billingIssue: 'Could not read bills.',
        groups: [{ group: 'standard', count: null, error: 'Seller unavailable.' }],
      },
    }),
  );
  render(
    <BillingResults
      busy={false}
      tracking={{ ...scope, revision: 0, onFind: assert.fail, onRelease: assert.fail }}
    />,
  );
  const notice = await screen.findByText(/Flipkart checks were also incomplete/);
  assert.match(notice.textContent!, /Look in Waiting/);
  assert.doesNotMatch(notice.textContent!, /stay in Billed/);
});

test('reopening an older bill outage shows neutral advice until the next tracked check', async (t) => {
  const priorIssue =
    'Could not read the Tally sales bills for this check. Verify the company and ledger, then refresh.';
  let refreshed = false;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/tracked-refresh')) {
      refreshed = true;
      return response({ saved: true });
    }
    assert.equal(url, '/api/billing/tracked-page');
    return response({
      orders: [],
      billed: [],
      page: 1,
      pageSize: 50,
      total: 0,
      hasSnapshot: true,
      check: {
        id: refreshed ? 'recovered' : 'previous',
        from,
        to: '2026-11-14T04:00:00Z',
        complete: refreshed,
        groups: [{ group: 'standard', count: 0 }],
        ...(refreshed
          ? { lastOrdersAt: '2026-11-14T04:00:12Z', lastCompleteAt: '2026-11-14T04:01:30Z' }
          : { billingIssue: priorIssue }),
      },
    });
  });
  render(
    <BillingResults
      busy={false}
      tracking={{ ...scope, revision: 0, onFind: assert.fail, onRelease: assert.fail }}
    />,
  );
  assert.match((await screen.findByRole('alert')).textContent!, /Tally bills were unavailable/);
  assert.equal(screen.queryByText(priorIssue), null);
  assert.equal(screen.queryByText(/Last full search/), null);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh tracked orders' }));
  await screen.findByText('Fulfilment check · Complete');
  assert.equal(screen.queryByRole('alert'), null);
  assert.ok(screen.getByText(/Last full search/));
  assert.equal(screen.queryByText(/Latest comparison incomplete/), null);
  assert.equal(screen.getByLabelText<HTMLSelectElement>('Billing status').value, 'all');
});

test('single-shipment search shows the matching public reference without adding unrelated details', async (t) => {
  const order = {
    orderId: 'OD-9',
    orderItemId: 'LINE-9',
    sku: 'SINGLE',
    orderDate: from,
    invoiceNumber: 'FK-INV-09',
    shipmentId: 'SHIP-09',
    status: 'unmatched',
    reason: 'Awaiting a bill.',
    canFindBill: true,
  };
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, '/api/billing/tracked-page');
    return response({
      orders: [order],
      billed: [],
      page: 1,
      pageSize: 50,
      total: 1,
      hasSnapshot: true,
    });
  });
  render(
    <BillingResults
      busy={false}
      tracking={{ ...scope, revision: 0, onFind: assert.fail, onRelease: assert.fail }}
    />,
  );
  await screen.findByText('LINE-9');
  assert.equal(screen.queryByText(/FK-INV-09/), null);
  const input = screen.getByRole('searchbox');
  fireEvent.change(input, { target: { value: 'fk-inv' } });
  await screen.findByText('Flipkart invoice FK-INV-09');
  assert.equal(screen.queryByText(/SHIP-09/), null);
  fireEvent.change(input, { target: { value: 'ship-09' } });
  await screen.findByText('Shipment SHIP-09');
  assert.equal(screen.queryByText(/FK-INV-09/), null);
});

test('an empty first visit starts one source check in StrictMode and then reads the saved page', async (t) => {
  const pending = pendingResponse();
  let stored = false;
  let checks = 0;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/tracked-refresh')) {
      checks++;
      return pending.promise;
    }
    assert.equal(url, '/api/billing/tracked-page');
    return response({
      orders: [],
      billed: [],
      total: 0,
      pageSize: 50,
      page: 1,
      hasSnapshot: stored,
    });
  });
  render(
    <StrictMode>
      <BillingResults
        busy={false}
        tracking={{ ...scope, revision: 0, onFind: assert.fail, onRelease: assert.fail }}
      />
    </StrictMode>,
  );
  await screen.findByText(/Checking Flipkart orders and Tally bills/);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'new sale' } });
  fireEvent(window, new window.Event('focus'));
  stored = true;
  await act(async () => pending.resolve(response({ saved: true })));
  await screen.findByText('No order items match your search.');
  assert.equal(checks, 1);
});

test('an incomplete replacement check still shows when approved orders can be processed', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    response({
      hasSnapshot: true,
      page: 1,
      pageSize: 50,
      total: 1,
      billed: [],
      stageCounts: { all: 1, upcoming: 1 },
      check: {
        id: 'check',
        from,
        to: from,
        complete: false,
        replacementCheckIncomplete: true,
        groups: [{ group: 'standard', count: 1 }],
      },
      orders: [
        {
          orderItemId: 'next-pair',
          orderId: 'order',
          sku: 'PAIR',
          orderDate: from,
          status: 'reserved',
          marketplaceStatus: 'APPROVED',
          statusVerifiedAt: from,
          dispatchAfterDate: '2026-11-11T04:30:00.000Z',
          reason: 'Awaiting a bill',
          canFindBill: false,
        },
      ],
    }),
  );
  render(
    <BillingResults
      busy={false}
      tracking={{ ...scope, revision: 0, onFind: assert.fail, onRelease: assert.fail }}
    />,
  );
  assert.ok(await screen.findByRole('button', { name: 'Upcoming 1' }));
  assert.ok(screen.getByText(/Processing starts .*11 Nov 2026.*10:00/i));
  assert.ok(screen.getByText(/could not verify all outstanding orders, returns and replacements/));
  assert.equal(screen.queryByText('Flipkart search complete'), null);
});

test('zero items after a partial extra lookup does not imply a complete search', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    response({
      hasSnapshot: true,
      page: 1,
      pageSize: 50,
      total: 0,
      billed: [],
      orders: [],
      stageCounts: { all: 0 },
      check: {
        id: 'partial',
        from,
        to: from,
        complete: false,
        replacementCheckIncomplete: true,
        groups: [{ group: 'standard', count: 0 }],
      },
    }),
  );
  render(
    <BillingResults
      busy={false}
      tracking={{ ...scope, revision: 0, onFind: assert.fail, onRelease: assert.fail }}
    />,
  );
  await screen.findByText(/Latest search incomplete/);
  assert.ok(screen.getByText(/Some orders may be missing/));
  assert.ok(screen.getByText(/No order items are available from the completed checks/));
  assert.equal(screen.queryByText(/No tracked order items in this date range/), null);
});

test('stage selection is independent of billing status and labels older replacements', async (t) => {
  const queries: { stage?: string; filter: string; page: number }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/billing/tracked-page');
    const q = JSON.parse(String(init.body));
    queries.push(q);
    return response({
      hasSnapshot: true,
      page: 1,
      pageSize: 50,
      total: 1,
      billed: [],
      stageCounts: {
        all: 1,
        accept: 1,
        upcoming: 0,
        hold: 0,
        pack: 0,
        dispatch: 0,
        transit: 0,
        completed: 0,
        unknown: 0,
      },
      orders: [
        {
          orderItemId: 'new-pair',
          orderId: 'older-sale',
          sku: 'PAIR',
          orderDate: from,
          status: 'review',
          earlierShipment: true,
          replacement: true,
          marketplaceStatus: 'APPROVED',
          reason: 'Check bill',
          canFindBill: false,
        },
      ],
    });
  });
  render(
    <BillingResults
      busy={false}
      tracking={{ ...scope, revision: 0, onFind: assert.fail, onRelease: assert.fail }}
    />,
  );
  const accept = await screen.findByRole('button', { name: 'To accept 1' });
  assert.equal(screen.getByRole('button', { name: 'All 1' }).getAttribute('aria-pressed'), 'true');
  assert.equal(screen.queryByRole('option', { name: 'Unresolved' }), null);
  fireEvent.click(accept);
  await screen.findByText('Replacement');
  assert.equal(accept.getAttribute('aria-pressed'), 'true');
  fireEvent.change(screen.getByLabelText('Billing status'), { target: { value: 'waiting' } });
  await screen.findByText('Ordered before tracking started');
  assert.deepEqual(
    queries.map((q) => [q.stage ?? 'all', q.filter, q.page]),
    [
      ['all', 'all', 1],
      ['accept', 'all', 1],
      ['accept', 'waiting', 1],
    ],
  );
});
