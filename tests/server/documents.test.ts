import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { Documents } from '../../src/server/documents.js';
import {
  addDocumentCreator,
  createDocumentTables,
  restoreDocuments,
  validateDocuments,
} from '../../src/server/storage/document-schema.js';
import {
  DOCUMENT_CHUNK_SIZE,
  DOCUMENT_LIMIT,
  type DocumentEntry,
} from '../../src/shared/documents.js';

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON');
  createDocumentTables(db);
  addDocumentCreator(db);
  const docs = new Documents(db);
  function folder(name: string, parentId: string | null = null) {
    const { id } = docs.command('folder', { name, parentId }) as { id: string };
    return docs.library().entries.find((item) => item.id === id)!;
  }
  function start(name: string, size: number, parentId: string | null = null) {
    return (docs.command('start', { name, size, parentId }) as { id: string }).id;
  }
  function finish(id: string) {
    return docs.command('finish', { id }) as DocumentEntry;
  }
  return { db, docs, folder, start, finish };
}

test('one upload can reserve the whole shop, with cancellation, expiry and restart releasing unfinished reservations', (t) => {
  const { db, docs, start, finish } = setup(t);
  const full = start('shop.pdf', DOCUMENT_LIMIT);
  assert.throws(() => start('extra.pdf', 1), { status: 413 });
  assert.throws(() => start('large.pdf', DOCUMENT_LIMIT + 1));
  for (const invalid of [-1, 0.5, NaN, Number.MAX_SAFE_INTEGER])
    assert.throws(() => start('size.pdf', invalid));
  docs.command('cancel', { id: full });
  const saved = start('a.pdf', 1);
  docs.append(saved, 0, Buffer.of(1));
  finish(saved);
  const partial = start('b.pdf', DOCUMENT_LIMIT - 1);
  docs.append(partial, 0, Buffer.alloc(DOCUMENT_CHUNK_SIZE));
  assert.throws(() => start('c.pdf', 1), { status: 413 });
  db.prepare('UPDATE documents SET expires_at=0 WHERE id=?').run(partial);
  assert.throws(
    () => docs.append(partial, DOCUMENT_CHUNK_SIZE, Buffer.alloc(DOCUMENT_CHUNK_SIZE)),
    { status: 404 },
  );
  const next = start('c.pdf', DOCUMENT_LIMIT - 1);
  assert.throws(() => finish(partial), { status: 404 });
  docs.append(next, 0, Buffer.alloc(DOCUMENT_CHUNK_SIZE));
  docs.discardIncomplete();
  assert.throws(() => finish(next), { status: 404 });
  assert.equal(db.prepare('SELECT count(*) AS n FROM document_chunks').get()?.n, 1);
  assert.deepEqual(docs.library(), { entries: [docs.file(saved)], used: 1, limit: DOCUMENT_LIMIT });
  docs.command('delete', { id: saved, version: 0 });
  assert.equal(db.prepare('SELECT count(*) AS n FROM document_chunks').get()?.n, 0);
  start('all.pdf', DOCUMENT_LIMIT);
});

test('only complete sequential uploads are visible and published content cannot be modified or cancelled', (t) => {
  const { docs, start, finish } = setup(t);
  const id = start('scan.PDF', DOCUMENT_CHUNK_SIZE + 3);
  const head = Buffer.alloc(DOCUMENT_CHUNK_SIZE, 47);
  const tail = Buffer.from([33, 81, 52]);
  assert.throws(() => docs.append(id, 0, tail));
  assert.throws(() => docs.append(id, DOCUMENT_CHUNK_SIZE, tail), { status: 409 });
  docs.append(id, 0, head);
  assert.throws(() => docs.append(id, 0, head), { status: 409 });
  assert.throws(() => docs.append(id, DOCUMENT_CHUNK_SIZE, head));
  assert.throws(() => finish(id), { status: 409 });
  assert.throws(() => docs.file(id), { status: 404 });
  assert.throws(() => docs.chunk(id, 0), { status: 404 });
  assert.throws(() => docs.command('delete', { id, version: 0 }), { status: 404 });
  assert.deepEqual(docs.library().entries, []);
  docs.append(id, DOCUMENT_CHUNK_SIZE, tail);
  assert.throws(() => docs.append(id, DOCUMENT_CHUNK_SIZE * 2, head));
  const entry = finish(id);
  assert.equal(entry.name, 'scan.PDF');
  assert.equal(entry.size, head.length + tail.length);
  assert.throws(() => docs.append(id, 0, head), { status: 404 });
  assert.throws(() => docs.chunk(id, 2), { status: 404 });
  docs.command('cancel', { id });
  assert.deepEqual(Buffer.from(docs.chunk(id, 0)), head);
  assert.deepEqual(Buffer.from(docs.chunk(id, 1)), tail);
  assert.deepEqual(docs.library().entries, [entry]);
});

test('concurrent names are numbered at completion, preserving both originals and file extensions', (t) => {
  const { docs, start, finish, folder } = setup(t);
  const first = start('Invoice.pdf', 1);
  const second = start('invoice.PDF', 1);
  docs.append(first, 0, Buffer.of(17));
  docs.append(second, 0, Buffer.of(42));
  assert.equal(finish(second).name, 'invoice.PDF');
  const copy = finish(first);
  assert.equal(copy.name, 'Invoice (2).pdf');
  assert.equal(finish(start('invoice.pdf', 0)).name, 'invoice (3).pdf');
  assert.equal(docs.chunk(first, 0)[0], 17);
  assert.equal(docs.chunk(second, 0)[0], 42);
  const dest = folder('2026');
  assert.equal(finish(start('Invoice.pdf', 0, dest.id)).name, 'Invoice.pdf');
  assert.throws(() => docs.command('rename', { ...copy, name: 'invoice.pdf' }), { status: 409 });
  assert.throws(() => docs.command('rename', { ...copy, name: 'invoice.docx' }));
  docs.command('rename', { ...copy, name: 'Revised.PDF' });
  assert.equal(docs.file(first).name, 'Revised.PDF');
  assert.equal(docs.file(first).version, 1);
  assert.throws(() => docs.command('delete', { ...copy }), { status: 409 });
  assert.throws(() => docs.command('delete', { id: first }), { status: 409 });
  assert.equal(docs.chunk(first, 0)[0], 17);
});

test('folder moves reject cycles, missing destinations and duplicate names; folders must be completely empty to delete', (t) => {
  const { docs, folder, start, finish } = setup(t);
  const shop = folder('Shop');
  const bills = folder('Bills', shop.id);
  const sub = folder('2026', bills.id);
  const sameName = folder('BILLS');
  assert.throws(() => folder('bills', shop.id), { status: 409 });
  assert.throws(() => docs.command('move', { ...bills, parentId: null }), { status: 409 });
  assert.throws(() => docs.command('move', { ...shop, parentId: sub.id }));
  assert.throws(() => docs.command('move', { ...shop, parentId: shop.id }));
  assert.throws(() => docs.command('move', { ...shop, parentId: 'missing' }), { status: 404 });
  assert.throws(() => docs.command('delete', { ...shop }), { status: 409 });
  assert.throws(() => docs.file(shop.id), { status: 404 });
  const upload = start('Invoice.pdf', 0, sub.id);
  assert.throws(() => docs.command('delete', { ...sub }), { status: 409 });
  const file = finish(upload);
  assert.throws(() => folder('Invalid', file.id));
  assert.throws(() => docs.command('move', { ...sameName, parentId: file.id }));
  docs.command('move', { ...bills, parentId: sameName.id });
  assert.throws(() => docs.command('move', { ...bills, parentId: shop.id }), { status: 409 });
  assert.equal(
    docs.library().entries.find((entry) => entry.id === bills.id)?.parentId,
    sameName.id,
  );
  docs.command('delete', { ...shop });
  assert.throws(() => folder('Missing parent', shop.id), { status: 404 });
  docs.command('move', { ...file, parentId: null });
  docs.command('delete', { ...sub });
  assert.equal(docs.file(file.id).parentId, null);
});

test('names reject paths and unsupported types, normalize equivalent Unicode and preserve long extensions', (t) => {
  const { start, folder, finish } = setup(t);
  for (const name of [
    '',
    '..',
    'C:\\bills',
    'Bills/2026',
    'café.',
    'a\0b',
    'x\u202e.pdf',
    'LPT1',
    'x'.repeat(256),
    '\ud800',
  ])
    assert.throws(() => folder(name));
  for (const name of [
    '../invoice.pdf',
    '.doc',
    'run.exe',
    'invoice.pdf.js',
    'web.html',
    'image.svg',
    'NUL.txt',
  ])
    assert.throws(() => start(name, 0));
  folder('Café');
  assert.throws(() => folder('Cafe\u0301'), { status: 409 });
  const name = '₹'.repeat(83) + '.xlsx';
  assert.equal(finish(start(name, 0)).name, name);
  const numbered = finish(start(name, 0)).name;
  assert.ok(Buffer.byteLength(numbered) <= 255);
  assert.ok(numbered.endsWith(' (2).xlsx'));
});

test('restore keeps nested folders, moved children and chunk order and omits unfinished uploads', (t) => {
  const { db, docs, start, folder, finish } = setup(t);
  const head = Buffer.alloc(DOCUMENT_CHUNK_SIZE, 9);
  const id = start('Book.xlsx', head.length + 1);
  docs.append(id, 0, head);
  docs.append(id, head.length, Buffer.of(5));
  const file = finish(id);
  const target = folder('Excel', folder('Reports').id);
  docs.command('move', { ...file, parentId: target.id });
  const unfinished = start('Draft.xlsx', head.length, target.id);
  docs.append(unfinished, 0, head);
  validateDocuments(db);
  const restored = setup(t);
  restored.db.exec('BEGIN');
  restoreDocuments(db, restored.db, 31);
  restored.db.exec('COMMIT');
  validateDocuments(restored.db);
  assert.deepEqual(restored.docs.library(), docs.library());
  assert.deepEqual(Buffer.from(restored.docs.chunk(id, 0)), head);
  assert.equal(restored.docs.chunk(id, 1)[0], 5);
  assert.equal(restored.db.prepare('SELECT count(*) AS n FROM document_chunks').get()?.n, 2);
  assert.throws(() => restored.finish(unfinished), { status: 404 });
  db.prepare('DELETE FROM document_chunks WHERE document_id=? AND chunk_index=1').run(id);
  assert.throws(() => validateDocuments(db), /incomplete/);
});

test('restore checks reject unreachable folders, wrong chunk offsets and invalid metadata', (t) => {
  const { db, folder, docs, start, finish } = setup(t);
  const root = folder('root');
  const child = folder('child', root.id);
  const id = start('source.pdf', 1);
  docs.append(id, 0, Buffer.of(7));
  finish(id);
  const parent = db.prepare('UPDATE documents SET parent_id=? WHERE id=?');
  parent.run(child.id, root.id);
  assert.throws(() => validateDocuments(db), /folder structure/);
  parent.run(id, root.id);
  assert.throws(() => validateDocuments(db), /folder structure/);
  parent.run(null, root.id);
  db.exec('UPDATE document_chunks SET chunk_index=1');
  assert.throws(() => validateDocuments(db), /invalid data/);
  db.exec('UPDATE document_chunks SET chunk_index=0');
  validateDocuments(db);
  db.prepare('UPDATE documents SET name_key=? WHERE id=?').run('wrong', id);
  assert.throws(() => validateDocuments(db), /document name/);
});
