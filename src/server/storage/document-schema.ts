import type { DatabaseSync } from 'node:sqlite';
import { DOCUMENT_CHUNK_SIZE, DOCUMENT_LIMIT } from '../../shared/documents.js';
import { checkedDocumentName } from '../documents.js';

export function createDocumentTables(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE documents (
      id TEXT PRIMARY KEY,
      parent_id TEXT REFERENCES documents(id) DEFERRABLE INITIALLY DEFERRED,
      kind TEXT NOT NULL CHECK(kind IN ('file','folder')),
      name TEXT NOT NULL,
      name_key TEXT NOT NULL,
      size INTEGER NOT NULL CHECK(size BETWEEN 0 AND ${DOCUMENT_LIMIT}),
      created_at TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 0 CHECK(version >= 0),
      expires_at INTEGER,
      CHECK(kind = 'file' OR (size = 0 AND expires_at IS NULL)),
      CHECK(id <> '' AND id IS NOT parent_id)
    ) STRICT;
    CREATE INDEX document_parent ON documents(parent_id);
    CREATE UNIQUE INDEX document_siblings ON documents(COALESCE(parent_id,''), name_key)
      WHERE expires_at IS NULL;
    CREATE INDEX document_uploads ON documents(expires_at) WHERE expires_at IS NOT NULL;

    CREATE TABLE document_chunks (
      document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      chunk_index INTEGER NOT NULL CHECK(chunk_index >= 0),
      data BLOB NOT NULL CHECK(length(data) BETWEEN 1 AND ${DOCUMENT_CHUNK_SIZE}),
      PRIMARY KEY(document_id,chunk_index)
    ) STRICT;
  `);
}

export function addDocumentCreator(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE documents ADD COLUMN created_by TEXT CHECK(length(created_by) BETWEEN 1 AND 128);
    ALTER TABLE documents ADD COLUMN creator_role TEXT CHECK(
      (created_by IS NULL AND creator_role IS NULL) OR
      (created_by IS NOT NULL AND creator_role IS NOT NULL AND creator_role IN ('owner','viewer','local'))
    );
  `);
}

// Foreign keys alone allow cycles and files as parents. Only finished entries
// reachable from the library root through folders are safe to show in the UI.
export function validateDocuments(db: DatabaseSync) {
  const counts = db
    .prepare(
      `WITH RECURSIVE tree(id,kind) AS (
      SELECT id,kind FROM documents WHERE parent_id IS NULL AND expires_at IS NULL
      UNION ALL
      SELECT d.id,d.kind FROM documents d JOIN tree ON d.parent_id=tree.id
      WHERE tree.kind='folder' AND d.expires_at IS NULL
    ) SELECT (SELECT COUNT(*) FROM tree) AS linked,COUNT(*) AS total,COALESCE(SUM(size),0) AS bytes
    FROM documents WHERE expires_at IS NULL`,
    )
    .get()!;
  if (counts.linked !== counts.total)
    throw new Error('The backup contains an invalid folder structure.');
  if (Number(counts.bytes) > DOCUMENT_LIMIT)
    throw new Error('The document library exceeds its storage limit.');

  const entries = db.prepare('SELECT kind,name,name_key FROM documents WHERE expires_at IS NULL');
  for (const { kind, name, name_key } of entries.iterate()) {
    if (
      (kind !== 'folder' && kind !== 'file') ||
      checkedDocumentName(name, kind) !== name ||
      String(name).toLowerCase() !== name_key
    )
      throw new Error('The backup contains an invalid document name.');
  }
  // SQLite can inspect BLOB lengths without loading the whole library into memory.
  const invalid = db
    .prepare(
      `SELECT 1 FROM documents d WHERE d.expires_at IS NULL AND (
    d.size <> (SELECT COALESCE(SUM(length(data)),0) FROM document_chunks WHERE document_id=d.id)
    OR EXISTS (SELECT 1 FROM document_chunks WHERE document_id=d.id
      AND length(data)<>MIN(?, d.size-?*chunk_index))
  ) LIMIT 1`,
    )
    .get(DOCUMENT_CHUNK_SIZE, DOCUMENT_CHUNK_SIZE);
  if (invalid) throw new Error('A document in this backup has incomplete or invalid data.');
}

// Called inside the restore transaction. A folder may have been created after its
// children were uploaded and moved into it, so parent references are deferred.
export function restoreDocuments(source: DatabaseSync, target: DatabaseSync, version: number) {
  const columns =
    'id,parent_id,kind,name,name_key,size,created_at,version' +
    (version >= 31 ? ',created_by,creator_role' : '');
  const keys = columns.split(',');
  const entries = source.prepare(`SELECT ${columns} FROM documents WHERE expires_at IS NULL`);
  const chunks = source.prepare(
    'SELECT chunk_index,data FROM document_chunks WHERE document_id=? ORDER BY chunk_index',
  );
  const insert = target.prepare(
    `INSERT INTO documents(${columns}) VALUES (${keys.map(() => '?').join(',')})`,
  );
  const addChunk = target.prepare('INSERT INTO document_chunks VALUES (?,?,?)');
  for (const entry of entries.iterate()) {
    insert.run(...keys.map((column) => entry[column]));
    for (const { chunk_index, data } of chunks.iterate(entry.id)) {
      addChunk.run(entry.id, chunk_index, data);
    }
  }
}
