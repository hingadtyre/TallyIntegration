import type { DatabaseSync } from 'node:sqlite';
import { validFsn, validPaise, type ReturnRegister } from '../../shared/returns.js';
import { calendarDay, followUpFor, observedSeller } from '../seller-returns.js';
import { InputError } from '../validation.js';
import { InvalidStoredState } from './validation.js';

function text(value: unknown) {
  return typeof value === 'string' && !!value.trim();
}

function date(value: unknown) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function checkedRegister(data: ReturnRegister, sellerId: string | null): ReturnRegister {
  const check = data?.lastCheck;
  if (
    !Array.isArray(data?.items) ||
    (check !== undefined &&
      (!check ||
        !date(check.checkedAt) ||
        !calendarDay(check.from) ||
        !calendarDay(check.to) ||
        check.from > check.to))
  )
    throw new InvalidStoredState('return register', 'has invalid items or check dates');
  const ids = new Set<string>();
  for (const item of data.items) {
    if (
      !item ||
      !text(item.returnId) ||
      ids.has(item.returnId) ||
      !text(item.orderId) ||
      !text(item.orderItemId) ||
      !['customer_return', 'courier_return'].includes(item.type) ||
      !['created', 'completed', 'cancelled'].includes(item.status) ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1 ||
      !Number.isSafeInteger(item.version) ||
      item.version < 0 ||
      !date(item.createdDate) ||
      !date(item.checkedAt) ||
      (item.orderDate !== undefined && !date(item.orderDate)) ||
      (item.updatedDate !== undefined && !date(item.updatedDate)) ||
      (item.expectedDate !== undefined && !date(item.expectedDate)) ||
      (item.fsn !== undefined && !validFsn(item.fsn)) ||
      [item.originalPackageCount, item.originalQuantity].some(
        (value) => value !== undefined && (!Number.isSafeInteger(value) || value < 1),
      ) ||
      (item.sellingPricePaise !== undefined && !validPaise(item.sellingPricePaise)) ||
      [
        item.shipmentStatus,
        item.trackingId,
        item.shipmentId,
        item.courierName,
        item.sku,
        item.reason,
        item.subReason,
      ].some((value) => value !== undefined && typeof value !== 'string') ||
      (item.replacement !== undefined && typeof item.replacement !== 'boolean') ||
      (item.missing !== undefined && typeof item.missing !== 'boolean')
    )
      throw new InvalidStoredState('return register', 'contains an invalid or duplicate return');
    ids.add(item.returnId);
    if (item.followUp !== undefined) {
      try {
        // A backup remains readable even if the restoring computer's clock is behind.
        const checked = followUpFor(item, item.followUp, '9999-12-31');
        if (Object.hasOwn(item.followUp, 'settlement')) item.followUp = checked;
      } catch {
        throw new InvalidStoredState(
          'return register',
          'contains invalid receipts, prices or SPF claim details',
        );
      }
    }
    // A reverse shipment may supply the seller ID before the listing catalogue does.
    if (item.sellerId !== undefined) {
      sellerId ??= item.sellerId;
      if (!text(item.sellerId) || item.sellerId !== sellerId)
        throw new InvalidStoredState('return register', 'contains a different seller');
    }
  }
  return data;
}

export class ReturnRegisters {
  constructor(private readonly db: DatabaseSync) {}

  // A seller may first be identified by a return, before the listing API supplies an ID.
  // This evidence can reject a conflict, but cannot replace catalogue verification.
  checkSeller(accountId: string, sellerId: string | null) {
    if (!sellerId) return;
    const accounts = this.db.prepare(`
      SELECT a.account_id, COALESCE(a.seller_id, (
        SELECT json_extract(item.value, '$.sellerId') FROM json_each(r.body, '$.items') item
        WHERE json_extract(item.value, '$.sellerId') IS NOT NULL LIMIT 1
      )) AS known FROM marketplace_accounts a
      LEFT JOIN flipkart_return_registers r USING(account_id)
    `);
    for (const account of accounts.iterate()) {
      if (account.account_id === accountId && account.known && account.known !== sellerId)
        throw new InputError(
          'Saved returns belong to a different seller. Check the selected account.',
          409,
        );
      if (account.account_id !== accountId && account.known === sellerId)
        throw new InputError('This seller is already added. Use its existing account tile.', 409);
    }
  }

  read(accountId: string, sellerId: string | null): ReturnRegister {
    const row = this.db
      .prepare(
        `SELECT r.body FROM flipkart_return_registers r JOIN marketplace_accounts a USING(account_id)
         WHERE account_id = ? AND a.seller_id IS ? AND r.seller_id IS a.seller_id`,
      )
      .get(accountId, sellerId);
    return row ? checkedRegister(JSON.parse(String(row.body)), sellerId) : { items: [] };
  }

  write(accountId: string, sellerId: string | null, data: ReturnRegister): void {
    checkedRegister(data, sellerId);
    this.checkSeller(accountId, sellerId ?? observedSeller(data));
    // Guard both a first insert and subsequent edits against an account change during a refresh.
    const result = this.db
      .prepare(
        `INSERT INTO flipkart_return_registers (account_id, seller_id, body)
         SELECT account_id, seller_id, ? FROM marketplace_accounts
         WHERE account_id = ? AND seller_id IS ?
         ON CONFLICT(account_id) DO UPDATE SET body = excluded.body
         WHERE flipkart_return_registers.seller_id IS excluded.seller_id`,
      )
      .run(JSON.stringify(data), accountId, sellerId);
    if (!result.changes)
      throw new InvalidStoredState('return register', 'does not match the selected seller');
  }

  /** Called inside the catalogue import after it has verified listing continuity. */
  identifySeller(accountId: string, sellerId: string): void {
    const data = this.read(accountId, null);
    checkedRegister(data, sellerId);
    this.db
      .prepare(
        'UPDATE flipkart_return_registers SET seller_id = ? WHERE account_id = ? AND seller_id IS NULL',
      )
      .run(sellerId, accountId);
  }
}

export function verifyReturnRegisters(db: DatabaseSync) {
  const registers = new Map<string, ReturnRegister>();
  const storage = new ReturnRegisters(db);
  const rows = db.prepare(`
    SELECT r.account_id, r.seller_id, r.body, a.account_id AS account, a.seller_id AS seller
    FROM flipkart_return_registers r LEFT JOIN marketplace_accounts a USING(account_id)
  `);
  for (const row of rows.iterate()) {
    if (!row.account || row.seller_id !== row.seller)
      throw new InvalidStoredState('return register', 'does not match its seller account');
    const data = checkedRegister(JSON.parse(String(row.body)), row.seller as string | null);
    try {
      storage.checkSeller(
        String(row.account_id),
        (row.seller as string | null) ?? observedSeller(data),
      );
    } catch {
      throw new InvalidStoredState('return register', 'conflicts with another seller account');
    }
    registers.set(String(row.account_id), data);
  }
  return registers;
}
