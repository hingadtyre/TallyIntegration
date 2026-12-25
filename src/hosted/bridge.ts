import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import {
  TallyIdentityError,
  type TallyCompany,
  type TallyStockItem,
  type TallyLedger,
  type TallySalesBill,
} from '../adapters/tally.js';
import type { TallyRead, ConnectorJob, ConnectorStatus, Computer } from '../shared/connector.js';
import {
  ConnectorUnavailableError,
  connectorProtocol,
  registrationEnded,
} from '../shared/connector.js';
import { InputError } from '../server/validation.js';
import { digest } from './access.js';

function registrationCutoff() {
  return Date.now() - 15 * 60_000;
}

function companies(value: unknown): TallyCompany[] {
  if (
    !Array.isArray(value) ||
    value.length > 500 ||
    value.some(
      (c) =>
        !c ||
        typeof c.name !== 'string' ||
        !c.name.trim() ||
        typeof c.externalId !== 'string' ||
        !c.externalId.trim(),
    ) ||
    new Set(value.map((c) => c.externalId)).size !== value.length
  )
    throw new InputError('Invalid list of Tally companies.');
  return value.map(({ name, externalId }) => ({ name, externalId }));
}
function validResults(read: TallyRead, rows: unknown[]): boolean {
  const ids = new Set<string>();
  return rows.every((row) => {
    if (
      !row ||
      typeof row !== 'object' ||
      !('externalId' in row) ||
      typeof row.externalId !== 'string' ||
      !row.externalId.trim() ||
      ids.has(row.externalId)
    )
      return false;
    ids.add(row.externalId);
    const record = row as Record<string, unknown>;
    if (read.kind === 'bills')
      return (
        ['number', 'date', 'reference', 'narration'].every(
          (key) => typeof record[key] === 'string',
        ) &&
        Array.isArray(record.lines) &&
        record.lines.every(
          (line) =>
            line &&
            typeof line.itemExternalId === 'string' &&
            typeof line.unit === 'string' &&
            Number.isFinite(line.quantity),
        )
      );
    if (typeof record.name !== 'string' || !record.name.trim()) return false;
    return (
      read.kind !== 'stock' ||
      (typeof record.unit === 'string' &&
        (record.physical === null || Number.isFinite(record.physical)))
    );
  });
}
interface Pending {
  job: ConnectorJob;
  sent: boolean;
  resolve: (rows: unknown[]) => void;
  reject: (error: Error) => void;
}
export class HostedBridge {
  private pending = new Map<string, Pending>();
  private seen = 0;
  private incompatible = false;
  private wake: (() => void) | undefined;
  constructor(private readonly db: DatabaseSync) {}
  private computer(active: boolean): Computer | null {
    const row = this.db
      .prepare('SELECT * FROM computers WHERE active=? AND (active=1 OR registered>?)')
      .get(Number(active), registrationCutoff());
    return row
      ? {
          id: digest(String(row.token)),
          label: String(row.label),
          companies: companies(JSON.parse(String(active ? row.selected : row.companies))),
        }
      : null;
  }
  status(): ConnectorStatus {
    return {
      active: this.computer(true),
      candidate: this.computer(false),
      online: Date.now() - this.seen < 30_000 && !this.incompatible,
      needsUpdate: this.incompatible,
      lastSeen: this.seen || null,
    };
  }
  register(token: unknown, label: unknown, available: unknown, authorize?: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      authorize?.();
      if (
        typeof token !== 'string' ||
        !/^[a-f0-9]{64}$/.test(token) ||
        typeof label !== 'string' ||
        !label.trim() ||
        label.length > 100
      )
        throw new InputError('Invalid connector registration.');
      const loaded = companies(available);
      if (!loaded.length)
        throw new InputError('Open the intended company in Tally and register again.');
      if (this.db.prepare('SELECT 1 FROM computers WHERE active=1 AND token=?').get(digest(token)))
        throw new InputError('This computer is already designated.', 409);
      this.db.exec('DELETE FROM computers WHERE active=0');
      this.db
        .prepare('INSERT INTO computers(token,label,companies,registered) VALUES(?,?,?,?)')
        .run(digest(token), label, JSON.stringify(loaded), Date.now());
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  activate(id: unknown, selection: unknown, required: string[], beforeCommit?: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const candidate = this.computer(false);
      if (!candidate) {
        const expired = this.db.prepare('SELECT token FROM computers WHERE active=0').get();
        if (expired && id === digest(String(expired.token)))
          throw new InputError(
            'This registration expired. Run Install.cmd -Reconnect on the intended Tally computer and confirm it in Connections within 15 minutes.',
            409,
          );
      }
      if (!candidate || id !== candidate.id || !Array.isArray(selection) || !selection.length)
        throw new InputError('Open a current computer registration and select companies.', 409);
      const chosen = candidate.companies.filter((c) => selection.includes(c.externalId));
      const previous = this.computer(true);
      const requiredIds = [...required, ...(previous?.companies.map((c) => c.externalId) ?? [])];
      if (chosen.length !== selection.length || requiredIds.some((k) => !selection.includes(k)))
        throw new InputError(
          'Load and select the existing workspace companies on the replacement PC.',
          409,
        );
      this.db.exec('DELETE FROM computers WHERE active=1');
      this.db
        .prepare('UPDATE computers SET active=1,selected=? WHERE active=0')
        .run(JSON.stringify(chosen));
      // Stock resides in a separate database. Persist invalidation before granting the new source authority.
      beforeCommit?.();
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    this.close(new TallyIdentityError('The designated Tally computer changed.'));
    this.seen = 0;
    this.incompatible = false;
  }
  close(error: Error = new Error('The Tally connector is stopping.')) {
    this.wake?.();
    for (const work of [...this.pending.values()]) work.reject(error);
  }
  authorized(token: string) {
    // Existing connectors stop polling only on the workspace's exact registration-ended response.
    const row = this.db
      .prepare('SELECT active FROM computers WHERE token=? AND (active=1 OR registered>?)')
      .get(digest(token), registrationCutoff());
    if (!row) throw new InputError(registrationEnded, 401);
    if (!row.active) throw new InputError('Confirm this computer in Connections.', 409);
  }
  async poll(token: string, protocol: unknown) {
    this.authorized(token);
    this.seen = Date.now();
    this.incompatible = protocol !== connectorProtocol;
    if (this.incompatible) throw new InputError('Install the current Windows connector.', 426);
    if (![...this.pending.values()].some((p) => !p.sent)) {
      this.wake?.();
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          if (this.wake === done) this.wake = undefined;
          resolve();
        };
        const timer = setTimeout(done, 8000);
        this.wake = done;
      });
    }
    this.authorized(token);
    // An idle timeout or a new job wakes the server even if the PC has lost power.
    const work = [...this.pending.values()].find((p) => !p.sent);
    if (work) work.sent = true;
    return work?.job ?? null;
  }
  finish(token: string, id: unknown, rows: unknown, error: unknown, identity: unknown) {
    this.authorized(token);
    this.seen = Date.now();
    const work = this.pending.get(String(id));
    if (!work?.sent) return;
    if (typeof error === 'string') {
      work.reject(
        identity === true
          ? new TallyIdentityError(error.slice(0, 500))
          : new Error(error.slice(0, 500)),
      );
      return;
    }
    if (!Array.isArray(rows) || !validResults(work.job.read, rows)) {
      work.reject(new TallyIdentityError('The connector returned invalid Tally records.'));
      return;
    }
    work.resolve(rows);
  }
  private async read<T>(endpoint: string, read: TallyRead): Promise<T[]> {
    const status = this.status();
    if (!status.active || !status.online)
      throw new ConnectorUnavailableError('The designated Tally computer is unavailable.');
    const selected = status.active.companies;
    if ('company' in read && !selected.some((c) => c.externalId === read.company.externalId))
      throw new TallyIdentityError('This company is not connected to this workspace.');
    if (this.pending.size >= 128)
      throw new ConnectorUnavailableError('The connector is busy. Retry the read.');
    const id = randomUUID();
    const rows = await new Promise<unknown[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        const detail = this.pending.get(id)?.sent
          ? 'The connector did not return this read in time.'
          : 'The connector did not collect this read in time.';
        finish(() => reject(new ConnectorUnavailableError(detail)));
      }, 60_000);
      const finish = (action: () => void) => {
        clearTimeout(timer);
        this.pending.delete(id);
        action();
      };
      this.pending.set(id, {
        job: { id, endpoint, read },
        sent: false,
        resolve: (r) => finish(() => resolve(r)),
        reject: (e) => finish(() => reject(e)),
      });
      this.wake?.();
    });
    return (
      read.kind === 'companies'
        ? companies(rows).filter((c) => selected.some((s) => s.externalId === c.externalId))
        : rows
    ) as T[];
  }
  reader = (endpoint: string) => ({
    listCompanies: () => this.read<TallyCompany>(endpoint, { kind: 'companies' }),
    readStock: (company: TallyCompany, asOf?: string) =>
      this.read<TallyStockItem>(endpoint, { kind: 'stock', company, asOf }),
    listLedgers: (company: TallyCompany) =>
      this.read<TallyLedger>(endpoint, { kind: 'ledgers', company }),
    readSalesBills: (company: TallyCompany, ledgerId: string, from: string, to: string) =>
      this.read<TallySalesBill>(endpoint, { kind: 'bills', company, ledgerId, from, to }),
  });
}
