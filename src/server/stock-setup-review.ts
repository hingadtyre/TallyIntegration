import { fieldLabels, referenceLabels } from '../shared/billing-contracts.js';
import { billingOnlyMapping } from '../shared/contracts.js';
import { fingerprint } from './billing-matcher.js';
import type { stockConfiguration } from './stock-configuration.js';

interface SetupEntry {
  id: string;
  label: string;
  fields: { name: string; value: string; display?: string }[];
}

/** Display evidence from the confirmed setup. The signature remains authoritative. */
export interface StockSetupDetails {
  signature: string;
  entries: SetupEntry[];
}

export function describeStockSetup(ctx: ReturnType<typeof stockConfiguration>): StockSetupDetails {
  const entries: SetupEntry[] = [
    {
      id: 'company',
      label: ctx.company.name,
      fields: [
        { name: 'Tally connection address', value: fingerprint([ctx.state.settings.tallyUrl]) },
      ],
    },
  ];
  const accounts = new Map(ctx.market.accounts.map((account) => [account.id, account]));
  for (const id of ctx.accounts) {
    const account = accounts.get(id);
    const rule = ctx.rules.find((seller) => seller.accountId === id);
    entries.push({
      id: 'seller/' + id,
      label: account?.name ?? id,
      fields: [
        {
          name: 'Flipkart seller ID',
          value: account?.sellerId ?? '',
          display: account?.sellerId ?? 'unreported',
        },
        {
          name: 'Sales bill ledger',
          value: rule?.ledgerId ?? '',
          display: rule?.ledgerName ?? 'unset',
        },
        {
          name: 'Bill field',
          value: rule?.field ?? '',
          display: rule ? fieldLabels[rule.field] : 'unset',
        },
        {
          name: 'Order reference',
          value: rule?.reference ?? '',
          display: rule ? referenceLabels[rule.reference] : 'unset',
        },
      ],
    });
  }
  for (const listing of ctx.bindings) {
    const item = ctx.items.get(listing.itemId!);
    if (item?.companyId !== ctx.company.id || billingOnlyMapping(listing)) continue;
    const seller = accounts.get(listing.accountId)?.name ?? listing.accountId;
    const offers = (ctx.mappedOffers.get(listing.id) ?? [])
      .map((offer) => [offer.id, offer.productId])
      .sort(([a], [b]) => a.localeCompare(b));
    entries.push({
      id: 'mapping/' + listing.id,
      label: `${seller} · ${listing.sku} · ${listing.location || 'unconfirmed pickup'}`,
      fields: [
        {
          name: 'Seller account',
          value: listing.accountId,
          display: seller,
        },
        { name: 'Seller SKU', value: listing.sku, display: listing.sku },
        {
          name: 'Flipkart listing and product IDs',
          value: JSON.stringify(offers),
          display: offers.map(([id, productId]) => `${id} (${productId})`).join(', ') || 'unset',
        },
        { name: 'Pickup', value: listing.location, display: listing.location || 'unconfirmed' },
        {
          name: 'Tally stock item',
          value: JSON.stringify([item.id, item.externalId]),
          display: item.name,
        },
        { name: 'Tally unit', value: item.unit, display: item.unit },
        {
          name: 'Set of',
          value: String(listing.packSize),
          display: String(listing.packSize ?? 'unconfirmed'),
        },
        {
          name: 'Set of source',
          value: listing.packSource ?? '',
          display:
            listing.packSource === 'packages'
              ? 'Flipkart package count'
              : listing.packSource === 'manual'
                ? 'seller confirmation'
                : 'unset',
        },
        {
          name: 'Stock source',
          value: listing.sourceScope ?? '',
          display: listing.sourceScope === 'company' ? 'company stock' : 'unconfirmed',
        },
      ],
    });
  }
  return { signature: ctx.signature, entries };
}

export function stockSetupChanges(
  previous: StockSetupDetails | undefined,
  current: StockSetupDetails,
): string[] {
  if (!previous) return [];
  const old = new Map(previous.entries.map((entry) => [entry.id, entry]));
  const changes: string[] = [];
  for (const entry of current.entries) {
    const before = old.get(entry.id);
    if (!before) {
      changes.push(`${entry.label} was added to the company stock setup.`);
      continue;
    }
    old.delete(entry.id);
    for (const field of entry.fields) {
      const prior = before.fields.find((other) => other.name === field.name);
      if (!prior || prior.value === field.value) continue;
      const detail =
        prior.display && field.display && prior.display !== field.display
          ? ` from ${prior.display} to ${field.display}`
          : '';
      changes.push(`${entry.label} · ${field.name} changed${detail}.`);
    }
  }
  for (const entry of old.values())
    changes.push(`${entry.label} was removed from the company stock setup.`);
  return changes;
}
