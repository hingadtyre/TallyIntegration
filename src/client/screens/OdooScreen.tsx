import { useEffect, useRef, useState } from 'react';
import type { Snapshot, StockItem } from '../../shared/contracts.js';
import { shopHostname, type ShopDashboard, type ShopRow } from '../../shared/odoo.js';
import { requestJson, errorMessage } from '../api.js';
import { formatDateTime } from '../format.js';
import { ListingPicker } from './MappingListingPicker.js';
import {
  MappingModal,
  EmptyMappingActions,
  PackSizeInput,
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
type Run = (action: string, data?: object) => Promise<boolean>;
function Detail({
  history = [],
  row,
  state,
  companyId,
  run,
  busy,
  enabled,
  close,
  initial,
}: {
  history?: ShopDashboard['history'];
  row: ShopRow;
  state: Snapshot;
  companyId: string;
  run: Run;
  busy: boolean;
  enabled: boolean;
  close: () => void;
  initial?: string;
}) {
  const { link, product: p } = row;
  const [selected, select] = useState(link?.itemId ?? initial ?? '');
  const [pack, setPack] = useState(String(link?.packSize ?? 1));
  const [confirmed, confirmMapping] = useState(false);
  const items = rankOptions(
    state.items.filter((i) => i.companyId === companyId),
    p.name,
  );
  const item = items.find((i) => i.id === selected);
  const awaitingTally =
    !!state.companies.find((c) => c.id === companyId)?.stockIssue ||
    state.connectorUnavailable ||
    (state.hosted && state.connectorStatus !== 'online');
  const publication = row.missingFromCatalogue
    ? 'Missing from catalogue'
    : p.published
      ? 'Published'
      : 'Hidden';
  const validPack =
    Number.isSafeInteger(Number(pack)) && Number(pack) >= 1 && Number(pack) <= 1000000;
  const confirmation = (
    <MappingConfirmation
      checked={confirmed}
      disabled={busy || !item || !validPack}
      onChange={confirmMapping}
    >
      {' '}
      for{' '}
      <strong>
        {state.companies.find((company) => company.id === companyId)?.name ?? companyId}
      </strong>
      .{' '}
      {link
        ? 'Review and publish the calculated proposal to resume sync.'
        : enabled
          ? 'Stockbridge will check this listing at the next scheduled sync. If fresh Tally stock confirms zero complete sets, Stockbridge will unpublish it.'
          : 'Updates are off until you turn them on for this shop.'}
    </MappingConfirmation>
  );
  const identity = { id: p.id, edited: p.edited };
  const verify = async () => {
    if (
      item &&
      (await run(link ? 'resume' : 'link', {
        ...identity,
        packSize: Number(pack),
        itemId: item.id,
        itemName: item.name,
        unit: item.unit,
      }))
    )
      close();
  };
  const listingHistory = history.filter((h) => h.productId === p.id);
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
          {!!listingHistory.length && (
            <details>
              <summary>Listing history</summary>
              {listingHistory.map((h, i) => (
                <p key={i}>
                  {formatDateTime(h.at)} - {h.message}
                </p>
              ))}
            </details>
          )}
        </>
      )}
    </>
  );
  if (state.viewer)
    return (
      <div className="od-detail">
        <h3>{p.name}</h3>
        <p>
          Odoo #{p.id} - {p.reference || 'No reference'} - {publication}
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
      {(!initial || link) && (
        <div className="mapping-selected">
          <strong>{p.name}</strong>
          <p>
            Odoo #{p.id} - {p.reference || 'No reference'} - {publication}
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
          <p>{row.reason}</p>
        </>
      ) : (
        !initial && (
          <>
            <SearchablePicker
              label="Tally stock item"
              placeholder="Search by stock item name"
              options={items}
              selected={item}
              getId={(i) => i.id}
              getLabel={(i) => i.name}
              filterOptions={(options, q) =>
                options.filter((i) =>
                  q.split(/\s+/).every((w) => compact(i.name).includes(compact(w))),
                )
              }
              pageSize={30}
              renderOption={(i) => (
                <span>
                  {i.name} - {i.physical ?? '-'} {i.unit}
                </span>
              )}
              emptyMessage="No matching stock items"
              disabled={busy}
              onSelect={(id) => {
                select(id);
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
      {link && item && (
        <p>
          Stock observed {formatDateTime(item.observedAt)} - {item.physical ?? '-'} {item.unit} -{' '}
          {item.keepBackUnits} kept back
        </p>
      )}
      {!link && (
        <MappingPackFields item={item} busy={busy}>
          <PackSizeInput
            value={pack}
            onChange={(v) => {
              setPack(v);
              confirmMapping(false);
            }}
          />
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
      {(!link || link.paused) && (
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
            disabled={
              busy ||
              !item ||
              !confirmed ||
              !validPack ||
              (!p.published && !link?.hidden) ||
              !p.variant ||
              !p.unit ||
              !p.canPublish
            }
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
    const load = async () => {
      const id = seq.current;
      try {
        const value = await requestJson<ShopDashboard>('/odoo/status', { host, companyId });
        if (mounted && id === seq.current) {
          setData(value);
          setLoadError('');
        }
      } catch (e) {
        if (mounted && id === seq.current) setLoadError(errorMessage(e));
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

      return true;
    } catch (e) {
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
                      ? 'Also write complete sets to x_available_qty. This integer field must exist in Odoo.'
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
  const [search, find] = useState('');
  const [limit, more] = useState(50);
  if (!data) return <p>{error || 'Reading shop…'}</p>;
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
  const matches = unmatched.filter(
    (r) =>
      (!selection?.item || !r.link) &&
      search
        .split(/\s+/)
        .every((q) =>
          compact([r.product.id, r.product.name, r.product.reference].join(' ')).includes(
            compact(q),
          ),
        ),
  );
  const row = data.rows.find((r) => r.product.id === selection?.productId);
  const close = () => {
    if (!working) {
      find('');
      more(50);
      select();
    }
  };
  const problem = error || data.problem;
  const feedback = (
    <>
      {problem && (
        <p role="alert" className="message error">
          {problem}
        </p>
      )}
      {working && <p role="status">Working on {working}…</p>}
    </>
  );
  return (
    <div className="od-shop">
      {!selection && feedback}
      <div className="od-controls od-strip">
        <button
          className="text-button"
          onClick={() => {
            find('');
            more(50);
            select({});
          }}
        >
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
        <EditPack shop={shop} row={row} close={close} />
      ) : selection?.item && !row?.link ? (
        <MappingModal
          item={selection.item}
          companyName={owner?.name ?? companyId}
          onClose={close}
          busy={!!working}
        >
          {feedback}
          <OdooMapping
            key={selection.item.id}
            item={selection.item}
            state={state}
            shop={shop}
            close={close}
          />
        </MappingModal>
      ) : (
        selection && (
          <Modal
            title={
              row && state.viewer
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
              ) : row ? (
                <Detail
                  key={JSON.stringify([
                    row.product.id,
                    row.product.edited,
                    row.link?.itemId,
                    data.enabled,
                  ])}
                  row={row}
                  history={data.history}
                  state={state}
                  companyId={companyId}
                  run={run}
                  busy={busy}
                  enabled={data.enabled}
                  initial={selection.item?.id}
                  close={() => select()}
                />
              ) : (
                <>
                  {!state.viewer && <p>Choose a listing to map to a Tally stock item.</p>}
                  <label className="search-input">
                    <Icon name="search" />
                    <input
                      autoFocus
                      type="search"
                      aria-label="Find unmapped listing"
                      placeholder="Search name or reference"
                      value={search}
                      onChange={(e) => {
                        find(e.target.value);
                        more(50);
                      }}
                    />
                  </label>
                  {matches.slice(0, limit).map(({ product: p, link }) => (
                    <button
                      key={p.id}
                      className="od-line od-product"
                      onClick={() => {
                        find('');
                        select({ ...selection, productId: p.id });
                      }}
                    >
                      <span>
                        <strong>{p.name}</strong>
                        <small>
                          #{p.id} - {p.reference || 'No reference'} -{' '}
                          {p.published ? 'Published' : 'Hidden'}
                          {link ? ' - Tally item missing' : ''}
                        </small>
                      </span>
                      <Icon name="chevron" />
                    </button>
                  ))}
                  {!matches.length && <p>No matching listings.</p>}
                  {matches.length > limit && (
                    <button className="button secondary" onClick={() => more(limit + 50)}>
                      Show more
                    </button>
                  )}
                </>
              )}
            </div>
          </Modal>
        )
      )}
    </div>
  );
}
function OdooMapping({
  item,
  state,
  shop,
  close,
}: {
  item: StockItem;
  state: Snapshot;
  shop: Shop;
  close: () => void;
}) {
  const [selectedId, choose] = useState('');
  const { data, busy, run } = shop;
  if (!data) return null;
  const listings = data.rows
    .filter((r) => !r.link)
    .map((row) => ({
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
          busy={busy}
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
                <span>{l.row.product.published ? 'Published' : 'Unpublished'}</span>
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
      {selected ? (
        <Detail
          key={JSON.stringify([
            selected.id,
            selected.row.product.edited,
            item.id,
            item.unit,
            data.enabled,
          ])}
          row={selected.row}
          state={state}
          companyId={data.companyId}
          run={run}
          busy={busy}
          enabled={data.enabled}
          initial={item.id}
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
  const [discarded, discard] = useState<string[]>([]);
  const drafts = rows.filter((r) => r.link?.draft && !discarded.includes(r.link.draft.id));
  const tokens = drafts.map((r) => r.link!.draft!.id);
  return (
    <Modal
      title="Review changes"
      onClose={() => {
        if (!shop.working) close();
      }}
      wide
    >
      <p className="modal-intro">
        Review {drafts.length} Odoo {drafts.length === 1 ? 'listing' : 'listings'}. Publishing a
        manual zero hides the listing and pauses automatic updates until you resume sync.
      </p>
      {shop.error && (
        <p className="message error" role="alert">
          {shop.error}
        </p>
      )}
      {drafts.map((r) => {
        const l = r.link!;
        const d = l.draft!;
        return (
          <div key={d.id} className="od-line od-order">
            <div>
              <strong>{r.product.name}</strong>
              <p>
                {l.itemName} - Set of {d.packSize} - #{r.product.id}
              </p>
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
              disabled={shop.busy}
              onClick={async () => {
                if (await shop.run('discard', { tokens: [d.id] })) {
                  setConfirm(false);
                  discard([...discarded, d.id]);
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
        <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} />I
        confirm the reviewed Odoo changes.
      </label>
      <div className="modal-actions">
        <button className="button secondary" disabled={!!shop.working} onClick={close}>
          Cancel
        </button>
        <button
          className="button primary"
          disabled={!confirm || !tokens.length || shop.busy || !shop.data?.enabled}
          onClick={async () => {
            if (await shop.run('publish', { tokens })) close();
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
  const [value, set] = useState(String(previous));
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
      <PackSizeInput
        value={value}
        onChange={(v) => {
          set(v);
          confirm(false);
        }}
      />
      <label className="checkbox-label mapping-confirmation">
        <input type="checkbox" checked={confirmed} onChange={(e) => confirm(e.target.checked)} />I
        confirm the number of Tally units per sale. Automatic updates use complete sets.
      </label>
      {shop.error && (
        <p className="message error" role="alert">
          {shop.error}
        </p>
      )}
      <div className="modal-actions">
        <button className="button secondary" onClick={close}>
          Cancel
        </button>
        <button
          className="button primary"
          disabled={
            !confirmed ||
            shop.busy ||
            !Number.isSafeInteger(+value) ||
            +value < 1 ||
            +value === previous
          }
          onClick={async () => {
            if (
              await shop.run('pack', {
                previous,
                packSize: +value,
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
  row,
  shop,
  open,
  selected,
  toggle,
}: {
  row: ShopRow;
  shop: Shop;
  open: (edit?: boolean) => void;
  selected: boolean;
  toggle: () => void;
}) {
  const { product: p, link } = row;
  if (!link) return null;
  const { busy, run, data } = shop;
  const identity = { id: p.id, edited: p.edited };
  const title = (p.reference ? p.reference + ' - ' : '') + '#' + p.id;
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
              Odoo - {data?.host} -{' '}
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
          disabled={busy}
          aria-label={'Edit Set of for ' + title}
          onClick={() => open(true)}
        >
          Set of {link.packSize ?? 1} <Icon name="edit" />
        </button>
      </td>
      <td data-label="Observed stock" className="number-column">
        {row.missingFromCatalogue ? '—' : (p.quantity ?? '—')}
        <small>{p.quantity === null ? 'Visibility only' : 'Shop quantity'}</small>
      </td>
      <td data-label="Proposed stock">
        {row.missingFromCatalogue ? '—' : (link.draft?.quantity ?? row.available ?? '—')}
        <small>
          {row.missingFromCatalogue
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
                  : 'Sellable sets'}
        </small>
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
              onClick={(e) => {
                e.currentTarget.closest('details')?.removeAttribute('open');
                open();
              }}
            >
              View details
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
      </td>
    </tr>
  );
}
