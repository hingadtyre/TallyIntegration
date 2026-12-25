import type { Company, InventoryPublishRow, Listing } from '../shared/contracts.js';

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
