import assert from 'node:assert/strict';
import test from 'node:test';
import { fireEvent, render, screen } from '../../support/client-dom.js';
import { ReturnDetails } from '../../../src/client/screens/ReturnDetails.js';
import type { ReturnFollowUp, SavedReturn } from '../../../src/shared/returns.js';

const today = '2027-01-01';
const completed: SavedReturn = {
  returnId: 'R1',
  orderId: 'O1',
  orderItemId: 'I1',
  type: 'customer_return',
  status: 'completed',
  createdDate: '2026-12-29T18:45:00Z',
  quantity: 4,
  checkedAt: '2026-12-31T09:45:00Z',
  version: 1,
};
const partial = [{ receivedOn: '2026-12-30', reference: 'Bag A' }, {}];

function show(
  row: SavedReturn,
  options: { readOnly?: boolean; busy?: boolean; fail?: boolean } = {},
) {
  const saves: ReturnFollowUp[] = [];
  const dirty: boolean[] = [];
  const props = {
    today,
    readOnly: !!options.readOnly,
    busy: !!options.busy,
    onDirty: (value: boolean) => dirty.push(value),
    onSave: async (next: ReturnFollowUp) => {
      saves.push(next);
      return !options.fail;
    },
  };
  const view = render(<ReturnDetails key={row.version} row={row} {...props} />);
  function showSaved() {
    const updated = { ...row, version: row.version + 1, followUp: saves.at(-1) };
    view.rerender(<ReturnDetails key={updated.version} row={updated} {...props} />);
  }
  return { saves, dirty, showSaved };
}

function click(name: string) {
  fireEvent.click(screen.getByRole('button', { name }));
}

function change(input: HTMLElement, value: string) {
  fireEvent.change(input, { target: { value } });
}

test('using the original count fills an editable draft without confirming receipt', () => {
  const { saves, showSaved } = show({ ...completed, originalPackageCount: 4, originalQuantity: 4 });
  click('Use original count (4)');
  assert.equal(saves.length, 0);
  assert.equal(screen.getAllByRole('checkbox').length, 4);
  change(screen.getByLabelText('Expected packages'), '2');
  click('Save changes');
  assert.deepEqual(saves, [{ packages: [{}, {}] }]);
  showSaved();
  assert.equal(screen.queryByText('Use original count (4)'), null);
  assert.equal(screen.getByLabelText<HTMLInputElement>('Expected packages').value, '2');
});

test('a partial return cannot adopt the full shipment count', () => {
  show({ ...completed, originalPackageCount: 4, originalQuantity: 5 });
  assert.equal(screen.queryByText('Use original count (4)'), null);
  assert.equal(screen.getByLabelText<HTMLInputElement>('Expected packages').value, '');
});

test('closing before pickup requires a reason and reopening preserves the package reference and claim', () => {
  const followUp: ReturnFollowUp = {
    packages: [{ reference: 'A' }, {}],
    claim: { status: 'raised' },
  };
  const { saves, showSaved } = show({
    ...completed,
    type: 'courier_return',
    shipmentStatus: 'delivered',
    followUp,
  });
  click('Cancelled before pickup');
  const reason = screen.getByLabelText('How did you verify the cancellation?');
  change(reason, '   ');
  click('Close without receipt');
  assert.deepEqual(saves, []);
  change(reason, '  Confirmed with dispatch  ');
  click('Close without receipt');
  assert.deepEqual(saves, [{ ...followUp, beforePickupReason: 'Confirmed with dispatch' }]);
  showSaved();
  assert.ok(screen.getByText('Confirmed with dispatch'));
  click('Reopen follow-up');
  assert.deepEqual(saves[1], followUp);
});

test('editing a claim keeps a verified pre-pickup cancellation distinct from an API cancellation', () => {
  const { saves } = show({
    ...completed,
    type: 'courier_return',
    shipmentStatus: 'delivered',
    followUp: { beforePickupReason: 'Checked dispatch' },
  });
  change(screen.getByLabelText('SPF claim status'), 'raised');
  click('Save changes');
  assert.deepEqual(saves, [
    { beforePickupReason: 'Checked dispatch', claim: { status: 'raised' } },
  ]);
});

test('a completed return starts without a package count and retains partial edits after a failed save', () => {
  const { saves, dirty } = show(completed, { fail: true });
  const count = screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Expected packages' });
  assert.equal(count.value, '');
  assert.equal(screen.queryByRole('checkbox'), null);
  assert.equal(screen.queryByText('Resolve cancellation'), null);
  for (const invalid of ['0', '2.5', '101']) {
    change(count, invalid);
    assert.match(screen.getByRole('alert').textContent ?? '', /1 to 100/);
    click('Save changes');
  }
  change(count, '2');
  assert.equal(screen.getAllByRole('checkbox').length, 2);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Package 2 received' }));
  const date = screen.getByLabelText<HTMLInputElement>('Package 2 receipt date (India)');
  assert.equal(date.value, today);
  assert.equal(date.min, '2026-12-30');
  assert.equal(date.max, today);
  for (const invalid of ['', '2026-12-29', '2027-01-02']) {
    change(date, invalid);
    fireEvent.submit(date.form!);
  }
  assert.deepEqual(saves, []);
  change(date, '2026-12-30');
  change(screen.getByLabelText('Package 2 tracking or label (optional)'), '  Box B  ');
  click('Save changes');
  assert.deepEqual(saves, [{ packages: [{}, { receivedOn: '2026-12-30', reference: 'Box B' }] }]);
  assert.equal(date.value, '2026-12-30');
  assert.equal(dirty.at(-1), true);
  assert.equal(screen.queryByText('Mark SPF settled'), null);
  click('Discard changes');
  assert.equal(count.value, '');
  assert.equal(dirty.at(-1), false);
});

test('saving all packages closes follow-up and a mistaken receipt can be unchecked to reopen it', () => {
  const { saves, dirty, showSaved } = show({ ...completed, followUp: { packages: partial } });
  fireEvent.click(screen.getByRole('checkbox', { name: 'Package 2 received' }));
  assert.match(screen.getByRole('status').textContent ?? '', /Save to close/);
  click('Save changes');
  assert.deepEqual(saves, [{ packages: [partial[0], { receivedOn: today }] }]);
  showSaved();
  assert.equal(dirty.at(-1), false);
  assert.equal(screen.queryByText('Mark SPF settled'), null);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Package 1 received' }));
  assert.match(screen.getByRole('status').textContent ?? '', /Save to reopen/);
  click('Save changes');
  assert.deepEqual(saves[1], { packages: [{ reference: 'Bag A' }, { receivedOn: today }] });
});

test('reducing the count cannot silently drop a saved receipt or a newly typed label', () => {
  const { saves } = show({
    ...completed,
    followUp: { packages: [{}, { receivedOn: today }] },
  });
  const count = screen.getByRole('spinbutton');
  change(count, '1');
  assert.match(screen.getByRole('alert').textContent ?? '', /Keep at least 2/);
  assert.equal(
    screen.getByRole<HTMLInputElement>('checkbox', { name: 'Package 2 received' }).checked,
    true,
  );
  click('Save changes');
  change(count, '3');
  change(screen.getByLabelText('Package 3 tracking or label (optional)'), 'Bag C');
  change(count, '2');
  assert.match(screen.getByRole('alert').textContent ?? '', /Keep at least 3/);
  assert.ok(screen.getByDisplayValue('Bag C'));
  click('Save changes');
  assert.deepEqual(saves, []);
});

test('an owner can record an approved claim and prices without guessing a parcel count', () => {
  const { saves, showSaved } = show(completed);
  change(screen.getByLabelText('SPF claim status'), 'approved');
  change(screen.getByLabelText('Claim ID'), ' Claim 9 ');
  change(screen.getByLabelText('Submission date (India)'), '2026-12-31');
  change(screen.getByLabelText('Next follow-up (India)'), '2027-01-03');
  change(screen.getByLabelText('Item selling price (₹)'), '10000.50');
  const payout = screen.getByLabelText('Order payout (₹)');
  for (const value of ['-1', '1e4', '1.091']) {
    change(payout, value);
    click('Save changes');
    assert.deepEqual(saves, []);
  }
  change(payout, '8500');
  assert.ok(screen.getByText(/Payment pending/));
  click('Save changes');
  assert.deepEqual(saves, [
    {
      claim: {
        status: 'approved',
        id: 'Claim 9',
        submittedOn: '2026-12-31',
        nextFollowUpOn: '2027-01-03',
      },
      orderPayoutPaise: 850000,
      manualSellingPricePaise: 1000050,
    },
  ]);
  showSaved();
  change(screen.getByLabelText('Expected packages'), '1');
  fireEvent.click(screen.getByRole('checkbox', { name: 'Package 1 received' }));
  click('Save changes');
  assert.deepEqual(saves[1], { ...saves[0], packages: [{ receivedOn: today }] });
});

test('SPF settlement needs a valid date and reopening keeps payment, claim and receipts', () => {
  const { saves, dirty, showSaved } = show({
    ...completed,
    sellingPricePaise: 1000000,
    followUp: {
      packages: partial,
      claim: { status: 'raised', id: 'Claim 9', nextFollowUpOn: today },
    },
  });
  assert.equal(screen.queryByLabelText('Item selling price (₹)'), null);
  assert.ok(screen.getByText(/10,000.00/));
  change(screen.getByLabelText('SPF claim status'), 'settled');
  assert.equal(dirty.at(-1), true);
  click('Discard changes');
  assert.equal(dirty.at(-1), false);
  change(screen.getByLabelText('SPF claim status'), 'settled');
  const date = screen.getByLabelText<HTMLInputElement>('Settlement date (India)');
  assert.equal(date.value, today);
  for (const invalid of ['2027-01-02', '']) {
    change(date, invalid);
    click('Confirm SPF settlement');
    assert.deepEqual(saves, []);
  }
  change(date, '2026-12-31');
  change(screen.getByLabelText('SPF payment (₹)'), '6000.05');
  click('Confirm SPF settlement');
  const details = {
    id: 'Claim 9',
    nextFollowUpOn: today,
    settledOn: '2026-12-31',
    amountPaise: 600005,
  };
  assert.deepEqual(saves, [{ packages: partial, claim: { ...details, status: 'settled' } }]);
  showSaved();
  assert.ok(screen.getByLabelText('Package 2 received'));
  change(screen.getByLabelText('SPF claim status'), 'under_review');
  assert.ok(screen.getByText(/Previous settlement.*6,000.05/));
  click('Reopen claim');
  assert.deepEqual(saves[1], { packages: partial, claim: { ...details, status: 'under_review' } });
});

test('a seller can record just a badge and settle a damaged item after all packages arrived', () => {
  const packages = [{ receivedOn: today }];
  const { saves, showSaved } = show({ ...completed, followUp: { packages } });
  change(screen.getByLabelText('SPF claim status'), 'rejected');
  click('Save changes');
  assert.deepEqual(saves[0], { packages, claim: { status: 'rejected' } });
  showSaved();
  change(screen.getByLabelText('SPF claim status'), 'settled');
  click('Confirm SPF settlement');
  assert.deepEqual(saves[1], { packages, claim: { status: 'settled', settledOn: today } });
});

test('a seller can stop and resume a rejected claim without deleting the reminder or the claim', () => {
  const claim = { status: 'rejected' as const, id: 'C-1', nextFollowUpOn: today };
  const { saves, showSaved } = show({ ...completed, followUp: { claim } });
  const toggle = () =>
    fireEvent.click(screen.getByLabelText('Stop following up on this rejection'));
  toggle();
  click('Save changes');
  assert.deepEqual(saves[0], { claim: { ...claim, rejectionClosed: true } });
  showSaved();
  toggle();
  click('Save changes');
  assert.deepEqual(saves[1], { claim });
});

test('a corrected submission date cannot leave a hidden invalid reminder blocking settlement', () => {
  const claim = { status: 'raised' as const, nextFollowUpOn: '2026-12-30' };
  const { saves } = show({ ...completed, followUp: { claim } });
  change(screen.getByLabelText('Submission date (India)'), today);
  change(screen.getByLabelText('SPF claim status'), 'settled');
  click('Confirm SPF settlement');
  assert.deepEqual(saves, []);
  assert.match(screen.getByRole('alert').textContent ?? '', /on or after submission/);
  change(screen.getByLabelText(/Next follow-up/), '');
  click('Confirm SPF settlement');
  assert.deepEqual(saves, [{ claim: { status: 'settled', submittedOn: today, settledOn: today } }]);
});

test('settling and reopening a claim keep a prior cancellation decision', () => {
  const { saves, showSaved } = show({
    ...completed,
    status: 'cancelled',
    followUp: { cancellationResolved: true },
  });
  change(screen.getByLabelText('SPF claim status'), 'settled');
  click('Confirm SPF settlement');
  assert.equal(saves[0].cancellationResolved, true);
  showSaved();
  change(screen.getByLabelText('SPF claim status'), 'under_review');
  click('Reopen claim');
  assert.equal(saves[1].cancellationResolved, true);
});

test('Flipkart cancellation needs an explicit decision even without a confirmed package count', () => {
  const { saves, showSaved } = show({ ...completed, status: 'cancelled' });
  assert.deepEqual(saves, []);
  click('Resolve cancellation');
  assert.deepEqual(saves, [{ cancellationResolved: true }]);
  showSaved();
  assert.ok(screen.getByText('Cancellation resolved'));
  assert.equal(screen.queryByRole('spinbutton'), null);
  click('Reopen follow-up');
  assert.deepEqual(saves[1], {});
});

test('Viewers see saved package and settlement details without editing or reopening controls', () => {
  show(
    {
      ...completed,
      followUp: {
        packages: partial,
        claim: { status: 'settled', settledOn: today, id: 'Claim 9', amountPaise: 600000 },
        manualSellingPricePaise: 1000000,
        orderPayoutPaise: 850000,
      },
    },
    { readOnly: true },
  );
  assert.ok(screen.getByText(/Received .*Bag A/));
  assert.ok(screen.getByText(/No receipt recorded/));
  assert.ok(screen.getByText(/Claim 9/));
  assert.ok(screen.getByText(/10,000.00/));
  assert.ok(screen.getByText(/8,500.00/));
  assert.ok(screen.getByText(/6,000.00/));
  for (const role of ['spinbutton', 'checkbox', 'textbox', 'button']) {
    assert.equal(screen.queryByRole(role), null);
  }
});
