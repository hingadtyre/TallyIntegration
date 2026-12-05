import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { StockCoverageStatus } from '../../shared/stock-coverage.js';
import { errorMessage, RequestError, requestJson } from '../api.js';
import { Icon } from '../components.js';
import { formatIndiaDay } from '../format.js';
import { fieldLabels, referenceLabels } from './BillingSetup.js';

const indiaDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function StockCoverageSetup({
  companyId,
  accountId,
  companyName,
  trackedFrom,
  disabled = false,
  onStart,
  onSavingChange,
  onDirtyChange,
}: {
  companyId: string;
  accountId: string;
  companyName?: string;
  trackedFrom?: string;
  disabled?: boolean;
  onStart: (from: string) => void;
  onSavingChange?: (saving: boolean) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [status, setStatus] = useState<StockCoverageStatus | null>(null);
  const [editing, setEditing] = useState<'billing' | 'stock' | 'review' | null>(null);
  const [fromDate, setFromDate] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const billingButton = useRef<HTMLButtonElement>(null);
  const stockButton = useRef<HTMLButtonElement>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    requestJson<StockCoverageStatus>(
      '/billing/coverage',
      { companyId, accountId },
      controller.signal,
    )
      .then((result) => {
        if (!controller.signal.aborted) setStatus(result);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(cause));
      });
    return () => controller.abort();
  }, [companyId, accountId, retry]);

  const today = new Date();
  const latest = indiaDay.format(today);
  const earliest = indiaDay.format(new Date(today.getTime() - 29 * 86_400_000));
  const savedFrom = status?.from ?? status?.billingFrom ?? trackedFrom;
  const savedDate = savedFrom ? indiaDay.format(new Date(savedFrom)) : '';
  const dirty = !!editing && (fromDate !== savedDate || confirmed);
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);
  const validDate = fromDate >= earliest && fromDate <= latest;
  function edit(mode: 'billing' | 'stock' | 'review') {
    setFromDate(savedDate);
    setConfirmed(false);
    setError('');
    setEditing(mode);
  }
  async function save() {
    if (
      !status ||
      !editing ||
      (editing !== 'billing' && !confirmed) ||
      saving ||
      disabled ||
      (editing !== 'review' && !validDate)
    )
      return;
    setSaving(true);
    onSavingChange?.(true);
    setError('');
    try {
      const result = await requestJson<StockCoverageStatus>(
        editing === 'review'
          ? '/billing/coverage/review'
          : editing === 'stock'
            ? '/billing/coverage/start'
            : '/billing/tracking/start',
        {
          companyId,
          accountId,
          ...(editing !== 'review' && { fromDate }),
          setupVersion: status.setupVersion,
          ...(editing !== 'billing' && { confirmed: true }),
        },
      );
      const from = result.billingFrom ?? result.from;
      if (!from) throw new Error('The server did not return the saved tracking date.');
      setStatus(result);
      setEditing(null);
      onStart(from);
    } catch (cause) {
      setError(errorMessage(cause));
      if (cause instanceof RequestError && cause.status === 412) {
        setEditing(null);
        setConfirmed(false);
        try {
          const latestSetup = await requestJson<StockCoverageStatus>('/billing/coverage', {
            companyId,
            accountId,
          });
          setStatus(latestSetup);
          const latestFrom = latestSetup.from ?? latestSetup.billingFrom;
          if (latestFrom && latestFrom !== savedFrom) onStart(latestFrom);
        } catch (failure) {
          setStatus(null);
          setError(errorMessage(failure));
        }
      }
    } finally {
      setSaving(false);
      onSavingChange?.(false);
    }
  }
  const needsStockReview = !!status?.from && !status.current;
  const changeTrackingDate = trackedFrom && status && !editing && (
    <button
      ref={status.from ? stockButton : billingButton}
      className="text-button"
      disabled={disabled}
      onClick={() => edit(status.from ? 'stock' : 'billing')}
    >
      Change tracking date
    </button>
  );
  return (
    <section
      className={trackedFrom ? 'tracked-date' : 'panel settings-panel billing-panel'}
      aria-label="Order tracking"
    >
      {trackedFrom ? (
        <div className="billing-actions">
          <p>Orders placed since {formatIndiaDay(trackedFrom)} (India)</p>
          {!needsStockReview && changeTrackingDate}
        </div>
      ) : (
        <h2>Order tracking</h2>
      )}
      {!status && !error && <p role="status">Checking order coverage…</p>}
      {status && (
        <>
          {trackedFrom && needsStockReview && (
            <div className="tracking-notice">
              <Icon name="info" />
              <div>
                <span role="status">
                  {status.reviewNote ??
                    status.issue ??
                    'Review the starting stock for this company.'}
                </span>{' '}
                {changeTrackingDate}
              </div>
            </div>
          )}
          {!trackedFrom && (
            <p role="status">
              {status.from
                ? status.current
                  ? `Stockbridge checks orders for this company from ${formatIndiaDay(savedDate)} (India).`
                  : (status.issue ?? 'Review the starting stock for this company.')
                : savedDate
                  ? `Bill matching starts on ${formatIndiaDay(savedDate)} (India).`
                  : 'Choose the date to start matching marketplace orders to Tally bills.'}
            </p>
          )}
          {!trackedFrom && !status.current && status.from && (
            <p>The saved tracking start date is {formatIndiaDay(savedDate)} (India).</p>
          )}
          {!editing ? (
            <div className="billing-actions">
              {status.setupReview && (
                <button
                  className="button secondary"
                  ref={reviewButton}
                  disabled={disabled}
                  onClick={() => edit('review')}
                >
                  Review changed setup
                </button>
              )}
              {!trackedFrom && !status.from && (
                <button
                  ref={billingButton}
                  className="button secondary"
                  disabled={disabled}
                  onClick={() => edit('billing')}
                >
                  {savedDate ? 'Change billing start date' : 'Set billing start date'}
                </button>
              )}
              {(!trackedFrom || !status.from) && (
                <button
                  ref={stockButton}
                  className="button secondary"
                  disabled={disabled}
                  onClick={() => edit('stock')}
                >
                  {status.from ? 'Review starting stock' : 'Set starting stock'}
                </button>
              )}
            </div>
          ) : editing === 'review' && status.setupReview ? (
            <form
              className="billing-form"
              onSubmit={(event) => {
                event.preventDefault();
                void save();
              }}
            >
              <p>
                Keep tracking from {formatIndiaDay(savedDate)} (India) for{' '}
                {companyName ?? 'this Tally company'}. Keep all tracked orders and recheck stock for
                the {status.setupReview.orderCount} order items in the stock history.
              </p>
              <h3>Changes since confirmation</h3>
              {status.setupReview.changes?.length ? (
                <ul>
                  {status.setupReview.changes.map((change, index) => (
                    <li key={index}>{change}</li>
                  ))}
                </ul>
              ) : (
                <p>
                  The exact change is unavailable. Check the sellers, billing rules and mappings
                  below against your retained sales.
                </p>
              )}
              <h3>Current billing setup</h3>
              <ul>
                {status.setupReview.sellers.map((seller, i) => (
                  <li key={i}>
                    {seller.name}
                    {seller.sellerId && ` (${seller.sellerId})`} ·{' '}
                    {seller.rule
                      ? [
                          seller.rule.ledgerName,
                          fieldLabels[seller.rule.field],
                          ...(seller.rule.field === 'manual'
                            ? []
                            : [referenceLabels[seller.rule.reference]]),
                        ].join(' · ')
                      : 'Set up bill matching for this seller.'}
                  </li>
                ))}
              </ul>
              <details>
                <summary>Current stock mappings ({status.setupReview.mappings.length})</summary>
                <ul>
                  {status.setupReview.mappings.map((row, i) => (
                    <li key={i}>
                      {row.seller} · {row.sku} · {row.pickup} · {row.item} ·{' '}
                      {row.pack ?? 'Unconfirmed'} {row.unit} per sale
                    </li>
                  ))}
                </ul>
              </details>
              <label>
                <input
                  type="checkbox"
                  checked={confirmed}
                  disabled={saving || disabled}
                  onChange={(event) => setConfirmed(event.target.checked)}
                />{' '}
                I checked the retained sales. Their sellers, Tally stock sources, units per sale and
                billing rules match this setup.
              </label>
              <p>
                Stockbridge checks Flipkart orders, Tally bills and balances again. Eligible
                listings follow their existing sync settings.
              </p>
              <div className="billing-actions">
                <button
                  className="button primary"
                  type="submit"
                  disabled={saving || disabled || !confirmed}
                >
                  {saving ? 'Checking orders and stock…' : 'Keep date and recheck stock'}
                </button>
                <button
                  type="button"
                  className="text-button"
                  disabled={saving}
                  onClick={() => {
                    flushSync(() => {
                      setEditing(null);
                      setError('');
                    });
                    reviewButton.current?.focus();
                  }}
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : (
            <form
              className="billing-form"
              onSubmit={(event) => {
                event.preventDefault();
                void save();
              }}
            >
              <p>
                Saving this date changes tracking for all participating sellers in{' '}
                {companyName ?? 'this Tally company'}.
              </p>
              <label className="field billing-period">
                <span>
                  {editing === 'billing'
                    ? 'Match orders from (India)'
                    : 'Track orders from (India)'}
                </span>
                <input
                  type="date"
                  autoFocus
                  min={earliest}
                  max={latest}
                  required
                  value={fromDate}
                  disabled={saving || disabled}
                  onChange={(event) => {
                    setFromDate(event.target.value);
                    setConfirmed(false);
                  }}
                />
              </label>
              {savedDate && savedDate < earliest && fromDate === savedDate ? (
                <p>
                  Your saved date is outside the last 30 days. Cancel to keep it, or choose a day in
                  the last 30 days to change it.
                </p>
              ) : (
                <p>Choose a day in the last 30 days. Tracking starts at midnight in India.</p>
              )}
              {editing === 'stock' && status.from && fromDate > savedDate && (
                <p role="status">
                  Orders before {formatIndiaDay(fromDate)} will stop reserving stock. Check that
                  those sales before this date are recorded in Tally before confirming.
                </p>
              )}
              {editing === 'stock' && (
                <>
                  <p>
                    A tracked sale with a stock mapping reserves units until its Tally bill is
                    matched.
                  </p>
                  <ul>
                    <li>
                      All sales from the participating seller accounts before this date are recorded
                      in Tally. Check any previously outstanding sales before moving the date
                      forward.
                    </li>
                    <li>
                      Every seller account sharing this stock has bill matching set up. Only
                      standard and self-ship orders use this stock. If I receive Smart, Express or
                      Fulfilment by Flipkart orders, I have checked that they use separate stock.
                    </li>
                    <li>
                      Each mapped listing’s Set of matches the Tally units used per sale throughout
                      this period. I can map other listings as their orders appear.
                    </li>
                  </ul>
                  <label>
                    <input
                      type="checkbox"
                      disabled={saving || disabled || !validDate}
                      checked={confirmed}
                      onChange={(event) => setConfirmed(event.target.checked)}
                    />{' '}
                    I have checked all three statements for this company.
                  </label>
                </>
              )}
              <div className="billing-actions">
                <button
                  className="button primary"
                  type="submit"
                  disabled={saving || disabled || (editing === 'stock' && !confirmed) || !validDate}
                >
                  {editing === 'stock'
                    ? saving
                      ? 'Saving starting stock…'
                      : 'Confirm starting stock'
                    : saving
                      ? 'Saving billing start date…'
                      : 'Save billing start date'}
                </button>
                <button
                  className="text-button"
                  type="button"
                  disabled={saving}
                  onClick={() => {
                    const trigger = editing === 'stock' ? stockButton : billingButton;
                    flushSync(() => {
                      setEditing(null);
                      setError('');
                    });
                    trigger.current?.focus();
                  }}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </>
      )}
      {error && (
        <p className="message error" role="alert">
          {error}
        </p>
      )}
      {!status && error && (
        <button
          className="button secondary"
          onClick={() => {
            setError('');
            setRetry(retry + 1);
          }}
        >
          Retry loading coverage
        </button>
      )}
    </section>
  );
}
