import { useViewer } from '../viewer.js';
import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react';
import { orderStage } from '../../shared/order-stage.js';
import { orderStages, type OrderStage } from '../../shared/billing-contracts.js';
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
  OpenReturnsLookup,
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
  if (filter === 'actionable')
    return partial
      ? 'No seller action found in the completed checks.'
      : 'No orders need your action.';
  if (filter === 'waiting') return 'No orders are waiting in this view.';
  if (filter === 'billed' && partial)
    return 'No bills verified in this view. Some checks are incomplete.';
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
  const { filter, stage = 'all', search: query } = view;
  const search = query.trim();
  const check = saved?.check;
  const lastCompleteAt = error?.rejected
    ? undefined
    : (check?.lastCompleteAt ?? scope.lastCompleteAt);
  const missingCounts = check?.groups.some((group) => group.count === null);
  const searchIncomplete = missingCounts || check?.replacementCheckIncomplete;
  const hasGroupIssue = searchIncomplete || check?.groups.some((group) => group.error);
  const verifiedSubtotal = check?.observedOrderCount;
  const waitingForBills = !error && !!check?.billingIssue && filter === 'actionable' && !search;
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
            className="button primary"
            disabled={!refreshing && (locked || (!saved && loading))}
            aria-disabled={refreshing || undefined}
            onClick={() => void refresh('manual')}
          >
            <Icon name="refresh" className={refreshing ? 'spin' : ''} />
            {refreshing ? 'Refreshing tracked orders…' : 'Refresh tracked orders'}
          </button>
          <span className="source-check-times">
            <CheckTime
              source="Flipkart orders"
              action="Last full search"
              at={check?.lastOrdersAt}
              format={indiaTimestamp}
              emptyLabel="Search time unavailable."
              failed={!!error || searchIncomplete}
              failureLabel="Latest search incomplete"
            />
            <CheckTime
              source="Tally bill matching"
              action="Last complete check"
              at={lastCompleteAt}
              format={indiaTimestamp}
              failed={!!error || check?.complete === false}
              failureLabel="Latest comparison incomplete"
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
      {!viewer && (
        <OpenReturnsLookup
          key={JSON.stringify([viewKey, scope.revision])}
          companyId={scope.companyId}
          accountId={scope.accountId}
        />
      )}
      {check && (
        <div className="fulfilment-check">
          <p
            role="status"
            className={
              !error && !check.complete && !searchIncomplete
                ? 'check-pair'
                : 'check-indicator ' + (!error && check.complete ? 'is-ok' : 'is-warning')
            }
          >
            <strong>
              {error ? (
                'Saved check · Current counts unknown'
              ) : check.complete ? (
                'Fulfilment check · Complete'
              ) : searchIncomplete ? (
                'Fulfilment check · Incomplete'
              ) : (
                <>
                  <span className="check-indicator is-ok">Flipkart search complete</span>
                  <span className="check-indicator is-warning">Bill checks incomplete</span>
                </>
              )}
            </strong>
          </p>
          {check.replacementCheckIncomplete && (
            <p role="alert">
              Flipkart could not verify all outstanding orders, returns and replacements. Counts may
              be low and available stock may be too high. Check Seller Hub and refresh orders.
            </p>
          )}
          {check.billingIssue && check.billingIssue !== error?.message && (
            <p role="alert">
              Some Tally bills were unavailable at the last check.{' '}
              {hasGroupIssue || error
                ? 'Flipkart checks were also incomplete. Look in Waiting for orders that need another check.'
                : 'Unchanged, fully matched orders stay in Billed. Check Waiting for new orders.'}{' '}
              Stockbridge retries automatically. There’s no need to match those bills again.
            </p>
          )}
          {!error && !searchIncomplete && check.billingIssue && verifiedSubtotal !== undefined && (
            <p>
              Flipkart returned {verifiedSubtotal} order {verifiedSubtotal === 1 ? 'item' : 'items'}{' '}
              for this seller across all tracked dates.
            </p>
          )}
          {!error &&
            missingCounts &&
            (verifiedSubtotal !== undefined && check.groups.some(({ count }) => count !== null) ? (
              <p>
                {verifiedSubtotal} order {verifiedSubtotal === 1 ? 'item' : 'items'} across the
                verified fulfilment types for this seller. The current total is unknown.
              </p>
            ) : (
              <p>The current order total for this seller is unknown.</p>
            ))}
          <details open={!!hasGroupIssue && !error}>
            <summary>
              Fulfilment details · {formatIndiaDay(check.from)} through {indiaTimestamp(check.to)}
            </summary>
            <dl aria-label="Order item counts by fulfilment type">
              {check.groups.map(({ group, count, error: groupError }) => (
                <div key={group}>
                  <dt>{fulfilmentLabels[group]}</dt>
                  <dd>{count ?? 'Unknown'}</dd>
                  {!error && (count === null || groupError) && (
                    <dd>
                      {groupError && groupError !== check.billingIssue && (
                        <small>{groupError}</small>
                      )}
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
          </details>
        </div>
      )}
      <div className="order-stages" role="group" aria-label="Fulfilment stage">
        {(Object.keys(orderStages) as OrderStage[]).map((key) => {
          const count = saved?.stageCounts?.[key];
          if (key === 'unknown' && !count && stage !== key) return null;
          return (
            <button
              key={key}
              type="button"
              aria-pressed={stage === key}
              onClick={() => changeView({ stage: key })}
            >
              {orderStages[key]} <strong>{count ?? '–'}</strong>
            </button>
          );
        })}
      </div>
      <p className="order-stage-note">
        Counts show order items. The default view includes older active shipments.
        {!!saved?.savedOnlyCount && <span> {saved.savedOnlyCount} from earlier checks.</span>}
        {(error || searchIncomplete) && (
          <span> Saved counts only. Some orders may be missing.</span>
        )}
      </p>
      <div className="billing-filters">
        <label className="field">
          <span>Billing status</span>
          <select
            value={filter}
            onChange={(event) =>
              changeView({ filter: event.target.value as TrackedOrderView['filter'] })
            }
          >
            <option value="all">All</option>
            <option value="actionable">Needs action</option>
            <option value="waiting">Waiting</option>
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
              {search || (filter !== 'all' && filter !== 'billed')
                ? 'All tracked dates'
                : 'Active + last 30 days'}
            </option>
            <option value="custom">Custom range</option>
          </select>
        </label>
        {custom && (
          <div className="order-date-range">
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
          </div>
        )}
        <div className="billing-search">
          <label className="field">
            <span>Search by bill or order number</span>
            <input
              type="search"
              value={query}
              onChange={(event) =>
                changeView({
                  search: event.target.value,
                  ...(filter === 'actionable' &&
                    !search &&
                    event.target.value.trim() && { filter: 'all' }),
                })
              }
              placeholder="Bill, invoice, order, order item or shipment"
            />
          </label>
          {query && (
            <button className="text-button" onClick={() => changeView({ search: '' })}>
              Clear search
            </button>
          )}
        </div>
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
                  · {visibleOrders.length - savedCount} observed on this page · {savedCount} saved
                  from earlier checks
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
                      search={search}
                      billingIssue={check?.billingIssue}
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
          <div role="status" className="order-empty">
            <strong>
              {waitingForBills
                ? 'No actions are available in this view while bill checks are incomplete.'
                : error && !search
                  ? 'No saved order items in this view.'
                  : emptyResultMessage(
                      filter,
                      search,
                      filter === 'all' && !search ? !!searchIncomplete : check?.complete === false,
                    )}
            </strong>
            {!waitingForBills &&
              !error &&
              check &&
              !check.complete &&
              !searchIncomplete &&
              filter === 'actionable' &&
              !search && (
                <p>
                  Some bills could not be checked. More orders may need attention after the next
                  successful check.
                </p>
              )}
            {filter === 'actionable' && !search && (
              <div>
                <button
                  className="button secondary"
                  onClick={() => changeView({ filter: 'waiting' })}
                >
                  View waiting orders
                </button>
                <button className="text-button" onClick={() => changeView({ filter: 'all' })}>
                  View all orders
                </button>
              </div>
            )}
          </div>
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

function waitingForFlipkart(order: TrackedBillOrder) {
  return (
    order.status === 'review' &&
    !order.canReviewConflict &&
    !order.returnReceipt &&
    !order.mapping &&
    !order.canFindBill &&
    !order.manualBillId &&
    !order.unverifiedShipmentLinks?.length &&
    (order.waitingForMarketplace ||
      (order.reserved &&
        (order.marketplaceHold ||
          order.marketplaceStatus === 'RETURN_REQUESTED' ||
          (order.replacement && order.marketplaceStatus === 'CANCELLED'))))
  );
}

function trackedBillingLabel(
  order: TrackedBillOrder,
  match: BilledOrderItem | undefined,
  waiting: boolean,
) {
  if (match) return 'Billed';
  if (order.verifiedCancellation) return 'Cancelled before dispatch';
  if (order.previouslyMatched) return 'Previously matched';
  if (
    (order.status === 'reserved' || order.status === 'unmatched') &&
    (order.billedQuantity ?? 0) > 0 &&
    (order.billedQuantity ?? 0) < (order.quantity ?? 0)
  )
    return 'Partially billed';
  if (waiting && !order.canReviewConflict && order.status !== 'unmapped')
    return 'Waiting for bill check';
  if (waitingForFlipkart(order)) return 'Waiting for Flipkart';
  return statusLabel[order.status];
}

function TrackedOrderRow({
  order,
  search,
  billingIssue,
  match,
  scope,
  locked,
  onReviewSaved,
}: {
  order: TrackedBillOrder;
  search: string;
  billingIssue?: string;
  match: BilledOrderItem | undefined;
  scope: TrackedBillScope;
  locked: boolean;
  onReviewSaved: () => void;
}) {
  const stage = orderStage(order);
  const waiting =
    !match && !!(order.billCheckIncomplete || (billingIssue && order.reason === billingIssue));
  return (
    <tr>
      <td>
        <strong>{order.orderItemId}</strong>
        <small>Order ID {order.orderId}</small>
        {order.replacement && <small>Replacement</small>}
        {order.earlierShipment && <small>Ordered before tracking started</small>}
        <small>
          {order.sku} · {formatIndiaDay(order.orderDate)}
        </small>
        {order.fulfilment && <small>{fulfilmentLabels[order.fulfilment]}</small>}
        {search && order.invoiceNumber?.toLowerCase().includes(search.toLowerCase()) && (
          <small>Flipkart invoice {order.invoiceNumber}</small>
        )}
        {search && order.shipmentId?.toLowerCase().includes(search.toLowerCase()) && (
          <small>Shipment {order.shipmentId}</small>
        )}
      </td>
      <td data-label="Marketplace status">
        {stage !== 'unknown' && stage !== 'completed' && stage !== 'hold' && (
          <small>{orderStages[stage]}</small>
        )}
        <BillingOrderStatus order={order} compact={!order.savedOnly} />
        {order.savedOnly && <small>Saved order item · unseen in this check</small>}
      </td>
      <td data-label="Billing status">
        <strong>{trackedBillingLabel(order, match, waiting)}</strong>
        {order.earlierShipment &&
          !match &&
          !order.previouslyMatched &&
          !order.verifiedCancellation &&
          order.status !== 'received' &&
          order.status !== 'accounted' && (
            <small>Check Tally for any bill dated before tracking started.</small>
          )}
        {order.verifiedCancellation && waiting && <small>Waiting for bill check</small>}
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
        {!match &&
          !order.previouslyMatched &&
          order.reason !== billingIssue &&
          (!waitingForFlipkart(order) || waiting) && <small>{order.reason}</small>}
        {order.previousBills?.map((bill, index) => (
          <Fragment key={index}>
            <small>
              {order.previouslyMatched ? 'Bill' : 'Previous bill'} {bill.number} ·{' '}
              {formatIndiaDay(bill.date)}
              {bill.shipmentId && ' · Shipment ' + bill.shipmentId}
            </small>
            <small>
              {bill.method === 'seller-confirmed' ? 'Seller-confirmed' : 'Automatic'}
              {bill.verifiedAt && ' · Last verified ' + indiaTimestamp(bill.verifiedAt)}
            </small>
          </Fragment>
        ))}
        {order.reserved && (
          <small>
            {order.reserved.quantity} {order.reserved.unit} reserved
          </small>
        )}
        {!match &&
          order.manualBillId &&
          !order.previousBills?.some(
            (bill) =>
              !bill.shipmentId &&
              (!order.manualBillNumber || bill.number === order.manualBillNumber),
          ) && (
            <small>
              {order.manualBillNumber
                ? 'Previously linked bill ' + order.manualBillNumber
                : 'Previously linked bill · Number unavailable'}
            </small>
          )}
      </td>
      <td data-label="Action">
        {!match &&
          !waiting &&
          !order.previouslyMatched &&
          !order.verifiedCancellation &&
          waitingForFlipkart(order) && (
            <small>Stockbridge checks again automatically. No action needed here.</small>
          )}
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
        {order.status === 'unmapped' &&
          !order.verifiedCancellation &&
          scope.renderMapping?.(order, locked)}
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
