import { MarketplaceLogo, OdooLogo } from '../MarketplaceSeller.js';
import { marketplaceName } from '../../shared/marketplaces.js';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  Company,
  InventoryReservationCheck,
  ReservationBlocker,
  ReservedOrder,
  VerifiedItemReservations,
  SellerAccount,
} from '../../shared/contracts.js';
import { errorMessage, requestJson } from '../api.js';
import type { ShopSummary } from '../../shared/odoo.js';
import { CheckResult } from '../components.js';
import { formatDateTime, formatQuantity } from '../format.js';

type OpeningCheck = {
  token: string;
  pending: boolean;
  error?: string;
  attemptedAt?: string;
  startedAt: string;
};

export function useOpeningReservationCheck(
  company: Company | undefined,
  active: boolean,
  attemptedAt: string | undefined,
  observeSnapshot: () => Promise<void>,
) {
  const requested = useRef(new Map<string, string>());
  const [checks, setChecks] = useState<Record<string, OpeningCheck>>({});
  const companyId = company?.id;
  const scope = JSON.stringify([companyId, company?.stockTrackingFrom]);
  const token = company?.reservationCheckOnOpen;
  useEffect(() => {
    if (!active || !companyId || !token || requested.current.get(scope) === token) return;
    requested.current.set(scope, token);
    const attempt = { token, attemptedAt, startedAt: new Date().toISOString() };
    setChecks((current) => ({ ...current, [scope]: { ...attempt, pending: true } }));
    async function open() {
      let error: string | undefined;
      try {
        await requestJson('/inventory/reservations/open', { companyId });
      } catch (cause) {
        error = errorMessage(cause);
      }
      // A server restart can replace a request while the browser is still waiting.
      if (requested.current.get(scope) !== token) return;
      await observeSnapshot();
      if (requested.current.get(scope) === token)
        setChecks((current) => ({ ...current, [scope]: { ...attempt, pending: false, error } }));
    }
    void open();
  }, [active, attemptedAt, companyId, token, observeSnapshot, scope]);
  const check = !token || checks[scope]?.token === token ? checks[scope] : undefined;
  return {
    pending: check?.pending || (active && !!token && !check),
    error: check?.attemptedAt === attemptedAt ? check?.error : undefined,
    startedAt: check?.startedAt,
  };
}

export function ReservationCheckResult({
  check,
  flipkart = true,
  shops = [],
}: {
  check?: InventoryReservationCheck;
  flipkart?: boolean;
  shops?: ShopSummary[];
}) {
  const { summary, lastSuccessfulAt, latestWholeCheckFailed, attemptedAt, ordersCheckedThrough } =
    check ?? {};
  const cutoff = ordersCheckedThrough ?? lastSuccessfulAt;
  const showOrderTime = ordersCheckedThrough && ordersCheckedThrough !== lastSuccessfulAt;
  const checked = shops.filter((shop) => shop.ordersCheckedThrough).length;
  const hasResult = checked > 0 || (flipkart && !!cutoff);
  const failed =
    (flipkart && !!latestWholeCheckFailed) ||
    shops.some((shop) => !shop.ordersCheckedThrough && !!shop.problem);
  const partial =
    (flipkart && latestWholeCheckFailed && !!(summary?.verified || summary?.saved)) ||
    (checked > 0 && flipkart && (!cutoff || latestWholeCheckFailed)) ||
    (hasResult && checked < shops.length);
  return (
    <>
      <span className="check-receipt reservation-receipt">
        {flipkart && (
          <span>
            <CheckResult
              action="Flipkart orders checked through"
              at={cutoff}
              emptyLabel={
                latestWholeCheckFailed
                  ? 'Flipkart · No complete company check yet.'
                  : 'Flipkart · No successful check yet.'
              }
            />
          </span>
        )}
        {shops.map((shop) => {
          const name = shops.length > 1 ? 'Odoo · ' + shop.host : 'Odoo';
          return (
            <span key={shop.host}>
              <CheckResult
                action={name + ' orders checked through'}
                at={shop.ordersCheckedThrough ?? shop.lastOrdersAt}
                failed={!shop.ordersCheckedThrough && !!shop.lastOrdersAt}
                emptyLabel={
                  name +
                  (shop.problem ? ' · Order check unavailable.' : ' · Orders not checked yet.')
                }
              />
            </span>
          );
        })}
        {!flipkart && !shops.length && 'No marketplace order checks yet.'}
        {flipkart && (summary || showOrderTime) && (
          <small className="reservation-summary">
            {[
              showOrderTime &&
                lastSuccessfulAt &&
                `Last complete reservation check through ${formatDateTime(lastSuccessfulAt)}`,
              latestWholeCheckFailed &&
                attemptedAt &&
                ordersCheckedThrough !== attemptedAt &&
                `Attempted ${formatDateTime(attemptedAt)}`,
              summary?.verified && `${summary.verified} verified`,
              summary?.saved && `${summary.saved} using saved inputs`,
              summary?.mappedIssues &&
                `${summary.mappedIssues} mapped ${summary.mappedIssues === 1 ? 'item' : 'items'} with issues`,
              summary?.unmappedUnknown &&
                `${summary.unmappedUnknown} unmapped ${summary.unmappedUnknown === 1 ? 'item' : 'items'} with unknown stock`,
            ]
              .filter(Boolean)
              .join(' · ')}
          </small>
        )}
      </span>
      <span
        className={
          'check-indicator ' + (failed || partial ? 'is-warning' : hasResult ? 'is-ok' : '')
        }
      >
        {partial
          ? 'Partial check'
          : failed
            ? 'Latest check failed'
            : hasResult
              ? 'Checked'
              : 'Not checked'}
      </span>
    </>
  );
}

type SellerAccounts = Map<string, SellerAccount>;

function ReservationSeller({ account }: { account?: SellerAccount }) {
  if (!account) return <>Seller account unavailable</>;
  return (
    <span className="inventory-seller">
      <MarketplaceLogo marketplace={account.marketplace} />{' '}
      <span aria-hidden="true">{marketplaceName(account.marketplace)}</span> ·{' '}
      <span>{account.name}</span>
    </span>
  );
}

function ReservationBreakdown({
  balance,
  accounts,
}: {
  balance: VerifiedItemReservations;
  accounts: SellerAccounts;
}) {
  const { bySeller, sources, reservedOrders, website } = balance;
  const scanned = balance.orderScanComplete ? balance.calculatedAt : undefined;
  const shops =
    website?.shops ??
    (website
      ? [{ host: 'Odoo website', units: website.units, checkedAt: website.checkedAt, orders: [] }]
      : []);
  const sellerUnits = new Map(bySeller.map((row) => [row.accountId, row.units]));
  const orders = new Map<string, ReservedOrder[]>();
  for (const order of reservedOrders ?? []) {
    const rows = orders.get(order.accountId) ?? [];
    rows.push(order);
    orders.set(order.accountId, rows);
  }
  const unit = balance.unit || 'units';
  return (
    <>
      <strong>
        {formatQuantity(balance.units)} {unit} reserved for orders
      </strong>
      <ul>
        {shops.map((shop) => (
          <li key={shop.host}>
            <div className="reservation-line">
              <span className="inventory-seller">
                <OdooLogo compact /> {shop.host}
              </span>
              <b>{formatQuantity(shop.units)}</b>
            </div>
            {shop.orders?.map((row, index) => (
              <div key={index} className="reservation-line reservation-order">
                <span>Order ID {row.order}</span>
                <span>
                  {formatQuantity(row.units)} {unit}
                </span>
              </div>
            ))}
            {shop.checkedAt && (
              <small>Orders checked through {formatDateTime(shop.checkedAt)}</small>
            )}
          </li>
        ))}
        {(sources?.sellers ?? bySeller).map((seller) => {
          const units = sellerUnits.get(seller.accountId) ?? 0;
          const rows = orders.get(seller.accountId) ?? [];
          const remainder = units - rows.reduce((sum, row) => sum + row.units, 0);
          return (
            <li key={seller.accountId}>
              <div className="reservation-line">
                <ReservationSeller account={accounts.get(seller.accountId)} />
                <b>{formatQuantity(units)}</b>
              </div>
              {rows.map((row) => (
                <div key={row.orderId} className="reservation-line reservation-order">
                  <span>Order ID {row.orderId}</span>
                  <span>
                    {formatQuantity(row.units)} {unit}
                  </span>
                </div>
              ))}
              {reservedOrders && remainder > 0 && (
                <small>
                  {formatQuantity(remainder)} {unit} without a saved order ID
                </small>
              )}
              {'checkedAt' in seller && (
                <>
                  {scanned && <small>Orders checked through {formatDateTime(scanned)}</small>}
                  {scanned !== seller.checkedAt && (
                    <small>
                      {scanned ? 'Saved reservation check' : 'Orders checked through'}{' '}
                      {formatDateTime(seller.checkedAt)}
                    </small>
                  )}
                  {seller.issue && <small>{seller.issue}</small>}
                </>
              )}
            </li>
          );
        })}
      </ul>
      {!reservedOrders && balance.units > (balance.website?.units ?? 0) && (
        <small>Order IDs were not saved for this check.</small>
      )}
      <small>
        This check used {formatQuantity(balance.physical)} {unit} in Tally,{' '}
        {formatQuantity(balance.keepBackUnits)} kept back.
      </small>
      {sources ? (
        <>
          <small>Tally stock observed {formatDateTime(sources.tallyAt)}</small>
          {sources.tallyIssue && <small>{sources.tallyIssue}</small>}
        </>
      ) : (
        !website?.websiteOnly && (
          <small>Orders checked through {formatDateTime(balance.checkedAt)}</small>
        )
      )}
    </>
  );
}

export function ReservationDetails({
  historical,
  balance,
  blockers,
  accounts,
}: {
  historical?: boolean;
  balance?: VerifiedItemReservations;
  blockers?: ReservationBlocker[];
  accounts: SellerAccounts;
}) {
  const id = useId();
  const lastVerified = historical || !!blockers?.length;
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [mode, setMode] = useState<'closed' | 'preview' | 'pinned'>('closed');
  const open = mode !== 'closed';
  const preview = () => {
    clearTimeout(timer.current);
    setMode((current) => (current === 'closed' ? 'preview' : current));
  };
  const leave = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(
      () =>
        setMode((current) =>
          current === 'preview' &&
          document.activeElement !== trigger.current &&
          !popup.current?.contains(document.activeElement)
            ? 'closed'
            : current,
        ),
      150,
    );
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  useLayoutEffect(() => {
    if (!open) return;
    function place() {
      const box = popup.current;
      const anchor = trigger.current?.getBoundingClientRect();
      if (!box || !anchor) return;
      const above = anchor.top - 12;
      const below = window.innerHeight - anchor.bottom - 12;
      box.style.setProperty('--reservation-room', Math.max(above, below, 48) + 'px');
      box.style.left =
        Math.max(
          8,
          Math.min(anchor.left, document.documentElement.clientWidth - box.offsetWidth - 8),
        ) + 'px';
      box.style.top =
        (box.offsetHeight <= below
          ? anchor.bottom + 4
          : Math.max(8, anchor.top - box.offsetHeight - 4)) + 'px';
    }
    function outside(event: Event) {
      if (
        event.target instanceof window.Node &&
        !trigger.current?.contains(event.target) &&
        !popup.current?.contains(event.target)
      )
        setMode('closed');
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        if (document.activeElement === popup.current) trigger.current?.focus();
        setMode('closed');
      }
    }
    place();
    window.addEventListener('resize', place);
    document.addEventListener('scroll', place, true);
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('resize', place);
      document.removeEventListener('scroll', place, true);
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open, balance, blockers]);
  return (
    <>
      <button
        type="button"
        className="text-button reserved-quantity"
        ref={trigger}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-keyshortcuts="ArrowDown"
        onFocus={preview}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' && popup.current) {
            event.preventDefault();
            popup.current.focus();
          }
        }}
        onBlur={leave}
        onPointerEnter={(event) => {
          if (event.pointerType !== 'touch') preview();
        }}
        onPointerLeave={leave}
        onClick={() => setMode((current) => (current === 'pinned' ? 'closed' : 'pinned'))}
      >
        {balance
          ? `${formatQuantity(balance.units)} reserved${lastVerified ? ' (last verified)' : ''}`
          : 'Reserved unavailable'}
      </button>
      {open &&
        createPortal(
          <div
            id={id}
            ref={popup}
            role="region"
            tabIndex={0}
            aria-label="Reserved for orders"
            className="reservation-popover"
            onPointerEnter={() => clearTimeout(timer.current)}
            onPointerLeave={leave}
          >
            {!!blockers?.length && (
              <div className="reservation-blockers">
                <strong>Orders blocking the latest check</strong>
                <ul>
                  {blockers.map((row) => (
                    <li key={JSON.stringify([row.accountId, row.orderId, row.reason])}>
                      <ReservationSeller account={accounts.get(row.accountId)} />
                      <div>Order ID {row.orderId}</div>
                      <small>{row.reason}</small>
                    </li>
                  ))}
                </ul>
                {!balance && <small>No verified reservation balance yet.</small>}
              </div>
            )}
            {lastVerified && balance && <small>Last verified balance</small>}
            {balance && <ReservationBreakdown balance={balance} accounts={accounts} />}
          </div>,
          document.body,
        )}
    </>
  );
}
