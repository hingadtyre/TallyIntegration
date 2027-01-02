import { useId, useState, type FormEvent } from 'react';
import type { AdvertisingRules } from '../../domain/stock-policy.js';
import {
  billingOnlyMapping,
  type Listing,
  type MappingInput,
  type Snapshot,
  type StockItem,
} from '../../shared/contracts.js';
import type { ActionResult } from '../api.js';
import { Icon, Modal } from '../components.js';
import { formatDateTime, formatIndiaDay, formatUnits } from '../format.js';
import { MarketplaceSeller } from '../MarketplaceSeller.js';
import { SearchablePicker } from '../SearchablePicker.js';
import { MappingListingPicker } from './MappingListingPicker.js';

export type SaveMapping = (mapping: MappingInput) => Promise<ActionResult<Snapshot>>;

export function MappingPackFields({
  item,
  busy,
  children,
}: {
  item?: StockItem;
  busy: boolean;
  children: React.ReactNode;
}) {
  return (
    <fieldset className="pack-fields" disabled={busy}>
      <legend>Set of</legend>
      {item && (
        <p className="mapping-stock">
          Stock observed {formatDateTime(item.observedAt)} · {item.physical ?? '–'} {item.unit} ·{' '}
          {item.keepBackUnits} kept back
        </p>
      )}
      <p>How many {item?.unit || 'Tally units'} of this item does one sale consume?</p>
      {children}
    </fieldset>
  );
}

export function advertisingChoices(listing?: AdvertisingRules): Required<AdvertisingRules> {
  return {
    tyreFloor: listing?.tyreFloor === true,
    tyreAdvertise100: listing?.tyreAdvertise100 === true,
  };
}

export function AdvertisingOptions({
  marketplace,
  hasSalesAllowance,
  packSize,
  value,
  onChange,
}: {
  marketplace: 'Flipkart' | 'Odoo';
  hasSalesAllowance?: boolean;
  packSize: number | null;
  value: Required<AdvertisingRules>;
  onChange: (options: Required<AdvertisingRules>) => void;
}) {
  const exampleId = useId();
  const showExample =
    packSize !== null &&
    packSize > 0 &&
    Number.isSafeInteger(packSize) &&
    Number.isSafeInteger(packSize * 5);
  return (
    <>
      <label className="checkbox-label">
        <input
          type="checkbox"
          checked={value.tyreFloor}
          onChange={(event) => onChange({ ...value, tyreFloor: event.target.checked })}
        />
        <span>
          Apply the {marketplace} tyre minimum of 5 when at least one complete set is available.
          Zero complete sets means zero stock.
        </span>
      </label>
      <label className="checkbox-label">
        <input
          type="checkbox"
          checked={value.tyreAdvertise100}
          aria-describedby={showExample ? exampleId : undefined}
          onChange={(event) => onChange({ ...value, tyreAdvertise100: event.target.checked })}
        />
        <span>Advertise 100 on {marketplace} when at least 5 complete sets are available.</span>
      </label>
      {showExample && (
        <p className="mapping-stock" id={exampleId}>
          With Set of {packSize}, {packSize * 5} available tyres make 5 complete sets. This option
          advertises 100{hasSalesAllowance && ' before any sales allowance'}.
        </p>
      )}
    </>
  );
}

export function MappingConfirmation({
  checked,
  disabled,
  onChange,
  children,
}: {
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
  children: React.ReactNode;
}) {
  return (
    <label className="checkbox-label mapping-confirmation">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span>I confirm the item and Set of value{children}</span>
    </label>
  );
}

export function PackSizeInput({
  value,
  onChange,
}: {
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <label className="field">
      <span>Tally units per sale</span>
      <input
        type="number"
        min="1"
        step="1"
        required
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}
export function MappingModal({
  item,
  companyName,
  title = 'Map an existing listing',
  busy,
  onClose,
  children,
}: {
  item?: Pick<StockItem, 'name' | 'unit'>;
  companyName: string;
  title?: string;
  busy: boolean;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <Modal
      title={title}
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <p className="modal-intro">
        {companyName}
        {item && (
          <>
            {' '}
            · <strong>{item.name}</strong> · {item.unit || 'base units'}
          </>
        )}
      </p>
      {children}
    </Modal>
  );
}
export function EmptyMappingActions({ onClose }: { onClose: () => void }) {
  return (
    <div className="modal-actions">
      <button className="button secondary" onClick={onClose}>
        Cancel
      </button>
      <button className="button primary" disabled>
        Save mapping
      </button>
    </div>
  );
}
// Catalogue totals count each SKU once. A partially mapped SKU still offers
// its other pickups when mapping from a Tally item.
export function unmappedListings(rows: Listing[], accountId: string, wholeListingsOnly = false) {
  const seller = rows.filter((row) => row.accountId === accountId);
  const mapped = new Set(seller.filter((row) => row.itemId !== null).map((row) => row.sku));
  const pending = new Set(seller.filter((row) => row.skuMappingId).map((row) => row.sku));
  return seller.filter(
    (row) =>
      row.itemId === null &&
      (!wholeListingsOnly || !mapped.has(row.sku)) &&
      (!pending.has(row.sku) || !!row.marketplaceListingId),
  );
}

export function MappingDialog({
  item: fixedItem,
  companyId,
  state,
  accountId,
  editListingId,
  setupStock,
  busy,
  onClose,
  onSave,
}: {
  item?: StockItem;
  companyId?: string;
  state: Snapshot;
  accountId: string;
  editListingId?: string;
  setupStock?: boolean;
  busy: boolean;
  onClose: () => void;
  onSave: SaveMapping;
}) {
  const [selectedId, setSelectedId] = useState(editListingId ?? '');
  const readOnly = !!state.viewer || !!state.hostedReadOnly;
  const [itemId, selectItem] = useState('');
  const items =
    fixedItem || readOnly ? [] : state.items.filter((entry) => entry.companyId === companyId);
  const item = fixedItem ?? items.find((entry) => entry.id === itemId);
  const listings = editListingId
    ? state.listings.filter(
        (row) =>
          row.id === editListingId &&
          row.itemId === fixedItem?.id &&
          (!accountId || row.accountId === accountId),
      )
    : unmappedListings(state.listings, accountId, !fixedItem);
  const listing = listings.find((entry) => entry.id === selectedId);
  const company = state.companies.find((entry) => entry.id === (fixedItem?.companyId ?? companyId));
  const seller = state.accounts.find((account) => account.id === (listing?.accountId ?? accountId));
  const companyName = company?.name ?? fixedItem?.companyId ?? companyId ?? '';
  const title = !fixedItem
    ? 'Unmapped listings'
    : setupStock
      ? 'Set up stock sync'
      : editListingId
        ? 'Edit Set of'
        : 'Map an existing listing';

  return (
    <MappingModal title={title} item={item} companyName={companyName} busy={busy} onClose={onClose}>
      {editListingId ? (
        listing && (
          <p>
            <strong className="sku">{listing.sku}</strong> · {listing.title}
            <br />
            <MarketplaceSeller account={seller} /> - {listing.location || 'Pickup location pending'}
          </p>
        )
      ) : !accountId ? (
        <div className="empty-state compact-empty">
          <Icon name="marketplaces" />
          <h3>Choose a seller account</h3>
          <p>Select a seller account in Inventory to see its listings.</p>
        </div>
      ) : listings.length > 0 ? (
        <MappingListingPicker
          key={JSON.stringify([accountId, fixedItem?.id])}
          listings={listings}
          item={fixedItem}
          account={seller}
          selected={listing}
          onChoose={(id) => {
            setSelectedId(id);
            selectItem('');
          }}
          busy={busy}
        />
      ) : (
        <div className="empty-state compact-empty">
          <Icon name="connections" />
          <h3>No unmapped listings available</h3>
          <p>Refresh this seller account's listings in Marketplaces.</p>
        </div>
      )}
      {listing && !fixedItem && !readOnly && (
        <SearchablePicker
          label="Tally stock item"
          placeholder={`Search Tally items in ${companyName}`}
          options={items}
          selected={item}
          getId={(entry) => entry.id}
          getLabel={(entry) =>
            [entry.name, entry.unit, entry.externalId].filter(Boolean).join(' · ')
          }
          onSelect={selectItem}
          pageSize={20}
          disabled={busy}
          emptyMessage="No items match this search."
        />
      )}
      {readOnly ? (
        <div className="modal-actions">
          <button className="button secondary" onClick={onClose}>
            Close
          </button>
        </div>
      ) : listing && item ? (
        <PackForm
          key={JSON.stringify([
            listing.id,
            listing.version,
            item.id,
            item.unit,
            company?.automation,
            company?.stockTrackingFrom,
          ])}
          listing={listing}
          item={item}
          company={companyName}
          companySync={!!company?.automation}
          trackingFrom={company?.stockTrackingFrom}
          setupStock={setupStock}
          busy={busy}
          onClose={onClose}
          onSave={onSave}
        />
      ) : (
        <EmptyMappingActions onClose={onClose} />
      )}
    </MappingModal>
  );
}

export function PackForm({
  listing,
  item,
  company,
  companySync,
  trackingFrom,
  setupStock = false,
  busy,
  onSave,
  onClose,
  order,
}: {
  listing: Listing;
  item: StockItem;
  company: string;
  companySync: boolean;
  trackingFrom?: string;
  setupStock?: boolean;
  busy: boolean;
  onSave: SaveMapping;
  onClose: () => void;
  order?: {
    accountId: string;
    marketplaceListingId: string;
    location: string;
    orderItemId?: string;
    billingOnly?: boolean;
  };
}) {
  const packages = listing.packageAvailable ? (listing.packageCount ?? null) : null;
  const changed =
    listing.packSource === 'packages' &&
    listing.packSize != null &&
    packages != null &&
    listing.packSize !== packages;
  const [source, setSource] = useState<'packages' | 'manual'>(
    listing.packSource ?? (packages != null && listing.packSize == null ? 'packages' : 'manual'),
  );
  const [customSize, setCustomSize] = useState(listing.packSize?.toString() ?? '');
  const [advertising, setAdvertising] = useState(() => advertisingChoices(listing));
  const [confirmedSize, setConfirmedSize] = useState<number | null>(null);
  const [error, setError] = useState('');
  const choices = listing.pickupChoices ?? [];
  const [pickup, setPickup] = useState(order?.location ?? (choices.length === 1 ? choices[0] : ''));
  const editingBillingMapping = !order && !!listing.itemId && billingOnlyMapping(listing);
  const [keepPaused, setKeepPaused] = useState(!editingBillingMapping && listing.paused);
  const [useCompanyStock, setUseCompanyStock] = useState(setupStock);
  const startingStockUse = editingBillingMapping && useCompanyStock;
  const billingOnly = order?.billingOnly || (editingBillingMapping && !useCompanyStock);
  const size = source === 'packages' ? packages : Number(customSize);
  const valid = size !== null && Number.isSafeInteger(size) && size > 0;
  const confirmed = valid && confirmedSize === size;
  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy || !valid || !confirmed) return;
    setError('');
    const result = await onSave({
      listingId: listing.id,
      ...(!listing.location && { pickupLocation: pickup }),
      itemId: item.id,
      confirmPackEvidence: true,
      expectedUnit: item.unit,
      packSource: source,
      packSize: size,
      listingVersion: listing.version,
      ...(order && {
        orderSource: {
          listingId: order.marketplaceListingId,
          locationId: order.location,
          companyId: item.companyId,
          accountId: order.accountId,
          ...(order.orderItemId && { orderItemId: order.orderItemId }),
        },
      }),
      ...((billingOnly || ((order || !listing.itemId) && keepPaused)) && {
        keepPaused: true,
      }),
      ...(startingStockUse && {
        keepPaused,
        confirmTrackedOrderPack: true,
        expectedStockTrackingFrom: trackingFrom ?? null,
      }),
      sourceScope: billingOnly ? null : 'company',
      tyreFloor: advertising.tyreFloor,
      ...(!billingOnly && { tyreAdvertise100: advertising.tyreAdvertise100 }),
    });
    if (result.ok) onClose();
    else setError(result.error);
  }
  return (
    <form onSubmit={(event) => void save(event)}>
      <MappingPackFields item={item} busy={busy}>
        {!listing.location && !order && (
          <label className="field">
            <span>Pickup location</span>
            <select
              value={pickup}
              onChange={(event) => {
                setPickup(event.target.value);
                setConfirmedSize(null);
              }}
            >
              <option value="">Choose later</option>
              {choices.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
            <small>
              You can save the mapping now. Stock updates use the pickup location you confirm for
              this seller.
            </small>
          </label>
        )}
        {changed && (
          <p className="message warning" role="status">
            Reported package count changed from {listing.packSize} to {packages}. Review this
            mapping before publishing.
          </p>
        )}
        {packages === null && (
          <p className="text-amber">
            Package count unavailable.
            {listing.packageObservedAt &&
              ` Last observed count: ${listing.packageCount}. Checked ${formatDateTime(listing.packageObservedAt)}.`}
          </p>
        )}
        <label className="checkbox-label">
          <input
            type="radio"
            name="pack-source"
            checked={source === 'packages'}
            disabled={packages === null}
            onChange={() => {
              setSource('packages');
              setConfirmedSize(null);
            }}
          />
          <span>
            {changed
              ? `Use ${packages} (current package count)`
              : `Use package count${packages === null ? '' : ` (${packages})`}`}
          </span>
        </label>
        <label className="checkbox-label">
          <input
            type="radio"
            name="pack-source"
            checked={source === 'manual'}
            onChange={() => {
              setSource('manual');
              setConfirmedSize(null);
            }}
          />
          <span>
            {changed
              ? `Keep ${listing.packSize} as my own value or enter a number`
              : 'Enter a number'}
          </span>
        </label>
        {source === 'manual' && (
          <PackSizeInput
            value={customSize}
            onChange={(v) => {
              setCustomSize(v);
              setConfirmedSize(null);
            }}
          />
        )}
        {editingBillingMapping && (
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={useCompanyStock}
              onChange={(event) => {
                setUseCompanyStock(event.target.checked);
                setConfirmedSize(null);
              }}
            />
            <span>Use company stock to supply this pickup location</span>
          </label>
        )}
        {!billingOnly && (
          <AdvertisingOptions
            marketplace="Flipkart"
            hasSalesAllowance
            packSize={size}
            value={advertising}
            onChange={(options) => {
              setAdvertising(options);
              setConfirmedSize(null);
            }}
          />
        )}
        {billingOnly && (
          <p>
            {editingBillingMapping
              ? 'Stock updates stay paused while this listing is used for billing only.'
              : 'Stock updates stay paused. To use this listing for stock updates, confirm its stock source in Inventory.'}
          </p>
        )}
        {startingStockUse && (
          <fieldset className="pack-fields">
            <legend>Stock updates for this pickup</legend>
            <p>
              {trackingFrom
                ? `Stockbridge keeps the tracking date of ${formatIndiaDay(trackingFrom)} (India) and rechecks eligible orders placed since then, including earlier sales.`
                : 'Once starting stock is confirmed in Order matching, Stockbridge checks eligible orders from the tracking date.'}{' '}
              Each verified unbilled pack reserves{' '}
              {valid ? formatUnits(size, 'Tally') : 'the confirmed Set of'} from {item.name}, shared
              by listings supplied by this item.
            </p>
            {valid && listing.packSize !== size && (
              <p>
                Stockbridge checks earlier bills against the new Set of. If a previous deduction no
                longer matches, stock updates for this item can wait for review.
              </p>
            )}
            <label className="checkbox-label">
              <input
                type="radio"
                name="stock-participation"
                checked={!keepPaused}
                onChange={() => {
                  setKeepPaused(false);
                  setConfirmedSize(null);
                }}
              />
              <span>
                {companySync
                  ? 'Join company stock sync after checks pass'
                  : 'Join company stock sync when it is turned on'}
              </span>
            </label>
            <label className="checkbox-label">
              <input
                type="radio"
                name="stock-participation"
                checked={keepPaused}
                onChange={() => {
                  setKeepPaused(true);
                  setConfirmedSize(null);
                }}
              />
              <span>Keep this listing paused</span>
            </label>
          </fieldset>
        )}
        {!billingOnly && (order || !listing.itemId) && (
          <>
            {listing.paused ? (
              <p>Stock updates are paused for this location. You can resume sync in Inventory.</p>
            ) : (
              <>
                <p>
                  {companySync
                    ? 'Company sync is on. This location can receive stock updates once its orders and stock have been checked.'
                    : 'Company sync is off. This location can join when you enable company sync.'}
                </p>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={keepPaused}
                    onChange={(event) => setKeepPaused(event.target.checked)}
                  />
                  <span>Keep this listing paused</span>
                </label>
              </>
            )}
          </>
        )}
        <MappingConfirmation
          checked={confirmed}
          disabled={!valid}
          onChange={(checked) => setConfirmedSize(checked ? size : null)}
        >
          {billingOnly ? (
            <>
              {' '}
              for orders at <strong>{order?.location ?? listing.location}</strong> in{' '}
              <strong>{company}</strong>
            </>
          ) : listing.location || pickup ? (
            <>
              , and that the full stock of this item in <strong>{company}</strong> supplies{' '}
              <strong>{listing.location || pickup}</strong>
            </>
          ) : (
            <>
              {' '}
              for <strong>{company}</strong>. Stock updates will wait for a pickup location
            </>
          )}
          .
          {startingStockUse &&
            ' This stock source and Set of apply to eligible orders from the tracking date.'}
          {order && !order.billingOnly && ' This Set of applies to the orders being checked.'}
        </MappingConfirmation>
      </MappingPackFields>
      {error && (
        <p className="message error" role="alert">
          {error}
        </p>
      )}
      <div className="modal-actions">
        <button type="button" className="button secondary" disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button className="button primary" disabled={busy || !confirmed || !valid}>
          {startingStockUse
            ? 'Save and recheck stock'
            : order
              ? 'Save mapping and check orders'
              : listing.itemId
                ? 'Save Set of'
                : 'Save mapping'}
        </button>
      </div>
    </form>
  );
}
