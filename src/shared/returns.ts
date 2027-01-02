import { saleDay } from '../domain/sale-day.js';

export interface ReturnObservation {
  returnId: string;
  orderId: string;
  orderItemId: string;
  type: 'customer_return' | 'courier_return';
  status: 'created' | 'completed' | 'cancelled';
  createdDate: string;
  quantity: number;
  orderDate?: string;
  shipmentStatus?: string;
  updatedDate?: string;
  expectedDate?: string;
  reason?: string;
  subReason?: string;
  fsn?: string;
  originalPackageCount?: number;
  originalQuantity?: number;
  trackingId?: string;
  shipmentId?: string;
  courierName?: string;
  sellerId?: string;
  replacement?: boolean;
  sku?: string;
  sellingPricePaise?: number;
}

export const claimLabels = {
  raised: 'Raised',
  under_review: 'Under review',
  approved: 'Approved',
  rejected: 'Rejected',
  settled: 'Settled',
};

export interface SpfClaim {
  status: keyof typeof claimLabels;
  id?: string;
  submittedOn?: string;
  nextFollowUpOn?: string;
  rejectionClosed?: boolean;
  // Keep the last payment details for corrections when the seller reopens the claim.
  settledOn?: string;
  amountPaise?: number;
}

export interface ReturnFollowUp {
  packages?: { reference?: string; receivedOn?: string }[];
  claim?: SpfClaim;
  manualSellingPricePaise?: number;
  orderPayoutPaise?: number;
  cancellationResolved?: boolean;
  beforePickupReason?: string;
}

export interface SavedReturn extends ReturnObservation {
  checkedAt: string;
  version: number;
  followUp?: ReturnFollowUp;
  missing?: boolean;
}

export interface ReturnRegister {
  items: SavedReturn[];
  lastCheck?: { from: string; to: string; checkedAt: string };
}

export const maxReturnPackages = 100;
export const maxReturnReference = 100;

export function validFsn(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Z0-9]{16}$/u.test(value);
}

export function deliveredCourierReturn(row: ReturnObservation): boolean {
  return (
    row.type === 'courier_return' &&
    row.status === 'completed' &&
    row.shipmentStatus === 'delivered'
  );
}

export function canCloseBeforePickup(row: SavedReturn): boolean {
  return (
    deliveredCourierReturn(row) &&
    !row.missing &&
    followUpStatus(row) === 'open' &&
    !row.followUp?.packages?.some((parcel) => parcel.receivedOn)
  );
}

export function rupeesToPaise(value: string): number | undefined {
  if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(value)) return undefined;
  return Math.round(Number(value) * 100);
}

export function validPaise(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value < 1e12;
}

export function pendingClaim(row: SavedReturn): boolean {
  const claim = row.followUp?.claim;
  return !!claim && claim.status !== 'settled' && !claim.rejectionClosed;
}

export function claimDue(row: SavedReturn, today: string): boolean {
  const date = row.followUp?.claim?.nextFollowUpOn;
  return !!date && pendingClaim(row) && date <= today;
}

export function followUpStatus(row: SavedReturn): 'open' | 'received' | 'spf' | 'cancelled' {
  const followUp = row.followUp;
  if (followUp?.packages?.length && followUp.packages.every((pkg) => pkg.receivedOn))
    return 'received';
  if (row.status === 'cancelled' && followUp?.cancellationResolved) return 'cancelled';
  if (followUp?.beforePickupReason && deliveredCourierReturn(row)) return 'cancelled';
  if (followUp?.claim?.status === 'settled') return 'spf';
  return 'open';
}

const dayMs = 86_400_000;

export function returnAge(row: ReturnObservation, today: string): number {
  return (Date.parse(today) - Date.parse(saleDay(row.createdDate))) / dayMs;
}

export function isOverdue(row: SavedReturn, today: string): boolean {
  return followUpStatus(row) === 'open' && returnAge(row, today) > 60;
}

export function historyStart(today: string): string {
  return new Date(Date.parse(today) - 364 * dayMs).toISOString().slice(0, 10);
}
