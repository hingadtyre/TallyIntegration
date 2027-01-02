import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import {
  FlipkartBillingError,
  type FlipkartBillingClient,
} from '../../src/adapters/flipkart-billing.js';
import { saveCutover } from '../../src/hosted/cutover.js';
import { createApp } from '../../src/server/http.js';
import { InventoryService } from '../../src/server/service.js';
import {
  claimDue,
  followUpStatus,
  isOverdue,
  pendingClaim,
  type ReturnObservation,
  type ReturnRegister,
} from '../../src/shared/returns.js';
import { fixture } from '../support/mapped-inventory.js';
import { close, deferred, listen, queryFile } from '../support/server-fixture.js';

const now = '2026-12-31T18:40:00.000Z'; // 1 January, just after midnight in India.
const item: ReturnObservation = {
  returnId: 'r1',
  orderId: 'o1',
  orderItemId: 'i1',
  type: 'customer_return',
  status: 'created',
  createdDate: '2026-12-10T19:00:00.000Z',
  quantity: 1,
};
const saved = '/api/returns/saved';
const refresh = '/api/returns/refresh';
const save = '/api/returns/save';

function workspace(t: TestContext, readReturnHistory: FlipkartBillingClient['readReturnHistory']) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(now) });
  return fixture(t, 'live', {
    tally: () => assert.fail('Returns should not read Tally'),
    orders: {
      readOrders: () => assert.fail('Returns should not run bill matching'),
      readReturnHistory,
    },
  });
}

test('Returns HTTP uses the selected seller and inclusive Indian days without a Tally setup', async (t) => {
  const calls: string[][] = [];
  const f = workspace(t, async (token, from, to) => {
    calls.push([token, from, to]);
    return [{ ...item, sellerId: token }];
  });
  const first = await f.add();
  const second = await f.add('seller-b');
  const inventory = new InventoryService(f.store, { marketplaces: f.service });
  const app = createApp(inventory, f.folder, undefined, undefined, f.service);
  const address = await listen(app);
  t.after(async () => {
    await close(app);
    await inventory.idle();
  });
  const post = (path: string, body: object = {}) =>
    fetch(address + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Stockbridge-Request': '1' },
      body: JSON.stringify({ accountId: first.id, ...body }),
    });
  const before = f.store.read();
  assert.deepEqual(before.companies, []);
  assert.deepEqual(await (await post(saved)).json(), { items: [] });
  assert.equal((await post(refresh, { accountId: 'missing' })).status, 404);
  for (const range of [
    { from: '2026-12-01' },
    { from: '2026-02-30', to: '2026-03-01' },
    { from: '2026-12-12', to: '2026-12-11' },
    { from: '2026-01-01', to: '2027-01-01' },
    { from: '2027-01-01', to: '2027-01-02' },
  ])
    assert.equal((await post(refresh, range)).status, 400);
  assert.deepEqual(calls, []);
  const result = (await (await post(refresh)).json()) as ReturnRegister;
  assert.deepEqual(result.lastCheck, { from: '2026-01-02', to: '2027-01-01', checkedAt: now });
  assert.equal(result.items[0].sellerId, 'seller-a');
  const day = '2026-12-11';
  const other = await post(refresh, { accountId: second.id, from: day, to: day });
  assert.equal((await other.json()).items[0].sellerId, 'seller-b');
  const edit = {
    returnId: 'r1',
    version: 1,
    checkedAt: now,
    followUp: { packages: [{ receivedOn: day }] },
  };
  assert.equal((await post(save, { ...edit, checkedAt: '2026-12-12T00:00:00Z' })).status, 409);
  assert.equal((await post(save, edit)).status, 200);
  assert.equal((await post(save, edit)).status, 409);
  const firstRow = (await (await post(saved)).json()).items[0];
  assert.equal(followUpStatus(firstRow), 'received');
  const secondRow = (await (await post(saved, { accountId: second.id })).json()).items[0];
  assert.equal(secondRow.followUp, undefined);
  assert.deepEqual(calls, [
    ['seller-a', '2026-01-01T18:30:00.000Z', now],
    ['seller-b', '2026-12-10T18:30:00.000Z', '2026-12-11T18:29:59.999Z'],
  ]);
  assert.deepEqual(f.store.read(), before);
  assert.deepEqual(f.store.readBilling(), { rules: [], links: [] });
  assert.deepEqual(f.writes, []);
});

test('failed or conflicting checks keep the last complete results and missing returns keep receipts', async (t) => {
  const original = {
    ...item,
    sellerId: 'A',
    sku: 'TYRE',
    replacement: true,
    sellingPricePaise: 925_055,
  };
  let rows: ReturnObservation[] | undefined = [original];
  const f = workspace(t, async () => {
    if (!rows) throw new Error('provider failure');
    return rows;
  });
  const { id: accountId } = await f.add('shop', null);
  const scope = { accountId };
  const command = f.service.returnsCommand.bind(f.service);
  await command(refresh, scope);
  await command(save, {
    ...scope,
    returnId: item.returnId,
    version: 1,
    checkedAt: now,
    followUp: {
      packages: [{ receivedOn: '2026-12-11' }, {}],
      claim: { status: 'raised', id: 'SPF-12', nextFollowUpOn: '2027-01-12' },
      orderPayoutPaise: 810_000,
    },
  });
  const before = await command(saved, scope);
  rows = undefined;
  await assert.rejects(command(refresh, scope), { status: 502 });
  for (rows of [[{ ...item, sellerId: 'B' }], [{ ...item, orderItemId: 'other' }], [item, item]])
    await assert.rejects(command(refresh, scope), { status: 409 });
  assert.deepEqual(await command(saved, scope), before);
  rows = [];
  const outside = await command(refresh, { ...scope, from: '2026-12-10', to: '2026-12-10' });
  assert.deepEqual(outside.items, before.items);
  const missing = await command(refresh, { ...scope, from: '2026-12-11', to: '2026-12-11' });
  assert.deepEqual(missing.items[0], { ...before.items[0], missing: true, version: 3 });
  rows = [{ ...item, status: 'completed' }];
  const found = await command(refresh, scope);
  assert.deepEqual(found.items[0], { ...before.items[0], status: 'completed', version: 4 });
  assert.equal(followUpStatus(found.items[0]), 'open');
});

test('a return seller mismatch fails before replacing verified credentials', async (t) => {
  const expected: (string | null | undefined)[] = [];
  const f = workspace(t, async (_token, _start, _end, seller) => {
    expected.push(seller);
    return [{ ...item, sellerId: 'A' }];
  });
  const { id: accountId } = await f.add('first', null);
  await f.service.returnsCommand(refresh, { accountId });
  const first = await f.service.returnsCommand(saved, { accountId });
  f.remote.set(
    'second',
    f.remote.get('first')!.map((listing) => ({ ...listing, sellerId: 'B' })),
  );
  await assert.rejects(
    f.service.changeConnection({
      accountId,
      action: 'connect',
      applicationId: 'second',
      applicationSecret: 'test-only',
    }),
    /different seller.*Saved access has not changed/,
  );
  assert.equal(f.credentials.get(accountId), 'first');
  assert.deepEqual(await f.service.returnsCommand(saved, { accountId }), first);
  await f.service.returnsCommand(refresh, { accountId });
  assert.deepEqual(expected, [null, 'A']);
});

test('return refresh errors give owners return-specific recovery steps without losing history', async (t) => {
  let status = 200;
  const f = workspace(t, async () => {
    if (status !== 200) throw new FlipkartBillingError('billing review message', status);
    return [item];
  });
  const { id: accountId } = await f.add();
  await f.service.returnsCommand(refresh, { accountId });
  const first = await f.service.returnsCommand(saved, { accountId });
  status = 403;
  await assert.rejects(
    f.service.returnsCommand(refresh, { accountId }),
    /permissions in Marketplaces/,
  );
  status = 429;
  await assert.rejects(f.service.returnsCommand(refresh, { accountId }), {
    status: 429,
    message: /refreshing returns/,
  });
  status = 503;
  await assert.rejects(f.service.returnsCommand(refresh, { accountId }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /Saved returns are unchanged/);
    assert.doesNotMatch(error.message, /billing review/);
    assert.ok(error.cause instanceof FlipkartBillingError);
    assert.equal(error.cause.httpStatus, 503);
    return true;
  });
  assert.deepEqual(await f.service.returnsCommand(saved, { accountId }), first);
});

test('package receipts and SPF use seller evidence independently of Flipkart completion', async (t) => {
  const f = workspace(t, async () => [
    { ...item, status: 'completed', shipmentStatus: 'delivered' },
  ]);
  const { id: accountId } = await f.add();
  const first = await f.service.returnsCommand(refresh, { accountId });
  assert.equal(followUpStatus(first.items[0]), 'open');
  assert.equal(isOverdue(first.items[0], '2027-02-09'), false);
  assert.equal(isOverdue(first.items[0], '2027-02-10'), true);
  const edit = (version: number, followUp: object) =>
    f.service.returnsCommand(save, {
      accountId,
      returnId: 'r1',
      version,
      checkedAt: now,
      followUp,
    });
  const settlement = { date: '2026-12-20', reference: 'SPF-25' };
  const received = { reference: 'parcel', receivedOn: '2026-12-11' };
  for (const invalid of [
    { packages: [] },
    { packages: Array(101).fill({}) },
    { packages: [{ reference: 'x'.repeat(101) }] },
    { packages: [{ receivedOn: '2026-12-10' }] },
    { packages: [{ receivedOn: '2027-01-02' }] },
    { packages: [{ state: 'delivered' }] },
    { settlement: { reference: 'no date' } },
    { cancellationResolved: true },
    { claim: { status: 'raised' }, settlement },
    { claim: { status: 'toString' } },
    { claim: { status: 'raised', id: 'a'.repeat(101) } },
    { claim: { status: 'raised', reference: 'unknown field' } },
    { claim: { status: 'raised', submittedOn: '2026-12-10' } },
    { claim: { status: 'raised', submittedOn: '2027-01-02' } },
    { claim: { status: 'raised', nextFollowUpOn: '2027-02-29' } },
    { claim: { status: 'raised', submittedOn: '2026-12-13', nextFollowUpOn: '2026-12-12' } },
    { claim: { status: 'settled' } },
    { claim: { status: 'settled', settledOn: '2027-01-02' } },
    { claim: { status: 'settled', submittedOn: '2026-12-13', settledOn: '2026-12-12' } },
    { claim: { status: 'settled', settledOn: '2026-12-20', amountPaise: -1 } },
    { claim: { status: 'raised', amountPaise: 100 } },
    { claim: { status: 'approved', rejectionClosed: true } },
    { claim: { status: 'rejected', rejectionClosed: 'yes' } },
    { manualSellingPricePaise: 10.5 },
    { orderPayoutPaise: '1100' },
    { orderPayoutPaise: 1e12 },
  ])
    await assert.rejects(edit(1, invalid), { status: 400 });
  const partial = await edit(1, { packages: [{}, received] });
  assert.equal(followUpStatus(partial.items[0]), 'open');
  await assert.rejects(edit(2, { packages: [{}] }), /receipts/);
  const settled = await edit(2, { packages: [{}, received], settlement });
  assert.equal(followUpStatus(settled.items[0]), 'spf');
  assert.deepEqual(settled.items[0].followUp?.claim, {
    status: 'settled',
    settledOn: settlement.date,
    id: settlement.reference,
  });
  assert.equal(isOverdue(settled.items[0], '2027-02-10'), false);
  const corrected = await edit(3, { packages: [received, received] });
  assert.equal(followUpStatus(corrected.items[0]), 'received');
  const reopened = await edit(4, { packages: [received, {}] });
  assert.equal(followUpStatus(reopened.items[0]), 'open');
});

test('a claim on received goods keeps the order prices and payment details when reopened', async (t) => {
  let observation = item;
  const f = workspace(t, async () => [observation]);
  const { id: accountId } = await f.add();
  await f.service.returnsCommand(refresh, { accountId });
  const edit = (version: number, followUp: object) =>
    f.service.returnsCommand(save, {
      accountId,
      returnId: item.returnId,
      version,
      checkedAt: now,
      followUp,
    });
  const details = {
    packages: [{ receivedOn: '2026-12-14' }],
    manualSellingPricePaise: 850_090,
    orderPayoutPaise: 0,
  };
  const claim = {
    id: 'SPF-36',
    status: 'approved',
    submittedOn: '2026-12-14',
    nextFollowUpOn: '2027-01-06',
  };
  const approved = await edit(1, { ...details, claim: { ...claim, id: '  SPF-36 ' } });
  assert.deepEqual(approved.items[0].followUp, { ...details, claim });
  assert.equal(followUpStatus(approved.items[0]), 'received');
  assert.equal(pendingClaim(approved.items[0]), true);
  assert.equal(claimDue(approved.items[0], '2027-03-01'), true);
  assert.equal(isOverdue(approved.items[0], '2027-03-01'), false);

  observation = { ...item, sellingPricePaise: 872_500 };
  const priced = await f.service.returnsCommand(refresh, { accountId });
  assert.equal(priced.items[0].sellingPricePaise, 872_500);
  assert.deepEqual(priced.items[0].followUp, { ...details, claim });

  const payment = { ...claim, status: 'settled', settledOn: '2027-01-01', amountPaise: 300_015 };
  const settled = await edit(3, { ...details, claim: payment });
  assert.equal(followUpStatus(settled.items[0]), 'received');
  assert.equal(pendingClaim(settled.items[0]), false);
  const reopened = { ...details, claim: { ...payment, status: 'under_review' } };
  await edit(4, reopened);
  const stored = await f.service.returnsCommand(saved, { accountId });
  assert.deepEqual(stored.items[0].followUp, reopened);
  assert.equal(followUpStatus(stored.items[0]), 'received');
  assert.equal(pendingClaim(stored.items[0]), true);
});

test('stopping a rejected claim leaves a missing package overdue and retains the reminder for reopening', async (t) => {
  const f = workspace(t, async () => [item]);
  const { id: accountId } = await f.add();
  await f.service.returnsCommand(refresh, { accountId });
  const claim = { status: 'rejected', id: 'SPF-19', nextFollowUpOn: '2027-01-01' };
  const edit = async (version: number, rejectionClosed: boolean) =>
    (
      await f.service.returnsCommand(save, {
        accountId,
        returnId: item.returnId,
        checkedAt: now,
        version,
        followUp: { packages: [{}], claim: { ...claim, rejectionClosed } },
      })
    ).items[0];
  const stopped = await edit(1, true);
  assert.equal(isOverdue(stopped, '2027-03-01'), true);
  assert.equal(pendingClaim(stopped), false);
  assert.equal(claimDue(stopped, '2027-03-01'), false);
  const reopened = await edit(2, false);
  assert.deepEqual(reopened.followUp?.claim, claim);
  assert.equal(claimDue(reopened, '2027-03-01'), true);
});

test('separate return requests for one order item keep their own package counts and receipts', async (t) => {
  const repeat = { ...item, returnId: 'r2' };
  const f = workspace(t, async () => [item, repeat]);
  const { id: accountId } = await f.add();
  await f.service.returnsCommand(refresh, { accountId });
  const packages = Array.from({ length: 100 }, () => ({}));
  packages[0] = { reference: 'x'.repeat(100), receivedOn: '2027-01-01' };
  await f.service.returnsCommand(save, {
    accountId,
    returnId: repeat.returnId,
    version: 1,
    checkedAt: now,
    followUp: { packages },
  });
  const results = await f.service.returnsCommand(refresh, { accountId });
  assert.equal(results.items.length, 2);
  assert.equal(
    results.items.find((entry) => entry.returnId === item.returnId)?.followUp,
    undefined,
  );
  const updated = results.items.find((entry) => entry.returnId === repeat.returnId);
  assert.deepEqual(updated?.followUp?.packages, packages);
});

test('a delivered courier cancellation stays separate from receipts and reopens on correction', async (t) => {
  let record: ReturnObservation = {
    ...item,
    type: 'courier_return',
    status: 'completed',
    shipmentStatus: 'delivered',
    originalPackageCount: 2,
    originalQuantity: 1,
    fsn: 'VTETEST123456789',
  };
  const f = workspace(t, async () => [record]);
  const { id: accountId } = await f.add();
  const latest = () => f.service.returnsCommand(refresh, { accountId });
  const edit = (version: number, followUp: object) =>
    f.service.returnsCommand(save, {
      accountId,
      returnId: item.returnId,
      checkedAt: now,
      version,
      followUp,
    });
  const details = {
    packages: [{ reference: 'label' }, {}],
    claim: { status: 'raised', id: 'SPF-2' },
    orderPayoutPaise: 75000,
  };
  const resolution = { ...details, beforePickupReason: 'Verified at dispatch' };
  await latest();
  await assert.rejects(edit(1, { beforePickupReason: '  ' }), { status: 400 });
  await assert.rejects(edit(1, { ...resolution, packages: [{ receivedOn: '2026-12-31' }] }), {
    status: 400,
  });
  await edit(1, details);
  await assert.rejects(edit(2, { ...resolution, packages: [{}, {}] }), /separately/);
  await assert.rejects(edit(2, { ...resolution, claim: undefined }), /separately/);
  await edit(2, resolution);
  const [closed] = (await latest()).items;
  assert.equal(followUpStatus(closed), 'cancelled');
  assert.equal(closed.status, 'completed');
  assert.deepEqual(closed.followUp, resolution);
  assert.equal(closed.originalPackageCount, 2);
  await assert.rejects(edit(4, { packages: details.packages }), /separately/);
  assert.equal(followUpStatus((await edit(4, details)).items[0]), 'open');
  await edit(5, resolution);
  record = { ...record, status: 'created', shipmentStatus: 'in_transit' };
  const [reopened] = (await latest()).items;
  assert.equal(followUpStatus(reopened), 'open');
  assert.deepEqual(reopened.followUp, details);
  await assert.rejects(edit(7, resolution), { status: 400 });
  record = { ...record, status: 'completed', shipmentStatus: 'delivered' };
  await latest();
  await edit(8, { ...details, packages: [{ receivedOn: '2026-12-31' }, {}] });
  await assert.rejects(edit(9, resolution), /correct any receipts/);
});

test('a cancelled return needs explicit resolution and reopens if Flipkart reinstates it', async (t) => {
  let status: ReturnObservation['status'] = 'cancelled';
  const f = workspace(t, async () => [{ ...item, type: 'courier_return', status }]);
  const { id: accountId } = await f.add();
  const latest = () => f.service.returnsCommand(refresh, { accountId });
  assert.equal(followUpStatus((await latest()).items[0]), 'open');
  const resolve = (followUp: object) =>
    f.service.returnsCommand(save, {
      accountId,
      returnId: 'r1',
      version: 1,
      checkedAt: now,
      followUp,
    });
  await assert.rejects(
    resolve({ cancellationResolved: true, packages: [{ receivedOn: '2026-12-15' }] }),
    { status: 400 },
  );
  const payment = { status: 'settled', settledOn: '2026-12-20' };
  const cancelled = await resolve({ cancellationResolved: true, claim: payment });
  assert.equal(followUpStatus(cancelled.items[0]), 'cancelled');
  const reopened = await f.service.returnsCommand(save, {
    accountId,
    returnId: 'r1',
    version: 2,
    checkedAt: now,
    followUp: { cancellationResolved: true, claim: { ...payment, status: 'under_review' } },
  });
  assert.equal(followUpStatus(reopened.items[0]), 'cancelled');
  assert.equal(pendingClaim(reopened.items[0]), true);
  status = 'created';
  assert.equal(followUpStatus((await latest()).items[0]), 'open');
  status = 'cancelled';
  assert.equal(followUpStatus((await latest()).items[0]), 'open');
});

test('a seller verification change during a return read discards the response', async (t) => {
  const entered = deferred();
  const release = deferred();
  const f = workspace(t, async () => {
    entered.resolve();
    await release.promise;
    return [item];
  });
  const { id: accountId } = await f.add();
  const pending = f.service.returnsCommand(refresh, { accountId });
  await entered.promise;
  f.service.invalidate(accountId);
  release.resolve();
  await assert.rejects(pending, /verification changed/);
  queryFile(f.file, (db) => saveCutover(db, f.store.read()));
  await assert.rejects(f.service.returnsCommand(save, { accountId }), { status: 409 });
  assert.deepEqual(await f.service.returnsCommand(saved, { accountId }), { items: [] });
});
