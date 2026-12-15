import { useViewer } from '../viewer.js';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react';
import type {
  BilledOrderItem,
  ShipmentLinkTarget,
  TrackedBillOrder,
} from '../../shared/billing-contracts.js';
import {
  useTrackedOrderPage,
  type TrackedOrderView,
  type TrackedOrderViews,
} from './useTrackedOrderPage.js';
import { CheckTime, Icon } from '../components.js';
import { saleDay } from '../../domain/sale-day.js';
import { formatIndiaDay } from '../format.js';
import { BillingShipments } from './BillingShipments.js';
import { ReviewOrderConflict } from './ReviewOrderConflict.js';
import type { BillTarget } from './FindTallyBill.js';
import {
  BillingOrderStatus,
  ExactOrderLookup,
  fulfilmentLabels,
  indiaTimestamp,
} from './MarketplaceOrderLookup.js';

const statusLabel: Record<TrackedBillOrder['status'], string> = {
  matched: 'Billed',
  reserved: 'No matched bill',
  unmatched: 'No matched bill',
  review: 'Needs review',
  cancelled: 'No matched bill',
  received: 'Received back and sellable',
  accounted: 'Previously billed',
  unmapped: 'Needs mapping',
};

export interface TrackedBillScope {
  companyId: string;
  accountId: string;
  revision: number;
  lastCompleteAt?: string;
  views?: TrackedOrderViews;
  headingRef?: Ref<HTMLHeadingElement>;
  onTrackingDateChanged?: (from: string) => void;
  onFind: (order: BillTarget, trigger: HTMLButtonElement) => void;
  onRelease: (order: TrackedBillOrder, shipment?: ShipmentLinkTarget) => void;
  onReceive?: (order: TrackedBillOrder) => void;
  renderDateEditor?: (from: string, disabled: boolean) => ReactNode;
  renderMapping?: (order: TrackedBillOrder, disabled: boolean) => ReactNode;
}

function emptyResultMessage(filter: TrackedOrderView['filter'], search: string, partial: boolean) {
  if (search)
    return partial
      ? 'No matches for this search in the completed checks.'
      : 'No order items match your search.';
  if (filter === 'all')
    return partial
      ? 'No order items are available from the completed checks.'
      : 'No tracked order items in this date range.';
  const suffix = partial ? ' in the completed checks.' : '.';
  return 'No ' + filter + ' order items were found' + suffix;
}

export function TrackedBillOrders({
  scope,
  trackingFrom,
  busy,
}: {
  scope: TrackedBillScope;
  trackingFrom?: string;
  busy: boolean;
}) {
  const viewer = useViewer();
  const viewKey = JSON.stringify([scope.companyId, scope.accountId, trackingFrom]);
  const { views } = scope;
  const [initial] = useState(() => views?.get(viewKey));
  const [view, setView] = useState<TrackedOrderView>(
    initial?.view ?? { filter: 'all', search: '', page: 1 },
  );
  const [reviewedOrder, setReviewedOrder] = useState('');
  const [custom, setCustom] = useState(!!view.fromDay);
  const today = saleDay(new Date().toISOString());
  const [start, setStart] = useState(
    view.fromDay ?? (trackingFrom ? saleDay(trackingFrom) : today),
  );
  const [end, setEnd] = useState(view.toDay ?? today);
  const { saved, loading, error, checking, refresh } = useTrackedOrderPage(
    scope.companyId,
    scope.accountId,
    scope.revision,
    view,
  );
  const { filter, search: query } = view;
  const search = query.trim();
  const check = saved?.check;
  const lastCompleteAt = error?.rejected
    ? undefined
    : (check?.lastCompleteAt ?? scope.lastCompleteAt);
  const missingCounts = check?.groups.some((group) => group.count === null);
  const verifiedSubtotal = check?.observedOrderCount;
  const checkedFrom = check?.from;
  const displayedFrom = checkedFrom ?? trackingFrom;
  const { onTrackingDateChanged } = scope;
  useEffect(() => {
    if (checkedFrom && checkedFrom !== trackingFrom) onTrackingDateChanged?.(checkedFrom);
  }, [checkedFrom, trackingFrom, onTrackingDateChanged]);
  const restoreTop = useRef(initial?.scrollTop);
  useLayoutEffect(() => {
    if (!saved || loading || restoreTop.current === undefined) return;
    document.documentElement.scrollTop = restoreTop.current;
    restoreTop.current = undefined;
  }, [saved, loading]);
  useLayoutEffect(() => {
    return () => {
      views?.set(viewKey, {
        view,
        scrollTop: restoreTop.current ?? document.documentElement.scrollTop,
      });
    };
  }, [views, viewKey, view]);
  const locked = busy || !!checking;
  const refreshing = checking === 'manual';
  const visibleOrders = saved?.orders;
  const matches = useMemo(
    () =>
      new Map(saved?.billed.filter((row) => !row.shipmentId).map((row) => [row.orderItemId, row])),
    [saved],
  );
  const savedCount = visibleOrders?.filter((order) => order.savedOnly).length ?? 0;
  const totalPages = saved && Math.ceil(saved.total / saved.pageSize);
  function changeView(change: Partial<TrackedOrderView>) {
    setView((previous) => ({ ...previous, page: 1, ...change }));
  }

  return (
    <section className="panel billing-results tracked-orders-panel">
      <header className="tracked-orders-heading">
        <h2 ref={scope.headingRef} tabIndex={-1}>
          Tracked orders
        </h2>
        <div className="tracked-orders-refresh">
          <button
            className="button secondary"
            disabled={!refreshing && (locked || (!saved && loading))}
            aria-disabled={refreshing || undefined}
            onClick={() => void refresh('manual')}
          >
            <Icon name="refresh" className={refreshing ? 'spin' : ''} />
            {refreshing ? 'Refreshing tracked orders…' : 'Refresh tracked orders'}
          </button>
          <span className="source-check-times">
            <CheckTime
              source="Flipkart orders and Tally bills"
              action="Last complete check"
              at={lastCompleteAt}
              format={indiaTimestamp}
              failed={!!error || check?.complete === false}
            />
          </span>
        </div>
        <div className="tracked-orders-period">
          {displayedFrom && scope.renderDateEditor ? (
            scope.renderDateEditor(displayedFrom, !!checking)
          ) : (
            <p>
              {displayedFrom
                ? 'Orders placed since ' + formatIndiaDay(displayedFrom) + ' (India)'
                : 'Orders for this seller since tracking started.'}
            </p>
          )}
        </div>
      </header>
      {check && (
        <div className="fulfilment-check">
          <p role="status">
            <strong>
              {check.complete
                ? 'Fulfilment check · Complete'
                : missingCounts
                  ? 'Fulfilment check · Incomplete'
                  : 'Order counts complete · Bill checks incomplete'}
            </strong>
            {!error && (
              <>
                {' '}
                · Orders placed {formatIndiaDay(check.from)} through {indiaTimestamp(check.to)}
              </>
            )}
          </p>
          {check.billingIssue && <p role="alert">{check.billingIssue}</p>}
          {missingCounts &&
            (verifiedSubtotal !== undefined && check.groups.some(({ count }) => count !== null) ? (
              <p>
                {verifiedSubtotal} order {verifiedSubtotal === 1 ? 'item' : 'items'} across the
                verified fulfilment types for this seller. The current total is unknown.
              </p>
            ) : (
              <p>The current order total for this seller is unknown.</p>
            ))}
          <dl aria-label="Order item counts by fulfilment type">
            {check.groups.map(({ group, count, error: groupError }) => (
              <div key={group}>
                <dt>{fulfilmentLabels[group]}</dt>
                <dd>{count ?? 'Unknown'}</dd>
                {!error && (count === null || groupError) && (
                  <dd>
                    {groupError && <small>{groupError}</small>}
                    <button
                      type="button"
                      className="text-button"
                      disabled={locked || loading}
                      onClick={() => void refresh(group, check.id)}
                    >
                      {checking === group
                        ? 'Checking ' + fulfilmentLabels[group] + ' orders…'
                        : 'Retry ' +
                          fulfilmentLabels[group] +
                          (count === null ? ' orders' : ' checks')}
                    </button>
                  </dd>
                )}
              </div>
            ))}
          </dl>
        </div>
      )}
      <div className="billing-filters">
        <label className="field">
          <span>Order status</span>
          <select
            value={filter}
            onChange={(event) =>
              changeView({ filter: event.target.value as TrackedOrderView['filter'] })
            }
          >
            <option value="all">All</option>
            <option value="unresolved">Unresolved</option>
            <option value="billed">Billed</option>
          </select>
        </label>
        <label className="field">
          <span>Order dates (India)</span>
          <select
            value={custom ? 'custom' : 'default'}
            onChange={(event) => {
              setCustom(event.target.value === 'custom');
              if (event.target.value === 'default')
                changeView({ fromDay: undefined, toDay: undefined });
            }}
          >
            <option value="default">
              {search || filter === 'unresolved' ? 'All tracked dates' : 'Last 30 days'}
            </option>
            <option value="custom">Custom range</option>
          </select>
        </label>
        {custom && (
          <>
            <label className="field">
              <span>From date (India)</span>
              <input
                type="date"
                value={start}
                max={end || today}
                onChange={(event) => setStart(event.target.value)}
              />
            </label>
            <label className="field">
              <span>Through date (India)</span>
              <input
                type="date"
                value={end}
                min={start}
                max={today}
                onChange={(event) => setEnd(event.target.value)}
              />
            </label>
            <button
              className="button secondary"
              disabled={
                !start ||
                !end ||
                start > end ||
                end > today ||
                (view.fromDay === start && view.toDay === end)
              }
              onClick={() => changeView({ fromDay: start, toDay: end })}
            >
              Apply dates
            </button>
          </>
        )}
        <label className="field">
          <span>Search by bill or order number</span>
          <input
            type="search"
            value={query}
            onChange={(event) => changeView({ search: event.target.value })}
            placeholder="Bill number, order ID or order item ID"
          />
        </label>
        {query && (
          <button className="text-button" onClick={() => changeView({ search: '' })}>
            Clear search
          </button>
        )}
      </div>
      {(refreshing || checking === 'automatic') && (
        <p role="status">Checking Flipkart orders and Tally bills…</p>
      )}
      {reviewedOrder && <p role="status">Review saved for order item {reviewedOrder}.</p>}
      {viewer && saved && !saved.hasSnapshot && <p>No saved tracked orders yet.</p>}
      {loading && <p role="status">Loading saved orders…</p>}
      {error && <p role="alert">{error.message}</p>}
      {error && !check && <p>Current fulfilment counts are unknown.</p>}
      {saved?.hasSnapshot &&
        visibleOrders &&
        (visibleOrders.length ? (
          <>
            <p>
              Showing{' '}
              {saved.total > saved.pageSize &&
                `${(saved.page - 1) * saved.pageSize + 1}–${(saved.page - 1) * saved.pageSize + visibleOrders.length} of `}
              {saved.total} tracked order {saved.total === 1 ? 'item' : 'items'}
              {(check?.complete === false || savedCount > 0) && (
                <>
                  {' '}
                  on this page · {visibleOrders.length - savedCount} observed in this check ·{' '}
                  {savedCount} saved from earlier checks
                </>
              )}
            </p>
            <div className="table-scroll">
              <table className="billing-table tracked-orders-table" aria-label="Tracked orders">
                <thead>
                  <tr>
                    <th>Order item</th>
                    <th>Marketplace status</th>
                    <th>Billing status</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleOrders.map((order) => (
                    <TrackedOrderRow
                      key={JSON.stringify([viewKey, scope.revision, order.orderItemId])}
                      order={order}
                      match={matches.get(order.orderItemId)}
                      scope={scope}
                      locked={locked || loading || !!error}
                      onReviewSaved={() => {
                        setReviewedOrder(order.orderItemId);
                        void refresh();
                      }}
                    />
                  ))}
                </tbody>
              </table>
            </div>
            {totalPages !== undefined && totalPages > 1 && (
              <nav className="billing-filters" aria-label="Tracked order pages">
                <button
                  className="button secondary"
                  disabled={loading || saved.page <= 1}
                  onClick={() => changeView({ page: saved.page - 1 })}
                >
                  Previous page
                </button>
                <span>
                  Page {saved.page} of {totalPages}
                </span>
                <button
                  className="button secondary"
                  disabled={loading || saved.page >= totalPages}
                  onClick={() => changeView({ page: saved.page + 1 })}
                >
                  Next page
                </button>
              </nav>
            )}
          </>
        ) : (
          <p role="status">
            {error && !search
              ? 'No saved order items in this view.'
              : emptyResultMessage(
                  filter,
                  search,
                  filter === 'all' && !search ? !!missingCounts : check?.complete === false,
                )}
          </p>
        ))}
      {!viewer &&
        search &&
        !loading &&
        !checking &&
        !error &&
        saved?.hasSnapshot &&
        !saved.total && (
          <ExactOrderLookup
            key={JSON.stringify([query.trim(), scope.revision, check?.id])}
            companyId={scope.companyId}
            accountId={scope.accountId}
            orderId={query.trim()}
          />
        )}
    </section>
  );
}

function TrackedOrderRow({
  order,
  match,
  scope,
  locked,
  onReviewSaved,
}: {
  order: TrackedBillOrder;
  match: BilledOrderItem | undefined;
  scope: TrackedBillScope;
  locked: boolean;
  onReviewSaved: () => void;
}) {
  return (
    <tr>
      <td>
        <strong>{order.orderItemId}</strong>
        <small>Order ID {order.orderId}</small>
        <small>
          {order.sku} · {formatIndiaDay(order.orderDate)}
        </small>
        {order.fulfilment && <small>{fulfilmentLabels[order.fulfilment]}</small>}
      </td>
      <td data-label="Marketplace status">
        <BillingOrderStatus order={order} />
        {order.savedOnly && <small>Saved order item · unseen in this check</small>}
      </td>
      <td data-label="Billing status">
        <strong>
          {match
            ? 'Billed'
            : (order.status === 'reserved' || order.status === 'unmatched') &&
                order.billedQuantity &&
                order.billedQuantity < (order.quantity ?? 0)
              ? 'Partially billed'
              : statusLabel[order.status]}
        </strong>
        <BillingShipments
          order={order}
          disabled={locked}
          onRelease={(shipment) => scope.onRelease(order, shipment)}
        />
        {match && (
          <>
            <small>
              Bill <span>{match.bill.number}</span> · <span>{formatIndiaDay(match.bill.date)}</span>
            </small>
            <small>{match.method === 'seller-confirmed' ? 'Seller-confirmed' : 'Automatic'}</small>
          </>
        )}
        <small>{order.reason}</small>
        {order.reserved && (
          <small>
            {order.reserved.quantity} {order.reserved.unit} reserved
          </small>
        )}
        {!match && order.manualBillId && (
          <small>
            {order.manualBillNumber
              ? 'Previously linked bill ' + order.manualBillNumber
              : 'Previously linked Tally voucher ' + order.manualBillId}
          </small>
        )}
      </td>
      <td data-label="Action">
        {order.canReviewConflict && (
          <ReviewOrderConflict
            companyId={scope.companyId}
            accountId={scope.accountId}
            orderItemId={order.orderItemId}
            disabled={locked}
            onSaved={onReviewSaved}
          />
        )}
        {order.returnReceipt && scope.onReceive && (
          <button
            className="text-button"
            disabled={locked}
            onClick={() => scope.onReceive?.(order)}
          >
            Received back and sellable
          </button>
        )}
        {order.status === 'unmapped' && scope.renderMapping?.(order, locked)}
        {order.manualBillId && order.linkToken ? (
          <button className="text-button" disabled={locked} onClick={() => scope.onRelease(order)}>
            Release manual match
          </button>
        ) : (
          order.canFindBill && (
            <button
              className="text-button"
              disabled={locked}
              onClick={(event) => scope.onFind(order, event.currentTarget)}
            >
              Find Tally bill
            </button>
          )
        )}
      </td>
    </tr>
  );
}
