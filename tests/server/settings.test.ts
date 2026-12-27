import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { InputError, InventoryService } from '../../src/server/service.js';
import { MarketplaceService } from '../../src/server/marketplace-service.js';
import { isFullyQualifiedPath } from '../../src/server/filesystem-path.js';
import { queryFile, serverFixture as fixture } from '../support/server-fixture.js';

test('live timers keep saved intervals and confirm submissions without reading inventory', async (t) => {
  const f = fixture(t, 'live');
  const pending = new Map<() => void, number>();
  const timers = {
    now: Date.now,
    schedule(run: () => void, delay: number) {
      pending.set(run, delay);
      return () => pending.delete(run);
    },
  };
  const delays = () => [...pending.values()].sort((a, b) => a - b);
  f.service.changeSettings({ tallySeconds: 300, marketplaceSeconds: 500, catalogSeconds: 18_000 });
  f.reopen();
  const marketplaces = new MarketplaceService(f.store, f.folder);
  const intervals = t.mock.method(f.store, 'readPollingIntervals');
  const service = new InventoryService(f.store, { timers, marketplaces });
  try {
    service.start();
    await service.idle();
    assert.deepEqual(delays(), [15_000, 30_000, 300_000, 500_000, 500_000, 18_000_000]);
    service.settings({
      ...f.store.read().settings,
      tallySeconds: 45,
      marketplaceSeconds: 120,
      catalogSeconds: 7200,
    });
    assert.deepEqual(delays(), [15_000, 30_000, 45_000, 120_000, 120_000, 7_200_000]);
    service.changeSettings({ tallySeconds: 90 });
    assert.throws(() => service.changeSettings({ tallySeconds: 4 }), InputError);
    assert.deepEqual(delays(), [15_000, 30_000, 90_000, 120_000, 120_000, 7_200_000]);

    const inventory = t.mock.method(f.store, 'read');
    const stock = t.mock.method(f.store, 'readStockWithoutActivity');
    const marketplace = t.mock.method(f.store, 'readMarketplace');
    const confirm = [...pending.keys()].find((run) => pending.get(run) === 30_000);
    assert.ok(confirm);
    pending.delete(confirm);
    confirm();
    await service.idle();
    assert.equal(marketplace.mock.callCount(), 1);
    assert.equal(inventory.mock.callCount(), 0);
    assert.equal(stock.mock.callCount(), 0);

    const drafts = [...pending.keys()].find((run) => pending.get(run) === 15_000);
    assert.ok(drafts);
    pending.delete(drafts);
    drafts();
    await service.idle();
    assert.equal(stock.mock.callCount(), 1, 'the draft check reads stock without history');
    assert.equal(inventory.mock.callCount(), 0);
    assert.equal(intervals.mock.callCount(), 1, 'only service construction loads the intervals');
    assert.deepEqual(delays(), [15_000, 30_000, 90_000, 120_000, 120_000, 7_200_000]);
  } finally {
    service.stop();
    await service.idle();
    marketplaces.stop();
    await marketplaces.idle();
  }
  assert.equal(pending.size, 0);
});

test('an active refresh uses the last committed interval even after a later save rolls back', async (t) => {
  const f = fixture(t, 'live', {
    timers: { now: () => 0, schedule: () => () => {} },
    createTallyReader: () => ({
      listCompanies: async () => [{ externalId: 'a', name: 'Company A' }],
      readStock: async () => [],
    }),
  });
  f.service.start();
  await f.service.idle();
  const refresh = f.service.refresh();
  const saved = f.service.changeSettings({ tallySeconds: 45 });
  assert.equal(saved.connection.nextPoll, null, 'the running check owns the next deadline');
  queryFile(f.file, (database) => {
    database.exec(`CREATE TRIGGER reject_interval BEFORE UPDATE ON settings
      WHEN NEW.tally_seconds = 90 BEGIN SELECT RAISE(ABORT, 'save rejected'); END`);
  });
  assert.throws(() => f.service.changeSettings({ tallySeconds: 90 }), /save rejected/);
  await refresh;
  const state = f.store.read();
  assert.equal(state.settings.tallySeconds, 45);
  assert.equal(state.connection.nextPoll, new Date(45_000).toISOString());
});

test('changing Tally address requires each company to be refreshed before its stock can be reviewed', async (t) => {
  const f = fixture(t, 'live', {
    createTallyReader: (endpoint) => ({
      async listCompanies() {
        return [
          { externalId: 'a', name: 'Company A' },
          { externalId: 'b', name: 'Company B' },
        ];
      },
      async readStock() {
        return [
          {
            externalId: 'tyre',
            name: 'Tyre',
            unit: 'tyres',
            physical: endpoint.includes(':9001') ? 12 : 4,
          },
        ];
      },
    }),
  });
  await f.service.refresh();
  f.store.update((state) => {
    state.accounts.push({
      id: 'flipkart-primary',
      name: 'Fixture seller',
      marketplace: 'flipkart',
      status: 'not-connected',
    });
    state.listings.push({
      id: 'company-b-listing',
      accountId: 'flipkart-primary',
      sku: 'TEST-TYRE',
      title: 'Test tyre',
      location: 'Test location',
      itemId: 'tally:b:tyre',
      packSize: 1,
      sourceScope: 'company',
      tyreFloor: true,
      packEvidence: 'Fixture metadata',
      verified: true,
      observed: 5,
      observedAt: state.items[0].observedAt,
      policy: 'auto',
      remaining: null,
      paused: false,
      version: 1,
    });
  });
  const initial = f.service.calculate('tally:b', ['company-b-listing']);
  const equivalent = f.service.settings({
    ...initial.settings,
    tallyUrl: 'http://localhost:9000',
    tallySeconds: 45,
  });
  assert.deepEqual(equivalent.items, initial.items);
  assert.deepEqual(equivalent.companies, initial.companies);
  assert.ok(initial.connection.lastChecked);
  assert.equal(equivalent.connection.lastChecked, initial.connection.lastChecked);

  const changed = f.service.settings({
    ...equivalent.settings,
    tallyUrl: 'http://127.0.0.1:9001/',
  });
  assert.equal(changed.connection.lastChecked, null);
  assert.ok(changed.items.every((item) => item.observedAt === null && item.physical === 4));
  assert.ok(changed.companies.every((company) => company.lastSuccess === null));
  assert.deepEqual(changed.listings, initial.listings);
  assert.equal(changed.proposals[0].quantity, 5);
  assert.equal(changed.proposals[0].stale, true);
  f.reopen();
  const partial = await f.service.refresh('tally:a');
  assert.equal(partial.connection.tally, 'online');
  assert.ok(partial.connection.lastChecked);
  assert.equal(partial.items.find((item) => item.companyId === 'tally:a')!.physical, 12);
  assert.equal(partial.items.find((item) => item.companyId === 'tally:b')!.observedAt, null);
  assert.throws(() => f.service.calculate('tally:b', ['company-b-listing']), InputError);
  assert.throws(() => f.service.calculate('tally:b', ['company-b-listing'], true), InputError);
  assert.throws(() => f.service.edit('tally:b', 'company-b-listing', 0), InputError);
  assert.ok(f.service.review('tally:b', ['company-b-listing']).rows[0].problem);
  assert.deepEqual(f.service.snapshot(), partial);

  await f.service.refresh('tally:b');
  const verified = f.service.calculate('tally:b', ['company-b-listing']);
  assert.equal(verified.proposals[0].quantity, 12);
  assert.equal(verified.proposals[0].stale, false);
  assert.equal(f.service.review('tally:b', ['company-b-listing']).rows[0].problem, null);
});

test('malformed settings, unsafe source addresses and invalid intervals leave the saved state intact', (t) => {
  const f = fixture(t);
  const before = f.service.snapshot();
  const settings = before.settings;
  for (const input of [
    null,
    [],
    {},
    { ...settings, tallyUrl: 'https://example.com/' },
    { ...settings, tallyUrl: 'http://user:password@localhost:9000/' },
    { ...settings, tallyUrl: 'http://localhost:9000/path' },
    { ...settings, tallySeconds: '30' },
    { ...settings, tallySeconds: 30.5 },
    { ...settings, marketplaceSeconds: 86_401 },
    { ...settings, catalogSeconds: Number.NaN },
    { ...settings, backupFolder: 'relative-backups' },
    ...(process.platform === 'win32'
      ? [{ ...settings, backupFolder: join(f.folder, 'backups').slice(2) }]
      : []),
    { ...settings, backupFolder: '' },
  ]) {
    assert.throws(() => f.service.settings(input), InputError);
    assert.deepEqual(f.service.snapshot(), before);
  }
});

test(
  'Windows backup locations retain full drive and network share paths',
  { skip: process.platform !== 'win32' },
  () => {
    assert.ok(isFullyQualifiedPath('C:/Backups', true));
    assert.ok(isFullyQualifiedPath('//server/share/Backups', true));
    assert.equal(isFullyQualifiedPath('//server/share/Backups'), false);
    assert.equal(isFullyQualifiedPath('/Backups', true), false);
  },
);

test('equivalent local source addresses preserve drafts and folder validation leaves no probe files', (t) => {
  const f = fixture(t);
  f.service.edit('demo-a', 'listing-1', 1);
  const saved = f.service.snapshot();
  const backupFolder = join(f.folder, 'validated-backups');
  const result = f.service.settings({
    ...saved.settings,
    tallyUrl: 'http://localhost:9000',
    tallySeconds: 86_400,
    marketplaceSeconds: 86_400,
    catalogSeconds: 86_400,
    backupFolder,
  });
  assert.equal(result.settings.tallyUrl, 'http://127.0.0.1:9000/');
  assert.deepEqual(result.proposals, saved.proposals);
  assert.deepEqual(readdirSync(backupFolder), []);
});
test('settings enforce interval minimums and persist immediately without restarting', (t) => {
  const f = fixture(t);
  const settings = f.service.snapshot().settings;
  for (const [key, value] of [
    ['tallySeconds', 4],
    ['marketplaceSeconds', 29],
    ['catalogSeconds', 59],
  ] as const) {
    assert.throws(() => f.service.settings({ ...settings, [key]: value }), InputError);
    assert.deepEqual(f.service.snapshot().settings, settings);
  }
  const changed = {
    ...settings,
    tallySeconds: 5,
    marketplaceSeconds: 30,
    catalogSeconds: 60,
    backupFolder: join(f.folder, 'new-backups'),
  };
  const result = f.service.settings(changed);
  assert.deepEqual(result.settings, { ...changed, tallyUrl: 'http://127.0.0.1:9000/' });
  f.reopen();
  assert.deepEqual(f.service.snapshot().settings, result.settings);
});

test('an unusable backup destination is rejected without replacing saved settings', (t) => {
  const f = fixture(t);
  const original = f.service.snapshot().settings;
  const blockingFile = join(f.folder, 'not-a-directory');
  writeFileSync(blockingFile, 'retained fixture content');
  assert.throws(() => f.service.settings({ ...original, backupFolder: blockingFile }));
  assert.deepEqual(f.service.snapshot().settings, original);
  assert.equal(readFileSync(blockingFile, 'utf8'), 'retained fixture content');
});

test('interval-only changes preserve drafts, while a different source address invalidates them', (t) => {
  const f = fixture(t);
  f.service.edit('demo-a', 'listing-1', 1);
  const settings = f.service.snapshot().settings;
  const intervalsOnly = f.service.settings({ ...settings, tallySeconds: 45 });
  assert.equal(intervalsOnly.proposals[0].stale, false);
  assert.equal(intervalsOnly.proposals[0].quantity, 1);
  const newSource = f.service.settings({
    ...intervalsOnly.settings,
    tallyUrl: 'http://127.0.0.1:9001',
  });
  assert.equal(newSource.proposals[0].stale, true);
  assert.equal(
    newSource.proposals[0].quantity,
    1,
    'changing source preserves the edit for comparison',
  );
  assert.equal(newSource.connection.tally, 'not-checked');
});
