import type { DatabaseSync } from 'node:sqlite';
import type { Snapshot } from '../../shared/contracts.js';
import type { Channel } from '../odoo-service.js';

export function readOdooChannel(database: DatabaseSync): string | undefined {
  if (
    !database
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='odoo_channel'")
      .get()
  )
    return;
  return database.prepare('SELECT body FROM odoo_channel WHERE id=1').get()?.body as
    string | undefined;
}

export function writeOdooChannel(database: DatabaseSync, body: string) {
  database.exec(
    'CREATE TABLE IF NOT EXISTS odoo_channel (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL)',
  );
  database.prepare('INSERT OR REPLACE INTO odoo_channel(id,body) VALUES(1,?)').run(body);
}

// A single shop uses the original format so existing workspaces need no up-front migration.
export function channels(body?: string): Channel[] {
  const value: Channel | Channel[] = JSON.parse(body ?? 'null');
  const shops = Array.isArray(value) ? value : value?.host ? [value] : [];
  if (new Set(shops.map((s) => s.host)).size !== shops.length)
    throw new Error('Duplicate Odoo shop in workspace.');
  return shops;
}
export function encodeChannels(shops: Channel[]) {
  return JSON.stringify(shops.length === 1 ? shops[0] : shops);
}

export function restoredOdoo(
  saved: string | undefined,
  current: string | undefined,
  snapshot: Snapshot,
) {
  const shops = new Map(channels(saved).map((shop) => [shop.host, shop]));
  for (const local of channels(current)) {
    const backup = shops.get(local.host);
    if (
      backup &&
      (local.companyId !== backup.companyId || local.syncQuantity !== backup.syncQuantity)
    )
      throw new Error('The backup conflicts with the current Odoo shop, company or stock mode.');
    shops.set(local.host, local);
  }
  if (!shops.size) return;
  for (const shop of shops.values()) {
    if (
      !snapshot.companies.some((c) => c.id === shop.companyId) ||
      shop.links.some(
        (link) =>
          !snapshot.items.some(
            (item) =>
              item.companyId === shop.companyId &&
              item.id === link.itemId &&
              item.name === link.itemName &&
              item.unit === link.unit,
          ),
      )
    )
      throw new Error('The restored stock does not match the current Odoo company or mappings.');
    shop.enabled = false;
    shop.needsVerification = true;
    delete shop.checked;
    delete shop.lastOrdersAt;
    delete shop.ordersProblem;
    delete shop.connectionCheckedAt;
    delete shop.connectionCheckFailed;
    delete shop.feedback;
    shop.problem =
      'Restored from backup. Check Odoo access and refresh orders and stock before resuming.';
    for (const link of shop.links) {
      link.paused = true;
      link.error = 'Restored from backup. Review the mapping and stock before resuming.';
      delete link.draft;
      delete link.checked;
    }
  }
  return encodeChannels([...shops.values()]);
}
