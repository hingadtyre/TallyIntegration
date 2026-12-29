import { useEffect, useId, useState, type FormEvent } from 'react';
import { availableForMarketplaces, calculateStock } from '../../domain/stock-policy.js';
import type {
  VerifiedItemReservations,
  ReservationBlocker,
  Listing,
  SellerAccount,
  StockItem,
} from '../../shared/contracts.js';
import { ReservationDetails } from './InventoryReservations.js';
import { requestJson, type ActionResult } from '../api.js';
import { formatDateTime, formatQuantity } from '../format.js';
import { displayedAvailability } from '../selectors.js';

interface OrderCheck {
  savedInputs?: boolean;
  oldestSavedAt?: string;
  itemVersion: number;
  physical: number;
  reservedUnits: number;
}

export function KeepBackEditor({
  shop,
  item,
  reservations,
  blockers,
  reservationStatus,
  accounts,
  busy,
  syncOn,
  allListings,
  demo,
  onDirty,
  onSave,
}: {
  shop?: { row?: import('../../shared/odoo.js').ShopRow };
  item: StockItem;
  reservations?: VerifiedItemReservations;
  blockers?: ReservationBlocker[];
  reservationStatus?: string | { failure: string };
  accounts: Map<string, SellerAccount>;
  busy: boolean;
  syncOn: boolean;
  allListings: Listing[];
  demo: boolean;
  onDirty: (id: string, dirty: boolean) => void;
  onSave: (quantity: number, version: number) => Promise<ActionResult<unknown>>;
}) {
  const failed = typeof reservationStatus === 'object';
  const statusText = failed ? reservationStatus.failure : reservationStatus;
  const id = useId();
  const [draft, setDraft] = useState<{ text: string; version: number } | null>(null);
  const [preview, setPreview] = useState<{
    key: string;
    result: OrderCheck | 'unavailable';
  } | null>(null);
  const [error, setError] = useState('');
  const editing = draft !== null;
  const saved = item.keepBackUnits ?? 0;
  const needsUnitReview = item.keepBackPreviousUnit !== undefined;
  const value = draft?.text ?? (needsUnitReview ? '' : String(saved));
  const amount = Number(value);
  const valid =
    value.trim() !== '' &&
    Number.isFinite(amount) &&
    amount >= 0 &&
    amount <= Number.MAX_SAFE_INTEGER;
  const changed = draft !== null && draft.version !== item.version;
  // Polls replace snapshot objects, but an order or an outage can change the balance without
  // changing the stock item's version. Compare evidence by value and keep the draft independent.
  const previewKey =
    editing && !shop
      ? JSON.stringify([
          item.companyId,
          item.id,
          item.version,
          item.observedAt,
          reservations,
          reservationStatus,
        ])
      : null;
  const check = preview?.key === previewKey ? preview.result : null;
  const verified =
    editing && typeof check === 'object' && check?.itemVersion === item.version ? check : null;
  const physical = verified?.physical ?? item.physical;
  const unit = item.unit || 'units';
  const displayAmount = editing
    ? valid && physical !== null
      ? availableForMarketplaces(physical, 0, amount)
      : null
    : displayedAvailability(item, reservations, !!blockers?.length);
  const available =
    valid && verified
      ? availableForMarketplaces(verified.physical, verified.reservedUnits, amount)
      : null;
  const inputsChanged =
    reservations &&
    (needsUnitReview ||
      reservations.itemVersion !== item.version ||
      reservations.physical !== item.physical ||
      reservations.unit !== item.unit ||
      reservations.keepBackUnits !== saved);

  useEffect(() => {
    if (!editing) return;
    const editId = `keep-back:${item.id}`;
    onDirty(editId, true);
    return () => onDirty(editId, false);
  }, [editing, item.id, onDirty]);

  useEffect(() => {
    if (!previewKey) return;
    const controller = new AbortController();
    requestJson<OrderCheck>(
      '/items/keep-back/preview',
      { companyId: item.companyId, itemId: item.id },
      controller.signal,
    )
      .then((result) => {
        if (!controller.signal.aborted) setPreview({ key: previewKey, result });
      })
      .catch(() => {
        if (!controller.signal.aborted) setPreview({ key: previewKey, result: 'unavailable' });
      });
    return () => {
      controller.abort();
      setPreview(null);
    };
  }, [previewKey, item.companyId, item.id]);

  function reset() {
    setDraft(null);
    setError('');
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || busy || !valid || changed) return;
    const result = await onSave(amount, draft.version);
    if (result.ok) reset();
    else setError(result.error);
  }
  const mappedListings = editing ? allListings.filter((listing) => listing.itemId === item.id) : [];
  let tyreExample;
  if (!shop && available !== null && available <= Number.MAX_SAFE_INTEGER) {
    for (const listing of mappedListings) {
      const size = listing.packSize;
      if (!listing.verified || size === null || !Number.isSafeInteger(size) || size < 1) continue;
      const { completePacks, advertised } = calculateStock({
        physical: available,
        packSize: size,
        tyreFloor: listing.tyreFloor ?? demo,
        tyreAdvertise100: listing.tyreAdvertise100,
        policy: { mode: 'auto', remaining: null },
      });
      if (advertised !== completePacks) {
        tyreExample = { sku: listing.sku, size, completePacks, advertised };
        break;
      }
    }
  }
  return (
    <form className="keep-back-editor" onSubmit={save}>
      <div className="keep-back-field">
        <label className="stock-field-label" htmlFor={id}>
          Keep back from marketplaces
        </label>
        <div className="keep-back-input">
          <input
            id={id}
            type="number"
            min="0"
            max={Number.MAX_SAFE_INTEGER}
            step="any"
            inputMode="decimal"
            value={value}
            aria-label={`Keep back from marketplaces for ${item.name}`}
            aria-describedby={`${id}-balance`}
            aria-invalid={editing && !valid}
            data-unsaved={editing || undefined}
            disabled={busy}
            onChange={(event) => {
              const text = event.currentTarget.value;
              if (text === (needsUnitReview ? '' : String(saved))) reset();
              else {
                setDraft({ text, version: draft?.version ?? item.version });
                setError('');
              }
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') reset();
            }}
          />
          <span>{unit}</span>
        </div>
      </div>
      <div
        className="keep-back-balance"
        id={`${id}-balance`}
        aria-live={editing ? 'polite' : 'off'}
      >
        {needsUnitReview && (
          <p className="text-amber">
            {item.keepBackPreviousUnit
              ? `You previously kept back ${formatQuantity(saved)} ${item.keepBackPreviousUnit}.`
              : `Your saved quantity is ${formatQuantity(saved)}. Its original unit is unknown.`}{' '}
            Enter the quantity to keep back in {unit}.
          </p>
        )}
        {!editing && shop ? (
          <>
            <div className="available-amount">
              <span className="stock-field-label">Available</span>
              <strong>{shop.row?.balance ?? '—'}</strong>
            </div>
            <div className="reservation-info">
              <small>
                {shop.row
                  ? shop.row.balance !== undefined
                    ? shop.row.web + ' web · ' + (shop.row.flipkart ?? '—') + ' Flipkart reserved'
                    : shop.row.reason
                  : 'Unmapped'}
              </small>
            </div>
          </>
        ) : !editing && reservations ? (
          <>
            <div className="available-amount">
              <span
                className={
                  !reservations.sources && !inputsChanged && !reservationStatus
                    ? 'stock-field-label'
                    : undefined
                }
              >
                {reservations.sources && !inputsChanged && !failed
                  ? 'Available using saved inputs'
                  : inputsChanged || reservationStatus
                    ? 'Available at last check'
                    : 'Available for marketplaces'}
              </span>
              {failed && <span className="text-amber">Current availability unverified</span>}
              <strong>
                {formatQuantity(displayAmount)} {reservations.unit || 'units'}
              </strong>
            </div>
            <div className="reservation-info">
              <ReservationDetails balance={reservations} blockers={blockers} accounts={accounts} />
              {reservations.sources && reservations.calculatedAt ? (
                <small>Calculated {formatDateTime(reservations.calculatedAt)}</small>
              ) : (
                <small>Orders checked through {formatDateTime(reservations.checkedAt)}</small>
              )}
              {inputsChanged && <small>Stock item or keep-back changed since this check.</small>}
              {statusText && <small>{statusText}</small>}
            </div>
          </>
        ) : !editing && blockers?.length ? (
          <>
            <div className="available-amount">Available stock unverified</div>
            <div className="reservation-info">
              <ReservationDetails blockers={blockers} accounts={accounts} />
              {statusText && <small>{statusText}</small>}
            </div>
          </>
        ) : !editing && needsUnitReview ? null : (
          <>
            <div className="available-amount">
              <span>After keep-back</span>
              {failed && <span className="text-amber">Current availability unverified</span>}
              <strong>
                {displayAmount === null ? '-' : `${formatQuantity(displayAmount)} ${unit}`}
              </strong>
            </div>
            {!editing && (
              <div className="reservation-info">
                <small>{statusText || 'Reservation check needed'}</small>
              </div>
            )}
          </>
        )}
      </div>
      {editing && (
        <div className="keep-back-edit-details">
          {shop ? (
            <p>
              {shop.row?.balance !== undefined &&
              shop.row.flipkart !== null &&
              valid &&
              item.physical !== null
                ? 'Available after edit · ' +
                  formatQuantity(
                    availableForMarketplaces(
                      item.physical,
                      shop.row.web + (shop.row.flipkart ?? 0),
                      amount,
                    ),
                  ) +
                  ' ' +
                  unit
                : 'Refresh inventory to verify available units.'}
            </p>
          ) : verified ? (
            <div aria-live="polite">
              <p>
                <strong>
                  {verified.savedInputs
                    ? 'Available using saved inputs'
                    : 'Available for marketplaces'}
                </strong>
                {' · '}
                <strong>{available === null ? '—' : `${formatQuantity(available)} ${unit}`}</strong>
              </p>
              <p>
                {formatQuantity(verified.physical)} in Tally −{' '}
                {valid ? formatQuantity(amount) : '…'} kept back −{' '}
                {formatQuantity(verified.reservedUnits)} reserved for orders.
              </p>
              {verified.oldestSavedAt && (
                <p>Oldest saved input · {formatDateTime(verified.oldestSavedAt)}</p>
              )}
            </div>
          ) : (
            <p>
              {check === null
                ? 'Checking unbilled orders…'
                : 'Order reservations need a fresh check before marketplace stock can be confirmed.'}
            </p>
          )}
          {tyreExample && (
            <p>
              Set of {tyreExample.size} can supply {tyreExample.completePacks} complete{' '}
              {tyreExample.completePacks === 1 ? 'set' : 'sets'}. {tyreExample.sku} would advertise{' '}
              {tyreExample.advertised} before any sales allowance.
            </p>
          )}
          {!shop &&
            syncOn &&
            mappedListings.some((listing) => !listing.paused) &&
            (!verified || verified.savedInputs) && (
              <p className="text-amber">
                Saving can change stock on the next sync using saved inputs. Keeping back fewer
                units can increase advertised stock.
              </p>
            )}
          <p>
            {shop
              ? 'Keep back applies to this Tally item across all marketplaces and pack sizes.'
              : !mappedListings.length
                ? 'This value will apply when you map a marketplace listing to this item.'
                : !syncOn
                  ? 'Stockbridge rechecks calculated drafts after you save. Company sync is off, so review any changes you want to publish.'
                  : mappedListings.every((listing) => listing.paused)
                    ? 'Stockbridge rechecks calculated drafts after you save. All mapped listings are paused, so automatic updates wait until you resume sync.'
                    : 'Eligible listings use this value on the next sync.'}
          </p>
          {(!valid || changed || error) && (
            <p className="text-danger" role="alert">
              {changed
                ? 'This item changed. Cancel to see its latest stock and re-enter the amount.'
                : !valid
                  ? amount > Number.MAX_SAFE_INTEGER
                    ? 'This quantity is too large. Enter a smaller number.'
                    : 'Enter a quantity of 0 or more.'
                  : error}
            </p>
          )}
          <div className="keep-back-actions">
            <button className="button primary" type="submit" disabled={busy || !valid || changed}>
              Save
            </button>
            <button className="text-button" type="button" disabled={busy} onClick={reset}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </form>
  );
}
