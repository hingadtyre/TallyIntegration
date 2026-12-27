import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../../src/server/http.js';
import { inspectPilotBackup, restorePilotBackup } from '../../src/server/restore.js';
import { Store } from '../../src/server/store.js';
import { createSchema } from '../../src/server/storage/schema.js';
import { writeSnapshot } from '../../src/server/storage/records.js';
import { initialState } from '../../src/server/seed.js';
import { DOCUMENT_CHUNK_SIZE } from '../../src/shared/documents.js';
import {
  close,
  listen,
  serverFixture,
  storageFixture,
  queryFile,
} from '../support/server-fixture.js';

test('originals stream across chunk boundaries, only from completed uploads in the current workspace', async (t) => {
  const f = serverFixture(t);
  const app = createApp(f.service);
  const url = (await listen(app)) + '/api/documents/';
  t.after(() => close(app));
  const headers = { 'Content-Type': 'application/json', 'X-Stockbridge-Request': '1' };
  const post = (action: string, body: unknown) =>
    fetch(url + action, { method: 'POST', headers, body: JSON.stringify(body) });
  const bytes = Buffer.alloc(DOCUMENT_CHUNK_SIZE + 7, 65);
  bytes.write('trailer', DOCUMENT_CHUNK_SIZE);
  const start = await post('start', {
    name: "July's ₹ rates.csv",
    size: bytes.length,
    parentId: null,
  });
  const { id } = await start.json();
  const download = url + 'download?id=' + id;
  const chunk = (offset: number, body: Buffer, origin = url) =>
    fetch(url + 'chunk?id=' + id + '&offset=' + offset, {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/octet-stream',
        origin: new URL(origin).origin,
      },
      body: new Uint8Array(body),
    });
  assert.equal((await chunk(0, bytes, 'https://example.invalid')).status, 403);
  assert.equal((await chunk(0, bytes)).status, 413);
  assert.equal((await chunk(0, bytes.subarray(0, DOCUMENT_CHUNK_SIZE))).status, 200);
  assert.equal((await fetch(download)).status, 404);
  assert.equal((await post('finish', { id })).status, 409);
  assert.equal((await chunk(DOCUMENT_CHUNK_SIZE, bytes.subarray(DOCUMENT_CHUNK_SIZE))).status, 200);
  const finished = await post('finish', { id });
  assert.equal(finished.status, 200);
  assert.equal((await finished.json()).createdBy, 'Local workspace');
  const response = await fetch(download);
  assert.match(
    response.headers.get('Content-Disposition')!,
    /attachment; filename\*=UTF-8''July%27s%20%E2%82%B9%20rates.csv/,
  );
  assert.equal(response.headers.get('Content-Type'), 'application/octet-stream');
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  const range = await fetch(download, {
    headers: { Range: 'bytes=' + (DOCUMENT_CHUNK_SIZE - 2) + '-' + (DOCUMENT_CHUNK_SIZE + 2) },
  });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), 'AAtra');
  assert.equal((await fetch(download, { headers: { Range: 'bytes=999999-' } })).status, 416);
  assert.equal((await fetch(url + 'library')).status, 200);
  assert.equal(JSON.stringify(f.service.snapshot()).includes(id), false);
  const peer = serverFixture(t);
  assert.throws(() => peer.store.documents.file(id), { status: 404 });
});

test('a verified manual backup restores nested files and excludes partial transfers while the shop stays usable', async (t) => {
  const f = serverFixture(t);
  const docs = f.store.documents;
  const folder = docs.command('folder', { parentId: null, name: 'Receipts' }) as { id: string };
  const viewer = { role: 'viewer', username: 'priya' } as const;
  const start = () =>
    docs.command('start', { parentId: folder.id, name: 'Note.txt', size: 4 }, viewer) as {
      id: string;
    };
  const file = start();
  docs.append(file.id, 0, Buffer.from('shop'), viewer);
  docs.command('finish', file, viewer);
  const unfinished = start();
  docs.append(unfinished.id, 0, Buffer.from('test'), viewer);
  const work = f.service.backup();
  assert.throws(() => f.service.backup(), { status: 409 });
  assert.equal(f.service.snapshot().mode, 'demo');
  const { path } = await work;
  const dataDirectory = join(f.folder, 'target');
  const db = join(dataDirectory, 'demo.sqlite');
  new Store(db, 'demo').close();
  await restorePilotBackup({
    backupFile: path,
    mode: 'demo',
    dataDirectory,
    confirmReplace: true,
    expectedSha256: inspectPilotBackup(path, 'demo').sha256,
  });
  const restored = new Store(db, 'demo');
  try {
    assert.deepEqual(restored.documents.library(), docs.library());
    assert.equal(Buffer.from(restored.documents.chunk(file.id, 0)).toString(), 'shop');
    assert.equal(restored.documents.file(file.id).parentId, folder.id);
    assert.equal(restored.documents.file(file.id).createdBy, 'priya');
    assert.throws(() => restored.documents.command('finish', unfinished), { status: 404 });
  } finally {
    restored.close();
  }
});

test('schema 30 upgrades and restores keep old documents without inventing a creator', async (t) => {
  const f = storageFixture(t);
  queryFile(f.file, (db) => {
    createSchema(db, 30);
    db.exec('PRAGMA user_version=30');
    writeSnapshot(db, initialState('demo', join(f.directory, 'backups')));
    db.exec(
      `INSERT INTO documents(id,kind,name,name_key,size,created_at) VALUES ('old','file','Old.txt','old.txt',0,'2026-12-25T12:00:00Z')`,
    );
  });
  const store = f.open();
  assert.equal(store.documents.file('old').createdBy, null);
  const backupFile = store.migrationBackupPath!;
  const dataDirectory = join(f.directory, 'earlier');
  const file = join(dataDirectory, 'demo.sqlite');
  new Store(file, 'demo').close();
  await restorePilotBackup({
    backupFile,
    mode: 'demo',
    dataDirectory,
    confirmReplace: true,
    expectedSha256: inspectPilotBackup(backupFile, 'demo').sha256,
  });
  const restored = new Store(file, 'demo');
  try {
    assert.equal(restored.documents.file('old').createdBy, null);
  } finally {
    restored.close();
  }
});

test('schema 31 rolls back a failed document creator upgrade', (t) => {
  const f = storageFixture(t);
  queryFile(f.file, (db) => {
    createSchema(db, 30);
    db.exec('PRAGMA user_version=30');
    writeSnapshot(db, initialState('demo', join(f.directory, 'backups')));
    db.exec('ALTER TABLE documents ADD COLUMN creator_role TEXT');
  });
  assert.throws(() => f.open(), /duplicate column name/);
  queryFile(f.file, (db) => {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 30);
    assert.equal(
      db.prepare("SELECT 1 FROM pragma_table_info('documents') WHERE name='created_by'").get(),
      undefined,
    );
  });
});

test('schema 28 upgrades keep quotation history and allocate an empty shop library', (t) => {
  const f = storageFixture(t);
  queryFile(f.file, (db) => {
    createSchema(db, 28);
    db.exec('PRAGMA user_version = 28');
    writeSnapshot(db, initialState('demo', join(f.directory, 'backups')));
    db.prepare('INSERT INTO deleted_quotation_numbers VALUES (?,?,?)').run('company', 'draft', 7);
  });
  const store = f.open();
  assert.equal(inspectPilotBackup(store.migrationBackupPath!, 'demo').schemaVersion, 28);
  assert.deepEqual(store.documents.library(), { entries: [], used: 0, limit: 500_000_000 });
  queryFile(f.file, (db) =>
    assert.equal(db.prepare('SELECT number FROM deleted_quotation_numbers').get()?.number, 7),
  );
});

test('an interrupted schema 29 upgrade leaves the previous database intact', (t) => {
  const f = storageFixture(t);
  queryFile(f.file, (db) => {
    createSchema(db, 28);
    db.exec('PRAGMA user_version = 28');
    writeSnapshot(db, initialState('demo', join(f.directory, 'backups')));
    db.exec('CREATE TABLE document_chunks (existing TEXT)');
  });
  assert.throws(() => f.open(), /already exists/);
  queryFile(f.file, (db) => {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 28);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='documents'").get(), undefined);
  });
});
