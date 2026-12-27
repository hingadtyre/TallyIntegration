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
    CREATE TABLE IF NOT EXISTS viewers(username TEXT PRIMARY KEY NOT NULL, salt BLOB NOT NULL, verifier BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS viewer_sessions(token TEXT PRIMARY KEY, username TEXT NOT NULL, expires INTEGER NOT NULL);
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
  {
    onlyIfMissing = false,
    role = 'owner',
  }: { onlyIfMissing?: boolean; role?: 'owner' | 'viewer' } = {},
) {
  if (!username.trim() || username.length > 128 || password.length < 12 || password.length > 256)
    throw new Error('Use a username and a password of 12 to 256 characters.');
  const salt = randomBytes(16);
  const verifier = scryptSync(password, salt, 32);
  db.exec('BEGIN IMMEDIATE');
  try {
    username = username.trim();
    if (role === 'viewer') {
      if (db.prepare('SELECT 1 FROM owner WHERE username=?').get(username))
        throw new Error('This username belongs to the workspace owner.');
      const result = db
        .prepare(
          onlyIfMissing
            ? 'INSERT INTO viewers VALUES(?,?,?) ON CONFLICT(username) DO NOTHING'
            : 'INSERT OR REPLACE INTO viewers VALUES(?,?,?)',
        )
        .run(username, salt, verifier);
      if (result.changes) db.prepare('DELETE FROM viewer_sessions WHERE username=?').run(username);
      db.exec('COMMIT');
      return Boolean(result.changes);
    }
    if (db.prepare('SELECT 1 FROM viewers WHERE username=?').get(username))
      throw new Error('This username belongs to a workspace viewer.');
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
    const row =
      typeof username === 'string' &&
      this.db
        .prepare(
          "SELECT username,salt,verifier,'owner' AS role FROM owner WHERE username=? UNION ALL SELECT username,salt,verifier,'viewer' AS role FROM viewers WHERE username=?",
        )
        .get(username, username);
    if (
      !row ||
      typeof password !== 'string' ||
      password.length > 256 ||
      username !== row.username ||
      !timingSafeEqual(scryptSync(password, row.salt as Uint8Array, 32), row.verifier as Uint8Array)
    )
      throw new InputError('The username or password is incorrect.', 401);
    this.failures.pop();
    return {
      role: row.role === 'viewer' ? ('viewer' as const) : ('owner' as const),
      username: String(row.username),
      verifier: row.verifier as Uint8Array,
    };
  }
  issue(user: ReturnType<WorkspaceLogin['verify']>) {
    const token = randomBytes(32).toString('hex');
    this.db.prepare('DELETE FROM sessions WHERE expires<=?').run(Date.now());
    this.db.prepare('DELETE FROM viewer_sessions WHERE expires<=?').run(Date.now());
    const expires = Date.now() + 12 * 3600_000;
    // A provider can reset this password in another process between verification and issue.
    const insert =
      user.role === 'viewer'
        ? 'INSERT INTO viewer_sessions SELECT ?,username,? FROM viewers WHERE username=? AND verifier=?'
        : 'INSERT INTO sessions SELECT ?,? FROM owner WHERE username=? AND verifier=?';
    if (!this.db.prepare(insert).run(digest(token), expires, user.username, user.verifier).changes)
      throw new InputError('Sign in again with the current password.', 401);
    return token;
  }
  token(cookie = '') {
    return /(?:^|;\s*)__Host-stockbridge=([a-f0-9]{64})(?:;|$)/.exec(cookie)?.[1] ?? '';
  }
  session(cookie?: string) {
    const token = digest(this.token(cookie));
    const now = Date.now();
    const owner = this.db
      .prepare('SELECT username FROM sessions CROSS JOIN owner WHERE token=? AND expires>?')
      .get(token, now);
    if (owner) return { role: 'owner' as const, username: String(owner.username) };
    const viewer = this.db
      .prepare('SELECT username FROM viewer_sessions WHERE token=? AND expires>?')
      .get(token, now);
    if (viewer) return { role: 'viewer' as const, username: String(viewer.username) };
    return null;
  }
  logout(cookie?: string) {
    this.db.prepare('DELETE FROM viewer_sessions WHERE token=?').run(digest(this.token(cookie)));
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
