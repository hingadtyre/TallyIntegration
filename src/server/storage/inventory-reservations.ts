import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type {
  InventoryReservationCheck,
  ReservationBlocker,
  ReservationCheckSummary,
  ReservationInputs,
  SavedReservationInput,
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

function validSources(value: VerifiedItemReservations): boolean {
  const { sources, calculatedAt } = value;
  if (!sources) return calculatedAt === undefined || Number.isFinite(Date.parse(calculatedAt));
  return (
    Number.isFinite(Date.parse(sources.tallyAt)) &&
    (calculatedAt === undefined || Number.isFinite(Date.parse(calculatedAt))) &&
    (sources.tallyIssue === undefined || typeof sources.tallyIssue === 'string') &&
    Array.isArray(sources.sellers) &&
    new Set(sources.sellers.map((row) => row?.accountId)).size === sources.sellers.length &&
    sources.sellers.every(
      (row) =>
        row &&
        typeof row.accountId === 'string' &&
        row.accountId &&
        Number.isFinite(Date.parse(row.checkedAt)) &&
        (row.issue === undefined || typeof row.issue === 'string'),
    )
  );
}

function validReference(row: { accountId: string; orderId: string }) {
  return (
    row &&
    typeof row.accountId === 'string' &&
    row.accountId.trim() &&
    typeof row.orderId === 'string' &&
    row.orderId.trim()
  );
}

function validReservedOrders({ bySeller, reservedOrders }: VerifiedItemReservations) {
  if (reservedOrders === undefined) return true;
  if (!Array.isArray(reservedOrders)) return false;
  // Older saved inputs may have a remainder we cannot attribute to an order.
  const remaining = new Map(bySeller.map(({ accountId, units }) => [accountId, units]));
  const seen = new Set<string>();
  for (const order of reservedOrders) {
    if (!validReference(order) || Object.keys(order).length !== 3) return false;
    const { accountId, orderId, units } = order;
    const key = JSON.stringify([accountId, orderId]);
    const available = remaining.get(accountId) ?? 0;
    if (seen.has(key) || !Number.isSafeInteger(units) || units <= 0 || units > available)
      return false;
    remaining.set(accountId, available - units);
    seen.add(key);
  }
  return true;
}

function checkedObservation(value: VerifiedItemReservations): VerifiedItemReservations {
  const validUnits = (n: number) => Number.isSafeInteger(n) && n >= 0;
  if (
    !value ||
    (value.evidenceVersion !== undefined && typeof value.evidenceVersion !== 'string') ||
    (value.billingEvidenceVersion !== undefined &&
      typeof value.billingEvidenceVersion !== 'string') ||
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
    value.bySeller.reduce((total, row) => total + row.units, 0) !== value.units ||
    !validReservedOrders(value) ||
    (value.orderScanComplete !== undefined && typeof value.orderScanComplete !== 'boolean') ||
    !validSources(value)
  )
    throw new InvalidStoredState('inventory reservation', 'invalid verified item balance');
  return value;
}

function checkedInput(input: SavedReservationInput): SavedReservationInput {
  if (
    !Number.isFinite(Date.parse(input.checkedAt)) ||
    typeof input.unit !== 'string' ||
    !Number.isSafeInteger(input.units) ||
    input.units < 0 ||
    (input.orders !== undefined &&
      (!input.orders ||
        typeof input.orders !== 'object' ||
        Array.isArray(input.orders) ||
        Object.entries(input.orders).some(
          ([id, units]) => !id || !Number.isSafeInteger(units) || units < 0,
        ) ||
        Object.values(input.orders).reduce((sum, units) => sum + units, 0) !== input.units))
  ) {
    throw new InvalidStoredState('reservation input', 'invalid seller units or order evidence');
  }
  return input;
}

function inputFromRow(row: Record<string, SQLOutputValue>) {
  return checkedInput({
    checkedAt: String(row.checked_at),
    unit: String(row.unit),
    units: Number(row.units),
    ...(row.orders !== null && { orders: JSON.parse(String(row.orders)) }),
  });
}

export function verifyReservationInputs(database: DatabaseSync): void {
  for (const row of database
    .prepare('SELECT checked_at, unit, units, orders FROM reservation_inputs')
    .iterate())
    inputFromRow(row);
}

export function readReservationInputs(
  database: DatabaseSync,
  companyId: string,
  itemId?: string,
): ReservationInputs {
  const items: ReservationInputs = Object.create(null);
  const query = 'SELECT * FROM reservation_inputs WHERE company_id = ? AND invalidated = 0';
  const rows =
    itemId === undefined
      ? database.prepare(query).iterate(companyId)
      : database.prepare(query + ' AND item_id = ?').iterate(companyId, itemId);
  for (const row of rows) {
    const item = (items[String(row.item_id)] ??= Object.create(null));
    item[String(row.account_id)] = inputFromRow(row);
  }
  return items;
}

/** Preserve independent reservation checks when a listing first supplies stock. Keep other
 * items' observations and invalidation timestamps across the generation change.
 * The new generation still rejects writes from an in-flight older check. */
export function retainUnchangedReservationItems(
  database: DatabaseSync,
  companyId: string,
  changedItemIds: Set<string>,
  updateCoverage: () => void,
) {
  const restore = captureReservationHistory(database, companyId, changedItemIds);
  updateCoverage();
  restore();
}

/** Capture inside the writer's transaction. Restore only after a generation change
 * has cleared these rows and equivalence of their stock inputs has been proved. */
export function captureReservationHistory(
  database: DatabaseSync,
  companyId: string,
  changedItemIds?: Set<string>,
) {
  const summary =
    !changedItemIds &&
    database
      .prepare(
        'SELECT company_id, attempted_at, issue, last_successful_at, latest_failed FROM inventory_reservation_checks WHERE company_id = ?',
      )
      .get(companyId);
  const otherItems = ' WHERE company_id = ? AND item_id NOT IN (SELECT value FROM json_each(?))';
  const changed = JSON.stringify([...(changedItemIds ?? [])]);
  const inputs = database
    .prepare(
      'SELECT company_id, item_id, account_id, checked_at, invalidated, unit, units, orders FROM reservation_inputs' +
        otherItems,
    )
    .all(companyId, changed);
  const observations = database
    .prepare(
      'SELECT company_id, item_id, attempted_at, issue, verified_at, observation FROM inventory_reservation_items' +
        otherItems,
    )
    .all(companyId, changed);
  return () => {
    if (summary)
      database
        .prepare(
          `INSERT INTO inventory_reservation_checks(company_id,attempted_at,issue,last_successful_at,latest_failed)
        VALUES ($company_id,$attempted_at,$issue,$last_successful_at,$latest_failed)`,
        )
        .run(summary);
    const saveInput = database.prepare(`
    INSERT INTO reservation_inputs(company_id,item_id,account_id,checked_at,invalidated,unit,units,orders)
    VALUES ($company_id,$item_id,$account_id,$checked_at,$invalidated,$unit,$units,$orders)
  `);
    for (const input of inputs) saveInput.run(input);
    const saveObservation = database.prepare(`
    INSERT INTO inventory_reservation_items(company_id,item_id,attempted_at,issue,verified_at,observation)
    VALUES ($company_id,$item_id,$attempted_at,$issue,$verified_at,$observation)
  `);
    for (const observation of observations) saveObservation.run(observation);
  };
}

function sameScope(
  current: InventoryReservationScope | undefined,
  expected: InventoryReservationScope,
) {
  return (
    current &&
    current.from === expected.from &&
    current.signature === expected.signature &&
    current.generation === expected.generation
  );
}

export function writeReservationInputs(
  database: DatabaseSync,
  companyId: string,
  scope: InventoryReservationScope,
  inputs: ReservationInputs,
  invalid?: Record<string, string[]>,
  attemptedAt?: string,
) {
  if (!sameScope(readInventoryReservationScope(database, companyId), scope)) return;
  const save = database.prepare(`
    INSERT INTO reservation_inputs(company_id, item_id, account_id, checked_at, unit, units, orders)
    SELECT company_id, id, ?, ?, unit, ?, ? FROM stock_items WHERE company_id = ? AND id = ? AND unit = ?
    ON CONFLICT(company_id, item_id, account_id) DO UPDATE SET
      checked_at = excluded.checked_at, unit = excluded.unit, units = excluded.units, orders = excluded.orders, invalidated = 0
    WHERE excluded.checked_at > checked_at OR (excluded.checked_at = checked_at AND invalidated = 0)
  `);
  for (const [itemId, sellers] of Object.entries(inputs)) {
    for (const [accountId, input] of Object.entries(sellers)) {
      checkedInput(input);
      save.run(
        accountId,
        input.checkedAt,
        input.units,
        input.orders ? JSON.stringify(input.orders) : null,
        companyId,
        itemId,
        input.unit,
      );
    }
  }
  if (invalid) {
    if (!attemptedAt || !Number.isFinite(Date.parse(attemptedAt)))
      throw new InvalidStoredState('reservation input', 'missing check time for invalidation');
    // Keep the check time even for an item with no prior input: an older
    // overlapping success must not revive evidence disproved by this check.
    const invalidate = database.prepare(`
      INSERT INTO reservation_inputs(company_id, item_id, account_id, checked_at, unit, units, invalidated)
      SELECT company_id, id, ?, ?, unit, 0, 1 FROM stock_items WHERE company_id = ? AND id = ?
      ON CONFLICT(company_id, item_id, account_id) DO UPDATE SET
        checked_at = excluded.checked_at, invalidated = 1
      WHERE excluded.checked_at >= checked_at
    `);
    for (const [itemId, accounts] of Object.entries(invalid))
      for (const accountId of accounts) invalidate.run(accountId, attemptedAt, companyId, itemId);
  }
}

// The issue belongs to the latest attempt, while the observation can be much older.
// Keep its optional details in the same field so both follow the same update rules.
interface ReservationIssue {
  message?: string;
  blockers?: ReservationBlocker[];
  summary?: ReservationCheckSummary;
}

function checkedIssue(issue: ReservationIssue, company: boolean) {
  const { message, blockers, summary } = issue;
  if (
    (message !== undefined && typeof message !== 'string') ||
    (blockers !== undefined &&
      (company ||
        !message ||
        !Array.isArray(blockers) ||
        !blockers.every(
          (row) =>
            validReference(row) &&
            Object.keys(row).length === 3 &&
            typeof row.reason === 'string' &&
            row.reason.trim(),
        ))) ||
    (summary !== undefined &&
      (!company ||
        !summary ||
        Object.keys(summary).length !== 4 ||
        ![summary.verified, summary.saved, summary.mappedIssues, summary.unmappedUnknown].every(
          (n) => Number.isSafeInteger(n) && n >= 0,
        )))
  )
    throw new InvalidStoredState('inventory reservation', 'invalid reservation check details');
  return issue;
}

function storedIssue(issue: ReservationIssue, company: boolean) {
  if (!issue.summary && !issue.blockers?.length) return issue.message ?? null;
  return JSON.stringify({ reservationIssue: 1, ...checkedIssue(issue, company) });
}

function readIssue(value: SQLOutputValue, company: boolean): ReservationIssue {
  if (value === null) return {};
  const text = String(value);
  // Previous checks store just their human-readable message.
  if (!text.startsWith('{"reservationIssue":1,')) return { message: text };
  return checkedIssue(JSON.parse(text), company);
}

/** Dashboard reads may be scoped to just the listings on a marketplace page. */
export function readInventoryReservations(
  database: DatabaseSync,
  itemIds?: string[],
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
    const { message, summary } = readIssue(row.issue, true);
    if (message !== undefined) check.error = message;
    if (summary) check.summary = summary;
  }
  const rows = itemIds
    ? database
        .prepare(
          'SELECT * FROM inventory_reservation_items WHERE item_id IN (SELECT value FROM json_each(?))',
        )
        .iterate(JSON.stringify(itemIds))
    : database.prepare('SELECT * FROM inventory_reservation_items').iterate();
  for (const row of rows) {
    const check = company(String(row.company_id));
    if (row.observation !== null)
      check.items[String(row.item_id)] = checkedObservation(JSON.parse(String(row.observation)));
    // A later failure of the entire company check supersedes an older item-specific reason.
    const newerCompanyIssue =
      check.error && check.attemptedAt && check.attemptedAt > String(row.attempted_at);
    if (row.issue !== null && !newerCompanyIssue) {
      const id = String(row.item_id);
      const { message, blockers } = readIssue(row.issue, false);
      if (message === undefined)
        throw new InvalidStoredState('inventory reservation', 'missing item issue');
      check.issues[id] = message;
      if (blockers) (check.blockers ??= {})[id] = blockers;
      const observation = check.items[id];
      // A newer failure can retain an older mixed observation. Only flag
      // fallback when that calculation belongs to this particular attempt.
      if (observation?.sources && observation.calculatedAt === row.attempted_at)
        (check.usingSaved ??= {})[id] = true;
    }
  }
  // A single item can require a full seller search before the first company
  // reservation check. A tracking setup alone is not a reservation result.
  if (companies.size) {
    for (const row of database
      .prepare(
        'SELECT company_id, checked_through FROM stock_coverage WHERE checked_through IS NOT NULL',
      )
      .iterate()) {
      const check = companies.get(String(row.company_id));
      if (check) check.ordersCheckedThrough = String(row.checked_through);
    }
  }
  return Object.fromEntries(companies);
}

export interface InventoryReservationSaveOptions {
  scope: InventoryReservationScope;
  complete?: boolean;
  incomplete?: boolean;
  companyIssue?: string;
  blockers?: Record<string, ReservationBlocker[]>;
  summary?: ReservationCheckSummary;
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
  if (!sameScope(current, options.scope)) return;
  if (options.complete || options.companyIssue) {
    const failed =
      Boolean(options.companyIssue || options.incomplete) || Object.keys(issues).length > 0;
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
      .run(
        companyId,
        checkedAt,
        storedIssue({ message: options.companyIssue, summary: options.summary }, true),
        Number(failed),
      );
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
  // A new calculation can carry an old seller cutoff. Order the display history
  // by the calculation time while verified_at retains the original cutoff.
  const newerObservation = `excluded.observation IS NOT NULL AND (observation IS NULL OR
    coalesce(json_extract(excluded.observation, '$.calculatedAt'), excluded.verified_at) >=
    coalesce(json_extract(observation, '$.calculatedAt'), verified_at))`;
  const save = database.prepare(`
    INSERT INTO inventory_reservation_items (company_id, item_id, attempted_at, issue, verified_at, observation)
    SELECT company_id, id, ?, ?, ?, ? FROM stock_items WHERE company_id = ? AND id = ?
    ON CONFLICT(company_id, item_id) DO UPDATE SET
      attempted_at = max(attempted_at, excluded.attempted_at),
      issue = CASE WHEN excluded.attempted_at >= attempted_at THEN excluded.issue ELSE issue END,
      verified_at = CASE WHEN ${newerObservation} THEN excluded.verified_at ELSE verified_at END,
      observation = CASE WHEN ${newerObservation} THEN excluded.observation ELSE observation END
    WHERE excluded.attempted_at > attempted_at OR (${newerObservation})
  `);
  for (const id of new Set([...Object.keys(items), ...Object.keys(issues)])) {
    const observation = items[id];
    save.run(
      checkedAt,
      storedIssue({ message: issues[id], blockers: options.blockers?.[id] }, false),
      observation?.checkedAt ?? null,
      observation ? JSON.stringify(checkedObservation(observation)) : null,
      companyId,
      id,
    );
  }
}
