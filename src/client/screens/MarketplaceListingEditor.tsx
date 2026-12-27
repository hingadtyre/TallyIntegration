import { MarketplaceSeller } from '../MarketplaceSeller.js';
import { marketplaceName } from '../../shared/marketplaces.js';
import { marketplaceEditLimits } from '../../shared/marketplace-contracts.js';
import { useEffect, useRef, useState } from 'react';
import type {
  MarketplaceAccount,
  MarketplaceApplyResult,
  MarketplaceChange,
  MarketplaceKeepBackReview,
  MarketplaceListingView,
} from '../../shared/marketplace-contracts.js';
import { errorMessage, RequestError } from '../api.js';
import { Icon, Modal } from '../components.js';
import { formatRemainingSales } from '../format.js';
import { marketplaceApi } from '../marketplace-api.js';
import { StockRecoveryAction } from './MarketplaceStockRecovery.js';

export type MarketplaceEditorTarget = { listing: MarketplaceListingView } & (
  { kind: 'stock'; locationId: string } | { kind: 'price'; field: 'mrp' | 'sellingPrice' }
);

const changeLabels: Record<MarketplaceChange['state'], string> = {
  pending: 'Waiting to apply',
  sending: 'Applying',
  checking: 'Checking result',
  confirmed: 'Updated',
  failed: 'Failed',
  uncertain: 'Result uncertain',
  reconciled: 'Recovery approved',
};

export function changeLabel(change: MarketplaceChange): string {
  if (
    change.edit.kind === 'stock' &&
    (change.state === 'uncertain' || change.state === 'checking')
  ) {
    if (change.stockRequestFinality === 'completed')
      return 'Submitted · awaiting stock confirmation';
    if (change.stockRequestFinality === 'not-sent') return 'Stock update was not sent';
    return 'Submission uncertain';
  }
  return changeLabels[change.state];
}

export function MarketplaceListingEditor({
  target,
  account,
  verifyBeforeEditing,
  savedChanges,
  savedListing,
  demo,
  onResult,
  onClose,
  onOpenInventory,
  onPolicyUpdated,
  onPending,
  onFailure,
  onReviewRecovery,
}: {
  target: MarketplaceEditorTarget;
  account: MarketplaceAccount;
  verifyBeforeEditing: boolean;
  savedChanges?: MarketplaceChange[];
  savedListing?: MarketplaceListingView;
  demo: boolean;
  onResult: (result: MarketplaceApplyResult) => void;
  onClose: () => void;
  onOpenInventory: (
    companyId: string,
    listingId: string,
    location: string,
    stillOpen: () => boolean,
  ) => void | Promise<void>;
  onPolicyUpdated: (listing: MarketplaceListingView) => void;
  onPending: (pending: boolean) => void;
  onFailure: (message: string, uncertain: boolean) => void;
  onReviewRecovery: (change: MarketplaceChange) => void;
}) {
  const provider = marketplaceName(account.marketplace);
  const [returnedListing, setListing] = useState(target.listing);
  const [submittedChange, setChange] = useState<MarketplaceChange | null>(null);
  const savedChange =
    submittedChange?.state === 'uncertain' &&
    savedChanges?.find(
      (saved) => saved.id === submittedChange.id && saved.updatedAt >= submittedChange.updatedAt,
    );
  const change = savedChange || submittedChange;
  const listing =
    savedChange && savedListing && savedListing.version >= returnedListing.version
      ? savedListing
      : returnedListing;
  const [policyConfirmation, setPolicyConfirmation] = useState(false);
  const requestId = useRef('');
  const [lostResponse, setLostResponse] = useState(false);
  const original =
    target.kind === 'stock'
      ? listing.locations.find((location) => location.id === target.locationId)?.quantity
      : listing[target.field];
  const policy =
    target.kind === 'stock'
      ? listing.stockPolicies.find((value) => value.locationId === target.locationId)
      : undefined;
  const label =
    target.kind === 'stock' ? 'Stock' : target.field === 'mrp' ? 'MRP' : 'Selling price';
  const [value, setValue] = useState(original == null ? '' : String(original));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [currentVersion, setCurrentVersion] = useState(listing.version);
  const [reviewRevision, setReviewRevision] = useState(0);
  const [keepBackCheck, setKeepBackCheck] = useState<{
    key: string;
    review?: MarketplaceKeepBackReview | null;
    error?: string;
  } | null>(null);
  const [confirmedOverride, setConfirmedOverride] = useState(false);
  const submitting = useRef(false);
  const quantity = Number(value);
  const limits = marketplaceEditLimits[target.kind];
  const inRange =
    Number.isSafeInteger(quantity) && quantity >= limits.min && quantity <= limits.max;
  const priceConflict =
    target.kind === 'price' &&
    (target.field === 'sellingPrice'
      ? listing.mrp !== null && quantity > listing.mrp
      : listing.sellingPrice !== null && quantity < listing.sellingPrice);
  const validationMessage =
    value.trim() &&
    (!inRange
      ? target.kind === 'stock'
        ? 'Enter a whole stock quantity from 0 to 5,000.'
        : 'Enter a whole rupee price from ₹1 to ₹10,00,00,000.'
      : priceConflict
        ? 'The selling price must not exceed MRP.'
        : '');
  const valid = listing.observedAt !== null && value.trim() !== '' && !validationMessage;
  const conflict =
    policy?.policy === 'limited' &&
    valid &&
    quantity > 0 &&
    (!demo || policy.remaining === null || quantity > policy.remaining);
  const needsReconcile =
    !!change && ['pending', 'sending', 'checking', 'uncertain'].includes(change.state);
  const finished = change?.state === 'confirmed' || change?.state === 'reconciled';
  const stockLocation = target.kind === 'stock' ? target.locationId : null;
  const reviewKey =
    stockLocation &&
    !finished &&
    !needsReconcile &&
    !lostResponse &&
    (policy?.keepBackUnits !== undefined || reviewRevision)
      ? JSON.stringify([
          listing.accountId,
          listing.id,
          stockLocation,
          currentVersion,
          reviewRevision,
        ])
      : null;
  useEffect(() => {
    if (!reviewKey || !stockLocation) return;
    const controller = new AbortController();
    void marketplaceApi
      .reviewKeepBack(
        listing.accountId,
        listing.id,
        stockLocation,
        currentVersion,
        controller.signal,
      )
      .then((review) => {
        if (!controller.signal.aborted) setKeepBackCheck({ key: reviewKey, review });
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted)
          setKeepBackCheck({ key: reviewKey, error: errorMessage(cause) });
      });
    return () => controller.abort();
  }, [listing.accountId, listing.id, stockLocation, currentVersion, reviewKey]);
  const check = keepBackCheck?.key === reviewKey ? keepBackCheck : null;
  const review = check?.review;
  const warnOverride =
    review &&
    valid &&
    quantity > 0 &&
    (review.completePacks === null || quantity > review.completePacks);
  const waitingForReview = !!reviewKey && quantity > 0 && check?.review === undefined;
  const needsConfirmation = waitingForReview || (!!warnOverride && !confirmedOverride);
  async function apply(reconcile = false) {
    if (
      submitting.current ||
      (!reconcile && (lostResponse || !valid || conflict || needsConfirmation))
    )
      return;
    submitting.current = true;
    setPending(true);
    onPending(true);
    setError('');
    try {
      requestId.current = reconcile && change ? change.id : crypto.randomUUID();
      const result =
        reconcile && change
          ? await marketplaceApi.reconcile(listing.accountId, change.id)
          : await marketplaceApi.apply({
              accountId: listing.accountId,
              listingId: listing.id,
              requestId: requestId.current,
              version: currentVersion,
              ...(warnOverride &&
                confirmedOverride && {
                  keepBackConfirmation: { reviewKey: review.reviewKey, quantity },
                }),
              edit:
                target.kind === 'stock'
                  ? {
                      kind: 'stock',
                      locationId: target.locationId,
                      quantity,
                    }
                  : { kind: 'price', field: target.field, value: quantity },
            });
      setChange(result.change);
      setListing(result.listing);
      setCurrentVersion(result.listing.version);
      onResult(result);
    } catch (failure) {
      const message = errorMessage(failure);
      const uncertain = !(failure instanceof RequestError) || failure.status >= 500;
      setError(message);
      onFailure(message, uncertain);
      if (uncertain) setLostResponse(true);
      if (stockLocation && failure instanceof RequestError && failure.status === 409) {
        setConfirmedOverride(false);
        setReviewRevision((version) => version + 1);
      }
    } finally {
      submitting.current = false;
      setPending(false);
      onPending(false);
    }
  }
  async function recover() {
    if (submitting.current) return;
    submitting.current = true;
    setPending(true);
    try {
      const saved = await marketplaceApi.savedResult(
        listing.accountId,
        listing.id,
        requestId.current,
      );
      if (!saved) {
        setError(
          'No saved result was found. Refresh this account’s listings before deciding whether to submit again.',
        );
        return;
      }
      const current = saved.listing ?? { ...listing, observedAt: null };
      setChange(saved.change);
      setListing(current);
      setCurrentVersion(current.version);
      setLostResponse(false);
      setError('');
      onResult({ change: saved.change, listing: current });
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }
  async function changePolicy() {
    if (submitting.current || target.kind !== 'stock') return;
    submitting.current = true;
    setPending(true);
    setError('');
    try {
      const next = await marketplaceApi.policy({
        accountId: listing.accountId,
        listingId: listing.id,
        locationId: target.locationId,
        version: currentVersion,
        policy: 'auto',
        confirmed: true,
      });
      setListing(next);
      setCurrentVersion(next.version);
      setPolicyConfirmation(false);
      setConfirmedOverride(false);
      onPolicyUpdated(next);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }
  async function openInventory(trigger: HTMLButtonElement) {
    if (!policy?.companyId || pending) return;
    setError('');
    setPending(true);
    try {
      await onOpenInventory(
        policy.companyId,
        policy.listingId,
        policy.locationId,
        () => trigger.isConnected,
      );
    } catch (failure) {
      if (trigger.isConnected) setError(errorMessage(failure));
    } finally {
      if (trigger.isConnected) setPending(false);
    }
  }
  return (
    <Modal title={`Edit ${label.toLowerCase()}`} onClose={onClose}>
      <div className="marketplace-editor">
        <p>
          <strong>{listing.title}</strong>
          <br />
          <MarketplaceSeller account={account} /> - {listing.sku}
          {target.kind === 'stock' && ` · ${target.locationId}`}
        </p>
        <p className="marketplace-help">
          Current observed {label.toLowerCase()}: <strong>{original ?? 'Not available'}</strong>
        </p>
        {verifyBeforeEditing && !finished && (
          <p className="marketplace-error" role="alert">
            Close this editor and refresh the seller’s listings to verify access before continuing.
          </p>
        )}
        {!listing.observedAt && (
          <p className="marketplace-error" role="alert">
            Refresh required. There is no current observation for this listing.
          </p>
        )}
        <label className="field">
          <span>{label}</span>
          <input
            type="number"
            min={limits.min}
            max={limits.max}
            step="1"
            aria-invalid={!!validationMessage}
            aria-describedby={validationMessage ? 'marketplace-value-error' : undefined}
            value={value}
            disabled={pending || lostResponse || needsReconcile || finished}
            onChange={(event) => {
              setValue(event.target.value);
              setChange(null);
              setConfirmedOverride(false);
            }}
          />
        </label>
        {validationMessage && (
          <p id="marketplace-value-error" className="marketplace-error">
            {validationMessage}
          </p>
        )}
        {reviewKey && !finished && !needsReconcile && !lostResponse && (
          <>
            {waitingForReview && !check?.error && (
              <p role="status">Checking stock available for this listing…</p>
            )}
            {check?.error && (
              <div className="marketplace-error" role="alert">
                {check.error}{' '}
                <button
                  className="text-button"
                  onClick={() => setReviewRevision((current) => current + 1)}
                >
                  Check again
                </button>
              </div>
            )}
            {review && (
              <div
                className={warnOverride ? 'marketplace-policy-confirmation' : 'marketplace-help'}
              >
                <p>
                  <strong>{review.itemName}</strong> ·{' '}
                  {review.keepBackUnits > 0 && (
                    <>
                      Keep back from marketplaces: {review.keepBackUnits} {review.unit}.{' '}
                    </>
                  )}
                  {review.completePacks === null
                    ? 'Available stock could not be verified.'
                    : `${review.completePacks} complete ${review.completePacks === 1 ? 'pack is' : 'packs are'} available after ${review.keepBackUnits ? 'keep-back and unbilled orders' : 'order reservations'}.`}
                </p>
                {warnOverride && (
                  <label>
                    <input
                      type="checkbox"
                      checked={confirmedOverride}
                      disabled={pending}
                      onChange={(event) => setConfirmedOverride(event.target.checked)}
                    />{' '}
                    {review.completePacks === null
                      ? `Set stock to ${quantity} at ${stockLocation} even though availability is unknown.`
                      : `Set stock to ${quantity} at ${stockLocation} even though only ${review.completePacks} ${review.completePacks === 1 ? 'pack is' : 'packs are'} available.`}
                  </label>
                )}
              </div>
            )}
          </>
        )}
        {policy && (
          <div className="marketplace-policy">
            {policy.companyId && (
              <strong className="sync-lock-label">
                <Icon name="lock" />
                {policy.paused ? 'Tally sync paused' : 'Applying stock pauses Tally sync'}
              </strong>
            )}
            <p>
              {policy.companyName}
              {!policy.paused && ` · ${policy.automationStatus ?? 'Status unavailable'}`}
              {policy.policy === 'limited' && ` · ${formatRemainingSales(policy.remaining)}`}
            </p>
            {policy.companyId && (
              <p>
                Sales on {provider ?? 'the marketplace'} still reduce stock. Stockbridge skips
                automatic updates for this location, including updates to zero, until you publish a
                reviewed Resume sync proposal.
              </p>
            )}
          </div>
        )}
        {target.kind === 'price' && (
          <p className="marketplace-help">
            Only this price field changes. The other price is preserved from a fresh read. Stock
            automation stays unchanged.
          </p>
        )}
        {conflict && (
          <div className="marketplace-error" role="alert">
            <p>
              {!demo
                ? 'Live sales allowance reconciliation is not yet available. Positive stock cannot be applied under Limited sales. Explicitly change the stock policy first.'
                : 'This quantity exceeds or cannot be checked against the remaining sales allowance. Change its stock policy first.'}
            </p>
            <button
              className="text-button"
              disabled={pending}
              onClick={() => setPolicyConfirmation(true)}
            >
              Change stock policy
            </button>
          </div>
        )}
        {policyConfirmation && (
          <section
            className="marketplace-policy-confirmation"
            aria-label="Confirm stock policy change"
          >
            <h3>Return to automatic stock policy?</h3>
            <p>
              This removes the sales allowance at this location. Review the quantity and choose
              Apply to update stock.
            </p>
            <button
              className="button secondary"
              disabled={pending}
              onClick={() => setPolicyConfirmation(false)}
            >
              Keep current policy
            </button>
            <button
              className="button primary"
              disabled={pending || verifyBeforeEditing}
              onClick={() => void changePolicy()}
            >
              Confirm automatic policy
            </button>
            {policy?.companyId && (
              <button
                className="text-button"
                disabled={pending}
                onClick={(event) => void openInventory(event.currentTarget)}
              >
                Open Inventory
              </button>
            )}
          </section>
        )}
        {error && (
          <p className="marketplace-error" role="alert">
            {error}
          </p>
        )}
        {lostResponse && (
          <p className="marketplace-help">
            The response was lost, so this edit may have reached {provider ?? 'the marketplace'}.
            Reload its saved result before submitting anything again.
          </p>
        )}
        {change && (
          <div role="status" className={`marketplace-result result-${change.state}`}>
            <strong>{changeLabel(change)}</strong>
            <p>{change.message}</p>
            <StockRecoveryAction
              provider={provider}
              change={change}
              disabled={pending || lostResponse || verifyBeforeEditing}
              onReview={onReviewRecovery}
            />
          </div>
        )}
        {demo && (
          <p className="marketplace-help">
            Sample simulation only. Apply does not contact {provider ?? 'the marketplace'}.
          </p>
        )}
        <div className="modal-actions">
          <button className="button secondary" onClick={onClose}>
            {finished ? 'Done' : pending ? 'Close' : 'Cancel'}
          </button>
          {lostResponse ? (
            <button className="button primary" disabled={pending} onClick={() => void recover()}>
              {pending ? 'Reloading result…' : 'Reload saved result'}
            </button>
          ) : needsReconcile ? (
            <button
              className="button primary"
              disabled={pending || verifyBeforeEditing}
              onClick={() => void apply(true)}
            >
              {pending ? 'Checking result…' : 'Check result'}
            </button>
          ) : (
            !finished && (
              <button
                className="button primary"
                disabled={
                  pending || verifyBeforeEditing || !valid || !!conflict || needsConfirmation
                }
                onClick={() => void apply()}
              >
                {pending
                  ? 'Applying…'
                  : policy?.companyId && !policy.paused
                    ? 'Apply and pause sync'
                    : 'Apply'}
              </button>
            )
          )}
        </div>
      </div>
    </Modal>
  );
}
