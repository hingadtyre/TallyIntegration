import { isDeepStrictEqual } from 'node:util';
import { saleDay } from '../domain/sale-day.js';
import {
  canCloseBeforePickup,
  claimLabels,
  deliveredCourierReturn,
  followUpStatus,
  historyStart,
  maxReturnPackages,
  maxReturnReference,
  validPaise,
  type ReturnFollowUp,
  type ReturnObservation,
  type ReturnRegister,
  type SavedReturn,
  type SpfClaim,
} from '../shared/returns.js';
import { InputError } from './validation.js';

export function calendarDay(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  );
}

function day(value: unknown, earliest: string, today: string): string {
  if (!calendarDay(value) || value < earliest || value > today)
    throw new InputError(`Choose a date between ${earliest} and ${today} (India).`);
  return value;
}

export function returnWindow(input: Record<string, unknown>, checkedAt: string) {
  const today = saleDay(checkedAt);
  const custom = input.from !== undefined || input.to !== undefined;
  const to = custom ? day(input.to, '0001-01-01', today) : today;
  const from = custom ? day(input.from, historyStart(to), to) : historyStart(to);
  return {
    check: { from, to, checkedAt },
    start: new Date(from + 'T00:00:00+05:30').toISOString(),
    end: to === today ? checkedAt : new Date(to + 'T23:59:59.999+05:30').toISOString(),
  };
}

export function observedSeller(register: ReturnRegister) {
  return register.items.find((row) => row.sellerId)?.sellerId ?? null;
}

// Only a complete read of both sources may update the saved evidence.
export function mergeReturns(
  saved: ReturnRegister,
  sellerId: string | null,
  records: ReturnObservation[],
  lastCheck: NonNullable<ReturnRegister['lastCheck']>,
): ReturnRegister {
  const remaining = new Map(saved.items.map((row) => [row.returnId, row]));
  sellerId ??= observedSeller(saved);
  const seen = new Set<string>();
  const items = records.map((record): SavedReturn => {
    sellerId ??= record.sellerId ?? null;
    if (record.sellerId && record.sellerId !== sellerId)
      throw new InputError(
        'Flipkart returned a different seller. Check this account in Marketplaces.',
        409,
      );
    const old = remaining.get(record.returnId);
    if (
      seen.has(record.returnId) ||
      (old &&
        (old.orderId !== record.orderId ||
          old.orderItemId !== record.orderItemId ||
          old.type !== record.type ||
          saleDay(old.createdDate) !== saleDay(record.createdDate)))
    )
      throw new InputError(
        'Flipkart returned conflicting details for the same return ID. Saved returns are unchanged.',
        409,
      );
    seen.add(record.returnId);
    remaining.delete(record.returnId);
    const followUp = old?.followUp && { ...old.followUp };
    if (followUp && record.status !== 'cancelled') delete followUp.cancellationResolved;
    if (followUp && !deliveredCourierReturn(record)) delete followUp.beforePickupReason;
    return {
      ...record,
      sku: record.sku ?? old?.sku,
      sellingPricePaise: record.sellingPricePaise ?? old?.sellingPricePaise,
      replacement: record.replacement ?? old?.replacement,
      sellerId: record.sellerId ?? old?.sellerId,
      version: (old?.version ?? 0) + 1,
      checkedAt: lastCheck.checkedAt,
      followUp,
    };
  });
  for (const row of remaining.values()) {
    const created = saleDay(row.createdDate);
    items.push(
      !row.missing && created >= lastCheck.from && created <= lastCheck.to
        ? { ...row, missing: true, version: row.version + 1 }
        : row,
    );
  }
  return { items, lastCheck };
}

function fields(value: unknown, allowed: string[]) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  )
    throw new InputError('Check the return details and try again.');
  return value as Record<string, unknown>;
}

function reference(value: unknown) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > maxReturnReference)
    throw new InputError(`Use up to ${maxReturnReference} characters for a reference.`);
  return value.trim() || undefined;
}

function amount(value: unknown) {
  if (!validPaise(value))
    throw new InputError('Enter a non-negative amount with up to two decimal places.');
  return value;
}

function claimFor(value: unknown, created: string, today: string): SpfClaim {
  const { status, id, submittedOn, nextFollowUpOn, settledOn, amountPaise, rejectionClosed } =
    fields(value, [
      'status',
      'id',
      'submittedOn',
      'nextFollowUpOn',
      'settledOn',
      'amountPaise',
      'rejectionClosed',
    ]);
  if (typeof status !== 'string' || !Object.hasOwn(claimLabels, status))
    throw new InputError('Choose a valid SPF claim status.');
  const claim: SpfClaim = { status: status as SpfClaim['status'] };
  if (rejectionClosed !== undefined) {
    if (status !== 'rejected' || typeof rejectionClosed !== 'boolean')
      throw new InputError('You can stop claim follow-up only for a rejected claim.');
    if (rejectionClosed) claim.rejectionClosed = true;
  }
  const claimId = reference(id);
  if (claimId) claim.id = claimId;
  if (submittedOn !== undefined) claim.submittedOn = day(submittedOn, created, today);
  const earliest = claim.submittedOn ?? created;
  if (nextFollowUpOn !== undefined)
    claim.nextFollowUpOn = day(nextFollowUpOn, earliest, '9999-12-31');
  if (status === 'settled' || settledOn !== undefined)
    claim.settledOn = day(settledOn, earliest, today);
  if (amountPaise !== undefined) {
    if (!claim.settledOn) throw new InputError('Enter the settlement date for this SPF payment.');
    claim.amountPaise = amount(amountPaise);
  }
  return claim;
}

export function followUpFor(row: SavedReturn, value: unknown, today: string): ReturnFollowUp {
  const details = fields(value, [
    'packages',
    'claim',
    'settlement',
    'manualSellingPricePaise',
    'orderPayoutPaise',
    'cancellationResolved',
    'beforePickupReason',
  ]);
  const { packages, claim, settlement, cancellationResolved } = details;
  const created = saleDay(row.createdDate);
  const next: ReturnFollowUp = {};
  if (details.manualSellingPricePaise !== undefined)
    next.manualSellingPricePaise = amount(details.manualSellingPricePaise);
  if (details.orderPayoutPaise !== undefined)
    next.orderPayoutPaise = amount(details.orderPayoutPaise);
  if (packages !== undefined) {
    if (!Array.isArray(packages) || !packages.length || packages.length > maxReturnPackages)
      throw new InputError(`Enter 1 to ${maxReturnPackages} expected packages.`);
    next.packages = packages.map((entry) => {
      const part = fields(entry, ['reference', 'receivedOn']);
      const label = reference(part.reference);
      return {
        ...(label && { reference: label }),
        ...(part.receivedOn !== undefined && { receivedOn: day(part.receivedOn, created, today) }),
      };
    });
  }
  if (settlement !== undefined) {
    // Earlier return registers stored only the confirmed SPF payment and its reference.
    if (claim !== undefined) throw new InputError('Record only one SPF claim per return.');
    const legacy = fields(settlement, ['date', 'reference']);
    next.claim = claimFor(
      { status: 'settled', settledOn: legacy.date, id: legacy.reference },
      created,
      today,
    );
  } else if (claim !== undefined) next.claim = claimFor(claim, created, today);
  if (details.beforePickupReason !== undefined) {
    const reason = reference(details.beforePickupReason);
    if (!reason) throw new InputError('Explain how you verified cancellation before pickup.');
    if (!deliveredCourierReturn(row) || next.packages?.some((parcel) => parcel.receivedOn))
      throw new InputError(
        'Only a courier return marked delivered with no receipts can be closed before pickup.',
      );
    next.beforePickupReason = reason;
  }
  if (cancellationResolved !== undefined) {
    if (
      typeof cancellationResolved !== 'boolean' ||
      (cancellationResolved && row.status !== 'cancelled')
    )
      throw new InputError('Only a cancelled return can be resolved as cancelled.');
    if (cancellationResolved) next.cancellationResolved = true;
  }
  if (
    next.cancellationResolved &&
    followUpStatus({ ...row, followUp: { packages: next.packages } }) === 'received'
  )
    throw new InputError('All expected packages are already received.');
  return next;
}

export function saveFollowUp(
  saved: ReturnRegister,
  input: Record<string, unknown>,
  today: string,
): ReturnRegister {
  const row = saved.items.find((item) => item.returnId === input.returnId);
  if (!row) throw new InputError('Choose a saved return for this seller.', 404);
  // After restoring an older backup, a reimported return can start at version 1 again.
  if (input.version !== row.version || input.checkedAt !== row.checkedAt)
    throw new InputError(
      'This return changed in another session. Reload saved returns before editing.',
      409,
    );
  const followUp = followUpFor(row, input.followUp, today);
  const previous = row.followUp?.packages;
  if (followUp.beforePickupReason !== row.followUp?.beforePickupReason) {
    if (followUp.beforePickupReason && !canCloseBeforePickup(row))
      throw new InputError('Review the current return and correct any receipts before closing it.');
    // Closing or reopening is a separate action. A partial request must not erase saved work.
    const prior = { ...row.followUp, beforePickupReason: undefined };
    if (!isDeepStrictEqual(prior, { ...followUp, beforePickupReason: undefined }))
      throw new InputError('Save package and claim changes separately from the cancellation.');
  }
  if (
    previous &&
    (!followUp.packages ||
      previous.slice(followUp.packages.length).some((p) => p.receivedOn || p.reference))
  )
    throw new InputError('Correct and save the affected receipts before removing packages.');
  return {
    ...saved,
    items: saved.items.map((item) =>
      item === row ? { ...row, followUp, version: row.version + 1 } : item,
    ),
  };
}

export function demoReturns(
  { start, end, check }: ReturnType<typeof returnWindow>,
  saved: ReturnRegister,
): ReturnObservation[] {
  return [82, 61, 60, 8]
    .map((days, i): ReturnObservation => {
      const returnId = 'DEMO-R' + (1040 + i);
      const old = saved.items.find((row) => row.returnId === returnId);
      return {
        returnId,
        orderId: 'DEMO-O' + (1048 + Math.max(0, i - 1)),
        orderItemId: 'DEMO-I' + (701 + i),
        quantity: 1,
        status: i === 0 ? 'completed' : i === 2 ? 'cancelled' : 'created',
        type: old?.type ?? (i === 3 || i === 0 ? 'courier_return' : 'customer_return'),
        originalQuantity: 1,
        originalPackageCount: i < 2 ? 4 : 2,
        updatedDate:
          old?.updatedDate ??
          new Date(Date.parse(check.checkedAt) - days * 86_400_000).toISOString(),
        reason: i === 0 ? 'REJECTED_BY_CUSTOMER' : undefined,
        replacement: i === 1,
        createdDate:
          old?.createdDate ??
          new Date(Date.parse(check.checkedAt) - days * 86_400_000).toISOString(),
        shipmentStatus: i === 0 ? 'delivered' : i === 2 ? 'cancelled' : 'in_transit',
        trackingId: 'DEMO-TRK' + (730 + i),
        sku: i < 2 ? 'TYRE-SET-4' : 'TYRE-SET-2',
        sellingPricePaise: i === 0 ? 1_280_000 : undefined,
      };
    })
    .filter((row) => row.createdDate >= start && row.createdDate <= end);
}
