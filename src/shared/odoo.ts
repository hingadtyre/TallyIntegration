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
  id: number;
  variant: number;
  order: string;
  units: number;
  version: string;
}
export interface ShopDraft {
  id: string;
  kind: 'calculate' | 'zero' | 'resume';
  quantity: number;
  edited: string;
  paused: boolean;
  packSize: number;
}
export interface ShopLink {
  packSize: number;
  draft?: ShopDraft;
  itemId: string;
  itemName: string;
  unit: string;
  product: ShopProduct;
  webOnly: boolean;
  paused: boolean;
  hidden: boolean;
  error?: string;
  checked?: string;
  changed?: string;
}
export interface ShopRow {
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
export interface ShopDashboard {
  connected: boolean;
  syncQuantity: boolean;
  demo: boolean;
  host: string;
  companyId: string;
  enabled: boolean;
  feedback?: string[];
  lastRun?: string;
  problem?: string;
  checked?: string;
  rows: ShopRow[];
  history: { at: string; message: string }[];
}
