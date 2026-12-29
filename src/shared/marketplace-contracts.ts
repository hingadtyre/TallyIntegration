import type { FlipkartConnectionStatus, PolicyMode } from './contracts.js';

export type MarketplaceListingStatus =
  'ACTIVE' | 'INACTIVE' | 'READY_FOR_ACTIVATION' | 'ARCHIVED' | 'INACTIVATED_BY_FLIPKART';

export interface MarketplaceAccountRecord {
  id: string;
  name: string;
  sellerId: string | null;
  lastRefreshedAt: string | null;
  lastRefreshFailed?: boolean;
  connectionCheckedAt?: string | null;
  connectionCheckFailed?: boolean;
}

export interface MarketplaceAccount extends MarketplaceAccountRecord {
  mapped?: number;
  total?: number;
  catalogOwnershipVerified?: boolean;
  catalogImportError?: string;
  marketplace: 'flipkart';
  connection: FlipkartConnectionStatus;
}

export function isKnownMarketplaceLocationStatus(status: string): status is 'ENABLED' | 'DISABLED' {
  return status === 'ENABLED' || status === 'DISABLED';
}

export interface MarketplaceLocation {
  id: string;
  quantity: number | null;
  status: string;
}

/** Marketplace observations are independent of Tally mappings. */
export interface MarketplaceListing {
  id: string;
  accountId: string;
  sellerId: string | null;
  productId: string;
  productUrl?: string;
  sku: string;
  title: string;
  imageUrl: string | null;
  status: MarketplaceListingStatus;
  mrp: number | null;
  sellingPrice: number | null;
  packageCount?: number | null;
  locations: MarketplaceLocation[];
  observedAt: string | null;
  version: number;
}

export interface MarketplaceListingView extends MarketplaceListing {
  stockPolicies: Array<{
    locationId: string;
    listingId: string;
    listingVersion?: number;
    companyId?: string;
    billingOnly?: boolean;
    keepBackUnits?: number;
    companyName: string;
    automationStatus?: string;
    proposalIssue?: string;
    resumeQuantity?: number;
    policy: PolicyMode;
    remaining: number | null;
    paused: boolean;
  }>;
}

export interface MarketplacePage {
  listings: MarketplaceListingView[];
  catalogOwnershipVerified?: boolean;
  total: number;
  page: number;
  pageSize: number;
  lastRefreshedAt: string | null;
  changes: MarketplaceChange[];
}

type StockEdit = { kind: 'stock'; locationId: string; quantity: number };
type PriceEdit = { kind: 'price'; field: 'mrp' | 'sellingPrice'; value: number };
type StockEditAutomation = 'once' | 'pause';

/** History captures the mapping at submission. Null identifies a standalone direct edit.
 * Older attempts may have no recorded mapping evidence. Clients cannot supply this field. */
export type MarketplaceEdit =
  | (StockEdit & {
      automation: StockEditAutomation;
      inventoryMapping?: { listingId: string; companyId: string } | null;
    })
  | (PriceEdit & { companionPrice?: number });

export interface MarketplaceApplyInput {
  accountId: string;
  listingId: string;
  version: number;
  requestId?: string;
  keepBackConfirmation?: { reviewKey: string; quantity: number };
  /** Older clients included an automation preference on direct stock edits. */
  edit: (StockEdit & { automation?: StockEditAutomation }) | PriceEdit;
}

export interface MarketplaceKeepBackReview {
  itemName: string;
  unit: string;
  keepBackUnits: number;
  completePacks: number | null;
  reviewKey: string;
}

export interface MarketplaceChange {
  id: string;
  accountId: string;
  listingId: string;
  sku: string;
  edit: MarketplaceEdit;
  state: 'pending' | 'sending' | 'checking' | 'confirmed' | 'failed' | 'uncertain' | 'reconciled';
  /** Durable proof about this particular stock request, independent of observed quantity. */
  stockRequestFinality?: 'not-sent' | 'completed';
  message: string;
  createdAt: string;
  updatedAt: string;
}

export interface MarketplaceApplyResult {
  change: MarketplaceChange;
  listing: MarketplaceListingView;
  /** Flipkart accepted the stock request but the fresh check did not supply its quantity. */
  waitingForStockReadback?: true;
}

export const marketplaceEditLimits = {
  stock: { min: 0, max: 5000 },
  price: { min: 1, max: 100_000_000 },
} as const;

export function draftStockLimitIssue(quantity: number): string | null {
  return quantity > marketplaceEditLimits.stock.max
    ? `Flipkart accepts up to ${marketplaceEditLimits.stock.max} units per location. Enter a draft within this limit.`
    : null;
}

export interface MarketplaceSavedResult {
  change: MarketplaceChange;
  listing: MarketplaceListingView | null;
}
