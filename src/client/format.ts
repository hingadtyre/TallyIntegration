import type { Company, InventoryPublishRow, Listing, Snapshot } from '../shared/contracts.js';

const indiaDay = new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium',
  timeZone: 'Asia/Kolkata',
});

export function formatIndiaDay(value: string): string {
  return indiaDay.format(new Date(value));
}

export function formatCompanyStockIssue({ stockIssue: issue, missedByConnector }: Company): string {
  if (missedByConnector) return 'Connector unavailable at last check';
  if (issue === 'unloaded') return 'Company unloaded in Tally';
  if (issue === 'read-failed') return 'Stock read failed';
  return 'Fresh stock check needed';
}

export function tallyConnectionLabel(state: Snapshot) {
  if (state.mode === 'demo') return 'Sample data';
  if (state.connectorStatus === 'update-required') return 'Connector update required';
  if (state.connectorStatus === 'offline') return 'Connector offline';
  if (state.connectorUnavailable) return 'Stock check missed';
  if (state.connection.tally === 'offline') return 'Offline';
  return state.connection.tally === 'online' ? 'Connected' : 'Not checked';
}

export function tallyStockCheck(state: Snapshot, company?: Company) {
  if (!company) return {};
  if (company.stockIssue === 'unloaded')
    return { failed: true, failureLabel: formatCompanyStockIssue(company) };

  let warning: string;
  if (state.connectorStatus === 'offline') warning = 'Connector offline';
  else if (state.connectorStatus === 'update-required') warning = 'Connector update required';
  else if (company.missedByConnector) warning = formatCompanyStockIssue(company);
  else if (state.connection.tally === 'offline') warning = 'Tally offline';
  else if (company.stockIssue === 'read-failed') warning = 'Latest check failed';
  else if (company.stockIssue === 'not-checked' && company.lastSuccess)
    warning = 'Fresh check needed';
  else return {};

  const saved =
    company.lastSuccess &&
    state.items.some(
      (item) => item.companyId === company.id && item.observedAt && item.physical !== null,
    );
  return { failed: true, failureLabel: saved ? warning + ' · Using saved stock' : warning };
}

export function formatDateTime(value: string | number | null | undefined): string {
  if (value == null || value === '') return 'Not yet observed';
  return new Date(value).toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

export function formatStockMatches(count: number): string {
  return `${count} ${count === 1 ? 'matches' : 'match'} the last Flipkart check`;
}

export function formatStockWait(reason: NonNullable<InventoryPublishRow['waitingFor']>) {
  return reason === 'listing' ? 'Waiting for Flipkart' : 'Submitted · awaiting stock confirmation';
}

export function formatQuantity(value: number | null): string {
  return value === null
    ? '-'
    : new Intl.NumberFormat(undefined, { maximumSignificantDigits: 17 }).format(value);
}

export function formatUnits(quantity: number, source: 'listing' | 'Tally'): string {
  return `${quantity} ${source} unit${quantity === 1 ? '' : 's'}`;
}

export function formatRemainingSales(remaining: number | null): string {
  if (remaining === null) return 'Remaining allowance unknown';
  return `${remaining} ${remaining === 1 ? 'sale' : 'sales'} remaining`;
}

export function formatPolicy(listing: Listing): string {
  if (listing.policy === 'limited') {
    if (listing.remaining === 0) return 'Allowance used up';
    return formatRemainingSales(listing.remaining);
  }
  return 'Auto';
}
