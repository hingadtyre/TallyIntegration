import { randomUUID } from 'node:crypto';
import { FlipkartBillingClient, FlipkartBillingError } from '../adapters/flipkart-billing.js';
import { TallyClient } from '../adapters/tally.js';
import type {
  BillingPreviewPeriod,
  BillingReport,
  BillingRule,
  BillingWorkspace,
  PendingListingCheck,
  PendingListingGroup,
  PendingListings,
} from '../shared/billing-contracts.js';
import { billingPreviewPeriod } from '../shared/billing-contracts.js';
import { ConnectorUnavailableError } from '../shared/connector.js';
import type { Company, Snapshot } from '../shared/contracts.js';
import {
  hasUnverifiedCourierReturn,
  isVerifiedCancellation,
  isVerifiedReturn,
} from '../shared/stock-coverage.js';
import {
  fingerprint,
  isInspectedBillLink,
  matchBills,
  saleDay,
  storeReviewedBillLink,
  type BillingEvidence,
  type BillingScope,
} from './billing-matcher.js';
import { sampleBills, sampleLedger, sampleOrderDate } from './billing-sample.js';
import { invalidateReservationDrafts } from './proposals.js';
import type { BillingData } from './storage/billing-records.js';
import {
  mergeRetainedBillOrders,
  previouslyMatchedShipmentBills,
  type StockAvailabilityService,
} from './stock-availability.js';
import { stockConfiguration } from './stock-configuration.js';
import {
  billingConnectorIssue,
  trackedBillCheckSignature,
  type TrackedBillingService,
} from './tracked-billing.js';
import type { Store } from './store.js';
import { InputError, requireCompany, requireText } from './validation.js';

type ReviewSpec = Pick<BillingReport, 'rule' | 'from' | 'to' | 'period'>;
type Matches = ReturnType<typeof matchBills>;
type Decision = 'confirm' | 'match' | 'unmatch';

interface ReviewSession {
  report: BillingReport;
  accountId: string;
  sellerId: string | null;
  tallyUrl: string;
  savedDecisions: string;
  reviewedEvidence: string;
  trackingFrom?: string;
}

export interface BillingSources {
  tally: (endpoint: string) => Pick<TallyClient, 'listLedgers' | 'readSalesBills' | 'readStock'>;
  orders: Pick<FlipkartBillingClient, 'readOrders'> &
    Partial<
      Pick<
        FlipkartBillingClient,
        | 'readStockOrders'
        | 'reconcileStockOrders'
        | 'readFulfilmentOrders'
        | 'readExactOrder'
        | 'readOpenReturns'
        | 'readReturnHistory'
        | 'readHandoverCount'
      >
    >;
}

function configuredRule(data: BillingData, scope: BillingScope): BillingRule | null {
  const rule = data.rules.find(
    (row) => row.companyId === scope.companyId && row.accountId === scope.accountId,
  );
  if (!rule) return null;
  const { ledgerId, ledgerName, field, reference } = rule;
  return { ledgerId, ledgerName, field, reference };
}

// A voucher item can be claimed by another account in the company. An order
// item can be claimed in another company using the same seller account.
function decisionsDigest(data: BillingData, scope: BillingScope, ledgerId: string): string {
  const sharedAccounts = data.rules
    .filter(
      (row) =>
        row.companyId === scope.companyId &&
        row.ledgerId === ledgerId &&
        row.accountId !== scope.accountId,
    )
    .map((row) => row.accountId)
    .sort();
  const claims = data.links.filter(
    (row) => row.companyId === scope.companyId || row.accountId === scope.accountId,
  );
  return fingerprint([configuredRule(data, scope), sharedAccounts, claims]);
}

function evidenceDigest(rule: BillingRule, match: Matches): string {
  // Dates, quantities and bill numbers can look unchanged when a selected
  // reference, source identity or other evidence of a candidate has changed.
  const candidates: string[] = [];
  for (const choices of match.links.values()) {
    for (const link of choices.values()) {
      candidates.push(
        JSON.stringify([link.orderItemId, link.billId, link.itemId, link.fingerprint]),
      );
    }
  }
  const rows = match.rows.map((row) => ({
    ...row,
    statusVerifiedAt: undefined,
    shipments: row.shipments?.map((shipment) => ({ ...shipment, statusVerifiedAt: undefined })),
  }));
  return fingerprint([rule, rows, candidates.sort()]);
}

function newReview(input: Record<string, unknown>, trackingFrom?: string): ReviewSpec {
  const tracked = input.days === 'tracking';
  if (tracked && !trackingFrom)
    throw new InputError(
      'Set up bill matching and choose a tracking start date for this company first.',
      409,
    );
  const days = tracked ? 30 : input.days;
  if (days !== 1 && days !== 7 && days !== 30)
    throw new InputError('Choose a valid billing preview period.');
  const field = input.field;
  const reference = input.reference;
  if (field !== 'manual' && field !== 'number' && field !== 'reference' && field !== 'narration')
    throw new InputError('Choose a Tally reference field.');
  if (reference !== 'invoiceNumber' && reference !== 'orderId' && reference !== 'orderItemId')
    throw new InputError('Choose an order reference type.');
  const to = new Date().toISOString();
  const startOfToday = Date.parse(saleDay(to) + 'T00:00:00+05:30');
  const earliest = new Date(startOfToday - (days - 1) * 86_400_000).toISOString();
  return {
    rule: {
      ledgerId: requireText(input.ledgerId, 'Sales ledger'),
      ledgerName: '',
      field,
      reference,
    },
    ...(tracked && { period: 'tracking' }),
    from: tracked && trackingFrom && trackingFrom > earliest ? trackingFrom : earliest,
    to,
  };
}

function reviewPeriodCurrent(spec: ReviewSpec, originalFrom?: string, currentFrom?: string) {
  return (
    saleDay(spec.to) === saleDay(new Date().toISOString()) &&
    (spec.period !== 'tracking' || originalFrom === currentFrom)
  );
}

function reviewExpired(report: BillingReport) {
  return Date.now() - Date.parse(report.checkedAt) >= 600_000;
}

/** A historical preview time applies only to the same seller, source, rule and date range. */
function previewSignature(
  tallyUrl: string,
  sellerId: string | null,
  spec: ReviewSpec,
  trackingFrom?: string,
) {
  const { ledgerId, field, reference } = spec.rule;
  return fingerprint([
    tallyUrl,
    sellerId,
    ledgerId,
    field,
    reference,
    spec.from,
    saleDay(spec.to),
    spec.period === 'tracking' ? trackingFrom : null,
  ]);
}

function currentReview(
  session: ReviewSession | undefined,
  previewId: unknown,
  decision: Decision,
  rule: BillingRule | null,
): ReviewSession {
  if (!session || session.report.previewId !== previewId || reviewExpired(session.report))
    throw new InputError(
      'This review expired or changed. Preview the current orders and bills again.',
      409,
    );
  if (decision !== 'confirm' && fingerprint(rule) !== fingerprint(session.report.rule))
    throw new InputError('Confirm the current ledger and reference choices first.', 409);
  return session;
}

function saveDecision(
  data: BillingData,
  state: Snapshot,
  decision: Decision,
  input: Record<string, unknown>,
  scope: BillingScope,
  rule: BillingRule,
  match: Matches,
): void {
  if (decision === 'confirm') {
    const previous = configuredRule(data, scope);
    if (
      !previous ||
      previous.ledgerId !== rule.ledgerId ||
      previous.field !== rule.field ||
      previous.reference !== rule.reference
    ) {
      invalidateReservationDrafts(
        state,
        new Set(
          state.items.filter((item) => item.companyId === scope.companyId).map((item) => item.id),
        ),
      );
    }
    data.rules = data.rules.filter(
      (row) => row.companyId !== scope.companyId || row.accountId !== scope.accountId,
    );
    data.rules.push({ ...scope, ...rule });
    return;
  }
  const orderItemId = requireText(input.orderItemId, 'Order item');
  const row = match.rows.find((order) => order.orderItemId === orderItemId);
  const invalidateItem = (externalId: string) => {
    const item = state.items.find(
      (item) => item.companyId === scope.companyId && item.externalId === externalId,
    );
    if (item) invalidateReservationDrafts(state, new Set([item.id]));
  };
  if (decision === 'unmatch') {
    const previous = data.links.find(
      (link) =>
        link.accountId === scope.accountId &&
        link.companyId === scope.companyId &&
        link.orderItemId === orderItemId &&
        !link.shipmentId,
    );
    if (!previous || !row?.manualBillId)
      throw new InputError('This order has no manual confirmation here.', 409);
    invalidateItem(previous.itemId);
    data.links = data.links.filter((link) => link !== previous);
    return;
  }
  const billId = requireText(input.billId, 'Sales bill');
  const link = match.links.get(orderItemId)?.get(billId);
  if (!link || row?.status !== 'review' || !row.candidates.some((bill) => bill.id === billId))
    throw new InputError('Choose an available candidate from the current review.', 409);
  data.links.push(storeReviewedBillLink(link, randomUUID()));
  invalidateItem(link.itemId);
}

export class BillingService {
  private readonly sessions = new Map<string, ReviewSession>();
  constructor(
    private readonly store: Store,
    private readonly sources: BillingSources = {
      tally: (endpoint) => new TallyClient(endpoint),
      orders: new FlipkartBillingClient(),
    },
  ) {}

  invalidate(accountId: string): void {
    for (const [key, session] of this.sessions)
      if (session.accountId === accountId) this.sessions.delete(key);
  }

  previewStartForOrder(
    scope: BillingScope,
    previewId: string,
    orderItemId: string,
    shipmentId?: string,
  ): string {
    const saved = this.store.readBilling();
    const rule = configuredRule(saved, scope);
    const session = currentReview(
      this.sessions.get(JSON.stringify([scope.companyId, scope.accountId])),
      previewId,
      'match',
      rule,
    );
    if (
      !session.report.rows.some(
        (row) =>
          row.orderItemId === orderItemId &&
          (!shipmentId || row.shipments?.some((part) => part.shipmentId === shipmentId)),
      ) ||
      session.savedDecisions !== decisionsDigest(saved, scope, session.report.rule.ledgerId) ||
      session.tallyUrl !== this.store.read().settings.tallyUrl ||
      session.sellerId !==
        this.store.readMarketplace().accounts.find((row) => row.id === scope.accountId)?.sellerId ||
      !reviewPeriodCurrent(
        session.report,
        session.trackingFrom,
        this.store.readBillingTrackingStart(scope.companyId),
      )
    )
      throw new InputError('Refresh the billing preview for this seller and order item.', 409);
    return session.report.from;
  }

  async pendingOrders(
    availability: StockAvailabilityService,
    input: Record<string, unknown>,
    accountId: string,
    recheck: boolean,
  ) {
    const { id: companyId } = requireCompany(this.store.read(), input.companyId);
    let refreshIssue: string | undefined;
    if (
      !recheck &&
      input.savedOnly !== true &&
      configuredRule(this.store.readBilling(), { companyId, accountId })
    ) {
      const coverage = availability.coverageCommand('/api/billing/coverage', {
        companyId,
        accountId,
      });
      if (coverage.current) {
        try {
          await availability.refreshPendingOrders(companyId, accountId);
        } catch (error) {
          refreshIssue =
            error instanceof InputError ? error.message : 'Could not refresh tracked orders.';
        }
      } else if (coverage.from) {
        refreshIssue = coverage.issue;
      }
    }
    const { orders, trackingStarted, checkedThrough } = availability.pendingHistory(
      companyId,
      accountId,
    );
    const groups = new Map<string, PendingListingGroup>();
    const visible = new Set<PendingListingGroup>();
    for (const { order, mapped } of orders) {
      const { listingId, sku, locationId: location } = order;
      const key = JSON.stringify([listingId, sku, location]);
      const group = groups.get(key) ?? { listingId, sku, location, mapped, orderItemIds: [] };
      group.orderItemIds.push(order.orderItemId);
      groups.set(key, group);
      if (mapped || !isVerifiedCancellation(order)) visible.add(group);
    }
    if (!recheck)
      return {
        trackingStarted,
        listings: [...visible],
        ...(checkedThrough && { checkedThrough }),
        ...(refreshIssue && { refreshIssue }),
      } satisfies PendingListings;

    const listingId = requireText(input.listingId, 'Listing');
    const sku = requireText(input.sku, 'Seller SKU');
    const location = requireText(input.location, 'Seller location');
    const group = groups.get(JSON.stringify([listingId, sku, location]));
    if (!group)
      throw new InputError(
        'This listing has no saved orders for this company and seller location.',
        409,
      );
    if (input.orderItemIds !== undefined) {
      const identifiers = new Set(group.orderItemIds);
      if (
        !Array.isArray(input.orderItemIds) ||
        !input.orderItemIds.length ||
        input.orderItemIds.some((id) => typeof id !== 'string' || !identifiers.has(id))
      ) {
        throw new InputError(
          'The requested orders do not belong to this saved listing and location.',
          409,
        );
      }
    }

    // A receipt can disappear from the latest provider page or a scope can
    // change during the read. Only explicit results from the journal count.
    const checked = await availability.reviewOrders(companyId, accountId, group.orderItemIds);
    const rows = checked
      .filter(
        ({ order }) =>
          order.listingId === listingId && order.sku === sku && order.locationId === location,
      )
      .map(({ result }) => result);
    const returned = new Set(rows.map((row) => row.orderItemId));
    if (group.orderItemIds.some((id) => !returned.has(id)))
      throw new InputError(
        'The saved orders changed during the check. Refresh Order matching and retry.',
        409,
      );
    return { listingId, sku, location, rows } satisfies PendingListingCheck;
  }

  private async listLedgers(state: Snapshot, company: Company, accountId: string) {
    if (state.mode === 'demo') return [sampleLedger(company.id, accountId)];
    try {
      const tally = this.sources.tally(state.settings.tallyUrl);
      return await tally.listLedgers({
        externalId: company.id.slice('tally:'.length),
        name: company.name,
      });
    } catch (error) {
      if (error instanceof ConnectorUnavailableError)
        throw new InputError(billingConnectorIssue, 502);
      throw new InputError(
        'Could not read the ledgers for this company. Check that the company is open in Tally.',
        502,
      );
    }
  }

  private async readEvidence(
    state: Snapshot,
    company: Company,
    scope: BillingScope,
    spec: ReviewSpec,
    token: () => Promise<string | null>,
    verifyAccess: () => void,
  ): Promise<{ ledgerName: string; evidence: BillingEvidence }> {
    if (state.mode === 'demo') {
      const ledger = sampleLedger(company.id, scope.accountId);
      if (spec.rule.ledgerId !== ledger.externalId)
        throw new InputError('Select a sample ledger for this company.');
      const sample = sampleBills(scope, sampleOrderDate(scope, state.items), spec.from, spec.to);
      return {
        ledgerName: ledger.name,
        evidence: { orders: sample.previewOrders, bills: sample.bills },
      };
    }
    const access = await token();
    verifyAccess();
    if (!access) throw new InputError('Refresh listings to verify the seller account first.', 409);
    const tally = this.sources.tally(state.settings.tallyUrl);
    const identity = { externalId: company.id.slice('tally:'.length), name: company.name };
    try {
      const ledger = (await tally.listLedgers(identity)).find(
        (row) => row.externalId === spec.rule.ledgerId,
      );
      if (!ledger)
        throw new InputError('The selected ledger is no longer available in this company.', 409);
      const [orders, bills] = await Promise.all([
        this.sources.orders.readOrders(
          access,
          spec.from,
          spec.to,
          spec.rule.field !== 'manual' && spec.rule.reference === 'invoiceNumber',
          true,
        ),
        tally.readSalesBills(identity, ledger.externalId, saleDay(spec.from), saleDay(spec.to)),
      ]);
      return {
        ledgerName: ledger.name,
        evidence: { orders, bills },
      };
    } catch (error) {
      if (error instanceof InputError) throw error;
      if (error instanceof FlipkartBillingError) throw new InputError(error.message, 502);
      if (error instanceof ConnectorUnavailableError)
        throw new InputError(billingConnectorIssue, 502);
      throw new InputError(
        'The order or sales-bill read could not be completed. Check seller access and Tally, then preview again. No decisions were saved.',
        502,
      );
    }
  }

  async command(
    path: string,
    input: Record<string, unknown>,
    token: () => Promise<string | null>,
    verifyAccess: () => void = () => {},
    tracked?: TrackedBillingService,
  ): Promise<unknown> {
    const state = this.store.read();
    const company = requireCompany(state, input.companyId);
    const accountId = requireText(input.accountId, 'Seller account');
    const market = this.store.readMarketplace();
    const account = market.accounts.find((row) => row.id === accountId);
    if (!account) throw new InputError('Select an added seller account.');
    const scope: BillingScope = { companyId: company.id, accountId };
    const key = JSON.stringify([company.id, accountId]);
    const session = this.sessions.get(key);
    const saved = this.store.readBilling();
    const rule = configuredRule(saved, scope);
    if (path === '/api/billing/ledgers')
      return { ledgers: await this.listLedgers(state, company, accountId) };
    const trackingFrom = rule ? this.store.readBillingTrackingStart(company.id) : undefined;
    if (path === '/api/billing/workspace') {
      const current =
        session &&
        reviewPeriodCurrent(session.report, session.trackingFrom, trackingFrom) &&
        !reviewExpired(session.report) &&
        session.tallyUrl === state.settings.tallyUrl &&
        session.sellerId === account.sellerId &&
        fingerprint(session.report.rule) === fingerprint(rule) &&
        session.savedDecisions === decisionsDigest(saved, scope, session.report.rule.ledgerId);
      const previewChecks: Partial<Record<BillingPreviewPeriod, string>> = {};
      if (rule) {
        for (const days of [1, 7, 30, 'tracking'] as const) {
          if (days === 'tracking' && !trackingFrom) continue;
          const spec = newReview({ ...rule, days }, trackingFrom);
          const at = this.store.readBillingPreviewCheck(
            company.id,
            accountId,
            days,
            previewSignature(state.settings.tallyUrl, account.sellerId, spec, trackingFrom),
          );
          if (at) previewChecks[days] = at;
        }
      }
      const lastTrackedCheckAt =
        trackingFrom &&
        this.store.readLastBillingCheck(
          company.id,
          accountId,
          trackedBillCheckSignature(
            stockConfiguration(state, market, saved, company.id),
            trackingFrom,
          ),
        );
      return {
        rule,
        report: current ? session.report : null,
        ...(trackingFrom && { trackingFrom }),
        ...(lastTrackedCheckAt && { lastTrackedCheckAt }),
        ...(Object.keys(previewChecks).length && { previewChecks }),
      } satisfies BillingWorkspace;
    }
    const action = path.slice('/api/billing/'.length);
    if (
      !path.startsWith('/api/billing/') ||
      (action !== 'preview' && action !== 'confirm' && action !== 'match' && action !== 'unmatch')
    )
      throw new InputError('Route not found.', 404);
    const previous =
      action === 'preview' ? null : currentReview(session, input.previewId, action, rule);
    const spec = previous?.report ?? newReview(input, trackingFrom);
    const periodName = spec.period === 'tracking' ? 'tracking period' : 'preview period';
    if (previous && !reviewPeriodCurrent(spec, previous.trackingFrom, trackingFrom))
      throw new InputError(
        `The ${periodName} changed. Preview the current orders and bills again.`,
        409,
      );
    const baseline = decisionsDigest(saved, scope, spec.rule.ledgerId);
    if (
      previous &&
      (previous.savedDecisions !== baseline ||
        previous.tallyUrl !== state.settings.tallyUrl ||
        previous.sellerId !== account.sellerId)
    )
      throw new InputError('A billing decision or Tally connection changed. Preview again.', 409);

    const { ledgerName, evidence } = await this.readEvidence(
      state,
      company,
      scope,
      spec,
      token,
      verifyAccess,
    );
    const reviewedOrders = new Set(evidence.orders.map((order) => order.orderItemId));
    const savedLinks = saved.links.filter(
      (link) =>
        link.companyId === company.id &&
        link.accountId === accountId &&
        reviewedOrders.has(link.orderItemId),
    );
    const savedOrders = new Set(savedLinks.map((link) => link.orderItemId));
    const inspectedOrders = new Set(
      savedLinks.filter(isInspectedBillLink).map((link) => link.orderItemId),
    );
    const needsVoucherCheck = evidence.orders.filter((order) => {
      return (
        inspectedOrders.has(order.orderItemId) ||
        !!order.shipments?.length ||
        isVerifiedCancellation(order) ||
        isVerifiedReturn(order) ||
        hasUnverifiedCourierReturn(order)
      );
    });
    if (needsVoucherCheck.length) {
      const expanded = await tracked?.check(
        scope,
        {},
        {
          previewFrom: spec.from,
          previewRule: { ...spec.rule, ledgerName },
        },
      );
      const unchecked = new Map<string, string>();
      const previouslyMatched = new Map<string, string>();
      const previouslyMatchedShipments = new Map<string, Map<string, string>>();
      const verifiedRows = new Map(
        expanded?.evidence.orders
          .filter((row) => row.accountId === accountId)
          .map((row) => [row.order.orderItemId, row]),
      );
      for (const order of needsVoucherCheck) {
        const checked = verifiedRows.get(order.orderItemId);
        // A manual confirmation may identify the voucher through any known invoice.
        // For automatic matches the matcher checks only invoice failures compatible with its deduction.
        const incomplete =
          !expanded ||
          (savedOrders.has(order.orderItemId)
            ? !expanded.check.complete
            : expanded.failedGroups.size > 0 || expanded.unreadableBills.size > 0);
        const issue =
          (checked?.itemId && expanded?.uncheckedItems.get(checked.itemId)) ||
          ((incomplete || !checked) &&
            'The order check is incomplete. Refresh tracked orders to verify the bill match.');
        if (issue) unchecked.set(order.orderItemId, issue);
        else if (checked) {
          if (checked.match?.method === 'automatic')
            previouslyMatched.set(order.orderItemId, checked.match.bill.id);
          const shipments = previouslyMatchedShipmentBills(checked.order, checked.stockToken);
          if (shipments.size) previouslyMatchedShipments.set(order.orderItemId, shipments);
        }
      }
      evidence.uncheckedVoucherOrders = unchecked;
      evidence.previouslyMatchedBills = previouslyMatched;
      evidence.previouslyMatchedShipments = previouslyMatchedShipments;
      if (expanded) {
        const bills = expanded.evidence;
        evidence.knownOrders = bills.coverage.orders;
        evidence.knownBills = [...bills.vouchers.values()].flat();
        if (!expanded.unreadableBills.has(accountId)) {
          const firstDay = saleDay(spec.from);
          const lastDay = saleDay(spec.to);
          evidence.bills = (bills.vouchers.get(accountId) ?? []).filter(
            (bill) => bill.date >= firstDay && bill.date <= lastDay,
          );
        }
        bills.verify();
      }
    } else if (trackingFrom) {
      const context = stockConfiguration(state, this.store.readMarketplace(), saved, company.id);
      const coverage = this.store.readStockCoverage(company.id) ?? {
        companyId: company.id,
        from: trackingFrom,
        checkedThrough: null,
        signature: context.signature,
        orders: [],
      };
      for (const seller of context.rules) {
        const archived = this.store.readBillingOrders(
          company.id,
          seller.accountId,
          trackingFrom,
          spec.to,
        );
        if (archived.length)
          coverage.orders = mergeRetainedBillOrders(
            coverage,
            seller.accountId,
            archived.map(({ order }) => order),
            context,
          );
      }
      evidence.knownOrders = coverage.orders;
    }
    if (state.mode === 'live') verifyAccess();
    const current = this.store.read();
    let decisions = this.store.readBilling();
    if (!reviewPeriodCurrent(spec, trackingFrom, this.store.readBillingTrackingStart(company.id)))
      throw new InputError(`The ${periodName} changed during the read. Preview again.`, 409);
    if (previous && reviewExpired(previous.report))
      throw new InputError('This review expired. Preview the current orders and bills again.', 409);
    const currentMarket = this.store.readMarketplace();
    if (
      current.settings.tallyUrl !== state.settings.tallyUrl ||
      currentMarket.accounts.find((row) => row.id === accountId)?.sellerId !== account.sellerId ||
      decisionsDigest(decisions, scope, spec.rule.ledgerId) !== baseline ||
      (previous && previous !== this.sessions.get(key))
    )
      throw new InputError(
        'Settings or billing decisions changed during the read. Preview again.',
        409,
      );
    const requested = { ...spec.rule, ledgerName };
    const catalogue = currentMarket.listings;
    const matchCurrent = () =>
      matchBills(scope, requested, evidence, decisions, current, catalogue);
    let match = matchCurrent();
    if (action !== 'preview') {
      if (previous?.reviewedEvidence !== evidenceDigest(requested, match))
        throw new InputError(
          'The order or bill evidence changed. Preview it again before saving.',
          409,
        );
      this.store.updateBilling((data, state) =>
        saveDecision(data, state, action, input, scope, requested, match),
      );
      decisions = this.store.readBilling();
      match = matchCurrent();
    }
    const report: BillingReport & { stock: [] } = {
      previewId: randomUUID(),
      ...(spec.period && { period: spec.period }),
      rule: requested,
      from: spec.from,
      to: spec.to,
      checkedAt: new Date().toISOString(),
      rows: match.rows,
      // A dashboard left open during upgrade reads stock.length to decide whether to show its old table.
      stock: [],
    };
    // A draft is visible in its own report. Keep the saved rule's historical time
    // available if the seller leaves that draft without confirming it.
    if (action !== 'preview' || !rule || fingerprint(rule) === fingerprint(requested)) {
      this.store.saveBillingPreviewCheck(
        company.id,
        accountId,
        billingPreviewPeriod(report),
        previewSignature(current.settings.tallyUrl, account.sellerId, report, trackingFrom),
        report.checkedAt,
      );
    }
    this.sessions.set(key, {
      accountId,
      sellerId: account.sellerId,
      report,
      ...(spec.period && { trackingFrom }),
      tallyUrl: current.settings.tallyUrl,
      savedDecisions: decisionsDigest(decisions, scope, requested.ledgerId),
      reviewedEvidence: evidenceDigest(requested, match),
    });
    if (action === 'preview') return report;
    const currentFrom = this.store.readBillingTrackingStart(company.id);
    return {
      rule: requested,
      report,
      ...(currentFrom && { trackingFrom: currentFrom }),
    } satisfies BillingWorkspace;
  }
}
