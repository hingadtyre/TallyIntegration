import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type {
  BillingPreviewPeriod,
  BillingReport,
  BillingRule,
  ShipmentLinkTarget,
  BillingWorkspace,
  TrackedBillOrder,
} from '../../shared/billing-contracts.js';
import { billingPreviewPeriod } from '../../shared/billing-contracts.js';
import { CheckTime, Icon } from '../components.js';
import { formatIndiaDay } from '../format.js';
import type { Snapshot } from '../../shared/contracts.js';
import { errorMessage, requestJson } from '../api.js';
import { marketplaceName } from '../../shared/marketplaces.js';
import { SellerAccountPicker } from '../MarketplaceSeller.js';
import { InventoryAccountPicker, shopId } from '../InventoryAccountPicker.js';
import { OdooOrderMatching } from './OdooOrderMatching.js';
import { BillingResults } from './BillingResults.js';
import { StockCoverageSetup } from './StockCoverageSetup.js';
import { BillingSetup, fieldLabels, referenceLabels } from './BillingSetup.js';
import { BillingListingMappings, TrackedListingMapping } from './BillingListingMappings.js';
import type { SaveMapping } from './MappingDialog.js';
import { FindTallyBill, type BillTarget } from './FindTallyBill.js';
import { indiaTimestamp } from './MarketplaceOrderLookup.js';

import type { TrackedOrderViews } from './useTrackedOrderPage.js';

type Scope = { companyId: string; accountId: string };
type MappingAccess = {
  trackedViews?: TrackedOrderViews;
  inventory: Snapshot;
  onSaveMapping: SaveMapping;
  onUnsavedChange?: (dirty: boolean) => void;
  onOpenInventory?: () => void;
};

export function BillingScreen({
  companyId,
  accountId,
  inventory,
  onSaveMapping,
  trackedViews,
  onAccountChange,
  onConnect,
  onUnsavedChange,
  onOpenInventory,
  initialShopHost,
  onShopChange,
  onSwitchShop,
  onMapProduct,
}: Scope &
  MappingAccess & {
    onAccountChange: (id: string) => boolean | void;
    onConnect: () => void;
    onMapProduct?: (host: string, productId: number) => void;
    initialShopHost?: string;
    onShopChange?: (host: string) => void;
    onSwitchShop?: () => boolean;
  }) {
  const accounts = inventory.accounts;
  const pickerId = useId();
  const [shopHost, selectShop] = useState(initialShopHost ?? '');
  const shops = (inventory.shops ?? []).filter((shop) => shop.companyId === companyId);
  const shop =
    shops.find((item) => item.host === shopHost) ??
    (!accounts.length && shops.length === 1 ? shops[0] : undefined);
  const selectedAccount = accounts.find((account) => account.id === accountId);
  const provider = shop ? 'Odoo website' : marketplaceName(selectedAccount?.marketplace);
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Order matching</h1>
          <p>Match {provider ?? 'marketplace'} orders to Tally sales bills</p>
        </div>
        {shops.length > 0 ? (
          <InventoryAccountPicker
            state={inventory}
            companyId={companyId}
            inputId={pickerId}
            selectedId={shop ? shopId(shop.host) : accountId}
            disabled={false}
            onAdd={onConnect}
            onSelect={(id) => {
              if (id === (shop ? shopId(shop.host) : accountId)) return;
              const next = shops.find((item) => shopId(item.host) === id);
              const allowed = next || id === accountId ? onSwitchShop?.() : onAccountChange(id);
              if (allowed === false) return;
              selectShop(next?.host ?? '');
              onShopChange?.(next?.host ?? '');
            }}
          />
        ) : (
          accounts.length > 0 && (
            <SellerAccountPicker
              accounts={accounts}
              selected={selectedAccount}
              onSelect={onAccountChange}
            />
          )
        )}
      </div>
      {shop ? (
        <OdooOrderMatching
          key={shop.host}
          onMapProduct={onMapProduct}
          shop={shop}
          readOnly={!!inventory.viewer || !!inventory.hostedReadOnly}
        />
      ) : companyId && accountId ? (
        <LoadWorkspace
          key={JSON.stringify([companyId, accountId])}
          companyId={companyId}
          accountId={accountId}
          inventory={inventory}
          trackedViews={trackedViews}
          onSaveMapping={onSaveMapping}
          onUnsavedChange={onUnsavedChange}
          onOpenInventory={onOpenInventory}
        />
      ) : (
        <section className="panel empty-state">
          <h2>
            {!companyId
              ? 'Connect a Tally company'
              : shops.length
                ? 'Choose a seller account'
                : 'Add a seller account'}
          </h2>
          <p>
            Matching uses the sales ledger in your selected company and orders from the selected
            seller account.
          </p>
          <button className="button secondary" onClick={onConnect}>
            {companyId ? 'Open Marketplaces' : 'View connections'}
          </button>
        </section>
      )}
    </>
  );
}

function LoadWorkspace({ companyId, accountId, ...mapping }: Scope & MappingAccess) {
  const [workspace, setWorkspace] = useState<BillingWorkspace | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    requestJson<BillingWorkspace>('/billing/workspace', { companyId, accountId }, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setWorkspace(data);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(cause));
      });
    return () => controller.abort();
  }, [companyId, accountId, retry]);
  if (error)
    return (
      <div className="message error" role="alert">
        {error}
        <button
          className="button secondary"
          onClick={() => {
            setError('');
            setRetry(retry + 1);
          }}
        >
          Retry loading setup
        </button>
      </div>
    );
  if (!workspace) return <p role="status">Loading billing setup…</p>;
  return (
    <BillingReview companyId={companyId} accountId={accountId} initial={workspace} {...mapping} />
  );
}

type RuleInput = Pick<BillingRule, 'ledgerId' | 'reference' | 'field'>;
function sameRule(a: RuleInput | null, b: RuleInput) {
  return a?.ledgerId === b.ledgerId && a.field === b.field && a.reference === b.reference;
}

function BillingReview({
  companyId,
  accountId,
  initial,
  trackedViews,
  inventory,
  onSaveMapping,
  onUnsavedChange,
  onOpenInventory,
}: Scope & MappingAccess & { initial: BillingWorkspace }) {
  const [workspace, setWorkspace] = useState(initial);
  const [editing, setEditing] = useState(!inventory.viewer && !initial.rule && !initial.report);
  const [setupOpen, setSetupOpen] = useState(false);
  const [days, setDays] = useState<BillingPreviewPeriod>(
    initial.trackingFrom ? 'tracking' : initial.report ? billingPreviewPeriod(initial.report) : 7,
  );
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [requiresRefresh, setRequiresRefresh] = useState(false);
  const [failedPreview, setFailedPreview] = useState<{
    draft: RuleInput;
    period: BillingPreviewPeriod;
  } | null>(null);
  const [trackingRevision, setTrackingRevision] = useState(0);
  // Saving a date here resets the filters. A date discovered during a check only
  // invalidates the settings form; the order list already has the correct results.
  const [localTrackingDate, setLocalTrackingDate] = useState(initial.trackingFrom);
  const [coverageRevision, setCoverageRevision] = useState(0);
  const [coverageSaving, setCoverageSaving] = useState(false);
  const [mappingBusy, setMappingBusy] = useState(false);
  const [setupDirty, setSetupDirty] = useState(false);
  const [coverageDirty, setCoverageDirty] = useState(false);
  const [findOrder, setFindOrder] = useState<BillTarget | null>(null);
  const findTrigger = useRef<HTMLButtonElement | null>(null);
  const trackedHeading = useRef<HTMLHeadingElement>(null);
  const focusTrackedHeading = useRef(false);
  const previewRequest = useRef<AbortController | null>(null);
  const { rule, report, trackingFrom } = workspace;
  const tracked = !!trackingFrom && !!rule && !setupOpen;
  useEffect(() => {
    if (tracked && focusTrackedHeading.current) {
      trackedHeading.current?.focus();
      focusTrackedHeading.current = false;
    }
  }, [tracked, trackingRevision]);
  const locked = !!inventory.viewer || !!busy || coverageSaving || mappingBusy || !!findOrder;
  const periodChanged = !!report && days !== billingPreviewPeriod(report);
  const visibleReport = requiresRefresh || periodChanged ? null : report;
  const confirmed = !!(
    rule &&
    report &&
    rule.ledgerId === report.rule.ledgerId &&
    rule.ledgerName === report.rule.ledgerName &&
    rule.field === report.rule.field &&
    rule.reference === report.rule.reference
  );
  const dirty =
    !inventory.viewer && (setupDirty || coverageDirty || (!tracked && !!report && !confirmed));
  useEffect(() => {
    onUnsavedChange?.(dirty);
    return () => onUnsavedChange?.(false);
  }, [dirty, onUnsavedChange]);
  function openBillFinder(order: BillTarget, trigger: HTMLButtonElement) {
    findTrigger.current = trigger;
    setFindOrder(order);
  }
  useEffect(() => {
    if (findOrder || !findTrigger.current) return;
    if (findTrigger.current.isConnected) findTrigger.current.focus();
    findTrigger.current = null;
  }, [findOrder]);
  async function run(label: string, action: () => Promise<void>) {
    if (locked || !visibleReport) return;
    setBusy(label);
    setError('');
    setNotice('');
    try {
      await action();
    } catch (cause) {
      setError(errorMessage(cause));
      setRequiresRefresh(true);
    } finally {
      setBusy('');
    }
  }
  async function preview(draft: RuleInput, period: BillingPreviewPeriod) {
    previewRequest.current?.abort();
    const controller = new AbortController();
    previewRequest.current = controller;
    setBusy('Reading orders and bills…');
    setError('');
    setNotice('');
    setRequiresRefresh(true);
    setFailedPreview(null);
    try {
      const latest = await requestJson<BillingReport>(
        '/billing/preview',
        {
          companyId,
          accountId,
          ledgerId: draft.ledgerId,
          field: draft.field,
          reference: draft.reference,
          days: period,
        },
        controller.signal,
      );
      if (!controller.signal.aborted) {
        setWorkspace((previous) => ({
          ...previous,
          report: latest,
          ...(sameRule(previous.rule, latest.rule) && {
            previewChecks: { ...previous.previewChecks, [period]: latest.checkedAt },
          }),
        }));
        setRequiresRefresh(false);
        setEditing(false);
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(errorMessage(cause));
        setFailedPreview({ draft, period });
      }
    } finally {
      if (!controller.signal.aborted) {
        previewRequest.current = null;
        setBusy('');
      }
    }
  }
  useEffect(() => () => previewRequest.current?.abort(), []);
  function changePeriod(value: string) {
    const period = value === 'tracking' ? value : (Number(value) as 1 | 7 | 30);
    setDays(period);
    if (!editing && rule && (!report || confirmed)) void preview(rule, period);
  }
  function startTracking(from: string) {
    if (!rule) return;
    focusTrackedHeading.current = true;
    setLocalTrackingDate(from);
    setWorkspace((previous) => ({
      ...previous,
      trackingFrom: from,
      report: null,
      lastTrackedCheckAt: undefined,
      previewChecks: { ...previous.previewChecks, tracking: undefined },
    }));
    setTrackingRevision((value) => value + 1);
    setDays('tracking');
    setEditing(false);
    setSetupOpen(false);
    setError('');
    setNotice('');
  }
  const syncCheckedDate = useCallback((from: string) => {
    setWorkspace((previous) => ({
      ...previous,
      trackingFrom: from,
      report: null,
      lastTrackedCheckAt: undefined,
      previewChecks: { ...previous.previewChecks, tracking: undefined },
    }));
    setCoverageRevision((value) => value + 1);
  }, []);
  function backToTracked() {
    focusTrackedHeading.current = true;
    setEditing(false);
    setSetupOpen(false);
    setWorkspace((previous) => ({ ...previous, report: null }));
    setError('');
    setNotice('');
  }
  const confirm = () =>
    report &&
    run('Saving setup…', async () => {
      const next = await requestJson<BillingWorkspace>('/billing/confirm', {
        companyId,
        accountId,
        previewId: report.previewId,
      });
      setWorkspace(next);
      if (next.trackingFrom && next.rule) {
        focusTrackedHeading.current = true;
        setDays('tracking');
        setSetupOpen(false);
        setTrackingRevision((value) => value + 1);
      }
      setNotice('Billing setup saved for this company and seller account.');
    });
  const match = (orderItemId: string, billId: string) =>
    report &&
    run('Saving match…', async () => {
      const next = await requestJson<BillingWorkspace>('/billing/match', {
        companyId,
        accountId,
        previewId: report.previewId,
        orderItemId,
        billId,
      });
      setWorkspace(next);
      setTrackingRevision((value) => value + 1);
      setNotice('Bill match saved.');
    });
  const unmatch = (orderItemId: string) =>
    report &&
    run('Releasing match…', async () => {
      const next = await requestJson<BillingWorkspace>('/billing/unmatch', {
        companyId,
        accountId,
        previewId: report.previewId,
        orderItemId,
      });
      setWorkspace(next);
      setTrackingRevision((value) => value + 1);
      setNotice('Manual confirmation released.');
    });
  async function refreshBillDecision(message: string) {
    setFindOrder(null);
    setTrackingRevision((value) => value + 1);
    if (rule && !tracked) await preview(rule, days);
    setNotice(message);
  }
  async function releaseTracked(
    order: Pick<TrackedBillOrder, 'orderItemId' | 'manualBillId' | 'linkToken'>,
    shipment?: ShipmentLinkTarget,
  ) {
    const target = shipment ?? order;
    if (locked || !target.manualBillId || !target.linkToken) return;
    setBusy('Releasing match…');
    setError('');
    setNotice('');
    try {
      await requestJson<{ saved: true }>('/billing/release-bill', {
        companyId,
        accountId,
        orderItemId: order.orderItemId,
        billId: target.manualBillId,
        linkToken: target.linkToken,
        ...(shipment && { shipmentId: shipment.shipmentId }),
      });
      await refreshBillDecision('Manual confirmation released for ' + order.orderItemId + '.');
    } catch (cause) {
      setTrackingRevision((value) => value + 1);
      setError(errorMessage(cause));
    } finally {
      setBusy('');
    }
  }
  async function receiveTracked(order: TrackedBillOrder) {
    const receipt = order.returnReceipt;
    if (locked || !receipt) return;
    const reservation =
      receipt.reservedQuantity === undefined
        ? 'the reservation'
        : `the remaining reservation of ${receipt.reservedQuantity} ${receipt.unit}`;
    if (
      !window.confirm(
        `Have all ${receipt.quantity} ${receipt.unit} for order item ${order.orderItemId} been received back and checked as sellable? Stockbridge will recheck Tally before releasing ${reservation}.`,
      )
    )
      return;
    setBusy('Rechecking Tally and recording the return…');
    setError('');
    setNotice('');
    try {
      await requestJson<{ saved: true }>('/billing/confirm-return', {
        companyId,
        accountId,
        orderItemId: order.orderItemId,
        token: receipt.token,
        confirmed: true,
      });
      setNotice('Return check completed for ' + order.orderItemId + '.');
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setTrackingRevision((value) => value + 1);
      setBusy('');
    }
  }
  const shownRule = tracked ? rule : (report?.rule ?? rule);
  const ruleDetails = shownRule && (
    <dl className={tracked ? 'billing-rule-fields' : 'connection-details'}>
      {!tracked && (
        <div>
          <dt>Sales bill ledger</dt>
          <dd>{shownRule.ledgerName}</dd>
        </div>
      )}
      <div>
        <dt>Bill reference field</dt>
        <dd>{fieldLabels[shownRule.field]}</dd>
      </div>
      {shownRule.field !== 'manual' && (
        <div>
          <dt>Order reference</dt>
          <dd>{referenceLabels[shownRule.reference]}</dd>
        </div>
      )}
    </dl>
  );
  function editBillingSetup() {
    if (
      coverageDirty &&
      !window.confirm('Discard unsaved tracking changes and edit billing setup?')
    )
      return;
    if (tracked) {
      setWorkspace((previous) => ({ ...previous, report: null }));
      setSetupOpen(true);
    }
    setEditing(true);
    setError('');
    setNotice('');
  }
  const changeSetupButton = (
    <button
      className={tracked ? 'button secondary compact' : 'text-button'}
      disabled={locked}
      onClick={editBillingSetup}
    >
      Change setup
    </button>
  );
  const previewAt =
    report && !periodChanged
      ? report.checkedAt
      : shownRule && sameRule(rule, shownRule)
        ? workspace.previewChecks?.[days]
        : undefined;
  const currentPreviewAt =
    previewAt && formatIndiaDay(previewAt) === formatIndiaDay(new Date().toISOString())
      ? previewAt
      : undefined;
  function coverageSetup(trackedFrom?: string, checking = false) {
    return (
      <StockCoverageSetup
        key={JSON.stringify([rule, coverageRevision])}
        companyId={companyId}
        accountId={accountId}
        companyName={inventory.companies.find((company) => company.id === companyId)?.name}
        trackedFrom={trackedFrom}
        disabled={
          checking || !!busy || mappingBusy || !!findOrder || (!tracked && !!report && !confirmed)
        }
        onSavingChange={setCoverageSaving}
        onDirtyChange={setCoverageDirty}
        onStart={startTracking}
      />
    );
  }
  return (
    <div className="billing-layout">
      {busy && <p role="status">{busy}</p>}
      {error && (
        <p className="message error" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="message success" role="status">
          {notice}
        </p>
      )}
      {inventory.viewer && !rule && !report && <p>No saved bill matching setup for this seller.</p>}
      {tracked ? (
        <>
          <details className="panel saved-billing-setup">
            <summary>
              <strong>Saved billing setup</strong>
              <span className="billing-ledger">
                <small>Sales bill ledger</small> {rule.ledgerName}
              </span>
              <Icon name="chevron" />
            </summary>
            <div className="billing-rule-body">
              {ruleDetails}
              {changeSetupButton}
            </div>
          </details>
          <BillingResults
            key={localTrackingDate}
            trackingFrom={trackingFrom}
            tracking={{
              companyId,
              accountId,
              revision: trackingRevision,
              views: trackedViews,
              lastCompleteAt: workspace.lastTrackedCheckAt,
              headingRef: trackedHeading,
              onTrackingDateChanged: syncCheckedDate,
              renderDateEditor: inventory.viewer ? undefined : coverageSetup,
              onFind: openBillFinder,
              onRelease: (order, shipment) => void releaseTracked(order, shipment),
              onReceive: (order) => void receiveTracked(order),
              renderMapping: inventory.viewer
                ? undefined
                : (order, disabled) => (
                    <TrackedListingMapping
                      order={order}
                      inventory={inventory}
                      companyId={companyId}
                      accountId={accountId}
                      busy={disabled}
                      onSaveMapping={onSaveMapping}
                      onMapped={() => {
                        setError('');
                        setNotice('Listing mapping saved for ' + order.orderItemId + '.');
                        setTrackingRevision((value) => value + 1);
                      }}
                    />
                  ),
            }}
            busy={locked}
          />
        </>
      ) : (
        <section className="panel settings-panel billing-panel">
          <h2>
            {editing
              ? 'Set up bill matching'
              : confirmed || !report
                ? 'Saved billing setup'
                : 'Review billing setup'}
          </h2>
          <label className="field billing-period">
            <span>Order period</span>
            <select
              value={days}
              disabled={locked}
              onChange={(event) => changePeriod(event.target.value)}
            >
              {trackingFrom && (
                <option value="tracking">Since tracking start (up to 30 days)</option>
              )}
              <option value={1}>Today in India</option>
              <option value={7}>Last 7 days</option>
              <option value={30}>Last 30 days</option>
            </select>
          </label>
          {editing ? (
            <BillingSetup
              companyId={companyId}
              accountId={accountId}
              initialRule={shownRule}
              onDirtyChange={setSetupDirty}
              busy={locked}
              onPreview={(draft) => preview(draft, days)}
              onCancel={
                setupOpen && trackingFrom
                  ? backToTracked
                  : shownRule
                    ? () => {
                        setEditing(false);
                        setError('');
                        if (rule && (!report || confirmed) && periodChanged)
                          void preview(rule, days);
                      }
                    : undefined
              }
            />
          ) : (
            shownRule && (
              <>
                {ruleDetails}
                {report && !confirmed && (
                  <p>
                    Review the preview below, then save these settings to use them for this seller.
                  </p>
                )}
                <div className="billing-actions">
                  {report && !confirmed && (
                    <button
                      className="button primary"
                      disabled={locked || !visibleReport}
                      onClick={() => void confirm()}
                    >
                      Confirm billing setup
                    </button>
                  )}
                  <button
                    className="button secondary"
                    aria-describedby="billing-preview-check-time"
                    disabled={locked}
                    onClick={() => void preview(shownRule, days)}
                  >
                    Refresh preview
                  </button>
                  {changeSetupButton}
                  {setupOpen && trackingFrom ? (
                    <button className="text-button" disabled={locked} onClick={backToTracked}>
                      Back to tracked orders
                    </button>
                  ) : (
                    rule &&
                    report &&
                    !confirmed && (
                      <button
                        className="text-button"
                        disabled={locked}
                        onClick={() => {
                          setWorkspace((previous) => ({ ...previous, report: null }));
                          setError('');
                          setNotice('');
                          void preview(rule, days);
                        }}
                      >
                        Return to saved setup
                      </button>
                    )
                  )}
                  <span className="source-check-times" id="billing-preview-check-time">
                    <CheckTime
                      source="Order and bill preview"
                      action="Checked"
                      at={currentPreviewAt}
                      format={indiaTimestamp}
                      failed={
                        !!failedPreview &&
                        failedPreview.period === days &&
                        sameRule(shownRule, failedPreview.draft)
                      }
                    />
                  </span>
                </div>
              </>
            )
          )}
        </section>
      )}
      {!inventory.viewer && rule && !tracked && !editing && !setupOpen && coverageSetup()}
      {!trackingFrom && !editing && (report || rule) && (
        <BillingListingMappings
          key={trackingRevision}
          companyId={companyId}
          accountId={accountId}
          inventory={inventory}
          report={visibleReport}
          busy={!!inventory.viewer || !!busy || coverageSaving || !!findOrder}
          onCheckingChange={setMappingBusy}
          onSaveMapping={onSaveMapping}
          onRefreshPreview={async () => {
            if (report) await preview(report.rule, days);
          }}
        />
      )}
      {!rule && (
        <p>
          Automatic stock increases wait until you confirm bill matching and set the starting stock
          for this company.
        </p>
      )}
      {!tracked && !editing && (visibleReport || rule) && (
        <BillingResults
          report={visibleReport}
          onOpenInventory={onOpenInventory}
          trackingFrom={trackingFrom}
          confirmed={confirmed}
          busy={locked}
          onMatch={(order, bill) => void match(order, bill)}
          onUnmatch={(order) => void unmatch(order)}
          onReleaseShipment={(row, shipment) => void releaseTracked(row, shipment)}
          onFindBill={
            visibleReport
              ? (row, trigger) =>
                  openBillFinder({ ...row, previewId: visibleReport.previewId }, trigger)
              : undefined
          }
        />
      )}
      {findOrder && rule && (
        <FindTallyBill
          companyId={companyId}
          accountId={accountId}
          seller={inventory.accounts.find((account) => account.id === accountId)}
          order={findOrder}
          ledgerName={rule.ledgerName}
          onClose={() => setFindOrder(null)}
          onRefreshOrder={() => {
            setFindOrder(null);
            if (tracked) setTrackingRevision((value) => value + 1);
            else void preview(rule, days);
          }}
          onSaved={() =>
            void refreshBillDecision('Tally bill linked to ' + findOrder.orderItemId + '.')
          }
        />
      )}
      {!tracked && !editing && !busy && !visibleReport && (
        <p>Refresh the preview to check recent orders against the saved ledger.</p>
      )}
    </div>
  );
}
