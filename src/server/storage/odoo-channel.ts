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

export function restoredOdoo(
  saved: string | undefined,
  current: string | undefined,
  snapshot: Snapshot,
) {
  const backup: Channel | undefined = saved && JSON.parse(saved);
  const local: Channel | undefined = current && JSON.parse(current);
  if (
    local?.host &&
    backup?.host &&
    (local.host !== backup.host ||
      local.companyId !== backup.companyId ||
      local.syncQuantity !== backup.syncQuantity)
  )
    throw new Error('The backup conflicts with the current Odoo shop, company or stock mode.');
  // Keep the latest local receipts and mappings together. Never replay a reviewed write.
  const shop = local?.host ? local : backup;
  if (!shop?.host) return;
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
  delete shop.checked;
  delete shop.feedback;
  shop.problem =
    'Restored from backup. Check Odoo access and refresh orders and stock before resuming.';
  for (const link of shop.links) {
    link.paused = true;
    link.error = 'Restored from backup. Review the mapping and stock before resuming.';
    delete link.draft;
    delete link.checked;
  }
  return JSON.stringify(shop);
}
