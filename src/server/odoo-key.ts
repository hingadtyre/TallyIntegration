import { join, dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import type { CredentialProtector } from './flipkart-credentials.js';
import type { Store } from './store.js';
import { InputError } from './validation.js';

function keyPath(file: string, host: string) {
  return file + '.' + createHash('sha256').update(host).digest('hex');
}
// Offline recovery can combine several hosts before the upgraded app has started.
export function migrateShopKey(databaseFile: string, mode: Store['mode'], body?: string) {
  const file = join(dirname(databaseFile), mode + '.odoo.key');
  if (!existsSync(file)) return;
  const host = JSON.parse(body ?? 'null')?.host;
  if (host && !existsSync(keyPath(file, host))) renameSync(file, keyPath(file, host));
}

/** Only encrypted key material lives outside SQLite. Keep each host separate, including when replacing a key. */
export class ShopKey {
  private file: string;

  constructor(
    store: Store,
    private protector: CredentialProtector,
  ) {
    this.file = join(dirname(store.file), store.mode + '.odoo.key');
    migrateShopKey(store.file, store.mode, store.readOdoo());
  }
  private context(host: string, company: string) {
    return Buffer.from(JSON.stringify(['stockbridge-odoo', host, company]));
  }
  async save(host: string, company: string, key: string) {
    const file = keyPath(this.file, host);
    const tmp = file + '.' + randomUUID();
    try {
      const encrypted = await this.protector.protect(Buffer.from(key), this.context(host, company));
      writeFileSync(tmp, encrypted, { flag: 'wx', mode: 0o600 });
      renameSync(tmp, file);
    } catch {
      throw new InputError('Could not protect the Odoo key on this workspace.', 503);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  async read(host: string, company: string) {
    try {
      const file = keyPath(this.file, host);
      return (
        await this.protector.unprotect(readFileSync(file), this.context(host, company))
      ).toString();
    } catch {
      throw new InputError('Reconnect Odoo with an active API key.', 409);
    }
  }
  clear(host: string) {
    rmSync(keyPath(this.file, host), { force: true });
  }
}
