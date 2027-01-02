import { lazy, Suspense, useLayoutEffect, useRef, useState } from 'react';
import { ViewerContext } from './viewer.js';
import { Icon } from './components.js';
import { tallyConnectionLabel } from './format.js';
import { useWorkspace } from './useWorkspace.js';
import { InventoryScreen } from './screens/InventoryScreen.js';
import { useOpeningReservationCheck } from './screens/InventoryReservations.js';
import { ActivityScreen } from './screens/ActivityScreen.js';
import { ConnectionsScreen } from './screens/ConnectionsScreen.js';
import { SettingsScreen } from './screens/SettingsScreen.js';
import {
  MarketplacesScreen,
  type MarketplaceInventoryTarget,
} from './screens/MarketplacesScreen.js';
import { BillingScreen } from './screens/BillingScreen.js';

import type { TrackedOrderViews } from './screens/useTrackedOrderPage.js';

import { shopId, useInventoryAccount, useOrderSeller } from './InventoryAccountPicker.js';
import { MarketplaceAccountForm } from './screens/MarketplaceAccountForm.js';
import { OdooAccount } from './screens/OdooScreen.js';
const DocumentsScreen = lazy(() => import('./screens/DocumentsScreen.js'));
const QuotationsScreen = lazy(() => import('./screens/QuotationsScreen.js'));
const ReturnsScreen = lazy(() => import('./screens/ReturnsScreen.js'));
const screens = {
  inventory: 'Inventory',
  marketplaces: 'Marketplaces',

  billing: 'Order matching',
  returns: 'Returns',
  documents: 'Documents',
  quotations: 'Quotations',
  activity: 'Activity',
  connections: 'Connections',
  settings: 'Settings',
};
type Screen = keyof typeof screens;

function isNarrowViewport() {
  return window.innerWidth <= 960;
}

/** Navigation and company/account context only. Each screen owns its own controls. */
export function App() {
  const workspace = useWorkspace();
  const { state, busy, error, notice } = workspace;
  const [trackedViews] = useState<TrackedOrderViews>(() => new Map());
  const savedView = window.history.state?.stockbridgeView;
  const [billingShop, setBillingShop] = useState<string>(savedView?.billingShop ?? '');
  const [selectedScreen, setScreen] = useState<Screen | null>(() =>
    Object.hasOwn(screens, savedView?.screen) ? savedView.screen : null,
  );
  const [selectedCompanyId, setSelectedCompanyId] = useState<string>(savedView?.companyId ?? '');
  const [selectedAccountId, setSelectedAccountId] = useState<string>(savedView?.accountId ?? '');
  const screen = selectedScreen ?? (state?.needsComputer ? 'connections' : 'inventory');
  const [unsavedInventory, setUnsavedInventory] = useState(false);
  const [unsavedBilling, setUnsavedBilling] = useState(false);
  const [returnEdit, setReturnEdit] = useState<'clean' | 'dirty' | 'saving'>('clean');
  const [unsavedQuotation, setUnsavedQuotation] = useState(false);
  const [inventoryReset, setInventoryReset] = useState(0);
  const [marketplaceTarget, setMarketplaceTarget] = useState<MarketplaceInventoryTarget | null>(
    null,
  );
  const [sidebarExpanded, setSidebarExpanded] = useState(false);
  const sidebarToggle = useRef<HTMLButtonElement>(null);
  const company =
    state?.companies.find((value) => value.id === selectedCompanyId) ?? state?.companies[0];
  const companyId = company?.id ?? '';
  const inventory = useInventoryAccount(state, companyId);
  const accountId = useOrderSeller(state, companyId, selectedAccountId, inventory.id);
  const [adding, setAdding] = useState<'account' | 'odoo'>();
  const inventorySearch = useRef('');
  const odoo = !!inventory.host;
  useLayoutEffect(() => {
    if (accountId && !selectedAccountId) setSelectedAccountId(accountId);
  }, [accountId, selectedAccountId]);
  const loaded = !!state;
  useLayoutEffect(() => {
    if (!loaded) return;
    if (!selectedScreen) {
      setScreen(screen);
      return;
    }
    // Requesting the desktop site reloads the current history entry on a phone.
    window.history.replaceState(
      {
        ...window.history.state,
        stockbridgeView: {
          screen,
          companyId,
          accountId,
          billingShop,
          marketplace: odoo ? 'odoo' : 'flipkart',
        },
      },
      '',
    );
  }, [loaded, selectedScreen, screen, companyId, accountId, billingShop, odoo]);
  const openingCheck = useOpeningReservationCheck(
    company,
    screen === 'inventory' && !state?.viewer,
    company && state?.inventoryReservations?.[company.id]?.attemptedAt,
    workspace.observeSnapshot,
  );
  useLayoutEffect(() => {
    document.documentElement.scrollTop = 0;
  }, [screen]);
  if (!state)
    return (
      <main className="startup">
        <div className="startup-mark">
          <Icon name="box" />
        </div>
        <h1>Stockbridge</h1>
        <p>{error || 'Opening your inventory workspace…'}</p>
        {error && <button onClick={() => window.location.reload()}>Try again</button>}
      </main>
    );

  const tallyLabel = tallyConnectionLabel(state);
  const companyItems = state.items.filter((item) => item.companyId === companyId);
  const workspaceScreen =
    screen === 'settings' ||
    screen === 'connections' ||
    screen === 'documents' ||
    screen === 'returns';
  function canSwitch(changingCompanyOrSeller: boolean) {
    if (screen === 'returns' && returnEdit === 'saving') return false;
    if (
      screen === 'quotations' &&
      unsavedQuotation &&
      !window.confirm('Leave Quotations and discard any unsaved changes?')
    )
      return false;
    const discardInventory = changingCompanyOrSeller && unsavedInventory;
    const discardBilling = screen === 'billing' && unsavedBilling;
    const discardReturns = screen === 'returns' && returnEdit === 'dirty';
    if (!discardInventory && !discardBilling && !discardReturns) return true;
    const affected = [
      discardInventory && 'Inventory',
      discardBilling && 'Order matching',
      discardReturns && 'Returns',
    ]
      .filter(Boolean)
      .join(' and ');
    if (!window.confirm(`Discard unsaved ${affected} edits and switch?`)) return false;
    if (discardInventory) setInventoryReset((count) => count + 1);
    return true;
  }
  function changeCompany(id: string) {
    if (id === companyId || !canSwitch(true)) return;
    setMarketplaceTarget(null);
    inventorySearch.current = '';
    setSelectedCompanyId(id);
    setBillingShop('');
    workspace.clearActionFeedback();
  }
  function changeAccount(id: string) {
    if (id === accountId || !canSwitch(true)) return false;
    setMarketplaceTarget(null);
    setSelectedAccountId(id);
    setBillingShop('');
    workspace.clearActionFeedback();
    return true;
  }
  function chooseSeller(id: string) {
    if (id === inventory.selection || !canSwitch(true)) return false;
    inventory.choose(id);
    setBillingShop('');
    if (state?.accounts.some((a) => a.id === id)) setSelectedAccountId(id);
    setMarketplaceTarget(null);
    workspace.clearActionFeedback();
    return true;
  }
  async function added(id: string) {
    setAdding(undefined);
    setMarketplaceTarget(null);
    const result = await workspace.refreshSnapshot();
    if (!result.ok) return;
    inventory.choose(id);
    if (result.value.accounts.some((a) => a.id === id)) setSelectedAccountId(id);
  }
  function selectScreen(value: Screen, savedInventoryLoaded = false, inventorySeller?: string) {
    const changeSeller = !!inventorySeller && inventory.selection !== inventorySeller;
    if (value !== screen && !canSwitch(changeSeller)) return;
    if (changeSeller) inventory.choose(inventorySeller);
    if (value !== 'inventory') setMarketplaceTarget(null);
    setScreen(value);
    if (isNarrowViewport()) setSidebarExpanded(false);
    if (value !== screen) workspace.clearActionFeedback();
    if (screen === 'billing' && value === 'inventory' && billingShop)
      void workspace.observeSnapshot();
    if (
      !savedInventoryLoaded &&
      screen === 'marketplaces' &&
      (value === 'inventory' || value === 'billing' || value === 'returns')
    )
      void workspace.refreshSnapshot();
  }
  const dashboard = (
    <div
      data-screen={screen}
      className={`app-shell ${sidebarExpanded ? 'sidebar-expanded' : 'sidebar-collapsed'}`}
    >
      <aside
        className="sidebar"
        id="workspace-sidebar"
        onBlur={(event) => {
          if (
            sidebarExpanded &&
            isNarrowViewport() &&
            !event.currentTarget.contains(event.relatedTarget)
          )
            setSidebarExpanded(false);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && sidebarExpanded && isNarrowViewport()) {
            setSidebarExpanded(false);
            sidebarToggle.current?.focus();
          }
        }}
      >
        <a
          href="#inventory"
          className="wordmark"
          aria-label="Stockbridge inventory"
          onClick={(event) => {
            event.preventDefault();
            selectScreen('inventory');
          }}
        >
          <span className="logo-mark">
            <Icon name="box" />
          </span>
          <span>stockbridge</span>
        </a>
        <button
          type="button"
          className="sidebar-toggle"
          ref={sidebarToggle}
          aria-label={sidebarExpanded ? 'Collapse sidebar' : 'Expand sidebar'}
          title={sidebarExpanded ? 'Collapse sidebar' : 'Expand sidebar'}
          aria-expanded={sidebarExpanded}
          aria-controls="workspace-sidebar"
          onClick={() => setSidebarExpanded(!sidebarExpanded)}
        >
          <Icon name="chevron" />
        </button>

        <nav aria-label="Main navigation">
          {(Object.keys(screens) as Screen[]).map((value) => (
            <button
              key={value}
              className={`nav-item ${screen === value ? 'active' : ''}`}
              aria-label={screens[value]}
              title={screens[value]}
              aria-current={screen === value ? 'page' : undefined}
              onClick={() => selectScreen(value)}
            >
              <Icon name={value} />
              <span>{screens[value]}</span>
              {value === 'inventory' && companyItems.length > 0 && (
                <span className="nav-count">{companyItems.length}</span>
              )}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="local-indicator">
            <span className="status-dot" /> {state.hosted ? 'Hosted workspace' : 'Local workspace'}
          </div>
          <p>
            {state.mode === 'demo'
              ? 'Sample data · separate database'
              : state.hosted
                ? 'Tally reads use your designated computer.'
                : 'Your inventory stays on this computer.'}
          </p>
        </div>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          <span className="topbar-brand">Stockbridge</span>
          {workspaceScreen || screen === 'marketplaces' ? (
            <div className="marketplace-context">
              <Icon name={screen} />
              <span>{workspaceScreen ? 'All companies' : 'Marketplace management'}</span>
            </div>
          ) : (
            <div className="company-picker">
              <span className="company-icon">{company?.name.charAt(0) || 'T'}</span>
              <label>
                <span>Tally company</span>
                <select
                  aria-label="Tally company"
                  value={companyId}
                  onChange={(event) => changeCompany(event.target.value)}
                >
                  {!state.companies.length && <option value="">No company connected</option>}
                  {state.companies.map((value) => (
                    <option key={value.id} value={value.id}>
                      {value.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}
          <div className="topbar-right">
            {state.viewer && <span className="connection-pill">Viewer</span>}
            {screen !== 'marketplaces' && screen !== 'returns' && state.mode !== 'demo' && (
              <span
                className={`connection-pill ${tallyLabel === 'Connected' ? 'online' : 'offline'}`}
              >
                <span className="status-dot" />
                Tally {tallyLabel.toLowerCase()}
              </span>
            )}
            {state.mode === 'demo' && (
              <span
                className="sample-label"
                title="Sample data. Tally and marketplace updates are simulated."
              >
                Sample workspace
              </span>
            )}
          </div>
        </header>
        <main className="main-content">
          {state.hostedReadOnly && (
            <p className="message" role="status">
              Pilot rehearsal. Marketplace stock and price writes are disabled.
            </p>
          )}
          {error && (
            <div className="message error" role="alert">
              <Icon name="info" />
              <span>{error}</span>
              <button
                className="icon-button"
                aria-label="Dismiss error"
                onClick={() => workspace.dismissError()}
              >
                <Icon name="close" />
              </button>
            </div>
          )}
          {notice && (
            <div className="message success" role="status">
              <Icon name="check" />
              <span>{notice}</span>
              <button
                className="icon-button"
                aria-label="Dismiss notification"
                onClick={() => workspace.dismissNotice()}
              >
                <Icon name="close" />
              </button>
            </div>
          )}

          <div hidden={screen !== 'inventory'}>
            <InventoryScreen
              shopHost={inventory.host}
              searchMemory={inventorySearch}
              onAdd={() => {
                if (canSwitch(true)) setAdding('account');
              }}
              openAccounts={() => selectScreen('marketplaces')}
              openingCheck={openingCheck}
              initialProductId={
                marketplaceTarget &&
                'productId' in marketplaceTarget &&
                marketplaceTarget.accountId === inventory.id &&
                marketplaceTarget.companyId === companyId
                  ? marketplaceTarget.productId
                  : undefined
              }
              onOpenOrder={(seller, orderId) => {
                trackedViews.set(JSON.stringify([companyId, seller, company?.stockTrackingFrom]), {
                  view: { filter: 'all', search: orderId, page: 1 },
                  scrollTop: 0,
                });
                setSelectedAccountId(seller);
                setBillingShop('');
                selectScreen('billing');
              }}
              initialListing={
                marketplaceTarget && 'listingId' in marketplaceTarget ? marketplaceTarget : null
              }
              initialReview={
                marketplaceTarget &&
                'review' in marketplaceTarget &&
                marketplaceTarget.review.companyId === companyId
                  ? marketplaceTarget.review
                  : null
              }
              key={JSON.stringify([companyId, inventory.id, inventoryReset])}
              active={screen === 'inventory'}
              state={state}
              companyId={companyId}
              accountId={inventory.id}
              sellerSelection={inventory.selection}
              workspace={workspace}
              onAccountChange={chooseSeller}
              onUnsavedChange={setUnsavedInventory}
              onOpenConnections={() => selectScreen('connections')}
            />
          </div>
          <div hidden={screen !== 'activity'}>
            <ActivityScreen state={state} companyId={companyId} active={screen === 'activity'} />
          </div>
          {adding === 'account' && (
            <MarketplaceAccountForm
              demo={state.mode === 'demo'}
              onOdoo={() => setAdding('odoo')}
              onSaved={(next) => void added(next.id)}
              onClose={() => setAdding(undefined)}
            />
          )}
          {adding === 'odoo' && (
            <OdooAccount
              companyId={companyId}
              state={state}
              fixedCompany
              close={() => setAdding(undefined)}
              onChange={(next) => void added(shopId(next.host))}
            />
          )}
          <MarketplacesScreen
            active={screen === 'marketplaces'}
            accountChecks={state.accounts}
            odoo={{
              state,
              companyId,
              onChange: () => void workspace.refreshSnapshot(),
              onOpenInventory: (shop, productId) => {
                if (!canSwitch(true)) return;
                setMarketplaceTarget(
                  productId
                    ? { accountId: shopId(shop.host), companyId: shop.companyId, productId }
                    : null,
                );
                if (companyId !== shop.companyId) inventorySearch.current = '';
                setSelectedCompanyId(shop.companyId);
                setInventoryReset((count) => count + 1);
                inventory.choose(shopId(shop.host), shop.companyId);
                selectScreen('inventory');
              },
            }}
            mode={state.mode}
            onOpenInventory={async (target, stillOpen) => {
              if ('listingId' in target) {
                const result = await workspace.refreshSnapshot();
                if (stillOpen && !stillOpen()) return;
                if (!result.ok) throw new Error(result.error);
                const mapping = result.value.listings.find(
                  (listing) => listing.id === target.listingId,
                );
                const item = result.value.items.find((stock) => stock.id === mapping?.itemId);
                if (
                  item?.companyId !== target.companyId ||
                  mapping?.accountId !== target.accountId ||
                  mapping.sku !== target.sku ||
                  mapping.location !== target.location
                ) {
                  throw new Error(
                    'This stock mapping has changed. Close the editor and refresh the listings to check its current company and pickup location.',
                  );
                }
              }
              if (!canSwitch(true)) return;
              const destination = 'review' in target ? target.review.companyId : target.companyId;
              if (companyId !== destination) inventorySearch.current = '';
              setSelectedCompanyId(destination);
              setSelectedAccountId(target.accountId);
              inventory.choose(target.accountId, destination);
              setMarketplaceTarget(target);
              setInventoryReset((count) => count + 1);
              selectScreen('inventory', 'listingId' in target);
            }}
          />
          {screen === 'documents' && (
            <Suspense fallback={<p role="status">Opening Documents…</p>}>
              <DocumentsScreen />
            </Suspense>
          )}
          {screen === 'quotations' && (
            <Suspense fallback={<p role="status">Opening Quotations…</p>}>
              {company ? (
                <QuotationsScreen
                  key={companyId}
                  companyId={companyId}
                  items={companyItems}
                  onDirty={setUnsavedQuotation}
                />
              ) : (
                <>
                  <div className="page-heading">
                    <h1>Quotations</h1>
                  </div>
                  <section className="panel empty-state">
                    <h2>Connect a Tally company</h2>
                    <p>Add your company in Connections to start preparing quotations.</p>
                    <button
                      className="button secondary"
                      onClick={() => selectScreen('connections')}
                    >
                      View connections
                    </button>
                  </section>
                </>
              )}
            </Suspense>
          )}
          {screen === 'returns' && (
            <Suspense fallback={<p role="status">Opening returns…</p>}>
              <ReturnsScreen
                key={accountId}
                accounts={state.accounts}
                accountId={accountId}
                readOnly={!!state.viewer || !!state.hostedReadOnly}
                onSellerChange={changeAccount}
                onEditState={setReturnEdit}
              />
            </Suspense>
          )}
          {screen === 'billing' && (
            <BillingScreen
              trackedViews={trackedViews}
              initialShopHost={billingShop}
              onShopChange={setBillingShop}
              onMapProduct={(host, productId) => {
                if (!canSwitch(true)) return;
                setBillingShop(host);
                const shop = shopId(host);
                inventory.choose(shop, companyId);
                setMarketplaceTarget({ accountId: shop, companyId, productId });
                setInventoryReset((count) => count + 1);
                selectScreen('inventory');
              }}
              companyId={companyId}
              accountId={accountId}
              inventory={state}
              onSaveMapping={(input) =>
                workspace.mutate('/mappings', input, 'Saving mapping', 'Mapping and Set of saved.')
              }
              onAccountChange={changeAccount}
              onSwitchShop={() => canSwitch(true)}
              onOpenInventory={() => selectScreen('inventory', false, accountId)}
              onConnect={() => selectScreen(companyId ? 'marketplaces' : 'connections')}
              onUnsavedChange={setUnsavedBilling}
            />
          )}
          <div hidden={screen !== 'connections'}>
            <ConnectionsScreen
              state={state}
              workspace={workspace}
              onOpenSettings={() => selectScreen('settings')}
              onOpenMarketplaces={() => selectScreen('marketplaces')}
            />
          </div>
          <div hidden={screen !== 'settings'}>
            <SettingsScreen state={state} workspace={workspace} />
          </div>
        </main>
        <footer className="app-footer">
          <span>
            Stockbridge <span className="footer-divider">/</span> Tally → marketplace inventory
          </span>
          <span>
            {busy ||
              (screen === 'marketplaces'
                ? state.mode === 'demo'
                  ? 'Sample simulation · no external changes'
                  : 'Marketplace accounts and listings'
                : screens[screen])}
          </span>
        </footer>
      </div>
      <div className="sr-only" role="status" aria-live="polite">
        {busy}
      </div>
    </div>
  );
  return <ViewerContext.Provider value={!!state.viewer}>{dashboard}</ViewerContext.Provider>;
}
