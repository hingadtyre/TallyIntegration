import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import {
  fireEvent,
  render,
  response,
  screen,
  waitFor,
  pendingResponse,
} from '../../support/client-dom.js';
import { App } from '../../../src/client/App.js';
import { formatIndiaDay } from '../../../src/client/format.js';
import { initialState } from '../../../src/server/seed.js';
import ReturnsScreen from '../../../src/client/screens/ReturnsScreen.js';
import type { ReturnRegister, SavedReturn } from '../../../src/shared/returns.js';

const accountId = 'seller-a';
const checkedAt = '2026-12-31T18:45:00Z'; // 1 January in India
const older: SavedReturn = {
  returnId: 'R61',
  orderId: 'OD-42',
  orderItemId: 'I1',
  type: 'customer_return',
  status: 'completed',
  createdDate: '2026-11-01T18:29:59Z',
  quantity: 2,
  version: 3,
  checkedAt,
};
const newer: SavedReturn = {
  ...older,
  returnId: 'R60',
  status: 'cancelled',
  type: 'courier_return',
  createdDate: '2026-11-01T18:30:00Z',
};
const register = {
  items: [older, newer],
  lastCheck: { from: '2026-01-02', to: '2027-01-01', checkedAt },
};

function show(t: TestContext, replies: (ReturnRegister | Response)[], readOnly = false) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(checkedAt) });
  const calls: [string, unknown][] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.method, 'POST');
    calls.push([url, JSON.parse(String(init.body))]);
    const reply = replies[calls.length - 1];
    return reply instanceof Response ? reply : response(reply);
  });
  render(
    <ReturnsScreen
      accountId={accountId}
      accounts={[{ id: accountId, name: 'Shop A', marketplace: 'flipkart', status: 'demo' }]}
      readOnly={readOnly}
      onSellerChange={assert.fail}
      onEditState={() => {}}
    />,
  );
  return calls;
}

test('shipment filters and product links operate on saved evidence without toggling the row', async (t) => {
  const first: SavedReturn = {
    ...older,
    status: 'created',
    shipmentStatus: 'start',
    sku: 'SET_3',
    fsn: 'VTETEST123456789',
    trackingId: 'TRACK-A',
    updatedDate: '2026-12-21T00:00:00Z',
    originalPackageCount: 4,
    originalQuantity: 2,
    followUp: { packages: [{ receivedOn: '2026-12-30' }, {}] },
  };
  const calls = show(t, [
    { ...register, items: [first, { ...newer, sku: 'SET_4', fsn: 'bad', replacement: true }] },
  ]);
  const link = await screen.findByRole<HTMLAnchorElement>('link', {
    name: /View SET_3 on Flipkart/,
  });
  assert.equal(link.href, 'https://www.flipkart.com/product/p/itme?pid=VTETEST123456789');
  assert.equal(link.target, '_blank');
  assert.equal(screen.queryByRole('link', { name: /View SET_4/ }), null);
  link.addEventListener('click', (event) => event.preventDefault());
  fireEvent.click(link);
  assert.ok(screen.getByText('Last update 11 days ago'));
  assert.ok(screen.getByText('Original shipment - 4 packages'));
  assert.ok(screen.getByText(/1 pending/));
  assert.ok(screen.getByRole('button', { name: 'Copy tracking ID TRACK-A' }));
  assert.equal(screen.queryByLabelText('Expected packages'), null);
  fireEvent.change(screen.getByLabelText('Flipkart shipment status'), {
    target: { value: 'Awaiting pickup' },
  });
  assert.equal(screen.queryByRole('button', { name: 'Return R60' }), null);
  fireEvent.click(screen.getByRole('button', { name: 'All returns 2' }));
  fireEvent.change(screen.getByLabelText('Return type'), { target: { value: 'replacement' } });
  assert.ok(screen.getByRole('button', { name: 'Return R60' }));
  assert.equal(screen.queryByRole('button', { name: 'Return R61' }), null);
  assert.equal(calls.length, 1);
});

test('every displayed shipment label can be filtered, even with missing or uncommon statuses', async (t) => {
  show(t, [{ items: [older, { ...newer, status: 'created', shipmentStatus: 'start' }] }]);
  await screen.findByRole('button', { name: 'Return R60' });
  const filter = screen.getByLabelText('Flipkart shipment status');
  for (const [label, id] of [
    ['Completed', 'R61'],
    ['Start', 'R60'],
  ]) {
    assert.ok(screen.getByRole('option', { name: label }));
    fireEvent.change(filter, { target: { value: label } });
    assert.equal(screen.getAllByRole('button', { name: /^Return R/ }).length, 1);
    assert.ok(screen.getByRole('button', { name: 'Return ' + id }));
  }
});

test('filtering out a repeated return never makes the original count safe to suggest', async (t) => {
  const first = {
    ...older,
    originalQuantity: 2,
    originalPackageCount: 4,
    shipmentStatus: 'delivered',
  };
  show(t, [{ items: [first, newer] }]);
  await screen.findByRole('button', { name: 'Return R61' });
  fireEvent.change(screen.getByLabelText('Flipkart shipment status'), {
    target: { value: 'Delivered' },
  });
  assert.equal(screen.queryByRole('button', { name: 'Return R60' }), null);
  fireEvent.click(screen.getByRole('button', { name: 'Return R61' }));
  assert.ok(screen.getByText('Original shipment - 4 packages'));
  assert.equal(screen.queryByRole('button', { name: /Use original count/ }), null);
});

test('the first owner check lists two returns on one order and saves only the expanded return', async (t) => {
  const followUp = { packages: [{ receivedOn: '2027-01-01' }] };
  const saved = { ...register, items: [{ ...older, version: 4, followUp }, newer] };
  const calls = show(t, [{ items: [] }, register, saved]);
  fireEvent.click(await screen.findByRole('button', { name: 'Return R61' }));
  assert.ok(screen.getByRole('button', { name: 'Return R60' }));
  assert.equal(screen.getAllByText('2 returns for this order').length, 2);
  assert.ok(screen.getByRole('button', { name: /All returns.*2/ }));
  assert.ok(screen.getByRole('button', { name: /^Open\b.*2/ }));
  assert.ok(screen.getByRole('button', { name: /Open over 60 days.*1/ }));
  fireEvent.change(screen.getByLabelText('Expected packages'), { target: { value: '1' } });
  fireEvent.click(screen.getByRole('checkbox', { name: 'Package 1 received' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByRole('button', { name: /Closed.*1/ });
  assert.ok(screen.getByRole('button', { name: /Open over 60 days.*0/ }));
  const editor = screen.getByLabelText('Expected packages').closest('tr');
  assert.ok(editor?.contains(screen.getByText('Saved R61 · All received')));
  assert.deepEqual(calls, [
    ['/api/returns/saved', { accountId }],
    ['/api/returns/refresh', { accountId }],
    ['/api/returns/save', { accountId, returnId: 'R61', version: 3, checkedAt, followUp }],
  ]);
});

test('reloading after a failed first check reads only saved returns', async (t) => {
  const empty = { items: [] };
  const calls = show(t, [empty, response({ error: 'Try a shorter date range.' }, 502), empty]);
  fireEvent.click(await screen.findByRole('button', { name: 'Reload saved returns' }));
  await screen.findByText(/No returns saved yet/);
  assert.deepEqual(calls, [
    ['/api/returns/saved', { accountId }],
    ['/api/returns/refresh', { accountId }],
    ['/api/returns/saved', { accountId }],
  ]);
});

test('a stale save shows recovery beside the draft and asks before discarding it', async (t) => {
  const latest = { ...older, version: 4, followUp: { packages: [{}, {}] } };
  const calls = show(t, [
    register,
    response({ error: 'This return changed in another session.' }, 409),
    { ...register, items: [latest, newer] },
  ]);
  let discard = false;
  const confirm = t.mock.method(window, 'confirm', () => discard);
  fireEvent.click(await screen.findByRole('button', { name: 'Return R61' }));
  const count = screen.getByLabelText<HTMLInputElement>('Expected packages');
  fireEvent.change(count, { target: { value: '4' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  const alert = await screen.findByRole('alert');
  assert.ok(count.closest('tr')?.contains(alert));
  assert.match(alert.textContent ?? '', /changed in another session/);
  const reload = screen.getByRole('button', { name: 'Reload saved returns' });
  assert.ok(alert.contains(reload));
  fireEvent.click(reload);
  assert.equal(confirm.mock.callCount(), 1);
  assert.equal(calls.length, 2);
  assert.equal(screen.getByLabelText<HTMLInputElement>('Expected packages').value, '4');
  discard = true;
  fireEvent.click(reload);
  await screen.findByText('0 of 2 received');
  assert.equal(screen.queryByRole('alert'), null);
  assert.deepEqual(calls[2], ['/api/returns/saved', { accountId }]);
  fireEvent.click(screen.getByRole('button', { name: 'Return R61' }));
  assert.equal(screen.getByLabelText<HTMLInputElement>('Expected packages').value, '2');
});

test('custom dates filter saved rows, refresh uses those dates, and overdue clears both filters', async (t) => {
  const calls = show(t, [register, register]);
  await screen.findByRole('button', { name: 'Return R61' });
  fireEvent.click(screen.getByRole('button', { name: 'Custom dates' }));
  const day = '2026-11-02';
  fireEvent.change(screen.getByLabelText('From (India)'), { target: { value: day } });
  fireEvent.change(screen.getByLabelText('To (India)'), { target: { value: day } });
  fireEvent.click(screen.getByRole('button', { name: 'Apply dates' }));
  assert.equal(screen.queryByRole('button', { name: 'Return R61' }), null);
  assert.ok(screen.getByRole('button', { name: 'Return R60' }));
  assert.ok(screen.getByRole('button', { name: 'Open 1' }));
  assert.ok(screen.getByRole('button', { name: 'Open over 60 days 1' }));
  assert.deepEqual(calls, [['/api/returns/saved', { accountId }]]);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh returns' }));
  await waitFor(() =>
    assert.equal(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Refresh returns' }).disabled,
      false,
    ),
  );
  assert.deepEqual(calls[1], ['/api/returns/refresh', { accountId, from: day, to: day }]);
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search returns' }), {
    target: { value: 'R60' },
  });
  fireEvent.click(screen.getByRole('button', { name: /Open over 60 days/ }));
  assert.equal(
    screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search returns' }).value,
    '',
  );
  assert.ok(screen.getByRole('button', { name: 'Return R61' }));
  assert.equal(screen.queryByRole('button', { name: 'Return R60' }), null);
  assert.equal(calls.length, 2);
});

test('Open and Closed count search matches while All returns clears the search', async (t) => {
  const closed = { ...newer, followUp: { cancellationResolved: true } };
  show(t, [{ ...register, items: [older, closed] }]);
  await screen.findByRole('button', { name: 'Return R60' });
  const search = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search returns' });
  fireEvent.change(search, { target: { value: 'R60' } });
  assert.ok(screen.getByRole('button', { name: 'Open 0' }));
  fireEvent.click(screen.getByRole('button', { name: 'Closed 1' }));
  assert.equal(search.value, 'R60');
  fireEvent.change(search, { target: { value: 'R61' } });
  assert.ok(screen.getByRole('button', { name: 'Closed 0' }));
  assert.ok(screen.getByText('No returns match these filters.'));
  fireEvent.click(screen.getByRole('button', { name: 'Open 1' }));
  assert.ok(screen.getByRole('button', { name: 'Return R61' }));
  fireEvent.click(screen.getByRole('button', { name: 'All returns 2' }));
  assert.equal(search.value, '');
  assert.ok(screen.getByRole('button', { name: 'Return R60' }));
});

test('claim badges and claim ID search distinguish returns for the same order', async (t) => {
  const calls = show(
    t,
    [
      {
        items: [
          { ...older, followUp: { claim: { status: 'raised', id: 'SPF-893' } } },
          {
            ...newer,
            followUp: {
              claim: {
                status: 'settled',
                id: 'SPF-894',
                settledOn: '2027-01-01',
                nextFollowUpOn: '2026-12-30',
              },
            },
          },
        ],
      },
    ],
    true,
  );
  await screen.findByText('SPF · Raised');
  assert.ok(screen.getByText('SPF · Settled'));
  assert.equal(screen.queryByText('SPF settled'), null);
  assert.equal(screen.queryByText(/^Due /), null);
  const search = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search returns' });
  fireEvent.change(search, { target: { value: 'spf-894' } });
  assert.ok(screen.getByRole('button', { name: 'Return R60' }));
  assert.equal(screen.queryByRole('button', { name: 'Return R61' }), null);
  assert.ok(screen.getByText('2 returns for this order'));
  assert.ok(screen.getByRole('button', { name: 'Follow-up due 0' }));
  fireEvent.click(screen.getByRole('button', { name: 'Pending claims 1' }));
  assert.equal(search.value, '');
  assert.ok(screen.getByRole('button', { name: 'Return R61' }));
  assert.equal(screen.queryByRole('button', { name: 'Return R60' }), null);
  assert.deepEqual(calls, [['/api/returns/saved', { accountId }]]);
});

test('claim filters cover saved history and put the earliest follow-up first using Indian dates', async (t) => {
  const calls = show(t, [
    {
      items: [
        { ...newer, followUp: { claim: { status: 'raised' } } },
        { ...older, followUp: { claim: { status: 'approved', nextFollowUpOn: '2027-01-02' } } },
        {
          ...older,
          returnId: 'R62',
          followUp: { claim: { status: 'under_review', nextFollowUpOn: '2027-01-01' } },
        },
        {
          ...older,
          returnId: 'R63',
          createdDate: '2025-10-01T08:00:00Z',
          followUp: { claim: { status: 'rejected', nextFollowUpOn: '2026-12-31' } },
        },
        { ...older, returnId: 'R64' },
      ],
    },
  ]);
  const ids = () => screen.getAllByRole('button', { name: /^Return R/ }).map((b) => b.textContent);
  await screen.findByRole('button', { name: 'All returns 5' });
  assert.ok(screen.getByText('SPF · Approved'));
  assert.ok(screen.getByText('SPF · Under review'));
  assert.ok(screen.getByText('SPF · Rejected'));
  assert.ok(screen.getByText('Due ' + formatIndiaDay('2026-12-31')));
  assert.ok(screen.getByText('Due ' + formatIndiaDay('2027-01-01')));
  assert.ok(screen.getByText('Next ' + formatIndiaDay('2027-01-02')));
  fireEvent.click(screen.getByRole('button', { name: 'Custom dates' }));
  fireEvent.click(screen.getByRole('button', { name: 'Apply dates' }));
  assert.equal(screen.queryByRole('button', { name: 'Return R63' }), null);
  const search = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search returns' });
  fireEvent.change(search, { target: { value: 'R60' } });
  assert.deepEqual(ids(), ['R60']);
  fireEvent.click(screen.getByRole('button', { name: 'Follow-up due 2' }));
  assert.equal(search.value, '');
  assert.deepEqual(ids(), ['R63', 'R62']);
  assert.equal(screen.getAllByText('5 returns for this order').length, 2);
  fireEvent.click(screen.getByRole('button', { name: 'Pending claims 4' }));
  assert.deepEqual(ids(), ['R63', 'R62', 'R61', 'R60']);
  assert.deepEqual(calls, [['/api/returns/saved', { accountId }]]);
});

test('receiving the last package closes only the parcel queue while a damaged item awaits payment', async (t) => {
  const claim = { status: 'approved' as const, id: 'SPF-1', nextFollowUpOn: '2027-01-01' };
  const packages = Array.from({ length: 4 }, () => ({ receivedOn: '2027-01-01' }));
  const followUp = { packages, claim };
  const before = { ...older, followUp: { packages: [...packages.slice(0, 3), {}], claim } };
  const after = { ...older, version: 4, followUp };
  const sibling = {
    ...newer,
    returnId: 'Replacement',
    replacement: true,
    createdDate: older.createdDate,
  };
  const calls = show(t, [{ items: [before, sibling] }, { items: [after, sibling] }]);
  const button = (name: string) => screen.getByRole('button', { name });
  fireEvent.click(await screen.findByRole('button', { name: 'Open over 60 days 2' }));
  fireEvent.click(button('Return R61'));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Package 4 received' }));
  fireEvent.click(button('Save changes'));
  await screen.findByText('Saved R61 · All received · Still in Pending claims');
  assert.deepEqual(calls[1][1], { accountId, returnId: 'R61', version: 3, checkedAt, followUp });
  assert.ok(button('Open over 60 days 1'));
  assert.ok(button('Return Replacement'));
  assert.equal(screen.queryByRole('button', { name: 'Return R61' }), null);
  for (const filter of ['Closed 1', 'Pending claims 1', 'Follow-up due 1']) {
    fireEvent.click(button(filter));
    assert.ok(button('Return R61'));
    assert.ok(screen.getByText('All received'));
    assert.ok(screen.getByText('SPF · Approved'));
    assert.equal(screen.queryByRole('button', { name: 'Return Replacement' }), null);
  }
});

test('a stopped rejection keeps the package open and is searchable without prompting the viewer', async (t) => {
  const claim = {
    status: 'rejected' as const,
    rejectionClosed: true,
    nextFollowUpOn: '2027-01-01',
    id: 'SPF-9',
  };
  show(t, [{ items: [{ ...older, followUp: { claim } }] }], true);
  await screen.findByRole('button', { name: 'Open over 60 days 1' });
  assert.ok(screen.getByRole('button', { name: 'Follow-up due 0' }));
  assert.ok(screen.getByRole('button', { name: 'Pending claims 0' }));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'spf-9' } });
  assert.ok(screen.getByText('Follow-up stopped'));
  fireEvent.click(screen.getByRole('button', { name: 'Return R61' }));
  assert.ok(screen.getByText('Claim follow-up stopped'));
  assert.equal(screen.queryByText(/^Next follow-up/), null);
  assert.equal(screen.queryByRole('checkbox'), null);
});

test('a save that removes the last overdue row still confirms the outcome', async (t) => {
  const followUp = { packages: [{ receivedOn: '2027-01-01' }] };
  const saved = { ...register, items: [{ ...older, version: 4, followUp }, newer] };
  show(t, [register, saved]);
  fireEvent.click(await screen.findByRole('button', { name: 'Open over 60 days 1' }));
  fireEvent.click(screen.getByRole('button', { name: 'Return R61' }));
  fireEvent.change(screen.getByLabelText('Expected packages'), { target: { value: '1' } });
  fireEvent.click(screen.getByRole('checkbox', { name: 'Package 1 received' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText('Saved R61 · All received');
  assert.equal(screen.queryByRole('button', { name: 'Return R61' }), null);
});

test('a Viewer can inspect saved receipts without refreshing Flipkart or changing follow-up', async (t) => {
  const followUp = { packages: [{ reference: 'Parcel A' }] };
  const calls = show(t, [{ items: [{ ...older, followUp }] }], true);
  fireEvent.click(await screen.findByRole('button', { name: 'Return R61' }));
  assert.ok(screen.getByText(/Parcel A/));
  assert.equal(screen.queryByLabelText('Expected packages'), null);
  assert.equal(screen.queryByRole('button', { name: 'Mark SPF settled' }), null);
  assert.deepEqual(calls, [['/api/returns/saved', { accountId }]]);
});

test('Returns distinguishes identical seller names and protects edits while leaving or saving', async (t) => {
  const state = initialState('demo', 'unused');
  state.accounts[0].name = 'Warehouse';
  state.accounts.push({ ...state.accounts[0], id: 'flipkart-second' });
  const save = pendingResponse();
  const confirm = t.mock.method(window, 'confirm', () => false);
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/returns/saved') return response(register);
    if (url === '/api/returns/save') return save.promise;
    return response(state);
  });
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Returns' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Return R61' }));
  const seller = screen.getByRole<HTMLInputElement>('combobox', { name: 'Seller account' });
  assert.equal(seller.value, 'Warehouse - flipkart-p');
  fireEvent.change(screen.getByLabelText('Expected packages'), { target: { value: '2' } });
  const leaving = () =>
    window.dispatchEvent(new window.Event('beforeunload', { cancelable: true }));
  assert.equal(leaving(), false);
  fireEvent.click(seller);
  fireEvent.click(screen.getByRole('option', { name: 'Flipkart Warehouse - flipkart-s' }));
  assert.equal(confirm.mock.callCount(), 1);
  assert.equal(seller.value, 'Warehouse - flipkart-p');
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  fireEvent.click(screen.getByRole('button', { name: 'Inventory' }));
  assert.equal(confirm.mock.callCount(), 1);
  assert.ok(screen.getByText('Saving this return…'));
  save.resolve(
    response({
      ...register,
      items: [{ ...older, version: 4, followUp: { packages: [{}, {}] } }, newer],
    }),
  );
  await screen.findByText('Saved R61 · Open');
  assert.equal(leaving(), true);
  fireEvent.click(screen.getByRole('button', { name: 'Inventory' }));
  assert.ok(await screen.findByRole('heading', { name: 'Inventory' }));
});
