import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createBackup } from '../../src/server/backups.js';
import { inspectPilotBackup, restorePilotBackup } from '../../src/server/restore.js';
import { initialState } from '../../src/server/seed.js';
import { Store } from '../../src/server/store.js';
import { writeSnapshot } from '../../src/server/storage/records.js';
import { createSchema } from '../../src/server/storage/schema.js';
import {
  blankLine,
  blankQuotation,
  emptyProfile,
  quotationTotal,
  quotationProblem,
  type Quotation,
} from '../../src/shared/quotation.js';
import { queryFile, serverFixture, storageFixture } from '../support/server-fixture.js';

const companyId = 'demo-a';
const profile = { ...emptyProfile, name: 'Sample' };
const shipping = { ...blankLine('Shipping'), pricePending: true };
const tyre = { ...blankLine('Tyre'), price: '5000' };
const details = { ...blankQuotation(''), lines: [tyre, shipping] };

test('pending prices leave rounded amounts, incomplete lines and overflow checks intact', () => {
  const fractional = { ...tyre, quantity: '0.125', price: '1.00' };
  const offer = { ...details, lines: [fractional, fractional, shipping] };
  assert.deepEqual(quotationTotal(offer), { label: 'Subtotal excluding shipping', paise: 26 });
  assert.equal(quotationTotal({ ...offer, alternatives: true }), null);
  const alsoShipping = { ...tyre, description: '  SHIPPING ' };
  assert.deepEqual(quotationTotal({ ...details, lines: [alsoShipping, shipping] }), {
    label: 'Subtotal of priced items',
    paise: 500000,
  });
  offer.lines[0] = { ...tyre, price: '' };
  assert.equal(quotationTotal(offer)?.paise, null);
  assert.match(quotationProblem(offer, '2026-12-25'), /row 1/);
  const large = { ...tyre, quantity: '999999.999', price: '9999999.99' };
  const overflow = { ...details, lines: [...Array.from({ length: 10 }, () => large), shipping] };
  assert.equal(quotationTotal(overflow)?.paise, null);
  assert.match(quotationProblem(overflow, '2026-12-25'), /too large/);
  assert.equal(quotationProblem({ ...overflow, alternatives: true }, '2026-12-25'), '');
});

async function workspace(t: TestContext) {
  const fixture = serverFixture(t);
  const command = (action: string, input: object = {}) =>
    fixture.store.quotations.command(action, { companyId, ...input });
  await command('profile', { version: 0, profile });
  return { fixture, command };
}

test('deleting a saved preview reserves its number and rejects stale requests in that company', async (t) => {
  const { fixture, command } = await workspace(t);
  const id = 'first';
  await command('new', { id });
  await command('save', { id, version: 0, details });
  const home = await command('home');
  assert.ok('history' in home);
  assert.partialDeepStrictEqual(home.history, [{ id, number: 1, version: 1, issued: false }]);
  const draft = { id, version: 1 };
  await assert.rejects(command('delete-draft', { id, version: 0 }), { status: 409 });
  await assert.rejects(command('delete-draft', { ...draft, companyId: 'demo-b' }), { status: 404 });
  const preview = await command('preview', draft);
  assert.ok('key' in preview);
  const rendering = command('preview', draft);
  assert.deepEqual(await command('delete-draft', draft), { deleted: true });
  await assert.rejects(rendering, { status: 409 });
  for (const action of ['open', 'new', 'save', 'preview', 'issue', 'delete-draft']) {
    await assert.rejects(command(action, { ...draft, details, key: preview.key }), { status: 404 });
  }
  queryFile(fixture.file, (db) => {
    assert.equal(db.prepare('SELECT * FROM quotations').get(), undefined);
    assert.deepEqual(
      { ...db.prepare('SELECT * FROM deleted_quotation_numbers').get() },
      {
        company_id: companyId,
        id,
        number: 1,
      },
    );
  });
  fixture.reopen();
  const next = (await command('new', { id: 'second' })) as Quotation;
  assert.equal(next.number, 2);
  await command('profile', { companyId: 'demo-b', version: 0, profile });
  const other = (await command('new', { companyId: 'demo-b', id })) as Quotation;
  assert.equal(other.number, 1);
});

test('pending prices survive retries, issue and revision while issued quotations cannot be deleted', async (t) => {
  const { command } = await workspace(t);
  const id = 'offer';
  await command('new', { id });
  const save = () => command('save', { id, version: 0, details });
  await save();
  assert.deepEqual(await save(), { version: 1 });
  const draft = { id, version: 1 };
  const preview = await command('preview', draft);
  assert.ok('key' in preview);
  await command('issue', { ...draft, key: preview.key });
  await assert.rejects(command('delete-draft', draft), { status: 409 });
  const copy = (await command('new', { id: 'revision', copyFrom: id })) as Quotation;
  assert.deepEqual(copy.details, details);
  assert.equal(copy.number, 2);
  const priced = { ...blankLine('Shipping'), price: '0' };
  await command('save', {
    id: copy.id,
    version: 0,
    details: { ...details, lines: [tyre, { ...priced, pricePending: false }] },
  });
  const saved = (await command('open', { id: copy.id })) as Quotation;
  assert.deepEqual(saved.details.lines[1], priced);
  await command('delete-draft', { id: copy.id, version: saved.version });
  const next = (await command('new', { id: 'third' })) as Quotation;
  assert.equal(next.number, 3);
  assert.deepEqual(await command('issued-pdf', { id }), { pdf: preview.pdf });
});

test('pending prices require an explicit flag, blank price, description and valid quantity', async (t) => {
  const { command } = await workspace(t);
  const id = 'pending';
  await command('new', { id });
  const save = (version: number, line: object) =>
    command('save', { id, version, details: { ...details, lines: [line] } });
  for (const pricePending of ['true', 1, null])
    await assert.rejects(save(0, { ...shipping, pricePending }), { status: 400 });
  await assert.rejects(save(0, { ...shipping, price: '0' }), { status: 400 });
  await save(0, blankLine('Shipping'));
  await assert.rejects(command('preview', { id, version: 1 }), /price/);
  await save(1, { ...shipping, description: ' ' });
  await assert.rejects(command('preview', { id, version: 2 }), /description/);
  await save(2, { ...shipping, quantity: '0' });
  await assert.rejects(command('preview', { id, version: 3 }), /quantity/);
  await save(3, shipping);
  const preview = await command('preview', { id, version: 4 });
  assert.ok('key' in preview);
  await command('issue', { id, version: 4, key: preview.key });
  assert.deepEqual(await command('issued-pdf', { id }), { pdf: preview.pdf });
});

function legacyWorkspace(t: TestContext, version: 27 | 29 = 27) {
  const fixture = storageFixture(t);
  queryFile(fixture.file, (db) => {
    createSchema(db, version);
    db.exec(`PRAGMA user_version = ${version}`);
    writeSnapshot(db, initialState('demo', join(fixture.directory, 'backups')));
    db.prepare('INSERT INTO quotation_profiles VALUES (?,1,?)').run(
      companyId,
      JSON.stringify(profile),
    );
    db.prepare(
      "INSERT INTO quotations(company_id,id,number,date,version,details) VALUES (?,'legacy',9,'2026-12-01',1,?)",
    ).run(companyId, JSON.stringify({ ...details, lines: [tyre] }));
  });
  return fixture;
}

test('schema 30 keeps older drafts owner-managed and preserves new creators through restore', async (t) => {
  const fixture = legacyWorkspace(t, 29);
  const store = fixture.open();
  const viewer = { role: 'viewer', username: 'priya' } as const;
  const old = { companyId, id: 'legacy' };
  const legacy = (await store.quotations.command('open', old, viewer)) as Quotation;
  assert.equal(legacy.createdBy, null);
  await assert.rejects(store.quotations.command('save', { ...old, version: 1, details }, viewer), {
    status: 403,
  });
  const input = { companyId, id: 'staff' };
  await store.quotations.command('new', input, viewer);
  const backupFile = (await createBackup(store)).path;
  const dataDirectory = join(fixture.directory, 'restored');
  new Store(join(dataDirectory, 'demo.sqlite'), 'demo').close();
  await restorePilotBackup({
    backupFile,
    mode: 'demo',
    dataDirectory,
    expectedSha256: inspectPilotBackup(backupFile, 'demo').sha256,
    confirmReplace: true,
  });
  const restored = new Store(join(dataDirectory, 'demo.sqlite'), 'demo');
  try {
    const reopened = (await restored.quotations.command('open', input, viewer)) as Quotation;
    assert.equal(reopened.createdBy, 'priya');
    assert.equal(reopened.isCreator, true);
    await restored.quotations.command('save', { ...input, version: 0, details }, viewer);
  } finally {
    restored.close();
  }
});

test('a failed creator migration rolls back both the schema and the existing draft', (t) => {
  const fixture = legacyWorkspace(t, 29);
  queryFile(fixture.file, (db) => db.exec('ALTER TABLE quotations ADD COLUMN creator_role TEXT'));
  assert.throws(() => fixture.open(), /duplicate column name/);
  queryFile(fixture.file, (db) => {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 29);
    assert.equal(db.prepare('SELECT number FROM quotations').get()?.number, 9);
    assert.equal(
      db.prepare("SELECT 1 FROM pragma_table_info('quotations') WHERE name='created_by'").get(),
      undefined,
    );
  });
});

test('schema 27 upgrades preserve drafts and both backup versions restore correct numbering', async (t) => {
  const fixture = legacyWorkspace(t);
  const store = fixture.open();
  const original = store.migrationBackupPath!;
  assert.equal(inspectPilotBackup(original, 'demo').schemaVersion, 27);
  await store.quotations.command('delete-draft', { companyId, id: 'legacy', version: 1 });
  const dataDirectory = join(fixture.directory, 'new');
  new Store(join(dataDirectory, 'demo.sqlite'), 'demo').close();
  for (const backupFile of [original, (await createBackup(store)).path]) {
    await restorePilotBackup({
      backupFile,
      mode: 'demo',
      dataDirectory,
      expectedSha256: inspectPilotBackup(backupFile, 'demo').sha256,
      confirmReplace: true,
    });
    const restored = new Store(join(dataDirectory, 'demo.sqlite'), 'demo');
    try {
      const open = restored.quotations.command('open', { companyId, id: 'legacy' });
      if (backupFile === original)
        assert.deepEqual(((await open) as Quotation).details.lines, [tyre]);
      else await assert.rejects(open, { status: 404 });
      const next = await restored.quotations.command('new', { companyId, id: 'next' });
      assert.ok('number' in next && next.number === 10);
    } finally {
      restored.close();
    }
  }
});

test('failed schema 28 setup rolls back the reservation table and leaves the old draft intact', (t) => {
  const fixture = legacyWorkspace(t);
  queryFile(fixture.file, (db) =>
    db.exec(
      'CREATE TRIGGER reserve_deleted_quotation_number AFTER DELETE ON quotations BEGIN SELECT 1; END;',
    ),
  );
  assert.throws(() => fixture.open(), /trigger .* already exists/);
  queryFile(fixture.file, (db) => {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 27);
    assert.equal(db.prepare('SELECT number FROM quotations').get()?.number, 9);
    assert.equal(
      db.prepare("SELECT name FROM sqlite_schema WHERE name='deleted_quotation_numbers'").get(),
      undefined,
    );
  });
});
