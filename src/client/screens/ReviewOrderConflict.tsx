import { useEffect, useRef, useState } from 'react';
import type { OrderConflictReview } from '../../shared/billing-contracts.js';
import { errorMessage, requestJson } from '../api.js';
import { Modal } from '../components.js';
import { marketplaceStatusLabel } from './MarketplaceOrderLookup.js';

export function ReviewOrderConflict({
  companyId,
  accountId,
  orderItemId,
  disabled,
  onSaved,
}: {
  companyId: string;
  accountId: string;
  orderItemId: string;
  disabled: boolean;
  onSaved: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [review, setReview] = useState<OrderConflictReview>();
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState<'read' | 'save'>();
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  async function check(save = false) {
    if (disabled || pending.current || (save && (!review || !confirmed))) return;
    const controller = new AbortController();
    pending.current = controller;
    setOpen(true);
    setBusy(save ? 'save' : 'read');
    setError('');
    if (!save) {
      setReview(undefined);
      setConfirmed(false);
    }
    const path = '/billing/review-order-conflict';
    const scope = { companyId, accountId, orderItemId };
    try {
      if (save && review) {
        const result = await requestJson<{ saved: true }>(
          path,
          { ...scope, reviewToken: review.reviewToken, confirmed: true },
          controller.signal,
        );
        if (!result.saved)
          throw new Error('Stockbridge could not confirm that the review was saved.');
        if (!controller.signal.aborted) {
          setOpen(false);
          onSaved();
        }
      } else {
        const result = await requestJson<OrderConflictReview>(path, scope, controller.signal);
        if (!controller.signal.aborted) setReview(result);
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(errorMessage(cause));
        setReview(undefined);
        setConfirmed(false);
      }
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        if (!controller.signal.aborted) setBusy(undefined);
      }
    }
  }

  function close() {
    if (busy === 'save') return;
    pending.current?.abort();
    pending.current = null;
    setOpen(false);
    setBusy(undefined);
  }

  return (
    <>
      <button
        type="button"
        className="text-button"
        disabled={disabled}
        onClick={() => void check()}
      >
        Review order conflict
      </button>
      {open && (
        <Modal title="Review order conflict" onClose={close}>
          <p>Order item {orderItemId}</p>
          {busy === 'read' && <p role="status">Checking the current Flipkart shipments…</p>}
          {error && (
            <p className="message error" role="alert">
              {error}
            </p>
          )}
          {review && (
            <>
              <h3>Listings and pickup locations in this review</h3>
              <ul>
                {review.savedDestinations.map((source) => (
                  <li key={JSON.stringify([source.listingId, source.sku, source.location])}>
                    {source.sku} · {source.location || 'Pickup unavailable'}
                    {source.listingId && <small>Listing ID {source.listingId}</small>}
                  </li>
                ))}
              </ul>
              <h3>Current Flipkart order</h3>
              <p>
                {review.sku} · {review.location} · {review.quantity} listing{' '}
                {review.quantity === 1 ? 'unit' : 'units'}
              </p>
              <ul>
                {review.shipments.map((part) => (
                  <li key={part.shipmentId}>
                    Shipment {part.shipmentId} · Quantity {part.quantity} ·{' '}
                    {marketplaceStatusLabel(part.status, part.marketplaceHold)}
                  </li>
                ))}
              </ul>
              <h3>Affected Tally stock items</h3>
              {review.stockItems.length ? (
                <ul>
                  {review.stockItems.map((item, index) => (
                    <li key={index}>{item}</li>
                  ))}
                </ul>
              ) : (
                <p>These listings have no mapped Tally stock item.</p>
              )}
              <p>
                {review.retainsHold
                  ? 'Earlier shipment, bill or return records still need review. This order’s stock hold will apply only to the affected items above.'
                  : 'Stockbridge will use these shipments to recheck the order’s reservation and bill matches.'}
              </p>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={confirmed}
                  disabled={!!busy || disabled}
                  onChange={(event) => setConfirmed(event.target.checked)}
                />
                I checked the shipment quantities and statuses, any returns and the Tally bills.
                Every stock source used for this sale is listed here.
              </label>
            </>
          )}
          <div className="modal-actions">
            <button
              type="button"
              className="button secondary"
              disabled={busy === 'save'}
              onClick={close}
            >
              Cancel
            </button>
            {error && (
              <button
                type="button"
                className="button secondary"
                disabled={disabled || !!busy}
                onClick={() => void check()}
              >
                Check order again
              </button>
            )}
            {review && (
              <button
                type="button"
                className="button primary"
                disabled={disabled || !!busy || !confirmed}
                onClick={() => void check(true)}
              >
                {busy === 'save' ? 'Saving…' : 'Confirm order review'}
              </button>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
