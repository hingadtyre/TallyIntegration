import type { DatabaseSync } from 'node:sqlite';
import type {
  InventoryReservationCheck,
  VerifiedItemReservations,
} from '../../shared/contracts.js';
import { InvalidStoredState } from './validation.js';

export interface InventoryReservationScope {
  from: string;
  signature: string;
  generation: number;
}

export function readInventoryReservationScope(
  database: DatabaseSync,
  companyId: string,
): InventoryReservationScope | undefined {
  const row = database
    .prepare(
      'SELECT from_at, signature, reservation_generation FROM stock_coverage WHERE company_id = ?',
    )
    .get(companyId);
  if (!row) return undefined;
  return {
    from: String(row.from_at),
    signature: String(row.signature),
    generation: Number(row.reservation_generation),
  };
}

function checkedObservation(value: VerifiedItemReservations): VerifiedItemReservations {
  const validUnits = (n: number) => Number.isSafeInteger(n) && n >= 0;
  if (
    !value ||
    !validUnits(value.itemVersion) ||
    !Number.isFinite(value.physical) ||
    typeof value.unit !== 'string' ||
    !Number.isFinite(value.keepBackUnits) ||
    value.keepBackUnits < 0 ||
    !validUnits(value.units) ||
    !Number.isFinite(Date.parse(value.checkedAt)) ||
    !Array.isArray(value.bySeller) ||
    !value.bySeller.every(
      (row) =>
        row && typeof row.accountId === 'string' && row.accountId.length && validUnits(row.units),
    ) ||
    new Set(value.bySeller.map((row) => row.accountId)).size !== value.bySeller.length ||
    value.bySeller.reduce((total, row) => total + row.units, 0) !== value.units
  )
    throw new InvalidStoredState('inventory reservation', 'invalid verified item balance');
  return value;
}

/** Only the UI snapshot and database validation load the historical display records. */
export function readInventoryReservations(
  database: DatabaseSync,
): Record<string, InventoryReservationCheck> {
  const companies = new Map<string, InventoryReservationCheck>();
  function company(id: string) {
    let row = companies.get(id);
    if (!row) {
      row = { items: {}, issues: {} };
      companies.set(id, row);
    }
    return row;
  }
  for (const row of database.prepare('SELECT * FROM inventory_reservation_checks').iterate()) {
    const check = company(String(row.company_id));
    check.attemptedAt = String(row.attempted_at);
    if (typeof row.last_successful_at === 'string') check.lastSuccessfulAt = row.last_successful_at;
    if (row.latest_failed === 1) check.latestWholeCheckFailed = true;
    if (row.issue !== null) check.error = String(row.issue);
  }
  for (const row of database.prepare('SELECT * FROM inventory_reservation_items').iterate()) {
    const check = company(String(row.company_id));
    if (row.observation !== null)
      check.items[String(row.item_id)] = checkedObservation(JSON.parse(String(row.observation)));
    // A later failure of the entire company check supersedes an older item-specific reason.
    const newerCompanyIssue =
      check.error && check.attemptedAt && check.attemptedAt > String(row.attempted_at);
    if (row.issue !== null && !newerCompanyIssue)
      check.issues[String(row.item_id)] = String(row.issue);
  }
  return Object.fromEntries(companies);
}

export interface InventoryReservationSaveOptions {
  scope: InventoryReservationScope;
  complete?: boolean;
  companyIssue?: string;
}

/** The caller owns the transaction. An older check can supply missing history,
 * but cannot overwrite a later observation or change the latest failure status. */
export function writeInventoryReservationCheck(
  database: DatabaseSync,
  companyId: string,
  checkedAt: string,
  items: Record<string, VerifiedItemReservations>,
  issues: Record<string, string>,
  options: InventoryReservationSaveOptions,
): void {
  const current = readInventoryReservationScope(database, companyId);
  if (
    !current ||
    current.from !== options.scope.from ||
    current.signature !== options.scope.signature ||
    current.generation !== options.scope.generation
  )
    return;
  if (options.complete || options.companyIssue) {
    const failed = Boolean(options.companyIssue) || Object.keys(issues).length > 0;
    database
      .prepare(
        `
      INSERT INTO inventory_reservation_checks (company_id, attempted_at, issue, latest_failed) VALUES (?, ?, ?, ?)
      ON CONFLICT(company_id) DO UPDATE SET
        attempted_at = excluded.attempted_at, issue = excluded.issue, latest_failed = excluded.latest_failed
      WHERE excluded.attempted_at > attempted_at OR
        (excluded.attempted_at = attempted_at AND
          (latest_failed IS NULL OR (latest_failed = 1 AND excluded.latest_failed = 0)))
    `,
      )
      .run(companyId, checkedAt, options.companyIssue ?? null, Number(failed));
    // A slower, successful pass can arrive after a newer failure. Keep both facts.
    if (!failed)
      database
        .prepare(
          `
        UPDATE inventory_reservation_checks SET last_successful_at = ?
        WHERE company_id = ? AND (last_successful_at IS NULL OR last_successful_at < ?)
      `,
        )
        .run(checkedAt, companyId, checkedAt);
  }
  if (!Object.keys(items).length && !Object.keys(issues).length) return;
  const save = database.prepare(`
    INSERT INTO inventory_reservation_items (company_id, item_id, attempted_at, issue, verified_at, observation)
    SELECT company_id, id, ?, ?, ?, ? FROM stock_items WHERE company_id = ? AND id = ?
    ON CONFLICT(company_id, item_id) DO UPDATE SET
      attempted_at = max(attempted_at, excluded.attempted_at),
      issue = CASE WHEN excluded.attempted_at >= attempted_at THEN excluded.issue ELSE issue END,
      verified_at = CASE WHEN verified_at IS NULL OR excluded.verified_at >= verified_at
        THEN excluded.verified_at ELSE verified_at END,
      observation = CASE WHEN verified_at IS NULL OR excluded.verified_at >= verified_at
        THEN excluded.observation ELSE observation END
    WHERE excluded.attempted_at > attempted_at
      OR (excluded.verified_at IS NOT NULL AND
        (verified_at IS NULL OR excluded.verified_at > verified_at OR
          (excluded.attempted_at = attempted_at AND issue IS NOT NULL AND excluded.issue IS NULL)))
  `);
  for (const id of new Set([...Object.keys(items), ...Object.keys(issues)])) {
    const observation = items[id];
    save.run(
      checkedAt,
      issues[id] ?? null,
      observation?.checkedAt ?? null,
      observation ? JSON.stringify(checkedObservation(observation)) : null,
      companyId,
      id,
    );
  }
}
