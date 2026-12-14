import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type { CredentialProtector } from '../server/flipkart-credentials.js';
import { InputError } from '../server/validation.js';

export function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

export function openAccess(directory: string) {
  const db = new DatabaseSync(join(directory, 'hosted-access.sqlite'));
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS owner(id INTEGER PRIMARY KEY CHECK(id=1), username TEXT, salt BLOB, verifier BLOB);
    CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS computers(token TEXT PRIMARY KEY, label TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 0,
      companies TEXT NOT NULL, selected TEXT NOT NULL DEFAULT '[]', registered INTEGER NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS one_computer ON computers(active) WHERE active=1;`);
  return db;
}

export function provision(
  db: DatabaseSync,
  username: string,
  password: string,
  { onlyIfMissing = false } = {},
) {
  if (!username.trim() || username.length > 128 || password.length < 12 || password.length > 256)
    throw new Error('Use a username and a password of 12 to 256 characters.');
  const salt = randomBytes(16);
  const verifier = scryptSync(password, salt, 32);
  db.exec('BEGIN IMMEDIATE');
  try {
    const statement = onlyIfMissing
      ? 'INSERT INTO owner VALUES(1,?,?,?) ON CONFLICT(id) DO NOTHING'
      : 'INSERT OR REPLACE INTO owner VALUES(1,?,?,?)';
    const result = db.prepare(statement).run(username.trim(), salt, verifier);
    if (result.changes) db.exec('DELETE FROM sessions; DELETE FROM computers WHERE active=0');
    db.exec('COMMIT');
    return Boolean(result.changes);
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export class WorkspaceLogin {
  private failures: number[] = [];
  constructor(private readonly db: DatabaseSync) {}
  verify(username: unknown, password: unknown) {
    this.failures = this.failures.filter((t) => t > Date.now() - 60_000);
    if (this.failures.length >= 12)
      throw new InputError('Too many sign-in attempts. Try again in a minute.', 429);
    this.failures.push(Date.now());
    const row = this.db.prepare('SELECT * FROM owner WHERE id=1').get();
    if (
      !row ||
      typeof password !== 'string' ||
      password.length > 256 ||
      username !== row.username ||
      !timingSafeEqual(scryptSync(password, row.salt as Uint8Array, 32), row.verifier as Uint8Array)
    )
      throw new InputError('The username or password is incorrect.', 401);
    this.failures.pop();
  }
  issue() {
    const token = randomBytes(32).toString('hex');
    this.db.prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now());
    this.db
      .prepare('INSERT INTO sessions VALUES(?,?)')
      .run(digest(token), Date.now() + 12 * 3600_000);
    return token;
  }
  token(cookie = '') {
    return /(?:^|;\s*)__Host-stockbridge=([a-f0-9]{64})(?:;|$)/.exec(cookie)?.[1] ?? '';
  }
  signedIn(cookie?: string) {
    return !!this.db
      .prepare('SELECT 1 FROM sessions WHERE token=? AND expires>?')
      .get(digest(this.token(cookie)), Date.now());
  }
  logout(cookie?: string) {
    this.db.prepare('DELETE FROM sessions WHERE token=?').run(digest(this.token(cookie)));
  }
}

export class HostedCredentialProtector implements CredentialProtector {
  readonly available = true;
  constructor(private readonly key: Buffer) {
    if (key.length !== 32) throw new Error('A 32-byte workspace secret is required.');
  }
  async protect(value: Buffer, context: Buffer) {
    const iv = randomBytes(12),
      cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(context);
    const encrypted = Buffer.concat([cipher.update(value), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
  }
  async unprotect(value: Buffer, context: Buffer) {
    const cipher = createDecipheriv('aes-256-gcm', this.key, value.subarray(0, 12));
    cipher.setAAD(context);
    cipher.setAuthTag(value.subarray(12, 28));
    return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]);
  }
}
