import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { AutomationPreview } from '../../shared/automation.js';
import { billingOnlyMapping, reservationIssue } from '../../shared/contracts.js';
import type {
  CalculationRow,
  InventoryDraftAction,
  Listing,
  Review,
  Snapshot,
  StockItem,
} from '../../shared/contracts.js';
import {
  actionScope,
  inventoryGroups,
  inventoryReviewDraftIds,
  isLowStock,
  type StockView,
} from '../selectors.js';
import { CheckResult, Icon, Stat } from '../components.js';
import { InventoryAccountPicker, noMarketplace } from '../InventoryAccountPicker.js';
import { MarketplaceLogo, OdooLogo } from '../MarketplaceSeller.js';
import { formatCompanyStockIssue, tallyStockCheck } from '../format.js';
import type { Workspace } from '../useWorkspace.js';
import { ItemRows } from './InventoryTable.js';
import {
  InventoryTableControls,
  StockHeadings,
  useInventoryTable,
} from './InventoryTableControls.js';
import { HistoryDialog, RemoveMappingDialog, ReviewDialog } from './InventoryDialogs.js';
import { MappingDialog, unmappedListings } from './MappingDialog.js';
import { AutomationDialog } from './AutomationDialog.js';
import { CalculationFeedback } from './CalculationFeedback.js';
import { ReservationCheckResult } from './InventoryReservations.js';

import { OdooReview, OdooTools, useOdoo, type OdooSelection } from './OdooScreen.js';
interface InventoryScreenProps {
  shopHost: string;
  onAdd: () => void;
  searchMemory: { current: string };
  openAccounts?: () => void;
  initialProductId?: number;
  onOpenOrder?: (accountId: string, orderId: string) => void;
  initialReview?: Review | null;
  initialListing?: { listingId: string; sku: string } | null;
  openingCheck: { pending?: boolean; error?: string; startedAt?: string };
  active: boolean;
  state: Snapshot;
  companyId: string;
  accountId: string;
  sellerSelection?: string;
  workspace: Workspace;
  onAccountChange: (id: string) => boolean;
  onUnsavedChange: (unsaved: boolean) => void;
  onOpenConnections: () => void;
}

const sellerPickerId = 'inventory-seller-account';
const itemsPerPage = 50;
const expansionKey = 'stockbridge.inventory.listingsExpanded';

function initialExpansion() {
  try {
    return window.localStorage.getItem(expansionKey) !== 'false';
  } catch {
    return true;
  }
}

/** App keys this screen by company and seller so pending reviews stay in their original scope. */
export function InventoryScreen({
  shopHost,
  onAdd,
  searchMemory,
  openAccounts,
  initialProductId,
  onOpenOrder,
  initialReview,
  initialListing,
  openingCheck,
  active,
  state,
  companyId,
  accountId,
  sellerSelection = accountId,
  workspace,
  onAccountChange,
  onUnsavedChange,
  onOpenConnections,
}: InventoryScreenProps) {
  const { mutate } = workspace;
  const dashboard = useOdoo(
    active && !!shopHost,
    companyId,
    !!state.hostedReadOnly || !!state.viewer,
    shopHost,
  );
  const shop = shopHost ? dashboard : undefined;
  const busy = workspace.busy || shop?.working;
  const tableRef = useRef<HTMLTableElement>(null);
  const [query, setQuery] = useState(initialListing?.sku ?? searchMemory.current);
  useEffect(() => {
    searchMemory.current = query;
  }, [query, searchMemory]);
  const pendingFocus = useRef(initialListing?.listingId);
  const [view, setView] = useState<StockView>('all');
  const [brand, setBrand] = useState('');
  const [pack, setPack] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [shopReview, reviewShop] = useState<import('../../shared/odoo.js').ShopRow[]>();
  const [dirtyListings, setDirtyListings] = useState<string[]>([]);
  const hasUnsaved = dirtyListings.length > 0;
  useEffect(() => onUnsavedChange(hasUnsaved), [hasUnsaved, onUnsavedChange]);
  // Keep this visit's default fixed so a filtered bulk click leaves nonmatches alone.
  const [expandedByDefault] = useState(initialExpansion);
  const [expansion, setExpansion] = useState(() => {
    const overrides = new Map<string, boolean>();
    if (initialListing) {
      const target = state.listings.find((row) => row.id === initialListing.listingId);
      if (target?.itemId) overrides.set(target.itemId, true);
    }
    return overrides;
  });
  function isExpanded(itemId: string) {
    return expansion.get(itemId) ?? expandedByDefault;
  }
  // Discard rotates the publish ID while keeping the same dialog and its remaining confirmations.
  const [review, setReview] = useState<{ openedId: string; value: Review } | null>(
    initialReview ? { openedId: initialReview.id, value: initialReview } : null,
  );
  const [automationReview, setAutomationReview] = useState<{
    preview: AutomationPreview;
    trial: boolean;
  } | null>(null);
  const [mapping, setMapping] = useState<{
    item?: StockItem;
    listingId?: string;
    setupStock?: boolean;
  } | null>(null);
  const [removeListing, setRemoveListing] = useState<Listing | null>(null);
  const [historyListing, setHistoryListing] = useState<Listing | null>(null);
  const [calculating, setCalculating] = useState(false);
  const [lastCalculation, setLastCalculation] = useState<{
    scope: string;
    action: InventoryDraftAction;
    rows: CalculationRow[];
  } | null>(null);

  useEffect(() => {
    const openMenu = () =>
      tableRef.current?.querySelector<HTMLDetailsElement>('details.row-menu[open]');
    function dismissOutside(event: Event) {
      const menu = openMenu();
      if (menu && !event.composedPath().includes(menu)) menu.open = false;
    }
    function dismissOnEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const menu = openMenu();
      if (!menu) return;
      event.preventDefault();
      menu.open = false;
      menu.querySelector('summary')?.focus();
    }
    document.addEventListener('click', dismissOutside, true);
    document.addEventListener('focusin', dismissOutside, true);
    document.addEventListener('keydown', dismissOnEscape);
    return () => {
      document.removeEventListener('click', dismissOutside, true);
      document.removeEventListener('focusin', dismissOutside, true);
      document.removeEventListener('keydown', dismissOnEscape);
    };
  }, []);

  const markDirty = useCallback((id: string, dirty: boolean) => {
    setDirtyListings((current) => {
      if (dirty) return current.includes(id) ? current : [...current, id];
      return current.includes(id) ? current.filter((value) => value !== id) : current;
    });
  }, []);
  function changeAccount(id: string) {
    // Switching sellers remounts Inventory. Return focus to the replacement picker.
    flushSync(() => onAccountChange(id));
    document.getElementById(sellerPickerId)?.focus({ preventScroll: true });
  }
  const table = useInventoryTable();
  const [selection, selectProduct] = useState<OdooSelection | undefined>(
    initialProductId ? { productId: initialProductId } : undefined,
  );
  const [shopFilter, setShopFilter] = useState<'all' | 'mapped' | 'low' | 'review' | 'drafts'>(
    'all',
  );
  const connected = !!shop?.data?.connected && shop.data.companyId === companyId;
  const mapped = (connected ? shop!.data!.rows : [])
    .filter((r) => r.link)
    .sort(
      (a, b) => (a.link!.packSize ?? 1) - (b.link!.packSize ?? 1) || a.product.id - b.product.id,
    );
  const shopRows = new Map<string, typeof mapped>();
  for (const r of mapped) {
    const id = r.link!.itemId;
    shopRows.set(id, [...(shopRows.get(id) ?? []), r]);
  }
  const draftShop = (ids: string[], kind: string) => shop?.run('draft', { ids, kind });
  const checkShop = (r: import('../../shared/odoo.js').ShopRow) =>
    ['Hold', 'Pause', 'Clear'].includes(r.action) || r.lines.length > 0;
  const filters = {
    companyId,
    accountId,
    query,
    brand,
    pack,
    view: shop ? (shopFilter === 'low' ? ('low' as const) : ('all' as const)) : view,
    sort: table.sort,
  };
  const proposals = new Map(state.proposals.map((proposal) => [proposal.listingId, proposal]));
  const reviewDraftIds = inventoryReviewDraftIds(state, proposals);
  const allGroups = inventoryGroups(state, filters, reviewDraftIds, shop ? shopRows : undefined);
  const groups =
    shop && ['mapped', 'review', 'drafts'].includes(shopFilter)
      ? allGroups
          .map((g) => ({
            ...g,
            shop: g.shop?.filter(
              (r) =>
                shopFilter === 'mapped' ||
                (shopFilter === 'review' ? checkShop(r) : !!r.link?.draft),
            ),
          }))
          .filter((g) => g.shop?.length)
      : allGroups;
  const shopIds = groups.flatMap((g) => g.shop?.map((r) => String(r.product.id)) ?? []);
  const filterKey = JSON.stringify(shop ? { ...filters, shopFilter } : filters);
  const [position, setPosition] = useState(() => {
    const target = initialListing
      ? groups.findIndex((group) =>
          group.listings.some((row) => row.id === initialListing.listingId),
        )
      : 0;
    return { filterKey, page: Math.floor(Math.max(0, target) / itemsPerPage) };
  });
  const pages = Math.ceil(groups.length / itemsPerPage);
  const page =
    position.filterKey === filterKey ? Math.max(0, Math.min(position.page, pages - 1)) : 0;
  if (position.filterKey !== filterKey || position.page !== page) setPosition({ filterKey, page });
  const offset = page * itemsPerPage;
  const pageGroups = groups.slice(offset, offset + itemsPerPage);
  useEffect(() => {
    if (!active || !pendingFocus.current) return;
    const row = document.getElementById('inventory-listing-' + pendingFocus.current);
    if (row) {
      row.focus();
      pendingFocus.current = undefined;
    }
  }, [active, state.listings, page]);
  const scope = shop
    ? selected.length
      ? mapped.map((r) => String(r.product.id)).filter((id) => selected.includes(id))
      : shopIds
    : actionScope(state, filters, selected, groups);
  const shopDrafts = mapped.filter((r) => r.link?.draft && scope.includes(String(r.product.id)));
  const selectedListingIds = selected.length ? scope : [];
  // Calculating in Saved proposals can remove matching rows from that view.
  const scopeKey = JSON.stringify([
    companyId,
    accountId,
    view === 'drafts' ? [view, query, brand, pack, [...selected].sort()] : [...scope].sort(),
  ]);
  const calculation =
    lastCalculation?.scope === scopeKey
      ? lastCalculation.rows.flatMap((row): CalculationRow[] => {
          if (row.status === 'blocked' || row.status === 'skipped-paused') return [row];
          const draft = proposals.get(row.listingId);
          if (!draft) return [];
          if (draft.reviewProblem || draft.stale)
            return [
              {
                listingId: row.listingId,
                status: 'blocked',
                reason:
                  draft.reviewProblem ??
                  'The saved draft is out of date. Calculate again to review the latest stock.',
              },
            ];
          return [row];
        })
      : null;
  const blockedIds = new Set(
    calculation?.filter((row) => row.status === 'blocked').map((row) => row.listingId),
  );
  const company = state.companies.find((value) => value.id === companyId);
  const reservations = state.inventoryReservations?.[companyId];
  const refreshFeedback = workspace.inventoryRefreshFeedback(companyId, accountId);
  const checkingReservations =
    openingCheck.pending ||
    company?.checkingReservations ||
    (company?.stockTrackingFrom &&
      (refreshFeedback?.pending ||
        refreshFeedback?.progress ||
        state.accounts.some((seller) => {
          const feedback = workspace.inventoryRefreshFeedback(companyId, seller.id);
          return feedback?.pending || feedback?.progress;
        })));
  function reservationStatus(itemId: string) {
    if (checkingReservations) return 'Checking reservations…';
    const observation = reservations?.items[itemId];
    const checkedAt = observation?.calculatedAt ?? observation?.checkedAt;
    // A Resume sync or Publish check can verify one item after a company-wide failure.
    const openingError =
      checkedAt && openingCheck.startedAt && checkedAt > openingCheck.startedAt
        ? undefined
        : openingCheck.error;
    const issue = reservationIssue(reservations, itemId) || openingError;
    if (reservations?.usingSaved?.[itemId] && !openingError) {
      if (
        observation?.sources?.tallyIssue &&
        observation.calculatedAt &&
        observation.calculatedAt === reservations.ordersCheckedThrough
      )
        return 'Flipkart orders checked. Using saved Tally stock.';
      return issue;
    }
    if (issue) return { failure: 'Last reservation check failed. ' + issue };
    if (company?.stockIssue) return formatCompanyStockIssue(company) + '.';
    if (!company?.stockTrackingFrom) return 'Confirm starting stock in Order matching.';
    return undefined;
  }
  const account = state.accounts.find((value) => value.id === accountId);
  const refreshButton = useRef<HTMLButtonElement>(null);
  async function refreshInventory() {
    if (busy || refreshFeedback?.pending) return;
    setLastCalculation(null);
    const scope = [company?.name, shopHost || account?.name].filter(Boolean).join(' / ');
    await workspace.refreshInventory(
      companyId,
      shop ? '' : accountId,
      scope ? 'Refreshing inventory for ' + scope : 'Refreshing inventory',
      accountId,
    );
    if (shop && connected && !shop.busy) await shop.run('preview');
  }
  const sellerAccounts = useMemo(
    () => new Map(state.accounts.map((seller) => [seller.id, seller])),
    [state.accounts],
  );
  const companyItems = state.items.filter((item) => item.companyId === companyId);
  const companyItemIds = new Set(companyItems.map((item) => item.id));
  const companyListings = state.listings.filter(
    (listing) =>
      listing.itemId !== null &&
      companyItemIds.has(listing.itemId) &&
      listing.accountId === accountId,
  );
  const tallyOnly = sellerSelection === noMarketplace;
  const unmatched =
    account && !shop && !tallyOnly ? unmappedListings(state.listings, account.id, true) : [];
  const unmappedCount = new Set(unmatched.map((row) => row.marketplaceListingId ?? row.sku)).size;
  const websiteReceipt = shop && (
    <span className="website-check-time">
      <CheckResult
        action="Odoo orders checked through"
        at={shop.data?.checked}
        emptyLabel="Website orders not checked yet."
      />
    </span>
  );
  const blockedOrders = new Map<
    string,
    { accountId: string; orderId: string; reason: string; listings: Set<string> }
  >();
  for (const listing of companyListings) {
    for (const blocker of reservations?.blockers?.[listing.itemId!] ?? []) {
      const key = JSON.stringify([blocker.accountId, blocker.orderId]);
      const group = blockedOrders.get(key) ?? { ...blocker, listings: new Set<string>() };
      group.listings.add(listing.id);
      blockedOrders.set(key, group);
    }
  }
  const selectedIds = new Set(selected);
  const selectedPausedIds = shop
    ? mapped
        .filter((r) => r.link?.paused && selectedIds.has(String(r.product.id)))
        .map((r) => String(r.product.id))
    : companyListings
        .filter((listing) => listing.paused && selectedIds.has(listing.id))
        .map((listing) => listing.id);
  const selectedBillingMapping =
    !shop && selected.length === 1
      ? companyListings.find(
          (listing) => selectedIds.has(listing.id) && billingOnlyMapping(listing),
        )
      : undefined;
  const lowStock = companyItems.filter(isLowStock).length;
  const expandableItemIds = groups
    .filter(({ item, listings }) => (shop ? shopRows.has(item.id) : listings.length > 0))
    .map(({ item }) => item.id);
  const allExpanded = expandableItemIds.every(isExpanded);
  const visibleIds = shop
    ? shopIds
    : groups.flatMap((group) => group.listings.map((listing) => listing.id));
  const filteredListings = new Set(visibleIds);
  const visibleListings = new Set(
    pageGroups.flatMap((group) => group.listings.map((listing) => listing.id)),
  );
  const visibleItems = new Set(pageGroups.map((group) => group.item.id));
  const mountedGroups = new Map(pageGroups.map((group) => [group.item.id, group]));
  const hiddenEdits = new Set<string>();
  // Keep only editors with unsaved input mounted when their rows drop out of view.
  // Bulk actions and counts continue to use the original matching groups.
  for (const id of dirtyListings) {
    const listing = companyListings.find((row) => row.id === id);
    const item = companyItems.find((row) =>
      listing ? row.id === listing.itemId : id === `keep-back:${row.id}`,
    );
    if (!item) continue;
    if (
      !visibleItems.has(item.id) ||
      (listing && (!visibleListings.has(id) || !isExpanded(item.id)))
    ) {
      hiddenEdits.add(item.id);
      const group = mountedGroups.get(item.id);
      if (!group || (listing && !group.listings.includes(listing)))
        mountedGroups.set(item.id, {
          item,
          listings: [...(group?.listings ?? []), ...(listing ? [listing] : [])],
        });
    }
  }
  const hiddenSelected = selectedListingIds.filter((id) => !filteredListings.has(id)).length;
  function pageControls(bottom: boolean) {
    if (pages <= 1) return null;
    function goTo(next: number) {
      setPosition({ filterKey, page: next });
      if (bottom) document.getElementById('inventory-pages')?.focus();
    }
    return (
      <nav
        className="inventory-pages"
        id={bottom ? undefined : 'inventory-pages'}
        tabIndex={-1}
        aria-label={bottom ? 'Stock item pages below table' : 'Stock item pages'}
      >
        <span aria-live={bottom ? undefined : 'polite'}>
          Items {offset + 1}–{offset + pageGroups.length} of {groups.length}
        </span>
        <button
          className="button secondary compact"
          disabled={page === 0}
          onClick={() => goTo(page - 1)}
        >
          Previous
        </button>
        <label>
          Page{' '}
          <select
            aria-label={bottom ? 'Page below stock items' : 'Stock item page'}
            value={page}
            onChange={(event) => goTo(Number(event.target.value))}
          >
            {Array.from({ length: pages }, (_, index) => (
              <option key={index} value={index}>
                {index + 1}
              </option>
            ))}
          </select>{' '}
          of {pages}
        </label>
        <button
          className="button secondary compact"
          disabled={page + 1 === pages}
          onClick={() => goTo(page + 1)}
        >
          Next
        </button>
      </nav>
    );
  }
  const savedDrafts = companyListings.filter((listing) => reviewDraftIds.has(listing.id));
  for (const { id } of savedDrafts) {
    const draft = proposals.get(id);
    if (draft?.stale || draft?.reviewProblem) blockedIds.add(id);
  }
  const blockedDrafts = savedDrafts.filter(({ id }) => blockedIds.has(id)).length;
  const reviewIds = scope.filter((id) => reviewDraftIds.has(id) && !blockedIds.has(id));
  const scopedProposalCount = shop ? shopDrafts.length : reviewIds.length;
  const brandOptions = [
    ...new Set(companyItems.map((item) => item.brand).filter((value) => value.trim().length > 0)),
  ].sort();
  const packOptions = [
    ...new Set(
      shop
        ? mapped.map((r) => r.link?.packSize ?? 1)
        : companyListings
            .map((listing) => listing.packSize)
            .filter((value): value is number => value !== null),
    ),
  ].sort((a, b) => a - b);
  // A refresh or remapping can remove the selected option while Inventory is open.
  if (brand && !brandOptions.includes(brand)) setBrand('');
  if (pack && !packOptions.includes(Number(pack))) setPack('');

  async function openReview(ids: string[] = reviewIds, reviewCompanyId = companyId) {
    if (dirtyListings.length)
      return { ok: false as const, error: 'Save or discard your edits before reviewing.' };
    const result = await workspace.prepareReview(reviewCompanyId, ids);
    if (result.ok) setReview({ openedId: result.value.id, value: result.value });
    return result;
  }
  async function calculate(
    listingIds: string[],
    action: InventoryDraftAction,
    listingVersion?: number,
  ) {
    setLastCalculation(null);
    const result = await workspace.calculate(companyId, listingIds, action, listingVersion);
    if (result.ok) setLastCalculation({ scope: scopeKey, action, rows: result.value });
    return result.ok;
  }
  async function calculateInventoryScope() {
    if (busy || calculating) return;
    setCalculating(true);
    try {
      await calculate(scope, 'calculate');
    } finally {
      setCalculating(false);
    }
  }
  async function togglePause(listing: Listing) {
    if (listing.paused) return calculate([listing.id], 'resume', listing.version);
    const result = await mutate(
      '/pause',
      {
        companyId,
        listingIds: [listing.id],
        listingVersion: listing.version,
        paused: true,
      },
      'Pausing Tally sync',
      'Tally sync paused at this location.',
    );
    if (result.ok) setLastCalculation(null);
    return result.ok;
  }
  function setItemsExpanded(itemIds: Iterable<string>, expanded: boolean) {
    setExpansion((current) => {
      const next = new Map(current);
      for (const id of itemIds) {
        if (expanded === expandedByDefault) next.delete(id);
        else next.set(id, expanded);
      }
      return next;
    });
  }
  function toggleAllItems() {
    const expanded = !allExpanded;
    setItemsExpanded(expandableItemIds, expanded);
    try {
      window.localStorage.setItem(expansionKey, String(expanded));
    } catch {
      // The current view still responds when browser storage is unavailable.
    }
  }
  function toggleSelection(id: string) {
    setSelected((current) =>
      current.includes(id) ? current.filter((value) => value !== id) : [...current, id],
    );
  }
  async function openAutomation(trial: boolean) {
    const result = await workspace.previewAutomation(companyId);
    if (result.ok) setAutomationReview({ preview: result.value, trial });
  }
  function disableAutomation() {
    setAutomationReview(null);
    void mutate(
      '/automation',
      { companyId, enabled: false },
      'Saving company automation',
      'Automatic stock updates turned off for this company.',
    );
  }
  function toggleAll() {
    setSelected((current) =>
      visibleIds.every((id) => current.includes(id))
        ? current.filter((id) => !visibleIds.includes(id))
        : [...new Set([...current, ...visibleIds])],
    );
  }
  const shopSync = connected ? shop?.data : undefined;
  const updatesEnabled = shopSync ? shopSync.enabled : company?.automation;
  const heading = (
    <>
      <header className="inventory-heading">
        <div className="inventory-toolbar">
          <div className="market-heading">
            <h1>Inventory</h1>
            <InventoryAccountPicker
              state={state}
              companyId={companyId}
              inputId={sellerPickerId}
              selectedId={sellerSelection}
              allowNoMarketplace
              onSelect={changeAccount}
              onAdd={onAdd}
              disabled={!!shop?.working}
            />
          </div>
          {!tallyOnly && company && (shopSync || (!shop && companyItems.length > 0)) && (
            <div className="company-sync">
              <details className="sync-description">
                <summary>
                  <strong>Automatic stock updates</strong>
                  <span className={updatesEnabled ? 'sync-enabled' : 'sync-disabled'}>
                    {updatesEnabled ? 'On' : 'Off'}
                  </span>
                  <span className="sync-scope">
                    {shopSync ? 'This Odoo shop' : 'All Flipkart sellers'}
                  </span>
                  <Icon name="chevron" />
                </summary>
                <small>
                  {shopSync ? (
                    <>
                      {shopSync.syncQuantity ? 'Visibility + quantity' : 'Visibility only'}. Turning
                      on updates syncs eligible listings immediately. Turning them off keeps order
                      checks running.
                    </>
                  ) : (
                    <>
                      {state.mode === 'demo' ? 'Simulates updates' : 'Updates marketplace stock'}{' '}
                      for eligible listings across all Flipkart sellers for {company.name}. Checks
                      include Tally stock changes, changes to stock kept back, and verified
                      marketplace sales that reduce shared stock. When automatic updates are on,
                      eligible listings can sync while a review is open.
                    </>
                  )}
                </small>
              </details>
              <div className="company-sync-actions">
                {shopSync && shop ? (
                  <button
                    className={shopSync.enabled ? 'text-button' : 'button secondary compact'}
                    disabled={shop.busy || !!busy}
                    onClick={() => void shop.run('toggle', { enabled: !shopSync.enabled })}
                  >
                    {shopSync.enabled ? 'Turn off automatic updates' : 'Turn on automatic updates'}
                  </button>
                ) : (
                  <>
                    {!company.automation && (
                      <button
                        className="button secondary compact"
                        disabled={state.viewer || !!busy}
                        onClick={() => void openAutomation(true)}
                      >
                        Try one listing
                      </button>
                    )}
                    <button
                      className={company.automation ? 'text-button' : 'button secondary compact'}
                      disabled={state.viewer || !!busy}
                      onClick={() =>
                        company.automation ? disableAutomation() : void openAutomation(false)
                      }
                    >
                      {company.automation
                        ? 'Turn off automatic updates'
                        : 'Review automatic updates'}
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
          <div className="inventory-checks" role="group" aria-label="Inventory check times">
            <dl>
              <div>
                <dt>
                  <Icon name="database" />
                  Tally stock
                </dt>
                <dd>
                  <CheckResult
                    indicator="Read"
                    action="Last read"
                    at={company?.lastSuccess}
                    {...tallyStockCheck(state, company)}
                  />
                </dd>
              </div>
              <div>
                <dt>
                  {shop ? (
                    <>
                      <OdooLogo compact decorative />
                      <span>
                        <span className="sr-only">Listings for </span>
                        {shop.data?.host || 'Odoo'}
                      </span>
                    </>
                  ) : account ? (
                    <>
                      <MarketplaceLogo marketplace={account.marketplace} />
                      <span>
                        <span className="sr-only">Listings for </span>
                        {account.name}
                      </span>
                    </>
                  ) : (
                    <>
                      <Icon name="marketplaces" />
                      Marketplace listings
                    </>
                  )}
                </dt>
                <dd>
                  {shop ? (
                    connected ? (
                      <CheckResult
                        indicator="Refreshed"
                        action="Listings last refreshed"
                        at={shop.data?.catalogueCheckedAt}
                        failed={!!shop.data?.problem}
                      />
                    ) : !shop.data ? (
                      shop.error ? (
                        'Could not load listings'
                      ) : (
                        'Loading listings…'
                      )
                    ) : (
                      'No shop connected'
                    )
                  ) : account ? (
                    <CheckResult
                      indicator="Refreshed"
                      action="Listings last refreshed"
                      at={account.lastRefreshedAt}
                      failed={account.lastRefreshFailed}
                    />
                  ) : (
                    'No seller selected'
                  )}
                </dd>
              </div>
              <div>
                <dt>
                  <Icon name="box" />
                  Stock reservations
                </dt>
                <dd>
                  {!shop || reservations || company?.stockTrackingFrom ? (
                    <ReservationCheckResult
                      check={reservations}
                      showSource={!!shop}
                      beforeReceipt={websiteReceipt}
                    />
                  ) : (
                    <span className="check-receipt">{websiteReceipt}</span>
                  )}
                </dd>
              </div>
            </dl>
          </div>
          <button
            className="button secondary"
            ref={refreshButton}
            disabled={state.viewer || !!shop?.working || (!!busy && !refreshFeedback?.pending)}
            aria-disabled={state.viewer || !!busy || !!refreshFeedback?.pending}
            onClick={() => void refreshInventory()}
          >
            <Icon name="refresh" className={refreshFeedback?.pending ? 'spin' : ''} />
            {refreshFeedback?.pending ? 'Refreshing inventory…' : 'Refresh inventory'}
          </button>
        </div>
      </header>
      {active && !shop && !tallyOnly && account && company && (
        <div className="od-controls od-strip">
          <button className="text-button" onClick={() => setMapping({})}>
            Unmapped listings ({unmappedCount}) <Icon name="arrow" />
          </button>
        </div>
      )}
      {shop && openAccounts && active && (
        <OdooTools
          shop={shop}
          companyId={companyId}
          state={state}
          selection={selection}
          select={selectProduct}
          openAccounts={openAccounts}
        />
      )}
      {refreshFeedback?.progress && <p role="status">{refreshFeedback.progress}</p>}
      {refreshFeedback?.result && (
        <div
          className={'message ' + refreshFeedback.result.kind}
          role={refreshFeedback.result.kind === 'success' ? 'status' : 'alert'}
        >
          <Icon name={refreshFeedback.result.kind === 'success' ? 'check' : 'info'} />
          <span>{refreshFeedback.result.message}</span>
          {!refreshFeedback.pending && !refreshFeedback.progress && (
            <button
              type="button"
              className="icon-button"
              aria-label="Dismiss refresh result"
              onClick={() => {
                refreshButton.current?.focus();
                workspace.dismissInventoryRefresh(companyId, accountId);
              }}
            >
              <Icon name="close" />
            </button>
          )}
        </div>
      )}
    </>
  );
  if (companyItems.length === 0)
    return (
      <>
        {heading}
        <section className="inventory-panel" aria-label="Inventory setup">
          {refreshFeedback?.pending ? (
            <p className="marketplace-loading" role="status">
              Loading inventory…
            </p>
          ) : (
            <div className="empty-state compact-empty">
              <div className="empty-icon">
                <Icon name="box" />
              </div>
              <h3>{companyId ? 'No stock items imported yet' : 'Start with your Tally company'}</h3>
              <p>
                {state.hosted
                  ? 'Open your company in Tally on the designated computer, then check the connector in Connections.'
                  : 'Open Tally with the company you want to use, enable its local connection, then refresh.'}{' '}
                All stock items will appear here, including items without a marketplace listing.
              </p>
              <button className="button primary" onClick={onOpenConnections}>
                View connections
                <Icon name="arrow" />
              </button>
            </div>
          )}
        </section>
        {!tallyOnly && !shop && company?.automation && (
          <button
            className="button secondary"
            disabled={state.viewer || !!busy}
            onClick={disableAutomation}
          >
            Turn off automatic updates
          </button>
        )}
      </>
    );
  return (
    <>
      {heading}
      {Array.from(blockedOrders, ([key, order]) => (
        <div className="message warning" key={key}>
          <span>
            {sellerAccounts.get(order.accountId)?.name ?? 'Flipkart'} · Order {order.orderId} ·{' '}
            {order.listings.size} {order.listings.size === 1 ? 'listing' : 'listings'} affected.{' '}
            {order.reason}
          </span>
          {onOpenOrder && (
            <button
              className="text-button"
              onClick={() => onOpenOrder(order.accountId, order.orderId)}
            >
              View order details
            </button>
          )}
        </div>
      ))}
      <div className="stat-grid inventory-summary" role="group" aria-label="Inventory views">
        {shop ? (
          <>
            <Stat
              selected={shopFilter === 'all'}
              onSelect={() => setShopFilter('all')}
              disabled={false}
              label="Tally stock items"
              value={companyItems.length}
              detail="In this company"
            />
            <Stat
              selected={shopFilter === 'mapped'}
              onSelect={() => setShopFilter('mapped')}
              disabled={false}
              label="Mapped listings"
              value={mapped.length}
              detail={shop.data?.host || 'Odoo'}
            />
            <Stat
              selected={shopFilter === 'low'}
              onSelect={() => setShopFilter('low')}
              disabled={false}
              label="Low physical stock"
              value={lowStock}
              detail="Based on each item's threshold"
            />
            <Stat
              selected={shopFilter === 'drafts'}
              onSelect={() => setShopFilter('drafts')}
              disabled={false}
              label="Saved proposals"
              value={mapped.filter((r) => r.link?.draft).length}
              detail="Awaiting review"
            />
          </>
        ) : (
          <>
            <Stat
              selected={view === 'all'}
              onSelect={() => setView('all')}
              disabled={dirtyListings.length > 0}
              label="Tally stock items"
              value={companyItems.length}
              detail="In this company"
            />
            {!tallyOnly && (
              <Stat
                selected={view === 'mapped'}
                onSelect={() => setView('mapped')}
                disabled={dirtyListings.length > 0}
                label="Mapped listings"
                value={companyListings.length}
                detail={account?.name || 'Choose a seller account'}
              />
            )}
            <Stat
              selected={view === 'low'}
              onSelect={() => setView('low')}
              disabled={dirtyListings.length > 0}
              label="Low physical stock"
              value={lowStock}
              detail="Based on each item's threshold"
            />
            {!tallyOnly && (
              <Stat
                selected={view === 'drafts'}
                onSelect={() => setView('drafts')}
                disabled={dirtyListings.length > 0}
                label="Saved proposals"
                value={savedDrafts.length}
                detail={
                  blockedDrafts
                    ? `${blockedDrafts} blocked · ${savedDrafts.length - blockedDrafts} awaiting review`
                    : 'Awaiting review'
                }
              />
            )}
          </>
        )}
      </div>
      <section className="inventory-panel" aria-label="Inventory table">
        {dirtyListings.length > 0 && (
          <div className="draft-reminder" role="status">
            {dirtyListings.length} unsaved quantity edit{dirtyListings.length === 1 ? '' : 's'}.
            Save or discard your edits before calculating or reviewing.
            {hiddenEdits.size > 0 && (
              <button
                className="text-button"
                onClick={() => {
                  const reset = {
                    companyId,
                    accountId,
                    query: '',
                    brand: '',
                    pack: '',
                    view: 'all' as const,
                    sort: table.sort,
                  };
                  const target = inventoryGroups(state, reset).findIndex(({ item }) =>
                    hiddenEdits.has(item.id),
                  );
                  flushSync(() => {
                    setPosition({
                      filterKey: JSON.stringify(reset),
                      page: Math.floor(Math.max(0, target) / itemsPerPage),
                    });
                    setQuery('');
                    setBrand('');
                    setPack('');
                    setView('all');
                    setItemsExpanded(hiddenEdits, true);
                  });
                  tableRef.current
                    ?.querySelector<HTMLInputElement>('tr:not([hidden]) input[data-unsaved]')
                    ?.focus();
                }}
              >
                Show unsaved edits
              </button>
            )}
          </div>
        )}
        <div className="panel-heading">
          <div className="panel-title">
            <h2>{tallyOnly ? 'Tally stock' : 'Stock & listings'}</h2>
            <span className="count-badge">
              {groups.length.toLocaleString()} {groups.length === 1 ? 'item' : 'items'}
            </span>
          </div>
          {shop ? (
            <button
              className="text-button"
              aria-pressed={shopFilter === 'review'}
              onClick={() => setShopFilter(shopFilter === 'review' ? 'all' : 'review')}
            >
              {shopFilter === 'review' ? 'Show all' : 'Needs review'} (
              {mapped.filter(checkShop).length})
            </button>
          ) : null}
        </div>
        <div className="filters">
          <label className="search-input">
            <Icon name="search" />
            <input
              aria-label={tallyOnly ? 'Search Tally items' : 'Search stock items and listings'}
              placeholder={
                tallyOnly
                  ? 'Search Tally items…'
                  : shop
                    ? 'Search item, product or reference…'
                    : 'Search item, title or SKU…'
              }
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            {query && (
              <button
                className="icon-button"
                aria-label="Clear search"
                onClick={() => setQuery('')}
              >
                <Icon name="close" />
              </button>
            )}
          </label>
          {brandOptions.length > 0 && (
            <select
              aria-label="Filter by brand"
              value={brand}
              onChange={(event) => setBrand(event.target.value)}
            >
              <option value="">All brands</option>
              {brandOptions.map((value) => (
                <option key={value}>{value}</option>
              ))}
            </select>
          )}
          {packOptions.length > 0 && (
            <select
              aria-label="Filter by pack size"
              value={pack}
              onChange={(event) => setPack(event.target.value)}
            >
              <option value="">All pack sizes</option>
              {packOptions.map((value) => (
                <option key={value} value={value}>
                  Set of {value}
                </option>
              ))}
            </select>
          )}
          {(query || brand || pack) && (
            <button
              className="text-button"
              onClick={() => {
                setQuery('');
                setBrand('');
                setPack('');
              }}
            >
              Clear filters
            </button>
          )}
          {expandableItemIds.length > 0 && (
            <button
              type="button"
              className="button secondary inventory-disclosure-all"
              aria-controls="inventory-stock-items"
              title="Show or hide listings for the filtered stock items"
              onClick={toggleAllItems}
            >
              <Icon name={allExpanded ? 'chevrons-up' : 'chevrons-down'} />
              {allExpanded ? 'Collapse all' : 'Expand all'}
            </button>
          )}
          <InventoryTableControls
            tallyOnly={tallyOnly}
            table={table}
            editingKeepBack={dirtyListings.some((id) => id.startsWith('keep-back:'))}
          />
        </div>
        {pageControls(false)}
        {!tallyOnly && (
          <div className="scope-bar">
            <div>
              <strong>
                {scope.length} {selected.length ? 'selected' : 'filtered'}{' '}
                {scope.length === 1 ? 'listing' : 'listings'}
                {pages > 1 && ' across all pages'}
              </strong>
              <span>
                {selected.length
                  ? hiddenSelected
                    ? ` · ${hiddenSelected} hidden by filters`
                    : ' · selection takes priority'
                  : ' · none selected'}
                {selected.length > 0 && (
                  <>
                    {' '}
                    ·{' '}
                    <button className="text-button" onClick={() => setSelected([])}>
                      Clear selection
                    </button>
                  </>
                )}
              </span>
            </div>
            <div className="bulk-actions">
              <button
                className="button secondary compact"
                disabled={
                  state.viewer ||
                  (!calculating && (!!busy || !scope.length || dirtyListings.length > 0))
                }
                aria-disabled={calculating || undefined}
                title="Prepare drafts from saved stock and reservations. Use Refresh inventory for newer data."
                onClick={() =>
                  shop ? void draftShop(scope, 'calculate') : void calculateInventoryScope()
                }
              >
                <Icon name="refresh" className={calculating ? 'spin' : ''} />
                {calculating ? 'Calculating…' : 'Calculate'}
              </button>
              <button
                className="button secondary compact"
                disabled={
                  state.viewer || !!busy || !selectedPausedIds.length || dirtyListings.length > 0
                }
                title={
                  selectedBillingMapping
                    ? undefined
                    : 'Prepare calculated stock for the selected paused listings. Publish to resume Tally sync.'
                }
                onClick={() => {
                  if (shop) void draftShop(selectedPausedIds, 'resume');
                  else if (selectedBillingMapping) {
                    const item = companyItems.find(
                      (entry) => entry.id === selectedBillingMapping.itemId,
                    );
                    if (item)
                      setMapping({
                        item,
                        listingId: selectedBillingMapping.id,
                        setupStock: true,
                      });
                  } else void calculate(selectedPausedIds, 'resume');
                }}
              >
                {selectedBillingMapping ? 'Set up stock sync' : 'Resume sync'}
              </button>
              <button
                className="button secondary compact"
                disabled={
                  state.viewer || !!busy || !selectedListingIds.length || dirtyListings.length > 0
                }
                title="Prepare zero-stock drafts for the selected listings. Review before publishing."
                onClick={() =>
                  shop
                    ? void draftShop(selectedListingIds, 'zero')
                    : void calculate(selectedListingIds, 'zero')
                }
              >
                <span className="zero-symbol" aria-hidden="true">
                  0
                </span>
                Set to zero
              </button>
              <button
                className="button primary compact"
                disabled={
                  state.viewer || !!busy || !scopedProposalCount || dirtyListings.length > 0
                }
                onClick={() => (shop ? reviewShop(shopDrafts) : void openReview())}
              >
                {blockedIds.size > 0 && scopedProposalCount
                  ? 'Review ready drafts'
                  : 'Review changes'}
                {scopedProposalCount > 0 && (
                  <span className="button-count">{scopedProposalCount}</span>
                )}
                <Icon name="arrow" />
              </button>
            </div>
          </div>
        )}
        {shop && active && shopReview && (
          <OdooReview rows={shopReview} shop={shop} close={() => reviewShop(undefined)} />
        )}
        {shop?.data?.feedback?.length && connected ? (
          <div className="message" role="status">
            <div>
              {shop.data.feedback.length > 4 ? (
                <details>
                  <summary>{shop.data.feedback.length} results · View details</summary>
                  {shop.data.feedback.map((m, i) => (
                    <p key={i}>{m}</p>
                  ))}
                </details>
              ) : (
                shop.data.feedback.map((m, i) => <p key={i}>{m}</p>)
              )}
            </div>
          </div>
        ) : null}
        {!shop && !!calculation?.length && (
          <CalculationFeedback
            rows={calculation}
            reviewDraftIds={reviewDraftIds}
            state={state}
            busy={!!state.viewer || !!busy}
            onFixPack={(item, listingId) => setMapping({ item, listingId })}
          />
        )}
        {groups.length === 0 ? (
          <div className="empty-state">
            <Icon name="search" />
            <h3>No matching items</h3>
            <p>
              {view === 'all'
                ? 'Try another search or clear your filters.'
                : 'Try another inventory view or clear your filters.'}
            </p>
            <button
              className="text-button"
              onClick={() => {
                setQuery('');
                setBrand('');
                setPack('');
                setView('all');
                setShopFilter('all');
              }}
            >
              Reset filters
            </button>
          </div>
        ) : null}
        {mountedGroups.size > 0 && (
          <div className="table-scroll" hidden={!groups.length}>
            <table
              ref={tableRef}
              id="inventory-stock-items"
              className="inventory-table"
              data-hidden={[...table.hidden, ...(tallyOnly ? ['actions'] : [])].join(' ')}
            >
              <thead>
                <tr>
                  <td colSpan={7} className="stock-heading">
                    <div className="stock-group">
                      {tallyOnly ? (
                        <span />
                      ) : (
                        <>
                          <input
                            type="checkbox"
                            aria-label="Select all filtered listings"
                            checked={
                              visibleIds.length > 0 &&
                              visibleIds.every((id) => selected.includes(id))
                            }
                            disabled={!visibleIds.length}
                            onChange={toggleAll}
                          />
                          <span className="mobile-select-label">Select all filtered listings</span>
                        </>
                      )}
                      <StockHeadings table={table} tallyOnly={tallyOnly} />
                    </div>
                  </td>
                </tr>
                {!tallyOnly && (
                  <tr className="sr-only">
                    <th>Select</th>
                    <th>Stock item / listing</th>
                    <th>Set of</th>
                    <th className="number-column">Observed stock</th>
                    <th>Proposed stock</th>
                    <th>Policy & automation</th>
                    <th className="actions-heading">Actions</th>
                  </tr>
                )}
              </thead>
              <tbody>
                {Array.from(mountedGroups.values(), ({ item, listings, shop: matches }) => (
                  <ItemRows
                    shop={
                      shop
                        ? {
                            source: shop,
                            rows: matches ?? [],
                            disabled: !connected || shop.busy || !!busy,
                            open: (productId, editPack) =>
                              selectProduct({ item, productId, editPack }),
                          }
                        : undefined
                    }
                    key={item.id}
                    item={item}
                    listings={listings}
                    visibleItem={visibleItems.has(item.id)}
                    visibleListings={visibleListings}
                    dirtyListings={dirtyListings}
                    collapsed={!isExpanded(item.id)}
                    selected={selected}
                    proposals={proposals}
                    reviewDraftIds={reviewDraftIds}
                    busy={!!state.viewer || !!busy}
                    accounts={sellerAccounts}
                    reservations={
                      active && visibleItems.has(item.id) ? reservations?.items[item.id] : undefined
                    }
                    blockers={
                      active && visibleItems.has(item.id)
                        ? reservations?.blockers?.[item.id]
                        : undefined
                    }
                    reservationStatus={reservationStatus(item.id)}
                    allListings={state.listings}
                    demo={state.mode === 'demo'}
                    syncOn={!!company?.automation}
                    onSaveKeepBack={async (keepBackUnits, itemVersion) => {
                      const result = await mutate(
                        '/items/keep-back',
                        { companyId, itemId: item.id, itemVersion, keepBackUnits },
                        'Saving quantity to keep back',
                        shop
                          ? `Saved for ${item.name} across all marketplaces.`
                          : `Saved for ${item.name}. ${company?.automation ? 'Eligible listings will use it on their next sync.' : 'Company sync is off.'}`,
                      );
                      if (result.ok) {
                        setLastCalculation(null);
                        if (shop) await shop.run('status');
                      }
                      return result;
                    }}
                    onToggleCollapse={() => setItemsExpanded([item.id], !isExpanded(item.id))}
                    onSelect={toggleSelection}
                    onMap={
                      tallyOnly
                        ? undefined
                        : () =>
                            accountId
                              ? setMapping({ item })
                              : document.getElementById(sellerPickerId)?.click()
                    }
                    onEditPack={(listing, setupStock) =>
                      setMapping({ item, listingId: listing.id, setupStock })
                    }
                    onSave={async (listing, amount, baseline) => {
                      const result = await mutate(
                        '/proposals',
                        { companyId, listingId: listing.id, ...baseline, quantity: amount },
                        'Saving draft',
                        'Draft saved. Review and publish when ready.',
                      );
                      if (result.ok) setLastCalculation(null);
                      return result;
                    }}
                    onPause={togglePause}
                    onReview={(listing) => void openReview([listing.id])}
                    onHistory={setHistoryListing}
                    onRemove={setRemoveListing}
                    onDirty={markDirty}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
        {pageControls(true)}
      </section>
      {shop ? (
        <div className="info-strip">
          <Icon name="info" />
          <p>
            Only verified mappings sync. A default zero does not hide a product. Confirm web orders
            after Tally deducts the units.{' '}
            {shop.data?.syncQuantity &&
              'Shop quantity is informational and does not limit checkout.'}
          </p>
        </div>
      ) : (
        <>
          <div className="info-strip">
            <Icon name="info" />
            <p>
              <strong>Review saved proposals before publishing.</strong>{' '}
              {state.mode === 'demo'
                ? 'This sample workspace simulates stock updates.'
                : 'Publishing updates stock for the reviewed listings and pickup locations.'}
            </p>
          </div>
          {active && review && (
            <ReviewDialog
              key={review.openedId}
              state={state}
              review={review.value}
              onClose={() => setReview(null)}
              onPublish={workspace.publishReview}
              onDiscard={async (reviewId, listingId) => {
                const result = await workspace.discardReviewedProposal(reviewId, listingId);
                if (result.ok)
                  setReview((current) =>
                    current?.value.id === reviewId ? { ...current, value: result.value } : current,
                  );
                return result;
              }}
              onReviewLatest={(ids) => openReview(ids, review.value.companyId)}
            />
          )}
          {active && automationReview && !company?.automation && (
            <AutomationDialog
              initial={automationReview.preview}
              startWithTrial={automationReview.trial}
              demo={state.mode === 'demo'}
              workspace={workspace}
              onClose={() => setAutomationReview(null)}
            />
          )}
          {mapping && (
            <MappingDialog
              companyId={companyId}
              item={state.items.find((item) => item.id === mapping.item?.id) ?? mapping.item}
              editListingId={mapping.listingId}
              setupStock={mapping.setupStock}
              state={state}
              accountId={accountId}
              busy={!!busy}
              onClose={() => setMapping(null)}
              onSave={async (input) => {
                const saved = await mutate(
                  '/mappings',
                  input,
                  'Saving mapping',
                  'Mapping and Set of saved.',
                );
                if (!saved.ok || !lastCalculation) return saved;
                let replacement: CalculationRow[] = [];
                if (!input.confirmTrackedOrderPack) {
                  if (
                    !calculation?.some(
                      (row) => row.listingId === input.listingId && row.fix === 'pack',
                    )
                  )
                    return saved;
                  const listing = saved.value.listings.find((row) => row.id === input.listingId);
                  const checked = await workspace.calculate(
                    companyId,
                    [input.listingId],
                    lastCalculation.action,
                    listing?.version,
                  );
                  if (!checked.ok) return saved;
                  replacement = checked.value;
                }
                // A first stock source applies the seller's new sync choice and rechecks stock itself.
                setLastCalculation((previous) =>
                  previous?.scope === scopeKey
                    ? {
                        ...previous,
                        rows: previous.rows.flatMap((row) =>
                          row.listingId === input.listingId ? replacement : [row],
                        ),
                      }
                    : previous,
                );
                return saved;
              }}
            />
          )}
          {removeListing && (
            <RemoveMappingDialog
              listing={removeListing}
              account={state.accounts.find((seller) => seller.id === removeListing.accountId)}
              busy={!!state.viewer || !!busy}
              onClose={() => setRemoveListing(null)}
              onRemove={() =>
                mutate(
                  '/mappings/remove',
                  {
                    companyId,
                    listingId: removeListing.id,
                    listingVersion: removeListing.version,
                    leaveRemoteStock: true,
                  },
                  'Removing mapping',
                  'Mapping removed. Marketplace stock was left unchanged.',
                )
              }
            />
          )}
          {historyListing && (
            <HistoryDialog
              listing={historyListing}
              events={state.activity}
              onClose={() => setHistoryListing(null)}
            />
          )}
        </>
      )}
    </>
  );
}
