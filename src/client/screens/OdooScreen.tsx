import { useEffect, useRef, useState } from 'react';
import type { Snapshot, StockItem } from '../../shared/contracts.js';
import {
  isWholeUnit,
  shopHostname,
  shopQuantity,
  type ShopDashboard,
  type ShopRow,
} from '../../shared/odoo.js';
import { requestJson, errorMessage } from '../api.js';
import { formatDateTime } from '../format.js';
import { ListingPicker } from './MappingListingPicker.js';
import {
  MappingModal,
  EmptyMappingActions,
  PackSizeInput,
  AdvertisingOptions,
  advertisingChoices,
  MappingPackFields,
  MappingConfirmation,
} from './MappingDialog.js';
import { Icon, Modal, ResumeSyncButton } from '../components.js';
import { SearchablePicker } from '../SearchablePicker.js';
import { MarketplaceAccountCard } from './MarketplaceAccountCard.js';
import { OdooLogo } from '../MarketplaceSeller.js';

const labels = {
  Link: 'Unmapped',
  Hold: 'Needs review',
  Clear: 'Hide count',
  Pause: 'Paused',
  Hide: 'Unpublish',
  Restore: 'Republish',
  Update: 'Update count',
  Current: 'In sync',
};
const compact = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
function rankOptions(items: StockItem[], name: string) {
  const words = name
    .toLowerCase()
    .split(/\s+/)
    .map(compact)
    .filter((w) => w.length >= 2);
  const score = (s: string) => words.filter((word) => s.includes(word)).length;
  return items
    .map((item) => ({ item, score: score(compact(item.name)) }))
    .sort((a, b) => b.score - a.score)
    .map((r) => r.item);
}
type Run = (action: string, data?: object) => Promise<ShopDashboard | false>;
function ListingHistory({
  history,
  productId,
}: {
  history: ShopDashboard['history'];
  productId: number;
}) {
  const events = history.filter((entry) => entry.productId === productId);
  return events.length ? (
    <div className="od-log">
      {events.map((h, i) => (
        <p key={i}>
          <time>{formatDateTime(h.at)}</time>
          {h.message}
        </p>
      ))}
    </div>
  ) : (
    <p>No history for this listing yet.</p>
  );
}
function Detail({
  history = [],
  row,
  state,
  companyId,
  run,
  busy,
  enabled,
  syncQuantity,
  close,
  initial,
  picked,
}: {
  history?: ShopDashboard['history'];
  row: ShopRow;
  state: Snapshot;
  companyId: string;
  run: Run;
  busy: boolean;
  enabled: boolean;
  syncQuantity: boolean;
  close: () => void;
  initial?: string;
  picked?: boolean;
}) {
  const { link, product: p } = row;
  const quantity = shopQuantity(row);
  const [selected, select] = useState(link?.itemId ?? initial ?? '');
  const [pack, setPack] = useState(String(link?.packSize ?? 1));
  const [advertising, setAdvertising] = useState(() => advertisingChoices(link));
  const [confirmedItem, confirmItem] = useState<string>();
  const [keepPaused, setKeepPaused] = useState(false);
  const companyItems = state.items.filter((i) => i.companyId === companyId);
  const items = initial || link ? companyItems : rankOptions(companyItems, p.name);
  const item = items.find((i) => i.id === selected);
  const confirmationKey = JSON.stringify([
    item?.id,
    item?.name,
    item?.unit,
    p.edited,
    pack,
    keepPaused,
  ]);
  const confirmed = confirmedItem === confirmationKey;
  function confirmMapping(value: boolean) {
    confirmItem(value ? confirmationKey : undefined);
  }
  const awaitingTally = !row.canConfirmDeduction;
  const publication = row.missingFromCatalogue
    ? 'Missing from catalogue'
    : p.published
      ? 'Published'
      : 'Hidden';
  const validPack =
    Number.isSafeInteger(Number(pack)) && Number(pack) >= 1 && Number(pack) <= 1000000;
  const eligible =
    !!item &&
    isWholeUnit(item.unit) &&
    validPack &&
    !row.missingFromCatalogue &&
    !!p.variant &&
    !!p.unit &&
    p.canPublish &&
    (p.published || !!link?.hidden);
  const confirmation = (
    <MappingConfirmation checked={confirmed} disabled={busy || !eligible} onChange={confirmMapping}>
      {' '}
      for{' '}
      <strong>
        {state.companies.find((company) => company.id === companyId)?.name ?? companyId}
      </strong>
      .{' '}
      {link
        ? 'Review and publish the calculated proposal to resume sync.'
        : keepPaused
          ? 'Orders still reserve stock. Review and publish Resume sync to start updates.'
          : enabled
            ? 'Stockbridge will check this listing at the next scheduled sync. If fresh Tally stock confirms zero complete sets, Stockbridge will unpublish it.'
            : 'Automatic updates are off. You can still review and publish stock changes.'}
    </MappingConfirmation>
  );
  const identity = { id: p.id, edited: p.edited };
  const verify = async () => {
    if (
      item &&
      (await run(link ? 'resume' : 'link', {
        ...identity,
        packSize: Number(pack),
        ...(!link && syncQuantity && advertising),
        ...(keepPaused && { keepPaused }),
        itemId: item.id,
        itemName: item.name,
        unit: item.unit,
      }))
    )
      close();
  };
  const breakdown = (
    <>
      {row.contributions?.map((c) => (
        <p key={c.host}>
          {c.host} - {c.units} reserved
        </p>
      ))}
      {link && (
        <>
          <p>
            Last checked {formatDateTime(link.checked)} - Last change {formatDateTime(link.changed)}
          </p>
          <details>
            <summary>Listing history</summary>
            <ListingHistory history={history} productId={p.id} />
          </details>
        </>
      )}
    </>
  );
  if (state.viewer || state.hostedReadOnly)
    return (
      <div className="od-detail">
        <h3>{p.name}</h3>
        <p>
          Odoo #{p.id} - {p.reference || 'No reference'} - {publication}
          {p.variant > 0 && ' - Variant #' + p.variant}
        </p>
        {link && (
          <p>
            {link.itemName} - Set of {link.packSize ?? 1}
          </p>
        )}
        <p>{row.reason}</p>
        {breakdown}
        {row.lines.map((line) => (
          <p key={line.version}>
            {line.order} - {line.units} reserved
          </p>
        ))}
        <button className="button secondary" onClick={close}>
          Close
        </button>
      </div>
    );
  return (
    <div className="od-detail">
      {!picked && (
        <div className="mapping-selected">
          <strong>{p.name}</strong>
          <p>
            Odoo #{p.id} - {p.reference || 'No reference'} - {publication}
            {p.variant > 0 && ' - Variant #' + p.variant}
            {!row.missingFromCatalogue && p.quantity !== null && ' - Shop quantity ' + p.quantity}
          </p>
        </div>
      )}{' '}
      {link ? (
        <>
          <h3>{link.itemName}</h3>
          <div className="od-numbers">
            {[
              ['Tally', row.physical],
              ['Keep-back', row.kept],
              ['Flipkart reserved', row.flipkart],
              ['Odoo reserved', row.web],
              ['Sellable sets', row.available],
            ].map(([title, n]) => (
              <div key={title}>
                <small>{title}</small>
                <b>{n ?? '-'}</b>
              </div>
            ))}
          </div>
          {syncQuantity && quantity !== row.available && <p>Advertised quantity - {quantity}</p>}
          <p>{row.reason}</p>
        </>
      ) : (
        !initial && (
          <>
            <SearchablePicker
              label="Tally stock item"
              placeholder="Search by name or Tally ID"
              options={items}
              selected={item}
              getId={(i) => i.id}
              getLabel={(i) => [i.name, i.unit, i.externalId].filter(Boolean).join(' - ')}
              filterOptions={(options, q) =>
                options.filter((i) =>
                  q
                    .split(/\s+/)
                    .every((w) =>
                      [i.name, i.externalId, i.unit].some((field) =>
                        compact(field ?? '').includes(compact(w)),
                      ),
                    ),
                )
              }
              pageSize={30}
              renderOption={(i) => (
                <span>
                  {i.name} - {i.physical ?? '-'} {i.unit} {i.externalId && ' - ' + i.externalId}
                </span>
              )}
              emptyMessage="No matching stock items"
              disabled={busy}
              onSelect={(id) => {
                select(id);
                setAdvertising(advertisingChoices());
                confirmMapping(false);
              }}
            />
            <p>
              Check the product name, reference, variant and unit before mapping. Several products
              can share a reference.
            </p>
          </>
        )
      )}
      {link && row.usingSaved && (
        <p className="text-amber">
          Using saved inputs. Check the last successful stock and order times in Inventory.
        </p>
      )}
      {link && item && (
        <p>
          Stock observed {formatDateTime(item.observedAt)} - {item.physical ?? '-'} {item.unit} -{' '}
          {item.keepBackUnits} kept back
        </p>
      )}
      {item && !isWholeUnit(item.unit) && (
        <p role="alert">Choose a Tally item counted in whole units.</p>
      )}
      {!link && item && (
        <MappingPackFields item={item} busy={busy}>
          <PackSizeInput
            value={pack}
            onChange={(v) => {
              setPack(v);
              confirmMapping(false);
            }}
          />
          {syncQuantity && (
            <AdvertisingOptions
              marketplace="Odoo"
              packSize={validPack ? Number(pack) : null}
              value={advertising}
              onChange={(options) => {
                setAdvertising(options);
                confirmMapping(false);
              }}
            />
          )}
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={keepPaused}
              onChange={(e) => {
                setKeepPaused(e.target.checked);
                confirmMapping(false);
              }}
            />
            <span>Keep this listing paused</span>
          </label>
          {confirmation}
        </MappingPackFields>
      )}
      {breakdown}
      {link && awaitingTally && row.lines.length > 0 && (
        <p>Refresh Tally stock before confirming a deduction.</p>
      )}
      {row.lines.map((line) => (
        <div className="od-line od-order" key={line.version}>
          <span>
            {line.order} - {line.units} reserved
          </span>
          {link && (
            <button
              className="button secondary compact"
              disabled={busy || !item || awaitingTally}
              onClick={() => {
                if (
                  window.confirm(
                    'Confirm this order line has already reduced physical stock in Tally? This releases its website reservation.',
                  )
                )
                  void run('deducted', {
                    ...identity,
                    version: line.version,
                    itemVersion: item?.version,
                  });
              }}
            >
              Confirm Tally deduction
            </button>
          )}
        </div>
      ))}
      {(!link || link.paused) && !row.missingFromCatalogue && (
        <>
          {link && confirmation}
          {!p.published && !link?.hidden && (
            <p role="alert">Publish this manually hidden listing in Odoo before mapping.</p>
          )}
          {(!p.unit || !p.variant || !p.canPublish) && (
            <p role="alert">
              Choose a publishable single-variant listing sold in individual units.
            </p>
          )}
        </>
      )}
      <div className="modal-actions">
        <button type="button" className="button secondary" disabled={busy} onClick={close}>
          {link && !link.paused ? 'Close' : 'Cancel'}
        </button>{' '}
        {!link || link.paused ? (
          <button
            className="button primary"
            disabled={busy || !confirmed || !eligible}
            onClick={verify}
          >
            {link ? 'Resume sync' : 'Save mapping'}
          </button>
        ) : (
          <button
            className="button secondary"
            disabled={busy}
            onClick={() => void run('pause', identity)}
          >
            Pause automation
          </button>
        )}
        {link?.paused && (
          <button
            className="button secondary"
            disabled={busy}
            onClick={async () => {
              if (
                window.confirm(
                  'Remove this mapping? The shop will keep its current quantity and visibility.',
                ) &&
                (await run('unlink', identity))
              )
                close();
            }}
          >
            Remove mapping
          </button>
        )}
      </div>
    </div>
  );
}
export function useOdoo(
  active: boolean,
  companyId: string,
  readOnly: boolean,
  host: string,
  onChange?: (next: ShopDashboard) => void,
  observeSnapshot?: () => Promise<void>,
) {
  const [data, setData] = useState<ShopDashboard>();
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [working, setWorking] = useState('');

  const seq = useRef(0);
  useEffect(() => {
    if (!active || working) return;
    let mounted = true;
    let pending = false;
    const load = async () => {
      if (pending) return;
      pending = true;
      const id = seq.current;
      try {
        const value = await requestJson<ShopDashboard>('/odoo/status', { host, companyId });
        if (mounted && id === seq.current) {
          setData(value);
          setLoadError('');
        }
      } catch (e) {
        if (mounted && id === seq.current) setLoadError(errorMessage(e));
      } finally {
        pending = false;
      }
    };
    void load();
    const timer = setInterval(() => void load(), 15000);
    return () => {
      mounted = false;
      clearInterval(timer);
    };
  }, [active, working, host, companyId]);
  const run: Run = async (action, extra = {}) => {
    if (readOnly && action !== 'status') return false;
    setLoadError('');
    setError('');
    setWorking(action);
    seq.current++;
    try {
      const next = await requestJson<ShopDashboard>('/odoo/' + action, {
        companyId,
        host,
        ...extra,
      });
      setData(next);
      if (action === 'connect' || action === 'disconnect' || action === 'check') onChange?.(next);

      return next;
    } catch (e) {
      if (action === 'status') {
        setLoadError(errorMessage(e));
        return false;
      }
      setError(errorMessage(e));
      try {
        const saved = await requestJson<ShopDashboard>('/odoo/status', { host, companyId });
        setData(saved);
        if (action === 'check') onChange?.(saved);
      } catch {
        /* Preserve command error. */
      }
      return false;
    } finally {
      seq.current++;
      // A command can save new reservations even if a later shop write fails.
      if (action !== 'status') await observeSnapshot?.();
      setWorking('');
    }
  };

  return {
    data: data?.host === host ? data : undefined,
    run,
    error: error || loadError,
    working,
    busy: !!working || readOnly,
  };
}
export type Shop = ReturnType<typeof useOdoo>;
const modeLabel = (quantity: boolean) => (quantity ? 'Visibility + quantity' : 'Visibility only');
export function OdooAccount({
  host: address = '',
  onChange,
  fixedCompany,
  state,
  companyId,
  onOpen,
  close,
}: {
  host?: string;
  onChange: (next: ShopDashboard) => void;
  fixedCompany?: boolean;
  state: Snapshot;
  companyId: string;
  onOpen?: () => void;
  close?: () => void;
}) {
  const [editing, edit] = useState(false);
  const [managing, manage] = useState(address);
  const existing = state.shops?.find((s) => s.host === managing);
  const { busy, run, error, working } = useOdoo(
    false,
    existing?.companyId ?? companyId,
    !!state.hostedReadOnly || !!state.viewer,
    managing,
    onChange,
  );
  const [host, setHost] = useState(
    state.mode === 'demo' ? 'sample' + ((state.shops?.length ?? 0) + 1) + '.odoo.com' : '',
  );
  const [company, setCompany] = useState(companyId);
  const [quantity, setQuantity] = useState(false);
  const key = useRef<HTMLInputElement>(null);
  const duplicate = !managing && state.shops?.find((s) => s.host === shopHostname(host));
  const connected = !!existing;
  const id = existing?.companyId ?? company;
  const demo = state.mode === 'demo';
  const owner = state.companies.find((c) => c.id === id);
  const done = () => {
    edit(false);
    close?.();
  };
  if (managing && !existing)
    return (
      <Modal title="Manage Odoo" onClose={done}>
        <p>This connection is no longer available.</p>
      </Modal>
    );
  if (!close && !editing && existing)
    return (
      <MarketplaceAccountCard
        name={managing}
        platform="Odoo"
        subtitle={owner?.name ?? 'Company unavailable'}
        logo={<OdooLogo decorative />}
        demo={demo}
        status={
          existing.problem || existing.connectionCheckFailed ? 'Needs attention' : 'Connected'
        }
        mapped={existing.mapped}
        total={existing.total}
        details={
          <div>
            <dt>Stock updates</dt>
            <dd>{modeLabel(!!existing.syncQuantity)}</dd>
          </div>
        }
        checkedAt={existing.connectionCheckedAt}
        checkFailed={existing.connectionCheckFailed}
        refreshedAt={existing.catalogueCheckedAt}
        refreshFailed={existing.catalogueFailed}
        pending={working}
        disabled={busy}
        onOpen={onOpen}
        onCheck={() => void run('check')}
        onCredentials={() => edit(true)}
        disconnectHint={
          existing.enabled && !state.viewer && !state.hostedReadOnly
            ? 'Turn off automatic updates in Inventory before disconnecting this shop.'
            : undefined
        }
        onDisconnect={() => {
          if (
            window.confirm(
              'Forget the encrypted key, mappings and sync history? Odoo will keep its current visibility and quantities.',
            )
          )
            void run('disconnect', { companyId: id });
        }}
      >
        {existing.problem && (
          <p className="marketplace-error" role="alert">
            {existing.problem}
          </p>
        )}
        {error && (
          <p className="marketplace-error" role="alert">
            {error}
          </p>
        )}
      </MarketplaceAccountCard>
    );
  return (
    <Modal
      title={connected ? 'Credentials for ' + managing : 'Add Odoo account'}
      onClose={() => !working && done()}
    >
      <form
        className="marketplace-account-form od-setup"
        onSubmit={async (e) => {
          e.preventDefault();
          const value = key.current?.value ?? '';
          if (key.current) key.current.value = '';
          if (
            await run('connect', {
              host: managing || host,
              add: !connected,
              key: value,
              companyId: id,
              syncQuantity: connected ? !!existing?.syncQuantity : quantity,
            })
          )
            done();
        }}
      >
        <p>
          {demo
            ? 'Sample shop only. No requests will reach Odoo.'
            : 'Stockbridge imports products from all website categories. Only verified single-variant products sold in whole units can sync. The server encrypts your API key.'}
        </p>
        <fieldset disabled={busy}>
          <label className="field">
            Tally company
            <select
              required
              disabled={connected || fixedCompany}
              value={id}
              onChange={(e) => setCompany(e.target.value)}
            >
              <option value="">Choose company</option>
              {state.companies.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <>
            <label className="field">
              Odoo address
              <input
                required
                placeholder="yourshop.odoo.com"
                disabled={connected}
                value={managing || host}
                onChange={(e) => setHost(e.target.value)}
              />
            </label>
            {!demo && (
              <label className="field">
                API key
                <input
                  required
                  type="password"
                  autoComplete="new-password"
                  placeholder="Odoo → My Preferences → Security"
                  ref={key}
                />
              </label>
            )}
          </>

          <fieldset className="od-options" disabled={connected}>
            <legend>How should stock changes update Odoo?</legend>
            {[false, true].map((q) => (
              <label key={String(q)}>
                <input
                  name="stockMode"
                  type="radio"
                  checked={(connected ? !!existing?.syncQuantity : quantity) === q}
                  onChange={() => setQuantity(q)}
                />
                <span>
                  <strong>
                    {q ? 'Publish / unpublish and update quantity' : 'Publish / unpublish only'}
                  </strong>
                  <small>
                    {q
                      ? 'Write the advertised quantity to x_available_qty. This integer field must exist in Odoo.'
                      : 'Leave quantity fields untouched. No custom field required.'}
                  </small>
                </span>
              </label>
            ))}
          </fieldset>
          <small>
            {!owner
              ? 'Connect a Tally company first.'
              : connected
                ? 'Pause updates in Inventory before disconnecting. Disconnecting removes mappings and lets you change mode.'
                : 'Verified mappings sync automatically. Zero complete sets hide a product. Only products hidden by Stockbridge reopen.'}
          </small>
        </fieldset>
        {duplicate && (
          <p role="status">
            This shop is already connected to{' '}
            {state.companies.find((c) => c.id === duplicate.companyId)?.name ?? 'another company'}.{' '}
            {fixedCompany && duplicate.companyId !== companyId ? (
              'Open Marketplaces to manage it.'
            ) : (
              <button
                className="text-button"
                type="button"
                disabled={busy}
                onClick={() => {
                  if (key.current) key.current.value = '';
                  manage(duplicate.host);
                }}
              >
                Manage connection
              </button>
            )}
          </p>
        )}
        {error && (
          <p role="alert" className="message error">
            {error}
          </p>
        )}
        <div className="od-controls">
          <button type="button" className="button secondary" disabled={!!working} onClick={done}>
            Cancel
          </button>
          <button className="button primary" disabled={busy || !owner || !!duplicate}>
            {connected ? 'Verify and save' : demo ? 'Open sample shop' : 'Connect & read products'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function DialogError({ message }: { message: string }) {
  const alert = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    alert.current?.scrollIntoView?.({ block: 'nearest' });
  }, [message]);
  return (
    <p role="alert" className="message error" ref={alert}>
      {message}
    </p>
  );
}

export type OdooSelection = { editPack?: boolean; item?: StockItem; productId?: number };
export function OdooTools({
  shop,
  companyId,
  state,
  selection,
  select,
  openAccounts,
}: {
  shop: Shop;
  companyId: string;
  state: Snapshot;
  selection?: OdooSelection;
  select: (v?: OdooSelection) => void;
  openAccounts: () => void;
}) {
  const { data, busy, run, error, working } = shop;
  if (!data)
    return error ? (
      <div className="message error" role="alert">
        {error}
        <button
          className="button secondary"
          disabled={!!working}
          onClick={() => void run('status')}
        >
          Retry listings
        </button>
      </div>
    ) : (
      <p role="status">Loading listings…</p>
    );
  const owner = state.companies.find((c) => c.id === data.companyId);
  if (!data.connected || data.companyId !== companyId)
    return (
      <div className="od-line panel od-sync">
        <span>
          {data.connected
            ? 'Select ' + (owner?.name ?? 'the linked company') + ' to manage this shop.'
            : 'Add an Odoo account to map these items.'}
        </span>
        <button className="button secondary" onClick={openAccounts}>
          Open Marketplaces
        </button>
      </div>
    );
  const itemIds = new Set(state.items.filter((i) => i.companyId === companyId).map((i) => i.id));
  const unmatched = data.rows.filter(
    (r) => !r.missingFromCatalogue && (!r.link || !itemIds.has(r.link.itemId)),
  );
  const row = data.rows.find((r) => r.product.id === selection?.productId);
  const close = () => {
    if (!working) select();
  };
  const problem = error || data.problem;
  const fixedItem =
    state.items.find((item) => item.companyId === companyId && item.id === selection?.item?.id) ??
    selection?.item;
  const feedback = (
    <>
      {selection && error ? (
        <DialogError message={error} />
      ) : problem ? (
        <p role="alert" className="message error">
          {problem}
        </p>
      ) : null}
      {working && (
        <p role="status">
          {working === 'preview'
            ? 'Refreshing listings and orders…'
            : working === 'link'
              ? 'Verifying mapping…'
              : working === 'draft'
                ? 'Preparing proposals…'
                : working === 'publish'
                  ? 'Publishing reviewed changes…'
                  : 'Checking shop…'}
        </p>
      )}
    </>
  );
  return (
    <div className="od-shop">
      {!selection && feedback}
      <div className="od-controls od-strip">
        <button className="text-button" onClick={() => select({})}>
          Unmapped listings ({unmatched.length}) <Icon name="arrow" />
        </button>
        <details className="od-log">
          <summary>Sync history</summary>
          {!data.history.length && <p>No sync history yet.</p>}
          {data.history.map((h, i) => (
            <p key={i}>
              <time>{formatDateTime(h.at)}</time>
              {h.message}
            </p>
          ))}
        </details>
      </div>
      {selection?.editPack && row?.link ? (
        <EditPack
          key={JSON.stringify([
            row.product.id,
            row.product.edited,
            row.link.itemId,
            row.link.packSize,
            row.link.tyreFloor,
            row.link.tyreAdvertise100,
            data.enabled,
          ])}
          shop={shop}
          row={row}
          close={close}
        />
      ) : selection && !selection.productId ? (
        <MappingModal
          title={selection.item ? 'Map an existing listing' : 'Unmapped listings'}
          item={fixedItem}
          companyName={owner?.name ?? companyId}
          onClose={close}
          busy={!!working}
        >
          {feedback}
          <OdooMapping
            key={selection.item?.id}
            item={fixedItem}
            rows={selection.item ? unmatched.filter((r) => !r.link) : unmatched}
            state={state}
            shop={shop}
            close={close}
          />
        </MappingModal>
      ) : (
        selection && (
          <Modal
            title={
              row && (state.viewer || state.hostedReadOnly)
                ? 'Listing details'
                : row
                  ? row.link
                    ? row.link.paused
                      ? 'Resume sync'
                      : 'Listing details'
                    : 'Map an existing listing'
                  : 'Unmapped listings'
            }
            onClose={close}
            wide
          >
            <div className="od-shop od-dialog">
              {feedback}
              {selection.productId && !row ? (
                <p role="alert">
                  This product is no longer in the shop catalogue. Refresh listings and check the
                  order again.
                </p>
              ) : (
                row && (
                  <Detail
                    key={JSON.stringify([
                      row.product.id,
                      row.product.edited,
                      row.link?.itemId,
                      row.link?.packSize,
                      row.link?.tyreFloor,
                      row.link?.tyreAdvertise100,
                      row.link?.paused,
                      data.enabled,
                    ])}
                    row={row}
                    history={data.history}
                    state={state}
                    companyId={companyId}
                    run={run}
                    busy={busy}
                    enabled={data.enabled}
                    syncQuantity={data.syncQuantity}
                    initial={selection.item?.id}
                    close={close}
                  />
                )
              )}
            </div>
          </Modal>
        )
      )}
    </div>
  );
}
function OdooMapping({
  rows,
  item,
  state,
  shop,
  close,
}: {
  rows: ShopRow[];
  item?: StockItem;
  state: Snapshot;
  shop: Shop;
  close: () => void;
}) {
  const [selectedId, choose] = useState('');
  const { data, busy, run } = shop;
  if (!data) return null;
  const listings = rows.map((row) => ({
    id: String(row.product.id),
    sku: row.product.reference,
    title: row.product.name,
    marketplaceListingId: String(row.product.id),
    // Older shops have only a combined check. Use it for suggestion eligibility
    // until the first catalogue refresh, never as a displayed refresh time.
    observedAt: data.catalogueCheckedAt ?? data.checked ?? null,
    row,
  }));
  const selected = listings.find((l) => l.id === selectedId);
  return (
    <>
      {listings.length ? (
        <ListingPicker
          listings={listings}
          item={item}
          busy={!!shop.working}
          selected={selected}
          onChoose={choose}
          seller={
            <span className="inventory-seller">
              <OdooLogo compact /> {data.host}
            </span>
          }
          placeholder="Reference, title or listing ID"
          emptyMessage="No matching listings. Try another reference, title or listing ID."
          getLabel={(l) => [l.sku, '#' + l.id].filter(Boolean).join(' - ')}
          details={(l) => (
            <span className="mapping-listing-details">
              <strong>{l.title}</strong>
              <span className="mapping-listing-meta">
                <span>
                  <b>Reference</b> {l.sku || '-'}
                </span>
                <span>
                  <b>Listing ID</b> {l.id}
                </span>
                {l.row.product.variant > 0 && (
                  <span>
                    <b>Variant</b> {l.row.product.variant}
                  </span>
                )}
                <span>{l.row.product.published ? 'Published' : 'Unpublished'}</span>
                {l.row.product.quantity !== null && (
                  <span>Shop quantity {l.row.product.quantity}</span>
                )}
                {l.row.link && <span>Tally item missing</span>}
              </span>
            </span>
          )}
        />
      ) : (
        <div className="empty-state compact-empty">
          <Icon name="connections" />
          <h3>No unmapped listings available</h3>
          <p>Refresh inventory to check Odoo for new listings.</p>
        </div>
      )}
      {state.viewer || state.hostedReadOnly ? (
        <div className="modal-actions">
          <button className="button secondary" onClick={close}>
            Close
          </button>
        </div>
      ) : selected ? (
        <Detail
          key={JSON.stringify([
            selected.id,
            selected.row.product.edited,
            item?.id,
            item?.unit,
            data.enabled,
          ])}
          row={selected.row}
          state={state}
          companyId={data.companyId}
          run={run}
          busy={busy}
          enabled={data.enabled}
          syncQuantity={data.syncQuantity}
          initial={item?.id}
          picked
          close={close}
        />
      ) : (
        <EmptyMappingActions onClose={close} />
      )}
    </>
  );
}
export function OdooReview({
  shop,
  rows,
  close,
}: {
  shop: Shop;
  rows: ShopRow[];
  close: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const [held, setHeld] = useState<Record<string, string>>({});
  const [removed, setRemoved] = useState<string[]>([]);
  const drafts = rows.filter((r) => r.link?.draft && !removed.includes(r.link.draft.id));
  const tokens = drafts.map((r) => r.link!.draft!.id);
  const current = new Map(shop.data?.rows.map((r) => [r.link?.draft?.id, r]));
  const changed = tokens.some((token) => !current.has(token));
  const blocked =
    changed ||
    shop.data?.needsVerification ||
    tokens.some((token) => current.get(token)?.draftProblem);
  return (
    <Modal
      title="Review changes"
      onClose={() => {
        if (!shop.working) close();
      }}
      wide
    >
      <p className="modal-intro">
        Review {drafts.length} {drafts.length === 1 ? 'listing' : 'listings'} for{' '}
        <strong>{shop.data?.host}</strong>.
        {drafts.some((r) => r.link?.draft?.kind === 'zero') &&
          ' Publishing a manual zero hides the listing and pauses automatic updates until you resume sync.'}
      </p>
      {shop.data?.needsVerification ? (
        <p role="alert" className="message warning">
          Verify this restored shop and refresh inventory before publishing.
        </p>
      ) : (
        !shop.data?.enabled && (
          <p className="message">
            Automatic updates are off. Only the reviewed listings will change. Automatic updates
            will stay off.
          </p>
        )
      )}
      {changed && (
        <p className="message warning" role="alert">
          Proposals changed. Close this review and check Saved proposals again.
        </p>
      )}
      {shop.error && <DialogError message={shop.error} />}
      {drafts.map((r) => {
        const l = r.link!;
        const d = l.draft!;
        const latest = current.get(d.id);
        const problem = latest?.draftProblem;
        return (
          <div key={d.id} className="od-line od-order">
            <div>
              <strong>{r.product.name}</strong>
              {latest?.usingSaved && d.kind !== 'zero' && (
                <p className="text-amber">
                  Using saved stock or reservation data. Check the source times in Inventory.
                </p>
              )}
              {held[d.id] && <DialogError message={held[d.id]} />}
              {problem && !held[d.id] && (
                <p className="message warning" role="alert">
                  {problem}
                </p>
              )}
              <p>
                {l.itemName} - Set of {d.packSize} - #{r.product.id}
              </p>
              {d.available !== undefined && d.available !== d.quantity && (
                <p>
                  Calculated from {d.available} complete {d.available === 1 ? 'set' : 'sets'}.
                  Proposed quantity on Odoo is {d.quantity}.
                </p>
              )}
              <p>
                {d.kind === 'zero'
                  ? 'Manual zero - Pause automation'
                  : d.kind === 'resume'
                    ? 'Resume sync'
                    : 'Calculated'}{' '}
                - {r.product.published ? 'Published' : 'Hidden'} →{' '}
                {d.quantity ? 'Published' : 'Hidden'}
                {shop.data?.syncQuantity
                  ? ' - ' +
                    r.product.quantity +
                    ' → ' +
                    d.quantity +
                    (d.quantity === 1 ? ' set' : ' sets')
                  : ''}
              </p>
            </div>
            <button
              className="text-button"
              disabled={shop.busy || !current.has(d.id)}
              onClick={async () => {
                if (await shop.run('discard', { tokens: [d.id] })) {
                  setConfirm(false);
                  setRemoved([...removed, d.id]);
                  if (tokens.length === 1) close();
                }
              }}
            >
              Discard
            </button>
          </div>
        );
      })}
      <label className="checkbox-label mapping-confirmation">
        <input
          type="checkbox"
          disabled={blocked || shop.busy}
          checked={confirm}
          onChange={(e) => setConfirm(e.target.checked)}
        />
        I confirm the reviewed Odoo changes.
      </label>
      <div className="modal-actions">
        <button className="button secondary" disabled={!!shop.working} onClick={close}>
          Cancel
        </button>
        <button
          className="button primary"
          disabled={!confirm || !tokens.length || shop.busy || blocked}
          onClick={async () => {
            const result = await shop.run('publish', { tokens });
            if (!result) return;
            const failures = result.heldDrafts;
            if (!failures) return close();
            setConfirm(false);
            setHeld(failures);
            setRemoved([...removed, ...tokens.filter((token) => !failures[token])]);
          }}
        >
          Publish
        </button>
      </div>
    </Modal>
  );
}
function EditPack({ shop, row, close }: { shop: Shop; row: ShopRow; close: () => void }) {
  const previous = row.link!.packSize ?? 1;
  const previousOptions = advertisingChoices(row.link);
  const [advertising, setAdvertising] = useState(previousOptions);
  const syncQuantity = shop.data!.syncQuantity;
  const [value, set] = useState(String(previous));
  const validPack = Number.isSafeInteger(+value) && +value >= 1 && +value <= 1000000;
  const optionsChanged =
    advertising.tyreFloor !== previousOptions.tyreFloor ||
    advertising.tyreAdvertise100 !== previousOptions.tyreAdvertise100;
  const [confirmed, confirm] = useState(false);
  return (
    <MappingModal
      item={{ name: row.link!.itemName, unit: row.link!.unit }}
      title="Edit Set of"
      companyName={shop.data!.host}
      busy={!!shop.working}
      onClose={close}
    >
      <p>{row.product.name}</p>
      {shop.data?.enabled && (
        <p>Saving rechecks active listings for this Tally item and can update them immediately.</p>
      )}
      <MappingPackFields busy={shop.busy}>
        <PackSizeInput
          value={value}
          onChange={(v) => {
            set(v);
            confirm(false);
          }}
        />
        {syncQuantity && (
          <AdvertisingOptions
            marketplace="Odoo"
            packSize={validPack ? +value : null}
            value={advertising}
            onChange={(options) => {
              setAdvertising(options);
              confirm(false);
            }}
          />
        )}
        <label className="checkbox-label mapping-confirmation">
          <input type="checkbox" checked={confirmed} onChange={(e) => confirm(e.target.checked)} />
          <span>
            I confirm the number of Tally units per sale
            {syncQuantity && ' and the advertising options'}.
          </span>
        </label>
      </MappingPackFields>
      {shop.error && <DialogError message={shop.error} />}
      <div className="modal-actions">
        <button className="button secondary" onClick={close}>
          Cancel
        </button>
        <button
          className="button primary"
          disabled={
            !confirmed || shop.busy || !validPack || (+value === previous && !optionsChanged)
          }
          onClick={async () => {
            if (
              await shop.run('pack', {
                previous,
                packSize: +value,
                ...(syncQuantity && {
                  ...advertising,
                  previousTyreFloor: previousOptions.tyreFloor,
                  previousTyreAdvertise100: previousOptions.tyreAdvertise100,
                }),
                id: row.product.id,
                edited: row.product.edited,
              })
            )
              close();
          }}
        >
          Save Set of
        </button>
      </div>
    </MappingModal>
  );
}
export function OdooListing({
  review,
  disableReview,
  row,
  shop,
  open,
  selected,
  toggle,
}: {
  row: ShopRow;
  shop: Shop;
  review: () => void;
  disableReview: boolean;
  open: (edit?: boolean) => void;
  selected: boolean;
  toggle: () => void;
}) {
  const [historyOpen, showHistory] = useState(false);
  const { product: p, link } = row;
  if (!link) return null;
  const { busy, run, data } = shop;
  const identity = { id: p.id, edited: p.edited };
  const title = (p.reference ? p.reference + ' - ' : '') + '#' + p.id;
  const quantity = shopQuantity(row);
  return (
    <tr className={'listing-row ' + (selected ? 'row-selected' : '')}>
      <td className="select-column">
        <input
          type="checkbox"
          disabled={row.missingFromCatalogue}
          aria-label={'Select ' + title}
          checked={selected}
          onChange={toggle}
        />
      </td>
      <td>
        <div className="listing-identity">
          <span className="branch-line" />
          <div>
            <span className="sku">{title}</span>
            {data && !data.demo && p.url?.startsWith('/shop/') && (
              <a
                className="icon-button listing-product-link"
                href={'https://' + data.host + p.url}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={'View ' + title + ' on Odoo (opens in a new tab)'}
              >
                <Icon name="external-link" />
              </a>
            )}
            <p className="listing-title" title={p.name}>
              {p.name}
            </p>
            <small>
              <span className="inventory-seller">
                <OdooLogo compact decorative /> {data?.host}
              </span>{' '}
              -{' '}
              {row.missingFromCatalogue
                ? 'Missing from catalogue'
                : p.published
                  ? 'Published'
                  : 'Hidden'}
            </small>
            {row.lines.length > 0 && (
              <button className="text-button" onClick={() => open()}>
                Review orders ({row.lines.length})
              </button>
            )}
          </div>
        </div>
      </td>
      <td data-label="Set of">
        <button
          className="pack-tag"
          disabled={busy || row.missingFromCatalogue}
          aria-label={'Edit Set of for ' + title}
          onClick={() => open(true)}
        >
          Set of {link.packSize ?? 1} <Icon name="edit" />
        </button>
      </td>
      <td data-label="Observed stock" className="observed-cell">
        <strong>{row.missingFromCatalogue ? '-' : (p.quantity ?? '-')}</strong>
        <small>
          {row.missingFromCatalogue
            ? 'Unavailable'
            : p.quantity === null
              ? 'Visibility only'
              : 'Shop quantity'}
        </small>
        {data?.catalogueCheckedAt && !row.missingFromCatalogue && (
          <small>{formatDateTime(data.catalogueCheckedAt)}</small>
        )}
      </td>
      <td data-label="Proposed stock" className="proposed-cell">
        {row.missingFromCatalogue ? '-' : (link.draft?.quantity ?? quantity ?? '-')}{' '}
        <small>
          {row.draftProblem
            ? 'Blocked - ' + row.draftProblem
            : row.missingFromCatalogue
              ? 'Unavailable'
              : link.draft
                ? link.draft.kind === 'zero'
                  ? 'Manual zero'
                  : link.draft.kind === 'resume'
                    ? 'Resume draft'
                    : 'Saved proposal'
                : row.available === null
                  ? 'Unavailable'
                  : row.usingSaved
                    ? 'Using saved inputs'
                    : quantity !== row.available
                      ? 'Advertised quantity'
                      : 'Sellable sets'}
        </small>{' '}
        {!row.missingFromCatalogue &&
          row.available !== null &&
          quantity !== row.available &&
          !row.draftProblem &&
          link.draft?.kind !== 'zero' && (
            <small>
              {row.available} complete {row.available === 1 ? 'set' : 'sets'} available
            </small>
          )}
      </td>
      <td data-label="Policy & automation">
        {['Hold', 'Clear', 'Pause'].includes(row.action) && <small>{row.reason}</small>}
        {row.missingFromCatalogue ? (
          <button className="text-button" onClick={() => open()}>
            Review mapping
          </button>
        ) : link.paused ? (
          <ResumeSyncButton
            sku={title}
            location=""
            disabled={busy}
            onResume={() => {
              if (link.error === 'Paused by owner.' || link.error?.startsWith('Manual zero.'))
                void run('draft', { kind: 'resume', ids: [String(p.id)] });
              else open();
            }}
          />
        ) : (
          <>
            <span className={'od-state od-' + row.action}>
              {data?.enabled ? labels[row.action] : 'Updates paused'}
            </span>
            <button
              className="automation-button"
              disabled={busy}
              onClick={() => void run('pause', identity)}
            >
              <Icon name="pause" />
              Pause automation
            </button>
          </>
        )}
      </td>
      <td>
        <details className="row-menu" name="inventory-row-actions">
          <summary aria-label={'Actions for ' + title}>•••</summary>
          <div>
            <button
              disabled={busy || disableReview || !link.draft}
              onClick={(e) => {
                e.currentTarget.closest('details')?.removeAttribute('open');
                review();
              }}
            >
              Review proposal
            </button>
            <button
              onClick={(e) => {
                e.currentTarget.closest('details')?.removeAttribute('open');
                open();
              }}
            >
              View details
            </button>
            <button
              onClick={(e) => {
                e.currentTarget.closest('details')?.removeAttribute('open');
                showHistory(true);
              }}
            >
              View history
            </button>
            <button
              className="text-danger"
              disabled={busy || !link.paused}
              title={
                link.paused ? 'Remove mapping' : 'Pause automation before removing this mapping.'
              }
              onClick={(e) => {
                e.currentTarget.closest('details')?.removeAttribute('open');
                if (
                  window.confirm(
                    'Remove this mapping? The shop will keep its current quantity and visibility.',
                  )
                )
                  void run('unlink', identity);
              }}
            >
              Remove mapping
            </button>
          </div>
        </details>
        {historyOpen && (
          <Modal title="Listing history" onClose={() => showHistory(false)}>
            <p className="modal-intro">
              {p.name} - {title} - {data?.host}
            </p>
            <ListingHistory history={data?.history ?? []} productId={p.id} />
            <div className="modal-actions">
              <button className="button secondary" onClick={() => showHistory(false)}>
                Close
              </button>
            </div>
          </Modal>
        )}
      </td>
    </tr>
  );
}
