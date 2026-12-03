import assert from 'node:assert/strict';
import test from 'node:test';
import { BillingScreen } from '../../../src/client/screens/BillingScreen.js';
import { initialState } from '../../../src/server/seed.js';
import { fireEvent, render, response, screen, within } from '../../support/client-dom.js';

test('bill search, confirmation and release keep the selected shipment or entire order scope', async (t) => {
  const inventory = initialState('demo', 'unused');
  const scope = { companyId: inventory.companies[0].id, accountId: inventory.accounts[0].id };
  const target = { ...scope, orderItemId: 'line' };
  const order = {
    orderItemId: target.orderItemId,
    orderId: 'order',
    sku: 'PAIR',
    orderDate: '2026-11-28',
    quantity: 2,
  };
  const bill = { id: 'voucher', number: 'SALE-1', date: order.orderDate };
  const rule = {
    ledgerName: 'Sales',
    ledgerId: 'ledger',
    field: 'manual',
    reference: 'orderItemId',
  };
  const requests: { path: string; body: Record<string, unknown> }[] = [];
  let linked: string | undefined;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = url.split('/').at(-1)!;
    if (path === 'workspace')
      return response({ rule, trackingFrom: order.orderDate, report: null });
    if (path === 'coverage') return response({ from: order.orderDate, current: true });
    if (path === 'tracked-refresh') return response({ saved: true });
    if (path === 'tracked-page') {
      const whole = linked === 'whole';
      const saved = { manualBillId: bill.id, linkToken: 'release-' + linked };
      return response({
        page: 1,
        pageSize: 50,
        total: 1,
        hasSnapshot: true,
        orders: [
          {
            ...order,
            status: whole ? 'matched' : 'reserved',
            reason: '',
            canFindBill: !whole,
            billedQuantity: whole ? 2 : linked ? 1 : 0,
            ...(whole && saved),
            shipments: ['shipment-A', 'shipment-B'].map((shipmentId) => ({
              shipmentId,
              quantity: 1,
              bill: linked === shipmentId ? bill : null,
              ...(linked === shipmentId && { ...saved, method: 'seller-confirmed' }),
            })),
          },
        ],
        billed: linked
          ? [{ ...order, bill, method: 'seller-confirmed', ...(!whole && { shipmentId: linked }) }]
          : [],
      });
    }
    const body = JSON.parse(String(init.body));
    requests.push({ path, body });
    if (path === 'find-bill') {
      const units = body.shipmentId ? 2 : 4;
      return response({
        ...order,
        ...(body.shipmentId && { shipmentId: body.shipmentId }),
        reviewId: 'review-' + (body.shipmentId ?? 'whole'),
        ledgerName: rule.ledgerName,
        itemName: 'Tyre',
        unit: 'ea',
        baseUnits: units,
        field: 'manual',
        expectedReference: null,
        bills: [
          {
            ...bill,
            referenceMismatch: false,
            issue: null,
            recordedReference: null,
            lines: [{ itemName: 'Tyre', unit: 'ea', quantity: units }],
          },
        ],
      });
    }
    if (path === 'link-bill') linked = body.shipmentId ?? 'whole';
    else if (path === 'release-bill') linked = undefined;
    else assert.fail('Unexpected request ' + path);
    return response({ saved: true });
  });
  render(
    <BillingScreen
      {...scope}
      inventory={inventory}
      onAccountChange={assert.fail}
      onConnect={assert.fail}
      onSaveMapping={async () => assert.fail()}
    />,
  );
  for (const shipmentId of ['shipment-B', undefined]) {
    fireEvent.click(
      await screen.findByRole('button', { name: 'Find Tally bill' }, { timeout: 5000 }),
    );
    const dialog = within(await screen.findByRole('dialog'));
    const selector = dialog.getByRole<HTMLSelectElement>('combobox', {
      name: 'What does this bill cover?',
    });
    assert.equal(selector.selectedOptions[0].textContent, 'Entire order item · all shipments');
    fireEvent.change(dialog.getByLabelText('Exact Tally bill number'), {
      target: { value: bill.number },
    });
    if (shipmentId) {
      fireEvent.click(dialog.getByRole('button', { name: 'Search bills' }));
      await dialog.findByRole('button', { name: 'Confirm bill link' });
      assert.ok(dialog.getByText('Tyre · 4 ea', { selector: 'td' }));
      fireEvent.change(selector, { target: { value: shipmentId } });
      assert.equal(dialog.queryByRole('button', { name: 'Confirm bill link' }), null);
    }
    fireEvent.click(dialog.getByRole('button', { name: 'Search bills' }));
    const confirm = await dialog.findByRole('button', { name: 'Confirm bill link' });
    assert.ok(dialog.getByText('Tyre · ' + (shipmentId ? 2 : 4) + ' ea', { selector: 'td' }));
    fireEvent.click(confirm);
    if (shipmentId) fireEvent.click(await screen.findByText(/2 shipments · 1 of 2 billed/));
    const release = await screen.findByRole('button', {
      name: shipmentId ? 'Release manual match for shipment ' + shipmentId : 'Release manual match',
    });
    fireEvent.click(release);
    await screen.findByText(/2 shipments · 0 of 2 billed/);
  }
  const find = { ...target, billNumber: bill.number };
  const link = { ...target, billId: bill.id, acceptReferenceMismatch: false };
  const release = { ...target, billId: bill.id };
  assert.deepEqual(requests, [
    { path: 'find-bill', body: find },
    { path: 'find-bill', body: { ...find, shipmentId: 'shipment-B' } },
    {
      path: 'link-bill',
      body: { ...link, shipmentId: 'shipment-B', reviewId: 'review-shipment-B' },
    },
    {
      path: 'release-bill',
      body: { ...release, shipmentId: 'shipment-B', linkToken: 'release-shipment-B' },
    },
    { path: 'find-bill', body: find },
    { path: 'link-bill', body: { ...link, reviewId: 'review-whole' } },
    { path: 'release-bill', body: { ...release, linkToken: 'release-whole' } },
  ]);
});
