import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  DOCUMENT_CHUNK_SIZE,
  DOCUMENT_EXTENSIONS,
  DOCUMENT_LIMIT,
  type DocumentEntry,
  type DocumentLibrary,
} from '../shared/documents.js';
import { localWorkspaceUser, type WorkspaceUser } from './workspace-user.js';
import { InputError, requireText, requireWholeNumber } from './validation.js';

const uploadLifetime = 30 * 60 * 1000;
const fields =
  'id,parent_id AS parentId,kind,name,size,created_at AS createdAt,created_by AS createdBy,version';

function extension(name: string) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).toLowerCase() : '';
}

export function checkedDocumentName(value: unknown, kind: DocumentEntry['kind']) {
  const name = requireText(value, 'Name').normalize('NFC').trim();
  if (
    !name ||
    Buffer.byteLength(name) > 255 ||
    /[\\/:*?"<>|\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(name) ||
    name.endsWith('.') ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
  )
    throw new InputError('Choose a valid name without paths or special characters.');
  if (kind === 'file' && !DOCUMENT_EXTENSIONS.includes(extension(name)))
    throw new InputError('Choose a supported document or image file.');
  return name;
}

function conflict(): never {
  throw new InputError('This item changed. Refresh Documents and try again.', 409);
}

export class Documents {
  constructor(private readonly db: DatabaseSync) {}

  // A restart discards incomplete uploads and releases their reserved space.
  discardIncomplete() {
    this.db.exec('DELETE FROM documents WHERE expires_at IS NOT NULL');
  }

  library(): DocumentLibrary {
    const rows = this.db
      .prepare(
        `SELECT ${fields} FROM documents WHERE expires_at IS NULL
      ORDER BY kind DESC,created_at DESC,rowid DESC`,
      )
      .all();
    const entries = rows.map((row) => ({ ...row }) as unknown as DocumentEntry);
    return {
      entries,
      used: entries.reduce((sum, entry) => sum + entry.size, 0),
      limit: DOCUMENT_LIMIT,
    };
  }

  private entry(id: string) {
    const row = this.db
      .prepare(`SELECT ${fields} FROM documents WHERE id=? AND expires_at IS NULL`)
      .get(id);
    if (!row) throw new InputError('File or folder not found.', 404);
    return { ...row } as unknown as DocumentEntry;
  }

  file(id: string): DocumentEntry {
    const file = this.entry(id);
    if (file.kind !== 'file') throw new InputError('File not found.', 404);
    return file;
  }

  chunk(id: string, index: number): Uint8Array {
    const row = this.db
      .prepare(
        `SELECT data FROM document_chunks JOIN documents ON id=document_id
      WHERE document_id=? AND chunk_index=? AND expires_at IS NULL`,
      )
      .get(id, index);
    if (!row) throw new InputError('File data is no longer available.', 404);
    return row.data as Uint8Array;
  }

  private parent(value: unknown, moving?: DocumentEntry) {
    if (value === null) return null;
    const parentId = requireText(value, 'Folder');
    if (this.entry(parentId).kind !== 'folder') throw new InputError('Choose a folder.');
    if (moving?.kind === 'folder') {
      const cycle = this.db
        .prepare(
          `WITH RECURSIVE ancestors(id) AS (
        VALUES (?) UNION SELECT parent_id FROM documents JOIN ancestors ON documents.id=ancestors.id
      ) SELECT 1 FROM ancestors WHERE id=?`,
        )
        .get(parentId, moving.id);
      if (cycle)
        throw new InputError('A folder cannot move inside itself or one of its subfolders.');
    }
    return parentId;
  }

  private availableName(
    parentId: string | null,
    name: string,
    exceptId: string,
    numberCopies = false,
  ) {
    const check = this.db.prepare(`SELECT 1 FROM documents
      WHERE COALESCE(parent_id,'')=? AND name_key=? AND id<>? AND expires_at IS NULL`);
    let candidate = name;
    for (let number = 2; check.get(parentId ?? '', candidate.toLowerCase(), exceptId); number++) {
      if (!numberCopies) throw new InputError('That name is already in use in this folder.', 409);
      const dot = name.lastIndexOf('.');
      const suffix = ` (${number})` + name.slice(dot);
      const stem = Array.from(name.slice(0, dot));
      while (Buffer.byteLength(stem.join('') + suffix) > 255) stem.pop();
      candidate = stem.join('') + suffix;
    }
    return candidate;
  }

  private upload(id: string, user: WorkspaceUser) {
    const row = this.db
      .prepare(
        `SELECT name,parent_id,size,created_by,creator_role,
      (SELECT COALESCE(MAX(chunk_index),-1)+1 FROM document_chunks WHERE document_id=documents.id) AS next_chunk
      FROM documents WHERE id=? AND expires_at>?`,
      )
      .get(id, Date.now());
    if (!row) throw new InputError('Upload not found or expired. Upload the file again.', 404);
    if (row.created_by !== user.username || row.creator_role !== user.role)
      throw new InputError('Only the person who started this upload can change it.', 403);
    return {
      name: String(row.name),
      parentId: row.parent_id as string | null,
      size: Number(row.size),
      next: Number(row.next_chunk),
    };
  }

  // Each operation holds the write lock only for this request, never while
  // waiting for more bytes. The declared file size reserves space up front.
  private write<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  append(id: string, offset: number, bytes: Buffer, user: WorkspaceUser = localWorkspaceUser) {
    this.write(() => {
      const { size, next } = this.upload(id, user);
      if (offset !== next * DOCUMENT_CHUNK_SIZE)
        throw new InputError('Upload chunks must arrive in order.', 409);
      if (!bytes.length || bytes.length !== Math.min(DOCUMENT_CHUNK_SIZE, size - offset))
        throw new InputError('Incorrect upload chunk length.');
      this.db.prepare('INSERT INTO document_chunks VALUES (?,?,?)').run(id, next, bytes);
      this.db
        .prepare('UPDATE documents SET expires_at=? WHERE id=?')
        .run(Date.now() + uploadLifetime, id);
    });
  }

  command(
    action: string,
    input: Record<string, unknown>,
    user: WorkspaceUser = localWorkspaceUser,
  ): unknown {
    return this.write(() => {
      this.db.prepare('DELETE FROM documents WHERE expires_at<=?').run(Date.now());
      if (action === 'folder' || action === 'start') {
        const kind = action === 'folder' ? 'folder' : 'file';
        const parentId = this.parent(input.parentId);
        const name = checkedDocumentName(input.name, kind);
        const id = randomUUID();
        let size = 0;
        let expires = null;
        if (kind === 'folder') this.availableName(parentId, name, id);
        else {
          size = requireWholeNumber(input.size, 'File size', 0, DOCUMENT_LIMIT);
          const used = Number(
            this.db.prepare('SELECT COALESCE(SUM(size),0) AS total FROM documents').get()!.total,
          );
          if (used + size > DOCUMENT_LIMIT)
            throw new InputError(
              'This file would exceed the shop’s 500 MB storage limit. Free up space or finish other uploads first.',
              413,
            );
          expires = Date.now() + uploadLifetime;
        }
        this.db
          .prepare(
            `INSERT INTO documents(id,parent_id,kind,name,name_key,size,created_at,expires_at,created_by,creator_role)
          VALUES (?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            id,
            parentId,
            kind,
            name,
            name.toLowerCase(),
            size,
            new Date().toISOString(),
            expires,
            user.username,
            user.role,
          );
        return { id };
      }
      const id = requireText(input.id, 'Document');
      if (action === 'cancel') {
        // Cancellation is safe to retry after expiry or completion.
        if (
          this.db.prepare('SELECT 1 FROM documents WHERE id=? AND expires_at IS NOT NULL').get(id)
        ) {
          this.upload(id, user);
          this.db.prepare('DELETE FROM documents WHERE id=? AND expires_at IS NOT NULL').run(id);
        }
        return { ok: true };
      }
      if (action === 'finish') {
        const upload = this.upload(id, user);
        if (upload.next !== Math.ceil(upload.size / DOCUMENT_CHUNK_SIZE))
          throw new InputError('Upload all file data before finishing.', 409);
        const name = this.availableName(upload.parentId, upload.name, id, true);
        this.db
          .prepare(`UPDATE documents SET name=?,name_key=?,created_at=?,expires_at=NULL WHERE id=?`)
          .run(name, name.toLowerCase(), new Date().toISOString(), id);
        return this.file(id);
      }

      if (user.role === 'viewer')
        throw new InputError('Only the owner can rename, move or delete files and folders.', 403);
      const item = this.entry(id);
      if (item.version !== input.version) conflict();
      if (action === 'delete') {
        if (this.db.prepare('SELECT 1 FROM documents WHERE parent_id=?').get(id))
          throw new InputError(
            'Only empty folders can be deleted. Move the contents or finish any uploads first.',
            409,
          );
        this.db.prepare('DELETE FROM documents WHERE id=?').run(id);
      } else if (action === 'rename' || action === 'move') {
        const parentId = action === 'move' ? this.parent(input.parentId, item) : item.parentId;
        const name = action === 'rename' ? checkedDocumentName(input.name, item.kind) : item.name;
        if (item.kind === 'file' && extension(name) !== extension(item.name))
          throw new InputError('Keep the original file extension.');
        this.availableName(parentId, name, id);
        this.db
          .prepare(
            'UPDATE documents SET parent_id=?,name=?,name_key=?,version=version+1 WHERE id=?',
          )
          .run(parentId, name, name.toLowerCase(), id);
      } else throw new InputError('Unknown document action.', 404);
      return { ok: true };
    });
  }
}
