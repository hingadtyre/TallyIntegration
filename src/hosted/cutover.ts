import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Snapshot } from '../shared/contracts.js';
import { fingerprint } from '../server/billing-matcher.js';
import type { InventoryService } from '../server/service.js';
import { InputError } from '../server/validation.js';

export interface CutoverManifest {
  id: string;
  companies: string[];
  active: string[];
}
export function saveCutover(db: DatabaseSync, backup: Snapshot) {
  const companies = backup.companies.filter((c) => c.automation).map((c) => c.id);
  const items = new Set(
    backup.items.filter((i) => companies.includes(i.companyId)).map((i) => i.id),
  );
  const active = backup.listings
    .filter((l) => items.has(l.itemId ?? '') && !l.paused)
    .map((l) => l.id);
  db.exec(
    'CREATE TABLE IF NOT EXISTS hosted_cutover (id INTEGER PRIMARY KEY CHECK(id=1), manifest TEXT NOT NULL)',
  );
  db.prepare('INSERT OR REPLACE INTO hosted_cutover VALUES (1,?)').run(
    JSON.stringify({ id: randomUUID(), companies, active }),
  );
}
export class CutoverReview {
  private review?: { id: string; manifest: string; time: number; signature: string };
  invalidate() {
    this.review = undefined;
  }
  private async check(service: InventoryService, manifest: CutoverManifest) {
    const checks: Awaited<ReturnType<InventoryService['automationReviews']['checkCutover']>>[] = [];
    const active = new Set(manifest.active);
    for (const company of service.store.read().companies) {
      checks.push(await service.automationReviews.checkCutover(company.id, active));
    }
    const rows = checks.flatMap((c) => c.preview.rows);
    return {
      rows,
      signature: fingerprint(checks.map((c) => [c.preview.rows, [...c.versions]])),
      verify: () => {
        for (const c of checks) c.verify();
      },
    };
  }
  async preview(service: InventoryService) {
    const manifest = service.store.cutoverManifest();
    if (!manifest) throw new InputError('No hosted migration is pending.', 409);
    const shops = service.store.read().companies;
    for (const company of shops) await service.refreshInventory(company.id);
    const checked = await this.check(service, manifest);
    checked.verify();
    this.review = {
      id: randomUUID(),
      manifest: manifest.id,
      time: Date.now(),
      signature: checked.signature,
    };
    return { id: this.review.id, rows: checked.rows };
  }
  async confirm(service: InventoryService, id: unknown) {
    const review = this.review;
    const manifest = service.store.cutoverManifest();
    if (
      !review ||
      review.id !== id ||
      manifest?.id !== review.manifest ||
      Date.now() - review.time > 120_000
    )
      throw new InputError('Refresh and review the migration again.', 409);
    const checked = await this.check(service, manifest);
    if (this.review !== review || checked.signature !== review.signature)
      throw new InputError('Stock or eligibility changed. Review the migration again.', 409);
    checked.verify();
    this.review = undefined;
    service.store.finishCutover(
      manifest.id,
      new Set(checked.rows.filter((r) => r.status === 'ready').map((r) => r.listingId)),
    );
  }
}
