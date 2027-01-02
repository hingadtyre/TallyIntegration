import { useEffect, useState, type FormEvent } from 'react';
import { saleDay } from '../../domain/sale-day.js';
import {
  canCloseBeforePickup,
  followUpStatus,
  maxReturnPackages,
  maxReturnReference,
  type ReturnFollowUp,
  type SavedReturn,
} from '../../shared/returns.js';
import { ClaimEditor, SavedClaim, claimChanges, claimDraft } from './ReturnClaim.js';
import { formatIndiaDay } from '../format.js';

interface ReturnDetailsProps {
  row: SavedReturn;
  today: string;
  readOnly: boolean;
  busy: boolean;
  repeatedItem?: boolean;
  onSave: (next: ReturnFollowUp) => Promise<boolean>;
  onDirty: (dirty: boolean) => void;
}

type Parcel = NonNullable<ReturnFollowUp['packages']>[number];

function SavedPackages({ packages }: { packages?: Parcel[] }) {
  if (!packages?.length) return <span>No package count recorded.</span>;
  return (
    <ul className="return-receipts" aria-label="Saved packages">
      {packages.map(({ receivedOn, reference }, index) => (
        <li key={index}>
          <strong>Package {index + 1}</strong>
          {receivedOn ? ' · Received ' + formatIndiaDay(receivedOn) : ' · No receipt recorded'}
          {reference && ' · ' + reference}
        </li>
      ))}
    </ul>
  );
}

export function ReturnDetails(props: ReturnDetailsProps) {
  if (!props.readOnly) return <FollowUpEditor {...props} />;
  const { row } = props;
  return (
    <div className="return-details">
      <div className="return-columns">
        <div>
          {row.followUp?.cancellationResolved && <strong>Cancellation resolved</strong>}
          {row.followUp?.beforePickupReason && (
            <p>Cancelled before pickup - {row.followUp.beforePickupReason}</p>
          )}
          <SavedPackages packages={row.followUp?.packages} />
        </div>
        <SavedClaim row={row} />
      </div>
    </div>
  );
}

function hasDetails(parcel: Parcel) {
  return parcel.receivedOn !== undefined || !!parcel.reference?.trim();
}

function optionalReference(value?: string) {
  return value?.trim() ? { reference: value.trim() } : {};
}

function FollowUpEditor({ row, today, busy, onSave, onDirty, repeatedItem }: ReturnDetailsProps) {
  const saved = row.followUp?.packages ?? [];
  const savedCount = saved.length ? String(saved.length) : '';
  const [count, setCount] = useState(savedCount);
  const [draft, setDraft] = useState(saved);
  const original = claimDraft(row);
  const [claim, setClaim] = useState(original);
  const beforePickup = row.followUp?.beforePickupReason;
  const resolved = row.followUp?.cancellationResolved || beforePickup;
  const [reason, setReason] = useState<string>();
  const canSuggest =
    !saved.length &&
    !count &&
    !row.missing &&
    !repeatedItem &&
    row.status !== 'cancelled' &&
    row.originalQuantity === row.quantity &&
    row.originalPackageCount &&
    row.originalPackageCount <= maxReturnPackages;
  const settling = claim.status === 'settled' && original.status !== 'settled';
  const reopening = original.status === 'settled' && claim.status !== 'settled';
  const removing = !!original.status && !claim.status;
  const earliest = saleDay(row.createdDate);
  const expected = Number(count);
  // Keep saved evidence until a separate save explicitly clears the receipt or reference.
  const minimum = 1 + Math.max(saved.findLastIndex(hasDetails), draft.findLastIndex(hasDetails));
  let countError = '';
  if (
    (count || savedCount || minimum) &&
    (!Number.isInteger(expected) || expected < 1 || expected > maxReturnPackages)
  ) {
    countError = `Enter a whole number from 1 to ${maxReturnPackages}.`;
  } else if (expected < minimum) {
    countError = `Keep at least ${minimum} packages. To remove package ${minimum}, first clear its receipt and reference and save.`;
  }
  const packages = Array.from(
    { length: countError ? draft.length : expected },
    (_, index): Parcel => draft[index] ?? {},
  );
  const dirty =
    reason !== undefined ||
    (Object.keys(original) as (keyof typeof original)[]).some(
      (key) => original[key] !== claim[key],
    ) ||
    count !== savedCount ||
    packages.some(
      (parcel, index) =>
        parcel.receivedOn !== saved[index]?.receivedOn ||
        (parcel.reference ?? '') !== (saved[index]?.reference ?? ''),
    );
  useEffect(() => {
    if (!dirty) return;
    onDirty(true);
    return () => onDirty(false);
  }, [dirty, onDirty]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !dirty || countError || !event.currentTarget.checkValidity()) return;
    if (reason !== undefined) {
      if (reason.trim()) void onSave({ ...row.followUp, beforePickupReason: reason.trim() });
      return;
    }
    if (removing && !window.confirm('Remove this SPF claim and its payment details?')) return;
    const next = claimChanges(claim, row);
    if (beforePickup) next.beforePickupReason = beforePickup;
    if (row.followUp?.cancellationResolved) next.cancellationResolved = true;
    if (packages.length) {
      next.packages = packages.map(({ receivedOn, reference }) => ({
        ...(receivedOn && { receivedOn }),
        ...optionalReference(reference),
      }));
    }
    void onSave(next);
  }

  const received = packages.filter((parcel) => parcel.receivedOn).length;
  const complete = packages.length > 0 && received === packages.length;
  const wasReceived = followUpStatus(row) === 'received';
  return (
    <form className="return-details" onSubmit={submit}>
      <fieldset className="return-columns" disabled={busy}>
        <div className="return-parcels">
          {reason !== undefined ? (
            <>
              <strong>Confirm cancellation before pickup</strong>
              <span>
                Check Seller Hub and your dispatch records. Only close if the courier never
                collected this order and no parcel is due.
              </span>
              <label className="field">
                <span>How did you verify the cancellation?</span>
                <input
                  required
                  maxLength={maxReturnReference}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                />
              </label>
            </>
          ) : resolved ? (
            <>
              <strong>{beforePickup ? 'Cancelled before pickup' : 'Cancellation resolved'}</strong>
              {beforePickup && <span>{beforePickup}</span>}
              <SavedPackages packages={saved} />
              <button
                type="button"
                className="text-button"
                disabled={dirty}
                onClick={() => {
                  const next = { ...row.followUp };
                  delete next.cancellationResolved;
                  delete next.beforePickupReason;
                  void onSave(next);
                }}
              >
                {original.status === 'settled'
                  ? 'Undo cancellation resolution'
                  : 'Reopen follow-up'}
              </button>
            </>
          ) : (
            <>
              {canSuggest && (
                <div className="return-actions">
                  <button
                    className="button secondary compact"
                    type="button"
                    onClick={() => setCount(String(row.originalPackageCount))}
                  >
                    Use original count ({row.originalPackageCount})
                  </button>
                  <span>Check how many parcels are coming back before saving.</span>
                </div>
              )}
              <div className="return-actions">
                <label className="field return-count">
                  <span>Expected packages</span>
                  <input
                    type="number"
                    min={1}
                    max={maxReturnPackages}
                    inputMode="numeric"
                    required={!!savedCount}
                    disabled={busy}
                    value={count}
                    aria-invalid={!!countError}
                    onChange={(e) => setCount(e.target.value)}
                  />
                </label>
                {countError ? (
                  <span className="text-danger" role="alert">
                    {countError}
                  </span>
                ) : (
                  <span role="status">
                    {packages.length ? (
                      <strong>
                        {received} of {packages.length} received.{' '}
                      </strong>
                    ) : (
                      'Count physical packages, including any already received.'
                    )}
                    {claim.status !== 'settled' &&
                      complete &&
                      !wasReceived &&
                      'Save to close package follow-up.'}
                    {claim.status !== 'settled' &&
                      !complete &&
                      wasReceived &&
                      'Save to reopen package follow-up.'}
                    {claim.status !== 'settled' &&
                      complete &&
                      wasReceived &&
                      'To reopen, uncheck a package and save.'}
                  </span>
                )}
              </div>
              {packages.length > 0 && (
                <div className="return-packages">
                  {packages.map((parcel, index) => {
                    const name = `Package ${index + 1}`;
                    const checked = parcel.receivedOn !== undefined;
                    function update(changes: Parcel) {
                      setDraft(packages.with(index, { ...parcel, ...changes }));
                    }
                    return (
                      <div className="return-package" key={index}>
                        <label className="return-check">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={busy}
                            onChange={(e) =>
                              update({
                                receivedOn: e.target.checked
                                  ? (saved[index]?.receivedOn ?? today)
                                  : undefined,
                              })
                            }
                          />
                          {name} received
                        </label>
                        <label className="field">
                          <span>Receipt date (India)</span>
                          <input
                            aria-label={`${name} receipt date (India)`}
                            type="date"
                            disabled={busy || !checked}
                            min={earliest}
                            max={today}
                            required={checked}
                            value={parcel.receivedOn ?? ''}
                            onChange={(e) => update({ receivedOn: e.target.value })}
                          />
                        </label>
                        <label className="field">
                          <span>Tracking or label (optional)</span>
                          <input
                            aria-label={`${name} tracking or label (optional)`}
                            maxLength={maxReturnReference}
                            disabled={busy}
                            value={parcel.reference ?? ''}
                            onChange={(e) => update({ reference: e.target.value })}
                          />
                        </label>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
        {reason === undefined ? (
          <ClaimEditor row={row} draft={claim} today={today} onChange={setClaim} />
        ) : (
          <SavedClaim row={row} />
        )}
      </fieldset>
      <div className="return-actions">
        <button
          type="submit"
          className="button primary compact"
          disabled={busy || !dirty || !!countError || (reason !== undefined && !reason.trim())}
        >
          {reason !== undefined
            ? 'Close without receipt'
            : removing
              ? 'Remove claim'
              : settling
                ? 'Confirm SPF settlement'
                : reopening
                  ? 'Reopen claim'
                  : 'Save changes'}
        </button>
        {dirty ? (
          <button
            type="button"
            className="text-button"
            disabled={busy}
            onClick={() => {
              setCount(savedCount);
              setReason(undefined);
              setDraft(saved);
              setClaim(original);
            }}
          >
            Discard changes
          </button>
        ) : canCloseBeforePickup(row) ? (
          <button
            type="button"
            className="button secondary compact"
            disabled={busy}
            onClick={() => setReason('')}
          >
            Cancelled before pickup
          </button>
        ) : (
          row.status === 'cancelled' &&
          followUpStatus(row) === 'open' && (
            <button
              type="button"
              className="button secondary compact"
              disabled={busy}
              onClick={() => void onSave({ ...row.followUp, cancellationResolved: true })}
            >
              Resolve cancellation
            </button>
          )
        )}
      </div>
    </form>
  );
}
