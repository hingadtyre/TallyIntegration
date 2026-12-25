import {
  TallyIdentityError,
  validateTallyUrl,
  type TallyCompany,
  type TallyStockItem,
} from '../adapters/tally.js';
import type { Company, Snapshot } from '../shared/contracts.js';
import { ConnectorUnavailableError } from '../shared/connector.js';
import { recordActivity } from './activity.js';
import type { Diagnostics } from './diagnostics.js';
import type { Store } from './store.js';

export interface TallyReader {
  listCompanies(): Promise<TallyCompany[]>;
  readStock(company: TallyCompany): Promise<TallyStockItem[]>;
}
export type TallyReaderFactory = (endpoint: string) => TallyReader;
function invalidateStockSource(state: Snapshot, companyId: string): void {
  for (const item of state.items) {
    if (item.companyId === companyId && item.observedAt !== null) {
      item.version++;
      item.observedAt = null;
    }
  }
}

function mergeStock(
  state: Snapshot,
  company: Company,
  items: TallyStockItem[],
  at: string,
  observedAtStart: ReadonlySet<string>,
): number {
  const companyId = company.id;
  // A bill check can retire stock while this request is in flight. Keep that
  // item's history untouched until a read that starts after the retirement.
  const held = new Set(
    state.items
      .filter((item) => item.observedAt === null && observedAtStart.has(item.id))
      .map((item) => item.id),
  );
  const seenIds = new Set(held);
  if (held.size && items.every((item) => held.has(`${companyId}:${item.externalId}`))) {
    company.stockIssue = 'not-checked';
  } else {
    company.lastSuccess = at;
    delete company.stockIssue;
  }
  for (const incoming of items) {
    const itemId = `${companyId}:${incoming.externalId}`;
    if (held.has(itemId)) continue;
    seenIds.add(itemId);
    const existing = state.items.find((row) => row.id === itemId);
    if (existing) {
      const balanceChanged = existing.physical !== incoming.physical;
      const unitChanged = existing.unit !== incoming.unit;
      const metadataChanged = unitChanged || existing.name !== incoming.name;
      const availableAgain = existing.observedAt === null;
      if (unitChanged && existing.keepBackUnits > 0)
        existing.keepBackPreviousUnit ??= existing.unit;
      if (balanceChanged || metadataChanged) existing.version++;
      Object.assign(existing, incoming, { observedAt: at });
      if (balanceChanged || metadataChanged || availableAgain) {
        for (const listing of state.listings.filter((row) => row.itemId === itemId)) {
          if (unitChanged) {
            delete listing.fallbackSyncQuantity;
            listing.verified = false;
            listing.syncPendingItemVersion = null;
            listing.orderSyncPending = null;
            listing.version++;
            listing.packEvidence = 'Tally base unit changed. Review the mapping and Set of.';
          } else if (
            incoming.physical !== null &&
            (balanceChanged || listing.syncPendingItemVersion != null) &&
            company.automation &&
            !listing.paused &&
            listing.verified
          ) {
            listing.syncPendingItemVersion = existing.version;
          }
        }
      }
    } else {
      state.items.push({
        ...incoming,
        id: itemId,
        companyId,
        brand: '',
        observedAt: at,
        version: 1,
        lowStockThreshold: 5,
        keepBackUnits: 0,
      });
    }
  }
  for (const missing of state.items.filter(
    (row) => row.companyId === companyId && !seenIds.has(row.id),
  )) {
    if (missing.physical !== null) missing.version++;
    missing.physical = null;
    missing.observedAt = null;
  }
  return held.size;
}

/** Only a complete read of a company can replace its saved stock. */
export class StockRefresh {
  private endpointRevision = 0;
  private connectorUnavailable = false;
  private readonly missedByConnector = new Set<string>();

  describeConnection(state: Snapshot) {
    if (this.connectorUnavailable) state.connectorUnavailable = true;
    for (const company of state.companies) {
      if (company.stockIssue === 'read-failed' && this.missedByConnector.has(company.id))
        company.missedByConnector = true;
    }
  }

  constructor(
    private readonly store: Store,
    private readonly createReader: TallyReaderFactory,
    private readonly diagnostics: Diagnostics,
  ) {}

  sourceChanged(): void {
    this.endpointRevision++;
    this.connectorUnavailable = false;
    this.missedByConnector.clear();
  }

  async run(companyId?: string, operation: 'stock' | 'discovery' = 'stock'): Promise<boolean> {
    const discoveryOnly = operation === 'discovery';
    const startedAt = Date.now();
    const initial = this.store.readStockWithoutActivity();
    if (initial.mode === 'demo') {
      if (discoveryOnly) return true;
      this.store.update((state) => {
        const at = new Date().toISOString();
        const demoCompanies = state.companies.filter((company) => company.source === 'demo');
        const demoCompanyIds = new Set(demoCompanies.map((company) => company.id));
        // An offline restore invalidates observations; explicit sample refresh can
        // revalidate those local fixtures without inventing a real source read.
        for (const company of demoCompanies) {
          company.lastSuccess ??= at;
          delete company.stockIssue;
        }
        for (const item of state.items) {
          if (demoCompanyIds.has(item.companyId)) item.observedAt ??= at;
        }
        state.connection.lastChecked = at;
        state.connection.message = 'Sample observations retained. No Tally or marketplace calls.';
        recordActivity(state, 'refresh', 'Sample data refreshed. No external calls.');
      });
      return true;
    }

    const revision = this.endpointRevision;
    const endpoint = initial.settings.tallyUrl;
    // Each read starts immediately after discovery or the preceding company's save.
    let latestItems = initial.items;
    const save = (change: (state: Snapshot) => void) =>
      this.store.update((state) => {
        // The seller may change the address and even switch back during a slow read.
        if (
          revision !== this.endpointRevision ||
          (state.settings.tallyUrl !== endpoint &&
            validateTallyUrl(state.settings.tallyUrl) !== validateTallyUrl(endpoint))
        )
          return false;
        change(state);
        latestItems = state.items;
        return true;
      });
    let reader: TallyReader;
    let discovered: TallyCompany[];
    try {
      reader = this.createReader(endpoint);
      discovered = await reader.listCompanies();
    } catch (error) {
      this.diagnostics.error('tally-refresh', error);
      save((state) => {
        this.connectorUnavailable = error instanceof ConnectorUnavailableError;
        for (const company of state.companies) {
          if (company.source !== 'tally') continue;
          // A failed discovery makes the last balance a saved input. Never
          // promote a previously unloaded company to a usable source.
          if (company.stockIssue === 'unloaded') continue;
          if (this.connectorUnavailable) this.missedByConnector.add(company.id);
          else this.missedByConnector.delete(company.id);
          company.stockIssue = 'read-failed';
          if (error instanceof TallyIdentityError) invalidateStockSource(state, company.id);
        }
        state.connection = {
          tally: this.connectorUnavailable ? 'not-checked' : 'offline',
          message: this.connectorUnavailable
            ? 'The connector was unavailable. Tally could not be verified. Saved stock was retained.'
            : 'Could not discover Tally companies. Open Tally, load your company and check the connection address. Any previously saved stock is retained.',
          lastChecked: new Date().toISOString(),
          nextPoll: state.connection.nextPoll,
        };
        recordActivity(state, 'tally-refresh', state.connection.message, { level: 'warning' });
      });
      return false;
    }

    const loadedIds = new Set(discovered.map((row) => `tally:${row.externalId}`));
    const unavailable: string[] = [];
    const connected = save((state) => {
      this.connectorUnavailable = false;
      for (const company of state.companies) {
        if (company.source !== 'tally' || loadedIds.has(company.id)) continue;
        company.stockIssue = 'unloaded';
        invalidateStockSource(state, company.id);
        if (!companyId || company.id === companyId) unavailable.push(company.name);
      }
      state.connection = {
        tally: 'online',
        message: 'Connected to Tally. Checking company stock.',
        lastChecked: new Date().toISOString(),
        nextPoll: state.connection.nextPoll,
      };
      if (discoveryOnly) {
        for (const found of discovered) {
          const id = `tally:${found.externalId}`;
          const company = state.companies.find((row) => row.id === id);
          if (company) {
            company.name = found.name;
            if (company.stockIssue === 'unloaded') company.stockIssue = 'not-checked';
          } else {
            state.companies.push({
              id,
              name: found.name,
              source: 'tally',
              automation: false,
              stockIssue: 'not-checked',
              lastSuccess: null,
            });
          }
        }
        state.connection.message = discovered.length
          ? `Connected to Tally. Found ${discovered.map((row) => row.name).join(', ')}. Use Refresh inventory to read stock now.`
          : 'Connected to Tally. No companies are loaded.';
        recordActivity(state, 'tally-discovery', state.connection.message);
      }
    });
    if (!connected || discoveryOnly) return connected;

    let refreshed = 0;
    let held = 0;
    const failed: string[] = [];
    const missed: string[] = [];
    for (const discoveredCompany of discovered) {
      const id = `tally:${discoveredCompany.externalId}`;
      if (companyId && id !== companyId) continue;
      const observedAtStart = new Set(
        latestItems
          .filter((item) => item.companyId === id && item.observedAt)
          .map((item) => item.id),
      );
      let stock: TallyStockItem[] | undefined;
      let identityConflict = false;
      let connectorUnavailable = false;
      try {
        const items = await reader.readStock(discoveredCompany);
        if (new Set(items.map((item) => item.externalId)).size !== items.length)
          throw new TallyIdentityError('Duplicate Tally stock identity.');
        stock = items;
      } catch (error) {
        if (error instanceof ConnectorUnavailableError) connectorUnavailable = true;
        identityConflict = error instanceof TallyIdentityError;
        this.diagnostics.error('tally-refresh', error);
      }
      // An independent order poll or seller action can run during the next company's read.
      // Make both new balances and failures visible before yielding to that read.
      const recorded = save((state) => {
        if (connectorUnavailable) {
          this.missedByConnector.add(id);
          missed.push(discoveredCompany.name);
        } else this.missedByConnector.delete(id);
        let company = state.companies.find((row) => row.id === id);
        if (!company) {
          company = {
            id,
            name: discoveredCompany.name,
            source: 'tally',
            automation: false,
            lastSuccess: null,
          };
          state.companies.push(company);
        }
        company.name = discoveredCompany.name;
        if (stock) {
          held += mergeStock(state, company, stock, new Date().toISOString(), observedAtStart);
          if (!company.stockIssue) refreshed++;
        } else {
          company.stockIssue = 'read-failed';
          if (identityConflict) invalidateStockSource(state, id);
          if (!connectorUnavailable) failed.push(company.name);
        }
      });
      if (!recorded) return false;
    }

    const messages = [
      `Refreshed stock for ${refreshed} ${refreshed === 1 ? 'company' : 'companies'}.`,
    ];
    if (!discovered.length) messages.push('No companies are loaded in Tally.');
    if (held)
      messages.push(
        `${held} stock ${held === 1 ? 'item changed' : 'items changed'} during this read. Stockbridge will verify ${held === 1 ? 'it' : 'them'} on the next stock check.`,
      );
    if (failed.length) messages.push(`Stock read failed for ${failed.join(', ')}.`);
    if (missed.length)
      messages.push(
        `The connector was unavailable for ${missed.join(', ')}. Saved stock was retained.`,
      );
    if (unavailable.length) messages.push(`Unloaded in Tally: ${unavailable.join(', ')}.`);
    const completed = save((state) => {
      // Discovery succeeded. A later connector failure is scoped to the
      // affected companies and must not invalidate healthy balances.
      this.connectorUnavailable = missed.length > 0;
      state.connection.message = messages.join(' ');
      state.connection.lastChecked = new Date().toISOString();
      recordActivity(state, 'tally-refresh', state.connection.message, {
        companyId,
        level: held || missed.length || failed.length || unavailable.length ? 'warning' : 'info',
      });
    });
    this.diagnostics.write('tally-refresh', `Completed in ${Date.now() - startedAt} ms`);
    // A healthy company continues on its configured schedule even if a peer fails.
    return (
      completed &&
      !held &&
      (refreshed > 0 || (!missed.length && !failed.length && !unavailable.length))
    );
  }
}
