import type { Activity } from '../../shared/contracts.js';

const titles = new Map(
  Object.entries({
    'settings-saved': 'Settings saved',
    backup: 'Backup created',
    'pilot-restore': 'Workspace restored',
    'catalog-refresh': 'Listing refresh failed',
    'marketplace-account-added': 'Seller account added',
    'marketplace-connection': 'Seller connection',
    'marketplace-listing-replaced': 'Listing replaced',
    'marketplace-policy': 'Stock policy changed',
    'marketplace-refresh': 'Listings refreshed',
    'marketplace-confirmed': 'Marketplace update confirmed',
    'marketplace-apply': 'Marketplace update requested',
    'marketplace-failed': 'Marketplace update failed',
    'marketplace-uncertain': 'Marketplace update unverified',
    'inventory-publish': 'Stock update requested',
    'inventory-confirmed': 'Stock confirmed',
    'inventory-sync-blocked': 'Stock update waiting',
    'order-sync-blocked': 'Order check waiting',
    'item-keep-back': 'Keep-back quantity changed',
    'edit-proposal': 'Stock draft saved',
    'stock-recovery': 'Stock recovery',
    'tally-refresh': 'Tally stock check',
    'zero-draft': 'Zero stock drafts',
    refresh: 'Stock refresh',
    calculate: 'Stock calculation',
    resume: 'Resume sync calculation',
    pause: 'Automatic updates paused',
    automation: 'Automatic updates changed',
  }),
);

type Summary = { title: string; outcome: string; sku?: string; context?: string };

// Only condense recognised messages. A historic event must not pick up today's seller or SKU.
export function describeActivity({ operation, message }: Activity): Summary {
  const words = operation.replace(/[._-]+/g, ' ');
  const title = titles.get(operation) ?? words.charAt(0).toUpperCase() + words.slice(1);
  switch (operation) {
    case 'marketplace-refresh': {
      const match = /^(.+): (\d+) listings refreshed from Flipkart\.$/.exec(message);
      if (match)
        return {
          title,
          outcome: `${match[2]} ${match[2] === '1' ? 'listing' : 'listings'} from ${match[1]}`,
        };
      break;
    }
    case 'tally-refresh':
      if (
        message ===
        'Could not discover Tally companies. Open Tally, load your company and check the connection address. Any previously saved stock is retained.'
      ) {
        return {
          title: 'Tally check failed',
          outcome: 'Could not find Tally companies. Saved stock was retained.',
          context: 'Open Tally, load the company and check the connection address.',
        };
      }
      break;
    case 'inventory-sync-blocked': {
      const match = /^(.+): automatic stock update waiting\. (.+)$/.exec(message);
      if (match) {
        const [, sku, reason] = match;
        return reason === 'The mapped listing changed. Review the current value.'
          ? {
              title,
              sku,
              outcome: 'The mapped listing changed',
              context: 'Check the current quantity before retrying.',
            }
          : { title, sku, outcome: reason };
      }
      break;
    }
    case 'inventory-confirmed': {
      const match = /^(.+): confirmed current stock (\d+); no write needed\.$/.exec(message);
      if (!match) break;
      const parts = match[1].split(' - ');
      if (parts.length !== 4 || parts[0] !== 'Flipkart' || parts.some((part) => !part)) break;
      const [, seller, sku, location] = parts;
      const pickup =
        location.length > 16 ? location.slice(0, 3) + '…' + location.slice(-2) : location;
      return {
        title,
        sku,
        outcome: `${match[2]} in stock · No update needed`,
        context: `${seller} · ${pickup}`,
      };
    }
    case 'calculate':
    case 'resume':
    case 'zero-draft': {
      const match = /^(\d+) drafts prepared\. (\d+) listings need attention\.$/.exec(message);
      if (match) {
        const [, prepared, blocked] = match;
        return {
          title,
          outcome: `${prepared} ${prepared === '1' ? 'draft' : 'drafts'} prepared · ${blocked} ${blocked === '1' ? 'listing needs' : 'listings need'} attention`,
        };
      }
    }
  }
  return { title, outcome: message };
}

const dayFormat = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium' });
const timeFormat = new Intl.DateTimeFormat('en-IN', { timeStyle: 'short', hour12: true });

function matchesSearch(event: Activity, query: string) {
  const { title, sku, outcome, context } = describeActivity(event);
  return [event.operation, event.message, title, sku, outcome, context]
    .join(' ')
    .toLocaleLowerCase()
    .includes(query);
}

export function activityByDay(events: Activity[], companyId: string, level: string, query: string) {
  // The server returns newest first. Keep its order, including ties within a minute.
  const days = new Map<string, Activity[]>();
  let total = 0;
  for (const event of events) {
    if (event.companyId && event.companyId !== companyId) continue;
    if (level && event.level !== level) continue;
    if (query && !matchesSearch(event, query)) continue;
    const day = dayFormat.format(new Date(event.at));
    let rows = days.get(day);
    if (!rows) {
      rows = [];
      days.set(day, rows);
    }
    rows.push(event);
    total++;
  }
  return { days, total };
}

export function activityPage(days: Map<string, Activity[]>, offset: number, limit: number) {
  const groups = [];
  for (const [day, events] of days) {
    if (offset >= events.length) {
      offset -= events.length;
      continue;
    }
    const rows = events.slice(offset, offset + limit).map((event) => ({
      ...describeActivity(event),
      event,
      time: timeFormat.format(new Date(event.at)),
    }));
    groups.push({ day, count: events.length, rows });
    limit -= rows.length;
    if (!limit) break;
    offset = 0;
  }
  return groups;
}
