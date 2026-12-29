import { useViewer } from '../viewer.js';
import { MarketplaceLogo } from '../MarketplaceSeller.js';
import { marketplaceBrand, marketplaceName } from '../../shared/marketplaces.js';
import { useEffect, useRef, useState } from 'react';
import type { CalculationResult, Review, Snapshot } from '../../shared/contracts.js';
import type {
  MarketplaceAccount,
  MarketplaceApplyResult,
  MarketplaceChange,
  MarketplaceListingStatus,
  MarketplaceListingView,
  MarketplacePage,
} from '../../shared/marketplace-contracts.js';
import { isKnownMarketplaceLocationStatus } from '../../shared/marketplace-contracts.js';
import { errorMessage, requestJson } from '../api.js';
import { CheckTime, Icon, ResumeSyncButton } from '../components.js';
import { formatDateTime as time, formatRemainingSales } from '../format.js';
import { marketplaceApi } from '../marketplace-api.js';
import { MarketplaceAccountForm } from './MarketplaceAccountForm.js';
import { OdooAccount } from './OdooScreen.js';
import { OdooListings } from './OdooListings.js';
import type { ShopSummary } from '../../shared/odoo.js';
import { MarketplaceStockRecovery, StockRecoveryAction } from './MarketplaceStockRecovery.js';
import {
  MarketplaceListingEditor,
  changeLabel,
  type MarketplaceEditorTarget,
} from './MarketplaceListingEditor.js';

const statuses: Array<{ value: MarketplaceListingStatus | ''; label: string }> = [
  { value: '', label: 'All statuses' },
  { value: 'ACTIVE', label: 'Active' },
  { value: 'INACTIVE', label: 'Inactive' },
  { value: 'READY_FOR_ACTIVATION', label: 'Ready for activation' },
  { value: 'ARCHIVED', label: 'Archived' },
  { value: 'INACTIVATED_BY_FLIPKART', label: 'Inactivated by Flipkart' },
];
const connectionLabels = {
  'not-configured': 'Not configured',
  verified: 'Credentials verified',
  'needs-attention': 'Needs attention',
  unavailable: 'Unavailable',
};
const money = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 2,
});

export type MarketplaceInventoryTarget = { accountId: string } & (
  { review: Review } | { companyId: string; listingId: string; sku: string; location: string }
);
type OpenInventory = (
  target: MarketplaceInventoryTarget,
  stillOpen?: () => boolean,
) => void | Promise<void>;

export function MarketplacesScreen({
  mode,
  accountChecks,
  odoo,
  active = true,
  onOpenInventory,
}: {
  mode: Snapshot['mode'];
  accountChecks?: Snapshot['accounts'];
  odoo?: {
    state: Snapshot;
    companyId: string;
    onChange: () => void;
    onOpenInventory: (shop: ShopSummary) => void;
  };
  active?: boolean;
  onOpenInventory: OpenInventory;
}) {
  const viewer = useViewer();
  const [accounts, setAccounts] = useState<MarketplaceAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [shopHost, setShopHost] = useState<string | null>(null);
  const [form, setForm] = useState<'add' | 'odoo' | MarketplaceAccount | null>(null);
  const [imports, setImports] = useState<Record<string, ListingImport>>({});
  const importing = useRef(new Set<string>());
  const updatesDuringAccountRead = useRef<Map<string, MarketplaceAccount> | null>(null);
  // A background connection check or listing import can finish while this screen is open.
  const savedAccountChecks = JSON.stringify(
    accountChecks?.map((account) => [
      account.id,
      account.lastRefreshedAt,
      account.lastRefreshFailed,
      account.connectionCheckedAt,
      account.connectionCheckFailed,
    ]),
  );
  useEffect(() => {
    if (!active) {
      setLoading(true);
      setError('');
      setSelected(null);
      setShopHost(null);
      setForm(null);
      return;
    }
    const controller = new AbortController();
    const newerAccounts = new Map<string, MarketplaceAccount>();
    updatesDuringAccountRead.current = newerAccounts;
    setError('');
    void marketplaceApi
      .accounts(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        const merged = new Map(result.accounts.map((account) => [account.id, account]));
        for (const [id, account] of newerAccounts) merged.set(id, account);
        setAccounts([...merged.values()]);
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(failure));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          updatesDuringAccountRead.current = null;
          setLoading(false);
        }
      });
    return () => {
      controller.abort();
      updatesDuringAccountRead.current = null;
    };
  }, [loadAttempt, active, savedAccountChecks]);
  function updateAccount(account: MarketplaceAccount) {
    updatesDuringAccountRead.current?.set(account.id, account);
    setAccounts((current) =>
      current.some((item) => item.id === account.id)
        ? current.map((item) => (item.id === account.id ? account : item))
        : [...current, account],
    );
  }
  const account = accounts.find((item) => item.id === selected);
  const shops = odoo?.state.shops ?? [];
  const shop = shops.find((item) => item.host === shopHost);
  async function refreshListings(id: string, lastSuccess: string | null) {
    if (importing.current.has(id)) return;
    importing.current.add(id);
    setImports((current) => ({
      ...current,
      [id]: { revision: current[id]?.revision ?? 0, pending: true },
    }));
    try {
      const result = await marketplaceApi.refresh(id);
      updateAccount(result.account);
      setImports((current) => ({
        ...current,
        [id]: { revision: current[id].revision + 1, pending: false },
      }));
    } catch (failure) {
      setImports((current) => ({
        ...current,
        [id]: {
          ...current[id],
          pending: false,
          error: { message: errorMessage(failure), lastSuccess },
        },
      }));
    } finally {
      importing.current.delete(id);
    }
  }
  if (!active) return null;
  return (
    <section className="marketplaces-screen">
      {shop && odoo ? (
        <OdooListings
          key={shop.host}
          shop={shop}
          companyName={odoo.state.companies.find((company) => company.id === shop.companyId)?.name}
          demo={mode === 'demo'}
          readOnly={viewer || !!odoo.state.hostedReadOnly}
          onBack={() => setShopHost(null)}
          onOpenInventory={() => odoo.onOpenInventory(shop)}
        />
      ) : account ? (
        <MarketplaceListings
          key={account.id}
          account={account}
          demo={mode === 'demo'}
          onBack={() => setSelected(null)}
          catalogueImport={imports[account.id]}
          onRefresh={(lastSuccess) => void refreshListings(account.id, lastSuccess)}
          onOpenInventory={onOpenInventory}
        />
      ) : (
        <>
          <div className="page-heading">
            <div>
              <h1>Marketplaces</h1>
              <p>Browse listings and manage marketplace accounts</p>
            </div>
            <button
              className={accounts.length || shops.length ? 'button secondary' : 'button primary'}
              disabled={viewer || loading}
              onClick={() => setForm('add')}
            >
              <Icon name="plus" />
              Add account
            </button>
          </div>
          {loading && <p role="status">Loading marketplace accounts…</p>}
          {error && (
            <div className="message error" role="alert">
              <span>{error}</span>
              <button
                className="button secondary"
                onClick={() => {
                  setLoading(accounts.length === 0);
                  setLoadAttempt((value) => value + 1);
                }}
              >
                Retry accounts
              </button>
            </div>
          )}
          {!loading && !error && !accounts.length && !shops.length && (
            <div className="panel marketplace-empty">
              <Icon name="box" />
              <h2>Add your first marketplace account</h2>
              <p>Add a seller account to view its listings. A Tally company is not required.</p>
            </div>
          )}
          <div className="marketplace-account-grid">
            {odoo &&
              shops.map((item) => (
                <OdooAccount
                  key={item.host}
                  host={item.host}
                  state={odoo.state}
                  companyId={item.companyId}
                  onChange={odoo.onChange}
                  onOpen={() => setShopHost(item.host)}
                />
              ))}
            {!loading &&
              accounts.map((item) => (
                <MarketplaceAccountRow
                  key={item.id}
                  account={item}
                  demo={mode === 'demo'}
                  onOpen={() => setSelected(item.id)}
                  onCredentials={() => setForm(item)}
                  onUpdated={updateAccount}
                />
              ))}
          </div>
        </>
      )}
      {form === 'odoo'
        ? odoo && (
            <OdooAccount
              state={odoo.state}
              companyId={odoo.companyId}
              onChange={odoo.onChange}
              close={() => setForm(null)}
            />
          )
        : form && (
            <MarketplaceAccountForm
              onOdoo={odoo && !viewer ? () => setForm('odoo') : undefined}
              account={form === 'add' ? undefined : form}
              demo={mode === 'demo'}
              onClose={() => setForm(null)}
              onSaved={(next) => {
                updateAccount(next);
                setForm(null);
              }}
            />
          )}
    </section>
  );
}

function MarketplaceAccountRow({
  account,
  demo,
  onOpen,
  onCredentials,
  onUpdated,
}: {
  account: MarketplaceAccount;
  demo: boolean;
  onOpen: () => void;
  onCredentials: () => void;
  onUpdated: (account: MarketplaceAccount) => void;
}) {
  const viewer = useViewer();
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const running = useRef(false);
  async function connect(action: 'check' | 'disconnect') {
    if (running.current) return;
    running.current = true;
    setPending(action);
    setError('');
    try {
      onUpdated(await marketplaceApi.connection({ accountId: account.id, action }));
    } catch (failure) {
      setError(errorMessage(failure));
      if (action === 'check') {
        // A failed credential check can still have a recorded time. Read the
        // saved result without retrying authorization or guessing a browser time.
        try {
          const saved = (await marketplaceApi.accounts()).accounts.find(
            (row) => row.id === account.id,
          );
          if (saved) onUpdated(saved);
        } catch {
          // The connection error stays visible with the last known result.
        }
      }
    } finally {
      setPending('');
      running.current = false;
    }
  }
  return (
    <article className="panel marketplace-account" aria-label={account.name} aria-busy={!!pending}>
      <header className="account-overview">
        <MarketplaceLogo marketplace={account.marketplace} size={24} />
        <div>
          <h2>{account.name}</h2>
          <small>{marketplaceName(account.marketplace)}</small>
        </div>
        <span
          className={
            'check-indicator ' + (account.connection.state === 'verified' ? 'is-ok' : 'is-warning')
          }
        >
          {demo ? 'Sample account' : connectionLabels[account.connection.state]}
        </span>
        <button className="button primary marketplace-open" onClick={onOpen}>
          Open listings <Icon name="arrow" />
        </button>
      </header>
      {(demo || account.connection.state !== 'verified' || !account.catalogOwnershipVerified) && (
        <p>{account.connection.message}</p>
      )}
      {account.catalogImportError && (
        <p className="marketplace-error" role="alert">
          {account.catalogImportError} Choose Open listings, then Refresh listings to retry.
        </p>
      )}
      <div className="account-receipts">
        <dl>
          <div>
            <dt>Seller identity</dt>
            <dd>
              {account.sellerId ??
                (account.catalogOwnershipVerified
                  ? `Listing ownership verified · ${marketplaceName(account.marketplace)} did not supply a seller ID`
                  : 'Not yet verified')}
            </dd>
          </div>
        </dl>
        <div className="source-check-times">
          {!demo && (
            <CheckTime
              source={`${marketplaceName(account.marketplace)} connection`}
              action="Last checked"
              at={account.connection.checkedAt}
              failed={account.connectionCheckFailed}
            />
          )}
          <CheckTime
            source={`${marketplaceName(account.marketplace)} listings (${account.name})`}
            action="Last refreshed"
            at={account.lastRefreshedAt}
            failed={account.lastRefreshFailed}
          />
        </div>
      </div>
      {error && (
        <p className="marketplace-error" role="alert">
          {error}
        </p>
      )}
      <div className="marketplace-account-actions">
        <button
          className="text-button"
          disabled={viewer || !!pending || demo}
          onClick={() => void connect('check')}
        >
          <Icon name="refresh" /> {pending === 'check' ? 'Checking…' : 'Check connection'}
        </button>
        {!demo && (
          <button className="text-button" disabled={viewer || !!pending} onClick={onCredentials}>
            Update credentials
          </button>
        )}
        <button
          className="text-button text-danger"
          disabled={viewer || !!pending || demo}
          onClick={() => void connect('disconnect')}
        >
          {pending === 'disconnect' ? 'Disconnecting…' : 'Disconnect locally'}
        </button>
      </div>
    </article>
  );
}

type ListingImport = {
  pending: boolean;
  revision: number;
  error?: { message: string; lastSuccess: string | null };
};

function MarketplaceListings({
  account,
  demo,
  onBack,
  catalogueImport,
  onRefresh,
  onOpenInventory,
}: {
  account: MarketplaceAccount;
  demo: boolean;
  onBack: () => void;
  catalogueImport?: ListingImport;
  onRefresh: (lastSuccess: string | null) => void;
  onOpenInventory: OpenInventory;
}) {
  const [searchText, setSearchText] = useState('');
  const [query, setQuery] = useState<{
    search: string;
    status: MarketplaceListingStatus | '';
    page: number;
  }>({ search: '', status: '', page: 1 });
  const viewer = useViewer();
  const [data, setData] = useState<MarketplacePage | null>(null);
  const importRevision = catalogueImport?.revision ?? 0;
  const [loadedRevision, setLoadedRevision] = useState(importRevision);
  const [readError, setReadError] = useState('');
  const lastSuccess =
    [account.lastRefreshedAt, data?.lastRefreshedAt]
      .filter((value): value is string => !!value)
      .sort()
      .at(-1) ?? null;
  const failure = catalogueImport?.error;
  const refreshError =
    failure && (!lastSuccess || lastSuccess <= (failure.lastSuccess ?? ''))
      ? failure.message
      : undefined;
  const [revision, setRevision] = useState(0);
  const [resultRevision, setResultRevision] = useState(0);
  const lastResultRevision = useRef(0);
  const [editor, setEditor] = useState<MarketplaceEditorTarget | null>(null);
  const [recovery, setRecovery] = useState<MarketplaceChange | null>(null);
  const [pendingListings, setPendingListings] = useState<string[]>([]);
  const [rowErrors, setRowErrors] = useState<
    Record<string, { message: string; uncertain: boolean }>
  >({});
  const brand = marketplaceBrand(account.marketplace);
  const provider = brand?.name;
  const alive = useRef(true);
  const request = useRef(0);
  const readInFlight = useRef(false);
  const initialRevision = useRef(importRevision);
  const searchInput = useRef<HTMLInputElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const generation = ++request.current;
    const checkingSavedResults = resultRevision !== lastResultRevision.current;
    lastResultRevision.current = resultRevision;
    readInFlight.current = true;
    if (!checkingSavedResults) setReadError('');
    void marketplaceApi
      .listings(account.id, query.search, query.status, query.page, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted && generation === request.current) {
          const lastPage = Math.max(1, Math.ceil(result.total / result.pageSize));
          if (query.page > lastPage) {
            setQuery((current) => ({ ...current, page: lastPage }));
            return;
          }
          setData(result);
          setLoadedRevision(importRevision);
          if (!checkingSavedResults) setRowErrors({});
        }
      })
      .catch((failure: unknown) => {
        if (!checkingSavedResults && !controller.signal.aborted && generation === request.current)
          setReadError(errorMessage(failure));
      })
      .finally(() => {
        if (!controller.signal.aborted && generation === request.current)
          readInFlight.current = false;
      });
    return () => controller.abort();
  }, [
    account.id,
    account.lastRefreshedAt,
    account.lastRefreshFailed,
    account.catalogOwnershipVerified,
    query,
    revision,
    importRevision,
    resultRevision,
  ]);
  const awaitingStock =
    !demo &&
    data?.changes.some(
      (change) =>
        change.edit.kind === 'stock' &&
        change.stockRequestFinality === 'completed' &&
        (change.state === 'checking' || change.state === 'uncertain') &&
        data.listings.some((listing) => listing.id === change.listingId),
    );
  useEffect(() => {
    if (!awaitingStock || pendingListings.length) return;
    // This endpoint reads the workspace. The server schedules the Flipkart check.
    const timer = setInterval(() => {
      if (!readInFlight.current) setResultRevision((value) => value + 1);
    }, 15_000);
    return () => clearInterval(timer);
  }, [awaitingStock, pendingListings.length]);
  function browse(next: typeof query) {
    // A different filter or page must not show rows from the previous selection.
    setData(null);
    setReadError('');
    setQuery(next);
  }
  function updateListing(listing: MarketplaceListingView) {
    if (!alive.current || listing.accountId !== account.id) return;
    request.current++;
    // Keep the current filters authoritative after invalidating their in-flight read.
    if (readInFlight.current) setRevision((value) => value + 1);
    setData(
      (current) =>
        current && {
          ...current,
          listings: current.listings.map((item) => (item.id === listing.id ? listing : item)),
        },
    );
  }
  function applyResult(result: MarketplaceApplyResult) {
    if (!alive.current || result.change.accountId !== account.id) return;
    // Older reads cannot replace an edit result that arrived while that read was in flight.
    updateListing(result.listing);
    setRowErrors((current) => {
      const next = { ...current };
      delete next[result.listing.id];
      return next;
    });
    setData(
      (current) =>
        current && {
          ...current,
          changes: [
            result.change,
            ...current.changes.filter((item) => item.id !== result.change.id),
          ],
        },
    );
  }
  function setListingPending(id: string, pending: boolean) {
    if (alive.current)
      setPendingListings((current) =>
        pending ? [...current, id] : current.filter((value) => value !== id),
      );
  }
  function openRecovery(change: MarketplaceChange) {
    setEditor(null);
    setRecovery(change);
  }
  const loading = !data && !readError;
  const refreshing = catalogueImport?.pending || (loadedRevision !== importRevision && !readError);
  const firstImport = refreshing && !data?.total && !data?.lastRefreshedAt;
  const refreshFailed =
    !!refreshError || (!!account.lastRefreshFailed && lastSuccess === account.lastRefreshedAt);
  const verifyBeforeEditing =
    !demo &&
    (refreshFailed ||
      account.catalogOwnershipVerified === false ||
      data?.catalogOwnershipVerified === false);
  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  return (
    <>
      <button className="text-button marketplace-back" onClick={onBack}>
        ← All marketplace accounts
      </button>
      <div className="page-heading heading-with-checks listing-heading">
        <div>
          <h1>{account.name}</h1>
          <p>
            All {marketplaceName(account.marketplace)} listings, including those without a Tally
            mapping
          </p>
        </div>
        <div className="marketplace-refresh-note">
          <span
            className={`badge ${account.connection.state === 'verified' ? 'badge-green' : 'badge-amber'}`}
          >
            {demo ? 'Sample simulation' : connectionLabels[account.connection.state]}
          </span>
        </div>
        <div className="source-check-times">
          <CheckTime
            source={`${marketplaceName(account.marketplace)} listings (${account.name})`}
            action="Last refreshed"
            at={lastSuccess}
            failed={refreshFailed}
          />
        </div>
        <button
          className="button secondary"
          ref={refreshButton}
          disabled={viewer || (loading && !refreshing)}
          aria-disabled={!!refreshing || loading}
          onClick={() => {
            if (!refreshing && !loading) onRefresh(lastSuccess);
          }}
        >
          <Icon name="refresh" className={refreshing ? 'spin' : ''} />
          {refreshing ? 'Refreshing listings…' : 'Refresh listings'}
        </button>
      </div>
      <span role="status" className="sr-only">
        {refreshing
          ? `Refreshing listings for ${account.name}.`
          : loadedRevision > initialRevision.current && !refreshError && !readError
            ? `Listings refreshed for ${account.name}.`
            : ''}
      </span>
      {!viewer && verifyBeforeEditing && !!data?.listings.length && (
        <p className="marketplace-help">
          Showing saved listings. Refresh this seller’s listings to verify access before editing or
          checking an update.
        </p>
      )}
      {refreshError && (
        <div className="message error" role="alert">
          <span>{refreshError}</span>
          <button
            className="button secondary"
            disabled={viewer || loading || !!refreshing}
            onClick={() => {
              refreshButton.current?.focus();
              onRefresh(lastSuccess);
            }}
          >
            Retry refresh
          </button>
        </div>
      )}
      <section className="panel marketplace-listings" aria-label="Marketplace listings">
        <div className="marketplace-filters">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              browse({ ...query, search: searchText.trim(), page: 1 });
            }}
          >
            <label className="search-input">
              <Icon name="search" />
              <input
                aria-label="Search marketplace listings"
                ref={searchInput}
                placeholder="Search title, SKU or product ID"
                value={searchText}
                onChange={(event) => setSearchText(event.target.value)}
              />
            </label>
            <button className="button secondary" type="submit">
              Search
            </button>
          </form>
          <label className="marketplace-status-filter">
            <span>Status</span>
            <select
              aria-label="Listing status"
              value={query.status}
              onChange={(event) =>
                browse({
                  ...query,
                  status: event.target.value as MarketplaceListingStatus | '',
                  page: 1,
                })
              }
            >
              {statuses.map((status) => (
                <option key={status.value} value={status.value}>
                  {status.label}
                </option>
              ))}
            </select>
          </label>
          {data && !firstImport && (
            <span>
              {data.total} matching listing{data.total === 1 ? '' : 's'}
            </span>
          )}
        </div>
        {readError && (
          <div className="message error" role="alert">
            <span>
              {readError}
              {data && ' Showing the last loaded listings.'}
            </span>
            <button
              className="button secondary"
              onClick={() => {
                (data ? refreshButton : searchInput).current?.focus({ preventScroll: true });
                setRevision((value) => value + 1);
              }}
            >
              Retry listings
            </button>
          </div>
        )}
        {!loading &&
          !firstImport &&
          (query.status === 'INACTIVE' ||
            data?.listings.some((listing) => listing.status === 'INACTIVE')) && (
            <p>
              Flipkart marks both blocked listings and listings awaiting reactivation as Inactive.
              Check My Listings in Seller Hub for the reason and next steps.
            </p>
          )}
        {loading || firstImport ? (
          <p className="marketplace-loading" role="status">
            Loading listings…
          </p>
        ) : data?.listings.length ? (
          <div className="marketplace-table-scroll">
            <table className="marketplace-table">
              <thead>
                <tr>
                  <th>Product</th>
                  <th>{provider ?? 'Listing'} status</th>
                  <th>MRP</th>
                  <th>Selling price</th>
                  <th>Shipping packages</th>
                  <th>Stock by location</th>
                  <th>Settlement</th>
                </tr>
              </thead>
              <tbody>
                {data.listings.map((listing) => (
                  <MarketplaceListingRow
                    marketplace={account.marketplace}
                    verifyBeforeEditing={viewer || verifyBeforeEditing}
                    key={listing.id}
                    listing={listing}
                    changes={data.changes.filter((change) => change.listingId === listing.id)}
                    pending={pendingListings.includes(listing.id)}
                    failure={rowErrors[listing.id]}
                    onReload={() => setRevision((value) => value + 1)}
                    onOpenInventory={onOpenInventory}
                    onEdit={setEditor}
                    onResult={applyResult}
                    onReviewRecovery={openRecovery}
                  />
                ))}
              </tbody>
            </table>
          </div>
        ) : data ? (
          <div className="marketplace-empty">
            <h2>No listings to show</h2>
            <p>
              {query.search || query.status
                ? 'Try a different search or status filter.'
                : 'Refresh listings to load this seller account’s marketplace catalogue.'}
            </p>
          </div>
        ) : null}
        {data && !firstImport && (
          <div className="table-footer">
            <span>{demo ? 'Sample simulation' : 'Marketplace edits apply individually'}</span>
            <div className="marketplace-pagination">
              <button
                className="button secondary"
                disabled={data.page <= 1}
                onClick={() => browse({ ...query, page: data.page - 1 })}
              >
                Previous
              </button>
              <span>
                Page {data.page} of {totalPages}
              </span>
              <button
                className="button secondary"
                disabled={data.page >= totalPages}
                onClick={() => browse({ ...query, page: data.page + 1 })}
              >
                Next
              </button>
            </div>
          </div>
        )}
      </section>
      {editor && (
        <MarketplaceListingEditor
          account={account}
          verifyBeforeEditing={verifyBeforeEditing}
          savedChanges={data?.changes}
          savedListing={data?.listings.find((listing) => listing.id === editor.listing.id)}
          target={editor}
          demo={demo}
          onResult={applyResult}
          onReviewRecovery={openRecovery}
          onClose={() => setEditor(null)}
          onOpenInventory={(companyId, listingId, location, stillOpen) =>
            onOpenInventory(
              { companyId, accountId: account.id, listingId, sku: editor.listing.sku, location },
              stillOpen,
            )
          }
          onPolicyUpdated={updateListing}
          onFailure={(message, uncertain) => {
            if (alive.current)
              setRowErrors((current) => ({
                ...current,
                [editor.listing.id]: { message, uncertain },
              }));
          }}
          onPending={(pending) => setListingPending(editor.listing.id, pending)}
        />
      )}
      {recovery && (
        <MarketplaceStockRecovery
          key={recovery.id}
          change={recovery}
          account={account}
          onClose={() => setRecovery(null)}
          onResult={applyResult}
          onPending={(pending) => setListingPending(recovery.listingId, pending)}
          onReload={() => {
            if (alive.current) setRevision((value) => value + 1);
          }}
        />
      )}
    </>
  );
}

function MarketplaceListingRow({
  marketplace,
  verifyBeforeEditing,
  listing,
  changes,
  pending,
  failure,
  onReload,
  onOpenInventory,
  onEdit,
  onResult,
  onReviewRecovery,
}: {
  marketplace: MarketplaceAccount['marketplace'];
  verifyBeforeEditing: boolean;
  listing: MarketplaceListingView;
  changes: MarketplaceChange[];
  pending: boolean;
  failure?: { message: string; uncertain: boolean };
  onReload: () => void;
  onOpenInventory: OpenInventory;
  onEdit: (target: MarketplaceEditorTarget) => void;
  onResult: (result: MarketplaceApplyResult) => void;
  onReviewRecovery: (change: MarketplaceChange) => void;
}) {
  const viewer = useViewer();
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const [resuming, setResuming] = useState(false);
  const reviewRequest = useRef<AbortController | null>(null);
  useEffect(() => () => reviewRequest.current?.abort(), []);
  const unresolved = changes.find((change) =>
    ['pending', 'sending', 'checking', 'uncertain'].includes(change.state),
  );
  const latest =
    unresolved ?? [...changes].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  const brand = marketplaceBrand(marketplace);
  const provider = brand?.name;
  async function resume(policy: MarketplaceListingView['stockPolicies'][number]) {
    if (resuming || !policy.companyId) return;
    setResuming(true);
    setError('');
    try {
      const result = await requestJson<CalculationResult>('/pause', {
        companyId: policy.companyId,
        listingIds: [policy.listingId],
        listingVersion: policy.listingVersion,
        paused: false,
      });
      const row = result.calculation.find((entry) => entry.listingId === policy.listingId);
      if (
        row?.status === 'blocked' &&
        !result.listings.some((entry) => entry.id === policy.listingId && entry.proposalIssue)
      )
        setError(row.reason ?? 'Could not prepare a resume proposal.');
      onReload();
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setResuming(false);
    }
  }
  async function reviewResume(policy: MarketplaceListingView['stockPolicies'][number]) {
    if (resuming || !policy.companyId) return;
    const controller = new AbortController();
    reviewRequest.current = controller;
    setResuming(true);
    setError('');
    try {
      const review = await requestJson<Review>(
        '/review',
        {
          companyId: policy.companyId,
          listingIds: [policy.listingId],
        },
        controller.signal,
      );
      if (!controller.signal.aborted)
        await onOpenInventory({ accountId: listing.accountId, review });
    } catch (failure) {
      if (!controller.signal.aborted) setError(errorMessage(failure));
    } finally {
      setResuming(false);
    }
  }
  async function openStockSetup(
    policy: MarketplaceListingView['stockPolicies'][number],
    trigger: HTMLButtonElement,
  ) {
    if (resuming || !policy.companyId) return;
    setError('');
    setResuming(true);
    try {
      await onOpenInventory(
        {
          companyId: policy.companyId,
          accountId: listing.accountId,
          listingId: policy.listingId,
          sku: listing.sku,
          location: policy.locationId,
        },
        () => trigger.isConnected,
      );
    } catch (failure) {
      if (trigger.isConnected) setError(errorMessage(failure));
    } finally {
      setResuming(false);
    }
  }
  async function reconcile() {
    if (!unresolved || checking) return;
    setChecking(true);
    setError('');
    try {
      onResult(await marketplaceApi.reconcile(listing.accountId, unresolved.id));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setChecking(false);
    }
  }
  return (
    <>
      <tr>
        <td>
          <div className="marketplace-product">
            {listing.imageUrl ? <img src={listing.imageUrl} alt="" loading="lazy" /> : null}
            <div>
              <strong>{listing.title}</strong>
              <span>{listing.sku}</span>
              <small>Product: {listing.productId}</small>
              <small>
                {listing.observedAt
                  ? `Observed: ${time(listing.observedAt)}`
                  : 'Refresh required: no current observation'}
              </small>
            </div>
          </div>
          {pending && (
            <p className="marketplace-result" role="status">
              Applying…
            </p>
          )}
          {latest && !pending && (
            <div className={`marketplace-result result-${latest.state}`} role="status">
              <strong>{changeLabel(latest)}</strong>
              <span>{latest.message}</span>
              {unresolved && (
                <>
                  <button
                    className="text-button"
                    disabled={checking || verifyBeforeEditing}
                    onClick={() => void reconcile()}
                  >
                    {checking ? 'Checking result…' : 'Check result'}
                  </button>
                  <StockRecoveryAction
                    provider={provider}
                    change={unresolved}
                    disabled={checking || verifyBeforeEditing}
                    onReview={onReviewRecovery}
                  />
                </>
              )}
            </div>
          )}
          {error && (
            <p className="marketplace-error" role="alert">
              {error}{' '}
              <button
                className="text-button"
                onClick={() => {
                  setError('');
                  onReload();
                }}
              >
                Reload listings
              </button>
            </p>
          )}
          {failure && (
            <div className="marketplace-error" role="alert">
              <p>{failure.message}</p>
              {failure.uncertain && (
                <button className="text-button" onClick={onReload}>
                  Reload saved result
                </button>
              )}
            </div>
          )}
        </td>
        <td data-label={`${provider ?? 'Listing'} status`}>
          <span className={`badge ${listing.status === 'ACTIVE' ? 'badge-green' : 'badge-amber'}`}>
            {statuses.find((status) => status.value === listing.status)?.label ?? listing.status}
          </span>
        </td>
        {(['mrp', 'sellingPrice'] as const).map((field) => (
          <td key={field} data-label={field === 'mrp' ? 'MRP' : 'Selling price'}>
            <button
              className="marketplace-value"
              disabled={
                verifyBeforeEditing ||
                !!unresolved ||
                pending ||
                resuming ||
                !!failure?.uncertain ||
                !listing.observedAt
              }
              aria-label={`Edit ${field === 'mrp' ? 'MRP' : 'selling price'} for ${listing.sku}`}
              onClick={() => onEdit({ listing, kind: 'price', field })}
            >
              <span>{listing[field] == null ? 'Not available' : money.format(listing[field])}</span>
              <Icon name="edit" />
            </button>
          </td>
        ))}
        <td data-label="Shipping packages">
          {listing.observedAt && listing.packageCount != null
            ? listing.packageCount
            : 'Unavailable'}
        </td>
        <td data-label="Stock by location">
          <div className="marketplace-locations">
            {listing.locations.length === 0 && (
              <span>
                {provider ?? 'The marketplace'} supplied no stock location for this listing.
              </span>
            )}
            {listing.locations.map((location) => {
              const stockVerified =
                isKnownMarketplaceLocationStatus(location.status) && location.quantity !== null;
              const policy = listing.stockPolicies.find((item) => item.locationId === location.id);
              return (
                <div key={location.id}>
                  <div className="location-quantity">
                    <button
                      className="marketplace-value"
                      disabled={
                        verifyBeforeEditing ||
                        !!unresolved ||
                        pending ||
                        resuming ||
                        !!failure?.uncertain ||
                        !listing.observedAt ||
                        !stockVerified
                      }
                      aria-label={`Edit stock for ${listing.sku} at ${location.id}`}
                      onClick={() => onEdit({ listing, kind: 'stock', locationId: location.id })}
                    >
                      <strong>{location.quantity ?? 'Not available'}</strong>
                      <Icon name="edit" />
                    </button>
                    <span>
                      {policy?.companyName ?? 'Not mapped to Tally'}
                      {policy?.policy === 'limited' &&
                        ` · ${formatRemainingSales(policy.remaining)}`}
                    </span>
                  </div>
                  {location.id.length > 20 && listing.locations.length === 1 ? (
                    <details className="location-id">
                      <summary title={location.id}>
                        {location.id.slice(0, 6)}…{location.id.slice(-6)} · {location.status}
                      </summary>
                      {location.id}
                    </details>
                  ) : (
                    <small>
                      {location.id} · {location.status}
                    </small>
                  )}
                  {!stockVerified && (
                    <small>
                      Refresh listings to verify this pickup location before editing stock.
                    </small>
                  )}
                  {policy?.billingOnly ? (
                    <>
                      <small>Billing only</small>
                      <button
                        className="text-button"
                        disabled={viewer || pending || checking || resuming}
                        aria-label={`Set up stock sync in Inventory for ${listing.sku} at ${location.id}`}
                        onClick={(event) => void openStockSetup(policy, event.currentTarget)}
                      >
                        Set up stock sync in Inventory
                      </button>
                    </>
                  ) : policy?.paused && policy.companyId ? (
                    <ResumeSyncButton
                      sku={listing.sku}
                      location={location.id}
                      disabled={viewer || pending || checking || resuming}
                      onResume={() => void resume(policy)}
                    />
                  ) : (
                    policy && (
                      <small>
                        Stockbridge ·{' '}
                        {policy.automationStatus ??
                          (policy.paused ? 'Paused' : 'Status unavailable')}
                      </small>
                    )
                  )}
                  {!policy?.billingOnly &&
                  !policy?.proposalIssue &&
                  policy?.paused &&
                  policy.resumeQuantity != null &&
                  policy.companyId ? (
                    <>
                      <small>Proposed stock on resume: {policy.resumeQuantity}</small>
                      <button
                        className="text-button"
                        disabled={viewer || pending || checking || resuming}
                        aria-label={`Review changes for ${listing.sku} at ${location.id}`}
                        onClick={() => void reviewResume(policy)}
                      >
                        Review changes
                      </button>
                    </>
                  ) : null}
                </div>
              );
            })}
          </div>
        </td>
        <td data-label="Settlement">
          {brand && (
            <>
              <a className="text-button" href={brand.sellerHub} target="_blank" rel="noreferrer">
                Open in {brand.name} ↗
              </a>
              <small className="marketplace-help">View settlement in Seller Hub</small>
            </>
          )}
        </td>
      </tr>
      {listing.locations.map((location) => {
        const policy = listing.stockPolicies.find((item) => item.locationId === location.id);
        if (!policy?.proposalIssue || policy.billingOnly) return null;
        return (
          <tr key={location.id} className="listing-issue">
            <td colSpan={7}>
              <div role="status" className="review-warning">
                <strong>
                  {listing.sku} · {location.id} · Stock unverified
                </strong>
                <div>
                  Last calculation could not verify stock. {policy.proposalIssue}{' '}
                  {policy.paused
                    ? 'Choose Resume sync to retry.'
                    : 'Use Calculate in Inventory to retry.'}
                </div>
              </div>
            </td>
          </tr>
        );
      })}
    </>
  );
}
