import { advertisedPacks, type AdvertisingRules } from '../domain/stock-policy.js';
import type { BillCandidate, BillField } from './billing-contracts.js';

export function isWholeUnit(unit: string) {
  return /^(units?|nos\.?|tyres?|pcs\.?|pieces?)$/i.test(unit);
}

export function shopHostname(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//, '')
    .replace(/\/$/, '');
}
export interface ShopProduct {
  id: number;
  name: string;
  reference: string;
  variant: number;
  unit: number;
  published: boolean;
  canPublish: boolean;
  quantity: number | null;
  edited: string;
  url: string;
}
export interface WebLine {
  createdAt?: string;
  id: number;
  variant: number;
  order: string;
  orderId?: number;
  units: number;
  version: string;
}
export interface WebsiteBillRule {
  ledgerId: string;
  ledgerName: string;
  field: BillField;
}

export interface WebsiteBillMatch extends BillCandidate {
  order: string;
  orderKey: string;
  versions: string[];
  items: string[];
  ledgerId: string;
  matchedAt: string;
}

export interface WebsiteOrder {
  key: string;
  order: string;
  lines: {
    version: string;
    product: string;
    productId?: number;
    createdAt?: string;
    units: number;
    stockItem?: string;
    baseUnits?: number;
    unit?: string;
    deducted: boolean;
  }[];
  bill?: WebsiteBillMatch;
  previousBill?: WebsiteBillMatch;
}

export interface WebsiteOrderMatching {
  rule?: WebsiteBillRule;
  orders: WebsiteOrder[];
  checked?: string;
  problem?: string;
}

export interface WebsiteBillChoice extends BillCandidate {
  reference: string;
  lines: { item: string; quantity: number; unit: string }[];
  issue?: string;
  review?: string;
}
export interface ShopDraft {
  id: string;
  kind: 'calculate' | 'zero' | 'resume';
  quantity: number;
  available?: number;
  edited: string;
  paused: boolean;
  packSize: number;
}
export interface ShopLink extends AdvertisingRules {
  packSize: number;
  draft?: ShopDraft;
  itemId: string;
  itemName: string;
  unit: string;
  product: ShopProduct;
  paused: boolean;
  hidden: boolean;
  error?: string;
  checked?: string;
  changed?: string;
}
export interface ShopSummary {
  lastOrdersAt?: string;
  catalogueFailed?: boolean;
  ordersCheckedThrough?: string;
  connectionCheckedAt?: string;
  connectionCheckFailed?: boolean;
  catalogueCheckedAt?: string;
  enabled?: boolean;
  syncQuantity?: boolean;
  mapped?: number;
  total?: number;
  host: string;
  companyId: string;
  problem?: string;
}
export interface ShopContribution {
  orders?: { order: string; units: number }[];
  host: string;
  units: number;
  checkedAt?: string;
}
export interface ShopRow {
  canConfirmDeduction?: boolean;
  draftProblem?: string;
  missingFromCatalogue?: boolean;
  usingSaved?: boolean;
  contributions?: ShopContribution[];
  product: ShopProduct;
  link?: ShopLink;
  lines: WebLine[];
  physical: number | null;
  kept: number;
  flipkart: number | null;
  web: number;
  balance?: number;
  available: number | null;
  action: 'Link' | 'Hold' | 'Pause' | 'Hide' | 'Restore' | 'Update' | 'Current' | 'Clear';
  reason: string;
}
/** Visibility-only shops use actual sets to decide whether to publish. */
export function shopQuantity({ available, product, link }: ShopRow) {
  if (available === null || product.quantity === null || !link) return available;
  return advertisedPacks(available, link);
}

export interface ShopDashboard {
  catalogueFailed?: boolean;
  needsVerification?: boolean;
  catalogueCheckedAt?: string;
  connected: boolean;
  syncQuantity: boolean;
  demo: boolean;
  host: string;
  companyId: string;
  enabled: boolean;
  feedback?: string[];
  heldDrafts?: Record<string, string>;
  lastRun?: string;
  problem?: string;
  checked?: string;
  rows: ShopRow[];
  history: { at: string; message: string; productId?: number }[];
}
