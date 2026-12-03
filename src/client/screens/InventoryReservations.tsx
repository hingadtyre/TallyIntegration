import { MarketplaceSeller } from '../MarketplaceSeller.js';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Company, VerifiedItemReservations, SellerAccount } from '../../shared/contracts.js';
import { errorMessage, requestJson } from '../api.js';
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

export function ReservationDetails({
  balance,
  accounts,
}: {
  balance: VerifiedItemReservations;
  accounts: Map<string, SellerAccount>;
}) {
  const unit = balance.unit || 'units';
  const sellerUnits = new Map(balance.bySeller.map((row) => [row.accountId, row.units]));
  const sellers = balance.sources?.sellers ?? balance.bySeller;
  const id = useId();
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
          current === 'preview' && document.activeElement !== trigger.current ? 'closed' : current,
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
      box.style.left =
        Math.max(
          8,
          Math.min(anchor.left, document.documentElement.clientWidth - box.offsetWidth - 8),
        ) + 'px';
      box.style.top =
        (anchor.bottom + box.offsetHeight + 12 <= window.innerHeight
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
      if (event.key === 'Escape') setMode('closed');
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
  }, [open, balance]);
  return (
    <>
      <button
        type="button"
        className="text-button reserved-quantity"
        ref={trigger}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onFocus={preview}
        onBlur={leave}
        onPointerEnter={(event) => {
          if (event.pointerType !== 'touch') preview();
        }}
        onPointerLeave={leave}
        onClick={() => setMode((current) => (current === 'pinned' ? 'closed' : 'pinned'))}
      >
        {formatQuantity(balance.units)} reserved
      </button>
      {open &&
        createPortal(
          <div
            id={id}
            ref={popup}
            role="region"
            aria-label="Reserved for orders"
            className="reservation-popover"
            onPointerEnter={() => clearTimeout(timer.current)}
            onPointerLeave={leave}
          >
            <strong>
              {formatQuantity(balance.units)} {unit} reserved for orders
            </strong>
            <ul>
              {sellers.map((seller) => (
                <li key={seller.accountId}>
                  <div>
                    <MarketplaceSeller account={accounts.get(seller.accountId)} />
                    {'checkedAt' in seller && (
                      <>
                        <small>Orders checked through {formatDateTime(seller.checkedAt)}</small>
                        {seller.issue && <small>{seller.issue}</small>}
                      </>
                    )}
                  </div>
                  <b>{formatQuantity(sellerUnits.get(seller.accountId) ?? 0)}</b>
                </li>
              ))}
            </ul>
            <small>
              This check used {formatQuantity(balance.physical)} {unit} in Tally,{' '}
              {formatQuantity(balance.keepBackUnits)} kept back.
            </small>
            {balance.sources ? (
              <>
                <small>Tally stock observed {formatDateTime(balance.sources.tallyAt)}</small>
                {balance.sources.tallyIssue && <small>{balance.sources.tallyIssue}</small>}
              </>
            ) : (
              <small>Orders checked through {formatDateTime(balance.checkedAt)}</small>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}
