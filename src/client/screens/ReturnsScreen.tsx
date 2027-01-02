import { Fragment, useEffect, useLayoutEffect, useState } from 'react';
import { saleDay } from '../../domain/sale-day.js';
import type { SellerAccount } from '../../shared/contracts.js';
import {
  claimDue,
  claimLabels,
  followUpStatus,
  historyStart,
  isOverdue,
  pendingClaim,
  returnAge,
  type ReturnFollowUp,
  type ReturnRegister,
  type SavedReturn,
} from '../../shared/returns.js';
import { errorMessage, requestJson } from '../api.js';
import { Icon } from '../components.js';
import { formatIndiaDay } from '../format.js';
import { SellerAccountPicker } from '../MarketplaceSeller.js';
import { indiaTimestamp, marketplaceStatusLabel } from './MarketplaceOrderLookup.js';
import { ReturnDetails } from './ReturnDetails.js';

interface Props {
  accounts: SellerAccount[];
  accountId: string;
  readOnly: boolean;
  onSellerChange: (id: string) => void;
  onEditState: (state: 'clean' | 'dirty' | 'saving') => void;
}

type Dates = { from: string; to: string };
type Feedback = { message: string; error?: boolean; returnId?: string };
const filters = {
  all: 'All returns',
  open: 'Open',
  overdue: 'Open over 60 days',
  due: 'Follow-up due',
  pending: 'Pending claims',
  closed: 'Closed',
};
type Filter = keyof typeof filters;
const statusLabel = {
  open: 'Open',
  received: 'All received',
  spf: 'SPF settled',
  cancelled: 'Cancellation resolved',
};
const pageSize = 50;

function savedMessage(row: SavedReturn) {
  const status = followUpStatus(row);
  const parts = ['Saved ' + row.returnId, statusLabel[status]];
  if (pendingClaim(row)) parts.push('Still in Pending claims');
  else if (row.followUp?.claim?.rejectionClosed) parts.push('Claim follow-up stopped');
  else if (row.followUp?.claim?.status === 'settled' && status !== 'spf') parts.push('SPF settled');
  return parts.join(' · ');
}

function matches(row: SavedReturn, query: string) {
  return [
    row.orderId,
    row.returnId,
    row.orderItemId,
    row.sku,
    row.shipmentId,
    row.trackingId,
    row.followUp?.claim?.id,
    ...(row.followUp?.packages?.map((p) => p.reference) ?? []),
  ].some((value) => value?.toLowerCase().includes(query));
}

function DatePicker({
  range,
  today,
  onApply,
  onCancel,
}: {
  range?: Dates;
  today: string;
  onApply: (dates: Dates) => void;
  onCancel: () => void;
}) {
  const [from, setFrom] = useState(range?.from ?? historyStart(today));
  const [to, setTo] = useState(range?.to ?? today);
  return (
    <form
      className="return-date-picker"
      onSubmit={(e) => {
        e.preventDefault();
        onApply({ from, to });
      }}
    >
      <label className="field">
        <span>From (India)</span>
        <input
          type="date"
          value={from}
          max={to || today}
          required
          onChange={(e) => setFrom(e.target.value)}
        />
      </label>
      <label className="field">
        <span>To (India)</span>
        <input
          type="date"
          value={to}
          min={from}
          max={today}
          required
          onChange={(e) => setTo(e.target.value)}
        />
      </label>
      <button className="button secondary" type="submit">
        Apply dates
      </button>
      <button className="text-button" type="button" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}

function ClaimSummary({ row, today }: { row: SavedReturn; today: string }) {
  const claim = row.followUp?.claim;
  if (!claim) return <>No claim</>;
  const due = claimDue(row, today);
  return (
    <>
      <span
        className={`badge ${claim.status === 'settled' ? 'badge-green' : claim.rejectionClosed ? 'claim-stopped' : 'badge-amber'}`}
      >
        SPF · {claimLabels[claim.status]}
      </span>
      {claim.rejectionClosed && <small>Follow-up stopped</small>}
      {pendingClaim(row) && claim.nextFollowUpOn && (
        <small className={due ? 'return-alert' : ''}>
          {due ? 'Due' : 'Next'} {formatIndiaDay(claim.nextFollowUpOn)}
        </small>
      )}
    </>
  );
}

function PackageSummary({ row }: { row: SavedReturn }) {
  const status = followUpStatus(row);
  const packages = row.followUp?.packages;
  return (
    <>
      <strong>{status === 'spf' ? 'Closed by SPF' : statusLabel[status]}</strong>
      {packages && (
        <small>
          {packages.filter((p) => p.receivedOn).length} of {packages.length} received
        </small>
      )}
      {status === 'open' && row.status === 'completed' && (
        <small className="return-alert">Verify receipt</small>
      )}
      {status === 'open' && row.status === 'cancelled' && (
        <small className="return-alert">Review cancellation</small>
      )}
      {status === 'open' && !packages && row.status === 'created' && (
        <small>Count unconfirmed</small>
      )}
    </>
  );
}

function todayInIndia() {
  return saleDay(new Date().toISOString());
}

export default function ReturnsScreen({
  accountId,
  accounts,
  onSellerChange,
  readOnly,
  onEditState,
}: Props) {
  const [register, setRegister] = useState<ReturnRegister>();
  const [busy, setBusy] = useState<'saved' | 'refresh' | 'save'>();
  const [feedback, setFeedback] = useState<Feedback>();
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const [range, setRange] = useState<Dates>();
  const [selectDates, setSelectDates] = useState(false);
  const [page, setPage] = useState(1);
  const [expanded, setExpanded] = useState('');
  const [dirty, setDirty] = useState(false);
  const [today, setToday] = useState(todayInIndia);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const clock = window.setInterval(() => setToday(todayInIndia()), 60_000);
    return () => window.clearInterval(clock);
  }, []);
  const editState = busy === 'save' ? 'saving' : dirty ? 'dirty' : 'clean';
  useLayoutEffect(() => {
    onEditState(editState);
    if (editState === 'clean') return;
    function beforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = '';
    }
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      window.removeEventListener('beforeunload', beforeUnload);
      onEditState('clean');
    };
  }, [editState, onEditState]);

  useEffect(() => {
    if (!accountId) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      setBusy('saved');
      setFeedback(undefined);
      try {
        const saved = await requestJson<ReturnRegister>('/returns/saved', { accountId }, signal);
        if (signal.aborted) return;
        setRegister(saved);
        if (reload === 0 && !readOnly && !saved.lastCheck && !saved.items.length) {
          setBusy('refresh');
          const initial = await requestJson<ReturnRegister>(
            '/returns/refresh',
            { accountId },
            signal,
          );
          if (!signal.aborted) setRegister(initial);
        }
      } catch (e) {
        if (!signal.aborted) setFeedback({ message: errorMessage(e), error: true });
      } finally {
        if (!signal.aborted) setBusy(undefined);
      }
    }
    void load();
    return () => controller.abort();
  }, [accountId, readOnly, reload]);

  function leaveRow() {
    if (busy === 'save' || (dirty && !window.confirm('Discard unsaved changes to this return?')))
      return false;
    setExpanded('');
    if (feedback?.returnId) setFeedback(undefined);
    return true;
  }

  async function update(edit?: { row: SavedReturn; followUp: ReturnFollowUp }) {
    if (busy || readOnly || (!edit && !leaveRow())) return false;
    setBusy(edit ? 'save' : 'refresh');
    setFeedback(undefined);
    try {
      const result = edit
        ? await requestJson<ReturnRegister>('/returns/save', {
            accountId,
            returnId: edit.row.returnId,
            version: edit.row.version,
            checkedAt: edit.row.checkedAt,
            followUp: edit.followUp,
          })
        : await requestJson<ReturnRegister>('/returns/refresh', { accountId, ...range });
      setRegister(result);
      if (edit) {
        setDirty(false);
        const row = result.items.find((r) => r.returnId === edit.row.returnId)!;
        setFeedback({
          returnId: row.returnId,
          message: savedMessage(row),
        });
      }
      return true;
    } catch (e) {
      setFeedback({ returnId: edit?.row.returnId, message: errorMessage(e), error: true });
      return false;
    } finally {
      setBusy(undefined);
    }
  }

  const { items = [], lastCheck } = register ?? {};
  const counts = { all: items.length, open: 0, overdue: 0, due: 0, pending: 0, closed: 0 };
  const orderCounts = new Map<string, number>();
  const search = query.trim().toLowerCase();
  const visible = items
    .filter((row) => {
      orderCounts.set(row.orderId, (orderCounts.get(row.orderId) ?? 0) + 1);
      const queues = {
        overdue: isOverdue(row, today),
        due: claimDue(row, today),
        pending: pendingClaim(row),
      };
      if (queues.overdue) counts.overdue++;
      if (queues.due) counts.due++;
      if (queues.pending) counts.pending++;
      const created = saleDay(row.createdDate);
      if (range && (created < range.from || created > range.to)) return false;
      if (search && !matches(row, search)) return false;
      const stage = followUpStatus(row) === 'open' ? 'open' : 'closed';
      counts[stage]++;
      if (filter === 'open' || filter === 'closed') return filter === stage;
      return filter === 'all' || queues[filter];
    })
    .sort((a, b) => {
      if (filter === 'pending' || filter === 'due') {
        const first = a.followUp?.claim?.nextFollowUpOn;
        const second = b.followUp?.claim?.nextFollowUpOn;
        if (first !== second) return !first ? 1 : !second ? -1 : first.localeCompare(second);
      }
      return (
        (filter === 'overdue' ? 1 : -1) * a.createdDate.localeCompare(b.createdDate) ||
        a.returnId.localeCompare(b.returnId)
      );
    });
  const pages = Math.max(1, Math.ceil(visible.length / pageSize));
  const current = Math.min(page, pages);
  const pageRows = visible.slice((current - 1) * pageSize, current * pageSize);
  const tooWide = range && range.from < historyStart(range.to);
  const locked = !!busy || !register;
  // A save can remove the return from the current filter.
  const inline = feedback?.returnId && pageRows.some((row) => row.returnId === feedback.returnId);
  const message = feedback && (
    <div
      className={feedback.error ? 'returns-feedback text-danger' : 'returns-feedback'}
      role={feedback.error ? 'alert' : 'status'}
    >
      {feedback.message}
      {feedback.error && (
        <button
          className="text-button"
          disabled={!!busy}
          onClick={() => {
            if (leaveRow()) setReload(reload + 1);
          }}
        >
          Reload saved returns
        </button>
      )}
    </div>
  );

  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Returns</h1>
          <p>Open and Closed track packages. Use Pending claims to follow up on SPF payments.</p>
        </div>
        {!!accounts.length && (
          <SellerAccountPicker
            accounts={accounts}
            selected={accounts.find((a) => a.id === accountId)}
            onSelect={onSellerChange}
          />
        )}
      </div>
      {!accountId ? (
        <p>Add a Flipkart seller in Marketplaces to see returns.</p>
      ) : (
        <section className="panel returns-panel" aria-label="Seller returns">
          <div className="returns-toolbar">
            <label className="search-input">
              <Icon name="search" />
              <input
                type="search"
                aria-label="Search returns"
                placeholder="Order, return, SKU, tracking or claim ID"
                value={query}
                onChange={(e) => {
                  if (leaveRow()) {
                    setPage(1);
                    setQuery(e.target.value);
                  }
                }}
              />
            </label>
            {lastCheck && (
              <span>
                Checked {indiaTimestamp(lastCheck.checkedAt)}
                <br />
                {formatIndiaDay(lastCheck.from)} – {formatIndiaDay(lastCheck.to)}
              </span>
            )}
            {!readOnly && (
              <button
                className="button primary"
                disabled={locked || !!tooWide || selectDates}
                onClick={() => void update()}
              >
                <Icon name="refresh" />
                {busy === 'refresh' ? 'Checking returns…' : 'Refresh returns'}
              </button>
            )}
          </div>
          <div className="order-stages" role="group" aria-label="Filter returns">
            {(Object.keys(filters) as Filter[]).map((key) => (
              <button
                key={key}
                aria-pressed={filter === key}
                className={
                  (key === 'overdue' || key === 'due') && counts[key] ? 'return-priority' : ''
                }
                onClick={() => {
                  if (!leaveRow()) return;
                  setFilter(key);
                  setPage(1);
                  setSelectDates(false);
                  if (key !== 'open' && key !== 'closed') {
                    setRange(undefined);
                    setQuery('');
                  }
                }}
              >
                {filters[key]} <strong>{register ? counts[key] : '–'}</strong>
              </button>
            ))}
            <button
              aria-expanded={selectDates}
              aria-pressed={!!range}
              onClick={() => setSelectDates(!selectDates)}
            >
              {range
                ? formatIndiaDay(range.from) + ' – ' + formatIndiaDay(range.to)
                : 'Custom dates'}
            </button>
            {range && (
              <button
                onClick={() => {
                  if (leaveRow()) {
                    setRange(undefined);
                    setSelectDates(false);
                    setPage(1);
                  }
                }}
              >
                Clear dates
              </button>
            )}
          </div>
          {selectDates && (
            <DatePicker
              today={today}
              range={range}
              onCancel={() => setSelectDates(false)}
              onApply={(dates) => {
                if (leaveRow()) {
                  setRange(dates);
                  setSelectDates(false);
                  setPage(1);
                }
              }}
            />
          )}
          <p className="order-stage-note">
            {readOnly ? 'Saved returns only. ' : ''}
            {range && 'Dates use the return creation date in India. '}
            {range || search
              ? 'Open and Closed use your search and dates. Selecting any other count clears both. '
              : 'Counts include all saved returns. '}
            {!readOnly &&
              (tooWide
                ? 'Choose up to 365 days to refresh from Flipkart. '
                : range
                  ? 'Refresh returns to check these dates on Flipkart. '
                  : 'Refresh checks the last 365 days. ')}
            {filter === 'overdue' &&
              'Oldest first. Review these cases for a separate claim on Flipkart.'}
            {filter === 'due' && 'Due today or earlier in India, earliest first.'}
            {filter === 'pending' && 'Earliest follow-up first. Claims without dates appear last.'}
          </p>
          {!inline && message}
          {busy && busy !== 'save' && (
            <div className="returns-feedback" role="status">
              {busy === 'saved'
                ? 'Loading saved returns…'
                : 'Checking customer and courier returns…'}
            </div>
          )}
          {!visible.length && !busy && register && (!feedback?.error || !!lastCheck) && (
            <p className="returns-feedback">
              {!lastCheck && !items.length
                ? 'No returns saved yet. An owner can refresh this seller.'
                : items.length
                  ? 'No returns match these filters.'
                  : 'No returns found for the dates checked.'}
            </p>
          )}
          {!!visible.length && (
            <>
              <table className="returns-table" aria-label="Flipkart returns">
                <thead>
                  <tr>
                    <th>Return ID</th>
                    <th>Order / SKU</th>
                    <th>Created in India</th>
                    <th>Flipkart status</th>
                    <th>Package receipt</th>
                    <th>SPF claim</th>
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((row) => {
                    const open = expanded === row.returnId;
                    const age = returnAge(row, today);
                    const sameOrder = orderCounts.get(row.orderId)!;
                    return (
                      <Fragment key={row.returnId}>
                        <tr
                          className="return-summary"
                          data-expanded={open}
                          onClick={() => {
                            if (leaveRow() && !open) setExpanded(row.returnId);
                          }}
                        >
                          <td>
                            <button
                              className="text-button"
                              aria-label={'Return ' + row.returnId}
                              aria-expanded={open}
                            >
                              <Icon name="chevron" />
                              {row.returnId}
                            </button>
                            <small>
                              {row.type === 'customer_return' ? 'Customer' : 'Courier'}
                              {row.replacement && ' · Replacement'}
                            </small>
                          </td>
                          <td>
                            {row.orderId}
                            {sameOrder > 1 && <small>{sameOrder} returns for this order</small>}
                            {row.sku && <small>{row.sku}</small>}
                          </td>
                          <td>
                            {formatIndiaDay(row.createdDate)}
                            {followUpStatus(row) === 'open' && (
                              <small className={isOverdue(row, today) ? 'return-alert' : ''}>
                                {age} {age === 1 ? 'day' : 'days'} open
                              </small>
                            )}
                          </td>
                          <td>
                            {marketplaceStatusLabel(row.status)}
                            {row.shipmentStatus && row.shipmentStatus !== row.status && (
                              <small>{marketplaceStatusLabel(row.shipmentStatus)}</small>
                            )}
                            {row.missing && (
                              <small className="return-alert">Missing from latest check</small>
                            )}
                          </td>
                          <td>
                            <PackageSummary row={row} />
                          </td>
                          <td>
                            <ClaimSummary row={row} today={today} />
                          </td>
                        </tr>
                        {open && (
                          <tr className="return-expanded">
                            <td colSpan={6}>
                              <div className="return-identifiers">
                                <span>
                                  Item {row.orderItemId} · Qty {row.quantity}
                                </span>
                                {row.orderDate && (
                                  <span>Ordered {formatIndiaDay(row.orderDate)}</span>
                                )}
                                {row.shipmentId && <span>Shipment {row.shipmentId}</span>}
                                {row.courierName && <span>{row.courierName}</span>}
                                {row.trackingId && <span>Tracking {row.trackingId}</span>}
                                <span>Last seen {indiaTimestamp(row.checkedAt)}</span>
                              </div>
                              <ReturnDetails
                                key={row.version}
                                row={row}
                                today={today}
                                busy={locked}
                                readOnly={readOnly}
                                onDirty={setDirty}
                                onSave={(followUp) => update({ row, followUp })}
                              />
                              {busy === 'save' && <p role="status">Saving this return…</p>}
                              {inline && message}
                              {!readOnly && (
                                <p>
                                  Saved in Stockbridge only. Stock and bills stay unchanged. File
                                  claims on Flipkart.
                                </p>
                              )}
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
              {pages > 1 && (
                <div className="returns-pagination">
                  <button
                    className="button secondary compact"
                    disabled={current === 1}
                    onClick={() => {
                      if (leaveRow()) setPage(current - 1);
                    }}
                  >
                    Previous
                  </button>
                  <span>
                    Page {current} of {pages} · {visible.length} returns
                  </span>
                  <button
                    className="button secondary compact"
                    disabled={current === pages}
                    onClick={() => {
                      if (leaveRow()) setPage(current + 1);
                    }}
                  >
                    Next
                  </button>
                </div>
              )}
            </>
          )}
        </section>
      )}
    </>
  );
}
