import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import type { CredentialProtector } from './flipkart-credentials.js';
import type { Store } from './store.js';
import { InputError } from './validation.js';

/** Only encrypted key material lives outside SQLite. Each installation has its own connection. */
export class ShopKey {
  private file: string;
  constructor(
    store: Store,
    private protector: CredentialProtector,
  ) {
    this.file = join(dirname(store.file), store.mode + '.odoo.key');
  }
  private context(host: string, company: string) {
    return Buffer.from(JSON.stringify(['stockbridge-odoo', host, company]));
  }
  async save(host: string, company: string, key: string) {
    const tmp = this.file + '.' + randomUUID();
    try {
      const encrypted = await this.protector.protect(Buffer.from(key), this.context(host, company));
      writeFileSync(tmp, encrypted, { flag: 'wx', mode: 0o600 });
      renameSync(tmp, this.file);
    } catch {
      throw new InputError('Could not protect the Odoo key on this workspace.', 503);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  async read(host: string, company: string) {
    try {
      return (
        await this.protector.unprotect(readFileSync(this.file), this.context(host, company))
      ).toString();
    } catch {
      throw new InputError('Reconnect Odoo with an active API key.', 409);
    }
  }
  clear() {
    rmSync(this.file, { force: true });
  }
}
